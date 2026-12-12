/**
 * Environment orchestration (`EnvFabric`): provides `pi-durable` `ExecutionEnv` instances per target.
 *
 * - `local`: reuses `pi-durable`'s `NodeExecutionEnv` in-process (no RPC);
 * - Remote BYOM nodes: `RemoteExecutionEnv` over `NodeRegistry` (WS+birpc);
 *   waits for reconnect when offline (cancellable) and **never falls back to local**;
 * - Env option injection (managed `HELMX_TOKEN` / `HELMX_HUB_URL` / `HELMX_CONVERSATION_ID` /
 *   SecretStash secrets) via the `envOptions` callback: the secret service lives outside fabric,
 *   and fabric only consumes the callback output without holding secrets itself;
 * - Passthrough tunnels (`openTunnel`): let plugins and runtimes open raw Duplex streams
 *   to controlled Unix Sockets / Windows Named Pipes without leaking protocol logic into `@helmx/node`.
 *
 * Cache lifecycle (bounded without ref-counting or LRU machinery):
 * - **Conversation-scoped targets (`envForTarget` with `conversationId`)**: cached per
 *   `(conversationId, nodeId, cwd)`; `evictConversation` removes all entries for a conversation when
 *   it is deleted or its `nodeId`/`cwd` changes. Eviction only removes cache entries and never calls
 *   `cleanup` to kill in-flight commands—active `exec`/readers keep referencing the old instance and
 *   finish normally (aborts kill explicitly elsewhere), and the instance is GC'd after the last in-flight
 *   operation finishes (no unbounded growth, no accidental kills);
 * - **Non-conversation targets (`envFor` / `envForTarget` without `conversationId`)**: short-lived
 *   objects—created fresh on every call and discarded after use, never cached (gates and non-conversation
 *   HTTP execs). Remote instances self-register/unregister output sinks per `exec` lifecycle (see
 *   `remote-env.ts`), leaving nothing in registries when discarded.
 */

