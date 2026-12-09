/**
 * Pure client-side data models, folder/tag/search filtering, relative Markdown
 * link resolution, and formatting helpers for `builtin:notes` (`NotesLibraryScreen`).
 * Zero React/DOM dependencies; Fast Refresh friendly.
 */
import type { HelmxLocale } from '@helmx/protocol/browser'

export const NOTES_CLIENT_PLUGIN_ID = 'builtin:notes' as const
export const NOTES_CLIENT_PROFILE_ID = 'notes' as const
export const NOTES_CLIENT_SCREEN_ID = 'library' as const
export const NOTES_CLIENT_META_DOC = 'meta' as const
export const NOTES_CLIENT_SOURCES_DOC = 'sources' as const
export const NOTES_DEFAULT_VAULT_ID = 'default' as const
export const NOTES_CLIENT_VAULT_ID_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/
export const NOTES_STREAM_BATCH_SIZE = 30
export const MAX_PERSISTED_EXPANDED_DIRS = 128

export interface NotesVaultSource {
  id: string
  label: string
  nodeId: string
  path: string
  autoCommit?: boolean
}
export interface NotesSourcesDoc {
  vaults?: NotesVaultSource[]
}
export interface NotesVaultInfo {
  id: string
  label: string
  nodeId: string
  path: string
  isDefault: boolean
  exists: boolean
  online: boolean
  autoCommit: boolean
}
export interface NotesVaultsResult {
  vaults: NotesVaultInfo[]
}
export interface NoteSummary {
  path: string
  title: string
  excerpt: string
  preview?: string
  tags: string[]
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
  vault?: string
  nodeId?: string
  vaultDir: string
  target?: string
  notes: NoteSummary[]
  tree: NoteTreeNode[]
  tags: NoteTagCount[]
}
export interface NoteMetadataField {
  key: string
  value?: string
  items?: string[]
}
export interface NoteBacklink {
  vault: string
  path: string
  title: string
  excerpt?: string
}
export interface NoteSourceConversation {
  conversationId: number
  entryId?: number
}
export interface NoteReadResult {
  vault?: string
  nodeId?: string
  path: string
  target?: string
  title: string
  content: string
  totalLines: number
  startLine: number
  endLine: number
  hasMore: boolean
  tags: string[]
  extraFields?: NoteMetadataField[]
  backlinks?: NoteBacklink[]
  sourceConversation?: NoteSourceConversation
  modifiedAt: number
  size: number
  sha256: string
}
export interface NoteSearchHit {
  vault: string
  nodeId?: string
  path: string
  target?: string
  title: string
  tags: string[]
  excerpt: string
  snippet: string
  modifiedAt: number
  score: number
  sourceConversationId?: number
}
export interface NotesSearchResult {
  hits: NoteSearchHit[]
}
export interface NoteHistoryEntry {
  rev: string
  shortRev: string
  date: string
  timestamp: number
  author: string
  subject: string
}
export interface NoteHistoryResult {
  gitAvailable: boolean
  canInitGit: boolean
  autoCommit: boolean
  isOwnRepo: boolean
  entries: NoteHistoryEntry[]
}
export interface NoteRevisionResult {
  rev: string
  path: string
  content: string
}
export interface RewriteSelectionResult {
  proposedText: string
  model?: string
}
export interface NoteSaveResult {
  vault?: string
  nodeId?: string
  path: string
  target?: string
  content: string
  sha256: string
  modifiedAt: number
  size: number
}
export interface NoteRenameResult {
  vault?: string
  nodeId?: string
  oldPath: string
  path: string
  target?: string
  title: string
  updatedLinks: string[]
  sha256?: string
  modifiedAt: number
  size: number
}
export interface CreateFolderResult {
  vault?: string
  nodeId?: string
  path: string
  created: true
}
export interface RenameFolderResult {
  vault?: string
  nodeId?: string
  oldPath: string
  path: string
  movedNotes: Array<{ oldPath: string; path: string }>
  updatedLinks: string[]
}
export interface DeleteFolderResult {
  vault?: string
  nodeId?: string
  path: string
  deleted: true
  deletedNotes: string[]
  deletedOtherFiles: number
  deletedAssets: string[]
  retainedAssets: NoteRetainedAsset[]
}
export interface FolderNotEmptyDetails {
  path: string
  noteCount: number
  otherFileCount: number
}
export interface NoteRetainedAsset {
  path: string
  reason:
    | 'referenced_by_other_notes'
    | 'reference_scan_incomplete'
    | 'excluded'
    | 'not_found'
    | 'delete_failed'
  referencedBy?: string[]
}
export interface NoteDeleteResult {
  path: string
  deleted: true
  deletedAssets: string[]
  retainedAssets: NoteRetainedAsset[]
}
export interface NoteAssetListItem {
  path: string
  name: string
  mime: string
  inlineSafe: boolean
  size: number
  modifiedAt: number
  existsOnDisk?: boolean
  referencedBy?: string[]
}
export interface NotesListAssetsResult {
  vaultDir: string
  assets: NoteAssetListItem[]
  referenceScanComplete?: boolean
}
export interface NotesMetaDoc {
  rev?: number
}
export interface FolderSegment {
  label: string
  path: string
}

