import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import type { FileError } from '@earendil-works/pi-durable/env'
import {
  HelmxError,
  isAbsoluteTargetPath,
  pathRulesForShape,
  stripNonRootTrailingSep,
  targetPathShape,
  type NodeDirectoryEntry,
  type NodeDirectoryListing,
} from '@helmx/protocol'
import type { ExecutionTargetPort } from '../execution-ports.js'
import { assertDirectoryPath, isTildePath, normalizePathForTarget, normalizeResolvedDirPath, targetPlatformForNode } from '../target-platform.js'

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

function mapFileError(error: FileError, nodeId: string, targetPath: string): HelmxError {
  const meta = { nodeId, path: targetPath }
  switch (error.code) {
    case 'not_found': return new HelmxError('not_found', `directory not found on node ${nodeId}: ${targetPath}`, 404, meta)
    case 'not_directory': return new HelmxError('not_directory', `path is not a directory on node ${nodeId}: ${targetPath}`, 400, meta)
    case 'permission_denied': return new HelmxError('permission_denied', `permission denied reading directory on node ${nodeId}: ${targetPath}`, 403, meta)
    case 'invalid': return new HelmxError('validation_error', error.message, 400, meta)
    case 'aborted': return new HelmxError('aborted', 'directory listing cancelled', 499, meta)
    case 'not_supported': return new HelmxError('not_supported', error.message, 501, meta)
    default: return new HelmxError('node_dir_failed', error.message, 502, { ...meta, code: error.code })
  }
}

function mapUnexpectedError(error: unknown, nodeId: string, targetPath: string, signal?: AbortSignal): HelmxError {
  if (error instanceof HelmxError) return error
  if (signal?.aborted) return new HelmxError('aborted', 'directory listing cancelled', 499, { nodeId, path: targetPath })
  return new HelmxError('node_dir_failed', error instanceof Error ? error.message : String(error), 502, { nodeId, path: targetPath })
}

function compareEntries(a: NodeDirectoryEntry, b: NodeDirectoryEntry): number {
  const ah = a.name.startsWith('.'), bh = b.name.startsWith('.')
  if (ah !== bh) return ah ? 1 : -1
  return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) || a.name.localeCompare(b.name)
}

