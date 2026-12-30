/**
 * Environment orchestration (`EnvFabric`): splits `execution` (session runtime port) and
 * `control` (node control plane + HTTP WS gateways) cleanly without exposing `NodeRegistry`.
 */
import type { ExecutionEnv } from '@earendil-works/pi-durable/env'
import { BACKGROUND_CONTEXT, withAbortSignal, type Context } from '@earendil-works/chord/context'
import { createNodePathUsageIo, scanPathUsage, validatePosixScanPath } from '@helmx/env-io'
import {
  HelmxError,
  MANUAL_NODE_UPGRADE,
  errorMessageOf,
  isJsonObject,
  omitUndefined,
  targetPathShape,
  type EnvScanTreeOptions,
  type EnvScanTreeResult,
  type HelmxHostReadOnlyGitHistoryApi,
  type NodeEnvRpcFunctions,
  type NodePathUsage,
  type NodePathUsageProcess,
  type NodeTunnelTarget,
  type NodeUpgradeCheckInput,
  type NodeUpgradeCheckResult,
  type NodeUpgradeResult,
  type NodeUpgradeRpcInput,
  type OpenPipeProcessInput,
  type PipeProcessHandle,
  type RpcResult,
  type ScopedFsTarget,
  type ScopedNodeFs,
  type TargetPathRef,
} from '@helmx/protocol'
import { once } from 'node:events'
import net from 'node:net'
import type { Duplex } from 'node:stream'
import type { Server as HttpServer } from 'node:http'
import type { EnvOptionsComposer } from './env-types.js'
import { createLocalExecutionEnv } from './local-host-env.js'
import { normalizeOpenPipeProcessInput, openLocalPipeProcess } from './local-pipe.js'
import { createReadOnlyGitHistory } from './readonly-git.js'
import { NodeRegistry, normalizeTunnelTarget, projectNodeMetadata, type NodeMetadata } from './registry.js'
import { createWatchPool } from './watch-pool.js'
import { RemoteExecutionEnv } from './remote-env.js'
import { scanNodeTree } from './scan-tree.js'
import { createScopedExecutionEnv, type EnvTarget, type ScopedExecutionEnv } from './scoped-env.js'
import { createScopedNodeFs, createTargetLock } from './scoped-fs.js'
import { attachNodeWsGateway, NodeTransportClosedError } from './ws-gateway.js'
import { attachNodePipeGateway, attachNodeTunnelGateway } from './ws-stream-gateway.js'

interface EnvFabricOptions {
  hubPlatform?: () => string | undefined
  authenticate?: (nodeId: string, token: string) => boolean | Promise<boolean>
  heartbeatIntervalMs?: number
  heartbeatTimeoutMs?: number
  envOptions?: EnvOptionsComposer
  cliBinDir?: () => string | undefined
  remoteRpcWaitTimeoutMs?: number
  logReleaseError?: (message: string) => void
}

interface EnvTargetSnapshot {
  key: string
  nodeId: string
  cwd: string
  conversationId: number
}

export interface ExecutionPort {
  envFor(nodeId: string, cwd: string): ExecutionEnv
  envForTarget(target: EnvTarget): ScopedExecutionEnv
  isOnline(nodeId: string): boolean
  waitForOnline(nodeId: string, context: Context): Promise<boolean>
  getNodeHubUrl(nodeId: string): string | undefined
  hubPlatform(): string
  nodePlatformOf(nodeId: string): string | undefined
  openTunnel(nodeId: string, target: NodeTunnelTarget, signal?: AbortSignal): Promise<Duplex>
  openPipeProcess(nodeId: string, input: OpenPipeProcessInput, signal?: AbortSignal): Promise<PipeProcessHandle>
  inspectPathUsage(nodeId: string, path: string, signal?: AbortSignal): Promise<NodePathUsage>
  scanTree(nodeId: string, rootPath: string, opts?: EnvScanTreeOptions, signal?: AbortSignal): Promise<EnvScanTreeResult>
  withTargetLock<T>(target: TargetPathRef, fn: () => Promise<T>, opts?: { signal?: AbortSignal }): Promise<T>
  scopedFs(target: ScopedFsTarget): ScopedNodeFs
  readonly readOnlyGitHistory: HelmxHostReadOnlyGitHistoryApi
  evictConversation(conversationId: number): void
}

