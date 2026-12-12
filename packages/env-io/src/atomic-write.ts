/**
 * Atomic file writes: the single implementation every workspace package shares (Hub, kernel,
 * platform services, node daemon, CLI, envfabric, plugin-build).
 *
 * Semantics:
 * - sibling temp file `.<uuid>.tmp` in the target directory (same filesystem => rename is atomic,
 *   unique names prevent concurrent writer collisions);
 * - `0600` by default (`mode` option overrides) so credentials and secrets never leak permissions
 *   via temp files; rename carries the temp inode's mode to the final target;
 * - data is flushed and `fsync`ed before rename, so a crash mid-write never leaves a half-written
 *   target behind (the old target stays intact until the atomic flip);
 * - the requested mode is additionally forced via explicit `chmod` on the temp (POSIX only), so no
 *   process umask can weaken it — Windows ACLs do not map POSIX bits, where chmod is meaningless;
 * - rename retries transient lock errors with bounded exponential backoff (see below).
 *
 * Retryable rename codes — retried on every platform, bounded by `RENAME_BUSY_TOTAL_MS`; on
 * exhaustion the original error (errno `code` intact) is rethrown with retry diagnostics appended,
 * never silently downgraded:
 * - `EPERM`: Windows returns EPERM when renaming over a file held open without FILE_SHARE_DELETE
 *   (antivirus, search indexer, concurrent reader); POSIX only yields it for real faults, where the
 *   bounded retry merely delays the same honest error;
 * - `EACCES`: Windows share violations may also surface as EACCES for the same handle-lock reason;
 *   on POSIX it is normally a genuine permission fault and fails after the bounded window instead;
 * - `EBUSY`: Linux/BSD filesystems in active use (FUSE, some network/overlay mounts) can reject
 *   renames with EBUSY transiently; Windows maps certain share violations to it as well.
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { classifyFileIoError, type DirScanResult } from './dir-scan.js'

/** Bounded backoff parameters when the target rename hits transient file locks (concurrent readers / AV / indexer). */
export const RENAME_BUSY_TOTAL_MS = 1_500
export const RENAME_BUSY_INITIAL_POLL_MS = 5
export const RENAME_BUSY_MAX_POLL_MS = 50

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])

/** Configurable backoff parameters for transient target-rename lock retries. */
export interface RenameRetryOptions {
  /** Maximum total retry duration in milliseconds (default `RENAME_BUSY_TOTAL_MS = 1500`). */
  totalMs?: number
  /** Initial backoff delay in milliseconds before doubling (default `RENAME_BUSY_INITIAL_POLL_MS = 5`). */
  initialPollMs?: number
  /** Maximum per-attempt backoff delay in milliseconds (default `RENAME_BUSY_MAX_POLL_MS = 50`). */
  maxPollMs?: number
}

/** Options shared by every atomic write entry point. */
export interface AtomicWriteOptions {
  /**
   * Permission bits forced on the final target (default `0600`), or `'preserve'` to keep an existing
   * target's POSIX mode (`stat.mode & 0o7777`) and use default umask (`0o666`) for new files;
   * POSIX only, ignored on Windows.
   */
  mode?: number | 'preserve'
  /**
   * When true, resolve symlink chains (including dangling symlinks) before creating the sibling temp
   * file so atomic replacement updates the symlink's target rather than replacing the symlink itself.
   */
  followSymlinks?: boolean
  /** Optional cancellation signal checked before opening and before the final atomic rename. */
  signal?: AbortSignal
  /**
   * Final-commit guard: synchronous, invoked immediately before every rename attempt that would flip the temp
   * file into the target (including each transient-lock retry), i.e. after all write/fsync/chmod awaits. Throwing
   * aborts the write: the target stays untouched and the temp file is removed. This is the only checkpoint at
   * which a caller can still veto the irreversible commit — a host that turned non-writable while the write
   * awaited can never land bytes.
   */
  beforeRename?: () => void
  /** Optional backoff overrides for transient target-rename lock retries. */
  retry?: RenameRetryOptions
}

function isTransientRenameLock(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  return typeof code === 'string' && RETRYABLE_RENAME_CODES.has(code)
}

/** Appends retry diagnostics to the thrown error so transient locks stay distinguishable from permission faults. */
function annotateRetryExhaustion(err: unknown, retries: number, startedAt: number): void {
  if (retries > 0 && err instanceof Error) {
    const elapsed = Date.now() - startedAt
    try {
      err.message = `${err.message} (rename target transiently locked; still failed after ${retries} retries / ${elapsed}ms)`
    } catch {
      /* preserve original error if message is read-only */
    }
  }
}

