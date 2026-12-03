/**
 * Pure-function model for the skill file reader.
 *
 * Provides the compact file reader of SkillDetailDrawer and SkillPreviewModal
 * with file list building, directory-grouped tree construction, path keyword
 * filtering, semantic reference counting, Markdown detection, YAML frontmatter
 * parsing, and syntax language derivation. Follows the web Fast Refresh rule:
 * pure functions and constants live here, never in components.
 */
import { parseSkillFrontmatterLines, type SkillFrontmatterField } from '@helmx/protocol/browser'
import { detectLanguage } from '../conversation/code-language.js'
import type { WebMessageTranslator } from '../i18n/catalog.js'

/** Main skill file name (read path convention is the empty string; displayed as SKILL.md). */
export const SKILL_MAIN_FILENAME = 'SKILL.md'

/** Canonical relative path of a companion kit manifest inside a skill directory. */
export const SKILL_KIT_MANIFEST_PATH = 'helmx/kit.json'

/** Maximum total file count (including main SKILL.md) for the lightweight flat Select when references share one directory level. */
export const SKILL_FILE_PICKER_FLAT_MAX_FILES = 8

/** One skill file entry in the reader. */
export interface SkillFileEntry {
  /** Read path: the empty string means the main SKILL.md */
  path: string
  /** Short file name (basename) for dropdown options and the toolbar label */
  fileName: string
  /** Directory / origin hint (e.g. 'references/' or the main-file label) */
  meta: string
  /** Full relative path (title hints and single-file display) */
  displayPath: string
}

/** HelmxIcon names used for directory group headers in the grouped file picker. */
export type SkillFileGroupIcon = 'file-text' | 'folder' | 'workflow' | 'boxes' | 'bot' | 'layers' | 'puzzle'

/** HelmxIcon names used for individual file entries in the reader toolbar and picker. */
export type SkillFileEntryIcon = 'file-text' | 'file-code' | 'workflow' | 'boxes'

/** One logical directory group in the searchable file picker. */
export interface SkillFileGroup {
  /** Stable directory group identifier (e.g. 'SKILL.md', 'references/', 'helmx/plugins/review-panel/'). */
  key: string
  /** Display label shown in the group header. */
  label: string
  /** Icon name resolved through HelmxIcon (zero emoji). */
  icon: SkillFileGroupIcon
  /** Matching file entries in deterministic display order. */
  items: SkillFileEntry[]
}

/** Grouped file tree paired with its flattened item order for keyboard navigation. */
export interface SkillFileGroupedResult {
  groups: SkillFileGroup[]
  flatItems: SkillFileEntry[]
  totalCount: number
}

/** Semantic breakdown of a skill's `references` paths. */
export interface SkillReferenceSummary {
  /** Total valid non-empty reference entries. */
  totalCount: number
  /** Reference docs / supporting files excluding `workflows/` and companion kit (`helmx/`) files. */
  referenceCount: number
  /** Companion workflow script count under `workflows/`. */
  workflowCount: number
  /** Files under `helmx/` belonging to a companion kit (counted only when `helmx/kit.json` exists). */
  kitFileCount: number
  /** Whether `helmx/kit.json` is present in `skill.references`. */
  hasKit: boolean
}

function normalizeSkillRelPath(raw: string): string {
  const trimmed = raw.trim().replace(/\\/g, '/')
  return trimmed.startsWith('./') ? trimmed.slice(2) : trimmed
}

/** Take the path basename (query-string tolerant; an empty path returns ''). */
export function skillFileBasename(path: string): string {
  const normalized = (path ?? '').split('?')[0]?.split('#')[0] ?? ''
  const idx = normalized.lastIndexOf('/')
  return idx >= 0 ? normalized.slice(idx + 1) : normalized
}

/** Directory prefix of a relative skill path (including trailing '/', or '' for root-level files). */
export function skillFileDirectory(path: string): string {
  const normalized = normalizeSkillRelPath(path ?? '')
  const idx = normalized.lastIndexOf('/')
  return idx >= 0 ? normalized.slice(0, idx + 1) : ''
}

/**
 * Build the skill file list: the main SKILL.md first, then references in
 * their original order. Empty and non-string reference entries are filtered
 * so the list is always valid.
 */
export function buildSkillFileList(
  references: readonly string[] | null | undefined,
  t: WebMessageTranslator,
): SkillFileEntry[] {
  const refs = Array.isArray(references)
    ? references.filter((ref): ref is string => typeof ref === 'string' && ref.trim() !== '')
    : []
  const main: SkillFileEntry = {
    path: '',
    fileName: SKILL_MAIN_FILENAME,
    meta: t('skills.reader.mainFile'),
    displayPath: SKILL_MAIN_FILENAME,
  }
  const rest = refs.map((ref) => {
    const fileName = skillFileBasename(ref) || ref
    const dir = ref.slice(0, ref.length - fileName.length)
    return { path: ref, fileName, meta: dir || './', displayPath: ref }
  })
  return [main, ...rest]
}

