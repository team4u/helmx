/**
 * Pure client-side data models, session predicates, folder/search filtering,
 * relative Markdown link resolution, and formatting helpers for `builtin:notes`.
 */
import { asRecord, pad2 } from '@helmx/plugin-client'
import type { HelmxLocale } from '@helmx/protocol/browser'
import type { NoteReadResult, NoteSummary, NoteTreeNode, NotesVaultInfo as RegisteredVault } from '../contracts.js'
import { buildNoteTarget, buildVaultDeepLinkTarget, formatNoteKey, NOTE_LINE_FRAGMENT_RE, NOTES_DEFAULT_VAULT_ID, NOTES_VAULT_ID_RE, readNoteTargetParams, validateNoteRevision } from '../navigation.js'
import { MARKDOWN_EXT_RE, RESERVED_FOLDER_SEGMENTS, resolveRelativeHrefPath } from '../text-primitives.js'

// The library can display its default entry before the vault catalog loads.
export type NotesVaultInfo = Omit<RegisteredVault, 'bindingId'> & { bindingId?: string }
export type { NoteReadResult, NoteSummary, NoteTreeNode, NoteBacklink, CreateFolderResult } from '../contracts.js'
export {
  NOTES_DEFAULT_VAULT_ID, noteLineAnchor, validateNoteRevision, NOTES_PLUGIN_ID, NOTES_PROFILE_ID,
  NOTES_META_DOC,
} from '../navigation.js'
export { deriveFilenameTitle as getNoteBasenameTitle } from '../text-primitives.js'
export const NOTES_STREAM_BATCH_SIZE = 30
export const MAX_PERSISTED_EXPANDED_DIRS = 128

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

// Undo can match the previous disk snapshot while a different version is still being written.
export const isNoteSessionDirty = (s: NoteTabSession | undefined): boolean =>
  !!s && (s.saving || s.renamingTitle || isNoteContentDirty(s) || hasPendingTitleRename(s))

export const hasNoteSaveFailure = (s: NoteTabSession): boolean =>
  s.saveConflict || s.saveError !== undefined || s.titleError !== undefined

// Default-safe DTO helpers
const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback)
const num = (v: unknown, fallback = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback)

export const readMetaRev = (doc: unknown): number => num(asRecord(doc)?.['rev'], 0)

export function normalizeClientVaultId(raw: string | undefined): string {
  return parsePersistedVaultId(raw) ?? NOTES_DEFAULT_VAULT_ID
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
    details: asRecord(rec['details']) ?? asRecord(inner?.['details']),
  }
}

export function isVaultAccessLost(err: unknown): boolean {
  const { code, status } = readErrorParts(err)
  return status === 403 || code === 'resource_forbidden' || code === 'resource_changed'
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
  relPath ? formatNoteKey(vaultId, relPath) : ''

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

/** One local match set drives cards, tree and cross-folder counts. Server-only hits keep their order. */
export function filterNoteTree(
  nodes: readonly NoteTreeNode[], query: string,
  summaries: ReadonlyMap<string, NoteSummary>, matched: ReadonlySet<string>,
): NoteTreeNode[] {
  if (!query) return [...nodes]
  const lower = query.toLowerCase()
  const out: NoteTreeNode[] = []
  for (const node of nodes) {
    const nameMatches = node.name.toLowerCase().includes(lower) || node.path.toLowerCase().includes(lower)
    if (node.kind === 'file') {
      if (matched.has(node.path) || (!summaries.has(node.path) && (nameMatches || node.title?.toLowerCase().includes(lower)))) out.push(node)
    } else {
      const children = filterNoteTree(node.children ?? [], query, summaries, matched)
      if (!children.length && !nameMatches) continue
      const count = children.reduce((n, child) => n + (child.kind === 'file' ? 1 : child.count ?? 0), 0)
      out.push({ ...node, count, children })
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
