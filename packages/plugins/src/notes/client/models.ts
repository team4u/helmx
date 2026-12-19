/**
 * Pure client-side data models, session predicates, folder/search filtering,
 * relative Markdown link resolution, and formatting helpers for `builtin:notes`.
 */
import type { HelmxLocale } from '@helmx/protocol/browser'
import type {
  NoteReadResult,
  NoteSummary,
  NoteTreeNode,
  NotesMetaDoc as ServerNotesMetaDoc,
  NotesSourcesDoc as ServerNotesSourcesDoc,
  NotesVaultInfo,
} from '../contracts.js'

export type {
  NotesVaultInfo,
  NotesVaultSource,
  NotesVaultsResult,
  NoteSummary,
  NoteTreeNode,
  NotesIndexResult,
  NoteBacklink,
  NoteReadResult,
  SearchNoteHit as NoteSearchHit,
  SearchNotesResult as NotesSearchResult,
  NoteHistoryEntryItem as NoteHistoryEntry,
  NoteHistoryResult,
  NoteRevisionResult,
  NoteSaveResult,
  NoteRenameResult,
  CreateFolderResult,
  RenameFolderResult,
  DeleteFolderResult,
  NoteRetainedAsset,
  NoteDeleteResult,
} from '../contracts.js'
export type { NoteAssetSummary as NoteAssetListItem, NotesListAssetsResult } from '../assets.js'

import { buildNoteTarget, buildVaultDeepLinkTarget, formatNoteReferenceId, NOTE_LINE_FRAGMENT_RE, NOTES_DEFAULT_VAULT_ID, NOTES_VAULT_ID_RE, readNoteTargetParams, validateNoteRevision } from '../navigation.js'
import { MARKDOWN_EXT_RE, resolveRelativeHrefPath } from '../text-primitives.js'

export {
  NOTES_PLUGIN_ID as NOTES_CLIENT_PLUGIN_ID,
  NOTES_PROFILE_ID as NOTES_CLIENT_PROFILE_ID,
  NOTES_SCREEN_ID as NOTES_CLIENT_SCREEN_ID,
  NOTES_META_DOC as NOTES_CLIENT_META_DOC,
  NOTES_SOURCES_DOC as NOTES_CLIENT_SOURCES_DOC,
  NOTES_DEFAULT_VAULT_ID, noteLineAnchor, validateNoteRevision,
  formatNoteReferenceId as formatClientNoteRefId, readVaultSources as readClientVaultSources,
} from '../navigation.js'
export const NOTES_STREAM_BATCH_SIZE = 30
export const MAX_PERSISTED_EXPANDED_DIRS = 128

export type NotesSourcesDoc = Partial<ServerNotesSourcesDoc>
export type NotesMetaDoc = Partial<ServerNotesMetaDoc>
export interface FolderNotEmptyDetails { path: string; noteCount: number; otherFileCount: number }
export interface FolderSegment { label: string; path: string }
export type ClientFolderValidationError = 'empty' | 'illegal_chars' | 'reserved_dot' | 'reserved_name' | 'too_long'

export interface NoteTabSession {
  key: string
  mountId: string
  vaultId: string
  path: string
  note: NoteReadResult | undefined
  loading: boolean
  error: string | undefined
  editing: boolean
  draftContent: string
  draftTitle: string | undefined
  renamingTitle: boolean
  titleError: string | undefined
  saving: boolean
  completing: boolean
  saveConflict: boolean
  previousDiskContent?: string
  saveError: string | undefined
  lastSavedAt: number | undefined
  reloadSeq: number
  initialEditFocus: 'title' | 'body' | null
}

export const isNoteContentDirty = (s: NoteTabSession | undefined): boolean =>
  s !== undefined && s.editing && s.note !== undefined && s.draftContent !== s.note.content

export const hasPendingTitleRename = (s: NoteTabSession | undefined): boolean => {
  if (!s?.editing || !s.note || s.draftTitle === undefined) return false
  const t = s.draftTitle.trim()
  return t !== '' && t !== s.note.title
}

export const isNoteSessionDirty = (s: NoteTabSession | undefined): boolean =>
  isNoteContentDirty(s) || hasPendingTitleRename(s)

// Default-safe DTO helpers
const asRecord = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback)
const num = (v: unknown, fallback = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback)
const pad2 = (n: number): string => String(n).padStart(2, '0')

export const readMetaRev = (doc: unknown): number => num(asRecord(doc)?.['rev'], 0)