const pad2 = (n: number): string => String(n).padStart(2, '0')
const ANY_H1_LINE_RE = /^[ ]{0,3}#[ \t]+\S/

export function readMetaRev(doc: unknown): number {
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) return 0
  const rev = (doc as NotesMetaDoc).rev
  return typeof rev === 'number' && Number.isFinite(rev) ? rev : 0
}

export function normalizeClientVaultId(raw: string | undefined): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  return trimmed !== '' && trimmed !== NOTES_DEFAULT_VAULT_ID && NOTES_CLIENT_VAULT_ID_RE.test(trimmed)
    ? trimmed
    : NOTES_DEFAULT_VAULT_ID
}

export function vaultActionParam(vaultId: string): { vault?: string } {
  return vaultId === NOTES_DEFAULT_VAULT_ID ? {} : { vault: vaultId }
}

export function parsePersistedVaultId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed === NOTES_DEFAULT_VAULT_ID) return NOTES_DEFAULT_VAULT_ID
  return NOTES_CLIENT_VAULT_ID_RE.test(trimmed) ? trimmed : undefined
}

export function readClientVaultSources(doc: unknown): NotesVaultSource[] {
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) return []
  const rawVaults = (doc as NotesSourcesDoc).vaults
  if (!Array.isArray(rawVaults)) return []
  const out: NotesVaultSource[] = []
  const seen = new Set<string>()
  for (const item of rawVaults) {
    if (item === null || typeof item !== 'object') continue
    const rec = item as Partial<NotesVaultSource>
    const id = typeof rec.id === 'string' ? rec.id.trim() : ''
    const label = typeof rec.label === 'string' ? rec.label.trim() : ''
    const nodeId = typeof rec.nodeId === 'string' && rec.nodeId.trim() !== '' ? rec.nodeId.trim() : 'local'
    const p = typeof rec.path === 'string' ? rec.path.trim() : ''
    if (
      id === '' ||
      id === NOTES_DEFAULT_VAULT_ID ||
      !NOTES_CLIENT_VAULT_ID_RE.test(id) ||
      seen.has(id) ||
      label === '' ||
      p === ''
    ) {
      continue
    }
    seen.add(id)
    out.push({ id, label, nodeId, path: p, autoCommit: rec.autoCommit === true })
  }
  return out
}

export function formatVaultMetaPath(vault: Pick<NotesVaultInfo, 'nodeId' | 'path'>): string | undefined {
  const cleanPath = vault.path.trim()
  const cleanNode = vault.nodeId.trim() || 'local'
  if (cleanNode !== 'local') return cleanPath !== '' ? `${cleanNode} · ${cleanPath}` : cleanNode
  return cleanPath !== '' ? cleanPath : undefined
}

