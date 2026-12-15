/**
 * Tolerant local directory scanner (`openDirScanner` / `scanDirectory`) and errno classifier
 * shared by Hub `LocalHostExecutionEnv`, `@helmx/node` `LocalExecutionEnv`, and `tree-scan.ts`.
 */
import type { Stats } from 'node:fs'
import { lstat, opendir, readdir } from 'node:fs/promises'
import { resolve } from 'node:path'

export type DirScanErrorCode = 'aborted' | 'not_found' | 'permission_denied' | 'not_directory' | 'is_directory' | 'invalid' | 'unknown'
export type DirScanEntryKind = 'file' | 'directory' | 'symlink'

export interface DirScanEntry {
  name: string
  path: string
  kind: DirScanEntryKind
  size: number
  mtimeMs: number
}

export interface DirScanFailure {
  code: DirScanErrorCode
  message: string
  path: string
  cause?: Error
}

export type DirScanResult<T> = { ok: true; value: T } | { ok: false; error: DirScanFailure }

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
  next(maxEntries: number, signal?: AbortSignal): Promise<DirScanResult<DirScanPage>>
  close(): Promise<void>
}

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
  opendir: (p) => opendir(p),
  readdir: (p) => readdir(p, { withFileTypes: true }),
  lstat: (p) => lstat(p),
}

export interface ClassifyFileIoErrorOptions {
  includeEloop?: boolean
  includeAbortName?: boolean
}

/** Map an unexpected I/O error to a structured `DirScanFailure` aligned with pi-durable `FileErrorCode`. */
export function classifyFileIoError(
  error: unknown,
  fallbackPath: string,
  options?: ClassifyFileIoErrorOptions,
): DirScanFailure {
  const cause = error instanceof Error ? error : new Error(String(error))
  const errnoErr = error instanceof Error && 'code' in error ? (error as NodeJS.ErrnoException) : undefined
  const path = typeof errnoErr?.path === 'string' ? errnoErr.path : fallbackPath
  if (
    options?.includeAbortName === true &&
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: unknown }).name === 'AbortError'
  ) {
    return { code: 'aborted', message: cause.message, path, cause }
  }
  const errno = errnoErr?.code
  const code: DirScanErrorCode =
    errno !== undefined && Object.hasOwn(FAILURE_CODE_BY_ERRNO, errno)
      ? FAILURE_CODE_BY_ERRNO[errno]!
      : options?.includeEloop === true && errno === 'ELOOP'
        ? 'invalid'
        : 'unknown'
  return { code, message: cause.message, path, cause }
}

export const toDirScanFailure = (error: unknown, fallbackPath: string): DirScanFailure =>
  classifyFileIoError(error, fallbackPath)

export const abortedDirScanFailure = (path: string): DirScanFailure => ({ code: 'aborted', message: 'aborted', path })

async function scanEntry(dirPath: string, name: string, io: DirScanIo): Promise<DirScanEntry | undefined> {
  const entryPath = resolve(dirPath, name)
  let stats: Stats
  try {
    stats = await io.lstat(entryPath)
  } catch {
    return undefined
  }
  const kind: DirScanEntryKind | undefined = stats.isSymbolicLink()
    ? 'symlink'
    : stats.isDirectory()
      ? 'directory'
      : stats.isFile()
        ? 'file'
        : undefined
  return kind === undefined ? undefined : { name, path: entryPath, kind, size: stats.size, mtimeMs: stats.mtimeMs }
}

/** Open a directory for paged scanning (`opendir`), skipping entries whose `lstat` fails. */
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
  let done = false
  let closed = false
  return {
    ok: true,
    value: {
      async next(maxEntries: number, nextSignal?: AbortSignal): Promise<DirScanResult<DirScanPage>> {
        if (nextSignal?.aborted) return { ok: false, error: abortedDirScanFailure(path) }
        if (closed) return { ok: false, error: { code: 'invalid', message: 'Directory reader is closed', path } }
        if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0) {
          return { ok: false, error: { code: 'invalid', message: 'maxEntries must be a positive safe integer', path } }
        }
        const entries: DirScanEntry[] = []
        try {
          while (!done && entries.length < maxEntries) {
            const dirent = await handle.read()
            if (dirent === null) { done = true; break }
            if (nextSignal?.aborted) return { ok: false, error: abortedDirScanFailure(path) }
            const entry = await scanEntry(path, dirent.name, io)
            if (nextSignal?.aborted) return { ok: false, error: abortedDirScanFailure(path) }
            if (entry !== undefined) entries.push(entry)
          }
          return { ok: true, value: { entries, done } }
        } catch (error) {
          return { ok: false, error: toDirScanFailure(error, path) }
        }
      },
      async close(): Promise<void> {
        if (closed) return
        closed = true
        await handle.close().catch(() => undefined)
      },
    },
  }
}

/** Read every entry of a directory in one `readdir` call with tolerant per-entry `lstat` skipping. */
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
