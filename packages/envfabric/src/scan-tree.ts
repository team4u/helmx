/**
 * Single-RPC bounded directory tree snapshot (`scanNodeTree`) with 0ms offline fail-fast
 * and graceful fallback to bounded concurrent `listDir` walks for older daemons lacking `envScanTree`.
 */
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import type { ExecutionEnv, FileError } from '@earendil-works/pi-durable/env'
import {
  DEFAULT_TREE_SCAN_MAX_ENTRIES,
  MAX_TREE_SCAN_ENTRIES,
  scanLocalDirectoryTree,
  type DirScanFailure,
} from '@helmx/env-io'
import {
  HelmxError,
  normalizeTargetPath,
  pathRulesForShape,
  targetPathShape,
  targetPlatformOf,
  type EnvScanTreeEntry,
  type EnvScanTreeOptions,
  type EnvScanTreeResult,
  type NodeEnvRpcFunctions,
  type RpcResult,
} from '@helmx/protocol'

const REMOTE_SCAN_TREE_TIMEOUT_MS = 30_000
const FALLBACK_WALK_CONCURRENCY = 6

export interface ScanNodeTreeDeps {
  isOnline(nodeId: string): boolean
  nodePlatformOf(nodeId: string): string | undefined
  envFor(nodeId: string, cwd: string): ExecutionEnv
  getNodeEnvRpc(nodeId: string): NodeEnvRpcFunctions | undefined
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

function mapScanFailureToHelmxError(
  failure: Pick<DirScanFailure, 'code' | 'message'>,
  nodeId: string,
  rootPath: string,
): HelmxError {
  switch (failure.code) {
    case 'not_found':
      return new HelmxError('not_found', `directory not found on node ${nodeId}: ${rootPath}`, 404, {
        nodeId,
        path: rootPath,
      })
    case 'not_directory':
      return new HelmxError('not_a_directory', `path is not a directory on node ${nodeId}: ${rootPath}`, 400, {
        nodeId,
        path: rootPath,
      })
    case 'permission_denied':
      return new HelmxError('permission_denied', `permission denied scanning directory on node ${nodeId}: ${rootPath}`, 403, {
        nodeId,
        path: rootPath,
      })
    case 'invalid':
      return new HelmxError('validation_error', failure.message, 400, { nodeId, path: rootPath })
    case 'aborted':
      return new HelmxError('aborted', 'directory tree scan cancelled', 499, { nodeId, path: rootPath })
    default:
      return new HelmxError('node_scan_tree_failed', failure.message, 502, {
        nodeId,
        path: rootPath,
        code: failure.code,
      })
  }
}

function mapFileErrorToHelmxError(error: FileError, nodeId: string, rootPath: string): HelmxError {
  return mapScanFailureToHelmxError(
    {
      code:
        error.code === 'not_found' ||
        error.code === 'not_directory' ||
        error.code === 'permission_denied' ||
        error.code === 'invalid' ||
        error.code === 'aborted' ||
        error.code === 'is_directory'
          ? error.code
          : 'unknown',
      message: error.message,
    },
    nodeId,
    rootPath,
  )
}

function validateScanTreeInputs(
  nodeId: string,
  rootPath: string,
  opts: EnvScanTreeOptions | undefined,
): {
  ignoreDirs?: string[]
  ignoreHidden: boolean
  extensions?: string[]
  maxEntries: number
} {
  if (typeof rootPath !== 'string' || rootPath.trim() === '' || rootPath.length > 4096 || rootPath.includes('\u0000')) {
    throw new HelmxError('validation_error', 'rootPath must be a non-empty string without NUL bytes (at most 4096 chars)', 400, {
      nodeId,
    })
  }
  const ignoreHidden = opts?.ignoreHidden !== false
  let ignoreDirs: string[] | undefined
  if (opts?.ignoreDirs !== undefined) {
    if (
      !Array.isArray(opts.ignoreDirs) ||
      opts.ignoreDirs.length > 256 ||
      opts.ignoreDirs.some((d) => typeof d !== 'string' || d.length === 0 || d.length > 256)
    ) {
      throw new HelmxError('validation_error', 'ignoreDirs must be an array of at most 256 non-empty strings', 400, {
        nodeId,
      })
    }
    ignoreDirs = [...opts.ignoreDirs]
  }
  let extensions: string[] | undefined
  if (opts?.extensions !== undefined) {
    if (
      !Array.isArray(opts.extensions) ||
      opts.extensions.length > 256 ||
      opts.extensions.some((e) => typeof e !== 'string' || e.length === 0 || e.length > 64)
    ) {
      throw new HelmxError('validation_error', 'extensions must be an array of at most 256 non-empty strings', 400, {
        nodeId,
      })
    }
    extensions = [...opts.extensions]
  }
  const rawMax = opts?.maxEntries ?? DEFAULT_TREE_SCAN_MAX_ENTRIES
  if (typeof rawMax !== 'number' || !Number.isSafeInteger(rawMax) || rawMax < 1 || rawMax > MAX_TREE_SCAN_ENTRIES) {
    throw new HelmxError(
      'validation_error',
      `maxEntries must be a safe integer between 1 and ${MAX_TREE_SCAN_ENTRIES}`,
      400,
      { nodeId },
    )
  }
  return {
    ...(ignoreDirs === undefined ? {} : { ignoreDirs }),
    ignoreHidden,
    ...(extensions === undefined ? {} : { extensions }),
    maxEntries: rawMax,
  }
}

function validateRpcScanTreeResult(nodeId: string, value: unknown): EnvScanTreeResult {
  const fail = (reason: string): HelmxError =>
    new HelmxError('node_scan_tree_failed', `node ${nodeId} returned an invalid scanTree snapshot (${reason})`, 502, {
      nodeId,
    })
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw fail('not an object')
  const v = value as Record<string, unknown>
  if (!Array.isArray(v['entries'])) throw fail('entries is not an array')
  if (typeof v['truncated'] !== 'boolean') throw fail('truncated is not a boolean')
  const entries: EnvScanTreeEntry[] = []
  for (const item of v['entries']) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) throw fail('entry is not an object')
    const e = item as Record<string, unknown>
    if (typeof e['relPath'] !== 'string' || e['relPath'] === '' || e['relPath'].includes('\u0000')) {
      throw fail('entry.relPath must be a non-empty string')
    }
    if (typeof e['size'] !== 'number' || !Number.isFinite(e['size']) || e['size'] < 0) {
      throw fail('entry.size must be a non-negative finite number')
    }
    if (typeof e['mtimeMs'] !== 'number' || !Number.isFinite(e['mtimeMs'])) {
      throw fail('entry.mtimeMs must be a finite number')
    }
    entries.push({
      relPath: (e['relPath'] as string).replace(/\\/g, '/'),
      size: e['size'] as number,
      mtimeMs: e['mtimeMs'] as number,
    })
  }
  return { entries, truncated: v['truncated'] as boolean }
}

