/**
 * Read-only node directory browser (`GET /api/nodes/:id/dirs` / `helmx nodes dirs`).
 *
 * Reuses `EnvFabric` (`ExecutionEnv` `absolutePath` / `openDirReader` / `canonicalPath` / `fileInfo`)
 * across `local` and online remote BYOM nodes without introducing new `@helmx/node` RPC methods:
 * - Unknown remote nodes fail immediately with `404 not_found`;
 * - Offline remote nodes fail immediately with `409 node_offline` (never waiting 30s or falling back to `local`);
 * - Directory enumeration is bounded (`MAX_SCAN_ENTRIES`, `MAX_DIR_ENTRIES`, `MAX_SYMLINK_PROBES`) and always closes
 *   opened `DirReader` handles;
 * - Directory symlinks are resolved via `canonicalPath` + `fileInfo` and labeled with `isSymlink: true`.
 */
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import type { FileError } from '@earendil-works/pi-durable/env'
import {
  HelmxError,
  isAbsoluteTargetPath,
  pathRulesForShape,
  targetPathShape,
  type NodeDirectoryEntry,
  type NodeDirectoryListing,
  type TargetPlatform,
} from '@helmx/protocol'
import type { ExecutionTargetPort } from '../execution-ports.js'
import { normalizePathForTarget, targetPlatformForNode } from '../target-platform.js'

const DIR_READER_BATCH_SIZE = 256
const MAX_SCAN_ENTRIES = 4_000
const MAX_DIR_ENTRIES = 1_000
const MAX_SYMLINK_PROBES = 64
const SYMLINK_PROBE_CONCURRENCY = 8

export interface NodeDirBrowserDeps {
  readonly envFabric: ExecutionTargetPort
  readonly defaultCwd: string
  readonly hasNode: (nodeId: string) => boolean
}

export interface ListNodeDirectoriesOptions {
  readonly path?: string
  readonly includeFiles?: boolean
  readonly signal?: AbortSignal
}

function isTildePath(path: string): boolean {
  return path === '~' || path.startsWith('~/') || path.startsWith('~\\')
}

function stripNonRootTrailingSep(path: string, shape: 'posix' | 'win32'): string {
  if (shape === 'posix') {
    if (path === '/') return '/'
    const trimmed = path.replace(/\/+$/, '')
    return trimmed === '' ? '/' : trimmed
  }
  if (path === '\\') return '\\'
  if (/^[A-Za-z]:[\\/]?$/.test(path)) {
    return `${path[0]!.toUpperCase()}:\\`
  }
  if (/^\\\\[^\\/]+\\[^\\/]+[\\/]?$/.test(path)) {
    const clean = path.replace(/[\\/]+$/, '')
    return `${clean}\\`
  }
  const trimmed = path.replace(/[\\/]+$/, '')
  return trimmed === '' ? '\\' : trimmed
}

function normalizeResolvedDirPath(
  path: string,
  platform: TargetPlatform | undefined,
  fallbackShape?: 'posix' | 'win32',
): string {
  const effectiveShape = platform ?? targetPathShape(path) ?? fallbackShape ?? 'posix'
  const rules = pathRulesForShape(effectiveShape)
  return stripNonRootTrailingSep(rules.normalize(path), effectiveShape)
}

function mapFileError(error: FileError, nodeId: string, targetPath: string): HelmxError {
  switch (error.code) {
    case 'not_found':
      return new HelmxError('not_found', `directory not found on node ${nodeId}: ${targetPath}`, 404, {
        nodeId,
        path: targetPath,
      })
    case 'not_directory':
      return new HelmxError('not_directory', `path is not a directory on node ${nodeId}: ${targetPath}`, 400, {
        nodeId,
        path: targetPath,
      })
    case 'permission_denied':
      return new HelmxError('permission_denied', `permission denied reading directory on node ${nodeId}: ${targetPath}`, 403, {
        nodeId,
        path: targetPath,
      })
    case 'invalid':
      return new HelmxError('validation_error', error.message, 400, {
        nodeId,
        path: targetPath,
      })
    case 'aborted':
      return new HelmxError('aborted', 'directory listing cancelled', 499, {
        nodeId,
        path: targetPath,
      })
    case 'not_supported':
      return new HelmxError('not_supported', error.message, 501, {
        nodeId,
        path: targetPath,
      })
    default:
      return new HelmxError('node_dir_failed', error.message, 502, {
        nodeId,
        path: targetPath,
        code: error.code,
      })
  }
}

function mapUnexpectedError(error: unknown, nodeId: string, targetPath: string, signal?: AbortSignal): HelmxError {
  if (error instanceof HelmxError) return error
  if (signal?.aborted) {
    return new HelmxError('aborted', 'directory listing cancelled', 499, { nodeId, path: targetPath })
  }
  const message = error instanceof Error ? error.message : String(error)
  return new HelmxError('node_dir_failed', message, 502, { nodeId, path: targetPath })
}

