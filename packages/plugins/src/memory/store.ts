/**
 * MemoryStore: file storage for `MEMORY.md` (L0 core) and `memory/<topic>.md` (L1 topics)
 * owned by the `builtin:memory` plugin.
 *
 * - Manages `<dataDir>/profiles/<profileId>/MEMORY.md` and `memory/<topic>.md`;
 * - Obtains the Profile directory, file lock, and atomic-write capability through public host ports,
 *   serialized by the Profile's `MEMORY.md` real path within the Hub process so multi-file checks
 *   (32-topic cap, Dream multi-file CAS) are atomic without lock-ordering deadlocks;
 * - Enforces uniform redacted character caps inside the lock: 4,000 chars for `MEMORY.md`,
 *   8,000 chars for each topic's body, 120 chars for single-line topic descriptions, and 32 topics max.
 */
import { createHash } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { HelmxError, splitSearchTerms, type ConversationSummary, type HelmxHostApi } from '@helmx/protocol'

type MemoryFileHost = Pick<HelmxHostApi, 'profiles' | 'withFileLock' | 'atomicWriteFile' | 'redact'>

/** The builtin:memory plugin ID. */
export const MEMORY_PLUGIN_ID = 'builtin:memory' as const

/** Hard character cap for L0 `MEMORY.md` (injected wholesale into eligible top-level turns). */
export const MAX_MEMORY_CHARS = 4_000

/** Hard character cap for each L1 `memory/<topic>.md` body (excluding YAML frontmatter). */
export const MAX_TOPIC_CHARS = 8_000

/** Hard character cap for a single-line L1 topic `description` shown in `<memory_topics>`. */
export const MAX_TOPIC_DESCRIPTION_CHARS = 120

/** Maximum number of L1 topic files allowed per Profile. */
export const MAX_TOPICS_PER_PROFILE = 32

/** Valid lowercase kebab-case slug for `memory/<topic>.md`. */
export const TOPIC_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/

/** Initial default content (a legal placeholder skeleton before the first memory). */
export const MEMORY_DEFAULT = ['# Memory', '', ''].join('\n')

export interface MemoryTopicSummary {
  topic: string
  description: string
  chars: number
  updatedAt: number
}

export interface MemoryTopicDetail extends MemoryTopicSummary {
  content: string
}

export interface MemorySearchOptions {
  readonly limit?: number
}

export interface MemorySearchMatch {
  profileId?: string
  target: string
  description?: string
  matches: Array<{ line: number; preview: string }>
}

export interface MemorySearchResult {
  results: MemorySearchMatch[]
  hasMore: boolean
}

export interface MemorySnapshot {
  memory: string
  topics: MemoryTopicDetail[]
  hash: string
}

export type DreamTopicPatch =
  | { topic: string; op: 'upsert'; description: string; content: string }
  | { topic: string; op: 'delete' }

export interface DreamMemoryCommitPatch {
  memory: string
  topics?: DreamTopicPatch[]
}

export interface DreamCommitResult {
  applied: boolean
  guarded?: boolean
  writtenChars?: number
  topicsUpserted?: number
  topicsDeleted?: number
  topicCount?: number
}

export function isValidTopicId(topic: string): boolean {
  return typeof topic === 'string' && TOPIC_ID_RE.test(topic)
}

export function assertTopicId(topic: string): string {
  if (!isValidTopicId(topic)) {
    throw new HelmxError(
      'validation_error',
      `invalid memory topic slug '${String(topic)}': expected lowercase kebab-case matching ${TOPIC_ID_RE.source}`,
      400,
      { topic },
    )
  }
  return topic
}

export function collapseTopicDescription(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim()
}

export function deriveTopicDescription(body: string): string {
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    const headingStripped = trimmed.replace(/^#+\s*/, '').trim()
    const collapsed = collapseTopicDescription(headingStripped || trimmed)
    if (collapsed !== '') {
      return collapsed.length > MAX_TOPIC_DESCRIPTION_CHARS
        ? `${collapsed.slice(0, MAX_TOPIC_DESCRIPTION_CHARS - 1)}…`
        : collapsed
    }
  }
  return ''
}

