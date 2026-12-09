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
import { abortedDirScanFailure, toDirScanFailure, type DirScanResult } from './dir-scan.js'

export const DEFAULT_TREE_SCAN_MAX_ENTRIES = 5_000
export const MAX_TREE_SCAN_ENTRIES = 100_000

export interface ScanLocalTreeOptions extends EnvScanTreeOptions {
  signal?: AbortSignal
}

/** Normalize an extension allowlist to lowercase `.`-prefixed suffixes (shared with the remote `listDir` fallback walk in `@helmx/envfabric`). */
export function normalizeExtensionSet(extensions: readonly string[] | undefined): ReadonlySet<string> | undefined {
  if (extensions === undefined || extensions.length === 0) return undefined
  const set = new Set<string>()
  for (const raw of extensions) {
    const trimmed = raw.trim().toLowerCase()
    if (trimmed === '') continue
    set.add(trimmed.startsWith('.') ? trimmed : `.${trimmed}`)
  }
  return set.size > 0 ? set : undefined
}

/** Whether `name` carries one of the normalized `extSet` suffixes (a hidden file like `.gitignore` has no extension). */
export function matchesExtension(name: string, extSet: ReadonlySet<string> | undefined): boolean {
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
    return { ok: false, error: abortedDirScanFailure(rootDir) }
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
  const includeDirs = opts.includeDirs === true

  let rootStats: Stats
  try {
    rootStats = await stat(rootDir)
  } catch (error) {
    return { ok: false, error: toDirScanFailure(error, rootDir) }
  }
  if (!rootStats.isDirectory()) {
    return {
      ok: false,
      error: { code: 'not_directory', message: `path is not a directory: ${rootDir}`, path: rootDir },
    }
  }

  const entries: EnvScanTreeEntry[] = []
  const dirs: string[] | undefined = includeDirs ? [] : undefined
  let truncated = false
  const queue: Array<{ absDir: string; relPrefix: string }> = [{ absDir: rootDir, relPrefix: '' }]
  let head = 0

  while (head < queue.length && !truncated) {
    if (signal?.aborted) {
      return { ok: false, error: abortedDirScanFailure(rootDir) }
    }
    const current = queue[head++]!
    let dirents: Dirent[]
    try {
      dirents = await readdir(current.absDir, { withFileTypes: true })
    } catch (error) {
      // Failure on root directory itself is fatal; unreadable subdirectories are skipped tolerantly.
      if (current.relPrefix === '') {
        return { ok: false, error: toDirScanFailure(error, rootDir) }
      }
      continue
    }

    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

    for (const dirent of dirents) {
      if (signal?.aborted) {
        return { ok: false, error: abortedDirScanFailure(rootDir) }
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
        if (dirs !== undefined) {
          if (dirs.length >= maxEntries) {
            truncated = true
            break
          }
          dirs.push(relPath)
        }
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

  return {
    ok: true,
    value: {
      entries,
      ...(dirs === undefined ? {} : { dirs }),
      truncated,
    },
  }
}

export interface ValidatedScanTreeOptions {
  readonly rootPath: string
  readonly ignoreDirs?: string[]
  readonly ignoreHidden: boolean
  readonly extensions?: string[]
  readonly includeDirs: boolean
  readonly maxEntries: number
}

const ALLOWED_SCAN_TREE_KEYS = new Set([
  'path',
  'ignoreDirs',
  'ignoreHidden',
  'extensions',
  'includeDirs',
  'maxEntries',
])

export function validateScanTreeOptions(
  rootPath: unknown,
  opts: EnvScanTreeOptions | Record<string, unknown> | undefined,
  config: { label?: string; rootFieldName?: string; rejectUnknownKeys?: boolean } = {},
): { ok: true; value: ValidatedScanTreeOptions } | { ok: false; message: string } {
  const prefix = config.label ? `${config.label} ` : ''
  const rootField = config.rootFieldName ?? 'rootPath'
  const record: Record<string, unknown> | undefined =
    opts === undefined ? undefined : (opts as Record<string, unknown>)
  if (config.rejectUnknownKeys && record !== undefined) {
    const unknown = Object.keys(record).filter((k) => !ALLOWED_SCAN_TREE_KEYS.has(k))
    if (unknown.length > 0) {
      return { ok: false, message: `${prefix}rejects unknown field(s): ${unknown.join(', ')}` }
    }
  }
  if (typeof rootPath !== 'string' || rootPath.trim() === '' || rootPath.length > 4096 || rootPath.includes('\u0000')) {
    return { ok: false, message: `${prefix}${rootField} must be a non-empty string without NUL bytes (at most 4096 chars)` }
  }
  const rawIgnoreHidden = record?.['ignoreHidden']
  if (rawIgnoreHidden !== undefined && typeof rawIgnoreHidden !== 'boolean') {
    return { ok: false, message: `${prefix}ignoreHidden must be a boolean` }
  }
  const ignoreHidden = rawIgnoreHidden !== false
  let ignoreDirs: string[] | undefined
  const rawIgnoreDirs = record?.['ignoreDirs']
  if (rawIgnoreDirs !== undefined) {
    if (
      !Array.isArray(rawIgnoreDirs) ||
      rawIgnoreDirs.length > 256 ||
      rawIgnoreDirs.some((d) => typeof d !== 'string' || d.length === 0 || d.length > 256)
    ) {
      return { ok: false, message: `${prefix}ignoreDirs must be an array of at most 256 non-empty strings` }
    }
    ignoreDirs = [...(rawIgnoreDirs as string[])]
  }
  let extensions: string[] | undefined
  const rawExtensions = record?.['extensions']
  if (rawExtensions !== undefined) {
    if (
      !Array.isArray(rawExtensions) ||
      rawExtensions.length > 256 ||
      rawExtensions.some((e) => typeof e !== 'string' || e.length === 0 || e.length > 64)
    ) {
      return { ok: false, message: `${prefix}extensions must be an array of at most 256 non-empty strings` }
    }
    extensions = [...(rawExtensions as string[])]
  }
  const rawIncludeDirs = record?.['includeDirs']
  if (rawIncludeDirs !== undefined && typeof rawIncludeDirs !== 'boolean') {
    return { ok: false, message: `${prefix}includeDirs must be a boolean` }
  }
  const includeDirs = rawIncludeDirs === true
  const rawMax = record?.['maxEntries'] ?? DEFAULT_TREE_SCAN_MAX_ENTRIES
  if (typeof rawMax !== 'number' || !Number.isSafeInteger(rawMax) || rawMax < 1 || rawMax > MAX_TREE_SCAN_ENTRIES) {
    return { ok: false, message: `${prefix}maxEntries must be a safe integer between 1 and ${MAX_TREE_SCAN_ENTRIES}` }
  }
  return {
    ok: true,
    value: {
      rootPath,
      ...(ignoreDirs === undefined ? {} : { ignoreDirs }),
      ignoreHidden,
      ...(extensions === undefined ? {} : { extensions }),
      includeDirs,
      maxEntries: rawMax,
    },
  }
}
