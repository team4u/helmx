/**
 * Compute node WS+birpc connection registry: fail-closed auth, atomic publication,
 * epoch-guarded revocation/eviction, health projection, upgrade waiters, tunnels, and pipe processes.
 */
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import type { Duplex } from 'node:stream'
import type { WebSocket as WsSocket } from 'ws'
import type { BirpcReturn } from 'birpc'
import {
  HelmxError,
  type EnvExecOutputEvent,
  type EnvWatchEvent,
  isEnvWatchEvent, isWatchId,
  type NodeCapabilities,
  type NodeEnvRpcFunctions,
  type NodeHealthSnapshot,
  type NodeHeartbeatInput,
  type NodeInstallMode,
  type NodePipeOpenInput,
  type NodeRegisterInput,
  type NodeTunnelOpenInput,
  type NodeTunnelTarget,
  type OpenPipeProcessInput,
  type PipeProcessHandle,
} from '@helmx/protocol'
import type { Context } from '@earendil-works/chord/context'
import { normalizeOpenPipeProcessInput } from './local-pipe.js'
import { createRemotePipeHandle } from './remote-pipe.js'
import { StreamTable, streamRpcFailureOf, type PendingStreamEntry } from './stream-table.js'
import { UpgradeWaiterSet, HelmxUpgradeCancelledError, type UpgradeWaiterHandle } from './upgrade-waiters.js'

export { HelmxUpgradeBusyError, HelmxUpgradeTimeoutError, HelmxUpgradeCancelledError, type UpgradeWaiterHandle } from './upgrade-waiters.js'
export type { NodeRegisterInput }
export type { NodeHealthSnapshot, NodeHeartbeatInput } from '@helmx/protocol'

export type NodeSideFunctions = NodeEnvRpcFunctions & {
  register(input: NodeRegisterInput): Promise<{ ok: boolean; heartbeatMs: number; reason?: string }>
  heartbeat(nodeId: string, input?: NodeHeartbeatInput): Promise<boolean>
}

export interface NodeMetadata {
  readonly nodeId: string
  readonly hostname: string
  readonly platform: string
  readonly version?: string
  readonly installMode?: NodeInstallMode
  readonly upgradeAttemptId?: string
  readonly hubUrl?: string
  readonly connectedAt: number
  readonly lastSeenAt: number
  readonly health?: NodeHealthSnapshot
  readonly healthReceivedAt?: number
  readonly upgradeSupport: { readonly check: boolean; readonly upgrade: boolean }
}

export interface NodeConnection {
  nodeId: string
  rpc: BirpcReturn<NodeSideFunctions, HubConnectionLocal>
  socket: WsSocket
  connectedAt: number
  lastSeenAt: number
  hostname: string
  platform: string
  version?: string
  installMode?: NodeInstallMode
  upgradeAttemptId?: string
  hubUrl?: string
  health?: NodeHealthSnapshot
  healthReceivedAt?: number
  capabilities?: NodeCapabilities
}

export interface HubConnectionLocal {
  onEnvWatchEvent(event: EnvWatchEvent): void
  onEnvExecOutput(event: EnvExecOutputEvent): void
}

export interface RegisterOutcome {
  accepted: boolean
  reason?: string
  heartbeatMs?: number
}

export interface NodeRegistryOptions {
  heartbeatTimeoutMs?: number
  heartbeatIntervalMs?: number
  authenticate: (nodeId: string, token: string) => boolean | Promise<boolean>
  onError?: (context: string, error: unknown) => void
}

export interface NormalizedTunnelTarget {
  host: string | undefined
  port: number
}

const isNonNegFinite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0
const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

export function sanitizeNodeHealth(raw: unknown): NodeHealthSnapshot | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  const load = o['loadAvg']
  if (
    !isNonNegFinite(o['collectedAt']) || !isNonNegFinite(o['uptimeSec']) ||
    !Array.isArray(load) || load.length !== 3 || !load.every(isFiniteNum) ||
    !isNonNegFinite(o['memFreeBytes']) || !isNonNegFinite(o['memTotalBytes'])
  ) {
    return undefined
  }
  return {
    collectedAt: o['collectedAt'],
    uptimeSec: o['uptimeSec'],
    loadAvg: [load[0]!, load[1]!, load[2]!],
    memFreeBytes: o['memFreeBytes'],
    memTotalBytes: o['memTotalBytes'],
    ...(isNonNegFinite(o['diskFreeBytes']) ? { diskFreeBytes: o['diskFreeBytes'] } : {}),
    ...(isNonNegFinite(o['diskTotalBytes']) ? { diskTotalBytes: o['diskTotalBytes'] } : {}),
  }
}

