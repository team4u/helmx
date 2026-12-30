/**
 * Cross-node Vault scanning, reading, atomic CAS saving,
 * rename/move with relative-link rewriting, and deletion with orphan-asset sweeps.
 */
import { editableRevision, formatNumberedLines, paginateRawLines } from '@helmx/env-io'
import { HelmxError, type ScopedNodeFs, type TargetPathRef } from '@helmx/protocol'
import type { VaultAccess } from './resources.js'
import { assertDirectVaultPath, normalizeMutableFolderRelPath, normalizeNoteFolderRelPath, normalizeNoteRelPath } from './vault-path.js'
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

import { RESERVED_FOLDER_SEGMENTS, splitNoteLines } from './text-primitives.js'
export { splitNoteLines }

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
export type RawNoteReadResult = Omit<NoteReadResult, 'vault' | 'nodeId' | 'target' | 'bindingId'>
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
  access?: VaultAccess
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

export function buildVaultTree(notes: readonly NoteSummary[], extraDirs: readonly string[] = []): NoteTreeNode[] {
  type Folder = NoteTreeNode & { count: number; children: NoteTreeNode[] }
  const root: Folder = { name: '', path: '', kind: 'dir', count: 0, children: [] }
  const folders = new Map<string, Folder>()
  function directory(segments: string[], increment: number) {
    let parent = root
    for (const name of segments) {
      const path = parent.path ? `${parent.path}/${name}` : name
      let dir = folders.get(path)
      if (!dir) {
        dir = { name, path, kind: 'dir', count: 0, children: [] }
        parent.children.push(dir)
        folders.set(path, dir)
      }
      dir.count += increment
      parent = dir
    }
    return parent.children
  }
  for (const path of extraDirs) {
    const segments = path.split('/').filter(Boolean)
    if (!segments.some(s => s.startsWith('.') || RESERVED_FOLDER_SEGMENTS.has(s.toLowerCase()))) directory(segments, 0)
  }
  for (const { path, title, modifiedAt } of notes) {
    const segments = path.split('/')
    const name = segments.pop()!
    directory(segments, 1).push({ name, path, kind: 'file', title, modifiedAt })
  }
  for (const dir of [root, ...folders.values()]) {
    dir.children.sort((a, b) => a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'dir' ? -1 : 1)
  }
  return root.children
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

/** Keep input order. Cancellation stops admission, leaving the caller to decide whether a partial scan is usable. */
export async function mapVaultFiles<T, R>(items: readonly T[], signal: AbortSignal | undefined, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = []
  let next = 0
  let failure: { error: unknown } | undefined
  async function worker() {
    while (!failure && !signal?.aborted && next < items.length) {
      const index = next++
      try { results[index] = await fn(items[index]!) }
      catch (error) { failure ??= { error } }
    }
  }
  // A failed batch must not release its vault lock while sibling operations are still running.
  await Promise.all(Array.from({ length: Math.min(FS_CONCURRENT_READS, items.length) }, worker))
  if (failure) throw failure.error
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
  options: { excludeNotePath?: string; signal?: AbortSignal; canRead?: (path: string) => boolean } = {},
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
  await mapVaultFiles(candidates, signal, async (entry) => {
    if (entry.size > NOTES_MAX_FILE_BYTES || options.canRead?.(entry.relPath) === false) { skippedNoteCount += 1; return }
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
    ...(end < totalLines && { nextOffset: end + 1 }),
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
  await assertDirectVaultPath(fs, relPath, options.signal)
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
  input: { path: string; content: string; expectedSha256: string },
  deps: { redact: (text: string) => string; signal?: AbortSignal; assertBeforeCommit: () => void },
): Promise<RawNoteSaveResult> {
  const relPath = normalizeNoteRelPath(input.path)
  assertNoteByteLimit(input.content, relPath)
  const safeContent = deps.redact(input.content)
  assertNoteByteLimit(safeContent, relPath)
  if (typeof input.expectedSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(input.expectedSha256)) {
    throw new HelmxError('validation_error', 'Expected a full SHA-256 revision', 400)
  }
  // Run the guard inside the target lock, after snapshot validation. The node still checks the digest on write.
  const written = await fs.updateTextCas(relPath, () => {
    deps.assertBeforeCommit()
    return safeContent
  }, { expectedSha256: input.expectedSha256, maxBytes: NOTES_MAX_FILE_BYTES, signal: deps.signal })
    .catch((err) => mapScopedFsNoteError(err, relPath))
  return { path: relPath, content: safeContent, sha256: written.sha256, modifiedAt: Math.round(written.mtimeMs), size: written.size }
}

export async function writeUniqueMarkdownNoteWithFs(
  fs: ScopedNodeFs,
  options: { folder: string; title: string; fullContent: string; now?: Date; emptySlugFallback?: string },
  deps: { redact: (text: string) => string; signal?: AbortSignal; assertCreate?: (path: string) => void },
): Promise<RawNoteReadResult> {
  assertNoteByteLimit(options.fullContent)
  const folder = options.folder ? normalizeNoteFolderRelPath(options.folder) : ''
  const baseName = sanitizeNoteFilenameTitle(options.title, options.emptySlugFallback ?? 'Untitled')
  const safeContent = deps.redact(options.fullContent)
  assertNoteByteLimit(safeContent)

  for (let attempt = 1; attempt <= 1000; attempt += 1) {
    const fileName = attempt === 1 ? `${baseName}.md` : `${baseName} ${attempt}.md`
    const relPath = normalizeNoteRelPath(folder ? `${folder}/${fileName}` : fileName)
    deps.assertCreate?.(relPath)
    await assertDirectVaultPath(fs, relPath, deps.signal)
    deps.assertCreate?.(relPath)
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
  deps: { redact: (text: string) => string; now?: () => Date; defaultToRoot?: boolean; signal?: AbortSignal; assertCreate?: (path: string) => void },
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

interface RewriteOptions { vaultId: string; redact: (text: string) => string; signal?: AbortSignal; access: VaultAccess }

// Plan incoming writes before moving anything. A denied backlink cannot be silently skipped after a rename.
async function planMove(fs: ScopedNodeFs, moves: ReadonlyMap<string, string>, assets: ReadonlyMap<string, string>, deps: RewriteOptions) {
  const { access, signal, vaultId } = deps
  const checkTargets = () => {
    access.vault('write')
    for (const [from, to] of moves) { access.note(from, 'write'); access.note(to, 'write') }
    for (const [from, to] of assets) { access.asset(from, 'write'); access.asset(to, 'write') }
  }
  checkTargets()
  const digests = new Map<string, string>()
  const incoming: string[] = []
  if (moves.size) {
    const tree = await scanMarkdownTree(fs, signal)
    if (!tree || tree.truncated) throw new HelmxError('notes_scan_incomplete', 'Cannot verify all incoming links before moving notes', 409)
    const paths = new Set(moves.keys())
    for (const { relPath, size } of tree.entries) {
      if (size <= NOTES_MAX_FILE_BYTES && isValidNoteRelPath(relPath)) paths.add(relPath)
    }
    await mapVaultFiles([...paths], signal, async path => {
      access.note(path, 'read')
      const read = await fs.readText(path, { maxBytes: NOTES_MAX_FILE_BYTES, signal }).catch(error => mapScopedFsNoteError(error, path))
      const destination = moves.get(path)
      if (destination) {
        digests.set(destination, read.sha256)
      } else {
        const result = rewriteRelativeNoteLinksByMap(read.content, vaultId, path, moves)
        if (result.updatedCount > 0 && result.markdown !== read.content) {
          incoming.push(path)
          digests.set(path, read.sha256)
        }
      }
    })
  }
  return {
    assertBeforeMove() {
      checkTargets()
      for (const path of incoming) access.note(path, 'write')
    },
    async rewrite(path: string, oldPath?: string, forceRewrite = false) {
      access.note(path, 'write')
      const parent = (name: string) => name.slice(0, name.lastIndexOf('/') + 1)
      const updated = await fs.updateTextCas(path, ({ content }) => {
        access.note(path, 'write')
        const out = oldPath === undefined ? rewriteRelativeNoteLinksByMap(content, vaultId, path, moves)
          : forceRewrite || parent(oldPath) !== parent(path) ? rewriteMovedNoteOutgoingLinks(content, vaultId, oldPath, path, moves)
          : undefined
        return out && out.updatedCount > 0 && out.markdown !== content ? deps.redact(out.markdown) : content
      }, { expectedSha256: digests.get(path), maxBytes: NOTES_MAX_FILE_BYTES, signal })
      const { content, sha256, size, mtimeMs, changed } = updated
      return { doc: { path, content, sha256, size, modifiedAt: Math.round(mtimeMs) }, rewritten: changed }
    },
    async rewriteIncoming() {
      const updated: NoteDocSnapshot[] = []
      await mapVaultFiles(incoming, signal, async path => {
        const result = await this.rewrite(path)
        if (result.rewritten) updated.push(result.doc)
      })
      return updated
    },
  }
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

  deps.access.note(newRelPath, 'write')
  await assertDirectVaultPath(fs, oldRelPath, deps.signal)
  await assertDirectVaultPath(fs, newRelPath, deps.signal)
  if (oldRelPath === newRelPath) {
    const read = await fs.readText(oldRelPath, { maxBytes: NOTES_MAX_FILE_BYTES, signal: deps.signal }).catch((err) => mapScopedFsNoteError(err, oldRelPath))
    return { oldPath: oldRelPath, path: newRelPath, title: deriveFilenameTitle(newRelPath), modifiedAt: Math.round(read.mtimeMs), size: read.size, updatedLinks: [], updatedNotes: [] }
  }

  const plan = await planMove(fs, new Map([[oldRelPath, newRelPath]]), new Map(), deps)
  plan.assertBeforeMove()
  const moved = await fs
    .renameFile(oldRelPath, newRelPath, { mkdirParents: true, overwrite: false, rejectSymlink: true, signal: deps.signal })
    .catch((err) => mapScopedFsNoteError(err, newRelPath))

  const outgoing = await plan.rewrite(newRelPath, oldRelPath)
  const updatedNotes = await plan.rewriteIncoming()
  return {
    oldPath: oldRelPath, path: newRelPath, title: deriveFilenameTitle(newRelPath),
    modifiedAt: outgoing.rewritten ? outgoing.doc.modifiedAt : Math.round(moved.mtimeMs),
    size: outgoing.rewritten ? outgoing.doc.size : moved.size,
    updatedLinks: updatedNotes.map(note => note.path).sort((a, b) => a.localeCompare(b)),
    updatedNotes,
    renamedNote: outgoing.doc,
  }
}

// Unified canonical-lock + orphan-asset sweep shared by note & folder deletion
export async function withVaultCanonicalLock<T>(
  fs: ScopedNodeFs, path: string, kind: 'Note' | 'Folder' | 'Asset',
  deps: Pick<DeleteVaultNoteWithFsDeps, 'withTargetLock' | 'signal'>,
  fn: () => Promise<T>, mapError = mapScopedFsNoteError,
): Promise<T> {
  const root = await fs.canonicalRoot(deps.signal).catch(err => {
    if (err instanceof HelmxError && err.code === 'not_found') {
      throw new HelmxError('not_found', `${kind} '${path}' not found`, 404, { path })
    }
    return mapError(err, path)
  })
  return deps.withTargetLock({ nodeId: fs.nodeId, path: root }, fn, { signal: deps.signal })
}

// Discover candidates before removal, but decide ownership against the surviving vault.
async function removeAndSweep(
  fs: ScopedNodeFs, deps: DeleteVaultNoteWithFsDeps, paths: string[], remove: () => Promise<unknown>, policy: 'folder' | { exclude: ReadonlySet<string> },
): Promise<{ deletedAssets: string[]; retainedAssets: NoteRetainedAsset[] }> {
  const candidates = new Set<string>()
  let incomplete = false
  await mapVaultFiles(paths, deps.signal, async path => {
    deps.access?.note(path, 'read')
    try {
      const note = await fs.readText(path, { maxBytes: NOTES_MAX_FILE_BYTES, signal: deps.signal })
      for (const ref of extractNoteAssetReferences(path, note.content)) candidates.add(ref.assetPath)
    } catch (err) {
      if (err instanceof HelmxError && err.code === 'payload_too_large') incomplete = true
      else if (policy !== 'folder') mapScopedFsNoteError(err, path)
    }
  })
  deps.signal?.throwIfAborted()
  await mapVaultFiles([...candidates], deps.signal, async path => {
    deps.access?.asset(path, 'read')
    await assertDirectVaultPath(fs, path, deps.signal)
  })
  for (const path of candidates) {
    deps.access?.asset(path, policy !== 'folder' && policy.exclude.has(path) ? 'read' : 'write')
  }
  await remove()
  const deletedAssets: string[] = []
  const retainedAssets: NoteRetainedAsset[] = []
  if (!candidates.size) return { deletedAssets, retainedAssets }
  const scan = await scanVaultAssetReferencesWithFs(fs, { signal: deps.signal, canRead: deps.access?.canReadNote })
  for (const path of policy !== 'folder' ? candidates : [...candidates].sort((a, b) => a.localeCompare(b))) {
    const refs = scan.referencesByAsset.get(path)
    if (policy !== 'folder' && policy.exclude.has(path)) retainedAssets.push({ path, reason: 'excluded' })
    else if (!scan.scanComplete || incomplete) retainedAssets.push({ path, reason: 'reference_scan_incomplete' })
    else if (refs?.length) {
      for (const ref of refs) deps.access?.note(ref, 'read')
      retainedAssets.push({ path, reason: 'referenced_by_other_notes', referencedBy: refs })
    } else {
      deps.access?.asset(path, 'write')
      try {
        await deps.deleteAsset(path)
        deletedAssets.push(path)
      } catch (err) {
        retainedAssets.push({ path, reason: err instanceof HelmxError && err.code === 'not_found' ? 'not_found' : 'delete_failed' })
      }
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
  return withVaultCanonicalLock(fs, relPath, 'Note', deps, async () => {
    await assertDirectVaultPath(fs, relPath, deps.signal)
    const remove = () => {
      deps.access?.note(relPath, 'write')
      return fs.removeFile(relPath, { rejectSymlink: true, signal: deps.signal }).catch(err => mapScopedFsNoteError(err, relPath))
    }
    const swept = await removeAndSweep(fs, deps, options.deleteOrphanAssets === true ? [relPath] : [], remove, { exclude: excludeSet })
    return { path: relPath, deleted: true, ...swept }
  })
}

export async function createVaultFolderWithFs(
  fs: ScopedNodeFs,
  rawFolder: string,
  access: VaultAccess,
  signal?: AbortSignal,
): Promise<{ path: string; created: true }> {
  const folder = normalizeMutableFolderRelPath(rawFolder)
  await assertDirectVaultPath(fs, folder, signal)
  try {
    await fs.stat(folder, signal)
    throw new HelmxError('already_exists', `Folder '${folder}' already exists`, 409, { path: folder })
  } catch (err) {
    if (err instanceof HelmxError && err.code === 'already_exists') throw err
    if (!(err instanceof HelmxError && err.code === 'not_found')) mapScopedFsNoteError(err, folder)
  }
  access.vault('write')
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
  await assertDirectVaultPath(fs, oldFolder, deps.signal)
  await assertDirectVaultPath(fs, newFolder, deps.signal)
  if (oldFolder === newFolder) {
    const st = await fs.stat(oldFolder, deps.signal).catch((err) => mapScopedFsNoteError(err, oldFolder))
    if (st.kind !== 'directory') throw new HelmxError('validation_error', `Path '${oldFolder}' is not a directory`, 400, { path: oldFolder })
    return { oldPath: oldFolder, path: newFolder, movedNotes: [], updatedLinks: [], movedNoteDocs: [], updatedNotes: [] }
  }
  if (newFolder.startsWith(`${oldFolder}/`)) {
    throw new HelmxError('validation_error', `Cannot move folder '${oldFolder}' into its own subfolder '${newFolder}'`, 400, { path: oldFolder, newPath: newFolder })
  }

  const contents = await inspectFolderContents(fs, oldFolder, deps.signal)
  const destinations = (paths: string[]) => new Map(paths.map(path => [path, newFolder + path.slice(oldFolder.length)]))
  const movedPathMap = destinations(contents.notePaths)
  const movedNotes = [...movedPathMap].map(([oldPath, path]) => ({ oldPath, path }))
  const plan = await planMove(fs, movedPathMap, destinations(contents.assets), deps)
  plan.assertBeforeMove()

  await fs
    .renameDir(oldFolder, newFolder, { mkdirParents: true, rejectSymlink: true, signal: deps.signal })
    .catch((err) => mapScopedFsNoteError(err, newFolder))

  const movedNoteDocs: NoteDocSnapshot[] = []
  const updatedLinksSet = new Set<string>()
  if (movedNotes.length > 0 && !deps.signal?.aborted) {
    await mapVaultFiles(movedNotes, deps.signal, async (pair) => {
      const res = await plan.rewrite(pair.path, pair.oldPath, true)
      if (res.rewritten) updatedLinksSet.add(pair.path)
      movedNoteDocs.push(res.doc)
    })
  }
  const updatedNotes = await plan.rewriteIncoming()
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
  const notePaths: string[] = [], assets: string[] = []
  const queue: string[] = []
  const classify = (entries: Awaited<ReturnType<ScopedNodeFs['listDir']>>): void => {
    for (const entry of entries) {
      if (entry.kind === 'directory' && entry.relPath.trim() === entry.relPath) queue.push(normalizeNoteFolderRelPath(entry.relPath))
      else if (entry.kind !== 'file' || entry.relPath.trim() !== entry.relPath) {
        throw new HelmxError('notes_scan_incomplete', 'The folder contains an entry that cannot be authorized safely', 409)
      } else if (/\.md$/i.test(entry.name)) notePaths.push(normalizeNoteRelPath(entry.relPath))
      else assets.push(entry.relPath)
      if (queue.length + notePaths.length + assets.length > NOTES_MAX_SCAN_FILES) {
        throw new HelmxError('notes_scan_incomplete', 'The folder is too large to verify safely', 409)
      }
    }
  }
  classify(direct)
  for (const path of queue) {
    signal?.throwIfAborted()
    classify(await fs.listDir(path, signal))
  }
  notePaths.sort((a, b) => a.localeCompare(b))
  return { notePaths, assets, otherFileCount: assets.length, directEntryCount: direct.length }
}

export async function deleteVaultFolderWithFs(
  fs: ScopedNodeFs,
  rawFolder: string,
  deps: DeleteVaultNoteWithFsDeps,
  options: DeleteVaultFolderOptions = {},
): Promise<RawFolderDeleteResult> {
  const folder = normalizeMutableFolderRelPath(rawFolder)
  const recursive = options.recursive === true
  return withVaultCanonicalLock(fs, folder, 'Folder', deps, async () => {
    await assertDirectVaultPath(fs, folder, deps.signal)
    const st = await fs.stat(folder, deps.signal).catch((err) => mapScopedFsNoteError(err, folder))
    if (st.kind !== 'directory') throw new HelmxError('validation_error', `Path '${folder}' is not a directory`, 400, { path: folder })
    const contents = await inspectFolderContents(fs, folder, deps.signal)
    const check = () => {
      deps.access?.vault('write')
      for (const path of contents.notePaths) deps.access?.note(path, 'write')
      for (const path of contents.assets) deps.access?.asset(path, 'write')
    }
    check()
    if (!recursive && contents.directEntryCount > 0) {
      throw new HelmxError(
        'folder_not_empty',
        `Folder '${folder}' is not empty (${contents.notePaths.length} notes, ${contents.otherFileCount} other files)`,
        409,
        { path: folder, noteCount: contents.notePaths.length, otherFileCount: contents.otherFileCount },
      )
    }

    const remove = () => {
      check()
      return fs.removeDir(folder, { recursive, rejectSymlink: true, signal: deps.signal }).catch(err => mapScopedFsNoteError(err, folder))
    }
    const paths = recursive && options.deleteOrphanAssets === true ? contents.notePaths : []
    const swept = await removeAndSweep(fs, deps, paths, remove, 'folder')
    return { path: folder, deleted: true, deletedNotes: contents.notePaths, deletedOtherFiles: contents.otherFileCount, ...swept }
  })
}
