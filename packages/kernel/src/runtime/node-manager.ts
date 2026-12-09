/**
 * Node management facade: delegates token/redaction atomicity to the platform node credential port, the
 * Hub-installed CLI bin directory fact, local telemetry + NodeInfo projection, upgrade state machine, and
 * cross-node exec to focused submodules under `./node-manager/`.
 */
import {
  HelmxError,
  buildNodeConnectGuide,
  resolveDefaultHubUrl,
  type EnvExecRequest,
  type EnvExecResponse,
  type HubAccessInfo,
  type LocalizedText,
  type NodeAutoUpgradeStatus,
  type NodeConnectGuide,
  type NodeDirectoryListing,
  type NodeInfo,
  type NodeIssuedToken,
  type NodeUpgradeCheckInput,
  type NodeUpgradeCheckResult,
  type NodeUpgradeResult,
} from '@helmx/protocol'
import type { NodeControlPort, NodeMetadata } from '@helmx/envfabric'
import type { ExecutionTargetPort } from './execution-ports.js'
import { requireHttpUrl } from '../shared/request-validation.js'
import type { NodeCredentialPort } from '../platform-ports.js'
import { buildHubAccessInfo, type HubListenInfo } from './hub-access.js'
import type { HelmxToolDeps } from './tool-deps.js'
import type { CliBinDirectoryPort } from './runtime-bootstrap.js'
import {
  LocalNodeTelemetry,
  projectByomNodeInfo,
  projectLocalNodeInfo,
  type ByomConnectionSnapshot,
} from './node-manager/health-projection.js'
import { NodeRemoteExec } from './node-manager/remote-exec.js'
import { listNodeDirectories as runListNodeDirectories } from './node-manager/dir-browser.js'
import {
  checkNodeUpgrade as runCheckNodeUpgrade,
  upgradeNode as runUpgradeNode,
  type NodeUpgradeHost,
} from './node-manager/upgrade-machine.js'

interface NodeManagerOptions {
  readonly dataDir: string
  /** Narrow execution port (online facts / platform / env lookups). */
  readonly envFabric: ExecutionTargetPort
  /** Node control port: the controlled connection-registry subset (never the registry itself). */
  readonly nodeControl: NodeControlPort
  /** Platform node credential port: `config.json.nodes` digests, issue / remove atomicity, fail-closed authenticator source. */
  readonly nodeCredentials: NodeCredentialPort
  readonly toolDeps: HelmxToolDeps
  readonly hubListenInfo?: () => HubListenInfo | undefined
  readonly publicUrl?: string
  readonly events: { publish(type: 'notification', payload: unknown): void; publish(type: 'node.changed', payload: unknown): void }
  /** Node upgrade confirmation timeout in milliseconds (default 120000). */
  readonly nodeUpgradeTimeoutMs: number
  /**
   * Hub-injected `helmx` CLI wrapper installer (`KernelRuntimeOptions.cliBin`); `undefined` on a bare kernel
   * (no wrapper is installed and `cliBinDir` stays `undefined`). Called once in `initialize()`.
   */
  readonly cliBin?: CliBinDirectoryPort
  /** Writability guard (optional in standalone tests). */
  readonly assertWritable?: () => void
}

