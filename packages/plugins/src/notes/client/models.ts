/**
 * Pure client-side data models, folder/tag/search filtering, relative Markdown
 * link resolution, and formatting helpers for `builtin:notes` (`NotesLibraryScreen`).
 * Zero React/DOM dependencies; Fast Refresh friendly.
 */
import type { HelmxLocale } from '@helmx/protocol/browser'

export const NOTES_CLIENT_PLUGIN_ID = 'builtin:notes' as const
export const NOTES_CLIENT_PROFILE_ID = 'notes' as const
export const NOTES_CLIENT_META_DOC = 'meta' as const
export const NOTES_STREAM_BATCH_SIZE = 80
export const NOTES_LIST_TAB_KEY = '__list__' as const
export const NOTES_TABS_STORAGE_KEY = 'helmx:notes-tabs:v1' as const
const MAX_PERSISTED_NOTE_TABS = 24

export interface NoteSummary {
  path: string
  title: string
  excerpt: string
  tags: string[]
  capturedAt?: string
  modifiedAt: number
  size: number
  folder: string
}

export interface NoteTreeNode {
  name: string
  path: string
  kind: 'dir' | 'file'
  count?: number
  title?: string
  modifiedAt?: number
  children?: NoteTreeNode[]
}

export interface NoteTagCount {
  tag: string
  count: number
}

export interface NotesIndexResult {
  vaultDir: string
  notes: NoteSummary[]
  tree: NoteTreeNode[]
  tags: NoteTagCount[]
}

export interface NoteMetadataField {
  key: string
  value?: string
  items?: string[]
}

export interface NoteReadResult {
  path: string
  title: string
  content: string
  body: string
  rawRecord?: string
  tags: string[]
  capturedAt?: string
  extraFields?: NoteMetadataField[]
  modifiedAt: number
  size: number
  sha256: string
}

export interface NoteSaveResult {
  path: string
  sha256: string
  modifiedAt: number
  size: number
}

export interface NotesMetaDoc {
  rev?: number
}

export interface FolderSegment {
  label: string
  path: string
}

export function readMetaRev(doc: unknown): number {
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) return 0
  const rev = (doc as NotesMetaDoc).rev
  return typeof rev === 'number' && Number.isFinite(rev) ? rev : 0
}

export function normalizeFolderParam(raw: string | undefined): string {
  if (raw === undefined) return ''
  return raw
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\/{2,}/g, '/')
}

export function isNoteInFolder(note: NoteSummary, folder: string): boolean {
  if (folder === '') return true
  return note.folder === folder || note.folder.startsWith(`${folder}/`)
}

export function sortNotesByModifiedDesc(notes: readonly NoteSummary[]): NoteSummary[] {
  return [...notes].sort((a, b) => b.modifiedAt - a.modifiedAt || a.path.localeCompare(b.path))
}

export function filterNotesByFolder(notes: readonly NoteSummary[], folder: string): NoteSummary[] {
  if (folder === '') return sortNotesByModifiedDesc(notes)
  return sortNotesByModifiedDesc(notes.filter((note) => isNoteInFolder(note, folder)))
}

export function computeScopedTagCounts(notes: readonly NoteSummary[]): NoteTagCount[] {
  const map = new Map<string, number>()
  for (const item of notes) {
    for (const tag of item.tags) {
      map.set(tag, (map.get(tag) ?? 0) + 1)
    }
  }
  return [...map.entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))
}

export function matchesSearchQuery(note: NoteSummary, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase()
  if (q === '') return true
  const haystack = [note.title, note.path, note.excerpt, ...note.tags].join('\n').toLowerCase()
  const tokens = q.split(/\s+/).filter(Boolean)
  return tokens.every((tok) => haystack.includes(tok))
}

export function filterScopedNotes(
  notes: readonly NoteSummary[],
  options: { folder: string; tag: string; query: string },
): NoteSummary[] {
  const activeTag = options.tag.trim()
  const filtered = notes.filter((item) => {
    if (!isNoteInFolder(item, options.folder)) return false
    if (activeTag !== '' && !item.tags.includes(activeTag)) return false
    return matchesSearchQuery(item, options.query)
  })
  return sortNotesByModifiedDesc(filtered)
}

export function filterNoteTree(
  nodes: readonly NoteTreeNode[],
  rawQuery: string,
  summaryByPath: ReadonlyMap<string, NoteSummary>,
): NoteTreeNode[] {
  const q = rawQuery.trim()
  if (q === '') return [...nodes]
  const out: NoteTreeNode[] = []
  for (const node of nodes) {
    if (node.kind === 'file') {
      const summary = summaryByPath.get(node.path)
      if (summary !== undefined) {
        if (matchesSearchQuery(summary, q)) out.push(node)
      } else {
        const lower = q.toLowerCase()
        if (
          node.name.toLowerCase().includes(lower) ||
          node.path.toLowerCase().includes(lower) ||
          (node.title !== undefined && node.title.toLowerCase().includes(lower))
        ) {
          out.push(node)
        }
      }
      continue
    }
    const filteredChildren = filterNoteTree(node.children ?? [], q, summaryByPath)
    if (filteredChildren.length > 0) {
      out.push({
        ...node,
        count: countTreeFiles(filteredChildren),
        children: filteredChildren,
      })
    }
  }
  return out
}

