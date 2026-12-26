/**
 * Single-RPC bounded directory tree snapshot (`scanNodeTree`) with 0ms offline fail-fast
 * and explicit `501 node_capability_unsupported` rejection when a remote daemon lacks `envScanTree`.
 */
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import type { ExecutionEnv } from '@earendil-works/pi-durable/env'
import { scanLocalDirectoryTree, validateScanTreeOptions, withinRpcDeadline } from '@helmx/env-io'
import {
  HelmxError,
  isJsonObject,
  compileValidator,
  formatValidationIssues,
  normalizeTargetPath,
  s,
  targetPlatformOf,
  type EnvScanTreeOptions,
  type EnvScanTreeResult,
  type NodeEnvRpcFunctions,
} from '@helmx/protocol'
import { mapFsError } from './fs-error.js'
import { NodeTransportClosedError } from './ws-gateway.js'

const REMOTE_SCAN_TREE_TIMEOUT_MS = 30_000

export interface ScanNodeTreeDeps {
  isOnline(nodeId: string): boolean
  supportsEnvScanTree(nodeId: string): boolean
  nodePlatformOf(nodeId: string): string | undefined
  envFor(nodeId: string, cwd: string): ExecutionEnv
  getNodeEnvRpc(nodeId: string): NodeEnvRpcFunctions | undefined
  remoteTimeoutMs?: number
}

const RPC_SCAN_TREE_RESULT_VALIDATOR = compileValidator(
  s.object(
    {
      entries: s.array(s.object({ relPath: s.string({ minLength: 1, pattern: '^[^\\x00]+$' }), size: s.number({ minimum: 0 }), mtimeMs: s.number() }, { additionalProperties: true })),
      dirs: s.optional(s.array(s.string({ minLength: 1, pattern: '^[^\\x00]+$' }))),
      truncated: s.boolean(),
    },
    { additionalProperties: true },
  ),
)

function validateRpcScanTreeResult(nodeId: string, value: unknown): EnvScanTreeResult {
  const fail = (reason: string) =>
    new HelmxError('node_scan_tree_failed', `node ${nodeId} returned an invalid scanTree snapshot (${reason})`, 502, { nodeId })
  if (!RPC_SCAN_TREE_RESULT_VALIDATOR.check(value)) {
    throw fail(formatValidationIssues(RPC_SCAN_TREE_RESULT_VALIDATOR.errors(value)) || 'invalid schema')
  }
  const entries = value.entries.map((e) => {
    if (!Number.isFinite(e.size)) throw fail('entry.size must be a non-negative finite number')
    if (!Number.isFinite(e.mtimeMs)) throw fail('entry.mtimeMs must be a finite number')
    return { relPath: e.relPath.replace(/\\/g, '/'), size: e.size, mtimeMs: e.mtimeMs }
  })
  return { entries, ...(value.dirs === undefined ? {} : { dirs: value.dirs.map((d) => d.replace(/\\/g, '/')) }), truncated: value.truncated }
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'object' && error !== null) {
    if (typeof (error as { message?: unknown }).message === 'string') return (error as { message: string }).message
    if (!Array.isArray(error) && Object.keys(error).length === 0) return 'remote RPC rejected without error details'
  }
  return String(error)
}

const envScanTreeUnsupported = (nodeId: string, cause?: string): HelmxError =>
  new HelmxError(
    'node_capability_unsupported',
    `node ${nodeId} daemon does not support envScanTree${cause ? ` (${cause})` : ''}`,
    501,
    { nodeId, capability: 'envScanTree', ...(cause ? { cause } : {}) },
  )