export class NodeManager {
  private readonly dataDir: string
  readonly envFabric: ExecutionTargetPort
  private readonly nodeControl: NodeControlPort
  private readonly toolDeps: HelmxToolDeps
  private readonly hubListenInfo?: () => HubListenInfo | undefined
  private readonly publicUrl?: string
  private readonly events: NodeManagerOptions['events']
  readonly NODE_UPGRADE_TIMEOUT_MS: number
  private readonly assertWritable: () => void
  private readonly nodeCredentials: NodeCredentialPort
  private readonly cliBin: CliBinDirectoryPort | undefined
  private readonly telemetry: LocalNodeTelemetry
  private readonly remoteExec: NodeRemoteExec
  private readonly upgradeHost: NodeUpgradeHost
  /** helmx CLI wrapper script directory (populated by `initialize()` once the Hub installer succeeds). */
  private cliBinDirValue: string | undefined = undefined
  /** Whether `bindEvents()` has wired `nodeControl.onNodeChanged` to `node.changed` publishing. */
  private eventsBound = false
  /** Optional external status projection provider for `NodeInfo.autoUpgrade` (`undefined` on bare kernel). */
  private autoUpgradeStatusProvider: ((nodeId: string) => NodeAutoUpgradeStatus | undefined) | undefined
  /** Optional external retry handler for Hub-managed auto-upgrade (`undefined` on bare kernel). */
  private autoUpgradeRetryHandler: ((nodeId: string) => NodeAutoUpgradeStatus) | undefined
  /** Registered BYOM node connection transition listeners (`online: false` runs before `node.changed`; `online: true` after). */
  private readonly connectionChangedListeners = new Set<(nodeId: string, online: boolean) => void>()
  /** Registered BYOM node removal listeners (`removeNode`). */
  private readonly nodeRemovedListeners = new Set<(nodeId: string) => void>()

  constructor(options: NodeManagerOptions & { convOf: (conversationId: number) => { nodeId?: string; cwd: string } }) {
    this.dataDir = options.dataDir
    this.envFabric = options.envFabric
    this.nodeControl = options.nodeControl
    this.toolDeps = options.toolDeps
    this.hubListenInfo = options.hubListenInfo
    this.publicUrl = options.publicUrl
    this.events = options.events
    this.NODE_UPGRADE_TIMEOUT_MS = options.nodeUpgradeTimeoutMs
    this.assertWritable = options.assertWritable ?? (() => {})
    this.nodeCredentials = options.nodeCredentials
    this.cliBin = options.cliBin
    this.telemetry = new LocalNodeTelemetry(options.dataDir)
    this.remoteExec = new NodeRemoteExec({
      envFabric: options.envFabric,
      toolDeps: options.toolDeps,
      convOf: options.convOf,
    })
    this.upgradeHost = {
      envFabric: options.envFabric,
      nodeControl: options.nodeControl,
      hasNode: (nodeId) => this.nodeCredentials.has(nodeId),
      nodeUpgradeTimeoutMs: options.nodeUpgradeTimeoutMs,
      assertWritable: this.assertWritable,
    }
  }

  /** Number of in-flight `execEnv` calls targeting `nodeId` (read-only busy signal). */
  activeExecCount(nodeId: string): number {
    return this.remoteExec.activeExecCount(nodeId)
  }

  /** Attach or clear an external status projection provider for `NodeInfo.autoUpgrade`. */
  setAutoUpgradeStatusProvider(
    provider: ((nodeId: string) => NodeAutoUpgradeStatus | undefined) | undefined,
  ): void {
    this.autoUpgradeStatusProvider = provider
  }

  /** Attach or clear an external retry handler for Hub-managed automatic node upgrades. */
  setAutoUpgradeRetryHandler(
    handler: ((nodeId: string) => NodeAutoUpgradeStatus) | undefined,
  ): void {
    this.autoUpgradeRetryHandler = handler
  }

  /** Subscribe to registered BYOM node online/offline transitions. */
  onNodeConnectionChanged(listener: (nodeId: string, online: boolean) => void): () => void {
    this.connectionChangedListeners.add(listener)
    return () => {
      this.connectionChangedListeners.delete(listener)
    }
  }

  /** Subscribe to registered BYOM node removal (`removeNode`). */
  onNodeRemoved(listener: (nodeId: string) => void): () => void {
    this.nodeRemovedListeners.add(listener)
    return () => {
      this.nodeRemovedListeners.delete(listener)
    }
  }

  /**
   * Frozen metadata of an online node, or `undefined` if offline. Metadata only: the control port never carries
   * `rpc` / `socket`, so Hub consumers (auto-upgrade) cannot issue node RPCs through this surface.
   */
  getOnlineNode(nodeId: string): NodeMetadata | undefined {
    return this.nodeControl.get(nodeId)
  }