function unescapeDoubleQuoted(inner: string): string {
  try {
    const parsed: unknown = JSON.parse(`"${inner}"`)
    if (typeof parsed === 'string') return parsed
  } catch {
    // Fall back to minimal unescape so malformed quotes never throw.
  }
  return inner.replace(/\\(["\\/nrt])/g, (_m, ch: string) => {
    switch (ch) {
      case 'n':
        return '\n'
      case 'r':
        return '\r'
      case 't':
        return '\t'
      default:
        return ch
    }
  })
}

function parseScalar(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '') return ''
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return unescapeDoubleQuoted(trimmed.slice(1, -1))
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'")
  }
  return trimmed
}

/**
 * Deterministic, zero-dependency parser for topic Markdown files (`---\ndescription: ...\n---\n\n<body>`).
 * Never throws on malformed frontmatter; derives a bounded fallback description when omitted.
 */
export function parseTopicMarkdown(raw: string): { description: string; body: string; hasFrontmatter: boolean } {
  const normalized = raw.replace(/\r\n/g, '\n')
  const openMatch = /^---\n/.exec(normalized)
  if (!openMatch) {
    return { description: deriveTopicDescription(normalized), body: normalized, hasFrontmatter: false }
  }
  const closeIdx = normalized.indexOf('\n---', openMatch[0].length - 1)
  if (closeIdx === -1) {
    return { description: deriveTopicDescription(normalized), body: normalized, hasFrontmatter: false }
  }
  const afterClose = closeIdx + 4
  const nextChar = normalized[afterClose]
  if (nextChar !== undefined && nextChar !== '\n') {
    return { description: deriveTopicDescription(normalized), body: normalized, hasFrontmatter: false }
  }
  const fmBlock = normalized.slice(openMatch[0].length, closeIdx)
  let rawDescription = ''
  for (const line of fmBlock.split('\n')) {
    const match = /^\s*description\s*:(.*)$/.exec(line)
    if (match) {
      rawDescription = parseScalar(match[1] ?? '')
      break
    }
  }
  const body = normalized.slice(afterClose).replace(/^\n{1,2}/, '')
  const collapsed = collapseTopicDescription(rawDescription)
  const bounded =
    collapsed.length > MAX_TOPIC_DESCRIPTION_CHARS
      ? `${collapsed.slice(0, MAX_TOPIC_DESCRIPTION_CHARS - 1)}…`
      : collapsed
  return {
    description: bounded !== '' ? bounded : deriveTopicDescription(body),
    body,
    hasFrontmatter: true,
  }
}

export function serializeTopicMarkdown(description: string, body: string): string {
  const collapsed = collapseTopicDescription(description)
  const normalizedBody = body.replace(/\r\n/g, '\n')
  if (collapsed === '') return normalizedBody
  const bounded =
    collapsed.length > MAX_TOPIC_DESCRIPTION_CHARS
      ? `${collapsed.slice(0, MAX_TOPIC_DESCRIPTION_CHARS - 1)}…`
      : collapsed
  const cleanBody = normalizedBody.replace(/^\n+/, '')
  return `---\ndescription: ${JSON.stringify(bounded)}\n---\n\n${cleanBody}`
}

/**
 * Only top-level conversations (`parentConversationId === undefined`) participate in `MEMORY.md`
 * injection and `update_memory`. Delegated child sessions (subagents, workflow agents, swarm
 * workers) receive only the task context passed by their parent, stay lean
 * without paying per-turn memory token tax, and cannot concurrently mutate Profile-wide memory.
 */
export function isMemorySessionEligible(
  conversation: Pick<ConversationSummary, 'parentConversationId'>,
): boolean {
  return conversation.parentConversationId === undefined
}

