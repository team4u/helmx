/**
 * Atomic file writes (async/sync) and directory swaps with bounded transient-lock retry.
 * Temp file (`0600` default) -> fsync -> chmod (POSIX) -> atomic rename with exponential backoff.
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import type { FileCasResult } from '@helmx/protocol'
import { classifyFileIoError, type DirScanResult } from './dir-scan.js'

export const RENAME_BUSY_TOTAL_MS = 1_500
export const RENAME_BUSY_INITIAL_POLL_MS = 5
export const RENAME_BUSY_MAX_POLL_MS = 50

const RETRYABLE_FS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
const MAX_SYMLINK_HOPS = 40

export interface RenameRetryOptions {
  totalMs?: number
  initialPollMs?: number
  maxPollMs?: number
}

export interface AtomicWriteOptions {
  mode?: number | 'preserve'
  followSymlinks?: boolean
  signal?: AbortSignal
  beforeRename?: () => void
  retry?: RenameRetryOptions
}

type AsyncAtomicWriteOptions = Omit<AtomicWriteOptions, 'beforeRename'> & {
  beforeRename?: (target: string) => void | Promise<void>
}

export interface SwapDirectoryOptions {
  rename?: (src: string, dest: string) => Promise<void>
  formatRestoreError?: (info: {
    swapError: unknown
    restoreError: unknown
    targetDir: string
    backupDir: string
  }) => Error
}

export interface WriteHostFileOptions {
  signal?: AbortSignal
  abortedMessage?: string
  includeAbortName?: boolean
}

export interface RetryTransientFsOptions extends RenameRetryOptions {
  beforeAttempt?: () => void
  label?: string
  annotateWhenZeroRetries?: boolean
}

export function isTransientFsError(err: unknown): err is NodeJS.ErrnoException {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  return typeof code === 'string' && RETRYABLE_FS_CODES.has(code)
}

function annotateTransientExhaustion(
  err: unknown,
  retries: number,
  startedAt: number,
  label: string,
  annotateWhenZero: boolean,
): void {
  if ((retries > 0 || annotateWhenZero) && err instanceof Error) {
    try {
      err.message = `${err.message} (${label}; still failed after ${retries} retries / ${Date.now() - startedAt}ms)`
    } catch {
      /* read-only message */
    }
  }
}

function retryParams(opts?: RenameRetryOptions) {
  const totalMs = Math.max(0, opts?.totalMs ?? RENAME_BUSY_TOTAL_MS)
  const initialPollMs = Math.max(1, opts?.initialPollMs ?? RENAME_BUSY_INITIAL_POLL_MS)
  const maxPollMs = Math.max(initialPollMs, opts?.maxPollMs ?? RENAME_BUSY_MAX_POLL_MS)
  return { totalMs, initialPollMs, maxPollMs }
}

/** Run `op` with bounded exponential backoff on transient `EPERM`/`EACCES`/`EBUSY` errors. */
export async function retryTransientFs<T>(op: () => Promise<T>, opts?: RetryTransientFsOptions): Promise<T> {
  const { totalMs, initialPollMs, maxPollMs } = retryParams(opts)
  const startedAt = Date.now()
  const deadline = startedAt + totalMs
  const label = opts?.label ?? 'rename target transiently locked'
  for (let retries = 0; ; retries += 1) {
    opts?.beforeAttempt?.()
    try {
      return await op()
    } catch (err) {
      if (!isTransientFsError(err) || Date.now() >= deadline) {
        if (isTransientFsError(err)) {
          annotateTransientExhaustion(err, retries, startedAt, label, opts?.annotateWhenZeroRetries === true)
        }
        throw err
      }
      await new Promise((r) => setTimeout(r, Math.min(maxPollMs, initialPollMs * 2 ** retries)))
    }
  }
}

/** Sync twin of `retryTransientFs` using `Atomics.wait` (only entered on rare transient contention). */
export function retryTransientFsSync<T>(op: () => T, opts?: RetryTransientFsOptions): T {
  const { totalMs, initialPollMs, maxPollMs } = retryParams(opts)
  const startedAt = Date.now()
  const deadline = startedAt + totalMs
  const label = opts?.label ?? 'rename target transiently locked'
  for (let retries = 0; ; retries += 1) {
    opts?.beforeAttempt?.()
    try {
      return op()
    } catch (err) {
      if (!isTransientFsError(err) || Date.now() >= deadline) {
        if (isTransientFsError(err)) {
          annotateTransientExhaustion(err, retries, startedAt, label, opts?.annotateWhenZeroRetries === true)
        }
        throw err
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(maxPollMs, initialPollMs * 2 ** retries))
    }
  }
}

