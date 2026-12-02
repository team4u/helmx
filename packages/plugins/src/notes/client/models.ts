/**
 * Pure client-side data models, filtering, relative Markdown link resolution,
 * and formatting helpers for `builtin:notes` (`NotesLibraryScreen`).
 * Zero React/DOM dependencies; Fast Refresh friendly.
 */
import type { HelmxLocale } from '@helmx/protocol/browser'

export const NOTES_CLIENT_PLUGIN_ID = 'builtin:notes' as const
export const NOTES_CLIENT_PROFILE_ID = 'notes' as const
export const NOTES_CLIENT_META_DOC = 'meta' as const

export type NotesLibraryTab = 'captures' | 'docs'

export interface NoteSummary {
  path: string
  title: string
  excerpt: string
  tags: string[]
  capturedAt?: string
  modifiedAt: number
  size: number
  isCapture: boolean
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
  captures: NoteSummary[]
  tree: NoteTreeNode[]
  recent: NoteSummary[]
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

export function readMetaRev(doc: unknown): number {
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) return 0
  const rev = (doc as NotesMetaDoc).rev
  return typeof rev === 'number' && Number.isFinite(rev) ? rev : 0
}

export function resolveInitialTab(
  tabParam: string | undefined,
  pathParam: string | undefined,
): NotesLibraryTab {
  if (tabParam === 'captures') return 'captures'
  if (tabParam === 'docs') return 'docs'
  if (pathParam !== undefined && pathParam !== '' && !pathParam.startsWith('inbox/')) {
    return 'docs'
  }
  return 'captures'
}

export function computeCaptureTagCounts(captures: readonly NoteSummary[]): NoteTagCount[] {
  const map = new Map<string, number>()
  for (const item of captures) {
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

export function filterCaptures(
  captures: readonly NoteSummary[],
  options: { tag: string; query: string },
): NoteSummary[] {
  const activeTag = options.tag.trim()
  return captures.filter((item) => {
    if (activeTag !== '' && !item.tags.includes(activeTag)) return false
    return matchesSearchQuery(item, options.query)
  })
}

export function filterRecentNotes(
  recent: readonly NoteSummary[],
  query: string,
): NoteSummary[] {
  if (query.trim() === '') return [...recent]
  return recent.filter((item) => matchesSearchQuery(item, query))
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

export function collectVisibleFilePaths(
  nodes: readonly NoteTreeNode[],
  collapsedDirs: ReadonlySet<string>,
): string[] {
  const out: string[] = []
  for (const node of nodes) {
    if (node.kind === 'file') {
      out.push(node.path)
      continue
    }
    if (!collapsedDirs.has(node.path) && node.children !== undefined) {
      out.push(...collectVisibleFilePaths(node.children, collapsedDirs))
    }
  }
  return out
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

export function formatNoteTimestamp(
  capturedAt: string | undefined,
  modifiedAt: number,
  locale: HelmxLocale,
): string {
  const parsed = capturedAt !== undefined ? Date.parse(capturedAt) : NaN
  const ms = Number.isFinite(parsed) ? parsed : modifiedAt
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const date = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  const y = date.getFullYear()
  const m = pad(date.getMonth() + 1)
  const d = pad(date.getDate())
  const hh = pad(date.getHours())
  const mm = pad(date.getMinutes())
  return locale === 'zh-CN' ? `${y}-${m}-${d} ${hh}:${mm}` : `${y}-${m}-${d} ${hh}:${mm}`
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
