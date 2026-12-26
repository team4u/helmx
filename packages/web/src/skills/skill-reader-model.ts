import type { SkillFilePresentation } from '@helmx/protocol/browser'
import { detectLanguage } from '../conversation/code-language.js'
import type { WebMessageTranslator } from '../i18n/catalog.js'

export const SKILL_MAIN_FILENAME = 'SKILL.md'
export const SKILL_FILE_PICKER_FLAT_MAX_FILES = 8

export interface SkillFileEntry { path: string; fileName: string; meta: string; displayPath: string; presentation?: SkillFilePresentation }
export interface SkillFileGroup { key: string; label: string; icon: string; items: SkillFileEntry[] }
export interface SkillFileGroupedResult { groups: SkillFileGroup[]; flatItems: SkillFileEntry[]; totalCount: number }
export interface SkillReferenceSummary { totalCount: number; referenceCount: number; workflowCount: number }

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

export function buildSkillFileList(references: readonly string[] | null | undefined, t: WebMessageTranslator, presentation?: ReadonlyMap<string, SkillFilePresentation>): SkillFileEntry[] {
  const refs = Array.isArray(references) ? references.filter((r): r is string => typeof r === 'string' && r.trim() !== '') : []
  return [
    { path: '', fileName: SKILL_MAIN_FILENAME, meta: t('skills.reader.mainFile'), displayPath: SKILL_MAIN_FILENAME },
    ...refs.map((ref) => {
      const fileName = skillFileBasename(ref) || ref
      const info = presentation?.get(ref)
      return { path: ref, fileName, meta: ref.slice(0, ref.length - fileName.length) || './', displayPath: ref, ...(info && { presentation: info }) }
    }),
  ]
}

export function summarizeSkillReferences(references: readonly string[] | null | undefined, presentation?: ReadonlyMap<string, SkillFilePresentation>): SkillReferenceSummary {
  const refs = Array.isArray(references) ? references.filter((r): r is string => typeof r === 'string' && r.trim() !== '') : []
  let referenceCount = 0, workflowCount = 0
  for (const ref of refs) {
    if (presentation?.has(ref)) continue
    if (normRel(ref).startsWith('workflows/')) workflowCount += 1
    else referenceCount += 1
  }
  return { totalCount: refs.length, referenceCount, workflowCount }
}

export function shouldUseGroupedSkillFilePicker(files: readonly SkillFileEntry[]): boolean {
  if (files.length <= 1) return false
  if (files.length > SKILL_FILE_PICKER_FLAT_MAX_FILES) return true
  const dirs = new Set<string>()
  for (let i = 1; i < files.length; i++) { dirs.add(skillFileDirectory(files[i]!.path)); if (dirs.size > 1) return true }
  return false
}

function skillFileGroupKey(entry: SkillFileEntry): string {
  if (entry.path === '') return SKILL_MAIN_FILENAME
  if (entry.presentation) return entry.presentation.group
  const segs = normRel(entry.path).split('/').filter(Boolean)
  return segs.length <= 1 ? './' : `${segs[0]}/`
}

const GROUP_ORDER: Record<string, number> = { [SKILL_MAIN_FILENAME]: 0, './': 5, 'references/': 10, 'workflows/': 20 }
const GROUP_ICONS: Record<string, string> = { [SKILL_MAIN_FILENAME]: 'file-text', 'references/': 'file-text', 'workflows/': 'workflow' }

export function skillFileIconName(path: string): string {
  if (path === '' || isSkillMarkdownFile(path)) return 'file-text'
  return normRel(path).startsWith('workflows/') ? 'workflow' : 'file-code'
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
  const groups = Array.from(byGroup, ([key, items]) => {
    const presentation = items[0]?.presentation
    return { key, label: key, icon: presentation?.groupIcon ?? GROUP_ICONS[key] ?? 'folder', items, order: presentation?.order ?? GROUP_ORDER[key] ?? 70 }
  }).sort((a, b) => a.order - b.order || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  return { groups, flatItems: groups.flatMap((g) => g.items), totalCount: files.length }
}

export function isSkillMarkdownFile(path: string): boolean {
  const name = skillFileBasename(path ?? '') || SKILL_MAIN_FILENAME
  const dot = name.lastIndexOf('.')
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
  return ext === 'md' || ext === 'markdown'
}

export const skillFileLanguage = (path: string): string => detectLanguage(skillFileBasename(path ?? '') || SKILL_MAIN_FILENAME, undefined)
