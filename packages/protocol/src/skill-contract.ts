/**
 * Shared skill bundle contract (single source of truth across packages).
 *
 * The same SKILL.md frontmatter / skill id / in-bundle relative-path validity rules must hold for every
 * discovery source — the Hub dataDir root, the machine-level shared root (~/.agents/skills), and the
 * per-node workspace root (<cwd>/.helmx/skills) — so a skill listed by any catalog is guaranteed readable
 * by load_skill with the exact same vocabulary. Pure dependency-free functions only; shared by the platform
 * skill store (`@helmx/platform` SkillService), the kernel (`load_skill` / node skills) and `@helmx/plugins`
 * without any of them depending on the others.
 */

/** Skill id pattern: 1-64 chars of [A-Za-z0-9._-] starting alphanumerically. */
export const SKILL_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/

/** Leading slash invocation prefix for inline skill expansion (`"/skill:<id> ..."`). */
export const SKILL_SLASH_COMMAND_PREFIX = '/skill:' as const

/** Single human input may reference at most this many distinct skills (`/skill:<id> /skill:<id> ...`). */
export const MAX_SKILL_INVOCATIONS_PER_INPUT = 5 as const

/** Discriminated result of parsing the leading `/skill:<id> [/skill:<id> ...]` run from human input. */
export type LeadingSkillInvocationsParseResult =
  | { readonly kind: 'none' }
  | { readonly kind: 'invalid'; readonly rawToken: string; readonly reason: string }
  | { readonly kind: 'match'; readonly skillIds: readonly string[]; readonly remainder: string }

/** Hard upper bound (256 KiB) for reading or writing a single skill file, matching the kernel's `MAX_NODE_SKILL_FILE_BYTES`. */
export const MAX_SKILL_FILE_BYTES = 256 * 1024

/** Hard upper bound for reference files accepted in a single custom skill save request. */
export const MAX_CUSTOM_SKILL_REFERENCES = 100

/** Managed skill bundle asset (SKILL.md + reference files) bootstrapped by the kernel (`core:*`) or a plugin. */
export interface SkillBundleAsset {
  id: string
  skillMd: string
  /** Reference relative path -> content. */
  references: Record<string, string>
}

export interface EnsureSkillOptions {
  /**
   * When true, defer sweeping retired same-owner skill directories until the caller invokes
   * `reconcileManagedOwners(...)` after a batch bootstrap finishes (prevents delete+recreate
   * churn when one owner registers multiple skills in sequence).
   */
  deferOwnerReconcile?: boolean
}

/** Input payload for creating or updating a user-authored custom skill bundle in `<dataDir>/skills/<id>/`. */
export interface CustomSkillSaveInput {
  skillMd: string
  references?: Readonly<Record<string, string>>
}

/** Validate a skill id; throws on anything else (illegal ids never enter a catalog). */
export function assertSkillId(id: string): void {
  if (!SKILL_ID_PATTERN.test(id)) {
    throw new Error(`illegal skill id: ${id}`)
  }
}

/**
 * Parse the leading run of `/skill:<id>` tokens (PI-style inline skill command): one or more tokens separated
 * only by whitespace, followed by an optional remainder. Only the contiguous run at the very start of the
 * input counts — the first non-`/skill:` fragment ends the run so a `/skill:` mentioned later in the message
 * body is never mistaken for a second invocation. Leading whitespace before the first `/skill:` is ignored.
 * Duplicate ids are collapsed (first occurrence wins, order preserved) so one skill is never inlined twice;
 * the distinct count is capped at `MAX_SKILL_INVOCATIONS_PER_INPUT` to bound how much skill text a single
 * message can inject into the first turn.
 */
export function parseLeadingSkillInvocations(text: string): LeadingSkillInvocationsParseResult {
  const trimmedStart = text.trimStart()
  if (!trimmedStart.startsWith(SKILL_SLASH_COMMAND_PREFIX)) {
    return { kind: 'none' }
  }
  const skillIds: string[] = []
  let cursor = trimmedStart
  while (cursor.startsWith(SKILL_SLASH_COMMAND_PREFIX)) {
    const rawId = /^\S*/.exec(cursor.slice(SKILL_SLASH_COMMAND_PREFIX.length))?.[0] ?? ''
    const rawToken = `${SKILL_SLASH_COMMAND_PREFIX}${rawId}`
    if (rawId === '') {
      return { kind: 'invalid', rawToken, reason: 'missing skill id after /skill:' }
    }
    try {
      assertSkillId(rawId)
    } catch (err) {
      return {
        kind: 'invalid',
        rawToken,
        reason: err instanceof Error ? err.message : String(err),
      }
    }
    if (!skillIds.includes(rawId)) {
      if (skillIds.length >= MAX_SKILL_INVOCATIONS_PER_INPUT) {
        return {
          kind: 'invalid',
          rawToken,
          reason: `at most ${MAX_SKILL_INVOCATIONS_PER_INPUT} skills per message`,
        }
      }
      skillIds.push(rawId)
    }
    cursor = cursor.slice(SKILL_SLASH_COMMAND_PREFIX.length + rawId.length).trimStart()
  }
  return { kind: 'match', skillIds, remainder: cursor.trim() }
}

