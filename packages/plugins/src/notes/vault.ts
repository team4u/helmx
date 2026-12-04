/**
 * Safe local Vault path validation, traversal, reading, atomic CAS saving, and
 * deletion for `builtin:notes`.
 *
 * Security invariants:
 * - Strictly relative POSIX `.md` paths only: rejects `..`, absolute paths,
 *   backslashes, NUL bytes, Windows drive prefixes, and any hidden segment
 *   starting with `.` (`.git`, `.obsidian`, `.env`, etc.);
 * - Enforces `lstat` / `realpath` containment against the Vault real root on
 *   every read, write, delete, and scan so symlinks escaping the Vault are never
 *   traversed, exposed, read, overwritten, or unlinked.
 */
import { createHash } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, realpath, stat, unlink } from 'node:fs/promises'
import path from 'node:path'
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
import { parseNoteMarkdown } from './frontmatter.js'

const MAX_REL_PATH_LENGTH = 512

export interface ScannedNoteRecord extends NoteSummary {
  /** Bounded Markdown body (populated only when `includeBody: true`, e.g. for Omnibox search). */
  searchBody?: string
}

export interface ScannedVaultResult extends NotesIndexResult {
  allNotes: ScannedNoteRecord[]
}

export function sha256Hex(input: Buffer | string): string {
  return createHash('sha256').update(input).digest('hex')
}

function isErrnoCode(err: unknown, code: string): boolean {
  return typeof err === 'object' && err !== null && (err as NodeJS.ErrnoException).code === code
}

/** True iff `candidate` is strictly equal to or nested inside `root` (both resolved real paths). */
export function isPathInsideRoot(rootReal: string, candidateReal: string): boolean {
  const rel = path.relative(rootReal, candidateReal)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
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

export async function resolveVaultRealRoot(vaultDir: string): Promise<string | undefined> {
  try {
    const resolved = await realpath(vaultDir)
    const info = await stat(resolved)
    if (!info.isDirectory()) {
      throw new HelmxError(
        'notes_vault_invalid',
        `Configured Vault path is not a directory: ${vaultDir}`,
        400,
        { vaultDir },
      )
    }
    return resolved
  } catch (err) {
    if (isErrnoCode(err, 'ENOENT')) return undefined
    throw err
  }
}

function pathEscapeError(relPath: string): HelmxError {
  return new HelmxError(
    'notes_path_escape',
    `Note path '${relPath}' escapes the Notes Vault boundary`,
    403,
    { path: relPath },
  )
}

/**
 * Walk every path segment of an existing Vault file with `lstat`/`realpath` to
 * block symlink escapes outside the Vault root.
 */
async function resolveExistingVaultFile(
  vaultDir: string,
  rawPath: string,
  options: { rejectSymlinkLeaf?: boolean } = {},
): Promise<{ relPath: string; absPath: string; vaultReal: string }> {
  const relPath = normalizeNoteRelPath(rawPath)
  const vaultReal = await resolveVaultRealRoot(vaultDir)
  if (vaultReal === undefined) {
    throw new HelmxError('not_found', `Note '${relPath}' not found`, 404, { path: relPath })
  }

  const segments = relPath.split('/')
  let cursor = vaultReal
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!
    const isLeaf = i === segments.length - 1
    cursor = path.join(cursor, seg)
    let st
    try {
      st = await lstat(cursor)
    } catch (err) {
      if (isErrnoCode(err, 'ENOENT') || isErrnoCode(err, 'ENOTDIR')) {
        throw new HelmxError('not_found', `Note '${relPath}' not found`, 404, { path: relPath })
      }
      throw err
    }

    if (st.isSymbolicLink()) {
      if (isLeaf && options.rejectSymlinkLeaf === true) {
        throw pathEscapeError(relPath)
      }
      let targetReal: string
      try {
        targetReal = await realpath(cursor)
      } catch (err) {
        if (isErrnoCode(err, 'ENOENT')) throw pathEscapeError(relPath)
        throw err
      }
      if (!isPathInsideRoot(vaultReal, targetReal)) {
        throw pathEscapeError(relPath)
      }
      const targetRel = path.relative(vaultReal, targetReal).split(path.sep)
      if (targetRel.some((part) => part.startsWith('.'))) {
        throw pathEscapeError(relPath)
      }
    }
  }

  const finalReal = await realpath(cursor)
  if (!isPathInsideRoot(vaultReal, finalReal)) {
    throw pathEscapeError(relPath)
  }
  const finalStat = await stat(finalReal)
  if (!finalStat.isFile()) {
    throw new HelmxError('validation_error', `Note path '${relPath}' is not a regular file`, 400, {
      path: relPath,
    })
  }
  return { relPath, absPath: cursor, vaultReal }
}

