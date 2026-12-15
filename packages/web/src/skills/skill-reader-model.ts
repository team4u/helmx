import { detectLanguage } from '../conversation/code-language.js'
import type { WebMessageTranslator } from '../i18n/catalog.js'

export const SKILL_MAIN_FILENAME = 'SKILL.md'
export const SKILL_KIT_MANIFEST_PATH = 'helmx/kit.json'
export const SKILL_FILE_PICKER_FLAT_MAX_FILES = 8

export interface SkillFileEntry { path: string; fileName: string; meta: string; displayPath: string }
export type SkillFileGroupIcon = 'file-text' | 'folder' | 'workflow' | 'boxes' | 'bot' | 'layers' | 'puzzle'
export type SkillFileEntryIcon = 'file-text' | 'file-code' | 'workflow' | 'boxes'
export interface SkillFileGroup { key: string; label: string; icon: SkillFileGroupIcon; items: SkillFileEntry[] }
export interface SkillFileGroupedResult { groups: SkillFileGroup[]; flatItems: SkillFileEntry[]; totalCount: number }
export interface SkillReferenceSummary { totalCount: number; referenceCount: number; workflowCount: number; kitFileCount: number; hasKit: boolean }

const normRel = (raw: string): string => { const s = raw.trim().replace(/\\/g, '/'); return s.startsWith('./') ? s.slice(2) : s }

export function skillFileBasename(path: string): string {
  const n = (path ?? '').split('?')[0]?.split('#')[0] ?? ''
  const idx = n.lastIndexOf('/')
  return idx >= 0 ? n.slice(idx + 1) : n
}

export function skillFileDirectory(path: string): string {
  const n = normRel(path ?? '')
  const idx = n.lastIndexOf('/')
  return idx >= 0 ? n.slice(0, idx + 1) : ''
}

export function buildSkillFileList(references: readonly string[] | null | undefined, t: WebMessageTranslator): SkillFileEntry[] {
  const refs = Array.isArray(references) ? references.filter((r): r is string => typeof r === 'string' && r.trim() !== '') : []
  return [
    { path: '', fileName: SKILL_MAIN_FILENAME, meta: t('skills.reader.mainFile'), displayPath: SKILL_MAIN_FILENAME },
    ...refs.map((ref) => {
      const fileName = skillFileBasename(ref) || ref
      return { path: ref, fileName, meta: ref.slice(0, ref.length - fileName.length) || './', displayPath: ref }
    }),
  ]
}

export function summarizeSkillReferences(references: readonly string[] | null | undefined): SkillReferenceSummary {
  const refs = Array.isArray(references) ? references.filter((r): r is string => typeof r === 'string' && r.trim() !== '').map(normRel) : []
  const hasKit = refs.some((r) => r === SKILL_KIT_MANIFEST_PATH)
  let referenceCount = 0, workflowCount = 0, kitFileCount = 0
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
  const dirs = new Set<string>()
  for (let i = 1; i < files.length; i++) { dirs.add(skillFileDirectory(files[i]!.path)); if (dirs.size > 1) return true }
  return false
}

export function skillFileGroupKey(entry: Pick<SkillFileEntry, 'path'>): string {
  if (entry.path === '') return SKILL_MAIN_FILENAME
  const segs = normRel(entry.path).split('/').filter(Boolean)
  if (segs.length <= 1) return './'
  const [first, second, third] = segs
  if (first === 'helmx') {
    if (segs.length === 2) return 'helmx/'
    return second === 'plugins' && segs.length >= 4 ? `helmx/plugins/${third!}/` : `helmx/${second!}/`
  }
  return `${first!}/`
}

const GROUP_ORDER: Record<string, number> = {
  [SKILL_MAIN_FILENAME]: 0, './': 5, 'references/': 10, 'workflows/': 20, 'helmx/': 30, 'helmx/profiles/': 40, 'helmx/templates/': 50,
}
const GROUP_ICONS: Record<string, SkillFileGroupIcon> = {
  [SKILL_MAIN_FILENAME]: 'file-text', 'references/': 'file-text', 'workflows/': 'workflow',
  'helmx/': 'boxes', 'helmx/profiles/': 'bot', 'helmx/templates/': 'layers',
}
const skillFileGroupOrder = (key: string): number => GROUP_ORDER[key] ?? (key.startsWith('helmx/plugins/') ? 60 : key.startsWith('helmx/') ? 65 : 70)
export const skillFileGroupIcon = (groupKey: string): SkillFileGroupIcon => GROUP_ICONS[groupKey] ?? (groupKey.startsWith('helmx/plugins/') ? 'puzzle' : 'folder')

export function skillFileIconName(path: string): SkillFileEntryIcon {
  if (path === '' || isSkillMarkdownFile(path)) return 'file-text'
  const n = normRel(path)
  return n === SKILL_KIT_MANIFEST_PATH ? 'boxes' : n.startsWith('workflows/') ? 'workflow' : 'file-code'
}

export function skillFileGroupItemMeta(entry: SkillFileEntry, groupKey: string): string {
  if (entry.path === '') return entry.meta
  const dir = skillFileDirectory(normRel(entry.path))
  return groupKey === './' || dir === groupKey ? '' : dir.startsWith(groupKey) ? dir.slice(groupKey.length) : dir
}

export function filterSkillFileEntries(files: readonly SkillFileEntry[], query: string): SkillFileEntry[] {
  const tokens = (query ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return [...files]
  return files.filter((e) => { const hay = `${e.displayPath} ${e.fileName} ${e.meta}`.toLowerCase(); return tokens.every((tk) => hay.includes(tk)) })
}

export function buildSkillFileGroups(files: readonly SkillFileEntry[], query: string = ''): SkillFileGroupedResult {
  const byGroup = new Map<string, SkillFileEntry[]>()
  for (const entry of filterSkillFileEntries(files, query)) {
    const key = skillFileGroupKey(entry)
    const bucket = byGroup.get(key)
    if (bucket) bucket.push(entry)
    else byGroup.set(key, [entry])
  }
  const groups = Array.from(byGroup.keys())
    .sort((a, b) => skillFileGroupOrder(a) - skillFileGroupOrder(b) || (a < b ? -1 : a > b ? 1 : 0))
    .map((key) => ({ key, label: key, icon: skillFileGroupIcon(key), items: byGroup.get(key) ?? [] }))
  return { groups, flatItems: groups.flatMap((g) => g.items), totalCount: files.length }
}

export function isSkillMarkdownFile(path: string): boolean {
  const name = skillFileBasename(path ?? '') || SKILL_MAIN_FILENAME
  const dot = name.lastIndexOf('.')
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
  return ext === 'md' || ext === 'markdown'
}

export const skillFileLanguage = (path: string): string => detectLanguage(skillFileBasename(path ?? '') || SKILL_MAIN_FILENAME, undefined)