  /** List node IDs of all currently online BYOM nodes. */
  listOnlineNodeIds(): string[] {
    return this.nodeControl.list().map((conn) => conn.nodeId)
  }

  /** Whether a node currently has an active upgrade confirmation waiter in flight. */
  hasUpgradeInFlight(nodeId: string): boolean {
    return this.nodeControl.hasUpgradeWaiter(nodeId)
  }

  /** Publish a `node.changed` event for a registered BYOM node (no-op if unregistered). */
  publishNodeChanged(nodeId: string): void {
    if (!this.hasNode(nodeId)) return
    const conn = this.nodeControl.get(nodeId)
    this.events.publish('node.changed', {
      type: 'node.changed',
      node: this.byomNodeInfo(nodeId, conn),
    })
  }

  /** Publish a global notification event via EventHub. */
  publishNotification(payload: {
    level: 'info' | 'warning' | 'error'
    title: LocalizedText
    body?: LocalizedText
    view?: string
  }): void {
    this.events.publish('notification', payload)
  }

  // ------------------------------------------------------------------
  // Node credentials (platform port) & Hub access
  // ------------------------------------------------------------------

  /** Load the persisted node credential table (nodeId -> sha256(token)); throws explicitly if corrupted. */
  loadNodeTokens(): Promise<void> {
    return this.nodeCredentials.load()
  }

  hasNode(nodeId: string): boolean {
    return this.nodeCredentials.has(nodeId)
  }

  /** Read token digest directly (consumed by EnvFabric fail-closed authentication; nodeId -> sha256(token)). */
  nodeDigestOf(nodeId: string): string | undefined {
    return this.nodeCredentials.digestOf(nodeId)
  }

  private hubAccessInfo(): HubAccessInfo | undefined {
    const hostFqdn = this.telemetry.hostFqdn
    return buildHubAccessInfo({
      listen: this.hubListenInfo?.(),
      hubUrl: this.toolDeps.hubUrl,
      ...(this.publicUrl !== undefined ? { publicUrl: this.publicUrl } : {}),
      ...(hostFqdn !== undefined ? { hostFqdn } : {}),
    })
  }

  /** Reachable Hub access summary and endpoints for remote node enrollment (503 when unavailable). */
  getHubAccess(): HubAccessInfo {
    const hubAccess = this.hubAccessInfo()
    if (hubAccess === undefined) {
      throw new HelmxError('hub_access_unavailable', 'Hub access endpoints are unavailable', 503)
    }
    return hubAccess
  }

  /** Issue a node access token: plaintext token is returned only this once; the server retains only sha256. */
  async issueNodeToken(
    nodeId: string,
    opts?: { hubUrl?: string },
  ): Promise<NodeIssuedToken & { connectGuide: NodeConnectGuide }> {
    this.nodeCredentials.assertIssuableNodeId(nodeId)
    const explicitHubUrl =
      opts?.hubUrl !== undefined
        ? requireHttpUrl(opts.hubUrl, 'hubUrl').trim().replace(/\/+$/, '')
        : undefined
    return this.nodeCredentials.issueToken(nodeId, ({ token, createdAt }) => {
      // Revoke any active connection authenticated with the previous token and bump the revocation epoch
      // so in-flight registrations using the old token are rejected as superseded.
      const wasOnline = this.envFabric.isOnline(nodeId)
      this.nodeControl.disconnect(nodeId)
      // When an online connection was evicted and bindEvents() is attached, onNodeChanged(nodeId, false)
      // already published the offline node.changed event; publish explicitly otherwise so newly created
      // or previously offline nodes emit exactly one node.changed event with complete NodeInfo.
      if (!wasOnline || !this.eventsBound) {
        this.events.publish('node.changed', {
          type: 'node.changed',
          node: this.byomNodeInfo(nodeId, undefined),
        })
      }
      const hubAccess = this.hubAccessInfo()
      const effectiveHubUrl = explicitHubUrl ?? resolveDefaultHubUrl(hubAccess, this.toolDeps.hubUrl)
      const connectGuide = buildNodeConnectGuide(effectiveHubUrl, { nodeId, token })
      return {
        nodeId,
        token,
        createdAt,
        ...(hubAccess !== undefined ? { hubAccess } : {}),
        connectGuide,
      }
    })
  }

