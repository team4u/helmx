/**
 * Strict UTF-8 file snapshots plus the unified execution environment adapter for `write`/`edit`: wraps a single
 * `ExecutionEnv` (the `@helmx/envfabric` substrate for local or remote nodes) with `@helmx/envfabric`'s unified
 * `file-mutation-queue` canonical lock (shared with `ScopedNodeFs` and `withTargetLock`) and pre-write byte
 * verification. `read editable` shares the same snapshot reader so its revision covers exactly what `edit` matches.
 */
import type { Context } from '@earendil-works/chord/context'
import type { ExecutionEnv } from '@earendil-works/pi-durable/env'
import { targetPathShape, type TargetPlatform } from '@helmx/protocol'
import { envWithFileMutationQueue } from '@helmx/envfabric'
import { nodePathForShape, resolveTargetPath } from './target-path.js'

/** Canonical probe result shape (aligned with `ExecutionEnv.canonicalPath` `Result`). */
type CanonicalProbeResult =
  | { ok: true; value: string }
  | { ok: false; error: { code: string; message: string } }

/** Strict decoding refused the file's bytes (binary or non-UTF-8); `path` is the file that was read. */
export class InvalidUtf8FileError extends Error {
  constructor(readonly path: string) {
    super(`invalid UTF-8 bytes in ${path}; binary or non-UTF-8 files are not supported`)
  }
}

/** Strict UTF-8 decoder: rejects invalid byte sequences instead of producing U+FFFD, while preserving leading BOM. */
function decodeStrictUtf8(bytes: Uint8Array, path: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw new InvalidUtf8FileError(path)
  }
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false
  return Buffer.compare(a, b) === 0
}

export interface FileSnapshot {
  text: string
  bytes?: Uint8Array
}

/**
 * Unified writable execution environment for `write`/`edit`: node-agnostic single template.
 * Unwraps `Result` inside and throws on failure; outer template catches and returns redacted `*_failed` text.
 */
export interface WritableFileEnv {
  /** Canonical probe: resolves existing files (and symlinks) to their canonical paths (so symlink writes align with
   *  their target in mutex queues); falls back to lexical absolute path when missing. */
  canonicalProbe(path: string, context: Context): Promise<CanonicalProbeResult>
  /** Read raw snapshot and decode with strict UTF-8 validation (`fatal: true`). */
  readFileSnapshot(path: string, context: Context): Promise<FileSnapshot>
  /** Verify target file bytes/text on disk still match the pre-edit snapshot right before atomic replacement. */
  verifySnapshotUnchanged(path: string, snapshot: FileSnapshot, context: Context): Promise<void>
  /** Atomically write full UTF-8 text (`temp -> fsync -> rename`, preserving existing permissions / umask for new files, following symlinks). */
  writeFile(path: string, content: string, context: Context): Promise<void>
  /** Recursively ensure parent directory exists. */
  ensureDir(path: string, context: Context): Promise<void>
  /** Read-modify-write mutex window (unified canonical namespace shared with `ScopedNodeFs` and `withTargetLock`; see `@helmx/envfabric` `file-mutation-queue.ts`). */
  withMutationQueue<T>(path: string, fn: () => Promise<T>, context: Context): Promise<T>
}

/**
 * One complete strict UTF-8 snapshot of `path` (the bytes `edit` matches against and `read editable` numbers):
 * raw text with BOM and original line breaks intact, decoded with `fatal: true` so binary or non-UTF-8 content is
 * refused instead of silently replaced by U+FFFD. Prefers `readBinaryFile` so the bytes can be re-verified before a
 * write; falls back to `readTextFile` on environments without it.
 */
export async function readStrictFileSnapshot(env: ExecutionEnv, path: string, context: Context): Promise<FileSnapshot> {
  if (typeof env.readBinaryFile === 'function') {
    const result = await env.readBinaryFile(path, context)
    if (!result.ok) throw new Error(result.error.message)
    return { text: decodeStrictUtf8(result.value, path), bytes: result.value }
  }
  const result = await env.readTextFile(path, context)
  if (!result.ok) throw new Error(result.error.message)
  return { text: result.value }
}

/** Unified `write`/`edit` adapter over `ExecutionEnv`: unwraps `Result` and serializes via `envWithFileMutationQueue`. */
export function createWritableFileEnv(env: ExecutionEnv): WritableFileEnv {
  return {
    canonicalProbe: (path, context) => env.canonicalPath(path, context),
    readFileSnapshot: (path, context) => readStrictFileSnapshot(env, path, context),
    verifySnapshotUnchanged: async (path, snapshot, context) => {
      if (snapshot.bytes !== undefined && typeof env.readBinaryFile === 'function') {
        const result = await env.readBinaryFile(path, context)
        if (!result.ok) throw new Error(result.error.message)
        if (!bytesEqual(snapshot.bytes, result.value)) {
          throw new Error(`file changed concurrently during edit (${path}); refusing to overwrite external modifications`)
        }
        return
      }
      const result = await env.readTextFile(path, context)
      if (!result.ok) throw new Error(result.error.message)
      if (result.value !== snapshot.text) {
        throw new Error(`file changed concurrently during edit (${path}); refusing to overwrite external modifications`)
      }
    },
    writeFile: async (path, content, context) => {
      const result = await env.writeFile(path, content, context)
      if (!result.ok) throw new Error(result.error.message)
    },
    ensureDir: async (path, context) => {
      const result = await env.createDir(path, { recursive: true }, context)
      if (!result.ok) throw new Error(result.error.message)
    },
    withMutationQueue: (path, fn, context) => envWithFileMutationQueue(env, path, fn, context),
  }
}

/**
 * Resolve writable target path: `cwd` (`base`) acts only as base for relative paths; absolute paths and `../`
 * traversals are permitted (same boundary as `bash`, enforced by OS permissions). Lexical resolution follows
 * target path shape (`posix`/`win32`, never Hub host default), rejecting Windows drive-relative paths (`C:rel`).
 * Existing targets resolve via `canonicalPath`/`realpath` so symlink writes target the real file and align with
 * `@helmx/envfabric` `file-mutation-queue` canonical keys; missing targets (including dangling symlinks — `writeFile` creates the
 * symlink target, matching bash redirection) fall back to lexical absolute path; real permission errors surface
 * on subsequent `mkdir`/`writeFile`.
 */
export async function resolveWritableTarget(
  probe: (path: string, context: Context) => Promise<CanonicalProbeResult>,
  raw: string,
  base: string,
  platform: TargetPlatform | undefined,
  context: Context,
): Promise<{ ok: true; abs: string } | { ok: false; message: string }> {
  const resolvedR = resolveTargetPath(raw, base, platform)
  if (!resolvedR.ok) return { ok: false, message: `invalid_path: ${resolvedR.reason}` }
  const absolute = resolvedR.abs
  const targetRealR = await probe(absolute, context)
  if (targetRealR.ok) return { ok: true, abs: targetRealR.value }
  return { ok: true, abs: absolute }
}

/** `dirname` using the path shape's rules (`win32` backslash separators). */
export function dirnameForShape(abs: string): string {
  return nodePathForShape(targetPathShape(abs)).dirname(abs)
}

/** `basename` using the path shape's rules. */
export function basenameForShape(abs: string): string {
  return nodePathForShape(targetPathShape(abs)).basename(abs)
}