/**
 * Summarize `skill.references` semantically into reference document count,
 * companion `workflows/` script count, and whether `helmx/kit.json` is bundled.
 */
export function summarizeSkillReferences(
  references: readonly string[] | null | undefined,
): SkillReferenceSummary {
  const refs = Array.isArray(references)
    ? references
        .filter((ref): ref is string => typeof ref === 'string' && ref.trim() !== '')
        .map(normalizeSkillRelPath)
    : []
  if (refs.length === 0) {
    return { totalCount: 0, referenceCount: 0, workflowCount: 0, kitFileCount: 0, hasKit: false }
  }
  const hasKit = refs.some((ref) => ref === SKILL_KIT_MANIFEST_PATH)
  let referenceCount = 0
  let workflowCount = 0
  let kitFileCount = 0
  for (const ref of refs) {
    if (ref.startsWith('workflows/')) {
      workflowCount += 1
    } else if (hasKit && (ref === SKILL_KIT_MANIFEST_PATH || ref.startsWith('helmx/'))) {
      kitFileCount += 1
    } else {
      referenceCount += 1
    }
  }
  return {
    totalCount: refs.length,
    referenceCount,
    workflowCount,
    kitFileCount,
    hasKit,
  }
}

/**
 * Whether the reader toolbar should upgrade from the lightweight `<Select>` to
 * the searchable directory-grouped `<Popover>`:
 * - `files.length <= 1`: static label (returns false);
 * - `files.length > 8`: always use grouped searchable popover;
 * - references spanning > 1 directory level (e.g. `references/` + `workflows/`
 *   or nested subdirectories): use grouped searchable popover.
 */
export function shouldUseGroupedSkillFilePicker(files: readonly SkillFileEntry[]): boolean {
  if (files.length <= 1) return false
  if (files.length > SKILL_FILE_PICKER_FLAT_MAX_FILES) return true
  const refDirs = new Set<string>()
  for (let i = 1; i < files.length; i += 1) {
    const entry = files[i]!
    refDirs.add(skillFileDirectory(entry.path))
    if (refDirs.size > 1) return true
  }
  return false
}

/** Derive the logical directory group key for a skill file entry. */
export function skillFileGroupKey(entry: Pick<SkillFileEntry, 'path'>): string {
  if (entry.path === '') return SKILL_MAIN_FILENAME
  const normalized = normalizeSkillRelPath(entry.path)
  const segments = normalized.split('/').filter(Boolean)
  if (segments.length <= 1) return './'
  const first = segments[0]!
  if (first === 'references') return 'references/'
  if (first === 'workflows') return 'workflows/'
  if (first === 'helmx') {
    if (segments.length === 2) return 'helmx/'
    const second = segments[1]!
    if (second === 'profiles') return 'helmx/profiles/'
    if (second === 'templates') return 'helmx/templates/'
    if (second === 'plugins' && segments.length >= 4) {
      return `helmx/plugins/${segments[2]!}/`
    }
    return `helmx/${second}/`
  }
  return `${first}/`
}

function skillFileGroupOrder(groupKey: string): number {
  if (groupKey === SKILL_MAIN_FILENAME) return 0
  if (groupKey === './') return 5
  if (groupKey === 'references/') return 10
  if (groupKey === 'workflows/') return 20
  if (groupKey === 'helmx/') return 30
  if (groupKey === 'helmx/profiles/') return 40
  if (groupKey === 'helmx/templates/') return 50
  if (groupKey.startsWith('helmx/plugins/')) return 60
  if (groupKey.startsWith('helmx/')) return 65
  return 70
}

/** Derive the restrained HelmxIcon name for a directory group header. */
export function skillFileGroupIcon(groupKey: string): SkillFileGroupIcon {
  if (groupKey === SKILL_MAIN_FILENAME || groupKey === 'references/') return 'file-text'
  if (groupKey === 'workflows/') return 'workflow'
  if (groupKey === 'helmx/') return 'boxes'
  if (groupKey === 'helmx/profiles/') return 'bot'
  if (groupKey === 'helmx/templates/') return 'layers'
  if (groupKey.startsWith('helmx/plugins/')) return 'puzzle'
  return 'folder'
}

/** Derive the HelmxIcon name for an individual skill file entry. */
export function skillFileIconName(path: string): SkillFileEntryIcon {
  if (path === '' || isSkillMarkdownFile(path)) return 'file-text'
  const normalized = normalizeSkillRelPath(path)
  if (normalized === SKILL_KIT_MANIFEST_PATH) return 'boxes'
  if (normalized.startsWith('workflows/')) return 'workflow'
  return 'file-code'
}

