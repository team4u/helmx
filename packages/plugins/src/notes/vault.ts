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
import { HelmxError } from '@helmx/protocol'
import {
  NOTES_MAX_FILE_BYTES,
  NOTES_MAX_SCAN_FILES,
  NOTES_RECENT_LIMIT,
  type NoteDeleteResult,
  type NoteReadResult,
  type NoteSaveResult,
  type NotesIndexResult,
  type NoteSummary,
  type NoteTagCount,
  type NoteTreeNode,
} from './contracts.js'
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

async function resolveVaultRealRoot(vaultDir: string): Promise<string | undefined> {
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
async function resolveWritableVaultFile(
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

function captureSortTimestamp(note: NoteSummary): number {
  if (note.capturedAt !== undefined) {
    const parsed = Date.parse(note.capturedAt)
    if (Number.isFinite(parsed)) return parsed
  }
  return note.modifiedAt
}

function buildDocTree(docNotes: readonly NoteSummary[]): NoteTreeNode[] {
  interface MutableDir {
    name: string
    path: string
    dirs: Map<string, MutableDir>
    files: NoteTreeNode[]
  }

  const root: MutableDir = { name: '', path: '', dirs: new Map(), files: [] }

  for (const note of docNotes) {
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
    captures: [],
    tree: [],
    recent: [],
    tags: [],
    allNotes: [],
  }
  if (signal?.aborted) return empty

  const vaultReal = await resolveVaultRealRoot(vaultDir)
  if (vaultReal === undefined) return empty

  const visitedDirs = new Set<string>([vaultReal])
  const allNotes: ScannedNoteRecord[] = []

  const walk = async (absDir: string, relPrefix: string): Promise<void> => {
    if (signal?.aborted || allNotes.length >= NOTES_MAX_SCAN_FILES) return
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
      if (signal?.aborted || allNotes.length >= NOTES_MAX_SCAN_FILES) return
      if (entry.name.startsWith('.')) continue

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
          if (visitedDirs.has(targetReal)) continue
          visitedDirs.add(targetReal)
        }
      }

      if (isDir) {
        await walk(entryAbs, entryRel)
        continue
      }

      if (!isFile || !/\.md$/i.test(entry.name)) continue

      let info
      try {
        info = await stat(entryAbs)
      } catch {
        continue
      }
      if (!info.isFile() || info.size > NOTES_MAX_FILE_BYTES) continue

      let rawText: string
      try {
        rawText = await readFile(entryAbs, 'utf-8')
      } catch {
        continue
      }

      const parsed = parseNoteMarkdown(rawText, entryRel)
      const isCapture = entryRel.startsWith('inbox/')
      const slashIdx = entryRel.lastIndexOf('/')
      const folder = slashIdx === -1 ? '' : entryRel.slice(0, slashIdx)

      allNotes.push({
        path: entryRel,
        title: parsed.title,
        excerpt: parsed.excerpt,
        tags: parsed.tags,
        ...(parsed.capturedAt !== undefined ? { capturedAt: parsed.capturedAt } : {}),
        modifiedAt: Math.round(info.mtimeMs),
        size: info.size,
        isCapture,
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
    }
  }

  await walk(vaultReal, '')
  if (signal?.aborted) return empty

  const toSummary = (item: ScannedNoteRecord): NoteSummary => ({
    path: item.path,
    title: item.title,
    excerpt: item.excerpt,
    tags: item.tags,
    ...(item.capturedAt !== undefined ? { capturedAt: item.capturedAt } : {}),
    modifiedAt: item.modifiedAt,
    size: item.size,
    isCapture: item.isCapture,
    folder: item.folder,
  })

  const captures = allNotes
    .filter((item) => item.isCapture)
    .map(toSummary)
    .sort((a, b) => {
      const tsDiff = captureSortTimestamp(b) - captureSortTimestamp(a)
      if (tsDiff !== 0) return tsDiff
      if (b.modifiedAt !== a.modifiedAt) return b.modifiedAt - a.modifiedAt
      return b.path.localeCompare(a.path)
    })

  const docNotes = allNotes.filter((item) => !item.isCapture).map(toSummary)
  const tree = buildDocTree(docNotes)

  const recent = allNotes
    .map(toSummary)
    .sort((a, b) => {
      if (b.modifiedAt !== a.modifiedAt) return b.modifiedAt - a.modifiedAt
      return a.path.localeCompare(b.path)
    })
    .slice(0, NOTES_RECENT_LIMIT)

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
    captures,
    tree,
    recent,
    tags,
    allNotes,
  }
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

  const { relPath, absPath } = await resolveWritableVaultFile(vaultDir, input.path)

  return deps.withFileLock(absPath, async () => {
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
  })
}

export interface DeleteVaultNoteDeps {
  withFileLock<T>(filePath: string, fn: () => Promise<T>): Promise<T>
}

/** Safely delete a single Markdown note inside the Vault under `withFileLock`. */
export async function deleteVaultNote(
  vaultDir: string,
  rawPath: string,
  deps: DeleteVaultNoteDeps,
): Promise<NoteDeleteResult> {
  const { relPath, absPath } = await resolveExistingVaultFile(vaultDir, rawPath, {
    rejectSymlinkLeaf: true,
  })

  return deps.withFileLock(absPath, async () => {
    const verified = await resolveExistingVaultFile(vaultDir, relPath, {
      rejectSymlinkLeaf: true,
    })
    await unlink(verified.absPath)
    return { path: relPath, deleted: true }
  })
}