/**
 * Validate a target path for writing (existing ancestors must not escape Vault
 * via symlinks; an existing leaf must be a regular non-symlink file).
 */
export async function resolveWritableVaultFile(
  vaultDir: string,
  rawPath: string,
): Promise<{ relPath: string; absPath: string; vaultReal: string }> {
  const relPath = normalizeNoteRelPath(rawPath)
  await mkdir(vaultDir, { recursive: true })
  const vaultReal = await resolveVaultRealRoot(vaultDir)
  if (vaultReal === undefined) {
    throw new HelmxError('notes_vault_invalid', `Unable to resolve Vault directory: ${vaultDir}`, 500)
  }

  const segments = relPath.split('/')
  let cursor = vaultReal
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!
    const isLeaf = i === segments.length - 1
    cursor = path.join(cursor, seg)
    let st
    try {
      st = await lstat(cursor)
    } catch (err) {
      if (isErrnoCode(err, 'ENOENT')) {
        // Remaining segments do not exist yet and have already been validated as safe relative names.
        cursor = path.join(vaultReal, ...segments)
        break
      }
      throw err
    }

    if (st.isSymbolicLink()) {
      if (isLeaf) throw pathEscapeError(relPath)
      let targetReal: string
      try {
        targetReal = await realpath(cursor)
      } catch {
        throw pathEscapeError(relPath)
      }
      if (!isPathInsideRoot(vaultReal, targetReal)) {
        throw pathEscapeError(relPath)
      }
      const targetRel = path.relative(vaultReal, targetReal).split(path.sep)
      if (targetRel.some((part) => part.startsWith('.'))) {
        throw pathEscapeError(relPath)
      }
    } else if (isLeaf && !st.isFile()) {
      throw new HelmxError('validation_error', `Target '${relPath}' is not a regular file`, 400, {
        path: relPath,
      })
    } else if (!isLeaf && !st.isDirectory()) {
      throw new HelmxError('validation_error', `Parent segment '${seg}' in '${relPath}' is not a directory`, 400, {
        path: relPath,
      })
    }
  }

  return { relPath, absPath: cursor, vaultReal }
}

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

interface VisitedVaultMarkdownFile {
  relPath: string
  rawText: string
  modifiedAt: number
  size: number
}

interface WalkVaultMarkdownOutcome {
  hitScanLimit: boolean
  skippedCount: number
}