export async function scanNodeTree(
  deps: ScanNodeTreeDeps,
  nodeId: string,
  rootPath: string,
  opts?: EnvScanTreeOptions,
  signal?: AbortSignal,
): Promise<EnvScanTreeResult> {
  if (signal?.aborted) throw new HelmxError('aborted', 'directory tree scan cancelled', 499, { nodeId })
  const validatedRes = validateScanTreeOptions(rootPath, opts, { rootFieldName: 'rootPath' })
  if (!validatedRes.ok) throw new HelmxError('validation_error', validatedRes.message, 400, { nodeId })
  const validated = validatedRes.value
  if (nodeId !== 'local' && !deps.isOnline(nodeId)) {
    throw new HelmxError('node_offline', `node ${nodeId} is offline; cannot scan directory tree`, 409, { nodeId })
  }

  const rawPlatform = deps.nodePlatformOf(nodeId)
  let effectivePath = rootPath
  if (rawPlatform && targetPlatformOf(rawPlatform) === 'win32' && !rootPath.startsWith('~')) {
    const normalized = normalizeTargetPath(rootPath, 'win32')
    if (!normalized.ok) throw new HelmxError('validation_error', normalized.reason, 400, { nodeId, path: rootPath })
    effectivePath = normalized.path
  }

  const { rootPath: _root, includeDirs, ...filters } = validated
  const scanOpts = includeDirs ? { ...filters, includeDirs } : filters

  if (nodeId === 'local') {
    let localTarget = effectivePath
    if (localTarget === '~' || localTarget.startsWith('~/') || localTarget.startsWith('~\\')) {
      const ctx = signal !== undefined ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT
      const resolved = await deps.envFor('local', '/').absolutePath(localTarget, ctx)
      if (!resolved.ok) throw mapFsError(resolved.error, nodeId, rootPath, true)
      localTarget = resolved.value
    }
    const scanned = await scanLocalDirectoryTree(localTarget, { ...scanOpts, ...(signal === undefined ? {} : { signal }) })
    if (!scanned.ok) throw mapFsError(scanned.error, nodeId, rootPath, true)
    return scanned.value
  }

  const rpc = deps.getNodeEnvRpc(nodeId)
  if (rpc === undefined) throw new HelmxError('node_offline', `node ${nodeId} is offline; cannot scan directory tree`, 409, { nodeId })
  if (!deps.supportsEnvScanTree(nodeId) || typeof rpc.envScanTree !== 'function') throw envScanTreeUnsupported(nodeId)

  let rawResult: unknown
  try {
    const timeoutMs = deps.remoteTimeoutMs ?? REMOTE_SCAN_TREE_TIMEOUT_MS
    rawResult = await withinRpcDeadline(rpc.envScanTree({ path: effectivePath, ...scanOpts }), timeoutMs, () => {
      throw new HelmxError('timeout', `node ${nodeId} envScanTree timed out after ${timeoutMs}ms`, 504, { nodeId })
    }, { unref: true, signal, abortError: () => new HelmxError('aborted', 'directory tree scan cancelled', 499, { nodeId }) })
  } catch (error) {
    if (error instanceof HelmxError && error.code === 'aborted') throw error
    const transportUnavailable = error instanceof NodeTransportClosedError || (rpc as { readonly $closed?: boolean }).$closed === true || !deps.isOnline(nodeId)
    if (error instanceof HelmxError && (error.code !== 'timeout' || !transportUnavailable)) throw error
    if (transportUnavailable) throw new HelmxError('node_offline', `node ${nodeId} went offline during envScanTree RPC`, 409, { nodeId })
    if (error instanceof Error && /^\[birpc\] timeout on calling\b/.test(error.message)) {
      throw new HelmxError('timeout', `node ${nodeId} envScanTree timed out`, 504, { nodeId })
    }
    const message = errorMessageOf(error)
    throw new HelmxError('node_scan_tree_failed', `node ${nodeId} envScanTree RPC failed: ${message}`, 502, { nodeId, cause: message })
  }

  if (!isJsonObject(rawResult) || typeof rawResult.ok !== 'boolean') {
    throw new HelmxError('node_scan_tree_failed', `node ${nodeId} envScanTree returned invalid RPC envelope`, 502, { nodeId })
  }
  if (!rawResult.ok) {
    const errObj = rawResult.error
    if (!isJsonObject(errObj) || typeof errObj.code !== 'string' || !errObj.code.trim() || typeof errObj.message !== 'string' || !errObj.message.trim()) {
      throw new HelmxError('node_scan_tree_failed', `node ${nodeId} envScanTree returned invalid RPC error envelope`, 502, { nodeId })
    }
    if (errObj.code === 'not_supported') throw envScanTreeUnsupported(nodeId, errObj.message)
    throw mapFsError({ code: errObj.code, message: errObj.message }, nodeId, rootPath, true)
  }
  return validateRpcScanTreeResult(nodeId, rawResult.value)
}
