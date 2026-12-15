/**
 * Tolerant bounded-BFS local directory tree scanner (`scanLocalDirectoryTree`) and option validator.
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

/** Normalize an extension allowlist to lowercase `.`-prefixed suffixes. */
export function normalizeExtensionSet(extensions: readonly string[] | undefined): ReadonlySet<string> | undefined {
  if (!extensions?.length) return undefined
  const set = new Set<string>()
  for (const raw of extensions) {
    const trimmed = raw.trim().toLowerCase()
    if (trimmed) set.add(trimmed.startsWith('.') ? trimmed : `.${trimmed}`)
  }
  return set.size > 0 ? set : undefined
}

/** Whether `name` carries one of `extSet` suffixes (hidden dotfiles like `.gitignore` have no extension). */
export function matchesExtension(name: string, extSet: ReadonlySet<string> | undefined): boolean {
  if (extSet === undefined) return true
  const dot = name.lastIndexOf('.')
  return dot > 0 && extSet.has(name.slice(dot).toLowerCase())
}

/** Scan a local directory tree with bounded BFS, POSIX `/` relPaths, no symlink following, and tolerant error skipping. */
export async function scanLocalDirectoryTree(
  rootDir: string,
  opts: ScanLocalTreeOptions = {},
): Promise<DirScanResult<EnvScanTreeResult>> {
  const { signal } = opts
  if (signal?.aborted) return { ok: false, error: abortedDirScanFailure(rootDir) }
  if (typeof rootDir !== 'string' || rootDir.trim() === '' || rootDir.includes('\u0000')) {
    return { ok: false, error: { code: 'invalid', message: 'rootDir must be a non-empty string without NUL bytes', path: String(rootDir) } }
  }
  const rawMax = opts.maxEntries ?? DEFAULT_TREE_SCAN_MAX_ENTRIES
  if (!Number.isSafeInteger(rawMax) || rawMax < 1) {
    return { ok: false, error: { code: 'invalid', message: 'maxEntries must be a positive safe integer', path: rootDir } }
  }
  const maxEntries = Math.min(rawMax, MAX_TREE_SCAN_ENTRIES)
  const ignoreHidden = opts.ignoreHidden !== false
  const ignoreDirSet = new Set((opts.ignoreDirs ?? []).filter((d) => typeof d === 'string' && d.length > 0))
  const extSet = normalizeExtensionSet(opts.extensions)
  const dirs = opts.includeDirs === true ? ([] as string[]) : undefined

  let rootStats: Stats
  try {
    rootStats = await stat(rootDir)
  } catch (error) {
    return { ok: false, error: toDirScanFailure(error, rootDir) }
  }
  if (!rootStats.isDirectory()) {
    return { ok: false, error: { code: 'not_directory', message: `path is not a directory: ${rootDir}`, path: rootDir } }
  }

  const entries: EnvScanTreeEntry[] = []
  let truncated = false
  const queue: Array<{ absDir: string; relPrefix: string }> = [{ absDir: rootDir, relPrefix: '' }]

  for (let head = 0; head < queue.length && !truncated; head += 1) {
    if (signal?.aborted) return { ok: false, error: abortedDirScanFailure(rootDir) }
    const current = queue[head]!
    let dirents: Dirent[]
    try {
      dirents = await readdir(current.absDir, { withFileTypes: true })
    } catch (error) {
      if (current.relPrefix === '') return { ok: false, error: toDirScanFailure(error, rootDir) }
      continue
    }
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

    for (const dirent of dirents) {
      if (signal?.aborted) return { ok: false, error: abortedDirScanFailure(rootDir) }
      const { name } = dirent
      if (name === '.' || name === '..' || (ignoreHidden && name.startsWith('.')) || dirent.isSymbolicLink()) continue

      const absEntry = join(current.absDir, name)
      const relPath = current.relPrefix === '' ? name : `${current.relPrefix}/${name}`
      let isDir = dirent.isDirectory()
      let isFile = dirent.isFile()
      let cachedStats: Stats | undefined

      if (!isDir && !isFile) {
        try { cachedStats = await lstat(absEntry) } catch { continue }
        if (cachedStats.isSymbolicLink()) continue
        isDir = cachedStats.isDirectory()
        isFile = cachedStats.isFile()
      }

      if (isDir) {
        if (ignoreDirSet.has(name)) continue
        if (dirs !== undefined) {
          if (dirs.length >= maxEntries) { truncated = true; break }
          dirs.push(relPath)
        }
        queue.push({ absDir: absEntry, relPrefix: relPath })
        continue
      }
      if (!isFile || !matchesExtension(name, extSet)) continue
      if (entries.length >= maxEntries) { truncated = true; break }

      let fileStats = cachedStats
      if (fileStats === undefined) {
        try { fileStats = await lstat(absEntry) } catch { continue }
        if (fileStats.isSymbolicLink() || !fileStats.isFile()) continue
      }
      entries.push({ relPath, size: fileStats.size, mtimeMs: fileStats.mtimeMs })
    }
  }

  return { ok: true, value: { entries, ...(dirs === undefined ? {} : { dirs }), truncated } }
}

