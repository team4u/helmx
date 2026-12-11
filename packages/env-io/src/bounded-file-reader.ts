/**
 * Shared TOCTOU-safe bounded UTF-8 file reader over any `ExecutionEnv`-shaped environment
 * (consumed by `@helmx/kernel` turn context / scoped skills and `@helmx/plugins` git-diff / workflow).
 *
 * Kept SDK-free (`BoundedFileReaderEnv<TCtx>` structurally matches `@earendil-works/pi-durable/env`'s
 * `ExecutionEnv` for any `@earendil-works/chord/context` `Context`) so `@helmx/env-io` gains zero
 * external runtime dependencies and tree-shakes cleanly out of CLI / node bundles.
 */
import { targetPathShape } from '@helmx/protocol'
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readlinkSync,
  realpathSync,
} from 'node:fs'
import { join, sep } from 'node:path'

const BINARY_PROBE_BYTES = 8192

let cachedUtf8Decoder: TextDecoder | undefined
function getDefaultUtf8Decoder(): TextDecoder {
  return (cachedUtf8Decoder ??= new TextDecoder('utf-8'))
}

export type BoundedFileIoResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code: string; message: string } }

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
  decoder?: TextDecoder
  rejectBinary?: boolean
  /** Invocation context passed to every I/O step (e.g. `BACKGROUND_CONTEXT` or `withAbortSignal(signal, BACKGROUND_CONTEXT)`). */
  context: TCtx
  /** Uncancelled context passed to `reader.close()` in `finally` (defaults to `context`; pass `BACKGROUND_CONTEXT` whenever `context` may abort). */
  closeContext?: TCtx
}

export type BoundedReadFailure =
  | { stage: 'canonical'; code: string; message: string }
  | { stage: 'outside_dir' }
  | { stage: 'open'; code: string; message: string }
  | { stage: 'info'; code: string; message: string }
  | { stage: 'not_regular_file'; fileKind: string }
  | { stage: 'size_exceeded'; size: number; maxBytes: number }
  | { stage: 'binary_file'; size: number }
  | { stage: 'read'; code: string; message: string }
  | { stage: 'read_exceeded'; bytesRead: number; maxBytes: number }
  | { stage: 'after_info'; code: string; message: string }
  | { stage: 'file_changed'; beforeSize: number; afterSize: number; beforeMtime: number; afterMtime: number }
  | { stage: 'size_mismatch'; bytesRead: number; stableSize: number }

export type BoundedFileReadResult =
  | { kind: 'absent' }
  | { kind: 'refused'; failure: BoundedReadFailure }
  | { kind: 'content'; text: string }

/** Directories and missing paths (including EISDIR) count as normal absence; other errors refuse explicitly. */
export function isAbsentFileError(error: { code: string; message: string }): boolean {
  return error.code === 'not_found' || error.code === 'is_directory' || error.message.includes('EISDIR')
}

/** Verify `target` stays lexically within `root` (blocks intermediate symlinks escaping a directory tree). */
export function isPathWithin(target: string, root: string): boolean {
  const shape = targetPathShape(root)
  const normTarget = shape === 'win32' ? target.toLowerCase() : target
  const normRoot = shape === 'win32' ? root.toLowerCase() : root
  const pathSep = shape === 'win32' ? '\\' : '/'
  const prefix = normRoot.endsWith(pathSep) ? normRoot : normRoot + pathSep
  return normTarget === normRoot || normTarget.startsWith(prefix)
}

function hasNullBytePrefix(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.byteLength, BINARY_PROBE_BYTES)
  for (let i = 0; i < limit; i += 1) {
    if (bytes[i] === 0) return true
  }
  return false
}

function openNoFollowFlags(): number {
  let flags = fsConstants.O_RDONLY
  if (process.platform !== 'win32') {
    if (typeof fsConstants.O_NONBLOCK === 'number') flags |= fsConstants.O_NONBLOCK
    if (typeof fsConstants.O_NOFOLLOW === 'number') flags |= fsConstants.O_NOFOLLOW
  }
  return flags
}

/**
 * Post-open local containment verification (`node:local`):
 * checks `realpathSync.native`, segment-by-segment `lstat` (zero intermediate symlinks), `O_NOFOLLOW` +
 * `fstat` `(dev, ino)` & metadata consistency against the opened `BinaryReader`, and Linux `/proc/self/fd`.
 */
