/**
 * Cross-node Vault path validation, scanning, reading, atomic CAS saving,
 * rename/move with relative-link rewriting, and deletion with orphan-asset sweeps.
 */
import { editableRevision, formatNumberedLines, paginateRawLines } from '@helmx/env-io'
import { HelmxError, type ScopedNodeFs, type TargetPathRef } from '@helmx/protocol'
import { hasControlChar } from '../shared-helpers.js'
import { extractNoteAssetReferences } from './asset-refs.js'
import {
  NOTES_IGNORED_DIR_NAMES,
  NOTES_MAX_FILE_BYTES,
  NOTES_MAX_SCAN_FILES,
  type CreateNoteInput,
  type DeleteFolderResult,
  type RenameFolderResult,
  type NoteDeleteResult,
  type NoteReadResult,
  type NoteRenameResult,
  type NoteRetainedAsset,
  type NoteSaveResult,
  type NoteSummary,
  type NoteTreeNode,
  type RenameNoteInput,
} from './contracts.js'
import {
  deriveFilenameTitle,
  sanitizeNoteFilenameTitle,
  validateNoteFilenameTitle,
} from './note-markdown.js'
import {
  rewriteMovedNoteOutgoingLinks,
  rewriteRelativeNoteLinksByMap,
} from './markdown-links.js'

import { NOTES_ASSET_DIR, RESERVED_FOLDER_SEGMENTS, splitNoteLines } from './text-primitives.js'
export { splitNoteLines }

const MAX_REL_PATH_LENGTH = 512
export const FS_CONCURRENT_READS = 8

export interface NoteDocSnapshot extends RawNoteSaveResult {}

export interface VaultAssetReferenceScanResult {
  referencesByAsset: Map<string, string[]>
  scanComplete: boolean
  scannedNoteCount: number
  skippedNoteCount: number
  hitScanLimit: boolean
}
type ReadVaultNoteOptions = { offset?: number; limit?: number; signal?: AbortSignal } & (
  { editable: true; redact: (text: string) => string } | { editable?: false }
)
export type RawNoteReadResult = Omit<NoteReadResult, 'vault' | 'nodeId' | 'target'>
export type RawNoteSaveResult = Omit<NoteSaveResult, 'vault' | 'nodeId' | 'target'>
export type RawNoteRenameResult = Omit<NoteRenameResult, 'vault' | 'nodeId' | 'target'> & {
  updatedNotes: NoteDocSnapshot[]
  renamedNote?: NoteDocSnapshot
}
export interface RawFolderRenameResult extends Omit<RenameFolderResult, 'vault' | 'nodeId'> {
  movedNoteDocs: NoteDocSnapshot[]
  updatedNotes: NoteDocSnapshot[]
}
export interface RawFolderDeleteResult extends Omit<DeleteFolderResult, 'vault' | 'nodeId'> {}
export interface DeleteVaultFolderOptions { recursive?: boolean; deleteOrphanAssets?: boolean }
export interface DeleteVaultNoteOptions { deleteOrphanAssets?: boolean; excludeAssets?: ReadonlyArray<string> }
export interface DeleteVaultNoteWithFsDeps {
  withTargetLock<T>(target: TargetPathRef, fn: () => Promise<T>, opts?: { signal?: AbortSignal }): Promise<T>
  deleteAsset: (assetRelPath: string) => Promise<{ path: string; deleted: true }>
  normalizeAssetPath: (rawPath: string) => string
  signal?: AbortSignal
}
export interface ScannedVaultTreeSnapshot {
  /** A watch hint verifies only these paths. Absence elsewhere cannot prove deletion. */
  onlyPaths?: ReadonlySet<string>
  complete: boolean
  vaultDir: string
  entries: Array<{ relPath: string; mtimeMs: number; size: number }>
  dirs: string[]
}

export const formatDefaultInboxFolder = (date: Date): string =>
  `inbox/${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`