async function readMemoryFile(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new HelmxError('not_found', `memory file does not exist: ${path}`, 404, { path })
    }
    throw error
  }
}

async function assertNotSymlink(path: string): Promise<void> {
  try {
    const st = await lstat(path)
    if (st.isSymbolicLink()) {
      throw new HelmxError('memory_path_escape', `refusing symbolic link in memory storage: ${path}`, 403, { path })
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
}

function hashOf(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

function snapshotHashOf(coreMemory: string, topics: ReadonlyArray<{ topic: string; raw: string }>): string {
  return hashOf(JSON.stringify([coreMemory, topics.map((t) => [t.topic, t.raw])]))
}

function memoryLimitError(
  profileId: string,
  wouldBe: number,
  mode: 'append' | 'replace',
  inputLength: number,
  target = 'MEMORY.md',
  limit = MAX_MEMORY_CHARS,
): HelmxError {
  return new HelmxError(
    'memory_limit_exceeded',
    `${target} would reach ${wouldBe} chars after the write, over the cap of ${limit}; please trim before writing (use a full replace to consolidate long-term memory)`,
    400,
    { profileId, target, wouldBe, limit, mode, inputLength },
  )
}

function topicLimitError(profileId: string, wouldBe: number): HelmxError {
  return new HelmxError(
    'memory_topic_limit_exceeded',
    `Profile '${profileId}' would reach ${wouldBe} topic memory files, over the limit of ${MAX_TOPICS_PER_PROFILE}; consolidate or delete unused topics first`,
    400,
    { profileId, wouldBe, limit: MAX_TOPICS_PER_PROFILE },
  )
}

interface RawTopicEntry {
  detail: MemoryTopicDetail
  raw: string
}

export class MemoryStore {
  constructor(private readonly host: MemoryFileHost) {}

  private async memoryPath(profileId: string): Promise<string> {
    return join(await this.host.profiles.directory(profileId), 'MEMORY.md')
  }

  private async topicsDir(profileId: string): Promise<string> {
    return join(await this.host.profiles.directory(profileId), 'memory')
  }

  private async topicPath(profileId: string, topic: string): Promise<string> {
    return join(await this.topicsDir(profileId), `${assertTopicId(topic)}.md`)
  }

  private async readTopicsInternal(profileId: string): Promise<RawTopicEntry[]> {
    const dir = await this.topicsDir(profileId)
    await assertNotSymlink(dir)
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const items: RawTopicEntry[] = []
    for (const entry of entries) {
      if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith('.md')) continue
      const slug = entry.name.slice(0, -3)
      if (!isValidTopicId(slug)) continue
      const filePath = join(dir, entry.name)
      await assertNotSymlink(filePath)
      const [raw, fileStat] = await Promise.all([readFile(filePath, 'utf8'), stat(filePath)])
      const parsed = parseTopicMarkdown(raw)
      items.push({
        raw,
        detail: {
          topic: slug,
          description: parsed.description,
          chars: parsed.body.length,
          updatedAt: Math.trunc(fileStat.mtimeMs),
          content: parsed.body,
        },
      })
    }
    items.sort((a, b) => a.detail.topic.localeCompare(b.detail.topic))
    return items
  }

  /**
   * Check and initialize MEMORY.md inside the file lock: write MEMORY_DEFAULT when absent.
   * Returns the current full text (returned as-is when it exists, never overwriting user content).
   */
  async ensureMemory(profileId: string): Promise<string> {
    const path = await this.memoryPath(profileId)
    return this.host.withFileLock(path, async () => {
      const current = await readMemoryFile(path).catch((err: unknown) => {
        if (err instanceof HelmxError && err.code === 'not_found') return undefined
        throw err
      })
      if (current !== undefined) return current
      await this.host.atomicWriteFile(path, MEMORY_DEFAULT)
      return MEMORY_DEFAULT
    })
  }

  /** Read the full text of `MEMORY.md`; throws `404 not_found` when missing. */
  async getMemory(profileId: string): Promise<string> {
    return readMemoryFile(await this.memoryPath(profileId))
  }

  /** Read `MEMORY.md` together with its content hash. */
  async readMemoryWithHash(profileId: string): Promise<{ content: string; hash: string }> {
    const content = await readMemoryFile(await this.memoryPath(profileId))
    return { content, hash: hashOf(content) }
  }

  /** List all valid L1 topic summaries for a Profile (sorted alphabetically by slug). */
  async listTopics(profileId: string): Promise<MemoryTopicSummary[]> {
    const entries = await this.readTopicsInternal(profileId)
    return entries.map(({ detail: { content: _content, ...summary } }) => summary)
  }

  /** Read a single L1 topic (`404 not_found` when absent, `403 memory_path_escape` on symlink). */
  async getTopic(profileId: string, topic: string): Promise<MemoryTopicDetail> {
    const dir = await this.topicsDir(profileId)
    await assertNotSymlink(dir)
    const path = await this.topicPath(profileId, topic)
    await assertNotSymlink(path)
    const raw = await readMemoryFile(path)
    const fileStat = await stat(path)
    const parsed = parseTopicMarkdown(raw)
    return {
      topic,
      description: parsed.description,
      chars: parsed.body.length,
      updatedAt: Math.trunc(fileStat.mtimeMs),
      content: parsed.body,
    }
  }

  /** Read `MEMORY.md` + all L1 topics together with their combined CAS hash. */
  async readSnapshotWithHash(profileId: string): Promise<MemorySnapshot> {
    const memory = await readMemoryFile(await this.memoryPath(profileId))
    const entries = await this.readTopicsInternal(profileId)
    return {
      memory,
      topics: entries.map((e) => e.detail),
      hash: snapshotHashOf(
        memory,
        entries.map((e) => ({ topic: e.detail.topic, raw: e.raw })),
      ),
    }
  }

  /**
   * Atomically update MEMORY.md: replace swaps the whole content; append appends (keeping the trailing newline).
   * Enforces the redacted 4,000-char cap inside the Profile file lock.
   */
  async updateMemory(
    profileId: string,
    text: string,
    mode: 'append' | 'replace',
  ): Promise<string> {
    if (typeof text !== 'string') throw new Error('memory text must be a string')
    const path = await this.memoryPath(profileId)
    return this.host.withFileLock(path, async () => {
      let rawNext: string
      if (mode === 'replace') {
        rawNext = text
      } else {
        let current = ''
        try {
          current = await readMemoryFile(path)
        } catch (err) {
          if (!(err instanceof HelmxError && err.code === 'not_found')) throw err
        }
        rawNext = current.endsWith('\n') || current === '' ? current + text : current + '\n' + text
      }
      const next = this.host.redact(rawNext)
      if (next.length > MAX_MEMORY_CHARS) {
        throw memoryLimitError(profileId, next.length, mode, this.host.redact(text).length)
      }
      await this.host.atomicWriteFile(path, next)
      return next
    })
  }

  /**
   * Atomically create or update an L1 topic file under `memory/<topic>.md`.
   * Enforces topic slug safety, symlink rejection, 32-topic cap, 120-char description, and 8,000-char redacted body cap.
   */
  async updateTopic(
    profileId: string,
    topic: string,
    input: { text: string; mode: 'append' | 'replace'; description?: string },
  ): Promise<MemoryTopicDetail> {
    const slug = assertTopicId(topic)
    if (typeof input.text !== 'string') throw new Error('topic memory text must be a string')
    const lockPath = await this.memoryPath(profileId)
    const dir = await this.topicsDir(profileId)
    const path = join(dir, `${slug}.md`)
    return this.host.withFileLock(lockPath, async () => {
      await assertNotSymlink(dir)
      await assertNotSymlink(path)
      let existingRaw: string | undefined
      try {
        existingRaw = await readFile(path, 'utf8')
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      }
      const existingTopics = await this.readTopicsInternal(profileId)
      if (existingRaw === undefined && existingTopics.length >= MAX_TOPICS_PER_PROFILE) {
        throw topicLimitError(profileId, existingTopics.length + 1)
      }
      const parsedExisting = existingRaw !== undefined ? parseTopicMarkdown(existingRaw) : undefined
      const rawBody =
        input.mode === 'replace' || parsedExisting === undefined || parsedExisting.body === ''
          ? input.text
          : parsedExisting.body.endsWith('\n')
            ? parsedExisting.body + input.text
            : parsedExisting.body + '\n' + input.text
      const body = this.host.redact(rawBody)
      if (body.length > MAX_TOPIC_CHARS) {
        throw memoryLimitError(
          profileId,
          body.length,
          input.mode,
          this.host.redact(input.text).length,
          slug,
          MAX_TOPIC_CHARS,
        )
      }

      let description: string
      if (input.description !== undefined) {
        const redactedDesc = collapseTopicDescription(this.host.redact(input.description))
        if (redactedDesc.length > MAX_TOPIC_DESCRIPTION_CHARS) {
          throw new HelmxError(
            'validation_error',
            `topic description exceeds ${MAX_TOPIC_DESCRIPTION_CHARS} chars (got ${redactedDesc.length})`,
            400,
            { topic: slug, length: redactedDesc.length, limit: MAX_TOPIC_DESCRIPTION_CHARS },
          )
        }
        description = redactedDesc !== '' ? redactedDesc : deriveTopicDescription(body)
      } else if (parsedExisting !== undefined && parsedExisting.hasFrontmatter && parsedExisting.description !== '') {
        description = collapseTopicDescription(this.host.redact(parsedExisting.description)).slice(
          0,
          MAX_TOPIC_DESCRIPTION_CHARS,
        )
      } else {
        description = deriveTopicDescription(body)
      }

      await mkdir(dir, { recursive: true })
      const serialized = serializeTopicMarkdown(description, body)
      await this.host.atomicWriteFile(path, serialized)
      const fileStat = await stat(path)
      return {
        topic: slug,
        description,
        chars: body.length,
        updatedAt: Math.trunc(fileStat.mtimeMs),
        content: body,
      }
    })
  }

  /** Delete an L1 topic file under `memory/<topic>.md` (`404 not_found` when missing). */
  async deleteTopic(profileId: string, topic: string): Promise<{ deleted: true; topic: string }> {
    const slug = assertTopicId(topic)
    const lockPath = await this.memoryPath(profileId)
    const dir = await this.topicsDir(profileId)
    const path = join(dir, `${slug}.md`)
    return this.host.withFileLock(lockPath, async () => {
      await assertNotSymlink(dir)
      await assertNotSymlink(path)
      try {
        await unlink(path)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new HelmxError('not_found', `memory topic '${slug}' does not exist`, 404, { profileId, topic: slug })
        }
        throw error
      }
      return { deleted: true, topic: slug }
    })
  }

  /**
   * Case-insensitive multi-term AND keyword search across `MEMORY.md` and all `memory/<topic>.md` files.
   * Supports whitespace-separated terms and quoted phrases (all terms must appear in the file or its description).
   */
  async searchMemory(
    profileId: string,
    query: string,
    options?: MemorySearchOptions,
  ): Promise<MemorySearchMatch[]> {
    const { results } = await this.searchMemoryPage(profileId, query, options)
    return results
  }

  /** Paginated/capped variant of {@link searchMemory} returning `{ results, hasMore }`. */
  async searchMemoryPage(
    profileId: string,
    query: string,
    options?: MemorySearchOptions,
  ): Promise<MemorySearchResult> {
    const trimmed = typeof query === 'string' ? query.trim() : ''
    const terms = splitSearchTerms(trimmed).map((t) => t.toLowerCase()).filter(Boolean)
    if (trimmed === '' || terms.length === 0) {
      throw new HelmxError('validation_error', 'search query must be a non-empty string', 400, {})
    }
    const maxResults =
      options?.limit !== undefined
        ? Math.max(1, Math.min(200, Math.floor(options.limit)))
        : 30
    const scanText = (
      text: string,
      description?: string,
    ): Array<{ line: number; preview: string }> => {
      const combinedLower = `${description ?? ''}\n${text}`.toLowerCase()
      if (!terms.every((term) => combinedLower.includes(term))) {
        return []
      }
      const hits: Array<{ line: number; preview: string; score: number }> = []
      if (description) {
        const descLower = description.toLowerCase()
        const descMatches = terms.filter((term) => descLower.includes(term)).length
        if (descMatches > 0) {
          const preview = collapseTopicDescription(this.host.redact(description)).slice(0, 200)
          hits.push({ line: 0, preview, score: descMatches })
        }
      }
      const lines = text.split(/\r?\n/)
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]!
        const lineLower = line.toLowerCase()
        let matched = 0
        for (const term of terms) {
          if (lineLower.includes(term)) matched += 1
        }
        if (matched === 0) continue
        const redacted = collapseTopicDescription(this.host.redact(line))
        hits.push({
          line: i + 1,
          preview: redacted.length > 200 ? `${redacted.slice(0, 199)}…` : redacted,
          score: matched,
        })
      }
      hits.sort((a, b) => b.score - a.score || a.line - b.line)
      return hits.slice(0, 5).map(({ line, preview }) => ({ line, preview }))
    }

    const results: MemorySearchMatch[] = []
    let hasMore = false
    const pushMatch = (match: MemorySearchMatch): boolean => {
      if (results.length >= maxResults) {
        hasMore = true
        return false
      }
      results.push(match)
      return true
    }

    try {
      const core = await readMemoryFile(await this.memoryPath(profileId))
      const coreHits = scanText(core)
      if (coreHits.length > 0) pushMatch({ target: 'MEMORY.md', matches: coreHits })
    } catch (error) {
      if (!(error instanceof HelmxError && error.code === 'not_found')) throw error
    }

    if (!hasMore) {
      const topics = await this.readTopicsInternal(profileId)
      for (const entry of topics) {
        const hits = scanText(entry.detail.content, entry.detail.description)
        if (hits.length > 0) {
          const kept = pushMatch({
            target: entry.detail.topic,
            description: entry.detail.description,
            matches: hits,
          })
          if (!kept) break
        }
      }
    }
    return { results, hasMore }
  }

  /**
   * Single-file Dream CAS write-back (`MEMORY.md` only, hashed via `readMemoryWithHash`).
   */
  async commitDreamMemory(
    profileId: string,
    expectedHash: string,
    next: string,
    opts?: { guard?: () => boolean },
  ): Promise<DreamCommitResult> {
    if (typeof next !== 'string') throw new Error('memory text must be a string')
    const path = await this.memoryPath(profileId)
    return this.host.withFileLock(path, async () => {
      let current: string
      try {
        current = await readMemoryFile(path)
      } catch (err) {
        if (err instanceof HelmxError && err.code === 'not_found') return { applied: false }
        throw err
      }
      if (hashOf(current) !== expectedHash) return { applied: false }
      if (opts?.guard !== undefined && !opts.guard()) return { applied: false, guarded: true }
      const redacted = this.host.redact(next)
      if (redacted.length > MAX_MEMORY_CHARS) {
        throw memoryLimitError(profileId, redacted.length, 'replace', redacted.length)
      }
      await this.host.atomicWriteFile(path, redacted)
      return { applied: true, writtenChars: redacted.length }
    })
  }

  /**
   * Multi-file Dream CAS write-back across `MEMORY.md` and `memory/<topic>.md` inside a single lock.
   * Re-reads and validates all targets + caps before writing any file; returns `{ applied: false }`
   * on hash mismatch or vanished `MEMORY.md`, `{ applied: false, guarded: true }` when disabled mid-lock.
   */
  async commitDreamSnapshot(
    profileId: string,
    expectedHash: string,
    patch: DreamMemoryCommitPatch,
    opts?: { guard?: () => boolean },
  ): Promise<DreamCommitResult> {
    if (typeof patch.memory !== 'string') throw new Error('memory text must be a string')
    const path = await this.memoryPath(profileId)
    const dir = await this.topicsDir(profileId)
    return this.host.withFileLock(path, async () => {
      let current: string
      try {
        current = await readMemoryFile(path)
      } catch (err) {
        if (err instanceof HelmxError && err.code === 'not_found') return { applied: false }
        throw err
      }
      const existingTopics = await this.readTopicsInternal(profileId)
      const currentHash = snapshotHashOf(
        current,
        existingTopics.map((e) => ({ topic: e.detail.topic, raw: e.raw })),
      )
      if (currentHash !== expectedHash) return { applied: false }
      if (opts?.guard !== undefined && !opts.guard()) return { applied: false, guarded: true }

      const redactedCore = this.host.redact(patch.memory)
      if (redactedCore.length > MAX_MEMORY_CHARS) {
        throw memoryLimitError(profileId, redactedCore.length, 'replace', redactedCore.length)
      }

      const ops = patch.topics ?? []
      const seenSlugs = new Set<string>()
      const resultingTopics = new Set(existingTopics.map((e) => e.detail.topic))
      const preparedUpserts: Array<{ path: string; content: string }> = []
      const preparedDeletes: string[] = []

      await assertNotSymlink(dir)
      for (const op of ops) {
        const slug = assertTopicId(op.topic)
        if (seenSlugs.has(slug)) {
          throw new HelmxError('validation_error', `duplicate dream topic operation for '${slug}'`, 400, { topic: slug })
        }
        seenSlugs.add(slug)
        const topicFile = join(dir, `${slug}.md`)
        await assertNotSymlink(topicFile)

        if (op.op === 'upsert') {
          const redactedBody = this.host.redact(op.content)
          if (redactedBody.length > MAX_TOPIC_CHARS) {
            throw memoryLimitError(profileId, redactedBody.length, 'replace', redactedBody.length, slug, MAX_TOPIC_CHARS)
          }
          const redactedDesc = collapseTopicDescription(this.host.redact(op.description))
          const desc =
            redactedDesc !== ''
              ? redactedDesc.length > MAX_TOPIC_DESCRIPTION_CHARS
                ? `${redactedDesc.slice(0, MAX_TOPIC_DESCRIPTION_CHARS - 1)}…`
                : redactedDesc
              : deriveTopicDescription(redactedBody)
          resultingTopics.add(slug)
          preparedUpserts.push({ path: topicFile, content: serializeTopicMarkdown(desc, redactedBody) })
        } else {
          if (resultingTopics.has(slug)) {
            resultingTopics.delete(slug)
            preparedDeletes.push(topicFile)
          }
        }
      }

      if (resultingTopics.size > MAX_TOPICS_PER_PROFILE) {
        throw topicLimitError(profileId, resultingTopics.size)
      }

      await this.host.atomicWriteFile(path, redactedCore)
      if (preparedUpserts.length > 0) {
        await mkdir(dir, { recursive: true })
      }
      for (const item of preparedUpserts) {
        await this.host.atomicWriteFile(item.path, item.content)
      }
      for (const delPath of preparedDeletes) {
        await unlink(delPath).catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        })
      }

      return {
        applied: true,
        writtenChars: redactedCore.length,
        topicsUpserted: preparedUpserts.length,
        topicsDeleted: preparedDeletes.length,
        topicCount: resultingTopics.size,
      }
    })
  }
}