/** Atomic rename with bounded exponential backoff for transient locks; `beforeRename` vetoes each attempt. */
export async function renameAtomically(
  tmp: string,
  targetPath: string,
  retry?: RenameRetryOptions,
  beforeRename?: () => void | Promise<void>,
): Promise<void> {
  await retryTransientFs(async () => {
    await beforeRename?.()
    await fsp.rename(tmp, targetPath)
  }, retry)
}

const makeErrnoError = (code: string, message: string, path?: string): NodeJS.ErrnoException =>
  Object.assign(new Error(message), { code, ...(path === undefined ? {} : { path }) })

const makeAbortError = (): Error =>
  Object.assign(new Error('The operation was aborted'), { code: 'ABORT_ERR', name: 'AbortError' })

const isEnoent = (err: unknown): boolean => (err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'

const tempPathFor = (targetPath: string): string => join(dirname(targetPath), `.${randomUUID()}.tmp`)

async function canonicalizeExistingPrefix(targetPath: string): Promise<string> {
  try {
    return await fsp.realpath(targetPath)
  } catch (err) {
    if (!isEnoent(err)) throw err
    const parent = dirname(targetPath)
    return parent === targetPath ? targetPath : join(await canonicalizeExistingPrefix(parent), basename(targetPath))
  }
}

function canonicalizeExistingPrefixSync(targetPath: string): string {
  try {
    return fs.realpathSync(targetPath)
  } catch (err) {
    if (!isEnoent(err)) throw err
    const parent = dirname(targetPath)
    return parent === targetPath ? targetPath : join(canonicalizeExistingPrefixSync(parent), basename(targetPath))
  }
}

async function resolveAtomicTarget(targetPath: string, followSymlinks: boolean): Promise<string> {
  if (!followSymlinks) return targetPath
  let current = targetPath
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
      throw makeErrnoError('ELOOP', `ELOOP: too many symbolic links encountered, open '${targetPath}'`, targetPath)
    }
    current = resolve(dirname(candidate), await fsp.readlink(candidate))
  }
}

function resolveAtomicTargetSync(targetPath: string, followSymlinks: boolean): string {
  if (!followSymlinks) return targetPath
  let current = targetPath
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
      throw makeErrnoError('ELOOP', `ELOOP: too many symbolic links encountered, open '${targetPath}'`, targetPath)
    }
    current = resolve(dirname(candidate), fs.readlinkSync(candidate))
  }
}

function modeFromStat(resolvedTarget: string, st: fs.Stats | undefined, opts?: Pick<AtomicWriteOptions, 'mode'>) {
  if (opts?.mode !== 'preserve') {
    return { openMode: typeof opts?.mode === 'number' ? opts.mode : 0o600, forceChmod: true }
  }
  if (st === undefined) return { openMode: 0o666, forceChmod: false }
  if (st.isDirectory()) {
    throw makeErrnoError('EISDIR', `EISDIR: illegal operation on a directory, open '${resolvedTarget}'`, resolvedTarget)
  }
  return { openMode: st.mode & 0o7777, forceChmod: true }
}

async function resolveAtomicMode(resolvedTarget: string, opts?: Pick<AtomicWriteOptions, 'mode'>) {
  if (opts?.mode !== 'preserve') return modeFromStat(resolvedTarget, undefined, opts)
  try {
    return modeFromStat(resolvedTarget, await fsp.stat(resolvedTarget), opts)
  } catch (err) {
    if (!isEnoent(err)) throw err
    return modeFromStat(resolvedTarget, undefined, opts)
  }
}

function resolveAtomicModeSync(resolvedTarget: string, opts?: Pick<AtomicWriteOptions, 'mode'>) {
  if (opts?.mode !== 'preserve') return modeFromStat(resolvedTarget, undefined, opts)
  try {
    return modeFromStat(resolvedTarget, fs.statSync(resolvedTarget), opts)
  } catch (err) {
    if (!isEnoent(err)) throw err
    return modeFromStat(resolvedTarget, undefined, opts)
  }
}