export function validateVaultRelPathSegments(raw: string, kind: 'path' | 'folder' | 'asset', allowAnyVaultFolder = false): string {
  const asset = kind === 'asset'
  const key = asset ? 'path' : kind
  const label = asset ? 'Asset path' : kind === 'path' ? 'Note path' : 'Note folder'
  if (typeof raw !== 'string') throw new HelmxError('validation_error', `${label} must be a string`, 400)
  const trimmed = kind === 'folder' ? raw.trim().replace(/\/+$/, '') : raw.trim()
  if (kind === 'folder' && trimmed === '') return ''
  if (
    !trimmed ||
    trimmed.length > MAX_REL_PATH_LENGTH ||
    (asset ? hasControlChar(trimmed) : trimmed.includes('\0')) ||
    trimmed.includes('\\') ||
    trimmed.startsWith('/') ||
    /^[A-Za-z]:/.test(trimmed)
  ) {
    throw new HelmxError('validation_error', `Invalid Vault-relative ${asset ? 'asset' : 'note'} ${key}: '${raw}'`, 400, { [key]: raw })
  }
  const segments = trimmed.split('/')
  if (asset && !allowAnyVaultFolder && (segments.length < 2 || segments[0] !== NOTES_ASSET_DIR)) {
    throw new HelmxError('validation_error', `Asset path must reside strictly under '${NOTES_ASSET_DIR}/': '${raw}'`, 400, { path: raw })
  }
  for (const segment of segments) {
    if (!segment || segment.startsWith('.')) {
      const location = asset ? 'asset path' : `Vault ${kind}`
      throw new HelmxError('validation_error', `Illegal or hidden path segment in ${location}: '${raw}'`, 400, { [key]: raw, segment })
    }
  }
  return trimmed
}

export function normalizeNoteRelPath(rawPath: string): string {
  const normalized = validateVaultRelPathSegments(rawPath, 'path')
  if (!/\.md$/i.test(normalized)) {
    throw new HelmxError('validation_error', `Only Markdown (.md) notes are accessible: '${normalized}'`, 400, {
      path: normalized,
    })
  }
  return normalized
}

export function normalizeNoteFolderRelPath(rawFolder: string): string {
  return validateVaultRelPathSegments(rawFolder, 'folder')
}

export function normalizeMutableFolderRelPath(rawFolder: string): string {
  const normalized = normalizeNoteFolderRelPath(rawFolder)
  if (!normalized) throw new HelmxError('validation_error', 'Folder path must not be empty', 400, { path: rawFolder })
  return normalized
    .split('/')
    .map((seg) => {
      if (RESERVED_FOLDER_SEGMENTS.has(seg.toLowerCase())) {
        throw new HelmxError('validation_error', `Folder name '${seg}' is reserved or ignored by Notes Vault`, 400, {
          path: rawFolder,
          segment: seg,
        })
      }
      return validateNoteFilenameTitle(seg)
    })
    .join('/')
}

export function buildVaultTree(notes: readonly NoteSummary[], extraDirs: readonly string[] = []): NoteTreeNode[] {
  interface MutableDir { name: string; path: string; dirs: Map<string, MutableDir>; files: NoteTreeNode[] }
  const root: MutableDir = { name: '', path: '', dirs: new Map(), files: [] }
  const ensureDir = (segments: readonly string[]): MutableDir => {
    let cur = root
    for (const seg of segments) {
      let child = cur.dirs.get(seg)
      if (!child) {
        child = { name: seg, path: cur.path ? `${cur.path}/${seg}` : seg, dirs: new Map(), files: [] }
        cur.dirs.set(seg, child)
      }
      cur = child
    }
    return cur
  }

  for (const rawDir of extraDirs) {
    const segs = rawDir.split('/').filter(Boolean)
    if (segs.length > 0 && !segs.some((s) => s.startsWith('.') || RESERVED_FOLDER_SEGMENTS.has(s.toLowerCase()))) {
      ensureDir(segs)
    }
  }
  for (const note of notes) {
    const segs = note.path.split('/')
    ensureDir(segs.slice(0, -1)).files.push({
      name: segs[segs.length - 1]!,
      path: note.path,
      kind: 'file',
      title: note.title,
      modifiedAt: note.modifiedAt,
    })
  }

  const finalize = (dir: MutableDir): { nodes: NoteTreeNode[]; count: number } => {
    const dirNodes: NoteTreeNode[] = []
    let total = 0
    for (const sub of [...dir.dirs.values()].sort((a, b) => a.name.localeCompare(b.name))) {
      const res = finalize(sub)
      total += res.count
      dirNodes.push({ name: sub.name, path: sub.path, kind: 'dir', count: res.count, children: res.nodes })
    }
    const files = [...dir.files].sort((a, b) => a.name.localeCompare(b.name))
    return { nodes: [...dirNodes, ...files], count: total + files.length }
  }
  return finalize(root).nodes
}

export function mapScopedFsNoteError(err: unknown, relPath?: string): never {
  if (err instanceof HelmxError) {
    const details = { ...(err.details ?? {}), ...(relPath !== undefined ? { path: relPath } : {}) }
    if (err.code === 'path_escape') throw new HelmxError('notes_path_escape', err.message, 403, details)
    if (err.code === 'payload_too_large') throw new HelmxError('notes_file_too_large', err.message, 413, details)
    if (err.code === 'is_directory' || err.code === 'not_a_directory') {
      throw new HelmxError('validation_error', err.message, 400, details)
    }
  }
  throw err
}

