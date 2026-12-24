/** Pure skill bundle contracts: id validation, SKILL.md frontmatter parser, slash-invocation parser, and progressive file index formatting. */
import type { SkillOrigin, SkillSummary } from './assets.js'
import { targetPathShape } from './target-path.js'

export const SKILL_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/
export const SKILL_SLASH_COMMAND_PREFIX = '/skill:' as const
export const MAX_SKILL_INVOCATIONS_PER_INPUT = 5 as const
export const MAX_SKILL_FILE_BYTES = 256 * 1024
export const MAX_CUSTOM_SKILL_REFERENCES = 100

export type LeadingSkillInvocationsParseResult =
  | { readonly kind: 'none' }
  | { readonly kind: 'invalid'; readonly rawToken: string; readonly reason: string }
  | { readonly kind: 'match'; readonly skillIds: readonly string[]; readonly remainder: string }

export interface SkillBundleAsset {
  id: string
  skillMd: string
  references: Record<string, string>
}

export interface EnsureSkillOptions {
  deferOwnerReconcile?: boolean
}

export interface CustomSkillSaveInput {
  skillMd: string
  references?: Readonly<Record<string, string>>
}

export interface SkillFrontmatterField {
  key: string
  value: string
}

export interface SkillFrontmatter {
  name: string
  description: string
  managedByPlugin?: string
}

export interface FormatSkillFilesIndexOptions {
  readonly maxFlatFiles?: number
  readonly maxDirFiles?: number
}

export function assertSkillId(id: string): void {
  if (!SKILL_ID_PATTERN.test(id)) throw new Error(`illegal skill id: ${id}`)
}

/** Parse leading `/skill:<id>` run from human input; deduplicates IDs and caps at `MAX_SKILL_INVOCATIONS_PER_INPUT`. */
export function parseLeadingSkillInvocations(text: string): LeadingSkillInvocationsParseResult {
  let cursor = text.trimStart()
  if (!cursor.startsWith(SKILL_SLASH_COMMAND_PREFIX)) return { kind: 'none' }
  const skillIds: string[] = []
  while (cursor.startsWith(SKILL_SLASH_COMMAND_PREFIX)) {
    const rawId = /^\S*/.exec(cursor.slice(SKILL_SLASH_COMMAND_PREFIX.length))?.[0] ?? ''
    const rawToken = `${SKILL_SLASH_COMMAND_PREFIX}${rawId}`
    if (rawId === '') return { kind: 'invalid', rawToken, reason: 'missing skill id after /skill:' }
    try {
      assertSkillId(rawId)
    } catch (err) {
      return { kind: 'invalid', rawToken, reason: err instanceof Error ? err.message : String(err) }
    }
    if (!skillIds.includes(rawId)) {
      if (skillIds.length >= MAX_SKILL_INVOCATIONS_PER_INPUT) {
        return { kind: 'invalid', rawToken, reason: `at most ${MAX_SKILL_INVOCATIONS_PER_INPUT} skills per message` }
      }
      skillIds.push(rawId)
    }
    cursor = cursor.slice(SKILL_SLASH_COMMAND_PREFIX.length + rawId.length).trimStart()
  }
  return { kind: 'match', skillIds, remainder: cursor.trim() }
}