const nodeHealthEquals = (a: NodeHealthSnapshot | undefined, b: NodeHealthSnapshot): boolean =>
  a !== undefined &&
  a.collectedAt === b.collectedAt && a.uptimeSec === b.uptimeSec &&
  a.loadAvg[0] === b.loadAvg[0] && a.loadAvg[1] === b.loadAvg[1] && a.loadAvg[2] === b.loadAvg[2] &&
  a.memFreeBytes === b.memFreeBytes && a.memTotalBytes === b.memTotalBytes &&
  a.diskFreeBytes === b.diskFreeBytes && a.diskTotalBytes === b.diskTotalBytes

function isValidCapabilities(value: unknown): value is NodeCapabilities {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const o = value as Record<string, unknown>
  return (
    typeof o['upgrades'] === 'boolean' &&
    (o['pipeProcess'] === undefined || typeof o['pipeProcess'] === 'boolean') &&
    (o['envWatch'] === undefined || typeof o['envWatch'] === 'boolean') &&
    (o['envScanTree'] === undefined || typeof o['envScanTree'] === 'boolean')
  )
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child)
    Object.freeze(value)
  }
  return value
}

export function projectNodeMetadata(conn: NodeConnection): NodeMetadata {
  return deepFreeze({
    nodeId: conn.nodeId,
    hostname: conn.hostname,
    platform: conn.platform,
    ...(conn.version !== undefined ? { version: conn.version } : {}),
    ...(conn.installMode !== undefined ? { installMode: conn.installMode } : {}),
    ...(conn.upgradeAttemptId !== undefined ? { upgradeAttemptId: conn.upgradeAttemptId } : {}),
    ...(conn.hubUrl !== undefined ? { hubUrl: conn.hubUrl } : {}),
    connectedAt: conn.connectedAt,
    lastSeenAt: conn.lastSeenAt,
    ...(conn.health !== undefined ? { health: structuredClone(conn.health) } : {}),
    ...(conn.healthReceivedAt !== undefined ? { healthReceivedAt: conn.healthReceivedAt } : {}),
    upgradeSupport: { check: conn.capabilities?.upgrades === true, upgrade: conn.capabilities?.upgrades === true },
  })
}

export function normalizeTunnelTarget(target: NodeTunnelTarget): NormalizedTunnelTarget {
  if (target === null || typeof target !== 'object' || Array.isArray(target)) {
    throw new HelmxError('validation_error', 'tunnel target must be a { host?, port } object', 400)
  }
  const raw = target as unknown as Record<string, unknown>
  for (const key of Object.keys(raw)) {
    if (key !== 'host' && key !== 'port') {
      throw new HelmxError('validation_error', `tunnel target contains unknown field '${key}' (only { host?, port } allowed)`, 400, { key })
    }
  }
  const { host, port } = raw
  if (typeof port !== 'number' || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new HelmxError('validation_error', 'tunnel target port must be an integer between 1 and 65535', 400, { port })
  }
  if (host === undefined) return { host: undefined, port }
  if (typeof host !== 'string' || host.length === 0 || host.length > 255 || host.trim() !== host || /[\s\x00-\x1f\x7f]/.test(host)) {
    throw new HelmxError('validation_error', 'tunnel target host must be a non-empty string without whitespace or control characters (<= 255 characters)', 400, { host })
  }
  return { host, port }
}

export const sha256hex = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

export function tokenAuthenticator(sha256HexOf: (nodeId: string) => string | undefined): (nodeId: string, token: string) => boolean {
  return (nodeId, token) => {
    const expected = sha256HexOf(nodeId)
    if (expected === undefined) return false
    const ba = Buffer.from(sha256hex(token), 'utf8')
    const bb = Buffer.from(expected, 'utf8')
    return ba.length === bb.length && timingSafeEqual(ba, bb)
  }
}

interface Waiter {
  nodeId: string
  resolve: (rpc: NodeEnvRpcFunctions | undefined) => void
}