async function walkVaultMarkdownFiles(
  vaultReal: string,
  options: { signal?: AbortSignal; excludeRelPath?: string },
  onFile: (file: VisitedVaultMarkdownFile) => void,
): Promise<WalkVaultMarkdownOutcome> {
  const { signal, excludeRelPath } = options
  const visitedDirs = new Set<string>([vaultReal])
  let seenNotesCount = 0
  let skippedCount = 0
  let hitScanLimit = false

  const walk = async (absDir: string, relPrefix: string): Promise<void> => {
    if (signal?.aborted || hitScanLimit) return
    let entries
    try {
      entries = await readdir(absDir, { withFileTypes: true })
    } catch (err) {
      if (isErrnoCode(err, 'ENOENT') || isErrnoCode(err, 'EACCES') || isErrnoCode(err, 'EPERM')) {
        return
      }
      throw err
    }

    entries.sort((a, b) => a.name.localeCompare(b.name))

    for (const entry of entries) {
      if (signal?.aborted || hitScanLimit) return
      if (entry.name.startsWith('.')) continue
      if (entry.isDirectory() && NOTES_IGNORED_DIR_NAMES.has(entry.name)) continue

      const entryAbs = path.join(absDir, entry.name)
      const entryRel = relPrefix === '' ? entry.name : `${relPrefix}/${entry.name}`

      let isDir = entry.isDirectory()
      let isFile = entry.isFile()

      if (entry.isSymbolicLink()) {
        let targetReal: string
        try {
          targetReal = await realpath(entryAbs)
        } catch {
          continue
        }
        if (!isPathInsideRoot(vaultReal, targetReal)) continue
        const targetRelParts = path.relative(vaultReal, targetReal).split(path.sep)
        if (targetRelParts.some((part) => part.startsWith('.'))) continue
        try {
          const targetStat = await stat(targetReal)
          isDir = targetStat.isDirectory()
          isFile = targetStat.isFile()
        } catch {
          continue
        }
        if (isDir) {
          if (NOTES_IGNORED_DIR_NAMES.has(entry.name)) continue
          if (targetRelParts.some((part) => NOTES_IGNORED_DIR_NAMES.has(part))) continue
          if (visitedDirs.has(targetReal)) continue
          visitedDirs.add(targetReal)
        } else if (targetRelParts.slice(0, -1).some((part) => NOTES_IGNORED_DIR_NAMES.has(part))) {
          continue
        }
      }

      if (isDir) {
        await walk(entryAbs, entryRel)
        continue
      }

      if (!isFile || !/\.md$/i.test(entry.name)) continue
      if (excludeRelPath !== undefined && entryRel === excludeRelPath) continue

      if (seenNotesCount >= NOTES_MAX_SCAN_FILES) {
        hitScanLimit = true
        return
      }
      seenNotesCount += 1

      let info
      try {
        info = await stat(entryAbs)
      } catch {
        skippedCount += 1
        continue
      }
      if (!info.isFile() || info.size > NOTES_MAX_FILE_BYTES) {
        skippedCount += 1
        continue
      }

      let rawText: string
      try {
        rawText = await readFile(entryAbs, 'utf-8')
      } catch {
        skippedCount += 1
        continue
      }

      onFile({
        relPath: entryRel,
        rawText,
        modifiedAt: Math.round(info.mtimeMs),
        size: info.size,
      })
    }
  }

  await walk(vaultReal, '')
  return { hitScanLimit, skippedCount }
}

export interface VaultAssetReferenceScanResult {
  referencesByAsset: Map<string, string[]>
  scanComplete: boolean
  scannedNoteCount: number
  skippedNoteCount: number
  hitScanLimit: boolean
}

/**
 * Scan all visible Markdown notes in the Vault (body and raw record) to build
 * a deterministic map from normalized `assets/...` paths to referencing note paths.
 */
export async function scanVaultAssetReferences(
  vaultDir: string,
  options: { excludeNotePath?: string; signal?: AbortSignal } = {},
): Promise<VaultAssetReferenceScanResult> {
  const referencesByAsset = new Map<string, string[]>()
  if (options.signal?.aborted) {
    return {
      referencesByAsset,
      scanComplete: false,
      scannedNoteCount: 0,
      skippedNoteCount: 0,
      hitScanLimit: false,
    }
  }

  const vaultReal = await resolveVaultRealRoot(vaultDir)
  if (vaultReal === undefined) {
    return {
      referencesByAsset,
      scanComplete: true,
      scannedNoteCount: 0,
      skippedNoteCount: 0,
      hitScanLimit: false,
    }
  }

  let scannedNoteCount = 0
  const outcome = await walkVaultMarkdownFiles(
    vaultReal,
    { signal: options.signal, excludeRelPath: options.excludeNotePath },
    ({ relPath, rawText }) => {
      scannedNoteCount += 1
      const parsed = parseNoteMarkdown(rawText, relPath)
      const combined =
        parsed.rawRecord !== undefined && parsed.rawRecord !== ''
          ? `${parsed.body}\n\n${parsed.rawRecord}`
          : parsed.body
      const refs = extractNoteAssetReferences(relPath, combined)
      for (const ref of refs) {
        let holders = referencesByAsset.get(ref.assetPath)
        if (holders === undefined) {
          holders = []
          referencesByAsset.set(ref.assetPath, holders)
        }
        holders.push(relPath)
      }
    },
  )

  for (const holders of referencesByAsset.values()) {
    holders.sort((a, b) => a.localeCompare(b))
  }

  return {
    referencesByAsset,
    scanComplete:
      !outcome.hitScanLimit && outcome.skippedCount === 0 && options.signal?.aborted !== true,
    scannedNoteCount,
    skippedNoteCount: outcome.skippedCount,
    hitScanLimit: outcome.hitScanLimit,
  }
}