import type { ExecutionEnv } from '@earendil-works/pi-durable/env'
import { createLocalExecutionEnv } from './local-host-env.js'
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context'
import {
  HelmxError,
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
import {
  createNodePathUsageIo,
  scanPathUsage,
  validatePosixScanPath,
} from '@helmx/env-io'
import net from 'node:net'
import type { Duplex } from 'node:stream'
import type { Server as HttpServer } from 'node:http'
import { NodeRegistry, normalizeTunnelTarget, projectNodeMetadata, type NodeConnection, type NodeMetadata, type UpgradeWaiterHandle } from './registry.js'
import { RemoteExecutionEnv } from './remote-env.js'
import { createScopedExecutionEnv, type EnvTarget, type ScopedExecutionEnv } from './scoped-env.js'
import type { EnvOptionsComposer } from './env-types.js'
import { attachNodeTunnelGateway } from './ws-tunnel-gateway.js'
import { attachNodePipeGateway } from './ws-pipe-gateway.js'
import { attachNodeWsGateway, NodeTransportClosedError } from './ws-gateway.js'
import { normalizeOpenPipeProcessInput, openLocalPipeProcess } from './local-pipe.js'
import { scanNodeTree } from './scan-tree.js'
import { createScopedNodeFs, createTargetLock } from './scoped-fs.js'
import { createReadOnlyGitHistory } from './readonly-git.js'

interface EnvFabricOptions {
  /**
   * Hub host platform (defaults to `process.platform`). Only injected by tests or controlled hosts;
   * production never fabricates the local platform, and remote platforms always use values reported at node registration.
   */
  hubPlatform?: () => string | undefined
  /** Node token authenticator (provided by external token store; defaults to rejecting all registrations). */
  authenticate?: (nodeId: string, token: string) => boolean | Promise<boolean>
  /** Heartbeat interval and offline timeout (ms). */
  heartbeatIntervalMs?: number
  heartbeatTimeoutMs?: number
  /**
   * Callback injecting extra env vars before exec (e.g. `HELMX_HUB_URL`, `HELMX_CONVERSATION_ID`,
   * managed `HELMX_TOKEN`, SecretStash secrets). Wired externally to the secret service—fabric holds no secrets.
   */
  envOptions?: EnvOptionsComposer
  /** Directory prepended to PATH for local exec (helmx CLI wrapper dir; defaults to none). */
  cliBinDir?: () => string | undefined
  /** Cap on waiting for reconnect during remote file RPCs (ms); see `remote-env.ts` for default. */
  remoteRpcWaitTimeoutMs?: number
  /** Diagnostic logger when releasing resources fails during `dispose` fallback cleanup (defaults to `console.error`). */
  logReleaseError?: (message: string) => void
}

/** Read-only diagnostic snapshot for external inspection (`debugBases`; never affects business logic). */
interface EnvTargetSnapshot {
  key: string
  nodeId: string
  cwd: string
  /** Only conversation targets are cached, so every entry carries its conversation id. */
  conversationId: number
}

/**
 * Runtime execution port: the narrow surface the session runtime consumes (targets, online facts, tunnels,
 * path-usage scans, conversation eviction). Satisfied structurally by `EnvFabric.execution`; the kernel types
 * its consumer side as `ExecutionTargetPort` and never sees the connection registry.
 */
export interface ExecutionPort {
  /**
   * Unscoped execution environment (gates / unscoped HTTP exec):
   * **short-lived instance**—created fresh on every call and discarded after use, never cached.
   * Local runs directly in-process; remote goes over RPC; unknown nodes return a `RemoteExecutionEnv`
   * (waits for reconnect on use), **never falling back to local**.
   */
  envFor(nodeId: string, cwd: string): ExecutionEnv
  /**
   * Conversation-scoped execution environment (preferred entrypoint): concurrent conversations sharing
   * `(nodeId, cwd)` each get an isolated env-option scope—every command invokes `envOptions` freshly
   * (bound managed token / `HELMX_CONVERSATION_ID` / SecretStash secrets) without caching or borrowing
   * another conversation's snapshot. Transport stays shared (one connection per node), while per-command
   * env options stay isolated. When `conversationId` is omitted, no secrets are injected (fail-closed)
   * and instances are short-lived (not cached); when `conversationId` is present, instances are cached
   * per conversation and released via `evictConversation` on deletion or target change.
   */
  envForTarget(target: EnvTarget): ScopedExecutionEnv
  /** Whether a remote node is online (`local` is always true). */
  isOnline(nodeId: string): boolean
  /** Wait for a remote node to come online (cancellable); `local` is always true. */
  waitForOnline(nodeId: string, context: Context): Promise<boolean>
  /** Hub URL reported by a node at registration (kept current for remote spawned processes connecting back). */
  getNodeHubUrl(nodeId: string): string | undefined
  /**
   * Hub host platform fact (`process.platform` format): injectable by tests / controlled hosts; production never
   * fabricates the local platform, and remote platforms always use values reported at node registration.
   */
  hubPlatform(): string
  /**
   * Minimal read-only port for a node's platform (`process.platform` format): `local` always returns Hub host;
   * remote returns the value reported at registration (undefined if unreported or offline). Callers use this for
   * target-platform-aware path normalization—never guessing or falling back to Hub platform when unknown.
   */
  nodePlatformOf(nodeId: string): string | undefined
  /**
   * First-class TCP passthrough tunnel primitive: opens a raw Duplex to TCP `host:port` on the target node.
   * - `local`: direct in-process `net.connect`;
   * - remote: reuses the registry tunnel table (served by the dedicated WS tunnel gateway without a second transport);
   * - unknown/offline node: throws `HelmxError('node_offline', ..., 409)` explicitly, never falling back to local;
   * - abort/timeout/error: throws explicitly and guarantees resource cleanup (no leaked Duplex).
   */
  openTunnel(nodeId: string, target: NodeTunnelTarget, signal?: AbortSignal): Promise<Duplex>
  /**
   * Cross-node bidirectional stdio pipe process:
   * - `local`: direct in-process `child_process.spawn`;
   * - remote: `/ws/node-pipe` binary-framed channel via `NodeRegistry`;
   * - offline -> `409 node_offline`, draining -> `503 node_draining`, unsupported -> `501 node_capability_unsupported`.
   */
  openPipeProcess(nodeId: string, input: OpenPipeProcessInput, signal?: AbortSignal): Promise<PipeProcessHandle>
  /**
   * Snapshot of processes occupying a path on the target node (pre-deletion diagnostics; not a cross-process mutex):
   * - `local`: read-only `/proc` scan inside the Hub process (zero helper spawns; never spawns inside target cwd);
   *   only inspects `cwd`/`fd`/`comm`, never `cmdline`/`environ`;
   * - remote: scans on the target node via `envPathUsage` RPC, **never falling back to local**; offline nodes throw
   *   `409 node_offline`, older daemons missing the method throw `501 path_usage_not_supported`, non-permission
   *   errors or cap hits during observability return `complete=false` (callers must fail-closed rather than treating
   *   as zero usage); permission-blocked processes (cross-uid or non-dumpable like `systemd --user`) increment
   *   `unobservable` and appear in `diagnostics` without clearing `complete` (same-uid Hub-managed processes stay observable);
   * - non-Linux platforms fail explicitly with `not_supported` (`HelmxError('path_usage_not_supported')`);
   * - argument validation precedes capability and reachability checks: relative / NUL / oversized paths are
   *   always `validation_error`, while syntactically valid Windows-shaped absolute paths are `not_supported`.
   */
  inspectPathUsage(nodeId: string, path: string, signal?: AbortSignal): Promise<NodePathUsage>
  /**
   * Single-RPC bounded directory tree snapshot on `nodeId`:
   * - 0ms `409 node_offline` fail-fast for offline remote nodes (never waits 30s or falls back to local);
   * - `local` executes `scanLocalDirectoryTree` in-process;
   * - remote invokes `envScanTree` RPC and fails explicitly with `501 node_capability_unsupported` on daemons lacking it.
   */
  scanTree(nodeId: string, rootPath: string, opts?: EnvScanTreeOptions, signal?: AbortSignal): Promise<EnvScanTreeResult>
  /**
   * Cross-node logical target lock keyed by `(nodeId, canonical-or-normalized-path)` (never runs local
   * `fs.realpath` on remote paths).
   */
  withTargetLock<T>(target: TargetPathRef, fn: () => Promise<T>, opts?: { signal?: AbortSignal }): Promise<T>
  /** Construct a generic cross-node `ScopedNodeFs` handle rooted at `(nodeId, rootPath)`. */
  scopedFs(target: ScopedFsTarget): ScopedNodeFs
  /** Generic cross-node read-only Git history inspection + safe opt-in `initRepo`. */
  readonly readOnlyGitHistory: HelmxHostReadOnlyGitHistoryApi
  /**
   * Release all cached target instances for a conversation: deletes entries only (never calls `cleanup` to kill
   * in-flight commands—active `exec`/readers finish using their held references; see file header comment).
   * Called on conversation deletion or `nodeId`/`cwd` updates.
   */
  evictConversation(conversationId: number): void
}

/** Handle for the node gateways attached to an HTTP listener by `NodeControlPort.attach`. */
export interface NodeGatewayHandle {
  /** Stop accepting node connections and close the tunnel gateway before the `/ws/node` gateway. */
  close(): Promise<void>
}

/**
 * Outcome of the narrow `requestUpgrade` operation: a structured node reply (`RpcResult`, or `undefined` when the
 * daemon returned nothing usable), or `transportClosed` when the in-flight call was swallowed because the node's
 * socket was preempted/closed (the upgrade state machine then waits for the commit waiter instead of failing).
 */
export type NodeUpgradeCallOutcome =
  | { readonly kind: 'reply'; readonly value: RpcResult<NodeUpgradeResult> | undefined }
  | { readonly kind: 'transportClosed' }

/**
 * Node control port: the controlled subset of the connection registry consumed by the node control plane
 * (`NodeManager`: tokens, health projection, upgrade state machine, busy facts) and by the Hub HTTP listener
 * (`attach`). It exposes frozen `NodeMetadata` projections only — never `NodeConnection`, `rpc` or `socket` — and
 * the only node RPCs it may issue are the two explicit upgrade operations below. The `NodeRegistry` itself is an
 * implementation detail of the fabric and is never exposed.
 */
export interface NodeControlPort {
  /** Frozen metadata of an online node (health projected against the heartbeat timeout), or `undefined` if offline. No transport handles. */
  get(nodeId: string): NodeMetadata | undefined
  /** Frozen metadata of all currently online nodes (health projected against the heartbeat timeout). No transport handles. */
  list(): NodeMetadata[]
  /** Sever a node connection (revocation / removal); offline listeners fire unless the node is no longer registered. */
  disconnect(nodeId: string): void
  /** Node online/offline change subscription; returns an unsubscribe function. */
  onNodeChanged(listener: (nodeId: string, online: boolean) => void): () => void
  /** Node health snapshot update subscription (publishes `node.changed` without firing connection-changed listeners). */
  onNodeHealthUpdated(listener: (nodeId: string) => void): () => void
  /** Heartbeat offline timeout (ms) used for health projection (`NodeInfo.health.ttlMs`). */
  readonly heartbeatTimeoutMs: number
  /** Whether a node currently has an in-flight upgrade confirmation waiter. */
  hasUpgradeWaiter(nodeId: string): boolean
  /**
   * Arm the upgrade commit waiter for a node (raced against the `nodeUpgrade` RPC by the upgrade state machine).
   * Concurrent waiters on the same node reject explicitly.
   */
  beginUpgrade(
    nodeId: string,
    params: { attemptId: string; targetVersion: string; previousVersion: string; timeoutMs: number },
  ): UpgradeWaiterHandle
  /** Whether the node currently has pending or active passthrough tunnels. */
  hasActiveTunnels(nodeId: string): boolean
  /** Whether the node currently has pending or active non-detachable (blocking) pipe processes. */
  hasBlockingPipes(nodeId: string): boolean
  /** Whether the node currently has active streaming exec output sinks (Hub-initiated remote execs in flight). */
  hasActiveOutputSinks(nodeId: string): boolean
  /**
   * Narrow upgrade operation 1 — preflight `nodeCheckUpgrade` against an online node (the node queries the npm
   * registry). Offline node → `409 node_offline`; node that did not declare the `upgrades` capability at
   * registration → `501 node_upgrade_not_supported` without sending any frame (legacy daemons are rejected here,
   * never misclassified as a transport failure). A declared node whose RPC answers birpc "method not found"
   * explicitly is likewise `501`. Returns the raw `RpcResult` (or `undefined`) for the kernel's boundary
   * validation; other transport errors reject unchanged.
   */
  checkUpgrade(nodeId: string, input: NodeUpgradeCheckInput): Promise<RpcResult<NodeUpgradeCheckResult> | undefined>
  /**
   * Narrow upgrade operation 2 — trigger `nodeUpgrade` on an online node with exactly the upgrade input (attempt id,
   * target version, registry url, force). Offline → `409 node_offline`; undeclared capability → `501
   * node_upgrade_not_supported` (no frame sent; caller terminates immediately, never waits for commit).
   * See `NodeUpgradeCallOutcome` for reply vs preempted-transport; other transport errors reject (caller maps them).
   */
  requestUpgrade(nodeId: string, input: NodeUpgradeRpcInput): Promise<NodeUpgradeCallOutcome>
  /**
   * Attach the node gateways to the Hub HTTP listener: `/ws/node` registration + heartbeat (WS+birpc) and the
   * `/ws/node-tunnel` passthrough gateway, both bound to this fabric's connection registry (so `authenticate`,
   * tunnels and upgrade waiters share exactly one registry with the kernel). Callable once per fabric.
   */
  attach(server: HttpServer): NodeGatewayHandle
}

/**
 * EnvFabric: exactly two structural ports split by consumer — `execution` for the session runtime and
 * `control` for the node control plane / HTTP listener — plus diagnostics and lifecycle. No registry access.
 */
export interface EnvFabric {
  /** Runtime execution port (kernel `ExecutionTargetPort`). */
  readonly execution: ExecutionPort
  /** Node control port (NodeManager + Hub HTTP node gateways). */
  readonly control: NodeControlPort
  /** Current number of cached target entries (diagnostics/tests only; never affects business logic). */
  debugBaseCount(): number
  /** Read-only snapshot of cached target entries (tests/observability only; never affects business logic). */
  debugBases(): EnvTargetSnapshot[]
  /** Shut down: clean up remote envs and close registry; idempotent; logs individual failures rather than swallowing them. */
  dispose(): Promise<void>
}

/**
 * Internal registry lookup for the test-only subpath (`@helmx/envfabric/testing`): tests that need to register
 * fake nodes or attach gateways with custom options reach the registry through here instead of the public
 * `EnvFabric` surface. Production sources must never import this.
 */
const internalRegistries = new WeakMap<EnvFabric, NodeRegistry>()

/** @internal test-only hook (re-exported from `./testing.ts`); never import from production code. */
export function internalRegistryOf(fabric: EnvFabric): NodeRegistry {
  const registry = internalRegistries.get(fabric)
  if (registry === undefined) throw new Error('envfabric: internal registry lookup failed (fabric not created by createEnvFabric)')
  return registry
}

/**
 * Strict RPC-boundary validation of node path-usage snapshots (`AGENTS.md` boundary schema discipline):
 * explicitly rejects malformed shapes, mismatched targets, or self-contradictory counts without accepting
 * partial snapshots (an empty snapshot from another directory must never justify deleting this directory).
 */
function validatePathUsageSnapshot(nodeId: string, expectedPath: string, value: unknown): NodePathUsage {
  const fail = (reason: string): HelmxError =>
    new HelmxError('node_path_usage_failed', `node ${nodeId} returned an invalid process-usage snapshot (${reason}); refusing to use it`, 502, {
      nodeId,
      expectedPath,
    })
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw fail('not an object')
  const v = value as Record<string, unknown>
  // Request correlation: snapshot must echo the normalized target path (prevents substituting another directory's snapshot).
  if (v['path'] !== expectedPath) {
    throw fail(`path does not match request (expected ${JSON.stringify(expectedPath)}, got ${JSON.stringify(String(v['path']))})`)
  }
  if (!Array.isArray(v['processes'])) throw fail('processes is not an array')
  if (v['processes'].length > 512) throw fail('processes exceeds array cap of 512')
  const processes: NodePathUsageProcess[] = []
  const seenPids = new Set<number>()
  for (const raw of v['processes']) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw fail('processes item is not an object')
    const p = raw as Record<string, unknown>
    if (!Number.isSafeInteger(p['pid']) || (p['pid'] as number) <= 0) throw fail('pid is not a positive integer')
    if (seenPids.has(p['pid'] as number)) throw fail(`processes contains duplicate PID ${p['pid']} (multiple references per process must be deduplicated)`)
    seenPids.add(p['pid'] as number)
    if (p['source'] !== 'cwd' && p['source'] !== 'fd') throw fail('source is not cwd|fd')
    if (typeof p['path'] !== 'string' || p['path'] === '') throw fail('process path is not a non-empty string')
    if (p['name'] !== undefined && typeof p['name'] !== 'string') throw fail('name is not a string')
    processes.push({
      pid: p['pid'] as number,
      ...(p['name'] !== undefined ? { name: p['name'] as string } : {}),
      source: p['source'] as 'cwd' | 'fd',
      path: p['path'] as string,
    })
  }
  if (!Number.isSafeInteger(v['matchedTotal']) || (v['matchedTotal'] as number) < 0) throw fail('matchedTotal is not a non-negative integer')
  const matchedTotal = v['matchedTotal'] as number
  if (typeof v['processesTruncated'] !== 'boolean') throw fail('processesTruncated is not a boolean')
  const truncated = v['processesTruncated'] as boolean
  // Self-consistency between count and list: total cannot be less than list length; truncated implies total > list;
  // non-truncated requires exact equality (e.g. truncated=true with matchedTotal=0 is self-contradictory).
  if (matchedTotal < processes.length) throw fail(`matchedTotal (${matchedTotal}) is less than list length (${processes.length})`)
  if (truncated && matchedTotal <= processes.length) {
    throw fail(`processesTruncated=true but matchedTotal (${matchedTotal}) does not exceed list length (${processes.length})`)
  }
  if (!truncated && matchedTotal !== processes.length) {
    throw fail(`not truncated, but matchedTotal (${matchedTotal}) disagrees with list length (${processes.length})`)
  }
  if (typeof v['complete'] !== 'boolean') throw fail('complete is not a boolean')
  // Blind-spot counter for unobservable processes (cross-uid or non-dumpable): must be a non-negative safe integer
  // when present; defaults to 0 when omitted (older nodes already report complete=false on any denial, so defaulting to 0
  // never turns blind spots into clean zero-blind-spot complete snapshots).
  if (v['unobservable'] !== undefined && (!Number.isSafeInteger(v['unobservable']) || (v['unobservable'] as number) < 0)) {
    throw fail('unobservable is not a non-negative integer')
  }
  const unobservable = (v['unobservable'] as number | undefined) ?? 0
  if (!Array.isArray(v['diagnostics'])) throw fail('diagnostics is not an array')
  if (v['diagnostics'].length > 128) throw fail('diagnostics exceeds array cap of 128')
  if (v['diagnostics'].some((d) => typeof d !== 'string')) throw fail('diagnostics item is not a string')
  return {
    path: v['path'] as string,
    processes,
    matchedTotal,
    processesTruncated: truncated,
    complete: v['complete'] as boolean,
    unobservable,
    diagnostics: v['diagnostics'] as string[],
  }
}