export class NodeRegistry {
  readonly #connections = new Map<string, NodeConnection>()
  readonly #waiters = new Set<Waiter>()
  readonly #heartbeatIntervalMs: number
  readonly #heartbeatTimeoutMs: number
  readonly #authenticate: (nodeId: string, token: string) => boolean | Promise<boolean>
  readonly #nodeChangedListeners = new Set<(nodeId: string, online: boolean) => void>()
  readonly #nodeHealthListeners = new Set<(nodeId: string) => void>()
  readonly #watchSinks = new Map<NodeEnvRpcFunctions, Map<string, (event?: EnvWatchEvent) => void>>()
  readonly #outputSinks = new Map<string, Set<(event: EnvExecOutputEvent) => void>>()
  readonly #nodeEpoch = new Map<string, number>()
  readonly #tunnels = new StreamTable()
  readonly #pipes = new StreamTable()
  readonly #upgrades = new UpgradeWaiterSet()
  readonly #onError: (context: string, error: unknown) => void
  #sweeper: NodeJS.Timeout | undefined
  #closed = false

  constructor(options: NodeRegistryOptions) {
    this.#heartbeatIntervalMs = options.heartbeatIntervalMs ?? 15_000
    this.#heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 45_000
    this.#authenticate = options.authenticate ?? (() => false)
    this.#onError = options.onError ?? ((ctx, err) => console.error(`[env.registry] ${ctx}:`, err instanceof Error ? err.message : String(err)))
  }