function verifyLocalOpenedContainment(
  realPath: string,
  canonicalRoot: string,
  info: { size: number; mtimeMs: number },
): { ok: true } | BoundedFileReadResult {
  try {
    const shape = targetPathShape(canonicalRoot)
    const verifiedRoot = realpathSync.native(canonicalRoot)
    const verifiedFile = realpathSync.native(realPath)
    if (!isPathWithin(verifiedFile, verifiedRoot) || !isPathWithin(realPath, verifiedRoot)) {
      return { kind: 'refused', failure: { stage: 'outside_dir' } }
    }
    const equalPath = (a: string, b: string): boolean =>
      shape === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
    if (equalPath(verifiedFile, verifiedRoot)) {
      return { kind: 'refused', failure: { stage: 'not_regular_file', fileKind: 'directory' } }
    }
    const rootSep = shape === 'win32' ? '\\' : sep
    const rootPrefix = verifiedRoot.endsWith(rootSep) ? verifiedRoot : verifiedRoot + rootSep
    const rel = realPath.slice(rootPrefix.length)
    const segments = rel.split(/[\\/]+/).filter((seg) => seg !== '')
    let cursor = verifiedRoot
    for (const seg of segments) {
      if (seg === '.' || seg === '..') {
        return { kind: 'refused', failure: { stage: 'outside_dir' } }
      }
      cursor = join(cursor, seg)
      if (lstatSync(cursor).isSymbolicLink()) {
        return { kind: 'refused', failure: { stage: 'outside_dir' } }
      }
    }
    if (!equalPath(cursor, verifiedFile)) {
      return { kind: 'refused', failure: { stage: 'outside_dir' } }
    }
    const fd = openSync(verifiedFile, openNoFollowFlags())
    try {
      const fdStat = fstatSync(fd)
      if (!fdStat.isFile()) {
        return { kind: 'refused', failure: { stage: 'not_regular_file', fileKind: 'special' } }
      }
      if (process.platform === 'linux') {
        try {
          const fdLink = readlinkSync(`/proc/self/fd/${fd}`)
          if (fdLink.endsWith(' (deleted)') || !isPathWithin(fdLink, verifiedRoot)) {
            return { kind: 'refused', failure: { stage: 'outside_dir' } }
          }
        } catch {
          // Minimal containers without procfs rely on (dev, ino) + lstat checks below.
        }
      }
      const liveLst = lstatSync(verifiedFile)
      if (liveLst.isSymbolicLink() || liveLst.dev !== fdStat.dev || liveLst.ino !== fdStat.ino) {
        return { kind: 'refused', failure: { stage: 'outside_dir' } }
      }
      if (fdStat.size !== info.size || fdStat.mtimeMs !== info.mtimeMs) {
        return {
          kind: 'refused',
          failure: {
            stage: 'file_changed',
            beforeSize: info.size,
            afterSize: fdStat.size,
            beforeMtime: info.mtimeMs,
            afterMtime: fdStat.mtimeMs,
          },
        }
      }
    } finally {
      closeSync(fd)
    }
    return { ok: true }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { kind: 'absent' }
    }
    if (code === 'ELOOP' || code === 'EXDEV') {
      return { kind: 'refused', failure: { stage: 'outside_dir' } }
    }
    return {
      kind: 'refused',
      failure: { stage: 'open', code: code ?? 'unknown', message: String(error) },
    }
  }
}

/**
 * Bounded TOCTOU-safe UTF-8 read via an `ExecutionEnv`-shaped reader:
 * canonicalPath -> optional canonical withinDir containment check -> openBinaryReader({ noFollow: true }) ->
 * pre-read handle.info + post-open containment check (local realpath/lstat/fstat/fd, remote canonicalPath re-check) ->
 * bounded handle.read(0, maxBytes + 1) -> post-read handle.info consistency.
 */
