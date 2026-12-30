/**
 * MemoryStore: file storage for `MEMORY.md` (L0 core) and `memory/<topic>.md` (L1 topics)
 * owned by `builtin:memory`, serialized per scope on its MEMORY.md lock.
 */
import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { HelmxError, splitSearchTerms, type ConversationSummary, type HelmxHostApi } from '@helmx/protocol'
import { assertNotSymlink, disabledError, memoryTarget, projectIdOf, projectKey, type MemoryWritePurpose, type ProjectMemory } from './project.js'
import type { DreamCandidates } from './candidates.js'
import type { Guard } from './access.js'

type MemoryFileHost = Pick<HelmxHostApi, 'profiles' | 'withFileLock' | 'atomicWriteFile' | 'redact'>

export { MEMORY_PLUGIN_ID } from './access.js'
export const MAX_MEMORY_CHARS = 4_000
export const MAX_TOPIC_CHARS = 8_000
export const MAX_TOPIC_DESCRIPTION_CHARS = 120
export const MAX_TOPICS_PER_PROFILE = 32
export const TOPIC_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/
export const MEMORY_DEFAULT = '# Memory\n\n'

export interface MemoryTopicSummary { topic: string; description: string; chars: number; updatedAt: number }
export interface MemoryTopicDetail extends MemoryTopicSummary { content: string }
export interface MemorySearchOptions { readonly limit?: number }
export interface MemorySearchMatch { profileId?: string; target: string; description?: string; matches: Array<{ line: number; preview: string }> }
export interface MemorySearchResult { results: MemorySearchMatch[]; hasMore: boolean }
export interface MemorySnapshot { memory: string; topics: MemoryTopicDetail[]; hash: string }
export type DreamTopicPatch = { topic: string; op: 'upsert'; description: string; content: string } | { topic: string; op: 'delete' }
export interface DreamMemoryCommitPatch { memory: string; topics?: DreamTopicPatch[] }
export interface DreamChangePreview { before: string; after: string; truncated: boolean }
export interface DreamCommitResult { applied: boolean; guarded?: boolean; writtenChars?: number; topicsUpserted?: number; topicsDeleted?: number; topicCount?: number; change?: DreamChangePreview }

const isEnoent = (err: unknown): boolean => (err as NodeJS.ErrnoException).code === 'ENOENT'
export const isMemoryNotFoundError = (err: unknown): boolean => err instanceof HelmxError && err.code === 'not_found'
export const isValidTopicId = (topic: string): boolean => typeof topic === 'string' && TOPIC_ID_RE.test(topic)
export const collapseTopicDescription = (raw: string): string => raw.replace(/\s+/g, ' ').trim()
export const boundTopicDescription = (collapsed: string): string =>
  collapsed.length > MAX_TOPIC_DESCRIPTION_CHARS ? `${collapsed.slice(0, MAX_TOPIC_DESCRIPTION_CHARS - 1)}…` : collapsed
export const isMemorySessionEligible = (conversation: Pick<ConversationSummary, 'parentConversationId'>): boolean =>
  conversation.parentConversationId === undefined

export function assertTopicId(topic: string): string {
  if (!isValidTopicId(topic)) {
    throw new HelmxError('validation_error', `invalid memory topic slug '${String(topic)}': expected lowercase kebab-case matching ${TOPIC_ID_RE.source}`, 400, { topic })
  }
  return topic
}

