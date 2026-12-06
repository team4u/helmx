/**
 * Cross-node Vault path validation, scanning, reading, atomic CAS saving, and
 * deletion for `builtin:notes`. Every filesystem operation goes through the host
 * `ScopedNodeFs` so local and remote POSIX/Windows Vaults share one code path.
 *
 * Security invariants:
 * - Strictly relative POSIX `.md` paths only: rejects `..`, absolute paths,
 *   backslashes, NUL bytes, Windows drive prefixes, and any hidden segment
 *   starting with `.` (`.git`, `.obsidian`, `.env`, etc.);
 * - `ScopedNodeFs` enforces canonical containment on every read, write, delete, and
 *   scan, so symlinks escaping the Vault are never traversed, exposed, read,
 *   overwritten, or unlinked (`403 notes_path_escape` after error mapping).
 */
import { HelmxError, type ScopedNodeFs, type TargetPathRef } from '@helmx/protocol'
import {
  NOTES_IGNORED_DIR_NAMES,
  NOTES_MAX_FILE_BYTES,
  NOTES_MAX_SCAN_FILES,
  type CreateNoteInput,
  type NoteDeleteResult,
  type NoteReadResult,
  type NoteRetainedAsset,
  type NoteSaveResult,
  type NotesIndexResult,
  type NoteSummary,
  type NoteTagCount,
  type NoteTreeNode,
} from './contracts.js'
import { extractNoteAssetReferences } from './asset-refs.js'
import { normalizeNoteTitleSource, parseNoteMarkdown } from './frontmatter.js'

const MAX_REL_PATH_LENGTH = 512

export interface ScannedNoteRecord extends NoteSummary {
  /** Bounded Markdown body (populated only when `includeBody: true`, e.g. for Omnibox search). */
  searchBody?: string
}

export interface ScannedVaultResult extends Omit<NotesIndexResult, 'vault' | 'nodeId' | 'target'> {
  allNotes: ScannedNoteRecord[]
}

/**
 * Validate and normalize a Vault-relative Markdown path.
 * Throws `400 validation_error` on any illegal, hidden, traversal, or non-`.md` path.
 */
export function normalizeNoteRelPath(rawPath: string): string {
  if (typeof rawPath !== 'string') {
    throw new HelmxError('validation_error', 'Note path must be a string', 400)
  }
  const trimmed = rawPath.trim()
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
      `Invalid Vault-relative note path: '${rawPath}'`,
      400,
      { path: rawPath },
    )
  }

  const segments = trimmed.split('/')
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..' || seg.startsWith('.')) {
      throw new HelmxError(
        'validation_error',
        `Illegal or hidden path segment in Vault path: '${rawPath}'`,
        400,
        { path: rawPath, segment: seg },
      )
    }
  }

  const normalized = segments.join('/')
  if (!/\.md$/i.test(normalized)) {
    throw new HelmxError(
      'validation_error',
      `Only Markdown (.md) notes are accessible: '${normalized}'`,
      400,
      { path: normalized },
    )
  }
  return normalized
}

/** Build the non-empty visible directory tree (dirs first, then files, each name-sorted) from note paths. */
function buildVaultTree(notes: readonly NoteSummary[]): NoteTreeNode[] {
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
        const childPath = current.path === '' ? seg : `${current.path}/${seg}`
        child = { name: seg, path: childPath, dirs: new Map(), files: [] }
        current.dirs.set(seg, child)
      }
      current = child
    }
    const fileName = segments[segments.length - 1]!
    current.files.push({
      name: fileName,
      path: note.path,
      kind: 'file',
      title: note.title,
      modifiedAt: note.modifiedAt,
    })
  }

  const finalize = (dir: MutableDir): { nodes: NoteTreeNode[]; count: number } => {
    const dirNodes: NoteTreeNode[] = []
    let totalCount = 0

    const sortedDirs = [...dir.dirs.values()].sort((a, b) => a.name.localeCompare(b.name))
    for (const sub of sortedDirs) {
      const subResult = finalize(sub)
      if (subResult.count === 0) continue
      totalCount += subResult.count
      dirNodes.push({
        name: sub.name,
        path: sub.path,
        kind: 'dir',
        count: subResult.count,
        children: subResult.nodes,
      })
    }

    const sortedFiles = [...dir.files].sort((a, b) => a.name.localeCompare(b.name))
    totalCount += sortedFiles.length
    return { nodes: [...dirNodes, ...sortedFiles], count: totalCount }
  }

  return finalize(root).nodes
}