/** Race a remote RPC promise against an optional AbortSignal and hard timeout. */
async function raceWithAbortAndTimeout<T>(
  promise: Promise<T>,
  nodeId: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    throw new HelmxError('aborted', 'directory tree scan cancelled', 499, { nodeId })
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      reject(new HelmxError('timeout', `node ${nodeId} envScanTree timed out after ${timeoutMs}ms`, 504, { nodeId }))
    }, timeoutMs)
    const onAbort = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(new HelmxError('aborted', 'directory tree scan cancelled', 499, { nodeId }))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (err) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}

/**
 * Fallback bounded concurrent `listDir` BFS walk for older connected daemons that do not implement `envScanTree`.
 */
async function fallbackScanTreeViaListDir(
  deps: ScanNodeTreeDeps,
  nodeId: string,
  rootPath: string,
  shape: 'posix' | 'win32',
  opts: {
    ignoreDirs?: string[]
    ignoreHidden: boolean
    extensions?: string[]
    maxEntries: number
  },
  signal?: AbortSignal,
): Promise<EnvScanTreeResult> {
  const ctx = signal !== undefined ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT
  const env = deps.envFor(nodeId, rootPath)
  const rules = pathRulesForShape(shape)
  const ignoreDirSet = new Set(opts.ignoreDirs ?? [])
  const extSet = normalizeExtensionSet(opts.extensions)

  const checkReachable = (): void => {
    if (signal?.aborted) {
      throw new HelmxError('aborted', 'directory tree scan cancelled', 499, { nodeId, path: rootPath })
    }
    if (nodeId !== 'local' && !deps.isOnline(nodeId)) {
      throw new HelmxError('node_offline', `node ${nodeId} went offline during directory tree scan`, 409, { nodeId })
    }
  }

  checkReachable()
  const rootRes = await env.listDir(rootPath, ctx)
  if (!rootRes.ok) {
    throw mapFileErrorToHelmxError(rootRes.error, nodeId, rootPath)
  }

  const entries: EnvScanTreeEntry[] = []
  let truncated = false
  let frontier: Array<{ absDir: string; relPrefix: string }> = []

  const processListing = (
    parentAbs: string,
    relPrefix: string,
    items: readonly { name: string; kind: string; size: number; mtimeMs: number }[],
    nextDirs: Array<{ absDir: string; relPrefix: string }>,
  ): void => {
    const sorted = [...items].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const item of sorted) {
      if (truncated) return
      const name = item.name
      if (!name || name === '.' || name === '..') continue
      if (opts.ignoreHidden && name.startsWith('.')) continue
      if (item.kind === 'symlink') continue

      const relPath = relPrefix === '' ? name : `${relPrefix}/${name}`
      if (item.kind === 'directory') {
        if (ignoreDirSet.has(name)) continue
        nextDirs.push({ absDir: rules.join(parentAbs, name), relPrefix: relPath })
        continue
      }
      if (item.kind !== 'file') continue
      if (!matchesExtension(name, extSet)) continue
      if (entries.length >= opts.maxEntries) {
        truncated = true
        return
      }
      entries.push({ relPath, size: item.size, mtimeMs: item.mtimeMs })
    }
  }

  processListing(rootPath, '', rootRes.value, frontier)

  while (frontier.length > 0 && !truncated) {
    const batch = frontier
    frontier = []
    const nextLevelDirs: Array<{ absDir: string; relPrefix: string }> = []

    for (let i = 0; i < batch.length && !truncated; i += FALLBACK_WALK_CONCURRENCY) {
      checkReachable()
      const slice = batch.slice(i, i + FALLBACK_WALK_CONCURRENCY)
      const results = await Promise.all(
        slice.map(async (dir) => {
          const listed = await env.listDir(dir.absDir, ctx)
          return { dir, listed }
        }),
      )
      for (const { dir, listed } of results) {
        if (truncated) break
        if (!listed.ok) {
          if (listed.error.code === 'aborted') {
            throw mapFileErrorToHelmxError(listed.error, nodeId, rootPath)
          }
          continue
        }
        processListing(dir.absDir, dir.relPrefix, listed.value, nextLevelDirs)
      }
    }
    frontier = nextLevelDirs
  }

  return { entries, truncated }
}