function assertNoteByteLimit(content: string, relPath?: string): void {
  const size = Buffer.byteLength(content, 'utf-8')
  if (size > NOTES_MAX_FILE_BYTES) {
    throw new HelmxError('notes_file_too_large', `Note content exceeds the ${NOTES_MAX_FILE_BYTES}-byte limit (${size} bytes)`, 413, {
      ...(relPath !== undefined ? { path: relPath } : {}),
      size,
      maxBytes: NOTES_MAX_FILE_BYTES,
    })
  }
}

export async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  signal: AbortSignal | undefined,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let nextIdx = 0
  await Promise.all(
    Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, async () => {
      while (nextIdx < items.length) {
        if (signal?.aborted) return
        const idx = nextIdx++
        results[idx] = await fn(items[idx]!)
      }
    }),
  )
  return results
}

async function scanMarkdownTree(fs: ScopedNodeFs, signal?: AbortSignal, opts: { includeDirs?: boolean } = {}) {
  try {
    return await fs.scanTree(
      {
        ignoreDirs: [...NOTES_IGNORED_DIR_NAMES],
        ignoreHidden: true,
        extensions: ['.md'],
        ...(opts.includeDirs ? { includeDirs: true } : {}),
        maxEntries: NOTES_MAX_SCAN_FILES,
      },
      signal,
    )
  } catch (err) {
    if (err instanceof HelmxError && err.code === 'not_found') return null
    mapScopedFsNoteError(err)
  }
}

const isValidNoteRelPath = (relPath: string): boolean => {
  try { normalizeNoteRelPath(relPath); return true } catch { return false }
}

export async function scanVaultTreeEntriesWithFs(
  fs: ScopedNodeFs,
  options: { signal?: AbortSignal } = {},
): Promise<ScannedVaultTreeSnapshot> {
  const { signal } = options
  const empty: ScannedVaultTreeSnapshot = { complete: false, vaultDir: fs.rootPath, entries: [], dirs: [] }
  if (signal?.aborted) return empty
  const treeResult = await scanMarkdownTree(fs, signal, { includeDirs: true })
  if (!treeResult || signal?.aborted) return empty

  const dirs = (treeResult.dirs ?? []).filter((d) => {
    try {
      const norm = normalizeNoteFolderRelPath(d)
      return norm !== '' && !norm.split('/').some((seg) => RESERVED_FOLDER_SEGMENTS.has(seg.toLowerCase()))
    } catch {
      return false
    }
  })
  const entries = treeResult.entries
    .filter((e) => e.size <= NOTES_MAX_FILE_BYTES && isValidNoteRelPath(e.relPath))
    .map((e) => ({ relPath: e.relPath, mtimeMs: Math.round(e.mtimeMs), size: e.size }))
  return { vaultDir: fs.rootPath, entries, dirs, complete: !treeResult.truncated }
}

/** Derived scans can retain old data on individual file failures, but must surface node and cancellation errors. */
export async function readScannedNote(fs: ScopedNodeFs, path: string, signal?: AbortSignal) {
  try {
    return await fs.readText(path, { maxBytes: NOTES_MAX_FILE_BYTES, signal })
  } catch (err) {
    if (err instanceof HelmxError && (err.code === 'node_offline' || err.code === 'aborted')) throw err
    return null
  }
}

export async function scanVaultAssetReferencesWithFs(
  fs: ScopedNodeFs,
  options: { excludeNotePath?: string; signal?: AbortSignal } = {},
): Promise<VaultAssetReferenceScanResult> {
  const referencesByAsset = new Map<string, string[]>()
  const { signal, excludeNotePath } = options
  if (signal?.aborted) return { referencesByAsset, scanComplete: false, scannedNoteCount: 0, skippedNoteCount: 0, hitScanLimit: false }
  const treeResult = await scanMarkdownTree(fs, signal)
  if (!treeResult) return { referencesByAsset, scanComplete: true, scannedNoteCount: 0, skippedNoteCount: 0, hitScanLimit: false }

  let scannedNoteCount = 0
  let skippedNoteCount = 0
  const candidates = treeResult.entries.filter(
    (e) => (excludeNotePath === undefined || e.relPath !== excludeNotePath) && isValidNoteRelPath(e.relPath),
  )
  await runWithConcurrency(candidates, FS_CONCURRENT_READS, signal, async (entry) => {
    if (signal?.aborted) return
    if (entry.size > NOTES_MAX_FILE_BYTES) { skippedNoteCount += 1; return }
    const read = await readScannedNote(fs, entry.relPath, signal)
    if (!read) { skippedNoteCount += 1; return }
    scannedNoteCount += 1
    for (const ref of extractNoteAssetReferences(entry.relPath, read.content)) {
      let holders = referencesByAsset.get(ref.assetPath)
      if (!holders) { holders = []; referencesByAsset.set(ref.assetPath, holders) }
      holders.push(entry.relPath)
    }
  })
  for (const holders of referencesByAsset.values()) holders.sort((a, b) => a.localeCompare(b))
  return {
    referencesByAsset,
    scanComplete: !treeResult.truncated && skippedNoteCount === 0 && !signal?.aborted,
    scannedNoteCount,
    skippedNoteCount,
    hitScanLimit: treeResult.truncated,
  }
}