export interface VaultAssetReferenceScanResult {
  referencesByAsset: Map<string, string[]>
  scanComplete: boolean
  scannedNoteCount: number
  skippedNoteCount: number
  hitScanLimit: boolean
}

/**
 * Validate and normalize an optional Vault-relative POSIX folder path.
 * Returns `''` for empty input; throws `400 validation_error` on illegal,
 * hidden, traversal, or absolute paths.
 */
export function normalizeNoteFolderRelPath(rawFolder: string): string {
  if (typeof rawFolder !== 'string') {
    throw new HelmxError('validation_error', 'Note folder must be a string', 400)
  }
  const trimmed = rawFolder.trim().replace(/\/+$/, '')
  if (trimmed === '') return ''
  if (
    trimmed.length > MAX_REL_PATH_LENGTH ||
    trimmed.includes('\0') ||
    trimmed.includes('\\') ||
    trimmed.startsWith('/') ||
    /^[A-Za-z]:/.test(trimmed)
  ) {
    throw new HelmxError(
      'validation_error',
      `Invalid Vault-relative note folder: '${rawFolder}'`,
      400,
      { folder: rawFolder },
    )
  }

  const segments = trimmed.split('/')
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..' || seg.startsWith('.')) {
      throw new HelmxError(
        'validation_error',
        `Illegal or hidden path segment in Vault folder: '${rawFolder}'`,
        400,
        { folder: rawFolder, segment: seg },
      )
    }
  }
  return segments.join('/')
}

/** Local-timezone ISO-8601 timestamp with numeric offset (`YYYY-MM-DDTHH:mm:ss±HH:MM`), shared by capture and vault writers. */
export function formatLocalIsoTimestamp(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  const offsetMin = -date.getTimezoneOffset()
  const sign = offsetMin >= 0 ? '+' : '-'
  const absOffset = Math.abs(offsetMin)
  const offH = pad(Math.floor(absOffset / 60))
  const offM = pad(absOffset % 60)
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `${sign}${offH}:${offM}`
  )
}

function formatDefaultInboxFolder(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `inbox/${date.getFullYear()}-${pad(date.getMonth() + 1)}`
}