export function normalizeClientVaultId(raw: string | undefined): string {
  const t = str(raw).trim()
  return t && t !== NOTES_DEFAULT_VAULT_ID && NOTES_VAULT_ID_RE.test(t) ? t : NOTES_DEFAULT_VAULT_ID
}

export const vaultActionParam = (vaultId: string): { vault?: string } =>
  vaultId === NOTES_DEFAULT_VAULT_ID ? {} : { vault: vaultId }

export function parsePersistedVaultId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const t = raw.trim()
  if (!t || t === NOTES_DEFAULT_VAULT_ID) return NOTES_DEFAULT_VAULT_ID
  return NOTES_VAULT_ID_RE.test(t) ? t : undefined
}

export function formatVaultMetaPath(vault: Pick<NotesVaultInfo, 'nodeId' | 'path'>): string | undefined {
  const cleanPath = vault.path.trim()
  const cleanNode = vault.nodeId.trim() || 'local'
  if (cleanNode !== 'local') return cleanPath ? `${cleanNode} · ${cleanPath}` : cleanNode
  return cleanPath || undefined
}

function readErrorParts(err: unknown): { code: unknown; status: unknown; message: string; details?: Record<string, unknown> } {
  if (typeof err === 'string') return { code: undefined, status: undefined, message: err }
  const rec = asRecord(err)
  if (!rec) return { code: undefined, status: undefined, message: '' }
  const inner = asRecord(rec['error'])
  return {
    code: rec['code'] ?? inner?.['code'],
    status: rec['status'],
    message: str(rec['message']),
    details: asRecord(rec['details']) ?? asRecord(inner?.['details']) ?? undefined,
  }
}

export const isNodeOfflineError = (err: unknown): boolean => {
  const { code, message } = readErrorParts(err)
  return code === 'node_offline' || /node_offline|is offline/i.test(message)
}

export const isConflictError = (err: unknown): boolean => {
  const { code, status, message } = readErrorParts(err)
  return code === 'conflict' || status === 409 || /\b409\b|conflict|modified on disk/i.test(message)
}

export const isAlreadyExistsError = (err: unknown): boolean => {
  const { code, message } = readErrorParts(err)
  return code === 'already_exists' || /already_exists|already exists/i.test(message)
}

export function parseFolderNotEmptyError(err: unknown): FolderNotEmptyDetails | null {
  const { code, message, details } = readErrorParts(err)
  const isNotEmpty =
    code === 'folder_not_empty' || code === 'directory_not_empty' || /folder_not_empty|directory_not_empty|not empty/i.test(message)
  if (!isNotEmpty) return null
  return { path: str(details?.['path']), noteCount: num(details?.['noteCount']), otherFileCount: num(details?.['otherFileCount']) }
}

export const makeNoteTabKey = (vaultId: string, relPath: string): string =>
  relPath ? formatNoteReferenceId(vaultId, relPath) : ''

export function parseNoteTabKey(tabKey: string): { vaultId: string; relPath: string } {
  const colonIdx = tabKey.indexOf(':')
  if (colonIdx !== -1 && NOTES_VAULT_ID_RE.test(tabKey.slice(0, colonIdx))) {
    return { vaultId: tabKey.slice(0, colonIdx), relPath: tabKey.slice(colonIdx + 1) }
  }
  return { vaultId: NOTES_DEFAULT_VAULT_ID, relPath: tabKey }
}

export interface NoteLinkTarget {
  vaultId: string
  relPath: string
  anchor?: string
  revision?: string
}

export const buildClientNoteDeepLinkTarget = (relPath: string, vaultId: string = NOTES_DEFAULT_VAULT_ID, anchor?: string, revision?: string): string =>
  buildNoteTarget(relPath, vaultId, anchor, anchor ? revision : undefined)

export const validateNoteAnchor = (anchor: string | undefined): string | undefined =>
  anchor && anchor.length <= 512 && !/[\u0000-\u001f\u007f]/.test(anchor) ? anchor : undefined

export function parseNoteLineAnchor(anchor: string): { line: number; endLine: number } | null {
  const match = NOTE_LINE_FRAGMENT_RE.exec(anchor)
  if (!match) return null
  const line = Number(match[1])
  const endLine = match[2] === undefined ? line : Number(match[2])
  return Number.isSafeInteger(line) && Number.isSafeInteger(endLine) && endLine >= line ? { line, endLine } : null
}

export function buildClientNotesListTarget(vaultId: string = NOTES_DEFAULT_VAULT_ID, options?: { folder?: string }): string {
  const id = normalizeClientVaultId(vaultId)
  const target = buildVaultDeepLinkTarget(id)
  const folder = normalizeFolderParam(options?.folder)
  return folder ? `${target}${id === NOTES_DEFAULT_VAULT_ID ? '?' : '&'}folder=${encodeURIComponent(folder)}` : target
}