  /** Remove a node: persists removal before mutating memory, notifying listeners, or severing active connections. */
  async removeNode(nodeId: string): Promise<void> {
    await this.nodeCredentials.removeToken(nodeId, {
      beforeRelease: () => {
        for (const listener of [...this.nodeRemovedListeners]) {
          try {
            listener(nodeId)
          } catch {
            // Listener errors must not block node removal.
          }
        }
      },
      afterRelease: () => {
        // Sever any in-flight connection first (may fire onNodeChanged offline callback, which skips because
        // nodeTokenIndex no longer has the entry), then emit the unified removal event with removed: true.
        this.nodeControl.disconnect(nodeId)
        this.events.publish('node.changed', {
          type: 'node.changed',
          node: { id: nodeId, kind: 'byom', online: false },
          removed: true,
        })
      },
    })
  }

  // ------------------------------------------------------------------
  // CLI bin directory fact & telemetry / NodeInfo projection
  // ------------------------------------------------------------------

  /** Directory prepended to `PATH` for local exec (`undefined` until the Hub installer succeeds). */
  get cliBinDir(): string | undefined {
    return this.cliBinDirValue
  }

  /**
   * Run the Hub-injected installer once and record the resulting directory; a `undefined` result (reported
   * failure) keeps `cliBinDir` as is so managed `PATH` is simply left untouched.
   */
  private async installCliBinDirectory(): Promise<void> {
    if (this.cliBin === undefined) return
    const installed = await this.cliBin({
      dataDir: this.dataDir,
      onWarning: (title, body) => {
        this.events.publish('notification', { level: 'warning', title, body })
      },
    })
    if (installed !== undefined) {
      this.cliBinDirValue = installed
    }
  }

  ensureLocalDiskStats(): Promise<void> {
    return this.telemetry.ensureLocalDiskStats()
  }

  byomNodeInfo(nodeId: string, conn: ByomConnectionSnapshot | undefined): NodeInfo {
    const healthTtlMs = this.nodeControl.heartbeatTimeoutMs
    return projectByomNodeInfo(
      nodeId,
      conn,
      this.autoUpgradeStatusProvider?.(nodeId),
      { healthTtlMs },
    )
  }

  localNodeInfo(): NodeInfo {
    return projectLocalNodeInfo(this.hubAccessInfo(), this.telemetry.localHealthSnapshot())
  }

  /** List nodes: local is always first, followed by registered nodes from config.json and their live online status. */
  async listNodes(): Promise<NodeInfo[]> {
    await this.ensureLocalDiskStats()
    return this.listNodesSync()
  }

  /** Synchronous variant (used by SSE snapshot provider; shares the exact same data source as listNodes). */
  listNodesSync(): NodeInfo[] {
    const out: NodeInfo[] = [this.localNodeInfo()]
    for (const nodeId of this.nodeCredentials.nodeIds()) {
      out.push(this.byomNodeInfo(nodeId, this.nodeControl.get(nodeId)))
    }
    return out
  }

  // ------------------------------------------------------------------
  // Node upgrade & cross-node command execution
  // ------------------------------------------------------------------

  checkNodeUpgrade(nodeId: string, input: NodeUpgradeCheckInput = {}): Promise<NodeUpgradeCheckResult> {
    return runCheckNodeUpgrade(this.upgradeHost, nodeId, input)
  }