function formatTimestampPrefix(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}`
  )
}

function slugifyNoteFilename(rawTitle: string): string {
  const cleaned = rawTitle
    .trim()
    .replace(/[\s<>:"/\\|?*\x00-\x1f]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[\-.]+|-+$/g, '')
  if (cleaned === '') return 'untitled'
  const chars = Array.from(cleaned)
  const bounded = chars.length > 48 ? chars.slice(0, 48).join('').replace(/-+$/, '') : cleaned
  return bounded === '' || bounded.startsWith('.') ? 'untitled' : bounded
}

const FS_CONCURRENT_READS = 8

/** Map generic `ScopedNodeFs` errors to `builtin:notes` contract error codes while preserving `node_offline`/`conflict`/`not_found`. */
export function mapScopedFsNoteError(err: unknown, relPath?: string): never {
  if (err instanceof HelmxError) {
    if (err.code === 'path_escape') {
      throw new HelmxError(
        'notes_path_escape',
        err.message,
        403,
        { ...(err.details ?? {}), ...(relPath !== undefined ? { path: relPath } : {}) },
      )
    }
    if (err.code === 'payload_too_large') {
      throw new HelmxError(
        'notes_file_too_large',
        err.message,
        413,
        { ...(err.details ?? {}), ...(relPath !== undefined ? { path: relPath } : {}) },
      )
    }
    if (err.code === 'is_directory' || err.code === 'not_a_directory') {
      throw new HelmxError(
        'validation_error',
        err.message,
        400,
        { ...(err.details ?? {}), ...(relPath !== undefined ? { path: relPath } : {}) },
      )
    }
    throw err
  }
  throw err
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  signal: AbortSignal | undefined,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let nextIdx = 0
  const workerCount = Math.min(Math.max(1, concurrency), items.length)
  const workers = Array.from({ length: workerCount }, async () => {
    while (nextIdx < items.length) {
      if (signal?.aborted) return
      const idx = nextIdx
      nextIdx += 1
      results[idx] = await fn(items[idx]!)
    }
  })
  await Promise.all(workers)
  return results
}

/**
 * Scan visible `.md` notes inside any local or remote Vault using `ScopedNodeFs.scanTree`
 * (single RPC on remote nodes) + bounded concurrent `ScopedNodeFs.readText`.
 */
export async function scanVaultNotesWithFs(
  fs: ScopedNodeFs,
  options: { signal?: AbortSignal; includeBody?: boolean; maxSearchBodyChars?: number } = {},
): Promise<ScannedVaultResult> {
  const { signal, includeBody = false, maxSearchBodyChars = 16_384 } = options
  const empty: ScannedVaultResult = {
    vaultDir: fs.rootPath,
    notes: [],
    tree: [],
    tags: [],
    allNotes: [],
  }
  if (signal?.aborted) return empty

  let treeResult
  try {
    treeResult = await fs.scanTree(
      {
        ignoreDirs: [...NOTES_IGNORED_DIR_NAMES],
        ignoreHidden: true,
        extensions: ['.md'],
        maxEntries: NOTES_MAX_SCAN_FILES,
      },
      signal,
    )
  } catch (err) {
    if (err instanceof HelmxError && err.code === 'not_found') return empty
    mapScopedFsNoteError(err)
  }
  if (signal?.aborted) return empty

  const validEntries = treeResult.entries.filter((entry) => {
    if (entry.size > NOTES_MAX_FILE_BYTES) return false
    try {
      normalizeNoteRelPath(entry.relPath)
      return true
    } catch {
      return false
    }
  })

  const allNotes: ScannedNoteRecord[] = []
  await runWithConcurrency(validEntries, FS_CONCURRENT_READS, signal, async (entry) => {
    if (signal?.aborted) return
    let read
    try {
      read = await fs.readText(entry.relPath, { maxBytes: NOTES_MAX_FILE_BYTES, signal })
    } catch (err) {
      if (err instanceof HelmxError && (err.code === 'node_offline' || err.code === 'aborted')) {
        throw err
      }
      return
    }
    const parsed = parseNoteMarkdown(read.content, entry.relPath)
    const slashIdx = entry.relPath.lastIndexOf('/')
    const folder = slashIdx === -1 ? '' : entry.relPath.slice(0, slashIdx)
    allNotes.push({
      path: entry.relPath,
      title: parsed.title,
      excerpt: parsed.excerpt,
      tags: parsed.tags,
      ...(parsed.capturedAt !== undefined ? { capturedAt: parsed.capturedAt } : {}),
      modifiedAt: Math.round(read.mtimeMs),
      size: read.size,
      folder,
      ...(includeBody
        ? {
            searchBody:
              parsed.body.length > maxSearchBodyChars
                ? parsed.body.slice(0, maxSearchBodyChars)
                : parsed.body,
          }
        : {}),
    })
  })
  if (signal?.aborted) return empty

  const toSummary = (item: ScannedNoteRecord): NoteSummary => ({
    path: item.path,
    title: item.title,
    excerpt: item.excerpt,
    tags: item.tags,
    ...(item.capturedAt !== undefined ? { capturedAt: item.capturedAt } : {}),
    modifiedAt: item.modifiedAt,
    size: item.size,
    folder: item.folder,
  })

  const notes = allNotes
    .map(toSummary)
    .sort((a, b) => {
      if (b.modifiedAt !== a.modifiedAt) return b.modifiedAt - a.modifiedAt
      return a.path.localeCompare(b.path)
    })

  const tree = buildVaultTree(notes)
  const tagCounts = new Map<string, number>()
  for (const note of allNotes) {
    for (const tag of note.tags) {
      tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1)
    }
  }
  const tags: NoteTagCount[] = [...tagCounts.entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))

  return {
    vaultDir: fs.rootPath,
    notes,
    tree,
    tags,
    allNotes,
  }
}

/**
 * Scan all visible Markdown notes in a local or remote Vault via `ScopedNodeFs` to
 * build a deterministic map from normalized `assets/...` paths to referencing note paths.
 */
export async function scanVaultAssetReferencesWithFs(
  fs: ScopedNodeFs,
  options: { excludeNotePath?: string; signal?: AbortSignal } = {},
): Promise<VaultAssetReferenceScanResult> {
  const referencesByAsset = new Map<string, string[]>()
  const { signal, excludeNotePath } = options
  if (signal?.aborted) {
    return {
      referencesByAsset,
      scanComplete: false,
      scannedNoteCount: 0,
      skippedNoteCount: 0,
      hitScanLimit: false,
    }
  }

  let treeResult
  try {
    treeResult = await fs.scanTree(
      {
        ignoreDirs: [...NOTES_IGNORED_DIR_NAMES],
        ignoreHidden: true,
        extensions: ['.md'],
        maxEntries: NOTES_MAX_SCAN_FILES,
      },
      signal,
    )
  } catch (err) {
    if (err instanceof HelmxError && err.code === 'not_found') {
      return {
        referencesByAsset,
        scanComplete: true,
        scannedNoteCount: 0,
        skippedNoteCount: 0,
        hitScanLimit: false,
      }
    }
    mapScopedFsNoteError(err)
  }

  let scannedNoteCount = 0
  let skippedNoteCount = 0
  const candidates = treeResult.entries.filter((entry) => {
    if (excludeNotePath !== undefined && entry.relPath === excludeNotePath) return false
    try {
      normalizeNoteRelPath(entry.relPath)
      return true
    } catch {
      return false
    }
  })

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
      if (err instanceof HelmxError && (err.code === 'node_offline' || err.code === 'aborted')) {
        throw err
      }
      skippedNoteCount += 1
      return
    }
    scannedNoteCount += 1
    const parsed = parseNoteMarkdown(read.content, entry.relPath)
    const combined =
      parsed.rawRecord !== undefined && parsed.rawRecord !== ''
        ? `${parsed.body}\n\n${parsed.rawRecord}`
        : parsed.body
    const refs = extractNoteAssetReferences(entry.relPath, combined)
    for (const ref of refs) {
      let holders = referencesByAsset.get(ref.assetPath)
      if (holders === undefined) {
        holders = []
        referencesByAsset.set(ref.assetPath, holders)
      }
      holders.push(entry.relPath)
    }
  })

  for (const holders of referencesByAsset.values()) {
    holders.sort((a, b) => a.localeCompare(b))
  }

  return {
    referencesByAsset,
    scanComplete: !treeResult.truncated && skippedNoteCount === 0 && signal?.aborted !== true,
    scannedNoteCount,
    skippedNoteCount,
    hitScanLimit: treeResult.truncated,
  }
}

/**
 * Split Markdown text into 1-based physical lines (stripping `\r\n`, `\n`, `\r` terminators).
 * - Empty string `""` -> `[]` (`totalLines = 0`).
 * - A single trailing newline terminates the last line rather than adding a phantom empty line
 *   (e.g. `"a\nb\n"` -> `['a', 'b']`, `"a\nb\n\n"` -> `['a', 'b', '']`, `"\n"` -> `['']`).
 */
export function splitNoteLines(text: string): string[] {
  if (text === '') return []
  const normalized = text.replace(/\r\n?/g, '\n')
  const lines = normalized.split('\n')
  if (normalized.endsWith('\n')) {
    lines.pop()
  }
  return lines
}

function validatePositiveIntParam(name: 'offset' | 'limit', value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new HelmxError(
      'validation_error',
      `Invalid '${name}' parameter: expected an integer >= 1`,
      400,
      { [name]: value },
    )
  }
  return value
}

export interface ReadVaultNoteOptions {
  offset?: number
  limit?: number
  signal?: AbortSignal
}

export type RawNoteReadResult = Omit<NoteReadResult, 'vault' | 'nodeId' | 'target'>
export type RawNoteSaveResult = Omit<NoteSaveResult, 'vault' | 'nodeId' | 'target'>

/** Read and parse a single Markdown note inside any local or remote Vault via `ScopedNodeFs`. */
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

  let content: string
  let startLine: number
  let endLine: number
  let hasMore: boolean

  if (offset === undefined && limit === undefined) {
    content = read.content
    startLine = totalLines === 0 ? 0 : 1
    endLine = totalLines
    hasMore = false
  } else {
    const effectiveOffset = offset ?? 1
    if (totalLines === 0 || effectiveOffset > totalLines) {
      content = ''
      startLine = 0
      endLine = 0
      hasMore = false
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
    ...(parsed.capturedAt !== undefined ? { capturedAt: parsed.capturedAt } : {}),
    ...(parsed.extraFields !== undefined ? { extraFields: parsed.extraFields } : {}),
    modifiedAt: Math.round(read.mtimeMs),
    size: read.size,
    sha256: read.sha256,
  }
}

/** Atomically save a Markdown note inside any local or remote Vault via `ScopedNodeFs.writeTextCas`. */
export async function saveVaultNoteWithFs(
  fs: ScopedNodeFs,
  input: { path: string; content: string; expectedSha256?: string },
  deps: { redact: (text: string) => string; signal?: AbortSignal },
): Promise<RawNoteSaveResult> {
  const relPath = normalizeNoteRelPath(input.path)
  const normalizedContent = normalizeNoteTitleSource(input.content)
  const byteSize = Buffer.byteLength(normalizedContent, 'utf-8')
  if (byteSize > NOTES_MAX_FILE_BYTES) {
    throw new HelmxError(
      'notes_file_too_large',
      `Note content exceeds the ${NOTES_MAX_FILE_BYTES}-byte limit (${byteSize} bytes)`,
      413,
      { path: relPath, size: byteSize, maxBytes: NOTES_MAX_FILE_BYTES },
    )
  }
  const safeContent = deps.redact(normalizedContent)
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

/**
 * Atomically write a newly generated full-Markdown note into a folder without overwriting
 * existing files (auto-suffixing `-2`, `-3`, ... on collision) via `ScopedNodeFs.createExclusive`.
 */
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
  const fullContent = normalizeNoteTitleSource(options.fullContent)
  const byteSize = Buffer.byteLength(fullContent, 'utf-8')
  if (byteSize > NOTES_MAX_FILE_BYTES) {
    throw new HelmxError(
      'notes_file_too_large',
      `Note content exceeds the ${NOTES_MAX_FILE_BYTES}-byte limit (${byteSize} bytes)`,
      413,
      { size: byteSize, maxBytes: NOTES_MAX_FILE_BYTES },
    )
  }
  const folder = options.folder === '' ? '' : normalizeNoteFolderRelPath(options.folder)
  const now = options.now ?? new Date()
  const slug =
    options.title.trim() === '' && options.emptySlugFallback !== undefined
      ? options.emptySlugFallback
      : slugifyNoteFilename(options.title)
  const baseName = `${formatTimestampPrefix(now)}-${slug}`
  const safeContent = deps.redact(fullContent)

  for (let attempt = 1; attempt <= 1000; attempt += 1) {
    const fileName = attempt === 1 ? `${baseName}.md` : `${baseName}-${attempt}.md`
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
        ...(parsed.capturedAt !== undefined ? { capturedAt: parsed.capturedAt } : {}),
        ...(parsed.extraFields !== undefined ? { extraFields: parsed.extraFields } : {}),
        modifiedAt: Math.round(written.mtimeMs),
        size: written.size,
        sha256: written.sha256,
      }
    } catch (err) {
      if (err instanceof HelmxError && err.code === 'already_exists') {
        continue
      }
      mapScopedFsNoteError(err, relPath)
    }
  }

  throw new HelmxError(
    'conflict',
    `Unable to allocate a unique note filename in '${folder}' after 1000 attempts`,
    409,
    { folder },
  )
}

/**
 * Atomically create a brand-new Markdown note inside any local or remote Vault via `ScopedNodeFs`.
 */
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
  const requestedFolder =
    input.folder !== undefined ? normalizeNoteFolderRelPath(input.folder) : ''
  const targetFolder =
    requestedFolder !== ''
      ? requestedFolder
      : deps.defaultToRoot === true
        ? ''
        : formatDefaultInboxFolder(now)

  const cleanTitle = typeof input.title === 'string' ? input.title.trim() : ''
  const cleanTags: string[] = []
  if (Array.isArray(input.tags)) {
    const seen = new Set<string>()
    for (const rawTag of input.tags) {
      if (typeof rawTag !== 'string') continue
      const trimmed = rawTag.trim()
      if (trimmed === '' || seen.has(trimmed)) continue
      seen.add(trimmed)
      cleanTags.push(trimmed)
    }
  }
  const capturedAt = formatLocalIsoTimestamp(now)
  const fmLines = [
    '---',
    `title: ${JSON.stringify(cleanTitle)}`,
    ...(cleanTags.length > 0 ? [`tags: ${JSON.stringify(cleanTags)}`] : []),
    `captured_at: ${JSON.stringify(capturedAt)}`,
    '---',
  ]
  const initialBody = typeof input.content === 'string' ? input.content : ''
  const rawContent =
    initialBody === '' ? `${fmLines.join('\n')}\n\n` : `${fmLines.join('\n')}\n\n${initialBody}`

  return writeUniqueMarkdownNoteWithFs(
    fs,
    {
      folder: targetFolder,
      title: cleanTitle,
      fullContent: rawContent,
      now,
      emptySlugFallback: 'untitled',
    },
    deps,
  )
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

/**
 * Safely delete a single Markdown note inside any local or remote Vault via `ScopedNodeFs`,
 * optionally removing unreferenced orphan assets under `assets/`.
 */
export async function deleteVaultNoteWithFs(
  fs: ScopedNodeFs,
  rawPath: string,
  deps: DeleteVaultNoteWithFsDeps,
  options: DeleteVaultNoteOptions = {},
): Promise<NoteDeleteResult> {
  const relPath = normalizeNoteRelPath(rawPath)
  const excludeSet = new Set<string>()
  if (options.excludeAssets !== undefined && options.excludeAssets.length > 0) {
    for (const rawAsset of options.excludeAssets) {
      excludeSet.add(deps.normalizeAssetPath(rawAsset))
    }
  }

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
          const read = await fs.readText(relPath, {
            maxBytes: NOTES_MAX_FILE_BYTES,
            signal: deps.signal,
          })
          const parsed = parseNoteMarkdown(read.content, relPath)
          const combined =
            parsed.rawRecord !== undefined && parsed.rawRecord !== ''
              ? `${parsed.body}\n\n${parsed.rawRecord}`
              : parsed.body
          candidateAssets = extractNoteAssetReferences(relPath, combined).map(
            (ref) => ref.assetPath,
          )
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
          retainedAssets.push({
            path: assetPath,
            reason: 'referenced_by_other_notes',
            referencedBy: refs,
          })
          continue
        }
        try {
          await deps.deleteAsset(assetPath)
          deletedAssets.push(assetPath)
        } catch (err) {
          if (err instanceof HelmxError && err.code === 'not_found') {
            retainedAssets.push({ path: assetPath, reason: 'not_found' })
          } else {
            retainedAssets.push({ path: assetPath, reason: 'delete_failed' })
          }
        }
      }

      return {
        path: relPath,
        deleted: true,
        deletedAssets,
        retainedAssets,
      }
    },
    { signal: deps.signal },
  )
}