export interface NodeGatewayHandle {
  close(): Promise<void>
}

export type NodeUpgradeCallOutcome =
  | { readonly kind: 'reply'; readonly value: RpcResult<NodeUpgradeResult> | undefined }
  | { readonly kind: 'transportClosed' }

export interface NodeControlPort extends Pick<NodeRegistry,
  | 'disconnect' | 'onNodeChanged' | 'onNodeHealthUpdated' | 'heartbeatTimeoutMs'
  | 'hasUpgradeWaiter' | 'beginUpgrade' | 'hasActiveTunnels' | 'hasBlockingPipes' | 'hasActiveOutputSinks'
> {
  get(nodeId: string): NodeMetadata | undefined
  list(): NodeMetadata[]
  checkUpgrade(nodeId: string, input: NodeUpgradeCheckInput): Promise<RpcResult<NodeUpgradeCheckResult> | undefined>
  requestUpgrade(nodeId: string, input: NodeUpgradeRpcInput): Promise<NodeUpgradeCallOutcome>
  attach(server: HttpServer): NodeGatewayHandle
}

export interface EnvFabric {
  readonly execution: ExecutionPort
  readonly control: NodeControlPort
  debugBaseCount(): number
  debugBases(): EnvTargetSnapshot[]
  dispose(): Promise<void>
}

const internalRegistries = new WeakMap<EnvFabric, NodeRegistry>()

export function internalRegistryOf(fabric: EnvFabric): NodeRegistry {
  const registry = internalRegistries.get(fabric)
  if (!registry) throw new Error('envfabric: internal registry lookup failed (fabric not created by createEnvFabric)')
  return registry
}

function validatePathUsageSnapshot(nodeId: string, expectedPath: string, value: unknown): NodePathUsage {
  const fail = (reason: string) =>
    new HelmxError('node_path_usage_failed', `node ${nodeId} returned an invalid process-usage snapshot (${reason}); refusing to use it`, 502, { nodeId, expectedPath })
  if (!isJsonObject(value)) throw fail('not an object')
  const { path, processes: raw, matchedTotal, processesTruncated: truncated, complete, unobservable = 0, diagnostics } = value
  if (path !== expectedPath) throw fail(`path does not match request (expected ${JSON.stringify(expectedPath)}, got ${JSON.stringify(String(path))})`)
  if (!Array.isArray(raw)) throw fail('processes is not an array')
  if (raw.length > 512) throw fail('processes exceeds array cap of 512')
  const processes: NodePathUsageProcess[] = []
  const seenPids = new Set<number>()
  for (const entry of raw) {
    if (!isJsonObject(entry)) throw fail('processes item is not an object')
    const { pid, source, path, name } = entry
    if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) throw fail('pid is not a positive integer')
    if (seenPids.has(pid)) throw fail(`processes contains duplicate PID ${pid} (multiple references per process must be deduplicated)`)
    seenPids.add(pid)
    if (source !== 'cwd' && source !== 'fd') throw fail('source is not cwd|fd')
    if (typeof path !== 'string' || path === '') throw fail('process path is not a non-empty string')
    if (name !== undefined && typeof name !== 'string') throw fail('name is not a string')
    processes.push(omitUndefined({ pid, name, source, path }))
  }
  if (typeof matchedTotal !== 'number' || !Number.isSafeInteger(matchedTotal) || matchedTotal < 0) throw fail('matchedTotal is not a non-negative integer')
  if (typeof truncated !== 'boolean') throw fail('processesTruncated is not a boolean')
  if (matchedTotal < processes.length) throw fail(`matchedTotal (${matchedTotal}) is less than list length (${processes.length})`)
  if (truncated && matchedTotal <= processes.length) throw fail(`processesTruncated=true but matchedTotal (${matchedTotal}) does not exceed list length (${processes.length})`)
  if (!truncated && matchedTotal !== processes.length) throw fail(`not truncated, but matchedTotal (${matchedTotal}) disagrees with list length (${processes.length})`)
  if (typeof complete !== 'boolean') throw fail('complete is not a boolean')
  if (typeof unobservable !== 'number' || !Number.isSafeInteger(unobservable) || unobservable < 0) throw fail('unobservable is not a non-negative integer')
  if (!Array.isArray(diagnostics)) throw fail('diagnostics is not an array')
  if (diagnostics.length > 128) throw fail('diagnostics exceeds array cap of 128')
  if (diagnostics.some(d => typeof d !== 'string')) throw fail('diagnostics item is not a string')
  return { path, processes, matchedTotal, processesTruncated: truncated, complete, unobservable, diagnostics }
}