/**
 * Derive the concise secondary directory hint shown under an item inside its
 * directory group (strips the redundant group prefix so nested paths like
 * `reviewer/` or `client/` stay readable in narrow 520px drawers).
 */
export function skillFileGroupItemMeta(entry: SkillFileEntry, groupKey: string): string {
  if (entry.path === '') return entry.meta
  const normalized = normalizeSkillRelPath(entry.path)
  const dir = skillFileDirectory(normalized)
  if (groupKey === './') return ''
  if (dir === groupKey) return ''
  if (dir.startsWith(groupKey)) return dir.slice(groupKey.length)
  return dir
}

/**
 * Filter skill file entries by whitespace-separated path/name keywords
 * (case-insensitive; every token must match the relative path, basename, or meta).
 */
export function filterSkillFileEntries(
  files: readonly SkillFileEntry[],
  query: string,
): SkillFileEntry[] {
  const tokens = (query ?? '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
  if (tokens.length === 0) return [...files]
  return files.filter((entry) => {
    const haystack = `${entry.displayPath} ${entry.fileName} ${entry.meta}`.toLowerCase()
    return tokens.every((token) => haystack.includes(token))
  })
}

/**
 * Filter and group skill files into logical directory groups (`SKILL.md`,
 * `references/`, `workflows/`, `helmx/`, `helmx/profiles/`, `helmx/templates/`,
 * `helmx/plugins/<id>/`, and other subdirectories) in deterministic order.
 */
export function buildSkillFileGroups(
  files: readonly SkillFileEntry[],
  query: string = '',
): SkillFileGroupedResult {
  const matched = filterSkillFileEntries(files, query)
  const byGroup = new Map<string, SkillFileEntry[]>()
  for (const entry of matched) {
    const key = skillFileGroupKey(entry)
    const bucket = byGroup.get(key)
    if (bucket !== undefined) {
      bucket.push(entry)
    } else {
      byGroup.set(key, [entry])
    }
  }
  const sortedKeys = Array.from(byGroup.keys()).sort((a, b) => {
    const orderDiff = skillFileGroupOrder(a) - skillFileGroupOrder(b)
    if (orderDiff !== 0) return orderDiff
    return a < b ? -1 : a > b ? 1 : 0
  })
  const groups: SkillFileGroup[] = []
  const flatItems: SkillFileEntry[] = []
  for (const key of sortedKeys) {
    const items = byGroup.get(key) ?? []
    groups.push({
      key,
      label: key,
      icon: skillFileGroupIcon(key),
      items,
    })
    for (const item of items) flatItems.push(item)
  }
  return {
    groups,
    flatItems,
    totalCount: files.length,
  }
}

/** Whether the file renders as Markdown (the empty string means the main SKILL.md). */
export function isSkillMarkdownFile(path: string): boolean {
  const name = skillFileBasename(path ?? '') || SKILL_MAIN_FILENAME
  const dot = name.lastIndexOf('.')
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
  return ext === 'md' || ext === 'markdown'
}

/** Parsed top frontmatter of SKILL.md: the field sequence and the body after the fence. */
export interface SkillFrontmatterDoc {
  fields: SkillFrontmatterField[]
  body: string
}

/** Parse the top YAML frontmatter of SKILL.md (--- ... --- / ... fences) into a
 * field sequence and body. Field values come from the @helmx/protocol
 * parseSkillFrontmatterLines reader (the same rules as the kernel catalog),
 * bounded to the fence body so the closing fence never leaks into a value.
 * Returns null when the fence is missing or unclosed; callers fall back to the
 * raw text — the body is never truncated. */
export function extractSkillFrontmatter(text: string): SkillFrontmatterDoc | null {
  const lines = text.split(/\r?\n/)
  if (lines[0] === undefined || lines[0]!.trim() !== '---') return null
  const end = lines.findIndex((line, i) => i > 0 && (line.trim() === '---' || line.trim() === '...'))
  if (end === -1) return null
  const fields = parseSkillFrontmatterLines(lines.slice(1, end))
  const rest = lines.slice(end + 1)
  while (rest.length > 0 && rest[0]!.trim() === '') rest.shift()
  return { fields, body: rest.join('\n') }
}

/**
 * Derive the syntax highlighting language of a skill file (consumed by source
 * mode and code files): derived from the file suffix, the main skill file
 * derives as markdown from SKILL.md; returns '' when unrecognized.
 */
export function skillFileLanguage(path: string): string {
  return detectLanguage(skillFileBasename(path ?? '') || SKILL_MAIN_FILENAME, undefined)
}