function compareDirectoryEntries(a: NodeDirectoryEntry, b: NodeDirectoryEntry): number {
  const aHidden = a.name.startsWith('.')
  const bHidden = b.name.startsWith('.')
  if (aHidden !== bHidden) return aHidden ? 1 : -1
  return (
    a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) ||
    a.name.localeCompare(b.name)
  )
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const workerCount = Math.min(concurrency, items.length)
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const index = nextIndex++
        results[index] = await fn(items[index]!)
      }
    }),
  )
  return results
}

export async function listNodeDirectories(
  deps: NodeDirBrowserDeps,
  nodeId: string,
  opts: ListNodeDirectoriesOptions = {},
): Promise<NodeDirectoryListing> {
  const requestedPath = opts.path
  const includeFiles = opts.includeFiles === true
  const signal = opts.signal

  if (signal?.aborted) {
    throw new HelmxError('aborted', 'directory listing cancelled', 499, { nodeId })
  }

  // Fail fast on unknown or offline remote nodes (never fall back to local or stall for 30s reconnect).
  if (nodeId !== 'local') {
    if (!deps.hasNode(nodeId)) {
      throw new HelmxError('not_found', `node ${nodeId} is not registered`, 404, { nodeId })
    }
    if (!deps.envFabric.isOnline(nodeId)) {
      throw new HelmxError(
        'node_offline',
        `node ${nodeId} is offline or unreachable; cannot browse directories (never falls back to local)`,
        409,
        { nodeId },
      )
    }
  }

  if (requestedPath !== undefined) {
    if (requestedPath.includes('\u0000') || requestedPath.trim() === '') {
      throw new HelmxError('validation_error', 'path must be a non-empty string without NUL bytes', 400, {
        nodeId,
        path: requestedPath,
      })
    }
    if (!isTildePath(requestedPath) && !isAbsoluteTargetPath(requestedPath)) {
      throw new HelmxError(
        'validation_error',
        `path must be an absolute path or '~' (got '${requestedPath}')`,
        400,
        { nodeId, path: requestedPath },
      )
    }
  }

  const platformInfo = targetPlatformForNode(deps.envFabric, nodeId)
  const platform = platformInfo.known ? platformInfo.platform : undefined
  const ctx = signal !== undefined ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT
  const fallbackBaseCwd = nodeId === 'local' ? deps.defaultCwd : '/'
  const env = deps.envFabric.envFor(nodeId, fallbackBaseCwd)

  // Best-effort resolve node home directory (`~`) for header navigation & default initial path.
  let home: string | undefined
  try {
    const homeRes = await env.absolutePath('~', ctx)
    if (homeRes.ok && isAbsoluteTargetPath(homeRes.value)) {
      home = normalizeResolvedDirPath(homeRes.value, platform)
    }
  } catch (error) {
    if (signal?.aborted) {
      throw new HelmxError('aborted', 'directory listing cancelled', 499, { nodeId })
    }
    // Ignore home probe failure when an explicit path was requested; handled below if home was needed.
    if (error instanceof HelmxError && error.code === 'aborted') throw error
  }
  if (home === undefined && nodeId === 'local' && isAbsoluteTargetPath(deps.defaultCwd)) {
    home = normalizeResolvedDirPath(deps.defaultCwd, platform)
  }

  let dirPath: string
  if (requestedPath === undefined || requestedPath === '~') {
    if (home === undefined) {
      throw new HelmxError(
        'node_dir_unavailable',
        `could not resolve home directory on node ${nodeId}`,
        502,
        { nodeId },
      )
    }
    dirPath = home
  } else if (isTildePath(requestedPath)) {
    try {
      const resolved = await env.absolutePath(requestedPath, ctx)
      if (!resolved.ok) {
        throw mapFileError(resolved.error, nodeId, requestedPath)
      }
      if (!isAbsoluteTargetPath(resolved.value)) {
        throw new HelmxError('node_dir_unavailable', `node ${nodeId} returned non-absolute path for '${requestedPath}'`, 502, {
          nodeId,
          path: requestedPath,
        })
      }
      dirPath = normalizeResolvedDirPath(resolved.value, platform)
    } catch (error) {
      throw mapUnexpectedError(error, nodeId, requestedPath, signal)
    }
  } else {
    const normalized = normalizePathForTarget(requestedPath, platformInfo)
    if (!normalized.ok) {
      throw new HelmxError('validation_error', normalized.reason, 400, {
        nodeId,
        path: requestedPath,
        pathCode: normalized.code,
      })
    }
    dirPath = normalizeResolvedDirPath(normalized.path, platform)
  }

  const effectiveShape = platform ?? targetPathShape(dirPath) ?? 'posix'
  const rules = pathRulesForShape(effectiveShape)

  const dirs: NodeDirectoryEntry[] = []
  const files: NodeDirectoryEntry[] = []
  const symlinks: Array<{ name: string; path: string }> = []
  let truncated = false
  let filesOverflowed = false
  let scannedCount = 0

  let reader: Awaited<ReturnType<typeof env.openDirReader>> | undefined
  try {
    reader = await env.openDirReader(dirPath, ctx)
  } catch (error) {
    throw mapUnexpectedError(error, nodeId, dirPath, signal)
  }

  if (!reader.ok) {
    throw mapFileError(reader.error, nodeId, dirPath)
  }

  const dirReader = reader.value
  try {
    let done = false
    while (!done && !truncated) {
      if (signal?.aborted) {
        throw new HelmxError('aborted', 'directory listing cancelled', 499, { nodeId, path: dirPath })
      }
      const batch = await dirReader.next(DIR_READER_BATCH_SIZE, ctx)
      if (!batch.ok) {
        throw mapFileError(batch.error, nodeId, dirPath)
      }
      for (const entry of batch.value.entries) {
        if (!entry.name || entry.name === '.' || entry.name === '..') continue
        scannedCount += 1
        if (scannedCount > MAX_SCAN_ENTRIES) {
          truncated = true
          break
        }
        const entryPath = stripNonRootTrailingSep(rules.join(dirPath, entry.name), effectiveShape)
        if (entry.kind === 'directory') {
          if (dirs.length >= MAX_DIR_ENTRIES) {
            truncated = true
            break
          }
          dirs.push({
            name: entry.name,
            path: entryPath,
            ...(includeFiles ? { kind: 'directory' as const } : {}),
          })
        } else if (includeFiles && entry.kind === 'file') {
          if (files.length >= MAX_DIR_ENTRIES) {
            // Keep scanning so subdirectories appearing later are never crowded out by files.
            filesOverflowed = true
            continue
          }
          files.push({ name: entry.name, path: entryPath, kind: 'file' })
        } else if (entry.kind === 'symlink') {
          symlinks.push({ name: entry.name, path: entryPath })
        }
      }
      done = batch.value.done
    }
  } catch (error) {
    throw mapUnexpectedError(error, nodeId, dirPath, signal)
  } finally {
    await dirReader.close(BACKGROUND_CONTEXT).catch(() => undefined)
  }

  if (symlinks.length > 0 && dirs.length < MAX_DIR_ENTRIES) {
    const probes = symlinks.slice(0, MAX_SYMLINK_PROBES)
    if (symlinks.length > MAX_SYMLINK_PROBES) {
      truncated = true
    }
    const resolvedSymlinks = await mapWithConcurrency(probes, SYMLINK_PROBE_CONCURRENCY, async (sym) => {
      if (signal?.aborted) {
        throw new HelmxError('aborted', 'directory listing cancelled', 499, { nodeId, path: dirPath })
      }
      try {
        const canon = await env.canonicalPath(sym.path, ctx)
        if (!canon.ok) {
          if (canon.error.code === 'aborted') throw mapFileError(canon.error, nodeId, sym.path)
          return undefined
        }
        const info = await env.fileInfo(canon.value, ctx)
        if (!info.ok) {
          if (info.error.code === 'aborted') throw mapFileError(info.error, nodeId, sym.path)
          return undefined
        }
        if (info.value.kind === 'directory') {
          return {
            name: sym.name,
            path: sym.path,
            ...(includeFiles ? { kind: 'directory' as const } : {}),
            isSymlink: true,
          } satisfies NodeDirectoryEntry
        }
        if (includeFiles && info.value.kind === 'file') {
          return {
            name: sym.name,
            path: sym.path,
            kind: 'file',
            isSymlink: true,
          } satisfies NodeDirectoryEntry
        }
        return undefined
      } catch (error) {
        if (error instanceof HelmxError && error.code === 'aborted') throw error
        if (signal?.aborted) {
          throw new HelmxError('aborted', 'directory listing cancelled', 499, { nodeId, path: dirPath })
        }
        return undefined
      }
    })
    for (const symEntry of resolvedSymlinks) {
      if (symEntry === undefined) continue
      if (symEntry.kind === 'file') {
        if (files.length >= MAX_DIR_ENTRIES) {
          filesOverflowed = true
        } else {
          files.push(symEntry)
        }
        continue
      }
      if (dirs.length >= MAX_DIR_ENTRIES) {
        truncated = true
        continue
      }
      dirs.push(symEntry)
    }
  } else if (symlinks.length > 0 && dirs.length >= MAX_DIR_ENTRIES) {
    truncated = true
  }

  dirs.sort(compareDirectoryEntries)
  let entries: NodeDirectoryEntry[]
  if (!includeFiles) {
    entries = dirs
  } else {
    files.sort(compareDirectoryEntries)
    const remainingSlots = Math.max(0, MAX_DIR_ENTRIES - dirs.length)
    const keptFiles = files.slice(0, remainingSlots)
    if (filesOverflowed || keptFiles.length < files.length) {
      truncated = true
    }
    entries = [...dirs, ...keptFiles]
  }

  const rawParent = stripNonRootTrailingSep(rules.dirname(dirPath), effectiveShape)
  const parent = rawParent === dirPath ? null : rawParent

  return {
    nodeId,
    ...(platform !== undefined ? { platform } : {}),
    path: dirPath,
    parent,
    ...(home !== undefined ? { home } : {}),
    entries,
    truncated,
  }
}
