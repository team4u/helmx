/**
 * Cross-platform compute node connection registry: Hub-side `/ws/node` WS+birpc connection pool.
 *
 * Security invariants (each backed by dedicated tests):
 * - **Fail-closed authentication**: rejects all registrations when no `authenticate` callback is supplied
 *   (default-deny, never default-allow);
 * - **Atomic publication**: a connection (with its birpc proxy) is registered and waiters are woken only
 *   after it is completely ready (auth passed + RPC bound)—waiters never observe partial objects or undefined;
 * - **Heartbeat/output bound to current connection**: `noteHeartbeat(nodeId, socket)` only refreshes the
 *   connection registered for that nodeId, and `onEnvExecOutput` only accepts events from the currently
 *   registered connection—unregistered connections cannot keep another node alive or inject fake output;
 * - **Output routed per node**: dispatches by `nodeId` to all env sinks registered for that node (concurrent
 *   conversations on the same node never cross-talk; cross-node events are dropped);
 * - **IPC subscriptions routed strictly by `(nodeId, subscribeId)`**: node `onIpcEvent` / `onIpcClosed`
 *   callbacks reach only the matching subscription and remove it on close;
 * - **Evict/TTL/close truly disconnect**: when a new connection supersedes the same `nodeId`, both the old
 *   socket and old RPC are closed; heartbeat timeouts and `registry.close()` close sockets too rather than
 *   only deleting Map entries (preventing half-open connections from emitting events);
 * - Sockets closing during auth never publish ghost connections;
 * - `disconnect(nodeId)`: immediately closes the active ws+rpc when API revokes identity.
 */

import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import type { Duplex } from 'node:stream'
import type { WebSocket as WsSocket } from 'ws'
import type { BirpcReturn } from 'birpc'
import {
  HelmxError,
  type EnvExecOutputEvent,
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
import { TunnelTable, tunnelRpcFailureOf, type PendingTunnel } from './tunnel-table.js'
import { PipeTable, pipeRpcFailureOf, type PendingPipe } from './pipe-table.js'
import { normalizeOpenPipeProcessInput } from './local-pipe.js'
import { createRemotePipeHandle } from './remote-pipe.js'
import {
  UpgradeWaiterSet,
  HelmxUpgradeCancelledError,
  type UpgradeWaiterHandle,
} from './upgrade-waiters.js'

/* Upgrade waiters and error types moved to `upgrade-waiters.ts`; tunnel registry moved to `tunnel-table.ts`;
 * re-exported here so `NodeRegistry` callers keep one import site (`index.ts` re-exports the registry surface). */
export {
  HelmxUpgradeBusyError,
  HelmxUpgradeTimeoutError,
  HelmxUpgradeCancelledError,
  type UpgradeWaiterHandle,
} from './upgrade-waiters.js'

/** Functions exposed by the node to Hub (full env RPC suite + connection control). */
export type NodeSideFunctions = NodeEnvRpcFunctions & {
  register(input: NodeRegisterInput): Promise<{ ok: boolean; heartbeatMs: number; reason?: string }>
  heartbeat(nodeId: string, input?: NodeHeartbeatInput): Promise<boolean>
}

/** Non-negative finite number check (NaN/Infinity/negative/non-number are all invalid). */
const isNonNegativeFinite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0

/** Finite number check (allows negatives; loadAvg is theoretically non-negative but validated as finite). */
const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

/**
 * Boundary validation: filter node-reported health snapshots before storing in registry.
 * If any required field (`collectedAt` / `uptimeSec` / `loadAvg` / `memFreeBytes` / `memTotalBytes`) is invalid,
 * drop the whole snapshot (returns undefined without throwing, never trusting unvalidated fields);
 * invalid optional disk fields are simply omitted.
 */
export function sanitizeNodeHealth(raw: unknown): NodeHealthSnapshot | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  if (!isNonNegativeFinite(o['collectedAt'])) return undefined
  if (!isNonNegativeFinite(o['uptimeSec'])) return undefined
  const load = o['loadAvg']
  if (
    !Array.isArray(load) ||
    load.length !== 3 ||
    !load.every((v) => isFiniteNumber(v))
  ) {
    return undefined
  }
  if (!isNonNegativeFinite(o['memFreeBytes'])) return undefined
  if (!isNonNegativeFinite(o['memTotalBytes'])) return undefined
  const health: NodeHealthSnapshot = {
    collectedAt: o['collectedAt'],
    uptimeSec: o['uptimeSec'],
    loadAvg: [load[0]!, load[1]!, load[2]!],
    memFreeBytes: o['memFreeBytes'],
    memTotalBytes: o['memTotalBytes'],
  }
  if (isNonNegativeFinite(o['diskFreeBytes'])) health.diskFreeBytes = o['diskFreeBytes']
  if (isNonNegativeFinite(o['diskTotalBytes'])) health.diskTotalBytes = o['diskTotalBytes']
  return health
}

function nodeHealthEquals(a: NodeHealthSnapshot | undefined, b: NodeHealthSnapshot): boolean {
  if (a === undefined) return false
  return (
    a.collectedAt === b.collectedAt &&
    a.uptimeSec === b.uptimeSec &&
    a.loadAvg[0] === b.loadAvg[0] &&
    a.loadAvg[1] === b.loadAvg[1] &&
    a.loadAvg[2] === b.loadAvg[2] &&
    a.memFreeBytes === b.memFreeBytes &&
    a.memTotalBytes === b.memTotalBytes &&
    a.diskFreeBytes === b.diskFreeBytes &&
    a.diskTotalBytes === b.diskTotalBytes
  )
}

/**
 * Safe, frozen projection of an online node connection for the node control plane: metadata only — never the
 * transport handles (`rpc` / `socket` stay inside the registry). The only node RPCs the control plane may issue
 * are the explicit upgrade operations on `NodeControlPort` (`checkUpgrade` / `requestUpgrade`).
 */