/** Atomic file write (async): temp (default `0600`) -> fsync -> forced chmod (POSIX) -> rename with retry. */
export async function atomicWriteFile(
  targetPath: string,
  data: string | Uint8Array,
  opts?: AsyncAtomicWriteOptions,
): Promise<void> {
  if (opts?.signal?.aborted) throw makeAbortError()
  const resolvedTarget = await resolveAtomicTarget(targetPath, opts?.followSymlinks === true)
  const { openMode, forceChmod } = await resolveAtomicMode(resolvedTarget, opts)
  await fsp.mkdir(dirname(resolvedTarget), { recursive: true })
  if (opts?.signal?.aborted) throw makeAbortError()
  const tmp = tempPathFor(resolvedTarget)
  const handle = await fsp.open(tmp, 'w', openMode)
  let closed = false
  try {
    try {
      await handle.writeFile(data)
      await handle.sync()
      if (forceChmod && process.platform !== 'win32') await handle.chmod(openMode)
    } finally {
      await handle.close()
      closed = true
    }
    if (opts?.signal?.aborted) throw makeAbortError()
    await renameAtomically(tmp, resolvedTarget, opts?.retry, async () => {
      if (opts?.signal?.aborted) throw makeAbortError()
      await opts?.beforeRename?.(resolvedTarget)
      if (opts?.signal?.aborted) throw makeAbortError()
    })
  } catch (err) {
    if (!closed) await handle.close().catch(() => {})
    await fsp.rm(tmp, { force: true }).catch(() => {})
    throw err
  }
}

/** Atomic file write (sync) for compiler hot paths that cannot await. */
export function atomicWriteFileSync(
  targetPath: string,
  data: string | Uint8Array,
  opts?: AtomicWriteOptions,
): void {
  if (opts?.signal?.aborted) throw makeAbortError()
  const resolvedTarget = resolveAtomicTargetSync(targetPath, opts?.followSymlinks === true)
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
    retryTransientFsSync(() => fs.renameSync(tmp, resolvedTarget), { ...opts?.retry, beforeAttempt: opts?.beforeRename })
  } catch (err) {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch { /* ignore */ }
    }
    try { fs.rmSync(tmp, { force: true }) } catch { /* ignore */ }
    throw err
  }
}

/** Atomically replace `targetDir` with `stagingDir` via park -> move -> restore-on-failure. */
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

/** Atomic host file write returning `DirScanResult<void>` (`mode: 'preserve'`, `followSymlinks: true`). */
export async function writeHostFileAtomically(
  targetPath: string,
  content: string | Uint8Array,
  options?: WriteHostFileOptions,
): Promise<DirScanResult<void>> {
  return writeHostFile(targetPath, content, options)
}

class FileCasMismatch extends Error {
  constructor(readonly actualSha256: string | null) { super('File revision changed before replacement') }
}

/** Verify the on-disk revision after staging the replacement and before each rename attempt. */
export async function writeHostFileCas(
  targetPath: string,
  content: string | Uint8Array,
  expectedSha256: string,
  options?: WriteHostFileOptions,
): Promise<DirScanResult<FileCasResult>> {
  const result = await writeHostFile(targetPath, content, options, async (resolvedPath) => {
    const hash = createHash('sha256')
    try {
      const handle = await fsp.open(resolvedPath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0))
      try {
        if (!(await handle.stat()).isFile()) throw makeErrnoError('EINVAL', 'target is not a regular file', resolvedPath)
        for await (const chunk of handle.createReadStream({ autoClose: false, signal: options?.signal })) hash.update(chunk)
      } finally {
        await handle.close()
      }
    } catch (error) {
      if (isEnoent(error)) throw new FileCasMismatch(null)
      throw error
    }
    const actualSha256 = hash.digest('hex')
    if (actualSha256 !== expectedSha256) throw new FileCasMismatch(actualSha256)
  })
  if (result.ok) return { ok: true, value: { written: true } }
  if (result.error.cause instanceof FileCasMismatch) {
    return { ok: true, value: { written: false, actualSha256: result.error.cause.actualSha256 } }
  }
  return result
}

async function writeHostFile(
  targetPath: string,
  content: string | Uint8Array,
  options?: WriteHostFileOptions,
  beforeRename?: AsyncAtomicWriteOptions['beforeRename'],
): Promise<DirScanResult<void>> {
  const signal = options?.signal
  if (signal?.aborted) {
    return { ok: false, error: { code: 'aborted', message: options?.abortedMessage ?? 'aborted', path: targetPath } }
  }
  try {
    await atomicWriteFile(targetPath, content, {
      mode: 'preserve',
      followSymlinks: true,
      beforeRename,
      ...(signal === undefined ? {} : { signal }),
    })
    return { ok: true, value: undefined }
  } catch (error) {
    return {
      ok: false,
      error: classifyFileIoError(error, targetPath, {
        includeEloop: true,
        ...(options?.includeAbortName === true ? { includeAbortName: true } : {}),
      }),
    }
  }
}

/** Atomic JSON write (UTF-8, 2-space indent, trailing newline). */
export async function atomicWriteJson(
  targetPath: string,
  value: unknown,
  opts?: AtomicWriteOptions,
): Promise<void> {
  await atomicWriteFile(targetPath, JSON.stringify(value, null, 2) + '\n', opts)
}