/**
 * Recursively scan visible `.md` notes inside `vaultDir`, skipping all hidden
 * entries (`.` prefix) and any symlink escaping the Vault root.
 */
export async function scanVaultNotes(
  vaultDir: string,
  options: { signal?: AbortSignal; includeBody?: boolean; maxSearchBodyChars?: number } = {},
): Promise<ScannedVaultResult> {
  const { signal, includeBody = false, maxSearchBodyChars = 16_384 } = options
  const empty: ScannedVaultResult = {
    vaultDir,
    notes: [],
    tree: [],
    tags: [],
    allNotes: [],
  }
  if (signal?.aborted) return empty

  const vaultReal = await resolveVaultRealRoot(vaultDir)
  if (vaultReal === undefined) return empty

  const allNotes: ScannedNoteRecord[] = []
  await walkVaultMarkdownFiles(vaultReal, { signal }, ({ relPath, rawText, modifiedAt, size }) => {
    const parsed = parseNoteMarkdown(rawText, relPath)
    const slashIdx = relPath.lastIndexOf('/')
    const folder = slashIdx === -1 ? '' : relPath.slice(0, slashIdx)

    allNotes.push({
      path: relPath,
      title: parsed.title,
      excerpt: parsed.excerpt,
      tags: parsed.tags,
      ...(parsed.capturedAt !== undefined ? { capturedAt: parsed.capturedAt } : {}),
      modifiedAt,
      size,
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
    vaultDir,
    notes,
    tree,
    tags,
    allNotes,
  }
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

function formatLocalIsoTimestamp(date: Date): string {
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

/** Read and parse a single Markdown note inside the Vault. */
export async function readVaultNote(vaultDir: string, rawPath: string): Promise<NoteReadResult> {
  const { relPath, absPath } = await resolveExistingVaultFile(vaultDir, rawPath)
  const info = await stat(absPath)
  if (info.size > NOTES_MAX_FILE_BYTES) {
    throw new HelmxError(
      'notes_file_too_large',
      `Note '${relPath}' exceeds the ${NOTES_MAX_FILE_BYTES}-byte limit (${info.size} bytes)`,
      413,
      { path: relPath, size: info.size, maxBytes: NOTES_MAX_FILE_BYTES },
    )
  }
  const rawBuffer = await readFile(absPath)
  const content = rawBuffer.toString('utf-8')
  const parsed = parseNoteMarkdown(content, relPath)
  return {
    path: relPath,
    title: parsed.title,
    content,
    body: parsed.body,
    ...(parsed.rawRecord !== undefined ? { rawRecord: parsed.rawRecord } : {}),
    tags: parsed.tags,
    ...(parsed.capturedAt !== undefined ? { capturedAt: parsed.capturedAt } : {}),
    ...(parsed.extraFields !== undefined ? { extraFields: parsed.extraFields } : {}),
    modifiedAt: Math.round(info.mtimeMs),
    size: info.size,
    sha256: sha256Hex(rawBuffer),
  }
}

export interface SaveVaultNoteDeps {
  withFileLock<T>(filePath: string, fn: () => Promise<T>): Promise<T>
  atomicWriteFile(filePath: string, content: string): Promise<void>
  redact(text: string): string
}

/**
 * Atomically persist a Markdown note inside the Vault under `withFileLock`
 * with optional `expectedSha256` optimistic CAS verification (`409 conflict`)
 * and `SecretStash` redaction.
 */
export async function saveVaultNote(
  vaultDir: string,
  input: { path: string; content: string; expectedSha256?: string },
  deps: SaveVaultNoteDeps,
): Promise<NoteSaveResult> {
  const byteSize = Buffer.byteLength(input.content, 'utf-8')
  if (byteSize > NOTES_MAX_FILE_BYTES) {
    throw new HelmxError(
      'notes_file_too_large',
      `Note content exceeds the ${NOTES_MAX_FILE_BYTES}-byte limit (${byteSize} bytes)`,
      413,
      { path: input.path, size: byteSize, maxBytes: NOTES_MAX_FILE_BYTES },
    )
  }

  const { relPath, absPath, vaultReal } = await resolveWritableVaultFile(vaultDir, input.path)

  return deps.withFileLock(vaultReal, () =>
    deps.withFileLock(absPath, async () => {
      // Re-verify path containment inside the lock to prevent TOCTOU symlink swaps.
      await resolveWritableVaultFile(vaultDir, relPath)

    if (input.expectedSha256 !== undefined) {
      let currentBuf: Buffer
      try {
        currentBuf = await readFile(absPath)
      } catch (err) {
        if (isErrnoCode(err, 'ENOENT')) {
          throw new HelmxError(
            'conflict',
            `Note '${relPath}' was deleted or moved on disk since you opened it`,
            409,
            { path: relPath, expectedSha256: input.expectedSha256, actualSha256: null },
          )
        }
        throw err
      }
      const actualSha256 = sha256Hex(currentBuf)
      if (actualSha256 !== input.expectedSha256) {
        throw new HelmxError(
          'conflict',
          `Note '${relPath}' was modified on disk since you opened it; reload before saving`,
          409,
          { path: relPath, expectedSha256: input.expectedSha256, actualSha256 },
        )
      }
    }

    const safeContent = deps.redact(input.content)
    await mkdir(path.dirname(absPath), { recursive: true })
    await deps.atomicWriteFile(absPath, safeContent)
    const writtenBuf = Buffer.from(safeContent, 'utf-8')
      const info = await stat(absPath)
      return {
        path: relPath,
        sha256: sha256Hex(writtenBuf),
        modifiedAt: Math.round(info.mtimeMs),
        size: info.size,
      }
    }),
  )
}

export interface CreateVaultNoteDeps extends SaveVaultNoteDeps {
  now?: () => Date
  /** When true (external vaults), empty `folder` writes directly to the vault root instead of `inbox/YYYY-MM/`. */
  defaultToRoot?: boolean
}

/**
 * Atomically create a brand-new Markdown note inside the Vault without ever
 * overwriting an existing file (auto-suffixing `-2`, `-3`, ... on collision).
 */
export async function createVaultNote(
  vaultDir: string,
  input: CreateNoteInput,
  deps: CreateVaultNoteDeps,
): Promise<NoteReadResult> {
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

  const byteSize = Buffer.byteLength(rawContent, 'utf-8')
  if (byteSize > NOTES_MAX_FILE_BYTES) {
    throw new HelmxError(
      'notes_file_too_large',
      `Note content exceeds the ${NOTES_MAX_FILE_BYTES}-byte limit (${byteSize} bytes)`,
      413,
      { size: byteSize, maxBytes: NOTES_MAX_FILE_BYTES },
    )
  }

  const baseName = `${formatTimestampPrefix(now)}-${slugifyNoteFilename(cleanTitle)}`
  const candidateRelPath = (attempt: number): string => {
    const fileName = attempt === 1 ? `${baseName}.md` : `${baseName}-${attempt}.md`
    return targetFolder === '' ? fileName : `${targetFolder}/${fileName}`
  }
  const initialCandidate = await resolveWritableVaultFile(vaultDir, candidateRelPath(1))

  return deps.withFileLock(initialCandidate.vaultReal, async () => {
    for (let attempt = 1; attempt <= 1000; attempt += 1) {
      const { relPath, absPath } =
        attempt === 1
          ? initialCandidate
          : await resolveWritableVaultFile(vaultDir, candidateRelPath(attempt))

      const created = await deps.withFileLock<NoteReadResult | null>(absPath, async () => {
        await resolveWritableVaultFile(vaultDir, relPath)
        let exists = true
        try {
          await lstat(absPath)
        } catch (err) {
          if (isErrnoCode(err, 'ENOENT')) {
            exists = false
          } else {
            throw err
          }
        }
        if (exists) return null

        const safeContent = deps.redact(rawContent)
        await mkdir(path.dirname(absPath), { recursive: true })
        await deps.atomicWriteFile(absPath, safeContent)
        const writtenBuf = Buffer.from(safeContent, 'utf-8')
        const info = await stat(absPath)
        const parsed = parseNoteMarkdown(safeContent, relPath)
        return {
          path: relPath,
          title: parsed.title,
          content: safeContent,
          body: parsed.body,
          ...(parsed.rawRecord !== undefined ? { rawRecord: parsed.rawRecord } : {}),
          tags: parsed.tags,
          ...(parsed.capturedAt !== undefined ? { capturedAt: parsed.capturedAt } : {}),
          ...(parsed.extraFields !== undefined ? { extraFields: parsed.extraFields } : {}),
          modifiedAt: Math.round(info.mtimeMs),
          size: info.size,
          sha256: sha256Hex(writtenBuf),
        }
      })

      if (created !== null) {
        return created
      }
    }

    throw new HelmxError(
      'conflict',
      `Unable to allocate a unique note filename in '${targetFolder}' after 1000 attempts`,
      409,
      { folder: targetFolder },
    )
  })
}

export interface DeleteVaultNoteDeps {
  withFileLock<T>(filePath: string, fn: () => Promise<T>): Promise<T>
  deleteAsset?: (
    vaultDir: string,
    relAssetPath: string,
    deps: { withFileLock: DeleteVaultNoteDeps['withFileLock'] },
  ) => Promise<{ path: string; deleted: true }>
  normalizeAssetPath?: (rawPath: string) => string
}

export interface DeleteVaultNoteOptions {
  deleteOrphanAssets?: boolean
  excludeAssets?: ReadonlyArray<string>
}

/**
 * Safely delete a single Markdown note inside the Vault under nested
 * `withFileLock(vaultReal)` -> `withFileLock(absPath)`, optionally cleaning
 * up orphan `assets/...` references that are unused elsewhere in the Vault.
 */
export async function deleteVaultNote(
  vaultDir: string,
  rawPath: string,
  deps: DeleteVaultNoteDeps,
  options: DeleteVaultNoteOptions = {},
): Promise<NoteDeleteResult> {
  const excludeSet = new Set<string>()
  if (options.excludeAssets !== undefined && options.excludeAssets.length > 0) {
    if (deps.normalizeAssetPath === undefined) {
      throw new Error('deleteVaultNote requires normalizeAssetPath when excludeAssets are provided')
    }
    for (const rawAsset of options.excludeAssets) {
      excludeSet.add(deps.normalizeAssetPath(rawAsset))
    }
  }

  const { relPath, absPath, vaultReal } = await resolveExistingVaultFile(vaultDir, rawPath, {
    rejectSymlinkLeaf: true,
  })

  return deps.withFileLock(vaultReal, async () => {
    let candidateAssets: string[] = []
    let noteScanSkipped = false

    await deps.withFileLock(absPath, async () => {
      const verified = await resolveExistingVaultFile(vaultDir, relPath, {
        rejectSymlinkLeaf: true,
      })

      if (options.deleteOrphanAssets === true) {
        const info = await stat(verified.absPath)
        if (!info.isFile() || info.size > NOTES_MAX_FILE_BYTES) {
          noteScanSkipped = true
        } else {
          const rawText = await readFile(verified.absPath, 'utf-8')
          const parsed = parseNoteMarkdown(rawText, relPath)
          const combined =
            parsed.rawRecord !== undefined && parsed.rawRecord !== ''
              ? `${parsed.body}\n\n${parsed.rawRecord}`
              : parsed.body
          candidateAssets = extractNoteAssetReferences(relPath, combined).map(
            (ref) => ref.assetPath,
          )
        }
      }

      await unlink(verified.absPath)
    })

    if (options.deleteOrphanAssets !== true || candidateAssets.length === 0) {
      return { path: relPath, deleted: true, deletedAssets: [], retainedAssets: [] }
    }

    if (deps.deleteAsset === undefined) {
      throw new Error('deleteVaultNote requires deps.deleteAsset when deleteOrphanAssets is true')
    }

    const scan = await scanVaultAssetReferences(vaultDir)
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
        await deps.deleteAsset(vaultDir, assetPath, { withFileLock: deps.withFileLock })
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
  })
}

// ---------------------------------------------------------------------------
// Cross-Node ScopedNodeFs Note Operations (Local + Remote POSIX/Windows)
// ---------------------------------------------------------------------------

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

/** Read and parse a single Markdown note inside any local or remote Vault via `ScopedNodeFs`. */
export async function readVaultNoteWithFs(
  fs: ScopedNodeFs,
  rawPath: string,
  signal?: AbortSignal,
): Promise<NoteReadResult> {
  const relPath = normalizeNoteRelPath(rawPath)
  let read
  try {
    read = await fs.readText(relPath, { maxBytes: NOTES_MAX_FILE_BYTES, signal })
  } catch (err) {
    mapScopedFsNoteError(err, relPath)
  }
  const parsed = parseNoteMarkdown(read.content, relPath)
  return {
    path: relPath,
    title: parsed.title,
    content: read.content,
    body: parsed.body,
    ...(parsed.rawRecord !== undefined ? { rawRecord: parsed.rawRecord } : {}),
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
): Promise<NoteSaveResult> {
  const relPath = normalizeNoteRelPath(input.path)
  const byteSize = Buffer.byteLength(input.content, 'utf-8')
  if (byteSize > NOTES_MAX_FILE_BYTES) {
    throw new HelmxError(
      'notes_file_too_large',
      `Note content exceeds the ${NOTES_MAX_FILE_BYTES}-byte limit (${byteSize} bytes)`,
      413,
      { path: relPath, size: byteSize, maxBytes: NOTES_MAX_FILE_BYTES },
    )
  }
  const safeContent = deps.redact(input.content)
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
    sha256: written.sha256,
    modifiedAt: Math.round(written.mtimeMs),
    size: written.size,
  }
}

/** Atomically create a brand-new Markdown note at an exact Vault-relative path (`409 conflict` if it already exists). */
export async function createExactPathNoteWithFs(
  fs: ScopedNodeFs,
  rawPath: string,
  content: string,
  deps: { redact: (text: string) => string; signal?: AbortSignal },
): Promise<NoteSaveResult> {
  const relPath = normalizeNoteRelPath(rawPath)
  const byteSize = Buffer.byteLength(content, 'utf-8')
  if (byteSize > NOTES_MAX_FILE_BYTES) {
    throw new HelmxError(
      'notes_file_too_large',
      `Note content exceeds the ${NOTES_MAX_FILE_BYTES}-byte limit (${byteSize} bytes)`,
      413,
      { path: relPath, size: byteSize, maxBytes: NOTES_MAX_FILE_BYTES },
    )
  }
  const safeContent = deps.redact(content)
  let written
  try {
    written = await fs.createExclusive(relPath, safeContent, {
      maxBytes: NOTES_MAX_FILE_BYTES,
      mkdirParents: true,
      signal: deps.signal,
    })
  } catch (err) {
    if (err instanceof HelmxError && err.code === 'already_exists') {
      throw new HelmxError(
        'conflict',
        `Destination note '${relPath}' already exists; skipped to avoid overwriting`,
        409,
        { path: relPath },
      )
    }
    mapScopedFsNoteError(err, relPath)
  }
  return {
    path: relPath,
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
): Promise<NoteReadResult> {
  const byteSize = Buffer.byteLength(options.fullContent, 'utf-8')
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
  const safeContent = deps.redact(options.fullContent)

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
      return {
        path: relPath,
        title: parsed.title,
        content: safeContent,
        body: parsed.body,
        ...(parsed.rawRecord !== undefined ? { rawRecord: parsed.rawRecord } : {}),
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
): Promise<NoteReadResult> {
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