function notePage(raw: string, offset?: number, limit?: number) {
  const lines = splitNoteLines(raw)
  const totalLines = lines.length
  const start = (offset ?? 1) - 1
  const end = limit === undefined ? totalLines : Math.min(totalLines, start + limit)
  const content = offset === undefined && limit === undefined ? raw : lines.slice(start, end).join('\n')
  return {
    content, totalLines, startLine: start < totalLines ? start + 1 : 0,
    endLine: start < totalLines ? end : 0, hasMore: end < totalLines,
  }
}

function validatePositiveIntParam(name: 'offset' | 'limit', value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new HelmxError('validation_error', `Invalid '${name}' parameter: expected an integer >= 1`, 400, { [name]: value })
  }
  return value
}

export async function readVaultNoteWithFs(
  fs: ScopedNodeFs,
  rawPath: string,
  options: ReadVaultNoteOptions = {},
): Promise<RawNoteReadResult> {
  const relPath = normalizeNoteRelPath(rawPath)
  const offset = validatePositiveIntParam('offset', options.offset)
  const limit = validatePositiveIntParam('limit', options.limit)
  const read = await fs.readText(relPath, {
    maxBytes: NOTES_MAX_FILE_BYTES, signal: options.signal, requireExactUtf8: options.editable,
  }).catch((err) => {
    if (options.editable && err instanceof HelmxError && err.code === 'invalid_utf8') {
      throw new HelmxError('editable_unavailable', err.message, 400, err.details)
    }
    mapScopedFsNoteError(err, relPath)
  })
  const meta = {
    path: relPath, title: deriveFilenameTitle(relPath),
    modifiedAt: Math.round(read.mtimeMs), size: read.size, sha256: read.sha256,
  }
  if (options.editable) {
    const revision = editableRevision(fs.nodeId, read.canonicalPath, read.content, options.redact)
    if (revision === undefined) throw new HelmxError('editable_unavailable', 'The note must be unredacted UTF-8 text without NUL bytes to use editable mode.', 400, { path: relPath })
    const page = paginateRawLines(read.content, { offset, limit })
    if ('error' in page) throw new HelmxError('editable_unavailable', page.error, 400, { path: relPath })
    return {
      ...meta, revision, content: formatNumberedLines(page.startLine, page.lines), totalLines: page.totalLines,
      startLine: page.startLine, endLine: page.startLine + page.lines.length - 1, hasMore: page.nextOffset !== undefined,
      ...(page.nextOffset !== undefined ? { nextOffset: page.nextOffset } : {}),
      ...(page.truncation !== undefined ? { truncation: page.truncation } : {}),
    }
  }
  return { ...meta, ...notePage(read.content, offset, limit) }
}

export async function saveVaultNoteWithFs(
  fs: ScopedNodeFs,
  input: { path: string; content: string; expectedSha256?: string },
  deps: { redact: (text: string) => string; signal?: AbortSignal },
): Promise<RawNoteSaveResult> {
  const relPath = normalizeNoteRelPath(input.path)
  assertNoteByteLimit(input.content, relPath)
  const safeContent = deps.redact(input.content)
  assertNoteByteLimit(safeContent, relPath)
  const written = await fs
    .writeTextCas(relPath, safeContent, {
      ...(input.expectedSha256 !== undefined ? { expectedSha256: input.expectedSha256 } : {}),
      maxBytes: NOTES_MAX_FILE_BYTES,
      mkdirParents: true,
      signal: deps.signal,
    })
    .catch((err) => mapScopedFsNoteError(err, relPath))
  return { path: relPath, content: safeContent, sha256: written.sha256, modifiedAt: Math.round(written.mtimeMs), size: written.size }
}