function isBirpcMissingMethodError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return message.includes('[birpc] function') && message.includes('not found')
}

/**
 * Scan a directory tree on `nodeId`:
 * - 0ms offline fail-fast (`409 node_offline`) for offline remote nodes;
 * - Local node executes `scanLocalDirectoryTree` in-process;
 * - Remote node invokes single-RPC `envScanTree` with timeout/abort, falling back cleanly to
 *   bounded concurrent `listDir` walk when talking to an older daemon without `envScanTree`.
 */
export async function scanNodeTree(
  deps: ScanNodeTreeDeps,
  nodeId: string,
  rootPath: string,
  opts?: EnvScanTreeOptions,
  signal?: AbortSignal,
): Promise<EnvScanTreeResult> {
  if (signal?.aborted) {
    throw new HelmxError('aborted', 'directory tree scan cancelled', 499, { nodeId })
  }
  const validated = validateScanTreeInputs(nodeId, rootPath, opts)

  // 0ms offline fail-fast: never wait 30s for reconnect or fall back to local.
  if (nodeId !== 'local' && !deps.isOnline(nodeId)) {
    throw new HelmxError('node_offline', `node ${nodeId} is offline; cannot scan directory tree`, 409, { nodeId })
  }

  const rawPlatform = deps.nodePlatformOf(nodeId)
  const targetPlatform = rawPlatform !== undefined && rawPlatform !== '' ? targetPlatformOf(rawPlatform) : undefined
  let effectivePath = rootPath
  if (targetPlatform === 'win32' && !rootPath.startsWith('~')) {
    const normalized = normalizeTargetPath(rootPath, 'win32')
    if (!normalized.ok) {
      throw new HelmxError('validation_error', normalized.reason, 400, { nodeId, path: rootPath })
    }
    effectivePath = normalized.path
  }
  const shape: 'posix' | 'win32' = targetPlatform ?? targetPathShape(effectivePath) ?? 'posix'

  if (nodeId === 'local') {
    let localTarget = effectivePath
    if (localTarget === '~' || localTarget.startsWith('~/') || localTarget.startsWith('~\\')) {
      const ctx = signal !== undefined ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT
      const resolved = await deps.envFor('local', '/').absolutePath(localTarget, ctx)
      if (!resolved.ok) throw mapFileErrorToHelmxError(resolved.error, nodeId, rootPath)
      localTarget = resolved.value
    }
    const scanned = await scanLocalDirectoryTree(localTarget, {
      ...(validated.ignoreDirs === undefined ? {} : { ignoreDirs: validated.ignoreDirs }),
      ignoreHidden: validated.ignoreHidden,
      ...(validated.extensions === undefined ? {} : { extensions: validated.extensions }),
      maxEntries: validated.maxEntries,
      ...(signal === undefined ? {} : { signal }),
    })
    if (!scanned.ok) {
      throw mapScanFailureToHelmxError(scanned.error, nodeId, rootPath)
    }
    return scanned.value
  }

  const rpc = deps.getNodeEnvRpc(nodeId)
  if (rpc === undefined) {
    throw new HelmxError('node_offline', `node ${nodeId} is offline; cannot scan directory tree`, 409, { nodeId })
  }

  const rpcFn = rpc.envScanTree
  if (rpcFn === undefined) {
    return fallbackScanTreeViaListDir(deps, nodeId, effectivePath, shape, validated, signal)
  }

  let rawResult: RpcResult<EnvScanTreeResult> | undefined
  try {
    rawResult = await raceWithAbortAndTimeout(
      rpcFn({
        path: effectivePath,
        ...(validated.ignoreDirs === undefined ? {} : { ignoreDirs: validated.ignoreDirs }),
        ignoreHidden: validated.ignoreHidden,
        ...(validated.extensions === undefined ? {} : { extensions: validated.extensions }),
        maxEntries: validated.maxEntries,
      }),
      nodeId,
      REMOTE_SCAN_TREE_TIMEOUT_MS,
      signal,
    )
  } catch (error) {
    if (error instanceof HelmxError) throw error
    if (isBirpcMissingMethodError(error)) {
      return fallbackScanTreeViaListDir(deps, nodeId, effectivePath, shape, validated, signal)
    }
    const message = error instanceof Error ? error.message : String(error)
    throw new HelmxError('node_scan_tree_failed', `node ${nodeId} envScanTree RPC failed: ${message}`, 502, {
      nodeId,
      cause: message,
    })
  }

  // Older daemons without `envScanTree`: birpc gateway may resolve to undefined/null.
  if (rawResult === undefined || rawResult === null) {
    return fallbackScanTreeViaListDir(deps, nodeId, effectivePath, shape, validated, signal)
  }

  const envelope = rawResult as { ok?: unknown; value?: unknown; error?: unknown }
  if (typeof envelope.ok !== 'boolean') {
    throw new HelmxError('node_scan_tree_failed', `node ${nodeId} envScanTree returned invalid RPC envelope`, 502, {
      nodeId,
    })
  }
  if (!envelope.ok) {
    const errObj = envelope.error as { code?: unknown; message?: unknown } | undefined
    const code = typeof errObj?.code === 'string' && errObj.code !== '' ? errObj.code : 'unknown'
    const message =
      typeof errObj?.message === 'string' && errObj.message !== ''
        ? errObj.message
        : `envScanTree failed (${code})`
    if (code === 'not_supported') {
      return fallbackScanTreeViaListDir(deps, nodeId, effectivePath, shape, validated, signal)
    }
    throw mapScanFailureToHelmxError(
      {
        code:
          code === 'not_found' ||
          code === 'not_directory' ||
          code === 'permission_denied' ||
          code === 'invalid' ||
          code === 'aborted' ||
          code === 'is_directory'
            ? code
            : 'unknown',
        message,
      },
      nodeId,
      rootPath,
    )
  }

  return validateRpcScanTreeResult(nodeId, envelope.value)
}
