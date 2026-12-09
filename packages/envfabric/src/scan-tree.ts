/**
 * Single-RPC bounded directory tree snapshot (`scanNodeTree`) with 0ms offline fail-fast
 * and graceful fallback to bounded concurrent `listDir` walks for older daemons lacking `envScanTree`.
 */
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import type { ExecutionEnv, FileError } from '@earendil-works/pi-durable/env'
import {
  matchesExtension,
  normalizeExtensionSet,
  scanLocalDirectoryTree,
  validateScanTreeOptions,
  type DirScanFailure,
} from '@helmx/env-io'
import {
  HelmxError,
  compileValidator,
  formatValidationIssues,
  normalizeTargetPath,
  pathRulesForShape,
  s,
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

const RPC_SCAN_TREE_ENTRY_SCHEMA = s.object(
  {
    relPath: s.string({ minLength: 1, pattern: '^[^\\x00]+$' }),
    size: s.number({ minimum: 0 }),
    mtimeMs: s.number(),
  },
  { additionalProperties: true },
)

const RPC_SCAN_TREE_RESULT_VALIDATOR = compileValidator(
  s.object(
    {
      entries: s.array(RPC_SCAN_TREE_ENTRY_SCHEMA),
      dirs: s.optional(s.array(s.string({ minLength: 1, pattern: '^[^\\x00]+$' }))),
      truncated: s.boolean(),
    },
    { additionalProperties: true },
  ),
)

function validateScanTreeInputs(
  nodeId: string,
  rootPath: string,
  opts: EnvScanTreeOptions | undefined,
): {
  ignoreDirs?: string[]
  ignoreHidden: boolean
  extensions?: string[]
  includeDirs: boolean
  maxEntries: number
} {
  const res = validateScanTreeOptions(rootPath, opts, { rootFieldName: 'rootPath' })
  if (!res.ok) {
    throw new HelmxError('validation_error', res.message, 400, { nodeId })
  }
  return res.value
}

function validateRpcScanTreeResult(nodeId: string, value: unknown): EnvScanTreeResult {
  const fail = (reason: string): HelmxError =>
    new HelmxError('node_scan_tree_failed', `node ${nodeId} returned an invalid scanTree snapshot (${reason})`, 502, {
      nodeId,
    })
  if (!RPC_SCAN_TREE_RESULT_VALIDATOR.check(value)) {
    throw fail(formatValidationIssues(RPC_SCAN_TREE_RESULT_VALIDATOR.errors(value)) || 'invalid schema')
  }
  const entries: EnvScanTreeEntry[] = []
  for (const e of value.entries) {
    if (!Number.isFinite(e.size)) throw fail('entry.size must be a non-negative finite number')
    if (!Number.isFinite(e.mtimeMs)) throw fail('entry.mtimeMs must be a finite number')
    entries.push({
      relPath: e.relPath.replace(/\\/g, '/'),
      size: e.size,
      mtimeMs: e.mtimeMs,
    })
  }
  const dirs =
    value.dirs === undefined ? undefined : value.dirs.map((d) => d.replace(/\\/g, '/'))
  return { entries, ...(dirs === undefined ? {} : { dirs }), truncated: value.truncated }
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
    includeDirs: boolean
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
  const dirs: string[] | undefined = opts.includeDirs ? [] : undefined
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
        if (dirs !== undefined) {
          if (dirs.length >= opts.maxEntries) {
            truncated = true
            return
          }
          dirs.push(relPath)
        }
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

  return { entries, ...(dirs === undefined ? {} : { dirs }), truncated }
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
      ...(validated.includeDirs ? { includeDirs: true } : {}),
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
        ...(validated.includeDirs ? { includeDirs: true } : {}),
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
    if (code === 'not_supported' || (validated.includeDirs && code === 'invalid' && message.includes('includeDirs'))) {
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

  const parsed = validateRpcScanTreeResult(nodeId, envelope.value)
  if (validated.includeDirs && parsed.dirs === undefined) {
    return fallbackScanTreeViaListDir(deps, nodeId, effectivePath, shape, validated, signal)
  }
  return parsed
}