export interface NodeMetadata {
  readonly nodeId: string
  readonly hostname: string
  readonly platform: string
  /** Software version reported by the node (omitted if invalid or unprovided). */
  readonly version?: string
  /** Runtime install mode reported by the node (`source` | `release`); omitted for older daemons. */
  readonly installMode?: NodeInstallMode
  /** Upgrade attempt ID carried by the candidate (heartbeat commit reconciles against it). */
  readonly upgradeAttemptId?: string
  /** Hub URL configured on the node (for remote managed child processes connecting back). */
  readonly hubUrl?: string
  readonly connectedAt: number
  readonly lastSeenAt: number
  /** Most recent health snapshot from registration or heartbeat (trusted after boundary validation). */
  readonly health?: NodeHealthSnapshot
  /** Hub wall-clock timestamp when `health` was last received (used to expire stale samples). */
  readonly healthReceivedAt?: number
  /**
   * Which upgrade RPCs the connected daemon exposes, derived ONLY from the capability the daemon declared at
   * registration (`NodeRegisterInput.capabilities`). Never inferred from the birpc proxy (every property is callable).
   */
  readonly upgradeSupport: { readonly check: boolean; readonly upgrade: boolean }
}

/** Validate declared registration capabilities: `upgrades` must be boolean and optional `pipeProcess` must be boolean. */
function isValidCapabilities(value: unknown): value is NodeCapabilities {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const o = value as Record<string, unknown>
  if (typeof o['upgrades'] !== 'boolean') return false
  if (o['pipeProcess'] !== undefined && typeof o['pipeProcess'] !== 'boolean') return false
  return true
}

/** Deep-freeze a plain-data value (objects / arrays); scalars pass through. */
function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child)
    Object.freeze(value)
  }
  return value
}

/** Project a connection into its frozen metadata view (copies nested health data so later registry mutation cannot alias). */
export function projectNodeMetadata(conn: NodeConnection): NodeMetadata {
  const metadata: NodeMetadata = {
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
    upgradeSupport: {
      check: conn.capabilities?.upgrades === true,
      upgrade: conn.capabilities?.upgrades === true,
    },
  }
  return deepFreeze(metadata)
}

export interface NodeConnection {
  nodeId: string
  /** Proxy for invoking node-side functions (env RPC + register/heartbeat). */
  rpc: BirpcReturn<NodeSideFunctions, HubConnectionLocal>
  socket: WsSocket
  connectedAt: number
  lastSeenAt: number
  hostname: string
  platform: string
  /** Software version reported by the node (omitted if invalid or unprovided). */
  version?: string
  /** Runtime install mode reported by the node (`source` | `release`); omitted for older daemons. */
  installMode?: NodeInstallMode
  /** Upgrade attempt ID carried by the candidate (heartbeat commit reconciles against it). */
  upgradeAttemptId?: string
  /** Hub URL configured on the node (for remote managed child processes connecting back). */
  hubUrl?: string
  /** Most recent health snapshot from registration or heartbeat (trusted after boundary validation). */
  health?: NodeHealthSnapshot
  /** Hub wall-clock timestamp when `health` was last received (used to expire stale samples). */
  healthReceivedAt?: number
  /** Capabilities declared at registration (absent for daemons that declare nothing = unsupported). */
  capabilities?: NodeCapabilities
}

/** Hub-side local functions (one instance per connection, bound to that connection's registered identity). */
export interface HubConnectionLocal {
  onEnvExecOutput(event: EnvExecOutputEvent): void
}

export interface RegisterOutcome {
  accepted: boolean
  reason?: string
  /** Expected heartbeat interval (ms). */
  heartbeatMs?: number
}

export interface NodeRegistryOptions {
  /** Heartbeat timeout (ms) before marking offline; defaults to 45s. */
  heartbeatTimeoutMs?: number
  /** Heartbeat interval returned to nodes on registration; defaults to 15s. */
  heartbeatIntervalMs?: number
  /**
   * Node token validator (e.g. comparing `sha256(wholeToken)`; provided by external token store).
   * **Defaults to rejecting all registrations (fail-closed)**.
   */
  authenticate: (nodeId: string, token: string) => boolean | Promise<boolean>
  /** Optional diagnostic sink invoked on authentication, output sink, or listener errors. */
  onError?: (context: string, error: unknown) => void
}

interface Waiter {
  nodeId: string
  resolve: (rpc: NodeEnvRpcFunctions | undefined) => void
  cancelled: () => void
}

/* Tunnel table (`PendingTunnel`/`ActiveTunnel`) and upgrade waiters (`UpgradeWaiter`,
 * `UpgradeWaiterHandle`) live in `tunnel-table.ts` / `upgrade-waiters.ts`. */

/** Normalized TCP tunnel target produced by boundary validation (`host:port`). */
export interface NormalizedTunnelTarget {
  host: string | undefined
  port: number
}

const safeEqual = (a: string, b: string): boolean => {
  const ba = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  return ba.length === bb.length && timingSafeEqual(ba, bb)
}

/**
 * Validate TCP tunnel target at boundary:
 * - `port` must be a safe integer in `1..65535`;
 * - `host` (if present) must be non-empty <= 255 chars without control chars or whitespace;
 * - Unknown fields fail explicitly with `validation_error` (400).
 */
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
  const host = raw['host']
  const port = raw['port']
  if (typeof port !== 'number' || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new HelmxError('validation_error', 'tunnel target port must be an integer between 1 and 65535', 400, { port })
  }
  if (host === undefined) return { host: undefined, port }
  if (
    typeof host !== 'string' ||
    host.length === 0 ||
    host.length > 255 ||
    host.trim() !== host ||
    // Reject control chars and any whitespace (including internal spaces/tabs): hostnames forbid whitespace.
    /\s/.test(host) ||
    // Reject all control characters (including NUL).
    [...host].some((ch) => {
      const code = ch.charCodeAt(0)
      return code < 0x20 || code === 0x7f
    })
  ) {
    throw new HelmxError('validation_error', 'tunnel target host must be a non-empty string without whitespace or control characters (<= 255 characters)', 400, { host })
  }
  return { host, port }
}

/** Timing-safe token validator callback (token store persists `sha256(wholeToken)` in hex). */
export function tokenAuthenticator(
  sha256HexOf: (nodeId: string) => string | undefined,
): (nodeId: string, token: string) => boolean {
  return (nodeId, token) => {
    const expected = sha256HexOf(nodeId)
    if (expected === undefined) return false
    return safeEqual(sha256hex(token), expected)
  }
}