export const normalizeFolderParam = (raw: string | undefined): string =>
  raw === undefined ? '' : raw.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').replace(/\/{2,}/g, '/')

export const isNoteInFolder = (note: NoteSummary, folder: string): boolean =>
  !folder || note.folder === folder || note.folder.startsWith(`${folder}/`)

export const sortNotesByModifiedDesc = (notes: readonly NoteSummary[]): NoteSummary[] =>
  [...notes].sort((a, b) => b.modifiedAt - a.modifiedAt || a.path.localeCompare(b.path))

export function matchesSearchQuery(note: NoteSummary, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase()
  if (!q) return true
  const haystack = `${note.title}\n${note.path}\n${note.excerpt}\n${note.preview ?? ''}`.toLowerCase()
  return q.split(/\s+/).filter(Boolean).every((tok) => haystack.includes(tok))
}

export const filterScopedNotes = (notes: readonly NoteSummary[], options: { folder: string; query: string }): NoteSummary[] =>
  sortNotesByModifiedDesc(notes.filter((n) => isNoteInFolder(n, options.folder) && matchesSearchQuery(n, options.query)))

export function countTreeFiles(nodes: readonly NoteTreeNode[]): number {
  let total = 0
  for (const n of nodes) total += n.kind === 'file' ? 1 : countTreeFiles(n.children ?? [])
  return total
}

export function filterNoteTree(
  nodes: readonly NoteTreeNode[],
  rawQuery: string,
  summaryByPath: ReadonlyMap<string, NoteSummary>,
  extraMatchedPaths?: ReadonlySet<string>,
): NoteTreeNode[] {
  const q = rawQuery.trim()
  if (!q) return [...nodes]
  const lower = q.toLowerCase()
  const out: NoteTreeNode[] = []
  for (const node of nodes) {
    if (node.kind === 'file') {
      const summary = summaryByPath.get(node.path)
      const matched =
        extraMatchedPaths?.has(node.path) === true ||
        (summary !== undefined
          ? matchesSearchQuery(summary, q)
          : node.name.toLowerCase().includes(lower) || node.path.toLowerCase().includes(lower) || (node.title?.toLowerCase().includes(lower) ?? false))
      if (matched) out.push(node)
      continue
    }
    const children = filterNoteTree(node.children ?? [], q, summaryByPath, extraMatchedPaths)
    if (children.length > 0 || node.name.toLowerCase().includes(lower) || node.path.toLowerCase().includes(lower)) {
      out.push({ ...node, count: countTreeFiles(children), children })
    }
  }
  return out
}

export function collectAllDirPaths(nodes: readonly NoteTreeNode[]): string[] {
  const out: string[] = []
  for (const n of nodes) {
    if (n.kind === 'dir') {
      out.push(n.path)
      if (n.children) out.push(...collectAllDirPaths(n.children))
    }
  }
  return out
}

export function splitFolderSegments(folder: string): FolderSegment[] {
  const norm = normalizeFolderParam(folder)
  if (!norm) return []
  let acc = ''
  return norm.split('/').map((part) => ({ label: part, path: (acc = acc ? `${acc}/${part}` : part) }))
}

export const getParentFolder = (notePath: string): string => {
  const idx = notePath.lastIndexOf('/')
  return idx > 0 ? notePath.slice(0, idx) : ''
}

export const getNoteBasenameTitle = (notePath: string): string =>
  (notePath.split('/').at(-1) ?? notePath).replace(/\.md$/i, '') || notePath

export function sanitizeExpandedNoteDirs(dirs: readonly string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const dir of dirs) {
    const norm = normalizeFolderParam(dir)
    if (!norm || seen.has(norm)) continue
    seen.add(norm)
    out.push(norm)
    if (out.length >= MAX_PERSISTED_EXPANDED_DIRS) break
  }
  return out
}

export const parsePersistedExpandedNoteDirs = (raw: unknown): string[] | undefined =>
  Array.isArray(raw) ? sanitizeExpandedNoteDirs(raw.filter((x): x is string => typeof x === 'string')) : undefined
export const parsePersistedNoteSearchQuery = (raw: unknown): string | undefined => (typeof raw === 'string' ? raw : undefined)
export const stringArraysEqual = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((v, i) => v === b[i])
export const collectAncestorDirPaths = (folderPath: string): string[] =>
  splitFolderSegments(folderPath).map((seg) => seg.path)

