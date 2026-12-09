/**
 * Cross-node Vault path validation, scanning, reading, atomic CAS saving, and
 * deletion for `builtin:notes` over host `ScopedNodeFs`.
 */
import { HelmxError, type ScopedNodeFs, type TargetPathRef } from '@helmx/protocol'
import { extractNoteAssetReferences } from './asset-refs.js'
import {
  NOTES_IGNORED_DIR_NAMES,
  NOTES_MAX_FILE_BYTES,
  NOTES_MAX_SCAN_FILES,
  type CreateNoteInput,
  type NoteDeleteResult,
  type NoteReadResult,
  type NoteRenameResult,
  type NoteRetainedAsset,
  type NoteSaveResult,
  type NotesIndexResult,
  type NoteSummary,
  type NoteTagCount,
  type NoteTreeNode,
  type RenameNoteInput,
} from './contracts.js'
import {
  deriveFilenameTitle,
  parseNoteMarkdown,
  sanitizeNoteFilenameTitle,
  validateNoteFilenameTitle,
} from './frontmatter.js'
import { rewriteRelativeNoteLinksInMarkdown } from './markdown-links.js'

const MAX_REL_PATH_LENGTH = 512
const FS_CONCURRENT_READS = 8

export interface ScannedNoteRecord extends NoteSummary {
  searchBody?: string
}

export interface ScannedVaultResult extends Omit<NotesIndexResult, 'vault' | 'nodeId' | 'target'> {
  allNotes: ScannedNoteRecord[]
}

export interface VaultAssetReferenceScanResult {
  referencesByAsset: Map<string, string[]>
  scanComplete: boolean
  scannedNoteCount: number
  skippedNoteCount: number
  hitScanLimit: boolean
}

export interface ReadVaultNoteOptions {
  offset?: number
  limit?: number
  signal?: AbortSignal
}

export type RawNoteReadResult = Omit<NoteReadResult, 'vault' | 'nodeId' | 'target'>
export type RawNoteSaveResult = Omit<NoteSaveResult, 'vault' | 'nodeId' | 'target'>
export type RawNoteRenameResult = Omit<NoteRenameResult, 'vault' | 'nodeId' | 'target'> & {
  updatedNotes: Array<{
    path: string
    content: string
    sha256: string
    modifiedAt: number
    size: number
  }>
  renamedNote?: {
    path: string
    content: string
    sha256: string
    modifiedAt: number
    size: number
  }
}

export interface DeleteVaultNoteOptions {
  deleteOrphanAssets?: boolean
  excludeAssets?: ReadonlyArray<string>
}

export interface DeleteVaultNoteWithFsDeps {
  withTargetLock<T>(
    target: TargetPathRef,
    fn: () => Promise<T>,
    opts?: { signal?: AbortSignal },
  ): Promise<T>
  deleteAsset: (assetRelPath: string) => Promise<{ path: string; deleted: true }>
  normalizeAssetPath: (rawPath: string) => string
  signal?: AbortSignal
}

const pad2 = (n: number): string => String(n).padStart(2, '0')

function validateVaultRelPathSegments(
  raw: string,
  kind: 'path' | 'folder',
): string {
  const label = kind === 'path' ? 'Note path' : 'Note folder'
  const detailKey = kind
  if (typeof raw !== 'string') {
    throw new HelmxError('validation_error', `${label} must be a string`, 400)
  }
  const trimmed = kind === 'folder' ? raw.trim().replace(/\/+$/, '') : raw.trim()
  if (kind === 'folder' && trimmed === '') return ''
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_REL_PATH_LENGTH ||
    trimmed.includes('\0') ||
    trimmed.includes('\\') ||
    trimmed.startsWith('/') ||
    /^[A-Za-z]:/.test(trimmed)
  ) {
    throw new HelmxError(
      'validation_error',
      `Invalid Vault-relative note ${kind}: '${raw}'`,
      400,
      { [detailKey]: raw },
    )
  }
  const segments = trimmed.split('/')
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..' || seg.startsWith('.')) {
      throw new HelmxError(
        'validation_error',
        `Illegal or hidden path segment in Vault ${kind}: '${raw}'`,
        400,
        { [detailKey]: raw, segment: seg },
      )
    }
  }
  return segments.join('/')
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