export function sha256hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export class NodeRegistry {
  readonly #connections = new Map<string, NodeConnection>()
  readonly #waiters = new Set<Waiter>()
  readonly #heartbeatIntervalMs: number
  readonly #heartbeatTimeoutMs: number
  readonly #authenticate: (nodeId: string, token: string) => boolean | Promise<boolean>
  readonly #nodeChangedListeners = new Set<(nodeId: string, online: boolean) => void>()
  readonly #nodeHealthListeners = new Set<(nodeId: string) => void>()
  /** Output sink list per node (multiple env instances on the same node). */
  readonly #outputSinks = new Map<string, Set<(event: EnvExecOutputEvent) => void>>()
  /** Node revocation epoch: incremented on every evict/disconnect/replace; checked after async auth wakes up. */
  readonly #nodeEpoch = new Map<string, number>()
  /** Passthrough tunnel table (pending/active maps and bulk finalization; see `tunnel-table.ts`). */
  readonly #tunnels = new TunnelTable()
  /** Bidirectional pipe process table (pending/active maps, detachable tracking, bulk finalization; see `pipe-table.ts`). */
  readonly #pipes = new PipeTable()
  /** Upgrade waiter set (registration/commit settlement/shutdown cleanup; see `upgrade-waiters.ts`). */
  readonly #upgrades = new UpgradeWaiterSet()
  readonly #onError: (context: string, error: unknown) => void
  #sweeper: NodeJS.Timeout | undefined
  #closed = false

  constructor(options: NodeRegistryOptions) {
    this.#heartbeatIntervalMs = options.heartbeatIntervalMs ?? 15_000
    this.#heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 45_000
    // Fail-closed: reject everything if no auth callback is provided.
    this.#authenticate = options.authenticate ?? (() => false)
    this.#onError = options.onError ?? ((context, error) => {
      console.error(`[env.registry] ${context}:`, error instanceof Error ? error.message : String(error))
    })
  }

  get heartbeatIntervalMs(): number {
    return this.#heartbeatIntervalMs
  }

  get heartbeatTimeoutMs(): number {
    return this.#heartbeatTimeoutMs
  }

  #projectConnection(conn: NodeConnection, now = Date.now()): NodeConnection {
    if (
      conn.health !== undefined &&
      conn.healthReceivedAt !== undefined &&
      now - conn.healthReceivedAt > this.#heartbeatTimeoutMs
    ) {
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

  /** Node online/offline change callback (used by `KernelRuntime` to publish `node.changed` SSE events). */
  onNodeChanged(listener: (nodeId: string, online: boolean) => void): () => void {
    this.#nodeChangedListeners.add(listener)
    return () => {
      this.#nodeChangedListeners.delete(listener)
    }
  }

  /** Node health snapshot update callback (publishes `node.changed` without firing connection-changed listeners). */
  onNodeHealthUpdated(listener: (nodeId: string) => void): () => void {
    this.#nodeHealthListeners.add(listener)
    return () => {
      this.#nodeHealthListeners.delete(listener)
    }
  }

  /** Register an output sink for a node (called by fabric per env instance). */
  addOutputSink(nodeId: string, sink: (event: EnvExecOutputEvent) => void): void {
    let set = this.#outputSinks.get(nodeId)
    if (set === undefined) {
      set = new Set()
      this.#outputSinks.set(nodeId, set)
    }
    set.add(sink)
  }

  removeOutputSink(nodeId: string, sink: (event: EnvExecOutputEvent) => void): void {
    const set = this.#outputSinks.get(nodeId)
    if (set === undefined) return
    set.delete(sink)
    if (set.size === 0) this.#outputSinks.delete(nodeId)
  }

  /**
   * WS node connection registration entrypoint (invoked at the connection layer by `ws-gateway`;
   * gateway creates the birpc proxy and passes `attach`, binding Hub-side local callbacks for
   * output/heartbeat strictly to this connection). Publishes **atomically** once auth
   * passes and the proxy is bound.
   */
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
    // Boundary validation: when present, `version` / `upgradeAttemptId` must be non-empty strings, and
    // `installMode` must be `'source'` or `'release'`; reject invalid values explicitly rather than dropping them.
    if (version !== undefined && (typeof version !== 'string' || version === '')) {
      return { accepted: false, reason: 'invalid version' }
    }
    if (installMode !== undefined && installMode !== 'source' && installMode !== 'release') {
      return { accepted: false, reason: 'invalid installMode' }
    }
    if (upgradeAttemptId !== undefined && (typeof upgradeAttemptId !== 'string' || upgradeAttemptId === '')) {
      return { accepted: false, reason: 'invalid upgradeAttemptId' }
    }
    // Declared capabilities must be well-formed; a malformed declaration is rejected, never coerced or ignored.
    if (capabilities !== undefined && !isValidCapabilities(capabilities)) {
      return { accepted: false, reason: 'invalid capabilities' }
    }
    // Snapshot revocation epoch: any removeNode/token rotation/replacement during async auth increments it,
    // preventing late `resolve(true)` from publishing an invalidated connection online.
    const epochAtStart = this.#epochOf(nodeId)
    let valid = false
    try {
      valid = await this.#authenticate(nodeId, token)
    } catch (error) {
      this.#onError(`authenticate(${nodeId}) failed`, error)
      valid = false
    }
    if (!valid) return { accepted: false, reason: 'invalid token' }
    // Socket may have closed during auth: never publish a ghost connection.
    if (socket.readyState !== socket.OPEN) return { accepted: false, reason: 'connection closed during auth' }
    if (this.#closed) return { accepted: false, reason: 'registry closed' }
    // Revocation invariant: if eviction/disconnect occurred while auth was in flight (`removeNode`, token
    // rotation, or replacement by a newer connection), this registration is stale—refuse to publish.
    if (this.#epochOf(nodeId) !== epochAtStart) {
      return { accepted: false, reason: 'register superseded by revoke/replace' }
    }

    // Build proxy: bind local callbacks to this connection and epoch (discard events before publication or after eviction).
    let publishEpoch = epochAtStart
    let published = false
    const isLive = (): boolean =>
      published && this.#epochOf(nodeId) === publishEpoch && this.#connections.get(nodeId)?.rpc === rpc
    let rpc!: BirpcReturn<NodeSideFunctions, HubConnectionLocal>
    rpc = attach({
      onEnvExecOutput: (event) => {
        if (!isLive()) return // late output after revocation/replacement must not pollute the new generation
        this.#dispatchOutput(nodeId, event)
      },
    })

    // Evict previous connection: actually close old socket + rpc (not just Map delete) and bump epoch
    // (subsequent late events from the old proxy are dropped).
    const prev = this.#connections.get(nodeId)
    if (prev !== undefined) this.#evict(nodeId, prev, 'replaced')
    publishEpoch = this.#epochOf(nodeId)

    const health = sanitizeNodeHealth(input?.health)
    const now = Date.now()
    const conn: NodeConnection = {
      nodeId,
      rpc,
      socket,
      connectedAt: now,
      lastSeenAt: now,
      hostname: typeof hostname === 'string' ? hostname : '',
      platform: typeof platform === 'string' ? platform : '',
      ...(version !== undefined ? { version } : {}),
      ...(installMode !== undefined ? { installMode } : {}),
      ...(upgradeAttemptId !== undefined ? { upgradeAttemptId } : {}),
      ...(typeof hubUrl === 'string' && hubUrl !== '' ? { hubUrl } : {}),
      ...(health !== undefined ? { health, healthReceivedAt: now } : {}),
      ...(capabilities !== undefined
        ? {
            capabilities: {
              upgrades: capabilities.upgrades,
              ...(capabilities.pipeProcess !== undefined ? { pipeProcess: capabilities.pipeProcess } : {}),
            },
          }
        : {}),
    }
    this.#connections.set(nodeId, conn)
    published = true

    const gone = (): void => this.#evict(nodeId, conn, socket.readyState === socket.CLOSED ? 'closed' : 'error')
    socket.once('close', gone)
    socket.once('error', gone)

    this.#wakeWaiters(nodeId) // wake waiters only after fully published
    this.#notifyNodeChanged(nodeId, true)
    this.#ensureSweeper()
    return { accepted: true, heartbeatMs: this.#heartbeatIntervalMs }
  }

  /**
   * Create an upgrade waiter: resolves only on a matching heartbeat `upgradeCommit`;
   * rejects on timeout, `cancel()`, or `registry.close()` (disconnecting the old socket never settles the
   * waiter because upgrades restart and replace the old connection with the candidate). Concurrent upgrade
   * waiters on the same node reject explicitly. `register` does not resolve the waiter—the candidate's
   * registration only carries `attemptId`, and real confirmation comes only from its commit heartbeat.
   */
  beginUpgrade(
    nodeId: string,
    params: { attemptId: string; targetVersion: string; previousVersion: string; timeoutMs: number },
  ): UpgradeWaiterHandle {
    if (this.#closed) throw new Error('registry closed')
    return this.#upgrades.begin(nodeId, params)
  }

  /** Test-only helper: whether the node has an in-flight upgrade waiter. */
  hasUpgradeWaiter(nodeId: string): boolean {
    return this.#upgrades.has(nodeId)
  }

  // --- Node passthrough tunnels ---------------------------------------------------------

  /** Token authentication delegate for the dedicated tunnel gateway: reuses registry auth (`tokenAuthenticator` / fail-closed). */
  async authenticateToken(nodeId: string, token: string): Promise<boolean> {
    if (this.#closed) return false
    try {
      return await this.#authenticate(nodeId, token)
    } catch (error) {
      this.#onError(`authenticateToken(${nodeId}) failed`, error)
      return false
    }
  }

  /** Whether the node currently has pending or active passthrough tunnels. */
  hasActiveTunnels(nodeId: string): boolean {
    return this.#tunnels.hasForNode(nodeId)
  }

  /** Whether the node currently has active streaming exec output sinks (Hub-initiated remote execs in flight). */
  hasActiveOutputSinks(nodeId: string): boolean {
    const set = this.#outputSinks.get(nodeId)
    return set !== undefined && set.size > 0
  }

  /** Test-only helper: counts of pending and active tunnels. */
  debugTunnelCounts(): { pending: number; active: number } {
    return this.#tunnels.counts()
  }

  /**
   * Open a byte-stream pipe to `host:port` on a remote node (arbitrary TCP; `host` defaults to `127.0.0.1`,
   * resolved and connected on the node): calls `nodeTunnelOpen` on the current connection and **immediately**
   * awaits the dedicated gateway first-frame handshake (`acceptTunnel`), settling the RPC in the background
   * so slow/closing RPCs don't stall timeouts or aborts. Failure semantics (all HelmxError, never falls back to local):
   * - node offline / registry closed: `node_offline` (409);
   * - node does not implement `nodeTunnelOpen`: `node_tunnel_not_supported` (501);
   * - gateway callback timeout (default 10s): `node_tunnel_timeout` (504);
   * - node draining for upgrade: `node_draining` (503, online but yielding to upgrade; distinct from `node_offline` and `aborted`);
   * - RPC explicit failure / closed connection: `node_tunnel_connect_failed` (502); abort: 499.
   * Any failure/cancel path makes a best-effort `nodeTunnelAbort` notification (swallowing errors without
   * blocking rejection on network replies) and cleans up pending/active entries synchronously without leaking.
   */
  async openTunnel(nodeId: string, target: NodeTunnelTarget, signal?: AbortSignal): Promise<Duplex> {
    // An already-aborted signal never fires its event, so the request would otherwise open a tunnel nobody awaits.
    if (signal?.aborted) {
      throw new HelmxError('aborted', 'tunnel establishment cancelled', 499, { nodeId })
    }
    const normalized = normalizeTunnelTarget(target)
    if (this.#closed) {
      throw new HelmxError('node_offline', `node ${nodeId} is offline; cannot establish tunnel`, 409, { nodeId })
    }
    const conn = this.#connections.get(nodeId)
    if (conn === undefined) {
      throw new HelmxError('node_offline', `node ${nodeId} is offline; cannot establish tunnel`, 409, { nodeId })
    }
    const open = conn.rpc.nodeTunnelOpen
    if (open === undefined) {
      throw new HelmxError('node_tunnel_not_supported', `node ${nodeId} daemon does not support passthrough tunnels`, 501, { nodeId })
    }
    const tunnelId = randomUUID()
    const epoch = this.#epochOf(nodeId)
    const timeoutMs = 10_000
    const openInput: NodeTunnelOpenInput = {
      tunnelId,
      ...(normalized.host === undefined ? {} : { host: normalized.host }),
      port: normalized.port,
    }
    const targetDetails = { nodeId, tunnelId, port: normalized.port }

    /** Best-effort notification to node to cancel pending connect (fault-tolerant so broken sockets/unsupported daemons don't block local cleanup). */
    const abortNode = (): void => {
      conn.rpc.nodeTunnelAbort?.(tunnelId).catch(() => undefined)
    }

    let resolvePromise!: (duplex: Duplex) => void
    let rejectPromise!: (error: HelmxError) => void
    const pendingPromise = new Promise<Duplex>((resolve, reject) => {
      resolvePromise = resolve
      rejectPromise = reject
    })
    // Prevent unhandledRejection when a synchronous rejection fires before caller awaits.
    pendingPromise.catch(() => undefined)

    const rejectPending = (error: HelmxError): void => {
      if (pending.settled) return
      pending.settled = true
      clearTimeout(timer)
      this.#tunnels.dropPending(tunnelId)
      rejectPromise(error)
    }

    const timer = setTimeout(() => {
      abortNode()
      rejectPending(new HelmxError(
        'node_tunnel_timeout',
        `node ${nodeId} tunnel ${tunnelId} did not connect back within ${timeoutMs}ms`,
        504,
        { nodeId, tunnelId },
      ))
    }, timeoutMs)
    timer.unref?.()

    const pending: PendingTunnel = {
      tunnelId,
      nodeId,
      epoch,
      timeoutMs,
      timer,
      grant: (duplex) => {
        if (pending.settled) { duplex.destroy(); return }
        pending.settled = true
        clearTimeout(timer)
        // Remove pending, register active, and hook close cleanup (see `tunnel-table.ts`).
        this.#tunnels.activate(tunnelId, nodeId, duplex)
        resolvePromise(duplex)
      },
      reject: rejectPending,
      settled: false,
    }
    this.#tunnels.addPending(pending)

    const onAbort = (): void => {
      abortNode()
      pending.reject(new HelmxError('aborted', 'tunnel establishment cancelled', 499, { nodeId, tunnelId }))
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    // Reconcile RPC result in the background without blocking (`slow`/`closed` RPCs won't stall timeout/abort);
    // only failures prior to settlement reject early, with rejections observed to prevent unhandled errors.
    void open(openInput).then(
      (result: unknown) => {
        try {
          if (pending.settled) return
          if (
            typeof result !== 'object' ||
            result === null ||
            typeof (result as { ok?: unknown }).ok !== 'boolean'
          ) {
            abortNode()
            pending.reject(new HelmxError(
              'node_tunnel_connect_failed',
              `node ${nodeId} returned malformed tunnel RPC response`,
              502,
              targetDetails,
            ))
            return
          }
          const typed = result as { ok: boolean; error?: { code?: unknown; message?: unknown } }
          if (typed.ok) return
          const rawCode = typeof typed.error?.code === 'string' ? typed.error.code : ''
          const rawMsg =
            typeof typed.error?.message === 'string' && typed.error.message !== ''
              ? typed.error.message
              : 'unknown tunnel error'
          const { code, status } = tunnelRpcFailureOf(rawCode)
          abortNode()
          pending.reject(new HelmxError(
            code,
            `node ${nodeId} failed to establish tunnel: ${rawMsg}`,
            status,
            targetDetails,
          ))
        } catch (err) {
          if (pending.settled) return
          abortNode()
          pending.reject(new HelmxError(
            'node_tunnel_connect_failed',
            `node ${nodeId} returned invalid tunnel RPC response: ${err instanceof Error ? err.message : String(err)}`,
            502,
            targetDetails,
          ))
        }
      },
      (error: unknown) => {
        if (pending.settled) return
        abortNode()
        pending.reject(new HelmxError(
          'node_tunnel_connect_failed',
          `node ${nodeId} tunnel RPC failed: ${error instanceof Error ? error.message : String(error)}`,
          502,
          targetDetails,
        ))
      },
    ).catch((error: unknown) => {
      if (pending.settled) return
      abortNode()
      pending.reject(new HelmxError(
        'node_tunnel_connect_failed',
        `node ${nodeId} tunnel RPC handler failed: ${error instanceof Error ? error.message : String(error)}`,
        502,
        targetDetails,
      ))
    })

    try {
      return await pendingPromise
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }

  /**
   * Dedicated gateway first-frame check (pure auth/matching; framing stays inside the gateway):
   * returns true only when auth, single-use pending match, and epoch recheck all pass, letting the gateway
   * emit `{ type: 'ok' }` and hand over the Duplex (`grantTunnel`); on any mismatch returns false (gateway
   * sends error frame, closes, and destroys the stream without leaking).
   */
  async acceptTunnel(
    nodeId: string,
    token: string,
    tunnelId: string,
  ): Promise<boolean> {
    const pending = this.#tunnels.getPending(tunnelId)
    if (pending === undefined || pending.settled) return false
    if (pending.nodeId !== nodeId) return false
    if (pending.epoch !== this.#epochOf(nodeId)) return false
    if (!(await this.authenticateToken(nodeId, token))) return false
    if (pending.settled || this.#tunnels.getPending(tunnelId) !== pending) return false
    return true
  }

  /** Gateway Duplex handoff after `acceptTunnel` returned true; destroys incoming stream without leaking if pending already failed to settle. */
  grantTunnel(tunnelId: string, duplex: Duplex): void {
    this.#tunnels.grant(tunnelId, duplex)
  }

  /** Reject an in-flight tunnel explicitly (the gateway lost its socket while authentication was in flight); no-op once settled. */
  rejectTunnel(tunnelId: string, error: HelmxError): void {
    this.#tunnels.rejectPending(tunnelId, error)
  }

  // --- Cross-node bidirectional pipe processes -------------------------------------------

  /** Whether the node currently has pending or active non-detachable (blocking) pipe processes. */
  hasBlockingPipes(nodeId: string): boolean {
    return this.#pipes.hasBlockingForNode(nodeId)
  }

  /** Test-only helper: counts of pending, active, and blocking pipes. */
  debugPipeCounts(): { pending: number; active: number; blocking: number } {
    return this.#pipes.counts()
  }

  /**
   * Open a bidirectional stdio pipe process on a remote node via `/ws/node-pipe`:
   * - validates input before reachability/capability checks (`400 validation_error`);
   * - offline / closed registry -> `409 node_offline` (0ms fail-fast, never falls back to local);
   * - daemon did not declare `capabilities.pipeProcess === true` -> `501 node_capability_unsupported`;
   * - draining node -> `503 node_draining`;
   * - handshake timeout -> `504 node_pipe_timeout`;
   * - abort -> `499 aborted`;
   * - sends best-effort `nodePipeAbort` on any setup failure/cancel/timeout.
   */
  async openPipeProcess(
    nodeId: string,
    input: OpenPipeProcessInput,
    signal?: AbortSignal,
  ): Promise<PipeProcessHandle> {
    if (signal?.aborted) {
      throw new HelmxError('aborted', 'pipe process establishment cancelled', 499, { nodeId })
    }
    const normalized = normalizeOpenPipeProcessInput(input)
    if (this.#closed) {
      throw new HelmxError('node_offline', `node ${nodeId} is offline; cannot open pipe process`, 409, { nodeId })
    }
    const conn = this.#connections.get(nodeId)
    if (conn === undefined) {
      throw new HelmxError('node_offline', `node ${nodeId} is offline; cannot open pipe process`, 409, { nodeId })
    }
    if (conn.capabilities?.pipeProcess !== true || conn.rpc.nodePipeOpen === undefined) {
      throw new HelmxError(
        'node_capability_unsupported',
        `node ${nodeId} daemon does not support pipe processes (missing pipeProcess capability)`,
        501,
        { nodeId, capability: 'pipeProcess' },
      )
    }

    const pipeId = randomUUID()
    const epoch = this.#epochOf(nodeId)
    const timeoutMs = normalized.timeoutMs
    const open = conn.rpc.nodePipeOpen
    const openInput: NodePipeOpenInput = {
      pipeId,
      command: normalized.command,
      ...(normalized.args.length > 0 ? { args: [...normalized.args] } : {}),
      cwd: normalized.cwd,
      ...(normalized.env !== undefined ? { env: { ...normalized.env } } : {}),
      ...(normalized.detached ? { detached: true } : {}),
      ...(normalized.detachable ? { detachable: true } : {}),
      timeoutMs,
    }
    const pipeDetails = { nodeId, pipeId }

    const abortNode = (): void => {
      conn.rpc.nodePipeAbort?.(pipeId).catch(() => undefined)
    }

    let resolvePromise!: (handle: PipeProcessHandle) => void
    let rejectPromise!: (error: HelmxError) => void
    const pendingPromise = new Promise<PipeProcessHandle>((resolve, reject) => {
      resolvePromise = resolve
      rejectPromise = reject
    })
    pendingPromise.catch(() => undefined)

    const rejectPending = (error: HelmxError): void => {
      if (pending.settled) return
      pending.settled = true
      clearTimeout(timer)
      this.#pipes.dropPending(pipeId)
      rejectPromise(error)
    }

    const timer = setTimeout(() => {
      abortNode()
      rejectPending(
        new HelmxError(
          'node_pipe_timeout',
          `node ${nodeId} pipe ${pipeId} did not connect back within ${timeoutMs}ms`,
          504,
          pipeDetails,
        ),
      )
    }, timeoutMs)
    timer.unref?.()

    const pending: PendingPipe = {
      pipeId,
      nodeId,
      epoch,
      detachable: normalized.detachable,
      timeoutMs,
      timer,
      grant: (duplex) => {
        if (pending.settled) {
          duplex.destroy()
          return
        }
        pending.settled = true
        clearTimeout(timer)
        this.#pipes.activate(pipeId, nodeId, normalized.detachable, duplex)
        // Construct handle synchronously during grant so binary frame listeners attach before any data arrives.
        const handle = createRemotePipeHandle({ pipeId, nodeId, duplex })
        resolvePromise(handle)
      },
      reject: rejectPending,
      settled: false,
    }
    this.#pipes.addPending(pending)

    const onAbort = (): void => {
      abortNode()
      pending.reject(new HelmxError('aborted', 'pipe process establishment cancelled', 499, pipeDetails))
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    void open(openInput)
      .then(
        (result: unknown) => {
          try {
            if (pending.settled) return
            if (
              typeof result !== 'object' ||
              result === null ||
              typeof (result as { ok?: unknown }).ok !== 'boolean'
            ) {
              abortNode()
              pending.reject(
                new HelmxError(
                  'node_pipe_open_failed',
                  `node ${nodeId} returned malformed pipe RPC response`,
                  502,
                  pipeDetails,
                ),
              )
              return
            }
            const typed = result as { ok: boolean; error?: { code?: unknown; message?: unknown } }
            if (typed.ok) return
            const rawCode = typeof typed.error?.code === 'string' ? typed.error.code : ''
            const rawMsg =
              typeof typed.error?.message === 'string' && typed.error.message !== ''
                ? typed.error.message
                : 'unknown pipe error'
            const { code, status } = pipeRpcFailureOf(rawCode)
            abortNode()
            pending.reject(
              new HelmxError(
                code,
                `node ${nodeId} failed to open pipe process: ${rawMsg}`,
                status,
                pipeDetails,
              ),
            )
          } catch (err) {
            if (pending.settled) return
            abortNode()
            pending.reject(
              new HelmxError(
                'node_pipe_open_failed',
                `node ${nodeId} returned invalid pipe RPC response: ${err instanceof Error ? err.message : String(err)}`,
                502,
                pipeDetails,
              ),
            )
          }
        },
        (error: unknown) => {
          if (pending.settled) return
          const msg = error instanceof Error ? error.message : String(error)
          if (/^\[birpc\] function "[^"]+" not found$/.test(msg)) {
            pending.reject(
              new HelmxError(
                'node_capability_unsupported',
                `node ${nodeId} daemon does not implement nodePipeOpen`,
                501,
                { ...pipeDetails, capability: 'pipeProcess' },
              ),
            )
            return
          }
          abortNode()
          pending.reject(
            new HelmxError(
              'node_pipe_open_failed',
              `node ${nodeId} pipe RPC failed: ${msg}`,
              502,
              pipeDetails,
            ),
          )
        },
      )
      .catch((error: unknown) => {
        if (pending.settled) return
        abortNode()
        pending.reject(
          new HelmxError(
            'node_pipe_open_failed',
            `node ${nodeId} pipe RPC handler failed: ${error instanceof Error ? error.message : String(error)}`,
            502,
            pipeDetails,
          ),
        )
      })

    try {
      return await pendingPromise
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }

  /**
   * Dedicated `/ws/node-pipe` first-frame atomic check: verifies pending entry, nodeId, epoch,
   * current connection health, and token before the gateway sends `{ type: 'ok' }` and calls `grantPipe`.
   */
  async acceptPipe(nodeId: string, token: string, pipeId: string): Promise<boolean> {
    const pending = this.#pipes.getPending(pipeId)
    if (pending === undefined || pending.settled) return false
    if (pending.nodeId !== nodeId) return false
    if (pending.epoch !== this.#epochOf(nodeId)) return false
    const conn = this.#connections.get(nodeId)
    if (conn === undefined || conn.socket.readyState !== conn.socket.OPEN) return false
    if (!(await this.authenticateToken(nodeId, token))) return false
    if (pending.settled || this.#pipes.getPending(pipeId) !== pending) return false
    if (pending.epoch !== this.#epochOf(nodeId)) return false
    const connAfter = this.#connections.get(nodeId)
    if (connAfter !== conn || connAfter.socket.readyState !== connAfter.socket.OPEN) return false
    return true
  }

  /** Gateway Duplex handoff after `acceptPipe` returned true. */
  grantPipe(pipeId: string, duplex: Duplex): void {
    this.#pipes.grant(pipeId, duplex)
  }

  /** Reject an in-flight pipe explicitly (e.g. gateway socket closed during auth); no-op once settled. */
  rejectPipe(pipeId: string, error: HelmxError): void {
    this.#pipes.rejectPending(pipeId, error)
  }

  /**
   * Heartbeat handler: refreshes only when `nodeId` matches the sending socket's registered identity;
   * updates `conn.health` when a valid health snapshot is attached (invalid snapshots are ignored without
   * blocking `lastSeenAt` refresh; birpc serializes trailing undefined as null, treated identically to omitted);
   * when `upgradeCommit` is present, ACK reflects real commit acceptance (invalid/mismatched -> false);
   * normal heartbeats (without commit) always return true.
   */
  noteHeartbeat(nodeId: string, fromSocket: WsSocket, input?: NodeHeartbeatInput): boolean {
    const conn = this.#connections.get(nodeId)
    if (conn === undefined || conn.socket !== fromSocket) return false
    const now = Date.now()
    conn.lastSeenAt = now
    if (input !== undefined && input !== null) {
      const health = sanitizeNodeHealth(input.health)
      if (health !== undefined) {
        const changed = !nodeHealthEquals(conn.health, health)
        conn.health = health
        conn.healthReceivedAt = now
        if (changed) this.#notifyNodeHealthUpdated(nodeId)
      }
      if (input.upgradeCommit !== undefined && input.upgradeCommit !== null) {
        return this.#upgrades.applyCommit(nodeId, conn, input.upgradeCommit)
      }
    }
    return true
  }

  /**
   * Immediately disconnect the specified node (called when API deletes/revokes credentials). Idempotent.
   *
   * Revocation invariant: even if no published connection exists yet, still increment the revocation epoch so any
   * in-flight registration (`await authenticate`) is rejected when it resumes, never bringing a revoked connection online.
   */
  disconnect(nodeId: string): void {
    const conn = this.#connections.get(nodeId)
    if (conn !== undefined) {
      this.#evict(nodeId, conn, 'revoked')
      return
    }
    // No published connection yet: still bump epoch to invalidate in-flight registrations.
    this.#nodeEpoch.set(nodeId, this.#epochOf(nodeId) + 1)
  }

  #dispatchOutput(nodeId: string, event: EnvExecOutputEvent): void {
    const sinks = this.#outputSinks.get(nodeId)
    if (sinks === undefined) return
    for (const sink of sinks) {
      try {
        sink(event)
      } catch (error) {
        // One sink's error must not affect other sinks.
        this.#onError(`output sink(${nodeId}) threw`, error)
      }
    }
  }

  /** Current revocation epoch (starts at 0; incremented on evict/disconnect/replace). */
  #epochOf(nodeId: string): number {
    return this.#nodeEpoch.get(nodeId) ?? 0
  }

  #notifyNodeChanged(nodeId: string, online: boolean): void {
    for (const listener of [...this.#nodeChangedListeners]) {
      try {
        listener(nodeId, online)
      } catch (error) {
        // Listener errors must not break the registry.
        this.#onError(`nodeChanged listener(${nodeId}) threw`, error)
      }
    }
  }

  #notifyNodeHealthUpdated(nodeId: string): void {
    for (const listener of [...this.#nodeHealthListeners]) {
      try {
        listener(nodeId)
      } catch (error) {
        // Listener errors must not break the registry.
        this.#onError(`nodeHealthUpdated listener(${nodeId}) threw`, error)
      }
    }
  }

  #evict(nodeId: string, conn: NodeConnection, reason: string): void {
    if (this.#connections.get(nodeId) !== conn) return
    this.#connections.delete(nodeId)
    // Do NOT clear upgrade waiters on disconnect: upgrades naturally close the old socket when the candidate
    // replaces it, and only the candidate's commit heartbeat confirms success. Waiters settle only via
    // cancel / timeout / registry.close / matching commit—never prematurely on disconnect.
    // Increment revocation epoch so in-flight registrations and late events from this proxy are invalidated.
    this.#nodeEpoch.set(nodeId, this.#epochOf(nodeId) + 1)
    try {
      conn.rpc.$close()
    } catch {
      // already closed.
    }
    if (conn.socket.readyState === conn.socket.OPEN || conn.socket.readyState === conn.socket.CONNECTING) {
      try {
        conn.socket.close(1000, reason)
      } catch {
        // ignore.
      }
    }
    // Reject all pending tunnels and destroy all active tunnel duplexes for this node on disconnect:
    // tunnel lifetime is tied to this connection's generation (epoch), so replacement invalidates it without leaks.
    this.#tunnels.finalize((owner) => owner === nodeId, {
      pending: (owner, tunnelId) => new HelmxError(
        'node_offline',
        `node ${owner} disconnected; tunnel ${tunnelId} establishment aborted`,
        409,
        { nodeId: owner, tunnelId },
      ),
      active: (owner, tunnelId) => new HelmxError(
        'node_offline',
        `node ${owner} disconnected; tunnel ${tunnelId} closed`,
        409,
        { nodeId: owner, tunnelId },
      ),
    })
    this.#pipes.finalize((owner) => owner === nodeId, {
      pending: (owner, pipeId) => new HelmxError(
        'node_offline',
        `node ${owner} disconnected; pipe ${pipeId} establishment aborted`,
        409,
        { nodeId: owner, pipeId },
      ),
      active: (owner, pipeId) => new HelmxError(
        'node_pipe_closed',
        `node ${owner} disconnected; pipe ${pipeId} closed`,
        409,
        { nodeId: owner, pipeId },
      ),
    })
    this.#notifyNodeChanged(nodeId, false)
    this.#wakeWaiters(nodeId)
    // No connection left to sweep: stop the interval instead of ticking on an empty map (registration restarts it).
    if (this.#connections.size === 0 && this.#sweeper !== undefined) {
      clearInterval(this.#sweeper)
      this.#sweeper = undefined
    }
  }

  #wakeWaiters(nodeId: string): void {
    for (const waiter of [...this.#waiters]) {
      if (waiter.nodeId !== nodeId) continue
      this.#waiters.delete(waiter)
      const conn = this.#connections.get(nodeId)
      waiter.resolve(conn !== undefined ? conn.rpc : undefined)
    }
  }

  /** Wait for a node to come back online; returns `undefined` if `context` is cancelled. */
  async waitForNodeOnline(nodeId: string, context: Context): Promise<NodeEnvRpcFunctions | undefined> {
    if (this.#closed || context.abortSignal?.aborted) return undefined
    const existing = this.#connections.get(nodeId)
    if (existing !== undefined) return existing.rpc
    const waiter: Waiter = {
      nodeId,
      resolve: () => undefined,
      cancelled: () => undefined,
    }
    const promise = new Promise<NodeEnvRpcFunctions | undefined>((resolve) => {
      waiter.resolve = resolve
    })
    const cancelPromise = new Promise<undefined>((resolve) => {
      waiter.cancelled = () => resolve(undefined)
    })
    const signal = context.abortSignal
    const onAbort = () => waiter.cancelled()
    signal?.addEventListener('abort', onAbort, { once: true })
    this.#waiters.add(waiter)
    try {
      return await Promise.race([promise, cancelPromise])
    } finally {
      signal?.removeEventListener('abort', onAbort)
      this.#waiters.delete(waiter)
    }
  }

  /** Exposes RPC lookup for fabric's `NodeRpcResolver`. */
  getNodeEnvRpc(nodeId: string): NodeEnvRpcFunctions | undefined {
    return this.#connections.get(nodeId)?.rpc
  }

  #ensureSweeper(): void {
    if (this.#sweeper !== undefined || this.#closed) return
    this.#sweeper = setInterval(() => {
      const now = Date.now()
      for (const [nodeId, conn] of [...this.#connections]) {
        if (now - conn.lastSeenAt > this.#heartbeatTimeoutMs) {
          this.#evict(nodeId, conn, 'heartbeat timeout')
        } else if (
          conn.health !== undefined &&
          conn.healthReceivedAt !== undefined &&
          now - conn.healthReceivedAt > this.#heartbeatTimeoutMs
        ) {
          conn.health = undefined
          conn.healthReceivedAt = undefined
          this.#notifyNodeHealthUpdated(nodeId)
        }
      }
    }, Math.min(10_000, this.#heartbeatTimeoutMs))
    this.#sweeper.unref()
  }

  /** Close the registry: disconnect all connections (closing sockets + RPCs), wake waiters, and clear sinks. */
  async close(): Promise<void> {
    this.#closed = true
    if (this.#sweeper !== undefined) {
      clearInterval(this.#sweeper)
      this.#sweeper = undefined
    }
    // Settle all tunnels (reject pending; unregister active and destroy duplexes so consumers see disconnect).
    this.#tunnels.finalize(() => true, {
      pending: (_nodeId, tunnelId) => new HelmxError(
        'node_offline',
        `registry closed; tunnel ${tunnelId} establishment aborted`,
        409,
        { tunnelId },
      ),
      active: (_nodeId, tunnelId) => new HelmxError(
        'node_offline',
        `registry closed; tunnel ${tunnelId} closed`,
        409,
        { tunnelId },
      ),
    })
    this.#pipes.finalize(() => true, {
      pending: (_nodeId, pipeId) => new HelmxError(
        'node_offline',
        `registry closed; pipe ${pipeId} establishment aborted`,
        409,
        { pipeId },
      ),
      active: (_nodeId, pipeId) => new HelmxError(
        'node_pipe_closed',
        `registry closed; pipe ${pipeId} closed`,
        409,
        { pipeId },
      ),
    })
    this.#upgrades.rejectAll(new HelmxUpgradeCancelledError('registry closed'))
    for (const [nodeId, conn] of [...this.#connections]) {
      this.#evict(nodeId, conn, 'registry closed')
    }
    this.#connections.clear()
    for (const waiter of [...this.#waiters]) {
      this.#waiters.delete(waiter)
      waiter.resolve(undefined)
    }
    this.#outputSinks.clear()
    this.#nodeEpoch.clear()
    this.#nodeChangedListeners.clear()
    this.#nodeHealthListeners.clear()
  }
}

export type { NodeRegisterInput }
export type { NodeHealthSnapshot, NodeHeartbeatInput } from '@helmx/protocol'