export function isNodeOfflineError(err: unknown): boolean {
  if (err === null || typeof err !== 'object') {
    return typeof err === 'string' && /node_offline|is offline/i.test(err)
  }
  const rec = err as { code?: unknown; message?: unknown; error?: { code?: unknown } }
  return (
    rec.code === 'node_offline' ||
    rec.error?.code === 'node_offline' ||
    (typeof rec.message === 'string' && /node_offline|is offline/i.test(rec.message))
  )
}

export function makeNoteTabKey(vaultId: string, relPath: string): string {
  if (relPath === '') return ''
  return vaultId === NOTES_DEFAULT_VAULT_ID ? relPath : `${vaultId}:${relPath}`
}

export function parseNoteTabKey(tabKey: string): { vaultId: string; relPath: string } {
  const colonIdx = tabKey.indexOf(':')
  if (colonIdx !== -1) {
    const prefix = tabKey.slice(0, colonIdx)
    if (NOTES_CLIENT_VAULT_ID_RE.test(prefix)) {
      return { vaultId: prefix, relPath: tabKey.slice(colonIdx + 1) }
    }
  }
  return { vaultId: NOTES_DEFAULT_VAULT_ID, relPath: tabKey }
}

export function formatClientNoteRefId(vaultId: string, relPath: string): string {
  return vaultId === NOTES_DEFAULT_VAULT_ID ? relPath : `${vaultId}:${relPath}`
}

export function buildClientNoteDeepLinkTarget(relPath: string, vaultId: string = NOTES_DEFAULT_VAULT_ID): string {
  const base = `screen:${NOTES_CLIENT_PLUGIN_ID}/${NOTES_CLIENT_SCREEN_ID}`
  return vaultId === NOTES_DEFAULT_VAULT_ID
    ? `${base}?path=${encodeURIComponent(relPath)}`
    : `${base}?vault=${encodeURIComponent(vaultId)}&path=${encodeURIComponent(relPath)}`
}

export function buildClientNotesListTarget(
  vaultId: string = NOTES_DEFAULT_VAULT_ID,
  options?: { folder?: string; tag?: string },
): string {
  const parts: string[] = []
  const normalizedVaultId = normalizeClientVaultId(vaultId)
  if (normalizedVaultId !== NOTES_DEFAULT_VAULT_ID) parts.push(`vault=${encodeURIComponent(normalizedVaultId)}`)
  const cleanFolder = normalizeFolderParam(options?.folder)
  if (cleanFolder !== '') parts.push(`folder=${encodeURIComponent(cleanFolder)}`)
  const cleanTag = options?.tag?.trim() ?? ''
  if (cleanTag !== '') parts.push(`tag=${encodeURIComponent(cleanTag)}`)
  const base = `screen:${NOTES_CLIENT_PLUGIN_ID}/${NOTES_CLIENT_SCREEN_ID}`
  return parts.length > 0 ? `${base}?${parts.join('&')}` : base
}

export function normalizeFolderParam(raw: string | undefined): string {
  return raw === undefined
    ? ''
    : raw.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').replace(/\/{2,}/g, '/')
}

export function isNoteInFolder(note: NoteSummary, folder: string): boolean {
  return folder === '' || note.folder === folder || note.folder.startsWith(`${folder}/`)
}

export function sortNotesByModifiedDesc(notes: readonly NoteSummary[]): NoteSummary[] {
  return [...notes].sort((a, b) => b.modifiedAt - a.modifiedAt || a.path.localeCompare(b.path))
}

export function filterNotesByFolder(notes: readonly NoteSummary[], folder: string): NoteSummary[] {
  return sortNotesByModifiedDesc(folder === '' ? notes : notes.filter((note) => isNoteInFolder(note, folder)))
}