/**
 * Validate a relative path inside a skill bundle: forbids absolute paths, `..` segments, backslashes,
 * control characters, empty segments, and whitespace/`?`/`#` inside segments. Allows nested relative
 * paths like `SKILL.md` and `references/...`. Returns the input unchanged on success.
 */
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

/** Strip symmetric leading/trailing single or double quotes from a YAML single-line scalar (unescaping " and \
 * in double quotes and '' in single quotes; asymmetric quotes are kept verbatim without guessing). */
function stripQuotedScalar(value: string): string {
  if (value.length < 2) return value
  const first = value[0]
  const last = value[value.length - 1]
  if ((first !== '"' || last !== '"') && (first !== "'" || last !== "'")) return value
  const inner = value.slice(1, -1)
  if (first === '"') return inner.replace(/\\"/g, '"').replace(/\\\\/g, '\\')
  return inner.replace(/''/g, "'")
}

/** One `key: value` field of SKILL.md frontmatter in original YAML order (duplicate keys are kept). */
export interface SkillFrontmatterField {
  key: string
  value: string
}

/**
 * Parse frontmatter lines into ordered fields; the single value-syntax reader shared by the kernel catalog
 * (parseSkillFrontmatter) and the Web skill reader, so both always see the same text. Supports the minimal YAML
 * subset used by pi ecosystem shared skills (~/.agents/skills): single-line scalars (stripping symmetric outer
 * quotes) and block scalars—folded > / >- (trims consecutive indented lines and joins with spaces for long
 * single-line descriptions) and literal | / |- (strips common indent and joins with newlines); advanced YAML
 * syntax (anchors/lists/nesting, etc.) is unsupported. A block scalar ends at the first line indented less than
 * its first non-empty line and never runs past the given lines, so callers bound `lines` to the fence body to
 * keep the closing fence out of a value. Lines matching no key (comments, blanks) are skipped.
 */
export function parseSkillFrontmatterLines(lines: readonly string[]): SkillFrontmatterField[] {
  const fields: SkillFrontmatterField[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const m = /^([A-Za-z_][A-Za-z0-9_-]*):\s*(.*)$/.exec(line)
    if (m === null || m[1] === undefined) continue
    const key = m[1]
    const inline = (m[2] ?? '').trim()
    // Block scalar: > / >- / | / |- spans consecutive indented lines until a line indented less than the first non-empty line.
    if (inline === '>' || inline === '>-' || inline === '|' || inline === '|-') {
      const block: string[] = []
      let indent = -1
      for (let j = i + 1; j < lines.length; j++) {
        const raw = lines[j]!
        if (raw.trim() === '') {
          block.push('')
          continue
        }
        const leading = raw.length - raw.trimStart().length
        if (indent === -1) indent = leading
        if (leading < indent) break
        block.push(raw.slice(indent))
        i = j
      }
      while (block.length > 0 && block[block.length - 1] === '') block.pop()
      const value = inline.startsWith('>')
        ? block.map((l) => l.trim()).filter((l) => l !== '').join(' ')
        : block.join('\n')
      fields.push({ key, value: value.trim() })
      continue
    }
    fields.push({ key, value: stripQuotedScalar(inline) })
  }
  return fields
}

/** Parsed SKILL.md frontmatter fields. */
export interface SkillFrontmatter {
  name: string
  description: string
  managedByPlugin?: string
}

/**
 * Parse top YAML frontmatter name/description/managedByPlugin from SKILL.md (defaults to id/empty when omitted);
 * values follow parseSkillFrontmatterLines and duplicate keys keep the last occurrence.
 * Only accepts the current field name managedByPlugin (no legacy aliases); a present key with an empty value is invalid
 * and throws explicitly rather than fabricating ownerless data (honest failure, no silent fallback).
 */
export function parseSkillFrontmatter(text: string): SkillFrontmatter {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  if (match === null) return { name: '', description: '' }
  const fields = new Map<string, string>()
  for (const field of parseSkillFrontmatterLines((match[1] ?? '').split(/\r?\n/))) {
    fields.set(field.key, field.value)
  }
  const managedRaw = fields.get('managedByPlugin')
  if (managedRaw !== undefined && managedRaw === '') {
    throw new Error(`SKILL.md frontmatter managedByPlugin value is empty (when present, it must be a non-empty plugin ID)`)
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

/** Options controlling progressive directory folding in `formatSkillFilesIndex`. */
export interface FormatSkillFilesIndexOptions {
  /** Maximum number of references printed flat when no `helmx/plugins/` path is present (default 20). */
  readonly maxFlatFiles?: number
  /** Maximum number of files in a remaining subdirectory before folding into a summary line (default 8). */
  readonly maxDirFiles?: number
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function normalizeNonNegativeInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.max(0, Math.floor(value))
}

/**
 * Format a directory summary line from paths relative to `dirPath` (e.g. `plugin.json`, `dist-client/client.mjs`).
 * Direct files are ordered ahead of nested subdirectories (both sorted deterministically), showing at most 3 preview items.
 */
function formatCollapsedDirSummary(
  dirPath: string,
  relativeFiles: readonly string[],
  includeExpandHint: boolean,
): string {
  const directFiles: string[] = []
  const subDirs = new Set<string>()
  for (const rel of relativeFiles) {
    const slash = rel.indexOf('/')
    if (slash === -1) {
      directFiles.push(rel)
    } else {
      subDirs.add(rel.slice(0, slash))
    }
  }
  directFiles.sort(compareLex)
  const sortedSubDirs = [...subDirs].sort(compareLex).map((name) => `${name}/...`)
  const preview = [...directFiles, ...sortedSubDirs].slice(0, MAX_COLLAPSED_DIR_PREVIEW_ITEMS)
  const count = relativeFiles.length
  const countLabel = count === 1 ? '1 file' : `${count} files`
  const hint = includeExpandHint ? ' — pass path to load_skill to list' : ''
  return `${dirPath}/ (${countLabel}: ${preview.join(', ')}${hint})`
}

/**
 * Progressive directory folding for `<skill_files>` prompt blocks (pure, deterministic):
 * - When `references.length <= maxFlatFiles` (default 20) and no `helmx/plugins/` entry is present,
 *   prints every path flat one per line in deterministic lexicographical order.
 * - Otherwise prioritizes top-level files, first-level `references/*`, first-level `workflows/*`,
 *   `helmx/kit.json`, `helmx/profiles/**`, and `helmx/templates/**` verbatim; collapses every
 *   `helmx/plugins/<pluginId>/` and any remaining subdirectory with `> maxDirFiles` (default 8) files
 *   into a single summary line with up to 3 representative preview items.
 */
export function formatSkillFilesIndex(
  references: readonly string[],
  options?: FormatSkillFilesIndexOptions,
): string {
  if (references.length === 0) return ''
  const maxFlatFiles = normalizeNonNegativeInt(options?.maxFlatFiles, DEFAULT_MAX_FLAT_SKILL_FILES)
  const maxDirFiles = normalizeNonNegativeInt(options?.maxDirFiles, DEFAULT_MAX_SKILL_DIR_FILES)
  const sorted = [...references].sort(compareLex)
  const hasPluginFiles = sorted.some((ref) => ref.startsWith('helmx/plugins/'))
  if (sorted.length <= maxFlatFiles && !hasPluginFiles) {
    return sorted.join('\n')
  }

  const topLevelFiles: string[] = []
  const firstLevelReferences: string[] = []
  const firstLevelWorkflows: string[] = []
  const kitManifestFiles: string[] = []
  const kitProfileFiles: string[] = []
  const kitTemplateFiles: string[] = []
  const pluginGroups = new Map<string, string[]>()
  const remainingGroups = new Map<string, string[]>()

  for (const ref of sorted) {
    const segments = ref.split('/')
    if (segments.length === 1) {
      topLevelFiles.push(ref)
      continue
    }
    const first = segments[0]!
    if (first === 'references' && segments.length === 2) {
      firstLevelReferences.push(ref)
      continue
    }
    if (first === 'workflows' && segments.length === 2) {
      firstLevelWorkflows.push(ref)
      continue
    }
    if (ref === 'helmx/kit.json') {
      kitManifestFiles.push(ref)
      continue
    }
    if (first === 'helmx' && segments[1] === 'profiles') {
      kitProfileFiles.push(ref)
      continue
    }
    if (first === 'helmx' && segments[1] === 'templates') {
      kitTemplateFiles.push(ref)
      continue
    }
    if (first === 'helmx' && segments[1] === 'plugins' && segments.length >= 4) {
      const pluginDir = `helmx/plugins/${segments[2]!}`
      const rel = segments.slice(3).join('/')
      const bucket = pluginGroups.get(pluginDir)
      if (bucket !== undefined) bucket.push(rel)
      else pluginGroups.set(pluginDir, [rel])
      continue
    }

    // Group remaining files by their collapsible directory prefix:
    // - under `references/`, `workflows/`, or `helmx/` (whose top-level items are pinned above),
    //   collapse at depth 2 when nested (`references/<subDir>`, `workflows/<subDir>`, `helmx/<subDir>`);
    // - for all other roots (e.g. `assets/**`, `scripts/**`, `templates/**`), collapse at depth 1.
    const groupDir =
      (first === 'references' || first === 'workflows' || first === 'helmx') && segments.length >= 3
        ? `${first}/${segments[1]!}`
        : first
    const bucket = remainingGroups.get(groupDir)
    if (bucket !== undefined) bucket.push(ref)
    else remainingGroups.set(groupDir, [ref])
  }

  const uncollapsedRemaining: string[] = []
  const collapsedEntries: Array<{ readonly dir: string; readonly line: string }> = []

  for (const [pluginDir, relFiles] of pluginGroups.entries()) {
    collapsedEntries.push({
      dir: pluginDir,
      line: formatCollapsedDirSummary(pluginDir, relFiles, true),
    })
  }

  for (const [groupDir, fullPaths] of remainingGroups.entries()) {
    if (fullPaths.length > maxDirFiles) {
      const prefix = `${groupDir}/`
      const relFiles = fullPaths.map((p) => p.slice(prefix.length))
      collapsedEntries.push({
        dir: groupDir,
        line: formatCollapsedDirSummary(groupDir, relFiles, true),
      })
    } else {
      for (const p of fullPaths) uncollapsedRemaining.push(p)
    }
  }

  uncollapsedRemaining.sort(compareLex)
  collapsedEntries.sort((a, b) => compareLex(a.dir, b.dir))

  return [
    ...topLevelFiles,
    ...firstLevelReferences,
    ...firstLevelWorkflows,
    ...kitManifestFiles,
    ...kitProfileFiles,
    ...kitTemplateFiles,
    ...uncollapsedRemaining,
    ...collapsedEntries.map((entry) => entry.line),
  ].join('\n')
}

/**
 * Expand a skill-relative directory prefix one level deep from a skill's `references` list:
 * - Normalizes an optional trailing `/` and validates safety via `assertSafeSkillRelativePath`
 *   (invalid or unsafe paths return `undefined` without matching);
 * - Matches entries starting with `${dir}/`; returns `undefined` when no entry matches;
 * - Lists direct files verbatim (sorted deterministically) followed by direct subdirectories
 *   with file counts (subdirectories exceeding `maxDirFiles`, default 8, include the `load_skill` expand hint).
 */
export function expandSkillDirectoryPrefix(
  references: readonly string[],
  rawPath: string,
  options?: { readonly maxDirFiles?: number },
): { prefix: string; listing: string } | undefined {
  const trimmed = rawPath.endsWith('/') ? rawPath.slice(0, -1) : rawPath
  let dir: string
  try {
    dir = assertSafeSkillRelativePath(trimmed)
  } catch {
    return undefined
  }
  const prefix = `${dir}/`
  const maxDirFiles = normalizeNonNegativeInt(options?.maxDirFiles, DEFAULT_MAX_SKILL_DIR_FILES)
  const directFiles: string[] = []
  const subDirFiles = new Map<string, string[]>()

  for (const ref of references) {
    if (!ref.startsWith(prefix)) continue
    const rest = ref.slice(prefix.length)
    if (rest === '') continue
    const slash = rest.indexOf('/')
    if (slash === -1) {
      directFiles.push(ref)
    } else {
      const subName = rest.slice(0, slash)
      const subRel = rest.slice(slash + 1)
      const bucket = subDirFiles.get(subName)
      if (bucket !== undefined) bucket.push(subRel)
      else subDirFiles.set(subName, [subRel])
    }
  }

  if (directFiles.length === 0 && subDirFiles.size === 0) {
    return undefined
  }

  directFiles.sort(compareLex)
  const sortedSubDirNames = [...subDirFiles.keys()].sort(compareLex)
  const subDirLines = sortedSubDirNames.map((subName) => {
    const relFiles = subDirFiles.get(subName)!
    return formatCollapsedDirSummary(`${dir}/${subName}`, relFiles, relFiles.length > maxDirFiles)
  })

  return {
    prefix,
    listing: [...directFiles, ...subDirLines].join('\n'),
  }
}