function validatePathUsageArgument(path: string): { ok: true; shape: 'posix' | 'win32'; value: string } | { ok: false; message: string } {
  if (typeof path !== 'string' || path.length === 0) return { ok: false, message: 'path must be a non-empty string' }
  if (path.includes('\u0000')) return { ok: false, message: 'path contains a NUL byte' }
  if (path.length > 4096) return { ok: false, message: `path exceeds 4096 characters (got ${path.length})` }
  if (targetPathShape(path) === 'win32') return { ok: true, shape: 'win32', value: path }
  const normalized = validatePosixScanPath(path)
  return normalized.ok ? { ok: true, shape: 'posix', value: normalized.value } : normalized
}

async function connectLocalTunnel(host: string, port: number, signal?: AbortSignal): Promise<Duplex> {
  const details = { nodeId: 'local', host, port }
  const cancelled = () => new HelmxError('aborted', 'local tunnel cancelled', 499, details)
  if (signal?.aborted) throw cancelled()
  const socket = net.connect({ host, port })
  try {
    await once(socket, 'connect', { signal })
    return socket
  } catch (error) {
    socket.destroy()
    if (error instanceof Error && error.name === 'AbortError' && signal?.aborted) throw cancelled()
    const message = errorMessageOf(error)
    throw new HelmxError('node_tunnel_connect_failed', `local TCP connect to ${host}:${port} failed: ${message}`, 502, details)
  }
}

const isBirpcMethodNotFound = (error: unknown): error is Error =>
  error instanceof Error && /^\[birpc\] function "[^"]+" not found$/.test(error.message)

