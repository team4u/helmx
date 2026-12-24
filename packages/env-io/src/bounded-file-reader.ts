/**
 * TOCTOU-safe bounded UTF-8 file reader over any `ExecutionEnv`-shaped environment (SDK-free).
 */
import { targetPathShape, type BoundedFileReadResult, type BoundedReadFailure, type ScopedFileReadOptions } from '@helmx/protocol'
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readSync, readlinkSync, realpathSync } from 'node:fs'
import { join, sep } from 'node:path'

const BINARY_PROBE_BYTES = 8192
const containsNullByte = (bytes: Uint8Array): boolean => bytes.subarray(0, BINARY_PROBE_BYTES).includes(0)
let cachedUtf8Decoder: TextDecoder | undefined

export type BoundedFileIoResult<T> = { ok: true; value: T } | { ok: false; error: { code: string; message: string } }

export interface BoundedFileInfo {
  kind: string
  size: number
  mtimeMs: number
}

export interface BoundedBinaryReader<TCtx> {
  info(context: TCtx): Promise<BoundedFileIoResult<BoundedFileInfo>>
  read(offset: number, length: number, context: TCtx): Promise<BoundedFileIoResult<Uint8Array>>
  close(context: TCtx): Promise<void>
}

export interface BoundedFileReaderEnv<TCtx> {
  readonly id: string
  readScopedFile?(path: string, options: ScopedFileReadOptions, context: TCtx): Promise<BoundedFileIoResult<BoundedFileReadResult>>
  canonicalPath(path: string, context: TCtx): Promise<BoundedFileIoResult<string>>
  openBinaryReader(
    path: string,
    options: { noFollow?: boolean } | undefined,
    context: TCtx,
  ): Promise<BoundedFileIoResult<BoundedBinaryReader<TCtx>>>
}

export interface ReadFileBoundedOptions<TCtx> {
  maxBytes: number
  withinDir?: string
  /** Require the previously resolved directory to still be canonical. */
  requireCanonicalRoot?: boolean
  rejectSymlinks?: boolean
  decoder?: TextDecoder
  rejectBinary?: boolean
  context: TCtx
  closeContext?: TCtx
}

export type { BoundedFileReadResult, BoundedReadFailure } from '@helmx/protocol'

export const isAbsentFileError = (error: { code: string; message: string }): boolean =>
  error.code === 'not_found' || error.code === 'is_directory' || error.message.includes('EISDIR')

/** Verify `target` stays lexically within `root`. */
export function isPathWithin(target: string, root: string): boolean {
  const shape = targetPathShape(root)
  const normTarget = shape === 'win32' ? target.toLowerCase() : target
  const normRoot = shape === 'win32' ? root.toLowerCase() : root
  const pathSep = shape === 'win32' ? '\\' : '/'
  const prefix = normRoot.endsWith(pathSep) ? normRoot : normRoot + pathSep
  return normTarget === normRoot || normTarget.startsWith(prefix)
}

const refused = (failure: BoundedReadFailure): BoundedFileReadResult => ({ kind: 'refused', failure })

function openNoFollowFlags(): number {
  let flags = fsConstants.O_RDONLY
  if (process.platform !== 'win32') {
    if (typeof fsConstants.O_NONBLOCK === 'number') flags |= fsConstants.O_NONBLOCK
    if (typeof fsConstants.O_NOFOLLOW === 'number') flags |= fsConstants.O_NOFOLLOW
  }
  return flags
}

export function sameCanonicalPath(a: string, b: string): boolean {
  return isPathWithin(a, b) && isPathWithin(b, a)
}

