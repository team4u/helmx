import { detectLanguage } from '../conversation/code-language.js'
import type { WebMessageTranslator } from '../i18n/catalog.js'

export const SKILL_MAIN_FILENAME = 'SKILL.md'
export const SKILL_KIT_MANIFEST_PATH = 'helmx/kit.json'
export const SKILL_FILE_PICKER_FLAT_MAX_FILES = 8

export interface SkillFileEntry {
  path: string
  fileName: string
  meta: string
  displayPath: string
}

export type SkillFileGroupIcon = 'file-text' | 'folder' | 'workflow' | 'boxes' | 'bot' | 'layers' | 'puzzle'
export type SkillFileEntryIcon = 'file-text' | 'file-code' | 'workflow' | 'boxes'

export interface SkillFileGroup {
  key: string
  label: string
  icon: SkillFileGroupIcon
  items: SkillFileEntry[]
}

export interface SkillFileGroupedResult {
  groups: SkillFileGroup[]
  flatItems: SkillFileEntry[]
  totalCount: number
}

export interface SkillReferenceSummary {
  totalCount: number
  referenceCount: number
  workflowCount: number
  kitFileCount: number
  hasKit: boolean
}

const normalizeSkillRelPath = (raw: string): string => {
  const trimmed = raw.trim().replace(/\\/g, '/')
  return trimmed.startsWith('./') ? trimmed.slice(2) : trimmed
}

export function skillFileBasename(path: string): string {
  const normalized = (path ?? '').split('?')[0]?.split('#')[0] ?? ''
  const idx = normalized.lastIndexOf('/')
  return idx >= 0 ? normalized.slice(idx + 1) : normalized
}

export function skillFileDirectory(path: string): string {
  const normalized = normalizeSkillRelPath(path ?? '')
  const idx = normalized.lastIndexOf('/')
  return idx >= 0 ? normalized.slice(0, idx + 1) : ''
}

export function buildSkillFileList(
  references: readonly string[] | null | undefined,
  t: WebMessageTranslator,
): SkillFileEntry[] {
  const refs = Array.isArray(references)
    ? references.filter((ref): ref is string => typeof ref === 'string' && ref.trim() !== '')
    : []
  return [
    { path: '', fileName: SKILL_MAIN_FILENAME, meta: t('skills.reader.mainFile'), displayPath: SKILL_MAIN_FILENAME },
    ...refs.map((ref) => {
      const fileName = skillFileBasename(ref) || ref
      const dir = ref.slice(0, ref.length - fileName.length)
      return { path: ref, fileName, meta: dir || './', displayPath: ref }
    }),
  ]
}

export function summarizeSkillReferences(references: readonly string[] | null | undefined): SkillReferenceSummary {
  const refs = Array.isArray(references)
    ? references.filter((ref): ref is string => typeof ref === 'string' && ref.trim() !== '').map(normalizeSkillRelPath)
    : []
  const hasKit = refs.some((ref) => ref === SKILL_KIT_MANIFEST_PATH)
  let referenceCount = 0
  let workflowCount = 0
  let kitFileCount = 0
  for (const ref of refs) {
    if (ref.startsWith('workflows/')) workflowCount += 1
    else if (hasKit && (ref === SKILL_KIT_MANIFEST_PATH || ref.startsWith('helmx/'))) kitFileCount += 1
    else referenceCount += 1
  }
  return { totalCount: refs.length, referenceCount, workflowCount, kitFileCount, hasKit }
}

export function shouldUseGroupedSkillFilePicker(files: readonly SkillFileEntry[]): boolean {
  if (files.length <= 1) return false
  if (files.length > SKILL_FILE_PICKER_FLAT_MAX_FILES) return true
  const refDirs = new Set<string>()
  for (let i = 1; i < files.length; i += 1) {
    refDirs.add(skillFileDirectory(files[i]!.path))
    if (refDirs.size > 1) return true
  }
  return false
}