export async function writeUniqueMarkdownNoteWithFs(
  fs: ScopedNodeFs,
  options: { folder: string; title: string; fullContent: string; now?: Date; emptySlugFallback?: string },
  deps: { redact: (text: string) => string; signal?: AbortSignal },
): Promise<RawNoteReadResult> {
  assertNoteByteLimit(options.fullContent)
  const folder = options.folder ? normalizeNoteFolderRelPath(options.folder) : ''
  const baseName = sanitizeNoteFilenameTitle(options.title, options.emptySlugFallback ?? 'Untitled')
  const safeContent = deps.redact(options.fullContent)
  assertNoteByteLimit(safeContent)

  for (let attempt = 1; attempt <= 1000; attempt += 1) {
    const fileName = attempt === 1 ? `${baseName}.md` : `${baseName} ${attempt}.md`
    const relPath = normalizeNoteRelPath(folder ? `${folder}/${fileName}` : fileName)
    try {
      const written = await fs.createExclusive(relPath, safeContent, {
        maxBytes: NOTES_MAX_FILE_BYTES, mkdirParents: true, signal: deps.signal,
      })
      return {
        path: relPath, title: deriveFilenameTitle(relPath), ...notePage(safeContent),
        modifiedAt: Math.round(written.mtimeMs),
        size: written.size,
        sha256: written.sha256,
      }
    } catch (err) {
      if (err instanceof HelmxError && err.code === 'already_exists') continue
      mapScopedFsNoteError(err, relPath)
    }
  }
  throw new HelmxError('conflict', `Unable to allocate a unique note filename in '${folder}' after 1000 attempts`, 409, { folder })
}

export async function createVaultNoteWithFs(
  fs: ScopedNodeFs,
  input: CreateNoteInput,
  deps: { redact: (text: string) => string; now?: () => Date; defaultToRoot?: boolean; signal?: AbortSignal },
): Promise<RawNoteReadResult> {
  const now = deps.now ? deps.now() : new Date()
  const requestedFolder = input.folder !== undefined ? normalizeNoteFolderRelPath(input.folder) : ''
  const targetFolder = requestedFolder || (deps.defaultToRoot ? '' : formatDefaultInboxFolder(now))
  return writeUniqueMarkdownNoteWithFs(
    fs,
    {
      folder: targetFolder,
      title: typeof input.title === 'string' ? input.title.trim() : '',
      fullContent: typeof input.content === 'string' ? input.content : '',
      now,
      emptySlugFallback: 'Untitled',
    },
    deps,
  )
}

// Unified rename link-rewrite helpers shared by note rename and folder rename
interface RewriteOptions { vaultId: string; redact: (text: string) => string; signal?: AbortSignal }

async function rewriteNote(
  fs: ScopedNodeFs, path: string, moves: ReadonlyMap<string, string>,
  { vaultId, redact, signal }: RewriteOptions, oldPath?: string, forceRewrite = false,
) {
  let read
  try {
    read = await fs.readText(path, { maxBytes: NOTES_MAX_FILE_BYTES, signal })
  } catch {
    return null
  }
  const snapshot = (content: string, stat: Pick<typeof read, 'sha256' | 'size' | 'mtimeMs'>, rewritten: boolean) => ({
    doc: { path, content, sha256: stat.sha256, modifiedAt: Math.round(stat.mtimeMs), size: stat.size }, rewritten,
  })
  const parent = (name: string) => name.slice(0, name.lastIndexOf('/') + 1)
  const out = oldPath === undefined ? rewriteRelativeNoteLinksByMap(read.content, vaultId, path, moves)
    : forceRewrite || parent(oldPath) !== parent(path) ? rewriteMovedNoteOutgoingLinks(read.content, vaultId, oldPath, path, moves)
    : undefined
  if (out && out.updatedCount > 0 && out.markdown !== read.content) {
    const content = redact(out.markdown)
    try {
      const written = await fs.writeTextCas(path, content, {
        expectedSha256: read.sha256, maxBytes: NOTES_MAX_FILE_BYTES, mkdirParents: false, signal,
      })
      return snapshot(content, written, true)
    } catch {
      // Concurrent edits never fail the rename. Index moved notes even if the rewrite lost its CAS.
    }
  }
  return snapshot(read.content, read, false)
}

async function rewriteIncomingVaultLinks(fs: ScopedNodeFs, moves: ReadonlyMap<string, string>, deps: RewriteOptions) {
  const updatedNotes: NoteDocSnapshot[] = []
  if (!moves.size || deps.signal?.aborted) return updatedNotes
  const tree = await scanMarkdownTree(fs, deps.signal)
  if (!tree || deps.signal?.aborted) return updatedNotes
  const destinations = new Set(moves.values())
  const others = tree.entries.filter(e => !destinations.has(e.relPath) && e.size <= NOTES_MAX_FILE_BYTES && isValidNoteRelPath(e.relPath))
  await runWithConcurrency(others, FS_CONCURRENT_READS, deps.signal, async ({ relPath }) => {
    if (deps.signal?.aborted) return
    const result = await rewriteNote(fs, relPath, moves, deps)
    if (result?.rewritten) updatedNotes.push(result.doc)
  })
  return updatedNotes
}