function verifyLocalOpenedContainment(
  realPath: string,
  canonicalRoot: string,
  info: { size: number; mtimeMs: number },
): { ok: true } | BoundedFileReadResult {
  try {
    const shape = targetPathShape(canonicalRoot)
    const verifiedRoot = realpathSync.native(canonicalRoot)
    const verifiedFile = realpathSync.native(realPath)
    if (!sameCanonicalPath(verifiedRoot, canonicalRoot) || !isPathWithin(verifiedFile, verifiedRoot) || !isPathWithin(realPath, verifiedRoot)) return refused({ stage: 'outside_dir' })
    const eq = (a: string, b: string) => (shape === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b)
    if (eq(verifiedFile, verifiedRoot)) return refused({ stage: 'not_regular_file', fileKind: 'directory' })
    const rootSep = shape === 'win32' ? '\\' : sep
    const rootPrefix = verifiedRoot.endsWith(rootSep) ? verifiedRoot : verifiedRoot + rootSep
    let cursor = verifiedRoot
    for (const seg of realPath.slice(rootPrefix.length).split(/[\\/]+/).filter(Boolean)) {
      if (seg === '.' || seg === '..') return refused({ stage: 'outside_dir' })
      cursor = join(cursor, seg)
      if (lstatSync(cursor).isSymbolicLink()) return refused({ stage: 'outside_dir' })
    }
    if (!eq(cursor, verifiedFile)) return refused({ stage: 'outside_dir' })
    const fd = openSync(verifiedFile, openNoFollowFlags())
    try {
      const fdStat = fstatSync(fd)
      if (!fdStat.isFile()) return refused({ stage: 'not_regular_file', fileKind: 'special' })
      if (process.platform === 'linux') {
        try {
          const fdLink = readlinkSync(`/proc/self/fd/${fd}`)
          if (fdLink.endsWith(' (deleted)') || !isPathWithin(fdLink, verifiedRoot)) return refused({ stage: 'outside_dir' })
        } catch { /* minimal container without procfs */ }
      }
      const liveLst = lstatSync(verifiedFile)
      if (liveLst.isSymbolicLink() || liveLst.dev !== fdStat.dev || liveLst.ino !== fdStat.ino) return refused({ stage: 'outside_dir' })
      if (fdStat.size !== info.size || fdStat.mtimeMs !== info.mtimeMs) {
        return refused({
          stage: 'file_changed', beforeSize: info.size, afterSize: fdStat.size,
          beforeMtime: info.mtimeMs, afterMtime: fdStat.mtimeMs,
        })
      }
    } finally {
      closeSync(fd)
    }
    return { ok: true }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'absent' }
    if (code === 'ELOOP' || code === 'EXDEV') return refused({ stage: 'outside_dir' })
    return refused({ stage: 'open', code: code ?? 'unknown', message: String(error) })
  }
}

/** Read the verified descriptor when the caller already runs on the target filesystem. */
export function readLocalFileBounded(path: string, root: string, maxBytes: number, rejectSymlinks = false): BoundedFileReadResult {
  return readLocalScopedFile(path, { withinDir: root, maxBytes, rejectSymlinks, requireCanonicalRoot: true })
}

export function readLocalScopedFile(path: string, options: ScopedFileReadOptions, decoder?: TextDecoder): BoundedFileReadResult {
  const { withinDir, maxBytes, rejectSymlinks, requireCanonicalRoot, rejectBinary } = options
  try {
    const root = realpathSync.native(withinDir)
    const real = realpathSync.native(path)
    if ((requireCanonicalRoot && !sameCanonicalPath(root, withinDir)) || !isPathWithin(real, root) || (rejectSymlinks && !sameCanonicalPath(path, real))) return refused({ stage: 'outside_dir' })
    const fd = openSync(real, openNoFollowFlags())
    try {
      const opened = fstatSync(fd)
      if (!opened.isFile()) return refused({ stage: 'not_regular_file', fileKind: opened.isDirectory() ? 'directory' : 'special' })
      if (opened.size > maxBytes) return refused({ stage: 'size_exceeded', size: opened.size, maxBytes })
      const verify = (): boolean => {
        if (!sameCanonicalPath(realpathSync.native(root), root) || !sameCanonicalPath(realpathSync.native(real), real)) return false
        const live = lstatSync(real)
        if (live.isSymbolicLink() || live.dev !== opened.dev || live.ino !== opened.ino) return false
        if (process.platform === 'linux') {
          try { return sameCanonicalPath(readlinkSync(`/proc/self/fd/${fd}`), real) } catch { /* procfs may be unavailable */ }
        }
        return true
      }
      if (!verify()) return refused({ stage: 'outside_dir' })
      const buffer = Buffer.allocUnsafe(opened.size + 1)
      let bytes = 0
      while (bytes < buffer.length) {
        const count = readSync(fd, buffer, bytes, buffer.length - bytes, bytes)
        if (count === 0) break
        bytes += count
      }
      const after = fstatSync(fd)
      if (!verify()) return refused({ stage: 'outside_dir' })
      if (opened.size !== after.size || opened.mtimeMs !== after.mtimeMs || opened.ctimeMs !== after.ctimeMs) {
        return refused({ stage: 'file_changed', beforeSize: opened.size, afterSize: after.size, beforeMtime: opened.mtimeMs, afterMtime: after.mtimeMs })
      }
      if (bytes !== opened.size) return refused({ stage: 'size_mismatch', bytesRead: bytes, stableSize: opened.size })
      if (rejectBinary && containsNullByte(buffer.subarray(0, bytes))) return refused({ stage: 'binary_file', size: bytes })
      return { kind: 'content', text: decoder === undefined ? buffer.toString('utf8', 0, bytes) : decoder.decode(buffer.subarray(0, bytes)) }
    } finally { closeSync(fd) }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'absent' }
    return refused({ stage: 'open', code: code ?? 'unknown', message: String(error) })
  }
}