export function countTreeFiles(nodes: readonly NoteTreeNode[]): number {
  let total = 0
  for (const node of nodes) {
    if (node.kind === 'file') total += 1
    else total += countTreeFiles(node.children ?? [])
  }
  return total
}

export function collectAllDirPaths(nodes: readonly NoteTreeNode[]): string[] {
  const out: string[] = []
  for (const node of nodes) {
    if (node.kind === 'dir') {
      out.push(node.path)
      if (node.children !== undefined) {
        out.push(...collectAllDirPaths(node.children))
      }
    }
  }
  return out
}

export function splitFolderSegments(folder: string): FolderSegment[] {
  const normalized = normalizeFolderParam(folder)
  if (normalized === '') return []
  const parts = normalized.split('/')
  const segments: FolderSegment[] = []
  let acc = ''
  for (const part of parts) {
    acc = acc === '' ? part : `${acc}/${part}`
    segments.push({ label: part, path: acc })
  }
  return segments
}

export function getParentFolder(notePath: string): string {
  const idx = notePath.lastIndexOf('/')
  return idx > 0 ? notePath.slice(0, idx) : ''
}

export function getNoteBasenameTitle(notePath: string): string {
  const base = notePath.split('/').at(-1) ?? notePath
  return base.replace(/\.md$/i, '') || notePath
}

function isMarkdownUnsafePathChar(ch: string): boolean {
  const code = ch.charCodeAt(0)
  if (code <= 0x20 || code === 0x7f) return true
  return (
    ch === '(' ||
    ch === ')' ||
    ch === '#' ||
    ch === '?' ||
    ch === '%' ||
    ch === '<' ||
    ch === '>' ||
    ch === '[' ||
    ch === ']' ||
    ch === '"' ||
    ch === '`' ||
    ch === "'" ||
    ch === '\\'
  )
}

function encodeMarkdownNotePath(relPath: string): string {
  return relPath
    .split('/')
    .map((segment) => {
      if (segment === '.' || segment === '..') return segment
      let out = ''
      for (const ch of segment) {
        out += isMarkdownUnsafePathChar(ch)
          ? `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`
          : ch
      }
      return out
    })
    .join('/')
}

/**
 * Build a workspace-relative CommonMark link + idempotency token for staging
 * a note reference into the `notes` agent standby composer.
 */
export function buildNoteStandbyReference(
  notePath: string,
  title?: string,
): { appendText: string; dedupeToken: string } {
  const trimmedPath = notePath.trim()
  const encodedHref = encodeMarkdownNotePath(trimmedPath)
  const fallbackTitle = getNoteBasenameTitle(trimmedPath)
  const collapsed = (title ?? '').replace(/[\r\n]+/g, ' ').trim()
  const effective = collapsed !== '' ? collapsed : fallbackTitle
  const safeLabel = effective.replace(/([\\[\]])/g, '\\$1')
  return {
    appendText: `[${safeLabel}](${encodedHref})\n`,
    dedupeToken: `(${encodedHref})`,
  }
}

export function loadPersistedPinnedNoteTabs(): string[] {
  if (typeof window === 'undefined') return []
  try {
    const raw = window.localStorage.getItem(NOTES_TABS_STORAGE_KEY)
    if (raw === null || raw.trim() === '') return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const out: string[] = []
    const seen = new Set<string>()
    for (const item of parsed) {
      if (typeof item !== 'string') continue
      const trimmed = item.trim()
      if (trimmed === '' || trimmed === NOTES_LIST_TAB_KEY || seen.has(trimmed)) continue
      seen.add(trimmed)
      out.push(trimmed)
      if (out.length >= MAX_PERSISTED_NOTE_TABS) break
    }
    return out
  } catch {
    return []
  }
}