export async function renameVaultNoteWithFs(
  fs: ScopedNodeFs,
  input: RenameNoteInput,
  deps: RewriteOptions,
): Promise<RawNoteRenameResult> {
  const oldRelPath = normalizeNoteRelPath(input.path)
  let newRelPath: string
  if (typeof input.newPath === 'string' && input.newPath.trim() !== '') {
    const normalized = normalizeNoteRelPath(input.newPath)
    validateNoteFilenameTitle(normalized.slice(normalized.lastIndexOf('/') + 1))
    newRelPath = normalized
  } else if (typeof input.title === 'string') {
    const cleanTitle = validateNoteFilenameTitle(input.title)
    const slashIdx = oldRelPath.lastIndexOf('/')
    const parentDir = slashIdx === -1 ? '' : oldRelPath.slice(0, slashIdx)
    newRelPath = normalizeNoteRelPath(parentDir ? `${parentDir}/${cleanTitle}.md` : `${cleanTitle}.md`)
  } else {
    throw new HelmxError('validation_error', "Either 'title' or 'newPath' must be provided to rename a note", 400, { path: oldRelPath })
  }

  if (oldRelPath === newRelPath) {
    const read = await fs.readText(oldRelPath, { maxBytes: NOTES_MAX_FILE_BYTES, signal: deps.signal }).catch((err) => mapScopedFsNoteError(err, oldRelPath))
    return { oldPath: oldRelPath, path: newRelPath, title: deriveFilenameTitle(newRelPath), modifiedAt: Math.round(read.mtimeMs), size: read.size, updatedLinks: [], updatedNotes: [] }
  }

  const moved = await fs
    .renameFile(oldRelPath, newRelPath, { mkdirParents: true, overwrite: false, rejectSymlink: true, signal: deps.signal })
    .catch((err) => mapScopedFsNoteError(err, newRelPath))

  const movedMap = new Map([[oldRelPath, newRelPath]])
  const outgoing = await rewriteNote(fs, newRelPath, movedMap, deps, oldRelPath)
  const updatedNotes = await rewriteIncomingVaultLinks(fs, movedMap, deps)
  return {
    oldPath: oldRelPath, path: newRelPath, title: deriveFilenameTitle(newRelPath),
    modifiedAt: outgoing?.rewritten ? outgoing.doc.modifiedAt : Math.round(moved.mtimeMs),
    size: outgoing?.rewritten ? outgoing.doc.size : moved.size,
    updatedLinks: updatedNotes.map(note => note.path).sort((a, b) => a.localeCompare(b)),
    updatedNotes,
    ...(outgoing ? { renamedNote: outgoing.doc } : {}),
  }
}

// Unified canonical-lock + orphan-asset sweep shared by note & folder deletion
async function withVaultCanonicalLock<T>(
  fs: ScopedNodeFs,
  relPath: string,
  notFoundMessage: string,
  deps: Pick<DeleteVaultNoteWithFsDeps, 'withTargetLock' | 'signal'>,
  fn: () => Promise<T>,
): Promise<T> {
  let canonRoot: string
  try {
    canonRoot = await fs.canonicalRoot(deps.signal)
  } catch (err) {
    if (err instanceof HelmxError && err.code === 'not_found') {
      throw new HelmxError('not_found', notFoundMessage, 404, { path: relPath })
    }
    mapScopedFsNoteError(err, relPath)
  }
  return deps.withTargetLock({ nodeId: fs.nodeId, path: canonRoot }, fn, { signal: deps.signal })
}

async function sweepOrphanAssetsWithFs(
  fs: ScopedNodeFs,
  candidateAssets: readonly string[],
  deps: DeleteVaultNoteWithFsDeps,
  options: { excludeSet?: ReadonlySet<string>; noteScanSkipped: boolean },
): Promise<{ deletedAssets: string[]; retainedAssets: NoteRetainedAsset[] }> {
  const deletedAssets: string[] = []
  const retainedAssets: NoteRetainedAsset[] = []
  if (candidateAssets.length === 0) return { deletedAssets, retainedAssets }

  const scan = await scanVaultAssetReferencesWithFs(fs, { signal: deps.signal })
  for (const assetPath of candidateAssets) {
    if (options.excludeSet?.has(assetPath)) {
      retainedAssets.push({ path: assetPath, reason: 'excluded' })
      continue
    }
    if (!scan.scanComplete || options.noteScanSkipped) {
      retainedAssets.push({ path: assetPath, reason: 'reference_scan_incomplete' })
      continue
    }
    const refs = scan.referencesByAsset.get(assetPath)
    if (refs && refs.length > 0) {
      retainedAssets.push({ path: assetPath, reason: 'referenced_by_other_notes', referencedBy: refs })
      continue
    }
    try {
      await deps.deleteAsset(assetPath)
      deletedAssets.push(assetPath)
    } catch (err) {
      retainedAssets.push({
        path: assetPath,
        reason: err instanceof HelmxError && err.code === 'not_found' ? 'not_found' : 'delete_failed',
      })
    }
  }
  return { deletedAssets, retainedAssets }
}

