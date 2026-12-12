/**
 * Tolerant local directory scanner shared by the Hub's in-process env (`@helmx/kernel`
 * `LocalHostExecutionEnv`) and the node daemon env (`@helmx/node` `LocalExecutionEnv`), backing
 * `ExecutionEnv.openDirReader` / `listDir` for `local` targets.
 *
 * pi-durable's `NodeDirReader` / `listDir` fail the whole page when the `lstat` of a single entry fails with
 * anything but `ENOENT`, and by the `DirReader` contract a failed page ends the reader — so one unobservable
 * entry hid every other entry of the directory. Windows keeps `C:\DumpStack.log.tmp`, whose `lstat` fails with
 * `EINVAL`, which made browsing `C:\` fail outright. Here an entry whose metadata cannot be read (removed,
 * permission denied, `EINVAL`, ...) is skipped exactly like the SDK already skips removed entries; only failures
 * of the directory handle itself (open / read) are reported, so a listing is either complete or explicitly failed.
 *
 * Both enumeration mechanisms mirror the SDK one-to-one so entry order, target paths and error codes stay
 * identical: `openDirScanner` pages through `opendir` like `NodeDirReader`, `scanDirectory` lists through
 * `readdir` like `listDir` (libuv returns names sorted there, while `opendir` is file-system order), and
 * errno codes map with the SDK's own table. I/O is injected (`DirScanIo`) so tests reproduce platform-specific
 * failures on any host. Results are SDK-free: `DirScanFailure.code` mirrors pi-durable's `FileErrorCode` values
 * and `DirScanEntry` is structurally a `FileInfo`, so the env adapters wrap them without conversion logic.
 */
import type { Stats } from 'node:fs'
import { lstat, opendir, readdir } from 'node:fs/promises'
import { resolve } from 'node:path'

export type DirScanErrorCode =
  | 'aborted'
  | 'not_found'
  | 'permission_denied'
  | 'not_directory'
  | 'is_directory'
  | 'invalid'
  | 'unknown'

export type DirScanEntryKind = 'file' | 'directory' | 'symlink'

export interface DirScanEntry {
  name: string
  path: string
  kind: DirScanEntryKind
  size: number
  mtimeMs: number
}

/** Plain (SDK-free) failure of a directory scan; `path` is the path the failure refers to. */
export interface DirScanFailure {
  code: DirScanErrorCode
  message: string
  path: string
  cause?: Error
}

export type DirScanResult<T> = { ok: true; value: T } | { ok: false; error: DirScanFailure }

/** Structural subset of `node:fs` `Dir` the paged scanner relies on (injected so tests can simulate handle failures). */
export interface DirScanHandle {
  read(): Promise<{ readonly name: string } | null>
  close(): Promise<void>
}

export interface DirScanIo {
  opendir(path: string): Promise<DirScanHandle>
  readdir(path: string): Promise<readonly { readonly name: string }[]>
  lstat(path: string): Promise<Stats>
}

export interface DirScanPage {
  entries: DirScanEntry[]
  done: boolean
}

export interface DirScanner {
  /**
   * Up to `maxEntries` entries whose metadata could be read, in file-system order, continuing where the previous
   * call stopped; `done` marks the end. Entries whose metadata cannot be read and entries of unsupported kinds are
   * skipped. A failed call (abort, closed reader, broken handle) is terminal: close the reader.
   */
  next(maxEntries: number, signal?: AbortSignal): Promise<DirScanResult<DirScanPage>>
  close(): Promise<void>
}

/**
 * `node:fs` errno codes mapped exactly like pi-durable's own `toFileError` (codes outside the table are `unknown`),
 * so a failing directory handle surfaces with the same `FileError` code the SDK reader would have produced.
 * Shared by the paged/flat directory scanners and the tree scanner (`tree-scan.ts`).
 */
const FAILURE_CODE_BY_ERRNO: Readonly<Record<string, DirScanErrorCode>> = {
  ABORT_ERR: 'aborted',
  ENOENT: 'not_found',
  EACCES: 'permission_denied',
  EPERM: 'permission_denied',
  ENOTDIR: 'not_directory',
  EISDIR: 'is_directory',
  EINVAL: 'invalid',
}

const DEFAULT_IO: DirScanIo = {
  opendir: (path) => opendir(path),
  readdir: (path) => readdir(path, { withFileTypes: true }),
  lstat: (path) => lstat(path),
}

export interface ClassifyFileIoErrorOptions {
  /** Map `ELOOP` (symlink cycle) to `'invalid'` (used by symlink-following writes and `noFollow` checks). */
  includeEloop?: boolean
  /** Map name-only `AbortError` (`name === 'AbortError'` without `code === 'ABORT_ERR'`) to `'aborted'`. */
  includeAbortName?: boolean
}

/**
 * Map an unexpected I/O error to a structured failure (Node errno table, with optional `ELOOP -> 'invalid'`
 * and name-only `AbortError -> 'aborted'` opt-ins; `path` prefers the errno error's own `path`).
 */
export function classifyFileIoError(
  error: unknown,
  fallbackPath: string,
  options?: ClassifyFileIoErrorOptions,
): DirScanFailure {
  const cause = error instanceof Error ? error : new Error(String(error))
  const errnoError =
    error instanceof Error && 'code' in error ? (error as NodeJS.ErrnoException) : undefined
  const path = typeof errnoError?.path === 'string' ? errnoError.path : fallbackPath
  if (
    options?.includeAbortName === true &&
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: unknown }).name === 'AbortError'
  ) {
    return { code: 'aborted', message: cause.message, path, cause }
  }
  const errno = errnoError?.code
  const code: DirScanErrorCode =
    errno !== undefined && Object.hasOwn(FAILURE_CODE_BY_ERRNO, errno)
      ? FAILURE_CODE_BY_ERRNO[errno]!
      : options?.includeEloop === true && errno === 'ELOOP'
        ? 'invalid'
        : 'unknown'
  return {
    code,
    message: cause.message,
    path,
    cause,
  }
}