export function computeScopedTagCounts(notes: readonly NoteSummary[]): NoteTagCount[] {
  const map = new Map<string, number>()
  for (const item of notes) {
    for (const tag of item.tags) map.set(tag, (map.get(tag) ?? 0) + 1)
  }
  return [...map.entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))
}

export function matchesSearchQuery(note: NoteSummary, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase()
  if (q === '') return true
  const haystack = [note.title, note.path, note.excerpt, note.preview ?? '', ...note.tags].join('\n').toLowerCase()
  return q.split(/\s+/).filter(Boolean).every((tok) => haystack.includes(tok))
}

export function filterScopedNotes(
  notes: readonly NoteSummary[],
  options: { folder: string; tag: string; query: string },
): NoteSummary[] {
  const activeTag = options.tag.trim()
  return sortNotesByModifiedDesc(
    notes.filter(
      (item) =>
        isNoteInFolder(item, options.folder) &&
        (activeTag === '' || item.tags.includes(activeTag)) &&
        matchesSearchQuery(item, options.query),
    ),
  )
}

export function filterNoteTree(
  nodes: readonly NoteTreeNode[],
  rawQuery: string,
  summaryByPath: ReadonlyMap<string, NoteSummary>,
  extraMatchedPaths?: ReadonlySet<string>,
): NoteTreeNode[] {
  const q = rawQuery.trim()
  if (q === '') return [...nodes]
  const lower = q.toLowerCase()
  const out: NoteTreeNode[] = []
  for (const node of nodes) {
    if (node.kind === 'file') {
      const summary = summaryByPath.get(node.path)
      const matched =
        (extraMatchedPaths !== undefined && extraMatchedPaths.has(node.path)) ||
        (summary !== undefined
          ? matchesSearchQuery(summary, q)
          : node.name.toLowerCase().includes(lower) ||
            node.path.toLowerCase().includes(lower) ||
            (node.title !== undefined && node.title.toLowerCase().includes(lower)))
      if (matched) out.push(node)
      continue
    }
    const filteredChildren = filterNoteTree(node.children ?? [], q, summaryByPath, extraMatchedPaths)
    if (
      filteredChildren.length > 0 ||
      node.name.toLowerCase().includes(lower) ||
      node.path.toLowerCase().includes(lower)
    ) {
      out.push({ ...node, count: countTreeFiles(filteredChildren), children: filteredChildren })
    }
  }
  return out
}

export function countTreeFiles(nodes: readonly NoteTreeNode[]): number {
  let total = 0
  for (const node of nodes) {
    total += node.kind === 'file' ? 1 : countTreeFiles(node.children ?? [])
  }
  return total
}

export function collectAllDirPaths(nodes: readonly NoteTreeNode[]): string[] {
  const out: string[] = []
  for (const node of nodes) {
    if (node.kind === 'dir') {
      out.push(node.path)
      if (node.children !== undefined) out.push(...collectAllDirPaths(node.children))
    }
  }
  return out
}

export function splitFolderSegments(folder: string): FolderSegment[] {
  const normalized = normalizeFolderParam(folder)
  if (normalized === '') return []
  let acc = ''
  return normalized.split('/').map((part) => {
    acc = acc === '' ? part : `${acc}/${part}`
    return { label: part, path: acc }
  })
}

export function getParentFolder(notePath: string): string {
  const idx = notePath.lastIndexOf('/')
  return idx > 0 ? notePath.slice(0, idx) : ''
}

export function getNoteBasenameTitle(notePath: string): string {
  return (notePath.split('/').at(-1) ?? notePath).replace(/\.md$/i, '') || notePath
}

export function sanitizeExpandedNoteDirs(dirs: readonly string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const dir of dirs) {
    const normalized = normalizeFolderParam(dir)
    if (normalized === '' || seen.has(normalized)) continue
    seen.add(normalized)
    out.push(normalized)
    if (out.length >= MAX_PERSISTED_EXPANDED_DIRS) break
  }
  return out
}