export async function readFileBounded<TCtx>(
  env: BoundedFileReaderEnv<TCtx>,
  path: string,
  options: ReadFileBoundedOptions<TCtx>,
): Promise<BoundedFileReadResult> {
  const ctx = options.context
  const closeCtx = options.closeContext ?? options.context
  const canonical = await env.canonicalPath(path, ctx)
  if (!canonical.ok) {
    if (isAbsentFileError(canonical.error)) return { kind: 'absent' }
    return { kind: 'refused', failure: { stage: 'canonical', code: canonical.error.code, message: canonical.error.message } }
  }
  const realPath = canonical.value
  let canonicalRoot: string | undefined
  if (options.withinDir !== undefined) {
    const rootCanon = await env.canonicalPath(options.withinDir, ctx)
    if (!rootCanon.ok) {
      if (isAbsentFileError(rootCanon.error)) return { kind: 'absent' }
      return { kind: 'refused', failure: { stage: 'canonical', code: rootCanon.error.code, message: rootCanon.error.message } }
    }
    canonicalRoot = rootCanon.value
    if (!isPathWithin(realPath, canonicalRoot)) {
      return { kind: 'refused', failure: { stage: 'outside_dir' } }
    }
  }

  const openedR = await env.openBinaryReader(realPath, { noFollow: true }, ctx)
  if (!openedR.ok) {
    if (isAbsentFileError(openedR.error)) return { kind: 'absent' }
    return { kind: 'refused', failure: { stage: 'open', code: openedR.error.code, message: openedR.error.message } }
  }
  const reader = openedR.value
  try {
    const infoR = await reader.info(ctx)
    if (!infoR.ok) {
      return { kind: 'refused', failure: { stage: 'info', code: infoR.error.code, message: infoR.error.message } }
    }
    const info = infoR.value
    if (info.kind !== 'file') {
      return { kind: 'refused', failure: { stage: 'not_regular_file', fileKind: info.kind } }
    }
    if (info.size > options.maxBytes) {
      return { kind: 'refused', failure: { stage: 'size_exceeded', size: info.size, maxBytes: options.maxBytes } }
    }
    if (canonicalRoot !== undefined) {
      if (env.id === 'node:local') {
        const localCheck = verifyLocalOpenedContainment(realPath, canonicalRoot, info)
        if ('kind' in localCheck) return localCheck
      } else {
        // Remote node RPC currently exposes no handle-bound fstat/fd path inspection; re-checking canonicalPath
        // on the live target narrows intermediate-symlink swap windows without silent local fallback.
        const postCanon = await env.canonicalPath(path, ctx)
        if (!postCanon.ok) {
          if (isAbsentFileError(postCanon.error)) return { kind: 'absent' }
          return { kind: 'refused', failure: { stage: 'canonical', code: postCanon.error.code, message: postCanon.error.message } }
        }
        if (!isPathWithin(postCanon.value, canonicalRoot) || postCanon.value !== realPath) {
          return { kind: 'refused', failure: { stage: 'outside_dir' } }
        }
      }
    }

    const readR = await reader.read(0, options.maxBytes + 1, ctx)
    if (!readR.ok) {
      return { kind: 'refused', failure: { stage: 'read', code: readR.error.code, message: readR.error.message } }
    }
    const bytes = readR.value
    if (bytes.byteLength > options.maxBytes) {
      return { kind: 'refused', failure: { stage: 'read_exceeded', bytesRead: bytes.byteLength, maxBytes: options.maxBytes } }
    }

    const afterR = await reader.info(ctx)
    if (!afterR.ok) {
      return { kind: 'refused', failure: { stage: 'after_info', code: afterR.error.code, message: afterR.error.message } }
    }
    const after = afterR.value
    if (after.size !== info.size || after.mtimeMs !== info.mtimeMs) {
      return {
        kind: 'refused',
        failure: {
          stage: 'file_changed',
          beforeSize: info.size,
          afterSize: after.size,
          beforeMtime: info.mtimeMs,
          afterMtime: after.mtimeMs,
        },
      }
    }
    if (bytes.byteLength !== after.size) {
      return { kind: 'refused', failure: { stage: 'size_mismatch', bytesRead: bytes.byteLength, stableSize: after.size } }
    }
    if (options.rejectBinary === true && hasNullBytePrefix(bytes)) {
      return { kind: 'refused', failure: { stage: 'binary_file', size: bytes.byteLength } }
    }
    const decoder = options.decoder ?? getDefaultUtf8Decoder()
    return { kind: 'content', text: decoder.decode(bytes) }
  } finally {
    await reader.close(closeCtx)
  }
}