/** Validate a relative path inside a skill bundle (forbids absolute paths, traversal, backslashes, NUL, and special chars). */
export function assertSafeSkillRelativePath(input: string): string {
  if (input.includes('\\')) throw new Error(`illegal path (backslash): ${input}`)
  if (input.includes('\0')) throw new Error('illegal path (contains NUL)')
  if (input === '' || input === '.') throw new Error('path cannot be empty')
  if (input.startsWith('/')) throw new Error(`forbidden absolute path: ${input}`)
  for (const seg of input.split('/')) {
    if (seg === '' || seg === '.') throw new Error(`illegal path segment: ${input}`)
    if (seg === '..') throw new Error(`forbidden path traversal: ${input}`)
    if (/[\s/?#]/.test(seg)) throw new Error(`illegal path segment: ${input}`)
  }
  return input
}

function stripQuotedScalar(value: string): string {
  if (value.length < 2) return value
  const first = value[0]
  const last = value[value.length - 1]
  if ((first !== '"' || last !== '"') && (first !== "'" || last !== "'")) return value
  const inner = value.slice(1, -1)
  return first === '"' ? inner.replace(/\\"/g, '"').replace(/\\\\/g, '\\') : inner.replace(/''/g, "'")
}

/** Parse minimal YAML frontmatter lines (single-line scalars and `>`/`>-`/`|`/`|-` block scalars) preserving order and duplicates. */
export function parseSkillFrontmatterLines(lines: readonly string[]): SkillFrontmatterField[] {
  const fields: SkillFrontmatterField[] = []
  for (let i = 0; i < lines.length; i++) {
    const m = /^([A-Za-z_][A-Za-z0-9_-]*):\s*(.*)$/.exec(lines[i]!)
    if (!m?.[1]) continue
    const inline = (m[2] ?? '').trim()
    if (inline === '>' || inline === '>-' || inline === '|' || inline === '|-') {
      const block: string[] = []
      let indent = -1
      for (let j = i + 1; j < lines.length; j++) {
        const raw = lines[j]!
        if (raw.trim() === '') { block.push(''); continue }
        const leading = raw.length - raw.trimStart().length
        if (indent === -1) indent = leading
        if (leading < indent) break
        block.push(raw.slice(indent))
        i = j
      }
      while (block.length > 0 && block[block.length - 1] === '') block.pop()
      const value = inline.startsWith('>') ? block.map((l) => l.trim()).filter(Boolean).join(' ') : block.join('\n')
      fields.push({ key: m[1], value: value.trim() })
    } else {
      fields.push({ key: m[1], value: stripQuotedScalar(inline) })
    }
  }
  return fields
}

/** Parse top YAML frontmatter `name`, `description`, and optional `managedByPlugin` from SKILL.md. */
export function parseSkillFrontmatter(text: string): SkillFrontmatter {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  if (!match) return { name: '', description: '' }
  const fields = new Map<string, string>()
  for (const f of parseSkillFrontmatterLines((match[1] ?? '').split(/\r?\n/))) fields.set(f.key, f.value)
  const managedRaw = fields.get('managedByPlugin')
  if (managedRaw === '') {
    throw new Error('SKILL.md frontmatter managedByPlugin value is empty (when present, it must be a non-empty plugin ID)')
  }
  return {
    name: fields.get('name') ?? '',
    description: fields.get('description') ?? '',
    ...(managedRaw !== undefined ? { managedByPlugin: managedRaw } : {}),
  }
}

const DEFAULT_MAX_FLAT_SKILL_FILES = 20
const DEFAULT_MAX_SKILL_DIR_FILES = 8
const MAX_COLLAPSED_DIR_PREVIEW_ITEMS = 3

const compareLex = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)
const normalizeNonNegInt = (v: number | undefined, fallback: number): number =>
  v === undefined || !Number.isFinite(v) ? fallback : Math.max(0, Math.floor(v))
const pushMap = (map: Map<string, string[]>, key: string, val: string): void => {
  const bucket = map.get(key)
  if (bucket) bucket.push(val)
  else map.set(key, [val])
}

function formatCollapsedDirSummary(dirPath: string, relativeFiles: readonly string[], includeExpandHint: boolean): string {
  const directFiles: string[] = []
  const subDirs = new Set<string>()
  for (const rel of relativeFiles) {
    const slash = rel.indexOf('/')
    if (slash === -1) directFiles.push(rel)
    else subDirs.add(rel.slice(0, slash))
  }
  directFiles.sort(compareLex)
  const preview = [...directFiles, ...[...subDirs].sort(compareLex).map((n) => `${n}/...`)].slice(0, MAX_COLLAPSED_DIR_PREVIEW_ITEMS)
  const count = relativeFiles.length
  return `${dirPath}/ (${count === 1 ? '1 file' : `${count} files`}: ${preview.join(', ')}${includeExpandHint ? ' — pass path to load_skill to list' : ''})`
}

/** Progressive directory folding for `<skill_files>` prompt blocks (pure, deterministic). */
export function formatSkillFilesIndex(references: readonly string[], options?: FormatSkillFilesIndexOptions): string {
  if (references.length === 0) return ''
  const maxFlat = normalizeNonNegInt(options?.maxFlatFiles, DEFAULT_MAX_FLAT_SKILL_FILES)
  const maxDir = normalizeNonNegInt(options?.maxDirFiles, DEFAULT_MAX_SKILL_DIR_FILES)
  const sorted = [...references].sort(compareLex)
  if (sorted.length <= maxFlat && !sorted.some((r) => r.startsWith('helmx/plugins/'))) return sorted.join('\n')

  const buckets: [string[], string[], string[], string[], string[], string[]] = [[], [], [], [], [], []]
  const pluginGroups = new Map<string, string[]>()
  const remainingGroups = new Map<string, string[]>()

  for (const ref of sorted) {
    const segs = ref.split('/')
    const first = segs[0]!
    if (segs.length === 1) buckets[0].push(ref)
    else if (first === 'references' && segs.length === 2) buckets[1].push(ref)
    else if (first === 'workflows' && segs.length === 2) buckets[2].push(ref)
    else if (ref === 'helmx/kit.json') buckets[3].push(ref)
    else if (first === 'helmx' && segs[1] === 'profiles') buckets[4].push(ref)
    else if (first === 'helmx' && segs[1] === 'templates') buckets[5].push(ref)
    else if (first === 'helmx' && segs[1] === 'plugins' && segs.length >= 4) {
      pushMap(pluginGroups, `helmx/plugins/${segs[2]!}`, segs.slice(3).join('/'))
    } else {
      const groupDir = (first === 'references' || first === 'workflows' || first === 'helmx') && segs.length >= 3
        ? `${first}/${segs[1]!}`
        : first
      pushMap(remainingGroups, groupDir, ref)
    }
  }

  const uncollapsed: string[] = []
  const collapsed: Array<{ readonly dir: string; readonly line: string }> = []
  for (const [dir, rels] of pluginGroups) collapsed.push({ dir, line: formatCollapsedDirSummary(dir, rels, true) })
  for (const [dir, paths] of remainingGroups) {
    if (paths.length > maxDir) {
      collapsed.push({ dir, line: formatCollapsedDirSummary(dir, paths.map((p) => p.slice(dir.length + 1)), true) })
    } else {
      uncollapsed.push(...paths)
    }
  }
  uncollapsed.sort(compareLex)
  collapsed.sort((a, b) => compareLex(a.dir, b.dir))
  return [...buckets.flat(), ...uncollapsed, ...collapsed.map((e) => e.line)].join('\n')
}

/** Expand a skill-relative directory prefix one level deep from a skill's `references` list. */
export function expandSkillDirectoryPrefix(
  references: readonly string[],
  rawPath: string,
  options?: { readonly maxDirFiles?: number },
): { prefix: string; listing: string } | undefined {
  let dir: string
  try {
    dir = assertSafeSkillRelativePath(rawPath.endsWith('/') ? rawPath.slice(0, -1) : rawPath)
  } catch {
    return undefined
  }
  const prefix = `${dir}/`
  const maxDir = normalizeNonNegInt(options?.maxDirFiles, DEFAULT_MAX_SKILL_DIR_FILES)
  const directFiles: string[] = []
  const subDirFiles = new Map<string, string[]>()

  for (const ref of references) {
    if (!ref.startsWith(prefix)) continue
    const rest = ref.slice(prefix.length)
    if (rest === '') continue
    const slash = rest.indexOf('/')
    if (slash === -1) directFiles.push(ref)
    else pushMap(subDirFiles, rest.slice(0, slash), rest.slice(slash + 1))
  }
  if (directFiles.length === 0 && subDirFiles.size === 0) return undefined

  directFiles.sort(compareLex)
  const subDirLines = [...subDirFiles.keys()].sort(compareLex).map((sub) => {
    const rels = subDirFiles.get(sub)!
    return formatCollapsedDirSummary(`${dir}/${sub}`, rels, rels.length > maxDir)
  })
  return { prefix, listing: [...directFiles, ...subDirLines].join('\n') }
}

export interface SkillScanIssue {
  message: string
  skillId?: string
  location?: { nodeId: string; directory?: string }
  error?: { code: string; status: number }
}

/** Identity is local to a filesystem. A losing ID claim cannot consume a directory. */
export function rankSkillCandidates<T extends { summary: SkillSummary; directory: string }>(candidates: readonly T[]) {
  const winners = new Map<string, T>()
  const claimed = new Set<string>()
  const keyOf = ({ directory, summary }: T) => `${summary.origin?.nodeId ?? 'local'}\0${targetPathShape(directory) === 'win32' ? directory.toLowerCase() : directory}`
  for (const candidate of candidates) {
    const { id } = candidate.summary
    const key = keyOf(candidate)
    if (winners.has(id) || claimed.has(key)) continue
    winners.set(id, candidate)
    claimed.add(key)
  }
  const shadows = new Map<string, SkillOrigin[]>()
  const reported = new Map<string, Set<string>>()
  for (const candidate of candidates) {
    const { id, origin } = candidate.summary
    const winner = winners.get(id)
    const key = keyOf(candidate)
    if (!winner || !origin || keyOf(winner) === key) continue
    let seen = reported.get(id)
    if (!seen) reported.set(id, seen = new Set())
    if (seen.has(key)) continue
    seen.add(key)
    let list = shadows.get(id)
    if (!list) shadows.set(id, list = [])
    list.push(origin)
  }
  return { winners, shadows }
}

export function formatSkillOrigin(origin: SkillOrigin): string {
  return `${origin.nodeId} ${origin.path}${origin.resolvedDirectory !== undefined ? ` → ${origin.resolvedDirectory}` : ''}`
}