export function parsePersistedExpandedNoteDirs(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  return sanitizeExpandedNoteDirs(raw.filter((item): item is string => typeof item === 'string'))
}

export function parsePersistedNoteSearchQuery(raw: unknown): string | undefined {
  return typeof raw === 'string' ? raw : undefined
}

export function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i])
}

export function collectAncestorDirPaths(folderPath: string): string[] {
  return splitFolderSegments(folderPath).map((seg) => seg.path)
}

export function resolveRelativeNotePath(currentNotePath: string, rawHref: string): string | null {
  const trimmed = rawHref.trim()
  if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith('/') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    return null
  }
  const cleanHref = trimmed.split('#')[0]!.split('?')[0]!
  if (cleanHref === '') return null
  let decoded: string
  try {
    decoded = decodeURIComponent(cleanHref)
  } catch {
    return null
  }
  if (decoded.includes('\\') || decoded.includes('\0') || decoded.startsWith('/')) return null

  const resolved: string[] = currentNotePath.split('/').slice(0, -1)
  for (const seg of decoded.split('/')) {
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
  return /\.md$/i.test(finalPath) ? finalPath : null
}

export function parseNotesDeepLinkHref(rawHref: string): { vaultId: string; relPath: string } | null {
  const trimmed = rawHref.trim()
  const prefix = `screen:${NOTES_CLIENT_PLUGIN_ID}/${NOTES_CLIENT_SCREEN_ID}?`
  if (!trimmed.startsWith(prefix)) return null
  try {
    const params = new URLSearchParams(trimmed.slice(prefix.length))
    const rawPath = params.get('path')?.trim() ?? ''
    if (rawPath === '' || !/\.md$/i.test(rawPath) || rawPath.includes('\\') || rawPath.includes('..')) return null
    return { vaultId: normalizeClientVaultId(params.get('vault') ?? undefined), relPath: rawPath }
  } catch {
    return null
  }
}

export function buildClientNoteMarkdownLink(
  fromVaultId: string,
  fromRelPath: string,
  toVaultId: string,
  toRelPath: string,
  label: string,
): string {
  const safeLabel =
    label.replace(/\r?\n+/g, ' ').replace(/\\/g, '\\\\').replace(/\[/g, '\\[').replace(/\]/g, '\\]').trim() ||
    getNoteBasenameTitle(toRelPath)
  const normFromVault = normalizeClientVaultId(fromVaultId)
  const normToVault = normalizeClientVaultId(toVaultId)
  if (normFromVault !== normToVault) {
    return `[${safeLabel}](${buildClientNoteDeepLinkTarget(toRelPath, normToVault)})`
  }

  const fromDirs = fromRelPath.split('/').slice(0, -1)
  const toParts = toRelPath.split('/')
  const toDirs = toParts.slice(0, -1)
  const toFile = toParts[toParts.length - 1] ?? toRelPath
  let common = 0
  while (common < fromDirs.length && common < toDirs.length && fromDirs[common] === toDirs[common]) common += 1
  const relSegments = [...Array<string>(fromDirs.length - common).fill('..'), ...toDirs.slice(common), toFile]
  return `[${safeLabel}](${relSegments.map((seg) => encodeURIComponent(seg)).join('/')})`
}

function formatEpochMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

export function formatModifiedTimestamp(modifiedAt: number, _locale: HelmxLocale): string {
  return formatEpochMs(modifiedAt)
}

export function formatNoteShortTimestamp(ms: number, nowMs: number = Date.now()): string {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const d = new Date(ms)
  const ref = new Date(Number.isFinite(nowMs) ? nowMs : Date.now())
  const y = d.getFullYear()
  const md = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
  return y === ref.getFullYear() ? `${md} ${pad2(d.getHours())}:${pad2(d.getMinutes())}` : `${y}-${md}`
}