  get heartbeatIntervalMs(): number { return this.#heartbeatIntervalMs }
  get heartbeatTimeoutMs(): number { return this.#heartbeatTimeoutMs }

  #projectConnection(conn: NodeConnection, now = Date.now()): NodeConnection {
    if (conn.health !== undefined && conn.healthReceivedAt !== undefined && now - conn.healthReceivedAt > this.#heartbeatTimeoutMs) {
      const copy = { ...conn }
      delete copy.health
      delete copy.healthReceivedAt
      return copy
    }
    return { ...conn }
  }

  list(): NodeConnection[] {
    const now = Date.now()
    return [...this.#connections.values()].map((c) => this.#projectConnection(c, now))
  }

  get(nodeId: string): NodeConnection | undefined {
    const conn = this.#connections.get(nodeId)
    return conn === undefined ? undefined : this.#projectConnection(conn)
  }

  onNodeChanged(listener: (nodeId: string, online: boolean) => void): () => void {
    this.#nodeChangedListeners.add(listener)
    return () => { this.#nodeChangedListeners.delete(listener) }
  }

  onNodeHealthUpdated(listener: (nodeId: string) => void): () => void {
    this.#nodeHealthListeners.add(listener)
    return () => { this.#nodeHealthListeners.delete(listener) }
  }

  addOutputSink(nodeId: string, sink: (event: EnvExecOutputEvent) => void): void {
    let set = this.#outputSinks.get(nodeId)
    if (set === undefined) { set = new Set(); this.#outputSinks.set(nodeId, set) }
    set.add(sink)
  }

  removeOutputSink(nodeId: string, sink: (event: EnvExecOutputEvent) => void): void {
    const set = this.#outputSinks.get(nodeId)
    if (!set) return
    set.delete(sink)
    if (set.size === 0) this.#outputSinks.delete(nodeId)
  }

  async register(
    socket: WsSocket,
    input: NodeRegisterInput,
    attach: (local: HubConnectionLocal) => BirpcReturn<NodeSideFunctions, HubConnectionLocal>,
  ): Promise<RegisterOutcome> {
    if (this.#closed) return { accepted: false, reason: 'registry closed' }
    const { nodeId, token, hostname, platform, hubUrl, version, installMode, upgradeAttemptId, capabilities } = input ?? ({} as NodeRegisterInput)
    if (typeof nodeId !== 'string' || nodeId === 'local' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(nodeId)) {
      return { accepted: false, reason: 'invalid nodeId' }
    }
    if (typeof token !== 'string' || token.length === 0) return { accepted: false, reason: 'missing token' }
    if (version !== undefined && (typeof version !== 'string' || version === '')) return { accepted: false, reason: 'invalid version' }
    if (installMode !== undefined && installMode !== 'source' && installMode !== 'release') return { accepted: false, reason: 'invalid installMode' }
    if (upgradeAttemptId !== undefined && (typeof upgradeAttemptId !== 'string' || upgradeAttemptId === '')) return { accepted: false, reason: 'invalid upgradeAttemptId' }
    if (capabilities !== undefined && !isValidCapabilities(capabilities)) return { accepted: false, reason: 'invalid capabilities' }

    const epochAtStart = this.#epochOf(nodeId)
    let valid = false
    try { valid = await this.#authenticate(nodeId, token) } catch (error) { this.#onError(`authenticate(${nodeId}) failed`, error) }
    if (!valid) return { accepted: false, reason: 'invalid token' }
    if (socket.readyState !== socket.OPEN) return { accepted: false, reason: 'connection closed during auth' }
    if (this.#closed) return { accepted: false, reason: 'registry closed' }
    if (this.#epochOf(nodeId) !== epochAtStart) return { accepted: false, reason: 'register superseded by revoke/replace' }

    let publishEpoch = epochAtStart
    let published = false
    let rpc!: BirpcReturn<NodeSideFunctions, HubConnectionLocal>
    rpc = attach({
      onEnvWatchEvent: (event) => {
        if (!published || this.#epochOf(nodeId) !== publishEpoch || this.#connections.get(nodeId)?.rpc !== rpc) return
        const sinks = this.#watchSinks.get(rpc)
        if (!sinks) return
        if (isEnvWatchEvent(event)) sinks.get(event.watchId)?.(event)
        else {
          const id = (event as { watchId?: unknown } | null)?.watchId
          const affected = isWatchId(id) ? [id] : [...sinks.keys()]
          for (const watchId of affected) sinks.get(watchId)?.({ watchId, change: {
            kind: 'failed', error: { code: 'invalid', message: 'Invalid node watch event' },
          } })
        }
      },
      onEnvExecOutput: (event) => {
        if (!published || this.#epochOf(nodeId) !== publishEpoch || this.#connections.get(nodeId)?.rpc !== rpc) return
        const sinks = this.#outputSinks.get(nodeId)
        if (!sinks) return
        for (const sink of sinks) {
          try { sink(event) } catch (err) { this.#onError(`output sink(${nodeId}) threw`, err) }
        }
      },
    })

    const prev = this.#connections.get(nodeId)
    if (prev !== undefined) this.#evict(nodeId, prev, 'replaced')
    publishEpoch = this.#epochOf(nodeId)

    const health = sanitizeNodeHealth(input?.health)
    const now = Date.now()
    const conn: NodeConnection = {
      nodeId, rpc, socket, connectedAt: now, lastSeenAt: now,
      hostname: typeof hostname === 'string' ? hostname : '',
      platform: typeof platform === 'string' ? platform : '',
      ...(version !== undefined ? { version } : {}),
      ...(installMode !== undefined ? { installMode } : {}),
      ...(upgradeAttemptId !== undefined ? { upgradeAttemptId } : {}),
      ...(typeof hubUrl === 'string' && hubUrl !== '' ? { hubUrl } : {}),
      ...(health !== undefined ? { health, healthReceivedAt: now } : {}),
      ...(capabilities !== undefined ? {
        capabilities: {
          upgrades: capabilities.upgrades,
          ...(capabilities.pipeProcess !== undefined ? { pipeProcess: capabilities.pipeProcess } : {}),
          ...(capabilities.envWatch !== undefined ? { envWatch: capabilities.envWatch } : {}),
          ...(capabilities.envScanTree !== undefined ? { envScanTree: capabilities.envScanTree } : {}),
        },
      } : {}),
    }
    this.#connections.set(nodeId, conn)
    published = true

    const gone = () => this.#evict(nodeId, conn, socket.readyState === socket.CLOSED ? 'closed' : 'error')
    socket.once('close', gone)
    socket.once('error', gone)
    this.#wakeWaiters(nodeId)
    this.#notifyNodeChanged(nodeId, true)
    this.#ensureSweeper()
    return { accepted: true, heartbeatMs: this.#heartbeatIntervalMs }
  }

  beginUpgrade(nodeId: string, params: { attemptId: string; targetVersion: string; previousVersion: string; timeoutMs: number }): UpgradeWaiterHandle {
    if (this.#closed) throw new Error('registry closed')
    return this.#upgrades.begin(nodeId, params)
  }

  hasUpgradeWaiter(nodeId: string): boolean { return this.#upgrades.has(nodeId) }

  async authenticateToken(nodeId: string, token: string): Promise<boolean> {
    if (this.#closed) return false
    try { return await this.#authenticate(nodeId, token) } catch (error) { this.#onError(`authenticateToken(${nodeId}) failed`, error); return false }
  }

  hasActiveTunnels(nodeId: string): boolean { return this.#tunnels.some((e) => e.nodeId === nodeId) }
  hasActiveOutputSinks(nodeId: string): boolean { return (this.#outputSinks.get(nodeId)?.size ?? 0) > 0 }
  debugTunnelCounts(): { pending: number; active: number } { return this.#tunnels.size() }
  hasBlockingPipes(nodeId: string): boolean { return this.#pipes.some((e) => e.nodeId === nodeId && !e.detachable) }
  debugPipeCounts(): { pending: number; active: number; blocking: number } {
    return { ...this.#pipes.size(), blocking: this.#pipes.countMatching((e) => !e.detachable) }
  }

  async #openRemoteStream<TResult>(params: {
    nodeId: string
    input: NodeTunnelOpenInput | NodePipeOpenInput
    signal?: AbortSignal
    invokeOpen: () => Promise<unknown>
    abortNode: () => void
    build: (duplex: Duplex) => TResult
  }): Promise<TResult> {
    const { nodeId, input, signal, invokeOpen, abortNode, build } = params
    const pipe = 'pipeId' in input
    const label = pipe ? 'pipe' : 'tunnel'
    const table = pipe ? this.#pipes : this.#tunnels
    const streamId = pipe ? input.pipeId : input.tunnelId
    const details = pipe ? { nodeId, pipeId: streamId } : { nodeId, tunnelId: streamId }
    const rpcDetails = pipe ? details : { ...details, port: input.port }
    const timeoutMs = input.timeoutMs ?? 10_000
    const detachable = pipe && input.detachable === true
    const { code: failureCode } = streamRpcFailureOf(label, '')
    let resolvePromise!: (result: TResult) => void
    let rejectPromise!: (error: HelmxError) => void
    const pendingPromise = new Promise<TResult>((resolve, reject) => { resolvePromise = resolve; rejectPromise = reject })
    pendingPromise.catch(() => undefined)

    const isPending = () => table.getPending(streamId) === pending
    const rejectPending = (error: HelmxError): void => {
      if (!table.dropPending(streamId, pending)) return
      clearTimeout(timer)
      rejectPromise(error)
    }
    const timer = setTimeout(() => {
      abortNode()
      rejectPending(new HelmxError(`node_${label}_timeout`, `node ${nodeId} ${label} ${streamId} did not connect back within ${timeoutMs}ms`, 504, details))
    }, timeoutMs)
    timer.unref?.()

    const pending: PendingStreamEntry = {
      nodeId, epoch: this.#epochOf(nodeId), detachable,
      grant: (duplex) => {
        if (!isPending()) { duplex.destroy(); return }
        clearTimeout(timer)
        table.activate(streamId, nodeId, duplex, detachable)
        resolvePromise(build(duplex))
      },
      reject: rejectPending,
    }
    table.addPending(streamId, pending)

    const onAbort = () => {
      abortNode()
      rejectPending(new HelmxError('aborted', `${pipe ? 'pipe process' : 'tunnel'} establishment cancelled`, 499, details))
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    const requestOpen = async () => {
      let result: unknown
      try {
        result = await invokeOpen()
      } catch (error) {
        if (!isPending()) return
        const message = error instanceof Error ? error.message : String(error)
        if (pipe && /^\[birpc\] function "[^"]+" not found$/.test(message)) {
          rejectPending(new HelmxError('node_capability_unsupported', `node ${nodeId} daemon does not implement nodePipeOpen`, 501, { ...details, capability: 'pipeProcess' }))
          return
        }
        abortNode()
        rejectPending(new HelmxError(failureCode, `node ${nodeId} ${label} RPC failed: ${message}`, 502, rpcDetails))
        return
      }
      if (!isPending()) return
      if (typeof result !== 'object' || result === null || typeof (result as { ok?: unknown }).ok !== 'boolean') {
        abortNode()
        rejectPending(new HelmxError(failureCode, `node ${nodeId} returned malformed ${label} RPC response`, 502, rpcDetails))
        return
      }
      const reply = result as { ok: boolean; error?: { code?: unknown; message?: unknown } }
      if (reply.ok) return
      const rawCode = typeof reply.error?.code === 'string' ? reply.error.code : ''
      const message = typeof reply.error?.message === 'string' && reply.error.message !== '' ? reply.error.message : `unknown ${label} error`
      const { code, status } = streamRpcFailureOf(label, rawCode)
      abortNode()
      rejectPending(new HelmxError(code, `node ${nodeId} failed to ${pipe ? 'open pipe process' : 'establish tunnel'}: ${message}`, status, rpcDetails))
    }
    if (signal?.aborted) onAbort()
    else void requestOpen().catch((error: unknown) => {
      if (!isPending()) return
      abortNode()
      rejectPending(new HelmxError(failureCode, `node ${nodeId} ${label} RPC handler failed: ${error instanceof Error ? error.message : String(error)}`, 502, rpcDetails))
    })

    try { return await pendingPromise } finally { signal?.removeEventListener('abort', onAbort) }
  }

  async #acceptStream(table: StreamTable, nodeId: string, token: string, streamId: string, requireOpenSocket: boolean): Promise<boolean> {
    const pending = table.getPending(streamId)
    if (!pending || pending.nodeId !== nodeId || pending.epoch !== this.#epochOf(nodeId)) return false
    const conn = requireOpenSocket ? this.#connections.get(nodeId) : undefined
    if (requireOpenSocket && (!conn || conn.socket.readyState !== conn.socket.OPEN)) return false
    if (!(await this.authenticateToken(nodeId, token))) return false
    if (table.getPending(streamId) !== pending) return false
    if (requireOpenSocket) {
      if (pending.epoch !== this.#epochOf(nodeId)) return false
      const connAfter = this.#connections.get(nodeId)
      if (!connAfter || connAfter !== conn || connAfter.socket.readyState !== connAfter.socket.OPEN) return false
    }
    return true
  }

  async openTunnel(nodeId: string, target: NodeTunnelTarget, signal?: AbortSignal): Promise<Duplex> {
    if (signal?.aborted) throw new HelmxError('aborted', 'tunnel establishment cancelled', 499, { nodeId })
    const normalized = normalizeTunnelTarget(target)
    const conn = this.#closed ? undefined : this.#connections.get(nodeId)
    if (!conn) throw new HelmxError('node_offline', `node ${nodeId} is offline; cannot establish tunnel`, 409, { nodeId })
    const open = conn.rpc.nodeTunnelOpen
    if (!open) throw new HelmxError('node_tunnel_not_supported', `node ${nodeId} daemon does not support passthrough tunnels`, 501, { nodeId })
    const tunnelId = randomUUID()
    const openInput: NodeTunnelOpenInput = { tunnelId, ...(normalized.host === undefined ? {} : { host: normalized.host }), port: normalized.port }
    return this.#openRemoteStream({
      nodeId, input: openInput, signal,
      invokeOpen: () => open(openInput),
      abortNode: () => { conn.rpc.nodeTunnelAbort?.(tunnelId).catch(() => undefined) },
      build: (duplex) => duplex,
    })
  }

  acceptTunnel(nodeId: string, token: string, tunnelId: string): Promise<boolean> {
    return this.#acceptStream(this.#tunnels, nodeId, token, tunnelId, false)
  }
  grantTunnel(tunnelId: string, duplex: Duplex): void { this.#tunnels.grant(tunnelId, duplex) }
  rejectTunnel(tunnelId: string, error: HelmxError): void { this.#tunnels.rejectPending(tunnelId, error) }

  async openPipeProcess(nodeId: string, input: OpenPipeProcessInput, signal?: AbortSignal): Promise<PipeProcessHandle> {
    if (signal?.aborted) throw new HelmxError('aborted', 'pipe process establishment cancelled', 499, { nodeId })
    const normalized = normalizeOpenPipeProcessInput(input)
    const conn = this.#closed ? undefined : this.#connections.get(nodeId)
    if (!conn) throw new HelmxError('node_offline', `node ${nodeId} is offline; cannot open pipe process`, 409, { nodeId })
    if (conn.capabilities?.pipeProcess !== true || conn.rpc.nodePipeOpen === undefined) {
      throw new HelmxError('node_capability_unsupported', `node ${nodeId} daemon does not support pipe processes (missing pipeProcess capability)`, 501, { nodeId, capability: 'pipeProcess' })
    }
    const pipeId = randomUUID()
    const open = conn.rpc.nodePipeOpen
    const openInput: NodePipeOpenInput = {
      pipeId, command: normalized.command, cwd: normalized.cwd, timeoutMs: normalized.timeoutMs,
      ...(normalized.args.length > 0 ? { args: [...normalized.args] } : {}),
      ...(normalized.env !== undefined ? { env: { ...normalized.env } } : {}),
      ...(normalized.unsetEnv !== undefined ? { unsetEnv: [...normalized.unsetEnv] } : {}),
      ...(normalized.detached ? { detached: true } : {}),
      ...(normalized.detachable ? { detachable: true } : {}),
    }
    return this.#openRemoteStream({
      nodeId, input: openInput, signal,
      invokeOpen: () => open(openInput),
      abortNode: () => { conn.rpc.nodePipeAbort?.(pipeId).catch(() => undefined) },
      build: (duplex) => createRemotePipeHandle({ pipeId, nodeId, duplex }),
    })
  }

  acceptPipe(nodeId: string, token: string, pipeId: string): Promise<boolean> {
    return this.#acceptStream(this.#pipes, nodeId, token, pipeId, true)
  }
  grantPipe(pipeId: string, duplex: Duplex): void { this.#pipes.grant(pipeId, duplex) }
  rejectPipe(pipeId: string, error: HelmxError): void { this.#pipes.rejectPending(pipeId, error) }

  noteHeartbeat(nodeId: string, fromSocket: WsSocket, input?: NodeHeartbeatInput): boolean {
    const conn = this.#connections.get(nodeId)
    if (conn === undefined || conn.socket !== fromSocket) return false
    const now = Date.now()
    conn.lastSeenAt = now
    if (input != null) {
      const health = sanitizeNodeHealth(input.health)
      if (health !== undefined) {
        const changed = !nodeHealthEquals(conn.health, health)
        conn.health = health
        conn.healthReceivedAt = now
        if (changed) this.#notifyNodeHealthUpdated(nodeId)
      }
      if (input.upgradeCommit != null) return this.#upgrades.applyCommit(nodeId, conn, input.upgradeCommit)
    }
    return true
  }

  disconnect(nodeId: string): void {
    const conn = this.#connections.get(nodeId)
    if (conn !== undefined) this.#evict(nodeId, conn, 'revoked')
    else this.#nodeEpoch.set(nodeId, this.#epochOf(nodeId) + 1)
  }

  #epochOf(nodeId: string): number { return this.#nodeEpoch.get(nodeId) ?? 0 }

  #notifyNodeChanged(nodeId: string, online: boolean): void {
    for (const fn of [...this.#nodeChangedListeners]) {
      try { fn(nodeId, online) } catch (err) { this.#onError(`nodeChanged listener(${nodeId}) threw`, err) }
    }
  }

  #notifyNodeHealthUpdated(nodeId: string): void {
    for (const fn of [...this.#nodeHealthListeners]) {
      try { fn(nodeId) } catch (err) { this.#onError(`nodeHealthUpdated listener(${nodeId}) threw`, err) }
    }
  }

  #finalizeNodeStreams(match: (nodeId: string) => boolean, scope: 'disconnect' | 'close'): void {
    const prefix = (owner: string) => (scope === 'disconnect' ? `node ${owner} disconnected` : 'registry closed')
    const det = (owner: string, key: 'tunnelId' | 'pipeId', id: string): Record<string, string> =>
      scope === 'disconnect' ? { nodeId: owner, [key]: id } : { [key]: id }
    this.#tunnels.finalize(match, {
      pending: (o, id) => new HelmxError('node_offline', `${prefix(o)}; tunnel ${id} establishment aborted`, 409, det(o, 'tunnelId', id)),
      active: (o, id) => new HelmxError('node_offline', `${prefix(o)}; tunnel ${id} closed`, 409, det(o, 'tunnelId', id)),
    })
    this.#pipes.finalize(match, {
      pending: (o, id) => new HelmxError('node_offline', `${prefix(o)}; pipe ${id} establishment aborted`, 409, det(o, 'pipeId', id)),
      active: (o, id) => new HelmxError('node_pipe_closed', `${prefix(o)}; pipe ${id} closed`, 409, det(o, 'pipeId', id)),
    })
  }

  #evict(nodeId: string, conn: NodeConnection, reason: string): void {
    if (this.#connections.get(nodeId) !== conn) return
    this.#connections.delete(nodeId)
    const watches = this.#watchSinks.get(conn.rpc)
    this.#watchSinks.delete(conn.rpc)
    this.#nodeEpoch.set(nodeId, this.#epochOf(nodeId) + 1)
    try { conn.rpc.$close() } catch { /* already closed */ }
    if (conn.socket.readyState === conn.socket.OPEN || conn.socket.readyState === conn.socket.CONNECTING) {
      try { conn.socket.close(1000, reason) } catch { /* ignore */ }
    }
    this.#finalizeNodeStreams((owner) => owner === nodeId, 'disconnect')
    if (watches) for (const sink of watches.values()) sink()
    this.#notifyNodeChanged(nodeId, false)
    this.#wakeWaiters(nodeId)
    if (this.#connections.size === 0 && this.#sweeper !== undefined) {
      clearInterval(this.#sweeper)
      this.#sweeper = undefined
    }
  }

  #wakeWaiters(nodeId: string): void {
    const conn = this.#connections.get(nodeId)
    for (const waiter of [...this.#waiters]) {
      if (waiter.nodeId !== nodeId) continue
      this.#waiters.delete(waiter)
      waiter.resolve(conn?.rpc)
    }
  }

  async waitForNodeOnline(nodeId: string, context: Context): Promise<NodeEnvRpcFunctions | undefined> {
    if (this.#closed || context.abortSignal?.aborted) return undefined
    const existing = this.#connections.get(nodeId)
    if (existing !== undefined) return existing.rpc
    let resolve!: Waiter['resolve']
    const promise = new Promise<NodeEnvRpcFunctions | undefined>((settle) => { resolve = settle })
    const waiter = { nodeId, resolve }
    const signal = context.abortSignal
    const onAbort = () => resolve(undefined)
    signal?.addEventListener('abort', onAbort, { once: true })
    this.#waiters.add(waiter)
    try { return await promise } finally {
      signal?.removeEventListener('abort', onAbort)
      this.#waiters.delete(waiter)
    }
  }

  subscribeWatch(nodeId: string, rpc: NodeEnvRpcFunctions, watchId: string, sink: (event?: EnvWatchEvent) => void) {
    const conn = this.#connections.get(nodeId)
    if (conn?.rpc !== rpc || conn.socket.readyState !== conn.socket.OPEN || !conn.capabilities?.envWatch) return undefined
    const sinks = this.#watchSinks.get(rpc) ?? new Map<string, (event?: EnvWatchEvent) => void>()
    if (sinks.has(watchId)) throw new Error('Duplicate watch id')
    this.#watchSinks.set(rpc, sinks)
    sinks.set(watchId, sink)
    return () => {
      sinks.delete(watchId)
      if (!sinks.size) this.#watchSinks.delete(rpc)
    }
  }

  getNodeEnvRpc(nodeId: string): NodeEnvRpcFunctions | undefined { return this.#connections.get(nodeId)?.rpc }

  #ensureSweeper(): void {
    if (this.#sweeper !== undefined || this.#closed) return
    this.#sweeper = setInterval(() => {
      const now = Date.now()
      for (const [nodeId, conn] of [...this.#connections]) {
        if (now - conn.lastSeenAt > this.#heartbeatTimeoutMs) {
          this.#evict(nodeId, conn, 'heartbeat timeout')
        } else if (conn.health !== undefined && conn.healthReceivedAt !== undefined && now - conn.healthReceivedAt > this.#heartbeatTimeoutMs) {
          conn.health = undefined
          conn.healthReceivedAt = undefined
          this.#notifyNodeHealthUpdated(nodeId)
        }
      }
    }, Math.min(10_000, this.#heartbeatTimeoutMs))
    this.#sweeper.unref()
  }

  async close(): Promise<void> {
    this.#closed = true
    if (this.#sweeper !== undefined) { clearInterval(this.#sweeper); this.#sweeper = undefined }
    this.#finalizeNodeStreams(() => true, 'close')
    this.#upgrades.rejectAll(new HelmxUpgradeCancelledError('registry closed'))
    for (const [nodeId, conn] of [...this.#connections]) this.#evict(nodeId, conn, 'registry closed')
    this.#connections.clear()
    for (const waiter of [...this.#waiters]) { this.#waiters.delete(waiter); waiter.resolve(undefined) }
    this.#outputSinks.clear()
    this.#nodeEpoch.clear()
    this.#nodeChangedListeners.clear()
    this.#nodeHealthListeners.clear()
  }
}