/** Map an unexpected I/O error to a `DirScanFailure` (errno table above; `path` prefers the errno's own path). */
export function toDirScanFailure(error: unknown, fallbackPath: string): DirScanFailure {
  return classifyFileIoError(error, fallbackPath)
}

/** Structured `aborted` failure for a scan cancelled before or during enumeration. */
export function abortedDirScanFailure(path: string): DirScanFailure {
  return { code: 'aborted', message: 'aborted', path }
}

function entryKind(stats: Stats): DirScanEntryKind | undefined {
  if (stats.isSymbolicLink()) return 'symlink'
  if (stats.isDirectory()) return 'directory'
  if (stats.isFile()) return 'file'
  return undefined
}

/**
 * Read one entry's metadata. `undefined` means the entry is skipped, never fatal: it was removed meanwhile, its
 * metadata cannot be read (permission denied, `EINVAL` on Windows system files such as `C:\DumpStack.log.tmp`, ...)
 * or it is of an unsupported kind (sockets, devices) — the other entries must still be listed.
 */
async function scanEntry(dirPath: string, name: string, io: DirScanIo): Promise<DirScanEntry | undefined> {
  const entryPath = resolve(dirPath, name)
  let stats: Stats
  try {
    stats = await io.lstat(entryPath)
  } catch {
    return undefined
  }
  const kind = entryKind(stats)
  if (kind === undefined) return undefined
  return { name, path: entryPath, kind, size: stats.size, mtimeMs: stats.mtimeMs }
}

class TolerantDirScanner implements DirScanner {
  readonly #handle: DirScanHandle
  readonly #path: string
  readonly #io: DirScanIo
  #done = false
  #closed = false

  constructor(handle: DirScanHandle, path: string, io: DirScanIo) {
    this.#handle = handle
    this.#path = path
    this.#io = io
  }

  async next(maxEntries: number, signal?: AbortSignal): Promise<DirScanResult<DirScanPage>> {
    if (signal?.aborted) return { ok: false, error: abortedDirScanFailure(this.#path) }
    if (this.#closed) return { ok: false, error: { code: 'invalid', message: 'Directory reader is closed', path: this.#path } }
    if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0) {
      return { ok: false, error: { code: 'invalid', message: 'maxEntries must be a positive safe integer', path: this.#path } }
    }
    const entries: DirScanEntry[] = []
    try {
      while (!this.#done && entries.length < maxEntries) {
        const dirent = await this.#handle.read()
        if (dirent === null) {
          this.#done = true
          break
        }
        if (signal?.aborted) return { ok: false, error: abortedDirScanFailure(this.#path) }
        const entry = await scanEntry(this.#path, dirent.name, this.#io)
        // An abort racing the lstat surfaces as aborted rather than counting as a skipped entry.
        if (signal?.aborted) return { ok: false, error: abortedDirScanFailure(this.#path) }
        if (entry !== undefined) entries.push(entry)
      }
      return { ok: true, value: { entries, done: this.#done } }
    } catch (error) {
      return { ok: false, error: toDirScanFailure(error, this.#path) }
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    await this.#handle.close().catch(() => undefined)
  }
}

/**
 * Open a directory for paged scanning (`opendir`, file-system order — the SDK reader's mechanism). Fails (mapped
 * like the SDK: `not_found`, `not_directory`, `permission_denied`, ...) only when the directory itself cannot be
 * opened or the signal is already aborted.
 */
export async function openDirScanner(
  path: string,
  signal?: AbortSignal,
  io: DirScanIo = DEFAULT_IO,
): Promise<DirScanResult<DirScanner>> {
  if (signal?.aborted) return { ok: false, error: abortedDirScanFailure(path) }
  let handle: DirScanHandle
  try {
    handle = await io.opendir(path)
  } catch (error) {
    return { ok: false, error: toDirScanFailure(error, path) }
  }
  if (signal?.aborted) {
    await handle.close().catch(() => undefined)
    return { ok: false, error: abortedDirScanFailure(path) }
  }
  return { ok: true, value: new TolerantDirScanner(handle, path, io) }
}

/**
 * Read every entry of a directory in one call (`readdir`, the SDK `listDir` mechanism and order) with the same
 * skip rules as `openDirScanner`; only a failing directory itself (or an abort) is reported.
 */
export async function scanDirectory(
  path: string,
  signal?: AbortSignal,
  io: DirScanIo = DEFAULT_IO,
): Promise<DirScanResult<DirScanEntry[]>> {
  if (signal?.aborted) return { ok: false, error: abortedDirScanFailure(path) }
  let dirents: readonly { readonly name: string }[]
  try {
    dirents = await io.readdir(path)
  } catch (error) {
    return { ok: false, error: toDirScanFailure(error, path) }
  }
  const entries: DirScanEntry[] = []
  for (const dirent of dirents) {
    if (signal?.aborted) return { ok: false, error: abortedDirScanFailure(path) }
    const entry = await scanEntry(path, dirent.name, io)
    if (entry !== undefined) entries.push(entry)
  }
  return { ok: true, value: entries }
}