export function startsWithMarkdownH1(body: string): boolean {
  if (body === '') return false
  const firstNonEmpty = body.split('\n').find((line) => line.trim() !== '')
  return firstNonEmpty !== undefined && ANY_H1_LINE_RE.test(firstNonEmpty.replace(/\r$/, ''))
}

export function formatRelativeFolderLabel(noteFolder: string, activeFolder: string): string {
  if (activeFolder === '') return noteFolder
  if (noteFolder === activeFolder) return ''
  return noteFolder.startsWith(`${activeFolder}/`) ? noteFolder.slice(activeFolder.length + 1) : noteFolder
}

export function isConflictError(err: unknown): boolean {
  if (err === null || typeof err !== 'object') return false
  const rec = err as { code?: unknown; status?: unknown; message?: unknown }
  return (
    rec.code === 'conflict' ||
    rec.status === 409 ||
    (typeof rec.message === 'string' && /\b409\b|conflict|modified on disk/i.test(rec.message))
  )
}

export function isAlreadyExistsError(err: unknown): boolean {
  if (err === null || typeof err !== 'object') {
    return typeof err === 'string' && /already_exists|already exists/i.test(err)
  }
  const rec = err as { code?: unknown; message?: unknown; error?: { code?: unknown } }
  return (
    rec.code === 'already_exists' ||
    rec.error?.code === 'already_exists' ||
    (typeof rec.message === 'string' && /already_exists|already exists/i.test(rec.message))
  )
}

export function parseFolderNotEmptyError(err: unknown): FolderNotEmptyDetails | null {
  if (err === null || typeof err !== 'object') return null
  const rec = err as {
    code?: unknown
    details?: Record<string, unknown>
    error?: { code?: unknown; details?: Record<string, unknown> }
    message?: unknown
  }
  const code = rec.code ?? rec.error?.code
  const details = rec.details ?? rec.error?.details
  const isNotEmpty =
    code === 'folder_not_empty' ||
    code === 'directory_not_empty' ||
    (typeof rec.message === 'string' && /folder_not_empty|directory_not_empty|not empty/i.test(rec.message))
  if (!isNotEmpty) return null
  const p = typeof details?.['path'] === 'string' ? details['path'] : ''
  const noteCount = typeof details?.['noteCount'] === 'number' && Number.isFinite(details['noteCount']) ? details['noteCount'] : 0
  const otherFileCount =
    typeof details?.['otherFileCount'] === 'number' && Number.isFinite(details['otherFileCount'])
      ? details['otherFileCount']
      : 0
  return { path: p, noteCount, otherFileCount }
}

const RESERVED_FOLDER_SEGMENTS = new Set([
  'assets',
  'node_modules',
  'dist',
  'build',
  'target',
  'vendor',
  '__pycache__',
  '.next',
  'coverage',
])
const ILLEGAL_FOLDER_CHAR_RE = /[\\:*?"<>|\x00-\x1f\x7f]/

export type ClientFolderValidationError = 'empty' | 'illegal_chars' | 'reserved_dot' | 'reserved_name' | 'too_long'

export function validateClientFolderPath(raw: string): ClientFolderValidationError | null {
  const cleaned = raw.trim().replace(/^\/+|\/+$/g, '')
  if (cleaned === '') return 'empty'
  if (cleaned.length > 240) return 'too_long'
  const segments = cleaned.split('/')
  for (const seg of segments) {
    const trimmedSeg = seg.trim()
    if (trimmedSeg === '' || trimmedSeg === '.' || trimmedSeg === '..' || trimmedSeg.startsWith('.')) {
      return 'reserved_dot'
    }
    if (ILLEGAL_FOLDER_CHAR_RE.test(trimmedSeg)) return 'illegal_chars'
    if (trimmedSeg.length > 180) return 'too_long'
    if (RESERVED_FOLDER_SEGMENTS.has(trimmedSeg.toLowerCase())) return 'reserved_name'
  }
  return null
}