/** Bounded TOCTOU-safe UTF-8 file read with optional canonical `withinDir` containment. */
export async function readFileBounded<TCtx>(
  env: BoundedFileReaderEnv<TCtx>,
  path: string,
  options: ReadFileBoundedOptions<TCtx>,
): Promise<BoundedFileReadResult> {
  const ctx = options.context
  const closeCtx = options.closeContext ?? ctx
  const mapAbsentOrRefuse = (stage: 'canonical' | 'open', error: { code: string; message: string }): BoundedFileReadResult =>
    isAbsentFileError(error) ? { kind: 'absent' } : refused({ stage, code: error.code, message: error.message })

  if (options.withinDir !== undefined && env.readScopedFile !== undefined) {
    const { withinDir, maxBytes, requireCanonicalRoot, rejectSymlinks, rejectBinary } = options
    const result = await env.readScopedFile(path, {
      withinDir, maxBytes,
      ...(requireCanonicalRoot !== undefined ? { requireCanonicalRoot } : {}),
      ...(rejectSymlinks !== undefined ? { rejectSymlinks } : {}),
      ...(rejectBinary !== undefined ? { rejectBinary } : {}),
    }, ctx)
    return result.ok ? result.value : mapAbsentOrRefuse('open', result.error)
  }

  const canonical = await env.canonicalPath(path, ctx)
  if (!canonical.ok) return mapAbsentOrRefuse('canonical', canonical.error)
  const realPath = canonical.value
  if (options.rejectSymlinks === true && !sameCanonicalPath(realPath, path)) return refused({ stage: 'outside_dir' })

  let canonicalRoot: string | undefined
  if (options.withinDir !== undefined) {
    const rootCanon = await env.canonicalPath(options.withinDir, ctx)
    if (!rootCanon.ok) return mapAbsentOrRefuse('canonical', rootCanon.error)
    canonicalRoot = rootCanon.value
    if (options.requireCanonicalRoot === true && !sameCanonicalPath(canonicalRoot, options.withinDir)) return refused({ stage: 'outside_dir' })
    if (!isPathWithin(realPath, canonicalRoot)) return refused({ stage: 'outside_dir' })
  }

  const openedR = await env.openBinaryReader(realPath, { noFollow: true }, ctx)
  if (!openedR.ok) return mapAbsentOrRefuse('open', openedR.error)
  const reader = openedR.value
  try {
    const infoR = await reader.info(ctx)
    if (!infoR.ok) return refused({ stage: 'info', code: infoR.error.code, message: infoR.error.message })
    const info = infoR.value
    if (info.kind !== 'file') return refused({ stage: 'not_regular_file', fileKind: info.kind })
    if (info.size > options.maxBytes) return refused({ stage: 'size_exceeded', size: info.size, maxBytes: options.maxBytes })
    if (canonicalRoot !== undefined) {
      if (env.id === 'node:local') {
        const localCheck = verifyLocalOpenedContainment(realPath, canonicalRoot, info)
        if ('kind' in localCheck) return localCheck
      } else {
        const postCanon = await env.canonicalPath(path, ctx)
        if (!postCanon.ok) return mapAbsentOrRefuse('canonical', postCanon.error)
        if (!sameCanonicalPath(postCanon.value, realPath)) return refused({ stage: 'outside_dir' })
      }
    }

    const readR = await reader.read(0, options.maxBytes + 1, ctx)
    if (!readR.ok) return refused({ stage: 'read', code: readR.error.code, message: readR.error.message })
    const bytes = readR.value
    if (bytes.byteLength > options.maxBytes) return refused({ stage: 'read_exceeded', bytesRead: bytes.byteLength, maxBytes: options.maxBytes })

    const afterR = await reader.info(ctx)
    if (!afterR.ok) return refused({ stage: 'after_info', code: afterR.error.code, message: afterR.error.message })
    const after = afterR.value
    if (after.size !== info.size || after.mtimeMs !== info.mtimeMs) {
      return refused({
        stage: 'file_changed', beforeSize: info.size, afterSize: after.size,
        beforeMtime: info.mtimeMs, afterMtime: after.mtimeMs,
      })
    }
    if (bytes.byteLength !== after.size) return refused({ stage: 'size_mismatch', bytesRead: bytes.byteLength, stableSize: after.size })
    if (options.rejectBinary === true && containsNullByte(bytes)) return refused({ stage: 'binary_file', size: bytes.byteLength })
    if (canonicalRoot !== undefined && options.requireCanonicalRoot === true) {
      // Verify the opened coordinate again before returning data from a previously authorized directory.
      const post = await env.canonicalPath(realPath, ctx)
      if (!post.ok) return mapAbsentOrRefuse('canonical', post.error)
      if (!sameCanonicalPath(post.value, realPath)) return refused({ stage: 'outside_dir' })
    }
    const decoder = options.decoder ?? (cachedUtf8Decoder ??= new TextDecoder('utf-8'))
    return { kind: 'content', text: decoder.decode(bytes) }
  } finally {
    await reader.close(closeCtx)
  }
}