export async function listNodeDirectories(
  deps: NodeDirBrowserDeps, nodeId: string, opts: ListNodeDirectoriesOptions = {},
): Promise<NodeDirectoryListing> {
  const { path: requestedPath, signal } = opts
  const includeFiles = opts.includeFiles === true
  if (signal?.aborted) throw new HelmxError('aborted', 'directory listing cancelled', 499, { nodeId })
  if (nodeId !== 'local') {
    if (!deps.hasNode(nodeId)) throw new HelmxError('not_found', `node ${nodeId} is not registered`, 404, { nodeId })
    if (!deps.envFabric.isOnline(nodeId)) {
      throw new HelmxError('node_offline', `node ${nodeId} is offline or unreachable; cannot browse directories (never falls back to local)`, 409, { nodeId })
    }
  }
  if (requestedPath !== undefined) assertDirectoryPath(nodeId, requestedPath)

  const platformInfo = targetPlatformForNode(deps.envFabric, nodeId)
  const platform = platformInfo.known ? platformInfo.platform : undefined
  const ctx = signal ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT
  const env = deps.envFabric.envFor(nodeId, nodeId === 'local' ? deps.defaultCwd : '/')

  let home: string | undefined
  try {
    const homeRes = await env.absolutePath('~', ctx)
    if (homeRes.ok && isAbsoluteTargetPath(homeRes.value)) home = normalizeResolvedDirPath(homeRes.value, platform)
  } catch (error) {
    if (signal?.aborted) throw new HelmxError('aborted', 'directory listing cancelled', 499, { nodeId })
    if (error instanceof HelmxError && error.code === 'aborted') throw error
  }
  if (home === undefined && nodeId === 'local' && isAbsoluteTargetPath(deps.defaultCwd)) {
    home = normalizeResolvedDirPath(deps.defaultCwd, platform)
  }

  let dirPath: string
  if (requestedPath === undefined || requestedPath === '~') {
    if (home === undefined) throw new HelmxError('node_dir_unavailable', `could not resolve home directory on node ${nodeId}`, 502, { nodeId })
    dirPath = home
  } else if (isTildePath(requestedPath)) {
    try {
      const resolved = await env.absolutePath(requestedPath, ctx)
      if (!resolved.ok) throw mapFileError(resolved.error, nodeId, requestedPath)
      if (!isAbsoluteTargetPath(resolved.value)) {
        throw new HelmxError('node_dir_unavailable', `node ${nodeId} returned non-absolute path for '${requestedPath}'`, 502, { nodeId, path: requestedPath })
      }
      dirPath = normalizeResolvedDirPath(resolved.value, platform)
    } catch (error) { throw mapUnexpectedError(error, nodeId, requestedPath, signal) }
  } else {
    const norm = normalizePathForTarget(requestedPath, platformInfo)
    if (!norm.ok) throw new HelmxError('validation_error', norm.reason, 400, { nodeId, path: requestedPath, pathCode: norm.code })
    dirPath = normalizeResolvedDirPath(norm.path, platform)
  }

  const effectiveShape = platform ?? targetPathShape(dirPath) ?? 'posix'
  const rules = pathRulesForShape(effectiveShape)
  const dirs: NodeDirectoryEntry[] = [], files: NodeDirectoryEntry[] = []
  const symlinks: NodeDirectoryEntry[] = []
  let truncated = false, scannedCount = 0, filesOverflowed = false
  // A full file list must not stop the scan; later directories take priority.
  const add = (entry: NodeDirectoryEntry, kind: string) => {
    if (kind === 'directory') {
      if (dirs.length >= MAX_DIR_ENTRIES) truncated = true
      else dirs.push(includeFiles ? { ...entry, kind } : entry)
    } else if (includeFiles && kind === 'file') {
      if (files.length >= MAX_DIR_ENTRIES) filesOverflowed = true
      else files.push({ ...entry, kind })
    }
  }

  let reader: Awaited<ReturnType<typeof env.openDirReader>>
  try { reader = await env.openDirReader(dirPath, ctx) } catch (error) { throw mapUnexpectedError(error, nodeId, dirPath, signal) }
  if (!reader.ok) throw mapFileError(reader.error, nodeId, dirPath)

  const dirReader = reader.value
  try {
    let done = false
    while (!done && !truncated) {
      if (signal?.aborted) throw new HelmxError('aborted', 'directory listing cancelled', 499, { nodeId, path: dirPath })
      const batch = await dirReader.next(DIR_READER_BATCH_SIZE, ctx)
      if (!batch.ok) throw mapFileError(batch.error, nodeId, dirPath)
      for (const entry of batch.value.entries) {
        if (!entry.name || entry.name === '.' || entry.name === '..') continue
        if (++scannedCount > MAX_SCAN_ENTRIES) { truncated = true; break }
        const item = { name: entry.name, path: stripNonRootTrailingSep(rules.join(dirPath, entry.name), effectiveShape) }
        if (entry.kind === 'symlink') symlinks.push(item)
        else add(item, entry.kind)
        if (truncated) break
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
    if (symlinks.length > MAX_SYMLINK_PROBES) truncated = true
    const kinds = new Array<string | undefined>(probes.length)
    let next = 0
    await Promise.all(
      Array.from({ length: Math.min(SYMLINK_PROBE_CONCURRENCY, probes.length) }, async () => {
        while (next < probes.length) {
          const i = next++, sym = probes[i]!
          if (signal?.aborted) throw new HelmxError('aborted', 'directory listing cancelled', 499, { nodeId, path: dirPath })
          try {
            const canon = await env.canonicalPath(sym.path, ctx)
            if (!canon.ok) { if (canon.error.code === 'aborted') throw mapFileError(canon.error, nodeId, sym.path); continue }
            const info = await env.fileInfo(canon.value, ctx)
            if (!info.ok) { if (info.error.code === 'aborted') throw mapFileError(info.error, nodeId, sym.path); continue }
            kinds[i] = info.value.kind
          } catch (error) {
            if (error instanceof HelmxError && error.code === 'aborted') throw error
            if (signal?.aborted) throw new HelmxError('aborted', 'directory listing cancelled', 499, { nodeId, path: dirPath })
          }
        }
      }),
    )
    for (const [i, kind] of kinds.entries()) {
      if (kind) add({ ...probes[i]!, isSymlink: true }, kind)
    }
  } else if (symlinks.length > 0) truncated = true

  // Preserve the first 1,000 encountered files before sorting, as for directories.
  const room = MAX_DIR_ENTRIES - dirs.length
  if (filesOverflowed || files.length > room) truncated = true
  const entries = dirs.sort(compareEntries).concat(files.sort(compareEntries).slice(0, room))
  const rawParent = stripNonRootTrailingSep(rules.dirname(dirPath), effectiveShape)
  return {
    nodeId, ...(platform !== undefined ? { platform } : {}),
    path: dirPath, parent: rawParent === dirPath ? null : rawParent,
    ...(home !== undefined ? { home } : {}), entries, truncated,
  }
}
