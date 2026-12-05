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
export const NOTES_STREAM_BATCH_SIZE = 80
export const MAX_PERSISTED_NOTE_TABS = 24
export const MAX_PERSISTED_EXPANDED_DIRS = 128

export interface NotesVaultSource {
  id: string
  label: string
  nodeId: string
  path: string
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
}

export interface NotesVaultsResult {
  vaults: NotesVaultInfo[]
}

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
  path: string
  title: string
  content: string
  body: string
  rawRecord?: string
  tags: string[]
  capturedAt?: string
  extraFields?: NoteMetadataField[]
  backlinks?: NoteBacklink[]
  sourceConversation?: NoteSourceConversation
  modifiedAt: number
  size: number
  sha256: string
}

export interface NoteSearchHit {
  vault: string
  path: string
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
  path: string
  sha256: string
  modifiedAt: number
  size: number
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

export function readMetaRev(doc: unknown): number {
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) return 0
  const rev = (doc as NotesMetaDoc).rev
  return typeof rev === 'number' && Number.isFinite(rev) ? rev : 0
}

export function normalizeClientVaultId(raw: string | undefined): string {
  if (typeof raw !== 'string') return NOTES_DEFAULT_VAULT_ID
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed === NOTES_DEFAULT_VAULT_ID) return NOTES_DEFAULT_VAULT_ID
  return NOTES_CLIENT_VAULT_ID_RE.test(trimmed) ? trimmed : NOTES_DEFAULT_VAULT_ID
}

/** Default vault is implicit in every action signature, so only non-default ids are sent. */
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
    const rawNodeId = typeof rec.nodeId === 'string' ? rec.nodeId.trim() : ''
    const nodeId = rawNodeId !== '' ? rawNodeId : 'local'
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
    out.push({ id, label, nodeId, path: p })
  }
  return out
}

export function formatVaultMetaPath(
  vault: Pick<NotesVaultInfo, 'nodeId' | 'path'>,
): string | undefined {
  const cleanPath = vault.path.trim()
  const cleanNode = vault.nodeId.trim() || 'local'
  if (cleanNode !== 'local') {
    return cleanPath !== '' ? `${cleanNode} · ${cleanPath}` : cleanNode
  }
  return cleanPath !== '' ? cleanPath : undefined
}

export function isNodeOfflineError(err: unknown): boolean {
  if (err === null || typeof err !== 'object') {
    return typeof err === 'string' && /node_offline|is offline/i.test(err)
  }
  const rec = err as { code?: unknown; message?: unknown; error?: { code?: unknown } }
  if (rec.code === 'node_offline' || rec.error?.code === 'node_offline') return true
  if (typeof rec.message === 'string' && /node_offline|is offline/i.test(rec.message)) {
    return true
  }
  return false
}

export function makeNoteTabKey(vaultId: string, relPath: string): string {
  if (relPath === '') return ''
  return vaultId === NOTES_DEFAULT_VAULT_ID ? relPath : `${vaultId}:${relPath}`
}

export function parseNoteTabKey(tabKey: string): { vaultId: string; relPath: string } {
  const colonIdx = tabKey.indexOf(':')
  if (colonIdx === -1) {
    return { vaultId: NOTES_DEFAULT_VAULT_ID, relPath: tabKey }
  }
  const prefix = tabKey.slice(0, colonIdx)
  if (NOTES_CLIENT_VAULT_ID_RE.test(prefix)) {
    return { vaultId: prefix, relPath: tabKey.slice(colonIdx + 1) }
  }
  return { vaultId: NOTES_DEFAULT_VAULT_ID, relPath: tabKey }
}

export function formatClientNoteRefId(vaultId: string, relPath: string): string {
  return vaultId === NOTES_DEFAULT_VAULT_ID ? relPath : `${vaultId}:${relPath}`
}