export interface ValidatedScanTreeOptions {
  readonly rootPath: string
  readonly ignoreDirs?: string[]
  readonly ignoreHidden: boolean
  readonly extensions?: string[]
  readonly includeDirs: boolean
  readonly maxEntries: number
}

const ALLOWED_SCAN_TREE_KEYS = new Set(['path', 'ignoreDirs', 'ignoreHidden', 'extensions', 'includeDirs', 'maxEntries'])

function validateStringList(
  raw: unknown,
  field: string,
  maxLen: number,
  prefix: string,
): { ok: true; value: string[] | undefined } | { ok: false; message: string } {
  if (raw === undefined) return { ok: true, value: undefined }
  if (!Array.isArray(raw) || raw.length > 256 || raw.some((s) => typeof s !== 'string' || s.length === 0 || s.length > maxLen)) {
    return { ok: false, message: `${prefix}${field} must be an array of at most 256 non-empty strings` }
  }
  return { ok: true, value: [...(raw as string[])] }
}

export function validateScanTreeOptions(
  rootPath: unknown,
  opts: EnvScanTreeOptions | Record<string, unknown> | undefined,
  config: { label?: string; rootFieldName?: string; rejectUnknownKeys?: boolean } = {},
): { ok: true; value: ValidatedScanTreeOptions } | { ok: false; message: string } {
  const prefix = config.label ? `${config.label} ` : ''
  const record = opts as Record<string, unknown> | undefined
  if (config.rejectUnknownKeys && record !== undefined) {
    const unknown = Object.keys(record).filter((k) => !ALLOWED_SCAN_TREE_KEYS.has(k))
    if (unknown.length > 0) return { ok: false, message: `${prefix}rejects unknown field(s): ${unknown.join(', ')}` }
  }
  if (typeof rootPath !== 'string' || rootPath.trim() === '' || rootPath.length > 4096 || rootPath.includes('\u0000')) {
    return { ok: false, message: `${prefix}${config.rootFieldName ?? 'rootPath'} must be a non-empty string without NUL bytes (at most 4096 chars)` }
  }
  for (const flag of ['ignoreHidden', 'includeDirs'] as const) {
    if (record?.[flag] !== undefined && typeof record[flag] !== 'boolean') {
      return { ok: false, message: `${prefix}${flag} must be a boolean` }
    }
  }
  const ignoreDirs = validateStringList(record?.['ignoreDirs'], 'ignoreDirs', 256, prefix)
  if (!ignoreDirs.ok) return ignoreDirs
  const extensions = validateStringList(record?.['extensions'], 'extensions', 64, prefix)
  if (!extensions.ok) return extensions
  const rawMax = record?.['maxEntries'] ?? DEFAULT_TREE_SCAN_MAX_ENTRIES
  if (typeof rawMax !== 'number' || !Number.isSafeInteger(rawMax) || rawMax < 1 || rawMax > MAX_TREE_SCAN_ENTRIES) {
    return { ok: false, message: `${prefix}maxEntries must be a safe integer between 1 and ${MAX_TREE_SCAN_ENTRIES}` }
  }
  return {
    ok: true,
    value: {
      rootPath,
      ...(ignoreDirs.value === undefined ? {} : { ignoreDirs: ignoreDirs.value }),
      ignoreHidden: record?.['ignoreHidden'] !== false,
      ...(extensions.value === undefined ? {} : { extensions: extensions.value }),
      includeDirs: record?.['includeDirs'] === true,
      maxEntries: rawMax,
    },
  }
}