export function parseNotesDeepLinkHref(rawHref: string): NoteLinkTarget | null {
  const trimmed = rawHref.trim()
  const params = readNoteTargetParams(trimmed)
  if (!params) return null
  const relPath = params.get('path')?.trim() ?? ''
  if (!MARKDOWN_EXT_RE.test(relPath) || relPath.includes('\\') || relPath.includes('..')) return null
  const anchor = validateNoteAnchor(params.get('anchor') ?? undefined) ?? decodeNoteLinkFragment(trimmed)
  const revision = validateNoteRevision(params.get('revision') ?? undefined)
  return { vaultId: normalizeClientVaultId(params.get('vault') ?? undefined), relPath, ...(anchor ? { anchor } : {}), ...(revision ? { revision } : {}) }
}

function decodeNoteLinkFragment(href: string): string | undefined {
  const hashIndex = href.indexOf('#')
  if (hashIndex < 0) return undefined
  try { return validateNoteAnchor(decodeURIComponent(href.slice(hashIndex + 1))) } catch { return undefined }
}

export function resolveNoteLink(current: NoteLinkTarget, href: string): NoteLinkTarget | null {
  const deepLink = parseNotesDeepLinkHref(href)
  if (deepLink) return deepLink
  const anchor = decodeNoteLinkFragment(href)
  const relPath = href.startsWith('#') && anchor ? current.relPath : resolveRelativeHrefPath(current.relPath, href)
  return relPath && MARKDOWN_EXT_RE.test(relPath) ? { vaultId: current.vaultId, relPath, ...(anchor ? { anchor } : {}) } : null
}

export function buildClientNoteLinkHref(fromVaultId: string, fromRelPath: string, toVaultId: string, toRelPath: string, anchor?: string): string {
  const normFrom = normalizeClientVaultId(fromVaultId)
  const normTo = normalizeClientVaultId(toVaultId)
  if (normFrom !== normTo) return buildClientNoteDeepLinkTarget(toRelPath, normTo, anchor)
  const fromDirs = fromRelPath.split('/').slice(0, -1)
  const toParts = toRelPath.split('/')
  const toDirs = toParts.slice(0, -1)
  let common = 0
  while (common < fromDirs.length && common < toDirs.length && fromDirs[common] === toDirs[common]) common += 1
  const relSegs = [...Array<string>(fromDirs.length - common).fill('..'), ...toDirs.slice(common), toParts[toParts.length - 1] ?? toRelPath]
  const relativePath = relSegs.map((segment) => encodeURIComponent(segment)).join('/')
  return anchor === undefined ? relativePath : `${relativePath}#${encodeURIComponent(anchor)}`
}

export function formatModifiedTimestamp(modifiedAt: number, _locale: HelmxLocale): string {
  if (!Number.isFinite(modifiedAt) || modifiedAt <= 0) return ''
  const d = new Date(modifiedAt)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

export function formatNoteShortTimestamp(ms: number, nowMs = Date.now()): string {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const d = new Date(ms)
  const ref = new Date(Number.isFinite(nowMs) ? nowMs : Date.now())
  const md = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
  return d.getFullYear() === ref.getFullYear() ? `${md} ${pad2(d.getHours())}:${pad2(d.getMinutes())}` : `${d.getFullYear()}-${md}`
}

export const formatRelativeFolderLabel = (noteFolder: string, activeFolder: string): string =>
  !activeFolder ? noteFolder : noteFolder === activeFolder ? '' : noteFolder.startsWith(`${activeFolder}/`) ? noteFolder.slice(activeFolder.length + 1) : noteFolder

const RESERVED_FOLDER_SEGMENTS = new Set(['assets', 'node_modules', 'dist', 'build', 'target', 'vendor', '__pycache__', '.next', 'coverage'])
const ILLEGAL_FOLDER_CHAR_RE = /[\\:*?"<>|\x00-\x1f\x7f]/

export function validateClientFolderPath(raw: string): ClientFolderValidationError | null {
  const cleaned = raw.trim().replace(/^\/+|\/+$/g, '')
  if (!cleaned) return 'empty'
  if (cleaned.length > 240) return 'too_long'
  for (const seg of cleaned.split('/')) {
    const t = seg.trim()
    if (!t || t === '.' || t === '..' || t.startsWith('.')) return 'reserved_dot'
    if (ILLEGAL_FOLDER_CHAR_RE.test(t)) return 'illegal_chars'
    if (t.length > 180) return 'too_long'
    if (RESERVED_FOLDER_SEGMENTS.has(t.toLowerCase())) return 'reserved_name'
  }
  return null
}