  upgradeNode(
    nodeId: string,
    input: { targetVersion?: string; registryUrl?: string; force?: boolean } = {},
  ): Promise<NodeUpgradeResult> {
    return runUpgradeNode(this.upgradeHost, nodeId, input)
  }

  /** Trigger an immediate Hub-managed automatic upgrade retry for `nodeId`. */
  retryNodeAutoUpgrade(nodeId: string): NodeAutoUpgradeStatus {
    this.assertWritable()
    if (this.autoUpgradeRetryHandler === undefined) {
      throw new HelmxError(
        'not_implemented',
        'current runtime does not support automatic node upgrade retry',
        501,
        { nodeId },
      )
    }
    return this.autoUpgradeRetryHandler(nodeId)
  }

  execEnv(
    req: EnvExecRequest,
    onChunk?: (chunk: { stream: 'stdout' | 'stderr'; text: string }) => void,
    signal?: AbortSignal,
  ): Promise<EnvExecResponse> {
    return this.remoteExec.execEnv(req, onChunk, signal)
  }

  resolveExecTarget(req: { nodeId?: string; cwd?: string; conversationId?: number }): { nodeId: string; cwd: string | undefined } {
    return this.remoteExec.resolveExecTarget(req)
  }

  /** List immediate subdirectories (and optionally regular files) on `nodeId` (read-only human HTTP/CLI picker support). */
  listNodeDirectories(
    nodeId: string,
    opts: { path?: string; includeFiles?: boolean; signal?: AbortSignal } = {},
  ): Promise<NodeDirectoryListing> {
    return runListNodeDirectories(
      {
        envFabric: this.envFabric,
        defaultCwd: this.toolDeps.defaultCwd,
        hasNode: (id) => this.hasNode(id),
      },
      nodeId,
      opts,
    )
  }

  /**
   * Bind underlying node connection change events:
   * - Node connects/disconnects -> publish node.changed SSE event (real-time Web/CLI awareness)
   *   and notify `onNodeConnectionChanged` listeners (offline before publish, online after);
   * - When removeNode severs a connection, it clears the index first so the offline callback is skipped.
   */
  bindEvents(): void {
    this.eventsBound = true
    this.nodeControl.onNodeChanged((nodeId, online) => {
      if (!online && !this.hasNode(nodeId)) return
      if (!online) {
        for (const listener of [...this.connectionChangedListeners]) {
          try {
            listener(nodeId, false)
          } catch {
            // Listener errors must not break node event publication.
          }
        }
      }
      const conn = online ? this.nodeControl.get(nodeId) : undefined
      this.events.publish('node.changed', {
        type: 'node.changed',
        node: this.byomNodeInfo(nodeId, conn),
      })
      if (online && conn !== undefined) {
        for (const listener of [...this.connectionChangedListeners]) {
          try {
            listener(nodeId, true)
          } catch {
            // Listener errors must not break node event publication.
          }
        }
      }
    })
    this.nodeControl.onNodeHealthUpdated((nodeId) => {
      this.publishNodeChanged(nodeId)
    })
  }

  /**
   * Initialize node substrate prerequisites:
   * 1. Load the persisted node credential table;
   * 2. Install the `helmx` CLI wrapper directory (Hub-injected installer; no-op on a bare kernel);
   * 3. Warm up local disk stats cache.
   */
  async initialize(): Promise<void> {
    await this.loadNodeTokens()
    await this.installCliBinDirectory()
    await Promise.all([this.ensureLocalDiskStats(), this.telemetry.refreshHostFqdn()])
  }

  /** Dispose: clear listeners/status provider, clear disk stats timer, await in-flight mutations/refresh, and release the credential port. */
  async dispose(): Promise<void> {
    this.connectionChangedListeners.clear()
    this.nodeRemovedListeners.clear()
    this.autoUpgradeStatusProvider = undefined
    this.autoUpgradeRetryHandler = undefined
    this.telemetry.stopRefreshTimer()
    await this.nodeCredentials.dispose()
    await this.telemetry.dispose()
  }
}