export function buildClientNoteDeepLinkTarget(
  relPath: string,
  vaultId: string = NOTES_DEFAULT_VAULT_ID,
): string {
  if (vaultId === NOTES_DEFAULT_VAULT_ID) {
    return `screen:${NOTES_CLIENT_PLUGIN_ID}/${NOTES_CLIENT_SCREEN_ID}?path=${encodeURIComponent(relPath)}`
  }
  return `screen:${NOTES_CLIENT_PLUGIN_ID}/${NOTES_CLIENT_SCREEN_ID}?vault=${encodeURIComponent(vaultId)}&path=${encodeURIComponent(relPath)}`
}

export function buildClientNotesListTarget(
  vaultId: string = NOTES_DEFAULT_VAULT_ID,
  options?: { folder?: string; tag?: string },
): string {
  const parts: string[] = []
  const normalizedVaultId = normalizeClientVaultId(vaultId)
  if (normalizedVaultId !== NOTES_DEFAULT_VAULT_ID) {
    parts.push(`vault=${encodeURIComponent(normalizedVaultId)}`)
  }
  const cleanFolder = normalizeFolderParam(options?.folder)
  if (cleanFolder !== '') {
    parts.push(`folder=${encodeURIComponent(cleanFolder)}`)
  }
  const cleanTag = options?.tag?.trim() ?? ''
  if (cleanTag !== '') {
    parts.push(`tag=${encodeURIComponent(cleanTag)}`)
  }
  const base = `screen:${NOTES_CLIENT_PLUGIN_ID}/${NOTES_CLIENT_SCREEN_ID}`
  return parts.length > 0 ? `${base}?${parts.join('&')}` : base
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

export interface PersistedNoteSessionTab {
  key: string
  preview?: boolean
}

export interface PersistedNotesSessionTabs {
  tabs: PersistedNoteSessionTab[]
  activeKey: string
}

/**
 * Per-vault `UiStateStore` `scopeKey`: default vault uses `undefined` (preserving the
 * unscoped top-level address), while mounted vaults isolate under `vault:<id>`.
 */
export function vaultTabsScopeKey(vaultId: string): string | undefined {
  return vaultId === NOTES_DEFAULT_VAULT_ID ? undefined : `vault:${vaultId}`
}

/**
 * Desktop persistent sidebar tree supports single-click preview + double-click pin.
 * Mobile off-canvas drawers (`<= 860px`) close on first tap and coarse touch devices
 * lack double-click ergonomics, so tapping a sidebar file opens a pinned tab directly.
 */
export function shouldUseSidebarPreviewTab(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true
  if (window.matchMedia('(max-width: 860px)').matches) return false
  if (window.matchMedia('(hover: none) and (pointer: coarse)').matches) return false
  return true
}

export function sanitizePinnedNoteTabs(paths: readonly string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const p of paths) {
    const trimmed = p.trim()
    if (trimmed === '' || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
    if (out.length >= MAX_PERSISTED_NOTE_TABS) break
  }
  return out
}

export function parsePersistedPinnedNoteTabs(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const candidates: string[] = []
  for (const item of raw) {
    if (typeof item === 'string') candidates.push(item)
  }
  return sanitizePinnedNoteTabs(candidates)
}

export function sanitizeSessionNoteTabs(
  tabs: readonly PersistedNoteSessionTab[],
  activeKey: string,
): PersistedNotesSessionTabs {
  const out: PersistedNoteSessionTab[] = []
  const seen = new Set<string>()
  let hasPreview = false
  for (const item of tabs) {
    const trimmed = item.key.trim()
    if (trimmed === '' || seen.has(trimmed)) continue
    seen.add(trimmed)
    const preview = item.preview === true && !hasPreview
    if (preview) hasPreview = true
    out.push(preview ? { key: trimmed, preview: true } : { key: trimmed })
    if (out.length >= MAX_PERSISTED_NOTE_TABS) break
  }
  const cleanActive = activeKey.trim()
  return {
    tabs: out,
    activeKey: cleanActive !== '' && seen.has(cleanActive) ? cleanActive : '',
  }
}

export function parsePersistedSessionNoteTabs(raw: unknown): PersistedNotesSessionTabs | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  if (!Array.isArray(rec['tabs'])) return undefined
  const candidates: PersistedNoteSessionTab[] = []
  for (const entry of rec['tabs']) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
    const e = entry as Record<string, unknown>
    if (typeof e['key'] !== 'string') continue
    candidates.push(e['preview'] === true ? { key: e['key'], preview: true } : { key: e['key'] })
  }
  const activeKey = typeof rec['activeKey'] === 'string' ? rec['activeKey'] : ''
  return sanitizeSessionNoteTabs(candidates, activeKey)
}