export function buildVaultTree(notes: readonly NoteSummary[]): NoteTreeNode[] {
  interface MutableDir {
    name: string
    path: string
    dirs: Map<string, MutableDir>
    files: NoteTreeNode[]
  }
  const root: MutableDir = { name: '', path: '', dirs: new Map(), files: [] }

  for (const note of notes) {
    const segments = note.path.split('/')
    let current = root
    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i]!
      let child = current.dirs.get(seg)
      if (child === undefined) {
        child = { name: seg, path: current.path === '' ? seg : `${current.path}/${seg}`, dirs: new Map(), files: [] }
        current.dirs.set(seg, child)
      }
      current = child
    }
    current.files.push({
      name: segments[segments.length - 1]!,
      path: note.path,
      kind: 'file',
      title: note.title,
      modifiedAt: note.modifiedAt,
    })
  }

  const finalize = (dir: MutableDir): { nodes: NoteTreeNode[]; count: number } => {
    const dirNodes: NoteTreeNode[] = []
    let totalCount = 0
    for (const sub of [...dir.dirs.values()].sort((a, b) => a.name.localeCompare(b.name))) {
      const subResult = finalize(sub)
      if (subResult.count === 0) continue
      totalCount += subResult.count
      dirNodes.push({ name: sub.name, path: sub.path, kind: 'dir', count: subResult.count, children: subResult.nodes })
    }
    const sortedFiles = [...dir.files].sort((a, b) => a.name.localeCompare(b.name))
    return { nodes: [...dirNodes, ...sortedFiles], count: totalCount + sortedFiles.length }
  }
  return finalize(root).nodes
}