/** Validated `inspectPathUsage` argument: platform-independent input facts only (capability is decided later). */
type PathUsageArgument =
  | { ok: true; shape: 'posix' | 'win32'; value: string }
  | { ok: false; message: string }

/**
 * Argument validation for `inspectPathUsage` (boundary discipline: runs before any capability or reachability
 * check so malformed input is always `validation_error`, never masked by platform facts). POSIX absolute paths are
 * normalized here; Windows-shaped absolute paths pass as syntactically valid and are rejected downstream as
 * unsupported (never misreported as invalid POSIX paths).
 */
function validatePathUsageArgument(path: string): PathUsageArgument {
  if (typeof path !== 'string' || path.length === 0) return { ok: false, message: 'path must be a non-empty string' }
  if (path.includes('\u0000')) return { ok: false, message: 'path contains a NUL byte' }
  if (path.length > 4096) return { ok: false, message: `path exceeds 4096 characters (got ${path.length})` }
  if (targetPathShape(path) === 'win32') return { ok: true, shape: 'win32', value: path }
  const normalized = validatePosixScanPath(path)
  return normalized.ok ? { ok: true, shape: 'posix', value: normalized.value } : normalized
}

/** Direct in-process TCP dialer for `local` node passthrough tunnels (`helmx nodes forward`). */
function connectLocalTunnel(host: string, port: number, signal?: AbortSignal): Promise<Duplex> {
  if (signal?.aborted) {
    return Promise.reject(new HelmxError('aborted', 'local tunnel cancelled', 499, { nodeId: 'local', host, port }))
  }
  return new Promise<Duplex>((resolve, reject) => {
    const socket = net.connect({ host, port })
    let settled = false
    const cleanup = (): void => {
      socket.removeListener('connect', onConnect)
      socket.removeListener('error', onError)
      signal?.removeEventListener('abort', onAbort)
    }
    const onConnect = (): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve(socket)
    }
    const onError = (err: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      socket.destroy()
      reject(
        new HelmxError(
          'node_tunnel_connect_failed',
          `local TCP connect to ${host}:${port} failed: ${err.message}`,
          502,
          { nodeId: 'local', host, port },
        ),
      )
    }
    const onAbort = (): void => {
      if (settled) return
      settled = true
      cleanup()
      socket.destroy()
      reject(new HelmxError('aborted', 'local tunnel cancelled', 499, { nodeId: 'local', host, port }))
    }
    socket.once('connect', onConnect)
    socket.once('error', onError)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function createEnvFabric(options: EnvFabricOptions): EnvFabric {
  const { envOptions, cliBinDir } = options
  const logReleaseError = options.logReleaseError ?? ((message: string) => console.error(`[helmx] env fabric: ${message}`))
  // **Cache target backends only per conversation**: used solely by `envForTarget` with `conversationId`
  // (bounded by conversation lifetime via `evictConversation`). Unscoped targets always create fresh instances.
  const bases = new Map<string, ExecutionEnv>()
  const closing = new AbortController()
  const localTunnels = new Set<Duplex>()
  const localPipes = new Set<PipeProcessHandle>()
  const registry = new NodeRegistry({
    authenticate: options.authenticate ?? (() => false),
    ...(options.heartbeatIntervalMs === undefined ? {} : { heartbeatIntervalMs: options.heartbeatIntervalMs }),
    ...(options.heartbeatTimeoutMs === undefined ? {} : { heartbeatTimeoutMs: options.heartbeatTimeoutMs }),
    onError: (context, error) => logReleaseError(`${context}: ${error instanceof Error ? error.message : String(error)}`),
  })
  const hubPlatform = (): string => options.hubPlatform?.() || process.platform
  const remoteResolver = {
    getNodeEnvRpc: (nodeId: string): NodeEnvRpcFunctions | undefined => registry.getNodeEnvRpc(nodeId),
    waitForNodeOnline: (nodeId: string, context: Context) => registry.waitForNodeOnline(nodeId, context),
    addOutputSink: (nodeId: string, sink: (event: import('@helmx/protocol').EnvExecOutputEvent) => void) =>
      registry.addOutputSink(nodeId, sink),
    removeOutputSink: (nodeId: string, sink: (event: import('@helmx/protocol').EnvExecOutputEvent) => void) =>
      registry.removeOutputSink(nodeId, sink),
  }

  const baseKey = (nodeId: string, cwd: string, conversationId: number): string =>
    `${nodeId}\u0000${cwd}\u0000${conversationId}`

  /** Conversation id segment of `baseKey` (every cached key is built from a numeric conversation id). */
  const conversationIdOfKey = (key: string): number => Number(key.split('\u0000')[2])

  /** Create an uncached backend: local runs in-process; remote uses `RemoteExecutionEnv` (manages sinks per exec). */
  const freshBase = (nodeId: string, cwd: string): ExecutionEnv =>
    nodeId === 'local'
      ? createLocalExecutionEnv({ cwd })
      : new RemoteExecutionEnv(
          remoteResolver,
          {
            nodeId,
            cwd,
            ...(options.remoteRpcWaitTimeoutMs === undefined ? {} : { rpcWaitTimeoutMs: options.remoteRpcWaitTimeoutMs }),
          },
        )

  /** Get or create the dedicated backend for a conversation target (only targets with `conversationId` enter cache). */
  const baseFor = (nodeId: string, cwd: string, conversationId: number): ExecutionEnv => {
    const key = baseKey(nodeId, cwd, conversationId)
    let entry = bases.get(key)
    if (entry === undefined) {
      entry = freshBase(nodeId, cwd)
      bases.set(key, entry)
    }
    return entry
  }

  /** True when the remote node is registered and its WebSocket is currently OPEN (not CLOSING/CLOSED). */
  const isNodeTransportOpen = (nodeId: string): boolean => {
    const conn = registry.get(nodeId)
    return conn !== undefined && conn.socket.readyState === conn.socket.OPEN
  }

  /** Require an online node's RPC (shared by IPC bridge; fails immediately when offline without waiting for reconnect). */
  const requireRpc = async (nodeId: string, signal?: AbortSignal): Promise<NodeEnvRpcFunctions> => {
    if (signal?.aborted) throw new HelmxError('aborted', 'IPC call cancelled', 499)
    const rpc = registry.getNodeEnvRpc(nodeId)
    if (rpc !== undefined) return rpc
    throw new HelmxError('node_offline', `node ${nodeId} is offline; cannot establish IPC channel`, 409, { nodeId })
  }

  const execution: ExecutionPort = {
    envFor(nodeId: string, cwd: string): ExecutionEnv {
      // Unscoped short-lived object: never cached (repeated calls for the same cwd never accumulate instances).
      return freshBase(nodeId, cwd)
    },

    envForTarget(target: EnvTarget): ScopedExecutionEnv {
      // Target-dedicated backend + conversation option scope: two conversations sharing `(nodeId, cwd)` get
      // independent backends (cwd mutations stay isolated) and fresh per-call option injection. Unscoped targets
      // (without `conversationId`) skip the cache (short-lived; fail-closed with no secrets injected).
      const base =
        target.conversationId === undefined
          ? freshBase(target.nodeId, target.cwd)
          : baseFor(target.nodeId, target.cwd, target.conversationId)
      return createScopedExecutionEnv(base, target, envOptions, cliBinDir === undefined ? {} : { cliBinDir })
    },

    isOnline(nodeId: string): boolean {
      if (nodeId === 'local') return true
      return registry.get(nodeId) !== undefined
    },

    async waitForOnline(nodeId: string, context: Context): Promise<boolean> {
      if (nodeId === 'local') return true
      return (await registry.waitForNodeOnline(nodeId, context)) !== undefined
    },

    getNodeHubUrl(nodeId: string): string | undefined {
      if (nodeId === 'local') return undefined
      return registry.get(nodeId)?.hubUrl
    },

    nodePlatformOf(nodeId: string): string | undefined {
      // `local` shares the Hub process; tests can inject `hubPlatform` to reflect controlled Hub facts.
      // Remote takes only the platform registered on connect (unreported/offline -> undefined; callers handle unknown rather than guessing).
      if (nodeId === 'local') return hubPlatform()
      const platform = registry.get(nodeId)?.platform
      return platform === undefined || platform === '' ? undefined : platform
    },

    async openTunnel(nodeId: string, target: NodeTunnelTarget, signal?: AbortSignal): Promise<Duplex> {
      const normalized = normalizeTunnelTarget(target)
      if (signal?.aborted) {
        throw new HelmxError('aborted', 'tunnel establishment cancelled', 499, { nodeId })
      }
      if (closing.signal.aborted) {
        throw new HelmxError('node_offline', 'node tunnel service is closed', 409, { nodeId })
      }
      // Also track local tunnels for shutdown: including sockets still awaiting connect.
      if (nodeId === 'local') {
        const connectSignal = signal === undefined ? closing.signal : AbortSignal.any([signal, closing.signal])
        const duplex = await connectLocalTunnel(normalized.host ?? '127.0.0.1', normalized.port, connectSignal)
        if (closing.signal.aborted || signal?.aborted) {
          duplex.destroy()
          throw new HelmxError('aborted', 'tunnel establishment cancelled', 499, { nodeId })
        }
        localTunnels.add(duplex)
        duplex.once('close', () => localTunnels.delete(duplex))
        return duplex
      }
      return await registry.openTunnel(nodeId, target, signal)
    },

    async openPipeProcess(nodeId: string, input: OpenPipeProcessInput, signal?: AbortSignal): Promise<PipeProcessHandle> {
      normalizeOpenPipeProcessInput(input)
      if (signal?.aborted) {
        throw new HelmxError('aborted', 'pipe process establishment cancelled', 499, { nodeId })
      }
      if (closing.signal.aborted) {
        throw new HelmxError('node_offline', 'node pipe service is closed', 409, { nodeId })
      }
      if (nodeId === 'local') {
        const connectSignal = signal === undefined ? closing.signal : AbortSignal.any([signal, closing.signal])
        const handle = await openLocalPipeProcess(input, { signal: connectSignal, cliBinDir })
        if (closing.signal.aborted || signal?.aborted) {
          handle.close()
          throw new HelmxError('aborted', 'pipe process establishment cancelled', 499, { nodeId })
        }
        localPipes.add(handle)
        void handle.exited.finally(() => localPipes.delete(handle))
        return handle
      }
      return await registry.openPipeProcess(nodeId, input, signal)
    },

    async inspectPathUsage(nodeId: string, targetPath: string, signal?: AbortSignal): Promise<NodePathUsage> {
      if (signal?.aborted) throw new HelmxError('aborted', 'path usage scan cancelled', 499, { nodeId })
      // Argument validation comes before any capability decision (boundary discipline): a lexically invalid scan
      // argument (relative, NUL, too long, '.'/'..' segments) is a 400 regardless of node platform or reachability,
      // so a Windows Hub can never mask a malformed path as 501 and an offline node never masks it as unreachable.
      // Windows-shaped (drive/UNC) absolute paths are lexically valid but can never be /proc scan targets, so they
      // are classified as not-supported (501) below rather than as validation errors.
      const argument = validatePathUsageArgument(targetPath)
      if (!argument.ok) {
        throw new HelmxError('validation_error', `invalid path usage scan argument: ${argument.message}`, 400, { nodeId })
      }
      // Reachability before capability: offline remote nodes still report unreachable first (never falling back to local).
      const rpc = nodeId === 'local' ? undefined : await requireRpc(nodeId, signal)
      // Capability check on the actual node platform: unsupported platforms reject explicitly; Windows-shaped
      // absolute paths are likewise unsupported (never misreported as invalid POSIX paths).
      const rawPlatform = nodeId === 'local' ? hubPlatform() : registry.get(nodeId)?.platform
      const platform = rawPlatform === undefined || rawPlatform === '' ? undefined : rawPlatform
      if (platform && platform !== 'linux') {
        throw new HelmxError(
          'path_usage_not_supported',
          `node ${nodeId} platform '${platform}' does not support process usage scanning (currently Linux /proc only); cannot verify zero usage for target path`,
          501,
          { nodeId, platform },
        )
      }
      if (argument.shape === 'win32') {
        throw new HelmxError(
          'path_usage_not_supported',
          `node ${nodeId} target path uses Windows shape ('win32'), which does not support process usage scanning (currently Linux /proc only); cannot verify zero usage for target path`,
          501,
          { nodeId, platform: platform ?? 'win32' },
        )
      }
      // Normalized target path for matching against the scan / RPC response.
      const expectedPath = argument.value
      if (nodeId === 'local') {
        // Real in-process scan on Hub (platform via `hubPlatform` port so tests can override while production
        // uses `process.platform` without fabrication). Shares `@helmx/env-io` implementation with remote daemons
        // rather than duplicating filesystem logic.
        const io = createNodePathUsageIo()
        const result = await scanPathUsage(expectedPath, {
          io,
          platform: hubPlatform(),
          signal,
        })
        if (result.ok) return result.value
        const { code, message } = result.error
        if (code === 'invalid') throw new HelmxError('validation_error', `invalid path usage scan argument: ${message}`, 400, { nodeId })
        if (code === 'permission_denied') {
          throw new HelmxError(
            'node_path_usage_failed',
            `local process usage scan failed (permission denied): ${message}`,
            502,
            { nodeId, code: 'permission_denied' },
          )
        }
        if (code === 'not_supported') {
          throw new HelmxError(
            'path_usage_not_supported',
            `Hub platform '${hubPlatform()}' does not support process usage scanning (currently Linux /proc only; refusing to fabricate cross-platform result); cannot verify zero usage for target path`,
            501,
            { nodeId, platform: hubPlatform() },
          )
        }
        if (code === 'aborted') throw new HelmxError('aborted', message, 499, { nodeId })
        throw new HelmxError('node_path_usage_failed', `local process usage scan failed: ${message}`, 502, { nodeId })
      }
      // Remote: scan on the target node directly; never fall back to local.
      const envPathUsageUnsupported = (details?: { cause: string }): HelmxError =>
        new HelmxError(
          'path_usage_not_supported',
          `node ${nodeId} daemon does not support envPathUsage (outdated version?); cannot verify zero usage and will not fall back to local scan`,
          501,
          { nodeId, ...(details ?? {}) },
        )
      const fn = rpc!.envPathUsage
      if (fn === undefined) throw envPathUsageUnsupported()
      // Custom transports may resolve missing-method errors on old daemons to undefined: explicitly allow undefined.
      let result: RpcResult<import('@helmx/protocol').NodePathUsage> | undefined
      try {
        result = await fn({ path: expectedPath })
      } catch (error) {
        // birpc proxy exposes every property as a function: calling a missing method on an older daemon rejects
        // with `function ... not found` (or JSON-serialized `{}` over WS while the connection remains open)—
        // classify this as unsupported (501) rather than scan failure or local fallback; transport/timeout errors remain 502.
        const message = error instanceof Error ? error.message : String(error)
        if (message.includes('[birpc] function') && message.includes('not found')) {
          throw envPathUsageUnsupported({ cause: message })
        }
        if (
          typeof error === 'object' &&
          error !== null &&
          !Array.isArray(error) &&
          !(error instanceof Error) &&
          Object.keys(error as Record<string, unknown>).length === 0 &&
          isNodeTransportOpen(nodeId)
        ) {
          throw envPathUsageUnsupported()
        }
        throw new HelmxError(
          'node_path_usage_failed',
          `node ${nodeId} path usage scan RPC failed: ${message}`,
          502,
          { nodeId, cause: message },
        )
      }
      if (result === undefined || result === null) {
        // Older daemon without `envPathUsage` on a custom transport resolving to undefined/null—classify
        // as unsupported (501), never fall back to local and never treat as an empty snapshot.
        throw envPathUsageUnsupported()
      }
      // Strict RPC envelope validation: `ok` must be strictly boolean; failed envelopes must carry valid
      // `code`/`message`—invalid envelopes fail explicitly with `node_path_usage_failed` rather than TypeErrors later.
      const envelope = result as { ok?: unknown; value?: unknown; error?: unknown }
      if (typeof envelope.ok !== 'boolean') {
        throw new HelmxError(
          'node_path_usage_failed',
          `node ${nodeId} path usage scan returned an invalid envelope (ok is not a strict boolean; protocol violation)`,
          502,
          { nodeId },
        )
      }
      if (!envelope.ok) {
        const e = envelope.error as { code?: unknown; message?: unknown } | undefined
        if (
          typeof e !== 'object' || e === null ||
          typeof e.code !== 'string' || e.code === '' ||
          typeof e.message !== 'string' || e.message === ''
        ) {
          throw new HelmxError(
            'node_path_usage_failed',
            `node ${nodeId} path usage scan returned an invalid error envelope (missing valid code/message; protocol violation)`,
            502,
            { nodeId },
          )
        }
        if (e.code === 'invalid') {
          throw new HelmxError('validation_error', `invalid path usage scan argument: ${e.message}`, 400, { nodeId })
        }
        if (e.code === 'not_supported') {
          throw new HelmxError(
            'path_usage_not_supported',
            `node ${nodeId} does not support process usage scanning (${e.message}); cannot verify zero usage for target path`,
            501,
            { nodeId, ...(platform !== undefined ? { platform } : {}), cause: e.message },
          )
        }
        if (e.code === 'aborted') {
          throw new HelmxError('aborted', e.message, 499, { nodeId })
        }
        throw new HelmxError(
          'node_path_usage_failed',
          `node ${nodeId} path usage scan failed (${e.code}: ${e.message})`,
          502,
          { nodeId, code: e.code },
        )
      }
      return validatePathUsageSnapshot(nodeId, expectedPath, envelope.value)
    },

    evictConversation(conversationId: number): void {
      // Remove cache entries only: never call `entry.cleanup`—`NodeExecutionEnv.cleanup` kills `activeChildPids`
      // (killing in-flight commands for the conversation), and `RemoteExecutionEnv`'s `envCleanup` would kill
      // commands from other conversations sharing the cwd. Active ops retain old references and finish cleanly.
      for (const [key] of [...bases]) {
        if (conversationIdOfKey(key) === conversationId) bases.delete(key)
      }
    },

    hubPlatform,

    scanTree(
      nodeId: string,
      rootPath: string,
      opts?: EnvScanTreeOptions,
      signal?: AbortSignal,
    ): Promise<EnvScanTreeResult> {
      return scanNodeTree(
        {
          isOnline: (id) => (id === 'local' ? true : isNodeTransportOpen(id)),
          supportsEnvScanTree: (id) => id === 'local' || registry.get(id)?.capabilities?.envScanTree === true,
          nodePlatformOf: execution.nodePlatformOf,
          envFor: execution.envFor,
          getNodeEnvRpc: (id) => registry.getNodeEnvRpc(id),
        },
        nodeId,
        rootPath,
        opts,
        signal,
      )
    },

    withTargetLock: createTargetLock({
      nodePlatformOf: (id) => execution.nodePlatformOf(id),
    }),

    scopedFs(target: ScopedFsTarget): ScopedNodeFs {
      return createScopedNodeFs(
        {
          isOnline: execution.isOnline,
          nodePlatformOf: execution.nodePlatformOf,
          envFor: execution.envFor,
          scanTree: execution.scanTree,
          withTargetLock: execution.withTargetLock,
        },
        target,
      )
    },

    readOnlyGitHistory: createReadOnlyGitHistory({
      isOnline: (id) => execution.isOnline(id),
      nodePlatformOf: (id) => execution.nodePlatformOf(id),
      envFor: (id, cwd) => execution.envFor(id, cwd),
      scopedFs: (target) => execution.scopedFs(target),
      withTargetLock: (target, fn, opts) => execution.withTargetLock(target, fn, opts),
    }),
  }

  /** Online connection carrying the node RPC, or an explicit offline error (checked at call time, never a stale rpc). */
  const requireRpcConnection = (nodeId: string): NodeConnection => {
    if (nodeId === 'local') {
      throw new HelmxError('cannot_upgrade_local', 'local runs in-process with Hub; upgrade Hub to upgrade local', 400, { nodeId })
    }
    const conn = registry.get(nodeId)
    if (conn === undefined) {
      throw new HelmxError('node_offline', `node ${nodeId} is offline; cannot issue node upgrade operation`, 409, { nodeId })
    }
    return conn
  }
  const notSupported = (nodeId: string, operation: 'nodeCheckUpgrade' | 'nodeUpgrade', cause?: string): HelmxError =>
    new HelmxError(
      'node_upgrade_not_supported',
      `node ${nodeId} daemon does not expose ${operation} (outdated @helmx/node); upgrade is not supported`,
      501,
      { nodeId, ...(cause !== undefined ? { cause } : {}) },
    )
  /**
   * Resolve the upgrade RPC for an online node. Capability is decided by the daemon's registration declaration
   * (`capabilities.upgrades`), never by the birpc proxy: its `get` trap answers every property with a callable, so
   * `rpc.nodeUpgrade !== undefined` is always true and would misclassify legacy daemons.
   */
  const requireUpgradeRpc = (
    nodeId: string,
    operation: 'nodeCheckUpgrade' | 'nodeUpgrade',
  ): { conn: NodeConnection; call: (input: never) => Promise<unknown> } => {
    const conn = requireRpcConnection(nodeId)
    if (conn.capabilities?.upgrades !== true) throw notSupported(nodeId, operation)
    // The proxy always yields a callable; this guard only matters for in-process (non-proxy) rpc objects in tests.
    if (conn.rpc[operation] === undefined) throw notSupported(nodeId, operation)
    return { conn, call: conn.rpc[operation] as (input: never) => Promise<unknown> }
  }
  /** birpc rejects a call to a method the remote does not implement with this exact error text. */
  const isBirpcMethodNotFound = (error: unknown): error is Error =>
    error instanceof Error && /^\[birpc\] function "[^"]+" not found$/.test(error.message)

  let attached: NodeGatewayHandle | undefined
  const control: NodeControlPort = {
    get: (nodeId) => {
      const conn = registry.get(nodeId)
      return conn === undefined ? undefined : projectNodeMetadata(conn)
    },
    list: () => registry.list().map(projectNodeMetadata),
    disconnect: (nodeId) => registry.disconnect(nodeId),
    onNodeChanged: (listener) => registry.onNodeChanged(listener),
    onNodeHealthUpdated: (listener) => registry.onNodeHealthUpdated(listener),
    get heartbeatTimeoutMs(): number {
      return registry.heartbeatTimeoutMs
    },
    hasUpgradeWaiter: (nodeId) => registry.hasUpgradeWaiter(nodeId),
    beginUpgrade: (nodeId, params) => registry.beginUpgrade(nodeId, params),
    hasActiveTunnels: (nodeId) => registry.hasActiveTunnels(nodeId),
    hasBlockingPipes: (nodeId) => registry.hasBlockingPipes(nodeId),
    hasActiveOutputSinks: (nodeId) => registry.hasActiveOutputSinks(nodeId),
    async checkUpgrade(nodeId, input) {
      const { call } = requireUpgradeRpc(nodeId, 'nodeCheckUpgrade')
      try {
        return (await call(input as never)) as RpcResult<NodeUpgradeCheckResult> | undefined
      } catch (error) {
        // Explicit birpc "method not found" (remote lacks the function) is a capability fact, not a transport
        // failure; over a JSON wire the error text is lost, and such an undeclared-but-called node then surfaces
        // as an unknown rejection for the caller to map (never silently downgraded to 501).
        if (isBirpcMethodNotFound(error)) throw notSupported(nodeId, 'nodeCheckUpgrade', error.message)
        throw error
      }
    },
    async requestUpgrade(nodeId, input) {
      const { conn, call } = requireUpgradeRpc(nodeId, 'nodeUpgrade')
      const transport = conn.rpc as NodeEnvRpcFunctions & { readonly $closed?: boolean }
      let value: RpcResult<NodeUpgradeResult> | undefined
      try {
        value = (await call(input as never)) as RpcResult<NodeUpgradeResult> | undefined
      } catch (error) {
        if (isBirpcMethodNotFound(error)) throw notSupported(nodeId, 'nodeUpgrade', error.message)
        if (transport.$closed === true || error instanceof NodeTransportClosedError) {
          return { kind: 'transportClosed' }
        }
        throw error
      }
      // Preserve compatibility for custom transports whose `$close` resolves pending calls to `undefined`.
      if ((value as unknown) === undefined && transport.$closed === true) return { kind: 'transportClosed' }
      return { kind: 'reply', value }
    },
    attach(server: HttpServer): NodeGatewayHandle {
      if (attached !== undefined) {
        throw new HelmxError('internal_error', 'env fabric node gateways are already attached to a listener', 500)
      }
      if (closing.signal.aborted) {
        throw new HelmxError('node_offline', 'node gateways cannot attach: env fabric is disposed', 409)
      }
      // Dedicated sub-path gateways first so `/ws/node-pipe` and `/ws/node-tunnel` upgrades are routed before `/ws/node`.
      const pipeGateway = attachNodePipeGateway(server, { registry })
      const tunnelGateway = attachNodeTunnelGateway(server, { registry })
      const nodeGateway = attachNodeWsGateway(server, { registry })
      attached = {
        async close(): Promise<void> {
          // Stop accepting node connections (pipe + tunnel gateways, then `/ws/node`) before the listener tears down.
          try {
            await pipeGateway.close()
          } finally {
            try {
              await tunnelGateway.close()
            } finally {
              await nodeGateway.close()
            }
          }
        },
      }
      return attached
    },
  }

  const fabric: EnvFabric = {
    execution,
    control,

    debugBaseCount(): number {
      return bases.size
    },

    debugBases(): EnvTargetSnapshot[] {
      return [...bases].map(([key]) => ({
        key,
        nodeId: key.split('\u0000')[0]!,
        cwd: key.split('\u0000')[1]!,
        conversationId: conversationIdOfKey(key),
      }))
    },

    async dispose(): Promise<void> {
      closing.abort()
      for (const duplex of localTunnels) duplex.destroy()
      localTunnels.clear()
      for (const pipe of localPipes) pipe.close()
      localPipes.clear()
      // Close node connections first so in-flight requests settle as unknown without waiting for reconnect during shutdown.
      await registry.close()
      // Clean up remaining target backends individually (killing in-flight commands happened prior to dispose;
      // Remote `cleanup` only unregisters its own sinks without calling cwd-wide `envCleanup` that would kill
      // other conversations on the same node/cwd, while node-side commands fall back to connection-level dispose).
      const entries = [...bases]
      bases.clear()
      for (const [key, entry] of entries) {
        const [nodeId, cwd] = key.split('\u0000')
        entry
          .cleanup(BACKGROUND_CONTEXT)
          .catch((error: unknown) =>
            logReleaseError(
              `backend cleanup failed (node=${nodeId} cwd=${cwd}): ${error instanceof Error ? error.message : String(error)}`,
            ),
          )
      }
      // `registry.close()` already ran upfront and converges idempotently; no need to call it a second time.
    },
  }
  internalRegistries.set(fabric, registry)
  return fabric
}

