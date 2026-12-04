/**
 * Pure, fast, tolerant local directory tree scanner (`scanLocalDirectoryTree`).
 *
 * Shared by `@helmx/node` (`envScanTree` RPC) and `@helmx/envfabric` (`local` target) so scanning
 * hundreds of subdirectories completes in a single local pass (~5ms) with consistent filtering:
 * - Bounded iterative BFS (deterministic per-directory name sort so shallow files appear first);
 * - Ignores hidden entries (`.` prefix) when `ignoreHidden !== false`;
 * - Skips `ignoreDirs` basenames without descending;
 * - Safely skips symbolic links (never follows symlinks inside the scanned tree);
 * - Tolerates unreadable subdirectories or disappearing entries without aborting the whole scan
 *   (only failures on `rootDir` itself or an aborted `signal` fail explicitly);
 * - Normalizes every `relPath` to POSIX `/` regardless of host OS;
 * - Caps output at `maxEntries` (default 5000, max 100000) and reports `truncated: true` when more
 *   matching files remain.
 */
import type { Dirent, Stats } from 'node:fs'
import { lstat, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { EnvScanTreeEntry, EnvScanTreeOptions, EnvScanTreeResult } from '@helmx/protocol'
import type { DirScanErrorCode, DirScanFailure, DirScanResult } from './dir-scan.js'

export const DEFAULT_TREE_SCAN_MAX_ENTRIES = 5_000
export const MAX_TREE_SCAN_ENTRIES = 100_000

export interface ScanLocalTreeOptions extends EnvScanTreeOptions {
  signal?: AbortSignal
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

function toFailure(error: unknown, fallbackPath: string): DirScanFailure {
  const cause = error instanceof Error ? error : new Error(String(error))
  const errnoError = 'code' in cause ? (cause as NodeJS.ErrnoException) : undefined
  const errno = errnoError?.code
  return {
    code: errno !== undefined && errno in FAILURE_CODE_BY_ERRNO ? FAILURE_CODE_BY_ERRNO[errno]! : 'unknown',
    message: errnoError !== undefined ? errnoError.message : cause.message,
    path: typeof errnoError?.path === 'string' ? errnoError.path : fallbackPath,
    cause,
  }
}

function abortedFailure(path: string): DirScanFailure {
  return { code: 'aborted', message: 'aborted', path }
}

function normalizeExtensionSet(extensions: readonly string[] | undefined): ReadonlySet<string> | undefined {
  if (extensions === undefined || extensions.length === 0) return undefined
  const set = new Set<string>()
  for (const raw of extensions) {
    const trimmed = raw.trim().toLowerCase()
    if (trimmed === '') continue
    set.add(trimmed.startsWith('.') ? trimmed : `.${trimmed}`)
  }
  return set.size > 0 ? set : undefined
}

function matchesExtension(name: string, extSet: ReadonlySet<string> | undefined): boolean {
  if (extSet === undefined) return true
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return false
  return extSet.has(name.slice(dot).toLowerCase())
}

/**
 * Scan a local directory tree with bounded BFS, POSIX `/` relative paths, and tolerant error skipping.
 */
export async function scanLocalDirectoryTree(
  rootDir: string,
  opts: ScanLocalTreeOptions = {},
): Promise<DirScanResult<EnvScanTreeResult>> {
  const signal = opts.signal
  if (signal?.aborted) {
    return { ok: false, error: abortedFailure(rootDir) }
  }
  if (typeof rootDir !== 'string' || rootDir.trim() === '' || rootDir.includes('\u0000')) {
    return {
      ok: false,
      error: { code: 'invalid', message: 'rootDir must be a non-empty string without NUL bytes', path: String(rootDir) },
    }
  }
  const rawMax = opts.maxEntries ?? DEFAULT_TREE_SCAN_MAX_ENTRIES
  if (!Number.isSafeInteger(rawMax) || rawMax < 1) {
    return {
      ok: false,
      error: { code: 'invalid', message: 'maxEntries must be a positive safe integer', path: rootDir },
    }
  }
  const maxEntries = Math.min(rawMax, MAX_TREE_SCAN_ENTRIES)
  const ignoreHidden = opts.ignoreHidden !== false
  const ignoreDirSet = new Set<string>(
    (opts.ignoreDirs ?? []).filter((d) => typeof d === 'string' && d.length > 0),
  )
  const extSet = normalizeExtensionSet(opts.extensions)

  let rootStats: Stats
  try {
    rootStats = await stat(rootDir)
  } catch (error) {
    return { ok: false, error: toFailure(error, rootDir) }
  }
  if (!rootStats.isDirectory()) {
    return {
      ok: false,
      error: { code: 'not_directory', message: `path is not a directory: ${rootDir}`, path: rootDir },
    }
  }

  const entries: EnvScanTreeEntry[] = []
  let truncated = false
  const queue: Array<{ absDir: string; relPrefix: string }> = [{ absDir: rootDir, relPrefix: '' }]
  let head = 0

  while (head < queue.length && !truncated) {
    if (signal?.aborted) {
      return { ok: false, error: abortedFailure(rootDir) }
    }
    const current = queue[head++]!
    let dirents: Dirent[]
    try {
      dirents = await readdir(current.absDir, { withFileTypes: true })
    } catch (error) {
      // Failure on root directory itself is fatal; unreadable subdirectories are skipped tolerantly.
      if (current.relPrefix === '') {
        return { ok: false, error: toFailure(error, rootDir) }
      }
      continue
    }

    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

    for (const dirent of dirents) {
      if (signal?.aborted) {
        return { ok: false, error: abortedFailure(rootDir) }
      }
      const name = dirent.name
      if (name === '.' || name === '..') continue
      if (ignoreHidden && name.startsWith('.')) continue

      // Never follow symlinks inside the tree.
      if (dirent.isSymbolicLink()) continue

      const absEntry = join(current.absDir, name)
      const relPath = current.relPrefix === '' ? name : `${current.relPrefix}/${name}`

      let isDir = dirent.isDirectory()
      let isFile = dirent.isFile()
      let cachedStats: Stats | undefined

      // Handle filesystems returning DT_UNKNOWN where dirent type flags are all false.
      if (!isDir && !isFile) {
        try {
          cachedStats = await lstat(absEntry)
        } catch {
          continue
        }
        if (cachedStats.isSymbolicLink()) continue
        isDir = cachedStats.isDirectory()
        isFile = cachedStats.isFile()
      }

      if (isDir) {
        if (ignoreDirSet.has(name)) continue
        queue.push({ absDir: absEntry, relPrefix: relPath })
        continue
      }

      if (!isFile) continue
      if (!matchesExtension(name, extSet)) continue

      if (entries.length >= maxEntries) {
        truncated = true
        break
      }

      let fileStats = cachedStats
      if (fileStats === undefined) {
        try {
          fileStats = await lstat(absEntry)
        } catch {
          continue
        }
        if (fileStats.isSymbolicLink() || !fileStats.isFile()) continue
      }

      entries.push({
        relPath,
        size: fileStats.size,
        mtimeMs: fileStats.mtimeMs,
      })
    }
  }

  return { ok: true, value: { entries, truncated } }
}