export function skillFileGroupKey(entry: Pick<SkillFileEntry, 'path'>): string {
  if (entry.path === '') return SKILL_MAIN_FILENAME
  const segments = normalizeSkillRelPath(entry.path).split('/').filter(Boolean)
  if (segments.length <= 1) return './'
  const [first, second, third] = segments
  if (first === 'helmx') {
    if (segments.length === 2) return 'helmx/'
    if (second === 'plugins' && segments.length >= 4) return `helmx/plugins/${third!}/`
    return `helmx/${second!}/`
  }
  return `${first!}/`
}

const GROUP_ORDER: Record<string, number> = {
  [SKILL_MAIN_FILENAME]: 0,
  './': 5,
  'references/': 10,
  'workflows/': 20,
  'helmx/': 30,
  'helmx/profiles/': 40,
  'helmx/templates/': 50,
}

const skillFileGroupOrder = (key: string): number =>
  GROUP_ORDER[key] ?? (key.startsWith('helmx/plugins/') ? 60 : key.startsWith('helmx/') ? 65 : 70)

const GROUP_ICONS: Record<string, SkillFileGroupIcon> = {
  [SKILL_MAIN_FILENAME]: 'file-text',
  'references/': 'file-text',
  'workflows/': 'workflow',
  'helmx/': 'boxes',
  'helmx/profiles/': 'bot',
  'helmx/templates/': 'layers',
}

export const skillFileGroupIcon = (groupKey: string): SkillFileGroupIcon =>
  GROUP_ICONS[groupKey] ?? (groupKey.startsWith('helmx/plugins/') ? 'puzzle' : 'folder')

export function skillFileIconName(path: string): SkillFileEntryIcon {
  if (path === '' || isSkillMarkdownFile(path)) return 'file-text'
  const normalized = normalizeSkillRelPath(path)
  if (normalized === SKILL_KIT_MANIFEST_PATH) return 'boxes'
  if (normalized.startsWith('workflows/')) return 'workflow'
  return 'file-code'
}

export function skillFileGroupItemMeta(entry: SkillFileEntry, groupKey: string): string {
  if (entry.path === '') return entry.meta
  const dir = skillFileDirectory(normalizeSkillRelPath(entry.path))
  if (groupKey === './' || dir === groupKey) return ''
  return dir.startsWith(groupKey) ? dir.slice(groupKey.length) : dir
}

export function filterSkillFileEntries(files: readonly SkillFileEntry[], query: string): SkillFileEntry[] {
  const tokens = (query ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return [...files]
  return files.filter((entry) => {
    const haystack = `${entry.displayPath} ${entry.fileName} ${entry.meta}`.toLowerCase()
    return tokens.every((token) => haystack.includes(token))
  })
}

export function buildSkillFileGroups(files: readonly SkillFileEntry[], query: string = ''): SkillFileGroupedResult {
  const byGroup = new Map<string, SkillFileEntry[]>()
  for (const entry of filterSkillFileEntries(files, query)) {
    const key = skillFileGroupKey(entry)
    const bucket = byGroup.get(key)
    if (bucket) bucket.push(entry)
    else byGroup.set(key, [entry])
  }
  const sortedKeys = Array.from(byGroup.keys()).sort(
    (a, b) => skillFileGroupOrder(a) - skillFileGroupOrder(b) || (a < b ? -1 : a > b ? 1 : 0),
  )
  const groups = sortedKeys.map((key) => ({ key, label: key, icon: skillFileGroupIcon(key), items: byGroup.get(key) ?? [] }))
  return { groups, flatItems: groups.flatMap((g) => g.items), totalCount: files.length }
}

export function isSkillMarkdownFile(path: string): boolean {
  const name = skillFileBasename(path ?? '') || SKILL_MAIN_FILENAME
  const dot = name.lastIndexOf('.')
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
  return ext === 'md' || ext === 'markdown'
}

export const skillFileLanguage = (path: string): string =>
  detectLanguage(skillFileBasename(path ?? '') || SKILL_MAIN_FILENAME, undefined)