/**
 * Atomic rename replacement with bounded exponential backoff (5 -> 50ms, ~1.5s total) for transient
 * target locks, preserving the original `ErrnoException` (`code` intact) when exhausted.
 * `beforeRename` runs synchronously right before every attempt (see `AtomicWriteOptions.beforeRename`);
 * its error propagates as-is (never retried, never treated as a rename failure).
 * Exported for sibling-primitive consumers (e.g. kernel `copyFilePrivate`).
 */
export async function renameAtomically(
  tmp: string,
  targetPath: string,
  retry?: RenameRetryOptions,
  beforeRename?: () => void,
): Promise<void> {
  const totalMs = Math.max(0, retry?.totalMs ?? RENAME_BUSY_TOTAL_MS)
  const initialPollMs = Math.max(1, retry?.initialPollMs ?? RENAME_BUSY_INITIAL_POLL_MS)
  const maxPollMs = Math.max(initialPollMs, retry?.maxPollMs ?? RENAME_BUSY_MAX_POLL_MS)
  const startedAt = Date.now()
  const deadline = startedAt + totalMs
  let retries = 0
  for (;;) {
    beforeRename?.()
    try {
      await fsp.rename(tmp, targetPath)
      return
    } catch (err) {
      if (!isTransientRenameLock(err) || Date.now() >= deadline) {
        annotateRetryExhaustion(err, retries, startedAt)
        throw err
      }
      const delayMs = Math.min(maxPollMs, initialPollMs * 2 ** retries)
      retries += 1
      await new Promise((resolve) => setTimeout(resolve, delayMs))
    }
  }
}

function sleepSyncMs(ms: number): void {
  // `Atomics.wait` is the only true synchronous sleep in JavaScript: it parks the current thread
  // without yielding to the event loop, which is exactly what the sync hot path (plugin-build client
  // compiler artifact writes) needs between rename retries. Unlike browsers, Node.js permits it on
  // the main thread; the park is bounded by RENAME_BUSY_TOTAL_MS and only ever entered on transient
  // rename contention, so the block is short, rare, and self-terminating.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** Sync twin of `renameAtomically` for callers that cannot await (compiler hot path). */
function renameAtomicallySync(tmp: string, targetPath: string, retry?: RenameRetryOptions, beforeRename?: () => void): void {
  const totalMs = Math.max(0, retry?.totalMs ?? RENAME_BUSY_TOTAL_MS)
  const initialPollMs = Math.max(1, retry?.initialPollMs ?? RENAME_BUSY_INITIAL_POLL_MS)
  const maxPollMs = Math.max(initialPollMs, retry?.maxPollMs ?? RENAME_BUSY_MAX_POLL_MS)
  const startedAt = Date.now()
  const deadline = startedAt + totalMs
  let retries = 0
  for (;;) {
    beforeRename?.()
    try {
      fs.renameSync(tmp, targetPath)
      return
    } catch (err) {
      if (!isTransientRenameLock(err) || Date.now() >= deadline) {
        annotateRetryExhaustion(err, retries, startedAt)
        throw err
      }
      const delayMs = Math.min(maxPollMs, initialPollMs * 2 ** retries)
      retries += 1
      sleepSyncMs(delayMs)
    }
  }
}

const MAX_SYMLINK_HOPS = 40

function makeErrnoError(code: string, message: string, path?: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code, ...(path === undefined ? {} : { path }) })
}

function makeAbortError(): Error {
  return Object.assign(new Error('The operation was aborted'), { code: 'ABORT_ERR', name: 'AbortError' })
}

function isEnoent(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
}

async function canonicalizeExistingPrefix(targetPath: string): Promise<string> {
  try {
    return await fsp.realpath(targetPath)
  } catch (err) {
    if (!isEnoent(err)) throw err
    const parent = dirname(targetPath)
    if (parent === targetPath) return targetPath
    return join(await canonicalizeExistingPrefix(parent), basename(targetPath))
  }
}

function canonicalizeExistingPrefixSync(targetPath: string): string {
  try {
    return fs.realpathSync(targetPath)
  } catch (err) {
    if (!isEnoent(err)) throw err
    const parent = dirname(targetPath)
    if (parent === targetPath) return targetPath
    return join(canonicalizeExistingPrefixSync(parent), basename(targetPath))
  }
}

async function resolveAtomicTarget(path: string, followSymlinks: boolean): Promise<string> {
  if (!followSymlinks) return path
  let current = path
  for (let hop = 0; ; hop += 1) {
    const candidate = await canonicalizeExistingPrefix(current)
    let st: fs.Stats
    try {
      st = await fsp.lstat(candidate)
    } catch (err) {
      if (isEnoent(err)) return candidate
      throw err
    }
    if (!st.isSymbolicLink()) return candidate
    if (hop >= MAX_SYMLINK_HOPS) {
      throw makeErrnoError('ELOOP', `ELOOP: too many symbolic links encountered, open '${path}'`, path)
    }
    const linkTarget = await fsp.readlink(candidate)
    current = resolve(dirname(candidate), linkTarget)
  }
}