export function createEnvFabric(options: EnvFabricOptions): EnvFabric {
  const { envOptions, cliBinDir } = options
  const logReleaseError = options.logReleaseError ?? ((m: string) => console.error(`[helmx] env fabric: ${m}`))
  const bases = new Map<string, ExecutionEnv>()
  const closing = new AbortController()
  const localTunnels = new Set<Duplex>()
  const localPipes = new Set<PipeProcessHandle>()
  const registry = new NodeRegistry({
    authenticate: options.authenticate ?? (() => false),
    heartbeatIntervalMs: options.heartbeatIntervalMs,
    heartbeatTimeoutMs: options.heartbeatTimeoutMs,
    onError: (ctx, err) => logReleaseError(`${ctx}: ${errorMessageOf(err)}`),
  })
  const hubPlatform = (): string => options.hubPlatform?.() || process.platform
  const createBackend = (nodeId: string, cwd: string) => nodeId === 'local'
    ? createLocalExecutionEnv({ cwd })
    : new RemoteExecutionEnv(registry, { nodeId, cwd, rpcWaitTimeoutMs: options.remoteRpcWaitTimeoutMs })
  const watches = createWatchPool(logReleaseError, createBackend)
  // Eviction can drop a directory while commands are still running. Retain only active owners for shutdown.
  const running = new Set<ExecutionEnv>()
  const freshBase = (nodeId: string, cwd: string) => {
    const owner = watches.bind(nodeId, createBackend(nodeId, cwd))
    const exec = owner.exec.bind(owner)
    let active = 0
    owner.exec = async (command, opts, ctx) => {
      const signal = ctx.abortSignal ? AbortSignal.any([ctx.abortSignal, closing.signal]) : closing.signal
      active++
      running.add(owner)
      try { return await exec(command, opts, withAbortSignal(signal, ctx)) } finally {
        if (--active === 0) running.delete(owner)
      }
    }
    return owner
  }

  const isNodeTransportOpen = (nodeId: string): boolean => {
    const conn = registry.get(nodeId)
    return conn !== undefined && conn.protocol.rpcVersion !== null && conn.socket.readyState === conn.socket.OPEN
  }

  const execution: ExecutionPort = {
    envFor: freshBase,
    envForTarget(target) {
      const { nodeId, conversationId } = target
      const owner = freshBase(nodeId, target.cwd)
      if (conversationId === undefined) return createScopedExecutionEnv(owner, target, envOptions, { cliBinDir })
      const keyFor = (cwd: string) => `${nodeId}\u0000${cwd}\u0000${conversationId}`
      const filesForCwd = (cwd: string, previous?: ExecutionEnv) => {
        // A retained scope must not repopulate the cache after eviction or disposal.
        if (closing.signal.aborted || (previous && bases.get(keyFor(previous.cwd)) !== previous)) return createBackend(nodeId, cwd)
        const key = keyFor(cwd)
        const base = bases.get(key) ?? createBackend(nodeId, cwd)
        bases.set(key, base)
        return base
      }
      return createScopedExecutionEnv(owner, target, envOptions, { cliBinDir, filesForCwd })
    },
    isOnline: (nodeId) => nodeId === 'local' || registry.getNodeEnvRpc(nodeId) !== undefined,
    waitForOnline: async (nodeId, ctx) => nodeId === 'local' || (await registry.waitForNodeOnline(nodeId, ctx)) !== undefined,
    getNodeHubUrl: (nodeId) => (nodeId === 'local' ? undefined : registry.get(nodeId)?.hubUrl),
    nodePlatformOf: (nodeId) => (nodeId === 'local' ? hubPlatform() : registry.get(nodeId)?.platform || undefined),
    hubPlatform,

    async openTunnel(nodeId, target, signal) {
      // The remote registry owns validation on the live path. Preserve validation precedence on cancellation.
      if (signal?.aborted || closing.signal.aborted) normalizeTunnelTarget(target)
      if (signal?.aborted) throw new HelmxError('aborted', 'tunnel establishment cancelled', 499, { nodeId })
      if (closing.signal.aborted) throw new HelmxError('node_offline', 'node tunnel service is closed', 409, { nodeId })
      if (nodeId !== 'local') return registry.openTunnel(nodeId, target, signal)
      const normalized = normalizeTunnelTarget(target)
      const duplex = await connectLocalTunnel(normalized.host ?? '127.0.0.1', normalized.port, signal ? AbortSignal.any([signal, closing.signal]) : closing.signal)
      if (closing.signal.aborted || signal?.aborted) { duplex.destroy(); throw new HelmxError('aborted', 'tunnel establishment cancelled', 499, { nodeId }) }
      localTunnels.add(duplex)
      duplex.once('close', () => localTunnels.delete(duplex))
      return duplex
    },

    async openPipeProcess(nodeId, input, signal) {
      if (signal?.aborted || closing.signal.aborted) normalizeOpenPipeProcessInput(input)
      if (signal?.aborted) throw new HelmxError('aborted', 'pipe process establishment cancelled', 499, { nodeId })
      if (closing.signal.aborted) throw new HelmxError('node_offline', 'node pipe service is closed', 409, { nodeId })
      if (nodeId !== 'local') return registry.openPipeProcess(nodeId, input, signal)
      const handle = await openLocalPipeProcess(input, { signal: signal ? AbortSignal.any([signal, closing.signal]) : closing.signal, cliBinDir })
      if (closing.signal.aborted || signal?.aborted) { handle.close(); throw new HelmxError('aborted', 'pipe process establishment cancelled', 499, { nodeId }) }
      localPipes.add(handle)
      const release = () => localPipes.delete(handle)
      void handle.exited.then(release, release)
      return handle
    },

    async inspectPathUsage(nodeId, targetPath, signal) {
      if (signal?.aborted) throw new HelmxError('aborted', 'path usage scan cancelled', 499, { nodeId })
      const argument = validatePathUsageArgument(targetPath)
      if (!argument.ok) throw new HelmxError('validation_error', `invalid path usage scan argument: ${argument.message}`, 400, { nodeId })
      let rpc: NodeEnvRpcFunctions | undefined
      if (nodeId !== 'local') {
        rpc = registry.getNodeEnvRpc(nodeId)
        if (!rpc) throw new HelmxError('node_offline', `node ${nodeId} is offline; cannot establish IPC channel`, 409, { nodeId })
      }
      const platform = execution.nodePlatformOf(nodeId)
      if (platform && platform !== 'linux') {
        throw new HelmxError('path_usage_not_supported', `node ${nodeId} platform '${platform}' does not support process usage scanning (currently Linux /proc only); cannot verify zero usage for target path`, 501, { nodeId, platform })
      }
      if (argument.shape === 'win32') {
        throw new HelmxError('path_usage_not_supported', `node ${nodeId} target path uses Windows shape ('win32'), which does not support process usage scanning (currently Linux /proc only); cannot verify zero usage for target path`, 501, { nodeId, platform: platform ?? 'win32' })
      }
      const expectedPath = argument.value
      if (nodeId === 'local') {
        const result = await scanPathUsage(expectedPath, { io: createNodePathUsageIo(), platform: hubPlatform(), signal })
        if (result.ok) return result.value
        const { code, message } = result.error
        if (code === 'invalid') throw new HelmxError('validation_error', `invalid path usage scan argument: ${message}`, 400, { nodeId })
        if (code === 'permission_denied') throw new HelmxError('node_path_usage_failed', `local process usage scan failed (permission denied): ${message}`, 502, { nodeId, code: 'permission_denied' })
        if (code === 'not_supported') throw new HelmxError('path_usage_not_supported', `Hub platform '${hubPlatform()}' does not support process usage scanning (currently Linux /proc only; refusing to fabricate cross-platform result); cannot verify zero usage for target path`, 501, { nodeId, platform: hubPlatform() })
        if (code === 'aborted') throw new HelmxError('aborted', message, 499, { nodeId })
        throw new HelmxError('node_path_usage_failed', `local process usage scan failed: ${message}`, 502, { nodeId })
      }
      const unsupported = (details?: { cause: string }) =>
        new HelmxError('path_usage_not_supported', `node ${nodeId} daemon does not support envPathUsage (outdated version?); cannot verify zero usage and will not fall back to local scan`, 501, { nodeId, ...(details ?? {}) })
      const fn = rpc!.envPathUsage
      if (!registry.get(nodeId)?.protocol.capabilities.pathUsage || !fn) throw unsupported()
      let result: RpcResult<NodePathUsage> | undefined
      try {
        result = await fn({ path: expectedPath })
      } catch (error) {
        const message = errorMessageOf(error)
        if (message.includes('[birpc] function') && message.includes('not found')) throw unsupported({ cause: message })
        if (typeof error === 'object' && error !== null && !Array.isArray(error) && !(error instanceof Error) && Object.keys(error).length === 0 && isNodeTransportOpen(nodeId)) {
          throw unsupported()
        }
        throw new HelmxError('node_path_usage_failed', `node ${nodeId} path usage scan RPC failed: ${message}`, 502, { nodeId, cause: message })
      }
      if (result == null) throw unsupported()
      const env = result as { ok?: unknown; value?: unknown; error?: unknown }
      if (typeof env.ok !== 'boolean') {
        throw new HelmxError('node_path_usage_failed', `node ${nodeId} path usage scan returned an invalid envelope (ok is not a strict boolean; protocol violation)`, 502, { nodeId })
      }
      if (!env.ok) {
        const e = env.error as { code?: unknown; message?: unknown } | undefined
        if (typeof e !== 'object' || e === null || typeof e.code !== 'string' || !e.code || typeof e.message !== 'string' || !e.message) {
          throw new HelmxError('node_path_usage_failed', `node ${nodeId} path usage scan returned an invalid error envelope (missing valid code/message; protocol violation)`, 502, { nodeId })
        }
        if (e.code === 'invalid') throw new HelmxError('validation_error', `invalid path usage scan argument: ${e.message}`, 400, { nodeId })
        if (e.code === 'not_supported') {
          throw new HelmxError('path_usage_not_supported', `node ${nodeId} does not support process usage scanning (${e.message}); cannot verify zero usage for target path`, 501, { nodeId, ...(platform ? { platform } : {}), cause: e.message })
        }
        if (e.code === 'aborted') throw new HelmxError('aborted', e.message, 499, { nodeId })
        throw new HelmxError('node_path_usage_failed', `node ${nodeId} path usage scan failed (${e.code}: ${e.message})`, 502, { nodeId, code: e.code })
      }
      return validatePathUsageSnapshot(nodeId, expectedPath, env.value)
    },

    evictConversation(conversationId) {
      for (const [key] of [...bases]) if (Number(key.split('\u0000')[2]) === conversationId) bases.delete(key)
    },

    scanTree: (nodeId, rootPath, opts, signal) =>
      scanNodeTree({
        isOnline: (id) => id === 'local' || isNodeTransportOpen(id),
        supportsEnvScanTree: (id) => id === 'local' || registry.get(id)?.protocol.capabilities.envScanTree === true,
        nodePlatformOf: execution.nodePlatformOf,
        envFor: execution.envFor,
        getNodeEnvRpc: (id) => registry.getNodeEnvRpc(id),
      }, nodeId, rootPath, opts, signal),

    withTargetLock: createTargetLock({ remoteFileScope: registry.remoteFileScope, nodePlatformOf: (id) => execution.nodePlatformOf(id) }),

    scopedFs: (target) =>
      createScopedNodeFs({
        isOnline: execution.isOnline, nodePlatformOf: execution.nodePlatformOf,
        envFor: freshBase, scanTree: execution.scanTree, withTargetLock: execution.withTargetLock,
      }, target),

    readOnlyGitHistory: createReadOnlyGitHistory({
      isOnline: (id) => execution.isOnline(id), nodePlatformOf: (id) => execution.nodePlatformOf(id),
      envFor: (id, cwd) => execution.envFor(id, cwd), scopedFs: (t) => execution.scopedFs(t),
    }),
  }

  const notSupported = (nodeId: string, op: 'nodeCheckUpgrade' | 'nodeUpgrade', cause?: string) =>
    new HelmxError('node_upgrade_not_supported', `node ${nodeId} has no verified ${op} channel. ${MANUAL_NODE_UPGRADE}`, 501, { nodeId, ...(cause !== undefined ? { cause } : {}) })

  const requireUpgradeRpc = <K extends 'nodeCheckUpgrade' | 'nodeUpgrade'>(nodeId: string, op: K) => {
    if (nodeId === 'local') throw new HelmxError('cannot_upgrade_local', 'local runs in-process with Hub; upgrade Hub to upgrade local', 400, { nodeId })
    const conn = registry.get(nodeId)
    if (!conn) throw new HelmxError('node_offline', `node ${nodeId} is offline; cannot issue node upgrade operation`, 409, { nodeId })
    if (conn.protocol.upgradeVersion === null) throw notSupported(nodeId, op)
    const call = conn.rpc[op]
    if (call === undefined) throw notSupported(nodeId, op)
    return { transport: conn.rpc, call }
  }

  let attached: NodeGatewayHandle | undefined
  const control: NodeControlPort = {
    get: (id) => { const c = registry.get(id); return c ? projectNodeMetadata(c) : undefined },
    list: () => registry.list().map(projectNodeMetadata),
    disconnect: (id) => registry.disconnect(id),
    onNodeChanged: (l) => registry.onNodeChanged(l),
    onNodeHealthUpdated: (l) => registry.onNodeHealthUpdated(l),
    get heartbeatTimeoutMs() { return registry.heartbeatTimeoutMs },
    hasUpgradeWaiter: (id) => registry.hasUpgradeWaiter(id),
    beginUpgrade: (id, p) => registry.beginUpgrade(id, p),
    hasActiveTunnels: (id) => registry.hasActiveTunnels(id),
    hasBlockingPipes: (id) => registry.hasBlockingPipes(id),
    hasActiveOutputSinks: (id) => registry.hasActiveOutputSinks(id),
    async checkUpgrade(nodeId, input) {
      const { call } = requireUpgradeRpc(nodeId, 'nodeCheckUpgrade')
      try {
        return await call(input)
      } catch (error) {
        if (isBirpcMethodNotFound(error)) throw notSupported(nodeId, 'nodeCheckUpgrade', error.message)
        throw error
      }
    },
    async requestUpgrade(nodeId, input) {
      const { transport, call } = requireUpgradeRpc(nodeId, 'nodeUpgrade')
      let value: RpcResult<NodeUpgradeResult> | undefined
      try {
        value = await call(input)
      } catch (error) {
        if (isBirpcMethodNotFound(error)) throw notSupported(nodeId, 'nodeUpgrade', error.message)
        if (transport.$closed === true || error instanceof NodeTransportClosedError) return { kind: 'transportClosed' }
        throw error
      }
      return value === undefined && transport.$closed === true ? { kind: 'transportClosed' } : { kind: 'reply', value }
    },
    attach(server) {
      if (attached !== undefined) throw new HelmxError('internal_error', 'env fabric node gateways are already attached to a listener', 500)
      if (closing.signal.aborted) throw new HelmxError('node_offline', 'node gateways cannot attach: env fabric is disposed', 409)
      const pipeGateway = attachNodePipeGateway(server, { registry })
      const tunnelGateway = attachNodeTunnelGateway(server, { registry })
      const nodeGateway = attachNodeWsGateway(server, { registry })
      attached = {
        async close() {
          try { await pipeGateway.close() } finally {
            try { await tunnelGateway.close() } finally { await nodeGateway.close() }
          }
        },
      }
      return attached
    },
  }

  const fabric: EnvFabric = {
    execution,
    control,
    debugBaseCount: () => bases.size,
    debugBases: () => [...bases].map(([key]) => {
      const [nodeId, cwd, conv] = key.split('\u0000')
      return { key, nodeId: nodeId!, cwd: cwd!, conversationId: Number(conv) }
    }),
    async dispose() {
      closing.abort()
      for (const d of localTunnels) d.destroy()
      localTunnels.clear()
      for (const p of localPipes) p.close()
      localPipes.clear()
      await watches.dispose()
      await registry.close()
      bases.clear()
      const owners = [...running]
      running.clear()
      await Promise.all(owners.map(owner => owner.cleanup(BACKGROUND_CONTEXT).catch((err: unknown) =>
        logReleaseError(`backend cleanup failed (env=${owner.id} cwd=${owner.cwd}): ${errorMessageOf(err)}`),
      )))
    },
  }
  internalRegistries.set(fabric, registry)
  return fabric
}