export function deriveTopicDescription(body: string): string {
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const collapsed = collapseTopicDescription(trimmed.replace(/^#+\s*/, '').trim() || trimmed)
    if (collapsed) return boundTopicDescription(collapsed)
  }
  return ''
}

function unescapeDoubleQuoted(inner: string): string {
  try {
    const parsed: unknown = JSON.parse(`"${inner}"`)
    if (typeof parsed === 'string') return parsed
  } catch { /* fall back to minimal unescape */ }
  return inner.replace(/\\(["\\/nrt])/g, (_m, ch: string) => (ch === 'n' ? '\n' : ch === 'r' ? '\r' : ch === 't' ? '\t' : ch))
}

function parseScalar(raw: string): string {
  const t = raw.trim()
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) return unescapeDoubleQuoted(t.slice(1, -1))
  if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) return t.slice(1, -1).replace(/''/g, "'")
  return t
}

/** Zero-dependency parser for topic Markdown files (`---\ndescription: ...\n---\n\n<body>`). */
export function parseTopicMarkdown(raw: string): { description: string; body: string; hasFrontmatter: boolean } {
  const normalized = raw.replace(/\r\n/g, '\n')
  const openMatch = /^---\n/.exec(normalized)
  const closeIdx = openMatch ? normalized.indexOf('\n---', openMatch[0].length - 1) : -1
  const afterClose = closeIdx + 4
  if (!openMatch || closeIdx === -1 || (normalized[afterClose] !== undefined && normalized[afterClose] !== '\n')) {
    return { description: deriveTopicDescription(normalized), body: normalized, hasFrontmatter: false }
  }
  let rawDescription = ''
  for (const line of normalized.slice(openMatch[0].length, closeIdx).split('\n')) {
    const match = /^\s*description\s*:(.*)$/.exec(line)
    if (match) { rawDescription = parseScalar(match[1] ?? ''); break }
  }
  const body = normalized.slice(afterClose).replace(/^\n{1,2}/, '')
  const bounded = boundTopicDescription(collapseTopicDescription(rawDescription))
  return { description: bounded || deriveTopicDescription(body), body, hasFrontmatter: true }
}

export function serializeTopicMarkdown(description: string, body: string): string {
  const collapsed = collapseTopicDescription(description)
  const normalizedBody = body.replace(/\r\n/g, '\n')
  if (!collapsed) return normalizedBody
  return `---\ndescription: ${JSON.stringify(boundTopicDescription(collapsed))}\n---\n\n${normalizedBody.replace(/^\n+/, '')}`
}

async function readMemoryFile(path: string): Promise<string> {
  try { return await readFile(path, 'utf8') } catch (err) {
    if (isEnoent(err)) throw new HelmxError('not_found', `memory file does not exist: ${path}`, 404, { path })
    throw err
  }
}

const readMemoryFileOrUndefined = (path: string): Promise<string | undefined> =>
  readMemoryFile(path).catch((err: unknown) => { if (isMemoryNotFoundError(err)) return undefined; throw err })

const hashOf = (content: string): string => createHash('sha256').update(content, 'utf8').digest('hex')
const snapshotHashOf = (core: string, topics: readonly RawTopicEntry[]): string =>
  hashOf(JSON.stringify([core, topics.map(({ detail, raw }) => [detail.topic, raw])]))
const removesText = (before: string, after: string) =>
  !!before.trim() && !`\n${after.trim()}\n`.includes(`\n${before.trim()}\n`)
const combineText = (current: string, text: string, mode: 'append' | 'replace'): string =>
  mode === 'replace' || current === '' ? text : current.endsWith('\n') ? current + text : `${current}\n${text}`

const toTopicDetail = (topic: string, raw: string, mtimeMs: number): MemoryTopicDetail => {
  const parsed = parseTopicMarkdown(raw)
  return { topic, description: parsed.description, chars: parsed.body.length, updatedAt: Math.trunc(mtimeMs), content: parsed.body }
}

const memoryLimitError = (key: string, wouldBe: number, mode: 'append' | 'replace', inputLength: number, target = 'MEMORY.md', limit = MAX_MEMORY_CHARS): HelmxError =>
  new HelmxError('memory_limit_exceeded', `${target} would reach ${wouldBe} chars after the write, over the cap of ${limit}; please trim before writing (use a full replace to consolidate long-term memory)`, 400, { ...memoryTarget(key), target, wouldBe, limit, mode, inputLength })

const topicLimitError = (key: string, wouldBe: number): HelmxError =>
  new HelmxError('memory_topic_limit_exceeded', `Memory '${key}' would reach ${wouldBe} topic memory files, over the limit of ${MAX_TOPICS_PER_PROFILE}; consolidate or delete unused topics first`, 400, { ...memoryTarget(key), wouldBe, limit: MAX_TOPICS_PER_PROFILE })

type ChangedFile = { path: string; before: string; after: string }

function dreamChangePreview(changes: ChangedFile[]): DreamChangePreview {
  // Share each side's budget across files and align both excerpts on the first changed character.
  const perFile = Math.floor(16_000 / changes.length)
  let truncated = false
  const files = changes.map(({ path, before, after }) => {
    const header = `## ${path}\n`
    const limit = perFile - header.length - 2 // separator
    const length = Math.max(before.length, after.length)
    if (length <= limit) return { before: header + before, after: header + after }
    truncated = true
    let first = 0
    while (first < length && before[first] === after[first]) first++
    const width = limit - 2 // omission markers
    const start = Math.min(length - width, Math.max(0, first - Math.floor(width / 3)))
    const end = start + width
    const excerpt = (text: string) => header + (start ? '…' : '') + text.slice(start, end) + (text.length > end ? '…' : '')
    return { before: excerpt(before), after: excerpt(after) }
  })
  return { before: files.map((f) => f.before).join('\n\n'), after: files.map((f) => f.after).join('\n\n'), truncated }
}

interface RawTopicEntry { detail: MemoryTopicDetail; raw: string }

export class MemoryStore {
  constructor(private readonly host: MemoryFileHost, private readonly projects?: ProjectMemory, private readonly candidates?: DreamCandidates) {
    projects?.provideConventions(async (id, text, check) => {
      const key = projectKey(id)
      await this.writeCore(key, text, 'append', 'edit', () => {
        check()
        if (projects.read(id).enabled === false) throw disabledError(key, 'writing memory')
      }, true)
    })
  }

  private write<T>(key: string, memory: string, purpose: MemoryWritePurpose, fn: () => Promise<T>): Promise<T> {
    const id = projectIdOf(key)
    return id && this.projects ? this.projects.write(id, purpose, fn) : this.host.withFileLock(memory, fn)
  }

  async withDreamLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    return this.write(key, (await this.paths(key)).memory, 'dream', fn)
  }

  private editLocked(key: string, removesContent: boolean, edit: () => Promise<void>, check?: Guard) {
    const commit = () => { check?.(); return edit() }
    return removesContent && this.candidates ? this.candidates.discardForEditLocked(key, commit, check) : commit()
  }

  private async paths(key: string): Promise<{ memory: string; dir: string }> {
    const id = projectIdOf(key)
    const base = id && this.projects ? await this.projects.directory(id) : await this.host.profiles.directory(key)
    await assertNotSymlink(join(base, 'MEMORY.md'))
    return { memory: join(base, 'MEMORY.md'), dir: join(base, 'memory') }
  }

  private redactBounded(key: string, raw: string, mode: 'append' | 'replace', inputRaw: string, target = 'MEMORY.md', limit = MAX_MEMORY_CHARS): string {
    const redacted = this.host.redact(raw)
    if (redacted.length > limit) {
      throw memoryLimitError(key, redacted.length, mode, raw === inputRaw ? redacted.length : this.host.redact(inputRaw).length, target, limit)
    }
    return redacted
  }

  private async readTopicsInternal(key: string, knownDir?: string): Promise<RawTopicEntry[]> {
    const dir = knownDir ?? (await this.paths(key)).dir
    await assertNotSymlink(dir)
    const entries = await readdir(dir, { withFileTypes: true }).catch((err: unknown) => {
      if (isEnoent(err)) return null
      throw err
    })
    if (!entries) return []
    const items: RawTopicEntry[] = []
    for (const entry of entries) {
      if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith('.md')) continue
      const slug = entry.name.slice(0, -3)
      if (!isValidTopicId(slug)) continue
      const filePath = join(dir, entry.name)
      await assertNotSymlink(filePath)
      const [raw, fileStat] = await Promise.all([readFile(filePath, 'utf8'), stat(filePath)])
      items.push({ raw, detail: toTopicDetail(slug, raw, fileStat.mtimeMs) })
    }
    return items.sort((a, b) => a.detail.topic.localeCompare(b.detail.topic))
  }

  async ensureMemory(key: string, purpose: 'edit' | 'enable' = 'edit', check?: Guard): Promise<string> {
    const { memory } = await this.paths(key)
    return this.write(key, memory, purpose, async () => {
      const current = await readMemoryFileOrUndefined(memory)
      if (current !== undefined) return current
      check?.()
      await this.host.atomicWriteFile(memory, MEMORY_DEFAULT)
      return MEMORY_DEFAULT
    })
  }

  async getMemory(key: string): Promise<string> {
    return readMemoryFile((await this.paths(key)).memory)
  }

  async readMemoryWithHash(key: string): Promise<{ content: string; hash: string }> {
    const content = await this.getMemory(key)
    return { content, hash: hashOf(content) }
  }

  async listTopics(key: string): Promise<MemoryTopicSummary[]> {
    return (await this.readTopicsInternal(key)).map(({ detail: { content: _c, ...summary } }) => summary)
  }

  async getTopic(key: string, topic: string): Promise<MemoryTopicDetail> {
    const slug = assertTopicId(topic)
    const { dir } = await this.paths(key)
    await assertNotSymlink(dir)
    const path = join(dir, `${slug}.md`)
    await assertNotSymlink(path)
    const raw = await readMemoryFile(path)
    return toTopicDetail(slug, raw, (await stat(path)).mtimeMs)
  }

  async readSnapshotWithHash(key: string): Promise<MemorySnapshot> {
    const { memory: memPath, dir } = await this.paths(key)
    const memory = await readMemoryFile(memPath)
    const entries = await this.readTopicsInternal(key, dir)
    return { memory, topics: entries.map((e) => e.detail), hash: snapshotHashOf(memory, entries) }
  }

  async updateMemory(key: string, text: string, mode: 'append' | 'replace', purpose: 'edit' | 'enable' = 'edit', check?: Guard): Promise<string> {
    return this.writeCore(key, text, mode, purpose, check)
  }

  private async writeCore(key: string, text: string, mode: 'append' | 'replace', purpose: MemoryWritePurpose, check?: Guard, convention = false): Promise<string> {
    if (typeof text !== 'string') throw new Error('memory text must be a string')
    const { memory } = await this.paths(key)
    return this.write(key, memory, purpose, async () => {
      const current = (await readMemoryFileOrUndefined(memory)) ?? ''
      // The process may have stopped after the atomic rename but before the discussion receipt was saved.
      check?.()
      if (convention && `\n${current}\n`.includes(`\n${text}\n`)) return current
      const next = this.redactBounded(key, combineText(current, text, mode), mode, text)
      this.projects?.assertContentScope(key, { text: next })
      const removes = mode === 'replace' && (!next.trim() || (current !== MEMORY_DEFAULT && removesText(current, next)))
      await this.editLocked(key, removes, () => this.host.atomicWriteFile(memory, next), check)
      return next
    })
  }

  async updateTopic(key: string, topic: string, input: { text: string; mode: 'append' | 'replace'; description?: string }, check?: Guard): Promise<MemoryTopicDetail> {
    const slug = assertTopicId(topic)
    if (typeof input.text !== 'string') throw new Error('topic memory text must be a string')
    const { memory, dir } = await this.paths(key)
    const path = join(dir, `${slug}.md`)
    return this.write(key, memory, 'edit', async () => {
      await assertNotSymlink(dir)
      await assertNotSymlink(path)
      const existingRaw = await readMemoryFileOrUndefined(path)
      if (existingRaw === undefined) {
        const existingTopics = await this.readTopicsInternal(key, dir)
        if (existingTopics.length >= MAX_TOPICS_PER_PROFILE) throw topicLimitError(key, existingTopics.length + 1)
      }
      const parsedExisting = existingRaw !== undefined ? parseTopicMarkdown(existingRaw) : undefined
      const body = this.redactBounded(key, combineText(parsedExisting?.body ?? '', input.text, input.mode), input.mode, input.text, slug, MAX_TOPIC_CHARS)

      let description: string
      if (input.description !== undefined) {
        const redactedDesc = collapseTopicDescription(this.host.redact(input.description))
        if (redactedDesc.length > MAX_TOPIC_DESCRIPTION_CHARS) {
          throw new HelmxError('validation_error', `topic description exceeds ${MAX_TOPIC_DESCRIPTION_CHARS} chars (got ${redactedDesc.length})`, 400, { topic: slug, length: redactedDesc.length, limit: MAX_TOPIC_DESCRIPTION_CHARS })
        }
        description = redactedDesc || deriveTopicDescription(body)
      } else if (parsedExisting?.hasFrontmatter && parsedExisting.description !== '' &&
          (input.mode === 'append' || parsedExisting.description !== deriveTopicDescription(parsedExisting.body))) {
        description = collapseTopicDescription(this.host.redact(parsedExisting.description)).slice(0, MAX_TOPIC_DESCRIPTION_CHARS)
      } else {
        description = deriveTopicDescription(body)
      }

      // The injected summary may be derived from the body or normalized from the existing file.
      this.projects?.assertContentScope(key, { topic: slug, description, text: body })
      check?.()
      await mkdir(dir, { recursive: true })
      const removes = !!parsedExisting && (description !== parsedExisting.description ||
        (input.mode === 'replace' && removesText(parsedExisting.body, body)))
      await this.editLocked(key, removes, () => this.host.atomicWriteFile(path, serializeTopicMarkdown(description, body)), check)
      return { topic: slug, description, chars: body.length, updatedAt: Math.trunc((await stat(path)).mtimeMs), content: body }
    })
  }

  async deleteTopic(key: string, topic: string, check?: Guard): Promise<{ deleted: true; topic: string }> {
    const slug = assertTopicId(topic)
    const { memory, dir } = await this.paths(key)
    const path = join(dir, `${slug}.md`)
    return this.write(key, memory, 'edit', async () => {
      await assertNotSymlink(dir)
      await assertNotSymlink(path)
      try {
        await stat(path)
        await this.editLocked(key, true, () => unlink(path), check)
      } catch (err) {
        if (isEnoent(err) && (err as NodeJS.ErrnoException).path === path) {
          throw new HelmxError('not_found', `memory topic '${slug}' does not exist`, 404, { ...memoryTarget(key), topic: slug })
        }
        throw err
      }
      return { deleted: true, topic: slug }
    })
  }

  async searchMemory(key: string, query: string, options?: MemorySearchOptions): Promise<MemorySearchMatch[]> {
    return (await this.searchMemoryPage(key, query, options)).results
  }

  async searchMemoryPage(key: string, query: string, options?: MemorySearchOptions): Promise<MemorySearchResult> {
    const trimmed = typeof query === 'string' ? query.trim() : ''
    const terms = splitSearchTerms(trimmed).map((t) => t.toLowerCase()).filter(Boolean)
    if (!trimmed || terms.length === 0) throw new HelmxError('validation_error', 'search query must be a non-empty string', 400, {})
    const maxResults = options?.limit !== undefined ? Math.max(1, Math.min(200, Math.floor(options.limit))) : 30

    const scanText = (text: string, description?: string): Array<{ line: number; preview: string }> => {
      const combinedLower = `${description ?? ''}\n${text}`.toLowerCase()
      if (!terms.every((term) => combinedLower.includes(term))) return []
      const hits: Array<{ line: number; preview: string; score: number }> = []
      // Description is line zero and historically clips without an ellipsis.
      const lines = [description ?? '', ...text.split(/\r?\n/)]
      for (const [line, raw] of lines.entries()) {
        const lower = raw.toLowerCase()
        const score = terms.reduce((count, term) => count + Number(lower.includes(term)), 0)
        if (!score) continue
        const safe = collapseTopicDescription(this.host.redact(raw))
        const preview = line && safe.length > 200 ? `${safe.slice(0, 199)}…` : safe.slice(0, 200)
        hits.push({ line, preview, score })
      }
      return hits.sort((a, b) => b.score - a.score || a.line - b.line).slice(0, 5).map(({ line, preview }) => ({ line, preview }))
    }

    const { memory, dir } = await this.paths(key)
    const results: MemorySearchMatch[] = []
    const core = await readMemoryFileOrUndefined(memory)
    if (core !== undefined) {
      const matches = scanText(core)
      if (matches.length) results.push({ target: 'MEMORY.md', matches })
    }
    for (const { detail } of await this.readTopicsInternal(key, dir)) {
      const matches = scanText(detail.content, detail.description)
      if (!matches.length) continue
      if (results.length >= maxResults) return { results, hasMore: true }
      results.push({ target: detail.topic, description: detail.description, matches })
    }
    return { results, hasMore: false }
  }

  async commitDreamMemory(key: string, expectedHash: string, next: string, opts?: { guard?: () => boolean }): Promise<DreamCommitResult> {
    if (typeof next !== 'string') throw new Error('memory text must be a string')
    const { memory } = await this.paths(key)
    return this.write(key, memory, 'dream', async () => {
      const current = await readMemoryFileOrUndefined(memory)
      if (current === undefined || hashOf(current) !== expectedHash) return { applied: false }
      if (opts?.guard !== undefined && !opts.guard()) return { applied: false, guarded: true }
      const redacted = this.redactBounded(key, next, 'replace', next)
      await this.host.atomicWriteFile(memory, redacted)
      return { applied: true, writtenChars: redacted.length }
    })
  }

  async commitDreamSnapshot(key: string, expectedHash: string, patch: DreamMemoryCommitPatch, opts?: {
    guard?: () => boolean
    checkAccess?: Guard
    candidatesCurrent?: () => Promise<boolean>
  }): Promise<DreamCommitResult> {
    if (typeof patch.memory !== 'string') throw new Error('memory text must be a string')
    const { memory, dir } = await this.paths(key)
    return this.write(key, memory, 'dream', async () => {
      const current = await readMemoryFileOrUndefined(memory)
      if (current === undefined) return { applied: false }
      const existingTopics = await this.readTopicsInternal(key, dir)
      if (snapshotHashOf(current, existingTopics) !== expectedHash) return { applied: false }
      if (opts?.candidatesCurrent && !await opts.candidatesCurrent()) return { applied: false }
      if (opts?.guard !== undefined && !opts.guard()) return { applied: false, guarded: true }

      // A redaction change while waiting for the lock invalidates the already checked draft.
      const redactedCore = this.redactBounded(key, patch.memory, 'replace', patch.memory)
      if (redactedCore !== patch.memory) return { applied: false }
      const seenSlugs = new Set<string>()
      const resultingTopics = new Map(existingTopics.map(({ detail, raw }) => [detail.topic, raw]))
      const preparedUpserts: Array<{ path: string; content: string }> = []
      const preparedDeletes: string[] = []
      const changes: ChangedFile[] = []
      const track = (path: string, before: string, after: string) => {
        if (projectIdOf(key) && before !== after) changes.push({ path, before: this.host.redact(before), after })
      }
      track('MEMORY.md', current, redactedCore)

      await assertNotSymlink(dir)
      for (const op of patch.topics ?? []) {
        const slug = assertTopicId(op.topic)
        if (seenSlugs.has(slug)) throw new HelmxError('validation_error', `duplicate dream topic operation for '${slug}'`, 400, { topic: slug })
        seenSlugs.add(slug)
        const topicFile = join(dir, `${slug}.md`)
        await assertNotSymlink(topicFile)

        const previous = resultingTopics.get(slug) ?? ''
        if (op.op === 'upsert') {
          const redactedBody = this.redactBounded(key, op.content, 'replace', op.content, slug, MAX_TOPIC_CHARS)
          const redactedDesc = collapseTopicDescription(this.host.redact(op.description))
          const desc = redactedDesc ? boundTopicDescription(redactedDesc) : deriveTopicDescription(redactedBody)
          if (redactedBody !== op.content || desc !== op.description) return { applied: false }
          const content = serializeTopicMarkdown(desc, redactedBody)
          resultingTopics.set(slug, content)
          track(`memory/${slug}.md`, previous, content)
          preparedUpserts.push({ path: topicFile, content })
        } else if (resultingTopics.delete(slug)) {
          track(`memory/${slug}.md`, previous, '')
          preparedDeletes.push(topicFile)
        }
      }
      if (resultingTopics.size > MAX_TOPICS_PER_PROFILE) throw topicLimitError(key, resultingTopics.size)

      if (opts?.guard !== undefined && !opts.guard()) return { applied: false, guarded: true }
      opts?.checkAccess?.()
      await this.host.atomicWriteFile(memory, redactedCore)
      if (preparedUpserts.length > 0) await mkdir(dir, { recursive: true })
      for (const item of preparedUpserts) {
        opts?.checkAccess?.()
        await this.host.atomicWriteFile(item.path, item.content)
      }
      for (const delPath of preparedDeletes) {
        opts?.checkAccess?.()
        await unlink(delPath).catch((err: unknown) => { if (!isEnoent(err)) throw err })
      }

      return {
        applied: true, writtenChars: redactedCore.length, topicCount: resultingTopics.size,
        topicsUpserted: preparedUpserts.length, topicsDeleted: preparedDeletes.length,
        ...(changes.length ? { change: dreamChangePreview(changes) } : {}),
      }
    })
  }
}
