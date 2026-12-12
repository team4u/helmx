/**
 * Single-RPC bounded directory tree snapshot (`scanNodeTree`) with 0ms offline fail-fast
 * and explicit `501 node_capability_unsupported` rejection when a remote daemon lacks `envScanTree`.
 */
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import type { ExecutionEnv, FileError } from '@earendil-works/pi-durable/env'
import {
  scanLocalDirectoryTree,
  validateScanTreeOptions,
  type DirScanFailure,
} from '@helmx/env-io'
import {
  HelmxError,
  compileValidator,
  formatValidationIssues,
  normalizeTargetPath,
  s,
  targetPlatformOf,
  type EnvScanTreeEntry,
  type EnvScanTreeOptions,
  type EnvScanTreeResult,
  type NodeEnvRpcFunctions,
} from '@helmx/protocol'
import { NodeTransportClosedError } from './ws-gateway.js'

const REMOTE_SCAN_TREE_TIMEOUT_MS = 30_000

export interface ScanNodeTreeDeps {
  isOnline(nodeId: string): boolean
  /** Whether the connected node declared `capabilities.envScanTree === true` at registration. */
  supportsEnvScanTree(nodeId: string): boolean
  nodePlatformOf(nodeId: string): string | undefined
  envFor(nodeId: string, cwd: string): ExecutionEnv
  getNodeEnvRpc(nodeId: string): NodeEnvRpcFunctions | undefined
  /** Optional remote RPC deadline override (ms; defaults to 30_000; injectable for deterministic timeout tests). */
  remoteTimeoutMs?: number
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
    promise.catch(() => undefined)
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
    timer.unref?.()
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

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'object' && error !== null && typeof (error as { message?: unknown }).message === 'string') {
    return (error as { message: string }).message
  }
  if (
    typeof error === 'object' &&
    error !== null &&
    !Array.isArray(error) &&
    Object.keys(error as Record<string, unknown>).length === 0
  ) {
    return 'remote RPC rejected without error details'
  }
  return String(error)
}

function isBirpcTimeoutError(error: unknown): error is Error {
  return error instanceof Error && /^\[birpc\] timeout on calling\b/.test(error.message)
}

function envScanTreeUnsupported(nodeId: string, cause?: string): HelmxError {
  const suffix = cause !== undefined && cause !== '' ? ` (${cause})` : ''
  return new HelmxError(
    'node_capability_unsupported',
    `node ${nodeId} daemon does not support envScanTree${suffix}`,
    501,
    {
      nodeId,
      capability: 'envScanTree',
      ...(cause !== undefined && cause !== '' ? { cause } : {}),
    },
  )
}

/**
 * Scan a directory tree on `nodeId`:
 * - 0ms offline fail-fast (`409 node_offline`) for offline remote nodes;
 * - Local node executes `scanLocalDirectoryTree` in-process;
 * - Remote node invokes single-RPC `envScanTree` with timeout/abort and fails explicitly with
 *   `501 node_capability_unsupported` when the connected daemon lacks `envScanTree`.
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

  // Capability is decided by registration handshake (`NodeCapabilities.envScanTree === true`),
  // never inferred from the birpc proxy (which exposes every property as a callable).
  if (!deps.supportsEnvScanTree(nodeId)) {
    throw envScanTreeUnsupported(nodeId)
  }

  // Runtime guard for partial/stubbed non-proxy RPC objects in unit tests.
  if (typeof rpc.envScanTree !== 'function') {
    throw envScanTreeUnsupported(nodeId)
  }

  const timeoutMs = deps.remoteTimeoutMs ?? REMOTE_SCAN_TREE_TIMEOUT_MS
  let rawResult: unknown
  try {
    rawResult = await raceWithAbortAndTimeout(
      rpc.envScanTree({
        path: effectivePath,
        ...(validated.ignoreDirs === undefined ? {} : { ignoreDirs: validated.ignoreDirs }),
        ignoreHidden: validated.ignoreHidden,
        ...(validated.extensions === undefined ? {} : { extensions: validated.extensions }),
        ...(validated.includeDirs ? { includeDirs: true } : {}),
        maxEntries: validated.maxEntries,
      }),
      nodeId,
      timeoutMs,
      signal,
    )
  } catch (error) {
    // Explicit AbortSignal cancellation always stays 499 regardless of concurrent socket state.
    if (error instanceof HelmxError && error.code === 'aborted') throw error
    const closed = (rpc as { readonly $closed?: boolean }).$closed === true
    const transportUnavailable =
      error instanceof NodeTransportClosedError || closed || !deps.isOnline(nodeId)
    if (error instanceof HelmxError) {
      // Only report 504 timeout when the original connection is still OPEN at deadline;
      // if it already entered CLOSING / closed (even before `close` fires), report 409 node_offline.
      if (error.code === 'timeout' && transportUnavailable) {
        throw new HelmxError('node_offline', `node ${nodeId} went offline during envScanTree RPC`, 409, { nodeId })
      }
      throw error
    }
    if (isBirpcTimeoutError(error)) {
      if (transportUnavailable) {
        throw new HelmxError('node_offline', `node ${nodeId} went offline during envScanTree RPC`, 409, { nodeId })
      }
      throw new HelmxError('timeout', `node ${nodeId} envScanTree timed out`, 504, { nodeId })
    }
    if (transportUnavailable) {
      throw new HelmxError('node_offline', `node ${nodeId} went offline during envScanTree RPC`, 409, { nodeId })
    }
    const message = errorMessageOf(error)
    throw new HelmxError('node_scan_tree_failed', `node ${nodeId} envScanTree RPC failed: ${message}`, 502, {
      nodeId,
      cause: message,
    })
  }

  if (rawResult === null || typeof rawResult !== 'object' || Array.isArray(rawResult)) {
    throw new HelmxError('node_scan_tree_failed', `node ${nodeId} envScanTree returned invalid RPC envelope`, 502, {
      nodeId,
    })
  }

  const envelope = rawResult as { ok?: unknown; value?: unknown; error?: unknown }
  if (typeof envelope.ok !== 'boolean') {
    throw new HelmxError('node_scan_tree_failed', `node ${nodeId} envScanTree returned invalid RPC envelope`, 502, {
      nodeId,
    })
  }
  if (!envelope.ok) {
    const errObj = envelope.error as { code?: unknown; message?: unknown } | undefined
    if (
      typeof errObj !== 'object' ||
      errObj === null ||
      Array.isArray(errObj) ||
      typeof errObj.code !== 'string' ||
      errObj.code.trim() === '' ||
      typeof errObj.message !== 'string' ||
      errObj.message.trim() === ''
    ) {
      throw new HelmxError(
        'node_scan_tree_failed',
        `node ${nodeId} envScanTree returned invalid RPC error envelope`,
        502,
        { nodeId },
      )
    }
    const code = errObj.code
    const message = errObj.message
    if (code === 'not_supported') {
      throw envScanTreeUnsupported(nodeId, message)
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