export function sessionNoteTabsEqual(
  a: PersistedNotesSessionTabs | null,
  b: PersistedNotesSessionTabs | null,
): boolean {
  if (a === b) return true
  if (a === null || b === null) return false
  if (a.activeKey !== b.activeKey || a.tabs.length !== b.tabs.length) return false
  for (let i = 0; i < a.tabs.length; i++) {
    const left = a.tabs[i]!
    const right = b.tabs[i]!
    if (left.key !== right.key || (left.preview === true) !== (right.preview === true)) {
      return false
    }
  }
  return true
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
  const candidates: string[] = []
  for (const item of raw) {
    if (typeof item === 'string') candidates.push(item)
  }
  return sanitizeExpandedNoteDirs(candidates)
}

export function parsePersistedNoteSearchQuery(raw: unknown): string | undefined {
  return typeof raw === 'string' ? raw : undefined
}

export function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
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

/**
 * Parse a cross-vault Notes Library deep-link href
 * (`screen:builtin:notes/library?vault=...&path=...`) into `{ vaultId, relPath }`.
 */
export function parseNotesDeepLinkHref(rawHref: string): { vaultId: string; relPath: string } | null {
  const trimmed = rawHref.trim()
  const prefix = `screen:${NOTES_CLIENT_PLUGIN_ID}/${NOTES_CLIENT_SCREEN_ID}?`
  if (!trimmed.startsWith(prefix)) return null
  try {
    const params = new URLSearchParams(trimmed.slice(prefix.length))
    const rawPath = params.get('path')?.trim() ?? ''
    if (rawPath === '' || !/\.md$/i.test(rawPath) || rawPath.includes('\\') || rawPath.includes('..')) {
      return null
    }
    const vaultId = normalizeClientVaultId(params.get('vault') ?? undefined)
    return { vaultId, relPath: rawPath }
  } catch {
    return null
  }
}

function escapeMarkdownLinkLabel(label: string): string {
  return label
    .replace(/\r?\n+/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .trim()
}

function encodePosixRelativeHref(relPosix: string): string {
  return relPosix
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/')
}

/**
 * Build a pure standard Markdown link (NEVER `[[WikiLink]]`) from one note to another:
 * - Same vault: `[escapedLabel](encodedRelPath.md)`
 * - Cross vault: `[escapedLabel](screen:builtin:notes/library?vault=...&path=...)`
 */
export function buildClientNoteMarkdownLink(
  fromVaultId: string,
  fromRelPath: string,
  toVaultId: string,
  toRelPath: string,
  label: string,
): string {
  const safeLabel = escapeMarkdownLinkLabel(label) || getNoteBasenameTitle(toRelPath)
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
  while (common < fromDirs.length && common < toDirs.length && fromDirs[common] === toDirs[common]) {
    common += 1
  }
  const ups = fromDirs.length - common
  const relSegments: string[] = []
  for (let i = 0; i < ups; i += 1) relSegments.push('..')
  relSegments.push(...toDirs.slice(common), toFile)
  const relHref = encodePosixRelativeHref(relSegments.join('/'))
  return `[${safeLabel}](${relHref})`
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