export async function deleteVaultNoteWithFs(
  fs: ScopedNodeFs,
  rawPath: string,
  deps: DeleteVaultNoteWithFsDeps,
  options: DeleteVaultNoteOptions = {},
): Promise<NoteDeleteResult> {
  const relPath = normalizeNoteRelPath(rawPath)
  const excludeSet = new Set((options.excludeAssets ?? []).map((a) => deps.normalizeAssetPath(a)))
  return withVaultCanonicalLock(fs, relPath, `Note '${relPath}' not found`, deps, async () => {
    let candidateAssets: string[] = []
    let noteScanSkipped = false
    if (options.deleteOrphanAssets === true) {
      try {
        const read = await fs.readText(relPath, { maxBytes: NOTES_MAX_FILE_BYTES, signal: deps.signal })
        candidateAssets = extractNoteAssetReferences(relPath, read.content).map((ref) => ref.assetPath)
      } catch (err) {
        if (err instanceof HelmxError && err.code === 'payload_too_large') noteScanSkipped = true
        else mapScopedFsNoteError(err, relPath)
      }
    }
    await fs.removeFile(relPath, { rejectSymlink: true, signal: deps.signal }).catch((err) => mapScopedFsNoteError(err, relPath))
    const swept =
      options.deleteOrphanAssets === true
        ? await sweepOrphanAssetsWithFs(fs, candidateAssets, deps, { excludeSet, noteScanSkipped })
        : { deletedAssets: [], retainedAssets: [] }
    return { path: relPath, deleted: true, ...swept }
  })
}

export async function createVaultFolderWithFs(
  fs: ScopedNodeFs,
  rawFolder: string,
  signal?: AbortSignal,
): Promise<{ path: string; created: true }> {
  const folder = normalizeMutableFolderRelPath(rawFolder)
  try {
    await fs.stat(folder, signal)
    throw new HelmxError('already_exists', `Folder '${folder}' already exists`, 409, { path: folder })
  } catch (err) {
    if (err instanceof HelmxError && err.code === 'already_exists') throw err
    if (!(err instanceof HelmxError && err.code === 'not_found')) mapScopedFsNoteError(err, folder)
  }
  await fs.createDir(folder, { recursive: true, signal }).catch((err) => mapScopedFsNoteError(err, folder))
  return { path: folder, created: true }
}

export async function renameVaultFolderWithFs(
  fs: ScopedNodeFs,
  input: { path: string; newPath: string },
  deps: RewriteOptions,
): Promise<RawFolderRenameResult> {
  const oldFolder = normalizeMutableFolderRelPath(input.path)
  const newFolder = normalizeMutableFolderRelPath(input.newPath)
  if (oldFolder === newFolder) {
    const st = await fs.stat(oldFolder, deps.signal).catch((err) => mapScopedFsNoteError(err, oldFolder))
    if (st.kind !== 'directory') throw new HelmxError('validation_error', `Path '${oldFolder}' is not a directory`, 400, { path: oldFolder })
    return { oldPath: oldFolder, path: newFolder, movedNotes: [], updatedLinks: [], movedNoteDocs: [], updatedNotes: [] }
  }
  if (newFolder.startsWith(`${oldFolder}/`)) {
    throw new HelmxError('validation_error', `Cannot move folder '${oldFolder}' into its own subfolder '${newFolder}'`, 400, { path: oldFolder, newPath: newFolder })
  }

  const preScan = await scanMarkdownTree(fs, deps.signal)
  const prefix = `${oldFolder}/`
  const movedPathMap = new Map<string, string>()
  const movedNotes: Array<{ oldPath: string; path: string }> = []
  for (const entry of preScan?.entries ?? []) {
    if (entry.relPath.startsWith(prefix) && isValidNoteRelPath(entry.relPath)) {
      const nextRel = `${newFolder}${entry.relPath.slice(oldFolder.length)}`
      movedPathMap.set(entry.relPath, nextRel)
      movedNotes.push({ oldPath: entry.relPath, path: nextRel })
    }
  }
  movedNotes.sort((a, b) => a.path.localeCompare(b.path))

  await fs
    .renameDir(oldFolder, newFolder, { mkdirParents: true, rejectSymlink: true, signal: deps.signal })
    .catch((err) => mapScopedFsNoteError(err, newFolder))

  const movedNoteDocs: NoteDocSnapshot[] = []
  const updatedLinksSet = new Set<string>()
  if (movedNotes.length > 0 && !deps.signal?.aborted) {
    await runWithConcurrency(movedNotes, FS_CONCURRENT_READS, deps.signal, async (pair) => {
      const res = await rewriteNote(fs, pair.path, movedPathMap, deps, pair.oldPath, true)
      if (!res) return
      if (res.rewritten) updatedLinksSet.add(pair.path)
      movedNoteDocs.push(res.doc)
    })
  }
  const updatedNotes = await rewriteIncomingVaultLinks(fs, movedPathMap, deps)
  for (const note of updatedNotes) updatedLinksSet.add(note.path)

  return {
    oldPath: oldFolder,
    path: newFolder,
    movedNotes,
    updatedLinks: [...updatedLinksSet].sort((a, b) => a.localeCompare(b)),
    movedNoteDocs,
    updatedNotes,
  }
}