export function formatLocalIsoTimestamp(date: Date): string {
  const offsetMin = -date.getTimezoneOffset()
  const sign = offsetMin >= 0 ? '+' : '-'
  const absOffset = Math.abs(offsetMin)
  return (
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}` +
    `T${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}` +
    `${sign}${pad2(Math.floor(absOffset / 60))}:${pad2(absOffset % 60)}`
  )
}

const formatDefaultInboxFolder = (date: Date): string => `inbox/${date.getFullYear()}-${pad2(date.getMonth() + 1)}`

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
  const byteSize = Buffer.byteLength(content, 'utf-8')
  if (byteSize > NOTES_MAX_FILE_BYTES) {
    throw new HelmxError(
      'notes_file_too_large',
      `Note content exceeds the ${NOTES_MAX_FILE_BYTES}-byte limit (${byteSize} bytes)`,
      413,
      { ...(relPath !== undefined ? { path: relPath } : {}), size: byteSize, maxBytes: NOTES_MAX_FILE_BYTES },
    )
  }
}

async function runWithConcurrency<T, R>(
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
        const idx = nextIdx
        nextIdx += 1
        results[idx] = await fn(items[idx]!)
      }
    }),
  )
  return results
}

async function scanMarkdownTree(fs: ScopedNodeFs, signal?: AbortSignal) {
  try {
    return await fs.scanTree(
      {
        ignoreDirs: [...NOTES_IGNORED_DIR_NAMES],
        ignoreHidden: true,
        extensions: ['.md'],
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
  try {
    normalizeNoteRelPath(relPath)
    return true
  } catch {
    return false
  }
}

export async function scanVaultNotesWithFs(
  fs: ScopedNodeFs,
  options: { signal?: AbortSignal; includeBody?: boolean; maxSearchBodyChars?: number } = {},
): Promise<ScannedVaultResult> {
  const { signal, includeBody = false, maxSearchBodyChars = 16_384 } = options
  const empty: ScannedVaultResult = { vaultDir: fs.rootPath, notes: [], tree: [], tags: [], allNotes: [] }
  if (signal?.aborted) return empty

  const treeResult = await scanMarkdownTree(fs, signal)
  if (treeResult === null || signal?.aborted) return empty

  const validEntries = treeResult.entries.filter(
    (entry) => entry.size <= NOTES_MAX_FILE_BYTES && isValidNoteRelPath(entry.relPath),
  )

  const allNotes: ScannedNoteRecord[] = []
  await runWithConcurrency(validEntries, FS_CONCURRENT_READS, signal, async (entry) => {
    if (signal?.aborted) return
    let read
    try {
      read = await fs.readText(entry.relPath, { maxBytes: NOTES_MAX_FILE_BYTES, signal })
    } catch (err) {
      if (err instanceof HelmxError && (err.code === 'node_offline' || err.code === 'aborted')) throw err
      return
    }
    const parsed = parseNoteMarkdown(read.content, entry.relPath)
    const slashIdx = entry.relPath.lastIndexOf('/')
    allNotes.push({
      path: entry.relPath,
      title: parsed.title,
      excerpt: parsed.excerpt,
      tags: parsed.tags,
      modifiedAt: Math.round(read.mtimeMs),
      size: read.size,
      folder: slashIdx === -1 ? '' : entry.relPath.slice(0, slashIdx),
      ...(includeBody
        ? { searchBody: parsed.body.length > maxSearchBodyChars ? parsed.body.slice(0, maxSearchBodyChars) : parsed.body }
        : {}),
    })
  })
  if (signal?.aborted) return empty

  const notes: NoteSummary[] = allNotes
    .map(({ searchBody: _ignored, ...summary }) => summary)
    .sort((a, b) => b.modifiedAt - a.modifiedAt || a.path.localeCompare(b.path))

  const tagCounts = new Map<string, number>()
  for (const note of allNotes) {
    for (const tag of note.tags) tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1)
  }
  const tags: NoteTagCount[] = [...tagCounts.entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))

  return { vaultDir: fs.rootPath, notes, tree: buildVaultTree(notes), tags, allNotes }
}

export async function scanVaultAssetReferencesWithFs(
  fs: ScopedNodeFs,
  options: { excludeNotePath?: string; signal?: AbortSignal } = {},
): Promise<VaultAssetReferenceScanResult> {
  const referencesByAsset = new Map<string, string[]>()
  const { signal, excludeNotePath } = options
  if (signal?.aborted) {
    return { referencesByAsset, scanComplete: false, scannedNoteCount: 0, skippedNoteCount: 0, hitScanLimit: false }
  }

  const treeResult = await scanMarkdownTree(fs, signal)
  if (treeResult === null) {
    return { referencesByAsset, scanComplete: true, scannedNoteCount: 0, skippedNoteCount: 0, hitScanLimit: false }
  }

  let scannedNoteCount = 0
  let skippedNoteCount = 0
  const candidates = treeResult.entries.filter(
    (entry) => (excludeNotePath === undefined || entry.relPath !== excludeNotePath) && isValidNoteRelPath(entry.relPath),
  )

  await runWithConcurrency(candidates, FS_CONCURRENT_READS, signal, async (entry) => {
    if (signal?.aborted) return
    if (entry.size > NOTES_MAX_FILE_BYTES) {
      skippedNoteCount += 1
      return
    }
    let read
    try {
      read = await fs.readText(entry.relPath, { maxBytes: NOTES_MAX_FILE_BYTES, signal })
    } catch (err) {
      if (err instanceof HelmxError && (err.code === 'node_offline' || err.code === 'aborted')) throw err
      skippedNoteCount += 1
      return
    }
    scannedNoteCount += 1
    const parsed = parseNoteMarkdown(read.content, entry.relPath)
    const combined = parsed.rawRecord ? `${parsed.body}\n\n${parsed.rawRecord}` : parsed.body
    for (const ref of extractNoteAssetReferences(entry.relPath, combined)) {
      let holders = referencesByAsset.get(ref.assetPath)
      if (holders === undefined) {
        holders = []
        referencesByAsset.set(ref.assetPath, holders)
      }
      holders.push(entry.relPath)
    }
  })

  for (const holders of referencesByAsset.values()) holders.sort((a, b) => a.localeCompare(b))
  return {
    referencesByAsset,
    scanComplete: !treeResult.truncated && skippedNoteCount === 0 && signal?.aborted !== true,
    scannedNoteCount,
    skippedNoteCount,
    hitScanLimit: treeResult.truncated,
  }
}

export function splitNoteLines(text: string): string[] {
  if (text === '') return []
  const normalized = text.replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')
  if (normalized.endsWith('\n')) lines.pop()
  return lines
}

function validatePositiveIntParam(name: 'offset' | 'limit', value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new HelmxError('validation_error', `Invalid '${name}' parameter: expected an integer >= 1`, 400, {
      [name]: value,
    })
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
  let read
  try {
    read = await fs.readText(relPath, { maxBytes: NOTES_MAX_FILE_BYTES, signal: options.signal })
  } catch (err) {
    mapScopedFsNoteError(err, relPath)
  }
  const parsed = parseNoteMarkdown(read.content, relPath)
  const lines = splitNoteLines(read.content)
  const totalLines = lines.length

  let content = read.content
  let startLine = totalLines === 0 ? 0 : 1
  let endLine = totalLines
  let hasMore = false

  if (offset !== undefined || limit !== undefined) {
    const effectiveOffset = offset ?? 1
    if (totalLines === 0 || effectiveOffset > totalLines) {
      content = ''
      startLine = 0
      endLine = 0
    } else {
      const startIdx = effectiveOffset - 1
      const endIdx = limit !== undefined ? Math.min(totalLines, startIdx + limit) : totalLines
      content = lines.slice(startIdx, endIdx).join('\n')
      startLine = effectiveOffset
      endLine = endIdx
      hasMore = endLine < totalLines && endLine > 0
    }
  }

  return {
    path: relPath,
    title: parsed.title,
    content,
    totalLines,
    startLine,
    endLine,
    hasMore,
    tags: parsed.tags,
    ...(parsed.extraFields !== undefined ? { extraFields: parsed.extraFields } : {}),
    modifiedAt: Math.round(read.mtimeMs),
    size: read.size,
    sha256: read.sha256,
  }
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
  let written
  try {
    written = await fs.writeTextCas(relPath, safeContent, {
      ...(input.expectedSha256 !== undefined ? { expectedSha256: input.expectedSha256 } : {}),
      maxBytes: NOTES_MAX_FILE_BYTES,
      mkdirParents: true,
      signal: deps.signal,
    })
  } catch (err) {
    mapScopedFsNoteError(err, relPath)
  }
  return {
    path: relPath,
    content: safeContent,
    sha256: written.sha256,
    modifiedAt: Math.round(written.mtimeMs),
    size: written.size,
  }
}

export async function writeUniqueMarkdownNoteWithFs(
  fs: ScopedNodeFs,
  options: {
    folder: string
    title: string
    fullContent: string
    now?: Date
    emptySlugFallback?: string
  },
  deps: { redact: (text: string) => string; signal?: AbortSignal },
): Promise<RawNoteReadResult> {
  assertNoteByteLimit(options.fullContent)
  const folder = options.folder === '' ? '' : normalizeNoteFolderRelPath(options.folder)
  const fallbackName = options.emptySlugFallback ?? 'Untitled'
  const baseName = sanitizeNoteFilenameTitle(options.title, fallbackName)
  const safeContent = deps.redact(options.fullContent)
  assertNoteByteLimit(safeContent)

  for (let attempt = 1; attempt <= 1000; attempt += 1) {
    const fileName = attempt === 1 ? `${baseName}.md` : `${baseName} ${attempt}.md`
    const relPath = normalizeNoteRelPath(folder === '' ? fileName : `${folder}/${fileName}`)
    try {
      const written = await fs.createExclusive(relPath, safeContent, {
        maxBytes: NOTES_MAX_FILE_BYTES,
        mkdirParents: true,
        signal: deps.signal,
      })
      const parsed = parseNoteMarkdown(safeContent, relPath)
      const totalLines = splitNoteLines(safeContent).length
      return {
        path: relPath,
        title: parsed.title,
        content: safeContent,
        totalLines,
        startLine: totalLines === 0 ? 0 : 1,
        endLine: totalLines,
        hasMore: false,
        tags: parsed.tags,
        ...(parsed.extraFields !== undefined ? { extraFields: parsed.extraFields } : {}),
        modifiedAt: Math.round(written.mtimeMs),
        size: written.size,
        sha256: written.sha256,
      }
    } catch (err) {
      if (err instanceof HelmxError && err.code === 'already_exists') continue
      mapScopedFsNoteError(err, relPath)
    }
  }
  throw new HelmxError('conflict', `Unable to allocate a unique note filename in '${folder}' after 1000 attempts`, 409, {
    folder,
  })
}

export async function createVaultNoteWithFs(
  fs: ScopedNodeFs,
  input: CreateNoteInput,
  deps: {
    redact: (text: string) => string
    now?: () => Date
    defaultToRoot?: boolean
    signal?: AbortSignal
  },
): Promise<RawNoteReadResult> {
  const now = deps.now ? deps.now() : new Date()
  const requestedFolder = input.folder !== undefined ? normalizeNoteFolderRelPath(input.folder) : ''
  const targetFolder = requestedFolder !== '' ? requestedFolder : deps.defaultToRoot === true ? '' : formatDefaultInboxFolder(now)

  const cleanTitle = typeof input.title === 'string' ? input.title.trim() : ''
  const cleanTags = Array.isArray(input.tags)
    ? [...new Set(input.tags.filter((t): t is string => typeof t === 'string').map((t) => t.trim()).filter(Boolean))]
    : []
  const initialBody = typeof input.content === 'string' ? input.content : ''
  // Zero-YAML by default: only emit minimal frontmatter when tags are explicitly provided.
  const rawContent =
    cleanTags.length > 0
      ? initialBody === ''
        ? `---\ntags: ${JSON.stringify(cleanTags)}\n---\n\n`
        : `---\ntags: ${JSON.stringify(cleanTags)}\n---\n\n${initialBody}`
      : initialBody

  return writeUniqueMarkdownNoteWithFs(
    fs,
    { folder: targetFolder, title: cleanTitle, fullContent: rawContent, now, emptySlugFallback: 'Untitled' },
    deps,
  )
}

export async function renameVaultNoteWithFs(
  fs: ScopedNodeFs,
  input: RenameNoteInput,
  deps: {
    vaultId: string
    redact: (text: string) => string
    signal?: AbortSignal
  },
): Promise<RawNoteRenameResult> {
  const oldRelPath = normalizeNoteRelPath(input.path)
  let newRelPath: string

  if (typeof input.newPath === 'string' && input.newPath.trim() !== '') {
    const normalized = normalizeNoteRelPath(input.newPath)
    const leaf = normalized.slice(normalized.lastIndexOf('/') + 1)
    validateNoteFilenameTitle(leaf)
    newRelPath = normalized
  } else if (typeof input.title === 'string') {
    const cleanTitle = validateNoteFilenameTitle(input.title)
    const slashIdx = oldRelPath.lastIndexOf('/')
    const parentDir = slashIdx === -1 ? '' : oldRelPath.slice(0, slashIdx)
    newRelPath = normalizeNoteRelPath(parentDir === '' ? `${cleanTitle}.md` : `${parentDir}/${cleanTitle}.md`)
  } else {
    throw new HelmxError('validation_error', "Either 'title' or 'newPath' must be provided to rename a note", 400, {
      path: oldRelPath,
    })
  }

  if (oldRelPath === newRelPath) {
    const read = await fs.readText(oldRelPath, { maxBytes: NOTES_MAX_FILE_BYTES, signal: deps.signal }).catch((err) =>
      mapScopedFsNoteError(err, oldRelPath),
    )
    return {
      oldPath: oldRelPath,
      path: newRelPath,
      title: deriveFilenameTitle(newRelPath),
      modifiedAt: Math.round(read.mtimeMs),
      size: read.size,
      updatedLinks: [],
      updatedNotes: [],
    }
  }

  let moved
  try {
    moved = await fs.renameFile(oldRelPath, newRelPath, {
      mkdirParents: true,
      overwrite: false,
      rejectSymlink: true,
      signal: deps.signal,
    })
  } catch (err) {
    mapScopedFsNoteError(err, newRelPath)
  }

  let renamedNote: RawNoteRenameResult['renamedNote']
  try {
    const readNew = await fs.readText(newRelPath, { maxBytes: NOTES_MAX_FILE_BYTES, signal: deps.signal })
    renamedNote = {
      path: newRelPath,
      content: readNew.content,
      sha256: readNew.sha256,
      modifiedAt: Math.round(readNew.mtimeMs),
      size: readNew.size,
    }
  } catch {
    // Best-effort read for search index sync.
  }

  // Rewrite relative Markdown links across the same vault that pointed to `oldRelPath`.
  const updatedLinks: string[] = []
  const updatedNotes: RawNoteRenameResult['updatedNotes'] = []
  const treeResult = await scanMarkdownTree(fs, deps.signal)
  if (treeResult !== null && !deps.signal?.aborted) {
    const others = treeResult.entries.filter(
      (entry) =>
        entry.relPath !== newRelPath &&
        entry.size <= NOTES_MAX_FILE_BYTES &&
        isValidNoteRelPath(entry.relPath),
    )
    await runWithConcurrency(others, FS_CONCURRENT_READS, deps.signal, async (entry) => {
      if (deps.signal?.aborted) return
      let read
      try {
        read = await fs.readText(entry.relPath, { maxBytes: NOTES_MAX_FILE_BYTES, signal: deps.signal })
      } catch {
        return
      }
      const rewritten = rewriteRelativeNoteLinksInMarkdown(
        read.content,
        deps.vaultId,
        entry.relPath,
        oldRelPath,
        newRelPath,
      )
      if (rewritten.updatedCount === 0 || rewritten.markdown === read.content) return
      const safeNext = deps.redact(rewritten.markdown)
      try {
        const written = await fs.writeTextCas(entry.relPath, safeNext, {
          expectedSha256: read.sha256,
          maxBytes: NOTES_MAX_FILE_BYTES,
          mkdirParents: false,
          signal: deps.signal,
        })
        updatedLinks.push(entry.relPath)
        updatedNotes.push({
          path: entry.relPath,
          content: safeNext,
          sha256: written.sha256,
          modifiedAt: Math.round(written.mtimeMs),
          size: written.size,
        })
      } catch {
        // Best-effort rewrite; concurrent edits to another note never fail the rename itself.
      }
    })
  }

  updatedLinks.sort((a, b) => a.localeCompare(b))
  return {
    oldPath: oldRelPath,
    path: newRelPath,
    title: deriveFilenameTitle(newRelPath),
    modifiedAt: Math.round(moved.mtimeMs),
    size: moved.size,
    updatedLinks,
    updatedNotes,
    ...(renamedNote !== undefined ? { renamedNote } : {}),
  }
}

export async function deleteVaultNoteWithFs(
  fs: ScopedNodeFs,
  rawPath: string,
  deps: DeleteVaultNoteWithFsDeps,
  options: DeleteVaultNoteOptions = {},
): Promise<NoteDeleteResult> {
  const relPath = normalizeNoteRelPath(rawPath)
  const excludeSet = new Set((options.excludeAssets ?? []).map((a) => deps.normalizeAssetPath(a)))

  let canonRoot: string
  try {
    canonRoot = await fs.canonicalRoot(deps.signal)
  } catch (err) {
    if (err instanceof HelmxError && err.code === 'not_found') {
      throw new HelmxError('not_found', `Note '${relPath}' not found`, 404, { path: relPath })
    }
    mapScopedFsNoteError(err, relPath)
  }

  return deps.withTargetLock(
    { nodeId: fs.nodeId, path: canonRoot },
    async () => {
      let candidateAssets: string[] = []
      let noteScanSkipped = false

      if (options.deleteOrphanAssets === true) {
        try {
          const read = await fs.readText(relPath, { maxBytes: NOTES_MAX_FILE_BYTES, signal: deps.signal })
          const parsed = parseNoteMarkdown(read.content, relPath)
          const combined = parsed.rawRecord ? `${parsed.body}\n\n${parsed.rawRecord}` : parsed.body
          candidateAssets = extractNoteAssetReferences(relPath, combined).map((ref) => ref.assetPath)
        } catch (err) {
          if (err instanceof HelmxError && err.code === 'payload_too_large') {
            noteScanSkipped = true
          } else {
            mapScopedFsNoteError(err, relPath)
          }
        }
      }

      try {
        await fs.removeFile(relPath, { rejectSymlink: true, signal: deps.signal })
      } catch (err) {
        mapScopedFsNoteError(err, relPath)
      }

      if (options.deleteOrphanAssets !== true || candidateAssets.length === 0) {
        return { path: relPath, deleted: true, deletedAssets: [], retainedAssets: [] }
      }

      const scan = await scanVaultAssetReferencesWithFs(fs, { signal: deps.signal })
      const deletedAssets: string[] = []
      const retainedAssets: NoteRetainedAsset[] = []

      for (const assetPath of candidateAssets) {
        if (excludeSet.has(assetPath)) {
          retainedAssets.push({ path: assetPath, reason: 'excluded' })
          continue
        }
        if (!scan.scanComplete || noteScanSkipped) {
          retainedAssets.push({ path: assetPath, reason: 'reference_scan_incomplete' })
          continue
        }
        const refs = scan.referencesByAsset.get(assetPath)
        if (refs !== undefined && refs.length > 0) {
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

      return { path: relPath, deleted: true, deletedAssets, retainedAssets }
    },
    { signal: deps.signal },
  )
}