function resolveAtomicTargetSync(path: string, followSymlinks: boolean): string {
  if (!followSymlinks) return path
  let current = path
  for (let hop = 0; ; hop += 1) {
    const candidate = canonicalizeExistingPrefixSync(current)
    let st: fs.Stats
    try {
      st = fs.lstatSync(candidate)
    } catch (err) {
      if (isEnoent(err)) return candidate
      throw err
    }
    if (!st.isSymbolicLink()) return candidate
    if (hop >= MAX_SYMLINK_HOPS) {
      throw makeErrnoError('ELOOP', `ELOOP: too many symbolic links encountered, open '${path}'`, path)
    }
    const linkTarget = fs.readlinkSync(candidate)
    current = resolve(dirname(candidate), linkTarget)
  }
}

interface ResolvedWriteMode {
  openMode: number
  forceChmod: boolean
}

async function resolveAtomicMode(resolvedTarget: string, opts?: AtomicWriteOptions): Promise<ResolvedWriteMode> {
  const preserve = opts?.mode === 'preserve'
  if (!preserve) {
    return { openMode: typeof opts?.mode === 'number' ? opts.mode : 0o600, forceChmod: true }
  }
  try {
    const st = await fsp.stat(resolvedTarget)
    if (st.isDirectory()) {
      throw makeErrnoError('EISDIR', `EISDIR: illegal operation on a directory, open '${resolvedTarget}'`, resolvedTarget)
    }
    return { openMode: st.mode & 0o7777, forceChmod: true }
  } catch (err) {
    if (!isEnoent(err)) throw err
    if (typeof opts?.mode === 'number') {
      return { openMode: opts.mode, forceChmod: true }
    }
    // New workspace files follow process umask (0o666 open mode without bypassing umask via chmod).
    return { openMode: 0o666, forceChmod: false }
  }
}

function resolveAtomicModeSync(resolvedTarget: string, opts?: AtomicWriteOptions): ResolvedWriteMode {
  const preserve = opts?.mode === 'preserve'
  if (!preserve) {
    return { openMode: typeof opts?.mode === 'number' ? opts.mode : 0o600, forceChmod: true }
  }
  try {
    const st = fs.statSync(resolvedTarget)
    if (st.isDirectory()) {
      throw makeErrnoError('EISDIR', `EISDIR: illegal operation on a directory, open '${resolvedTarget}'`, resolvedTarget)
    }
    return { openMode: st.mode & 0o7777, forceChmod: true }
  } catch (err) {
    if (!isEnoent(err)) throw err
    if (typeof opts?.mode === 'number') {
      return { openMode: opts.mode, forceChmod: true }
    }
    return { openMode: 0o666, forceChmod: false }
  }
}

/** Hidden sibling temp name: unique per write, dot-prefixed so directory scans skip crash leftovers. */
function tempPathFor(path: string): string {
  return join(dirname(path), `.${randomUUID()}.tmp`)
}

/**
 * Atomic file write (async): temp (random UUID, `mode` default 0600) -> fsync -> forced chmod (POSIX)
 * -> rename with bounded transient-lock retry. Crashes never half-truncate; failures clean the temp.
 */
export async function atomicWriteFile(
  path: string,
  data: string | Uint8Array,
  opts?: AtomicWriteOptions,
): Promise<void> {
  if (opts?.signal?.aborted) throw makeAbortError()
  const resolvedTarget = await resolveAtomicTarget(path, opts?.followSymlinks === true)
  const { openMode, forceChmod } = await resolveAtomicMode(resolvedTarget, opts)
  await fsp.mkdir(dirname(resolvedTarget), { recursive: true })
  if (opts?.signal?.aborted) throw makeAbortError()
  const tmp = tempPathFor(resolvedTarget)
  const handle = await fsp.open(tmp, 'w', openMode)
  let handleClosed = false
  try {
    try {
      await handle.writeFile(data)
      await handle.sync()
      // The rename below carries this temp inode (and its mode) to the target; forcing explicit/preserved
      // modes prevents umask from weakening them, while new workspace files (`forceChmod: false`) honor umask.
      if (forceChmod && process.platform !== 'win32') await handle.chmod(openMode)
    } finally {
      await handle.close()
      handleClosed = true
    }
    if (opts?.signal?.aborted) throw makeAbortError()
    await renameAtomically(tmp, resolvedTarget, opts?.retry, opts?.beforeRename)
  } catch (err) {
    if (!handleClosed) await handle.close().catch(() => {})
    await fsp.rm(tmp, { force: true }).catch(() => {})
    throw err
  }
}

/**
 * Atomic file write (sync): same semantics as `atomicWriteFile` for hot paths that cannot await
 * (plugin-build client compiler artifact writes). Blocks only on transient rename contention.
 */