export function savePersistedPinnedNoteTabs(paths: readonly string[]): void {
  if (typeof window === 'undefined') return
  try {
    const clean: string[] = []
    const seen = new Set<string>()
    for (const p of paths) {
      const trimmed = p.trim()
      if (trimmed === '' || trimmed === NOTES_LIST_TAB_KEY || seen.has(trimmed)) continue
      seen.add(trimmed)
      clean.push(trimmed)
      if (clean.length >= MAX_PERSISTED_NOTE_TABS) break
    }
    window.localStorage.setItem(NOTES_TABS_STORAGE_KEY, JSON.stringify(clean))
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

export function collectAncestorDirPaths(folderPath: string): string[] {
  return splitFolderSegments(folderPath).map((seg) => seg.path)
}

/**
 * Resolve a Markdown link `href` relative to `currentNotePath` into a safe
 * Vault-relative POSIX `.md` path, or return `null` for external / non-`.md` /
 * escaping / hidden links.
 */
export function resolveRelativeNotePath(currentNotePath: string, rawHref: string): string | null {
  const trimmed = rawHref.trim()
  if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith('/')) return null
  // Reject explicit URI schemes (http:, https:, mailto:, artifact:, javascript:, etc.)
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return null

  const cleanHref = trimmed.split('#')[0]!.split('?')[0]!
  if (cleanHref === '') return null

  let decoded: string
  try {
    decoded = decodeURIComponent(cleanHref)
  } catch {
    return null
  }
  if (decoded.includes('\\') || decoded.includes('\0') || decoded.startsWith('/')) return null

  const baseSegments = currentNotePath.split('/').slice(0, -1)
  const relSegments = decoded.split('/')
  const resolved: string[] = [...baseSegments]

  for (const seg of relSegments) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      if (resolved.length === 0) return null
      resolved.pop()
      continue
    }
    if (seg.startsWith('.')) return null
    resolved.push(seg)
  }

  if (resolved.length === 0) return null
  const finalPath = resolved.join('/')
  if (!/\.md$/i.test(finalPath)) return null
  return finalPath
}

function formatEpochMs(ms: number, _locale: HelmxLocale): string {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const date = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  const y = date.getFullYear()
  const m = pad(date.getMonth() + 1)
  const d = pad(date.getDate())
  const hh = pad(date.getHours())
  const mm = pad(date.getMinutes())
  return `${y}-${m}-${d} ${hh}:${mm}`
}

export function formatModifiedTimestamp(modifiedAt: number, locale: HelmxLocale): string {
  return formatEpochMs(modifiedAt, locale)
}

export function formatCapturedTimestamp(
  capturedAt: string | undefined,
  locale: HelmxLocale,
): string {
  if (capturedAt === undefined) return ''
  const parsed = Date.parse(capturedAt)
  return Number.isFinite(parsed) ? formatEpochMs(parsed, locale) : ''
}

export function formatNoteShortTimestamp(ms: number, nowMs: number = Date.now()): string {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const date = new Date(ms)
  const ref = new Date(Number.isFinite(nowMs) ? nowMs : Date.now())
  const pad = (n: number): string => String(n).padStart(2, '0')
  const y = date.getFullYear()
  const m = pad(date.getMonth() + 1)
  const d = pad(date.getDate())
  if (y === ref.getFullYear()) {
    return `${m}-${d} ${pad(date.getHours())}:${pad(date.getMinutes())}`
  }
  return `${y}-${m}-${d}`
}

export function isDifferentCalendarDay(msA: number, msB: number): boolean {
  if (!Number.isFinite(msA) || msA <= 0 || !Number.isFinite(msB) || msB <= 0) return false
  const a = new Date(msA)
  const b = new Date(msB)
  return (
    a.getFullYear() !== b.getFullYear() ||
    a.getMonth() !== b.getMonth() ||
    a.getDate() !== b.getDate()
  )
}

const LEADING_H1_LINE_RE = /^[ ]{0,3}#[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/
const ANY_H1_LINE_RE = /^[ ]{0,3}#[ \t]+\S/

export function stripLeadingDuplicateH1(body: string, title: string): string {
  const cleanTitle = title.trim()
  if (body === '' || cleanTitle === '') return body
  const lines = body.split('\n')
  const firstNonEmptyIdx = lines.findIndex((line) => line.trim() !== '')
  if (firstNonEmptyIdx === -1) return body
  const firstLine = lines[firstNonEmptyIdx]!.replace(/\r$/, '')
  const match = LEADING_H1_LINE_RE.exec(firstLine)
  if (match === null || match[1]!.trim() !== cleanTitle) return body
  return lines
    .slice(firstNonEmptyIdx + 1)
    .join('\n')
    .replace(/^\n+/, '')
}

export function startsWithMarkdownH1(body: string): boolean {
  if (body === '') return false
  const lines = body.split('\n')
  const firstNonEmpty = lines.find((line) => line.trim() !== '')
  if (firstNonEmpty === undefined) return false
  return ANY_H1_LINE_RE.test(firstNonEmpty.replace(/\r$/, ''))
}

export function formatRelativeFolderLabel(noteFolder: string, activeFolder: string): string {
  if (activeFolder === '') return noteFolder
  if (noteFolder === activeFolder) return ''
  if (noteFolder.startsWith(`${activeFolder}/`)) {
    return noteFolder.slice(activeFolder.length + 1)
  }
  return noteFolder
}

export function isConflictError(err: unknown): boolean {
  if (err === null || typeof err !== 'object') return false
  const rec = err as { code?: unknown; status?: unknown; message?: unknown }
  if (rec.code === 'conflict' || rec.status === 409) return true
  if (typeof rec.message === 'string' && /\b409\b|conflict|modified on disk/i.test(rec.message)) {
    return true
  }
  return false
}