async function inspectFolderContents(fs: ScopedNodeFs, folder: string, signal?: AbortSignal) {
  const direct = await fs.listDir(folder, signal)
  if (direct.length === 0) return { notePaths: [] as string[], otherFileCount: 0, directEntryCount: 0 }
  const notePaths: string[] = []
  let otherFileCount = 0
  const queue: string[] = []
  const classify = (entries: Awaited<ReturnType<ScopedNodeFs['listDir']>>): void => {
    for (const entry of entries) {
      if (entry.kind === 'directory') queue.push(entry.relPath)
      else if (entry.kind === 'file' && /\.md$/i.test(entry.name) && isValidNoteRelPath(entry.relPath)) notePaths.push(entry.relPath)
      else otherFileCount += 1
    }
  }
  classify(direct)
  while (queue.length > 0 && !signal?.aborted) {
    try { classify(await fs.listDir(queue.shift()!, signal)) } catch { otherFileCount += 1 }
  }
  notePaths.sort((a, b) => a.localeCompare(b))
  return { notePaths, otherFileCount, directEntryCount: direct.length }
}

export async function deleteVaultFolderWithFs(
  fs: ScopedNodeFs,
  rawFolder: string,
  deps: DeleteVaultNoteWithFsDeps,
  options: DeleteVaultFolderOptions = {},
): Promise<RawFolderDeleteResult> {
  const folder = normalizeMutableFolderRelPath(rawFolder)
  const recursive = options.recursive === true
  return withVaultCanonicalLock(fs, folder, `Folder '${folder}' not found`, deps, async () => {
    const st = await fs.stat(folder, deps.signal).catch((err) => mapScopedFsNoteError(err, folder))
    if (st.kind !== 'directory') throw new HelmxError('validation_error', `Path '${folder}' is not a directory`, 400, { path: folder })
    const contents = await inspectFolderContents(fs, folder, deps.signal)
    if (!recursive && contents.directEntryCount > 0) {
      throw new HelmxError(
        'folder_not_empty',
        `Folder '${folder}' is not empty (${contents.notePaths.length} notes, ${contents.otherFileCount} other files)`,
        409,
        { path: folder, noteCount: contents.notePaths.length, otherFileCount: contents.otherFileCount },
      )
    }

    const candidateAssetSet = new Set<string>()
    let noteScanSkipped = false
    if (recursive && options.deleteOrphanAssets === true && contents.notePaths.length > 0) {
      await runWithConcurrency(contents.notePaths, FS_CONCURRENT_READS, deps.signal, async (relPath) => {
        if (deps.signal?.aborted) return
        try {
          const read = await fs.readText(relPath, { maxBytes: NOTES_MAX_FILE_BYTES, signal: deps.signal })
          for (const ref of extractNoteAssetReferences(relPath, read.content)) candidateAssetSet.add(ref.assetPath)
        } catch (err) {
          if (err instanceof HelmxError && err.code === 'payload_too_large') noteScanSkipped = true
        }
      })
    }

    await fs.removeDir(folder, { recursive, rejectSymlink: true, signal: deps.signal }).catch((err) => mapScopedFsNoteError(err, folder))
    const swept =
      recursive && options.deleteOrphanAssets === true
        ? await sweepOrphanAssetsWithFs(fs, [...candidateAssetSet].sort((a, b) => a.localeCompare(b)), deps, { noteScanSkipped })
        : { deletedAssets: [], retainedAssets: [] }
    return {
      path: folder,
      deleted: true,
      deletedNotes: contents.notePaths,
      deletedOtherFiles: contents.otherFileCount,
      ...swept,
    }
  })
}