export function atomicWriteFileSync(
  path: string,
  data: string | Uint8Array,
  opts?: AtomicWriteOptions,
): void {
  if (opts?.signal?.aborted) throw makeAbortError()
  const resolvedTarget = resolveAtomicTargetSync(path, opts?.followSymlinks === true)
  const { openMode, forceChmod } = resolveAtomicModeSync(resolvedTarget, opts)
  fs.mkdirSync(dirname(resolvedTarget), { recursive: true })
  const tmp = tempPathFor(resolvedTarget)
  let fd: number | undefined
  try {
    fd = fs.openSync(tmp, 'w', openMode)
    fs.writeFileSync(fd, data)
    fs.fsyncSync(fd)
    if (forceChmod && process.platform !== 'win32') fs.fchmodSync(fd, openMode)
    fs.closeSync(fd)
    fd = undefined
    renameAtomicallySync(tmp, resolvedTarget, opts?.retry, opts?.beforeRename)
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {
        /* ignore close failure so the original error propagates */
      }
    }
    try {
      fs.rmSync(tmp, { force: true })
    } catch {
      /* ignore cleanup failure so the original error propagates */
    }
    throw err
  }
}

/** Options for `swapDirectoryAtomically`. */
export interface SwapDirectoryOptions {
  /** Custom rename implementation (defaults to `renameAtomically`). */
  rename?: (src: string, dest: string) => Promise<void>
  /** Optional error factory invoked when both the swap and backup restoration fail. */
  formatRestoreError?: (info: {
    swapError: unknown
    restoreError: unknown
    targetDir: string
    backupDir: string
  }) => Error
}

/**
 * Atomically replace `targetDir` with `stagingDir` via park -> move -> restore-on-failure:
 * parks any existing `targetDir` at `backupDir`, moves `stagingDir` into `targetDir`, restores
 * `backupDir` if that move fails, and removes `backupDir` once the swap commits.
 */
export async function swapDirectoryAtomically(
  stagingDir: string,
  targetDir: string,
  backupDir: string,
  options?: SwapDirectoryOptions,
): Promise<void> {
  const doRename = options?.rename ?? ((src: string, dest: string) => renameAtomically(src, dest))
  let backedUp = false
  try {
    await doRename(targetDir, backupDir)
    backedUp = true
  } catch (err) {
    if (!isEnoent(err)) throw err
  }
  try {
    await doRename(stagingDir, targetDir)
  } catch (swapError) {
    if (backedUp) {
      try {
        await doRename(backupDir, targetDir)
      } catch (restoreError) {
        if (options?.formatRestoreError !== undefined) {
          throw options.formatRestoreError({ swapError, restoreError, targetDir, backupDir })
        }
        const swapMsg = swapError instanceof Error ? swapError.message : String(swapError)
        const restoreMsg = restoreError instanceof Error ? restoreError.message : String(restoreError)
        throw new Error(
          `failed to swap ${targetDir} (${swapMsg}) and failed to restore backup at ${backupDir} (${restoreMsg})`,
        )
      }
    }
    throw swapError
  }
  if (backedUp) {
    await fsp.rm(backupDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}

export interface WriteHostFileOptions {
  signal?: AbortSignal
  /** Message used when `signal` is already aborted before writing (defaults to `'aborted'`). */
  abortedMessage?: string
  /** Map name-only `AbortError` (`name === 'AbortError'` without `code === 'ABORT_ERR'`) to `'aborted'`. */
  includeAbortName?: boolean
}

/**
 * Atomic host file write returning a structured `DirScanResult<void>` (`mode: 'preserve'`,
 * `followSymlinks: true`), shared by Hub `LocalHostExecutionEnv` and node daemon `LocalExecutionEnv`.
 */
export async function writeHostFileAtomically(
  path: string,
  content: string | Uint8Array,
  options?: WriteHostFileOptions,
): Promise<DirScanResult<void>> {
  const signal = options?.signal
  if (signal?.aborted) {
    return { ok: false, error: { code: 'aborted', message: options?.abortedMessage ?? 'aborted', path } }
  }
  try {
    await atomicWriteFile(path, content, {
      mode: 'preserve',
      followSymlinks: true,
      ...(signal === undefined ? {} : { signal }),
    })
    return { ok: true, value: undefined }
  } catch (error) {
    return {
      ok: false,
      error: classifyFileIoError(error, path, {
        includeEloop: true,
        ...(options?.includeAbortName === true ? { includeAbortName: true } : {}),
      }),
    }
  }
}

/** Atomic JSON write (UTF-8, 2-space indent, trailing newline for deterministic human diffs). */
export async function atomicWriteJson(
  path: string,
  value: unknown,
  opts?: AtomicWriteOptions,
): Promise<void> {
  const text = JSON.stringify(value, null, 2) + '\n'
  await atomicWriteFile(path, text, opts)
}
