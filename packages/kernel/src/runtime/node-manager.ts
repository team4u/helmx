import { statfs } from 'node:fs/promises'
import { freemem, hostname, loadavg, totalmem, uptime } from 'node:os'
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
  type NodeHealthSnapshot,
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
import { buildHubAccessInfo, resolveHostFqdn, type HubListenInfo } from './hub-access.js'
import { hubVersion } from './semver.js'
import type { HelmxToolDeps } from './tool-deps.js'
import type { CliBinDirectoryPort } from './runtime-bootstrap.js'
import { NodeRemoteExec } from './node-manager/remote-exec.js'
import { listNodeDirectories as runListNodeDirectories } from './node-manager/dir-browser.js'
import { checkNodeUpgrade as runCheckNodeUpgrade, upgradeNode as runUpgradeNode, type NodeUpgradeHost } from './node-manager/upgrade-machine.js'

const LOCAL_DISK_REFRESH_MS = 30_000

interface NodeManagerOptions {
  readonly dataDir: string
  readonly envFabric: ExecutionTargetPort
  readonly nodeControl: NodeControlPort
  readonly nodeCredentials: NodeCredentialPort
  readonly toolDeps: HelmxToolDeps
  readonly hubListenInfo?: () => HubListenInfo | undefined
  readonly publicUrl?: string
  readonly events: { publish(type: 'notification', payload: unknown): void; publish(type: 'node.changed', payload: unknown): void }
  readonly nodeUpgradeTimeoutMs: number
  readonly cliBin?: CliBinDirectoryPort
  readonly assertWritable?: () => void
}

function projectByomNodeInfo(
  nodeId: string, conn: NodeMetadata | undefined, autoUpgrade: NodeAutoUpgradeStatus | undefined, healthTtlMs?: number,
): NodeInfo {
  const healthExpired = conn?.health !== undefined && conn.healthReceivedAt !== undefined && healthTtlMs !== undefined && Date.now() - conn.healthReceivedAt > healthTtlMs
  return {
    id: nodeId, kind: 'byom', online: conn !== undefined,
    ...(conn?.hostname !== undefined ? { hostname: conn.hostname } : {}),
    ...(conn?.platform !== undefined ? { platform: conn.platform } : {}),
    ...(conn?.version !== undefined ? { version: conn.version } : {}),
    ...(conn?.installMode !== undefined ? { installMode: conn.installMode } : {}),
    ...(conn?.hubUrl !== undefined ? { hubUrl: conn.hubUrl } : {}),
    ...(conn?.connectedAt !== undefined ? { connectedAt: conn.connectedAt } : {}),
    ...(conn?.lastSeenAt !== undefined ? { lastSeenAt: conn.lastSeenAt } : {}),
    ...(conn?.health !== undefined && !healthExpired ? { health: conn.health } : {}),
    ...(autoUpgrade !== undefined ? { autoUpgrade } : {}),
  }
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
  private readonly remoteExec: NodeRemoteExec
  private readonly upgradeHost: NodeUpgradeHost
  private cliBinDirValue: string | undefined = undefined
  private eventsBound = false
  private autoUpgradeStatusProvider: ((nodeId: string) => NodeAutoUpgradeStatus | undefined) | undefined
  private autoUpgradeRetryHandler: ((nodeId: string) => NodeAutoUpgradeStatus) | undefined
  private readonly connectionChangedListeners = new Set<(nodeId: string, online: boolean) => void>()
  private readonly nodeRemovedListeners = new Set<(nodeId: string) => void>()
  private localDiskStats: { diskFreeBytes: number; diskTotalBytes: number } | undefined
  private localDiskRefreshTimer: NodeJS.Timeout | undefined
  private localDiskRefreshing: Promise<void> = Promise.resolve()
  private hostFqdnValue: string | undefined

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
    this.remoteExec = new NodeRemoteExec({ envFabric: options.envFabric, toolDeps: options.toolDeps, convOf: options.convOf })
    this.upgradeHost = {
      envFabric: options.envFabric, nodeControl: options.nodeControl,
      hasNode: (id) => this.nodeCredentials.has(id),
      nodeUpgradeTimeoutMs: options.nodeUpgradeTimeoutMs, assertWritable: this.assertWritable,
    }
  }

  activeExecCount(nodeId: string): number { return this.remoteExec.activeExecCount(nodeId) }
  setAutoUpgradeStatusProvider(provider: ((nodeId: string) => NodeAutoUpgradeStatus | undefined) | undefined): void { this.autoUpgradeStatusProvider = provider }
  setAutoUpgradeRetryHandler(handler: ((nodeId: string) => NodeAutoUpgradeStatus) | undefined): void { this.autoUpgradeRetryHandler = handler }
  onNodeConnectionChanged(listener: (nodeId: string, online: boolean) => void): () => void {
    this.connectionChangedListeners.add(listener)
    return () => { this.connectionChangedListeners.delete(listener) }
  }
  onNodeRemoved(listener: (nodeId: string) => void): () => void {
    this.nodeRemovedListeners.add(listener)
    return () => { this.nodeRemovedListeners.delete(listener) }
  }
  getOnlineNode(nodeId: string): NodeMetadata | undefined { return this.nodeControl.get(nodeId) }
  listOnlineNodeIds(): string[] { return this.nodeControl.list().map((c) => c.nodeId) }
  hasUpgradeInFlight(nodeId: string): boolean { return this.nodeControl.hasUpgradeWaiter(nodeId) }
  publishNodeChanged(nodeId: string): void {
    if (!this.hasNode(nodeId)) return
    this.events.publish('node.changed', { type: 'node.changed', node: this.byomNodeInfo(nodeId, this.nodeControl.get(nodeId)) })
  }
  publishNotification(payload: { level: 'info' | 'warning' | 'error'; title: LocalizedText; body?: LocalizedText; view?: string }): void {
    this.events.publish('notification', payload)
  }

  loadNodeTokens(): Promise<void> { return this.nodeCredentials.load() }
  hasNode(nodeId: string): boolean { return this.nodeCredentials.has(nodeId) }
  nodeDigestOf(nodeId: string): string | undefined { return this.nodeCredentials.digestOf(nodeId) }
  get cliBinDir(): string | undefined { return this.cliBinDirValue }

  private hubAccessInfo(): HubAccessInfo | undefined {
    return buildHubAccessInfo({
      listen: this.hubListenInfo?.(), hubUrl: this.toolDeps.hubUrl,
      ...(this.publicUrl !== undefined ? { publicUrl: this.publicUrl } : {}),
      ...(this.hostFqdnValue !== undefined ? { hostFqdn: this.hostFqdnValue } : {}),
    })
  }

  getHubAccess(): HubAccessInfo {
    const info = this.hubAccessInfo()
    if (!info) throw new HelmxError('hub_access_unavailable', 'Hub access endpoints are unavailable', 503)
    return info
  }

  async issueNodeToken(nodeId: string, opts?: { hubUrl?: string }): Promise<NodeIssuedToken & { connectGuide: NodeConnectGuide }> {
    this.nodeCredentials.assertIssuableNodeId(nodeId)
    const explicitHubUrl = opts?.hubUrl !== undefined ? requireHttpUrl(opts.hubUrl, 'hubUrl').trim().replace(/\/+$/, '') : undefined
    return this.nodeCredentials.issueToken(nodeId, ({ token, createdAt }) => {
      const wasOnline = this.envFabric.isOnline(nodeId)
      this.nodeControl.disconnect(nodeId)
      if (!wasOnline || !this.eventsBound) {
        this.events.publish('node.changed', { type: 'node.changed', node: this.byomNodeInfo(nodeId, undefined) })
      }
      const hubAccess = this.hubAccessInfo()
      const connectGuide = buildNodeConnectGuide(explicitHubUrl ?? resolveDefaultHubUrl(hubAccess, this.toolDeps.hubUrl), { nodeId, token })
      return { nodeId, token, createdAt, ...(hubAccess !== undefined ? { hubAccess } : {}), connectGuide }
    })
  }

  async removeNode(nodeId: string): Promise<void> {
    await this.nodeCredentials.removeToken(nodeId, {
      beforeRelease: () => {
        for (const l of [...this.nodeRemovedListeners]) { try { l(nodeId) } catch { /* ignore */ } }
      },
      afterRelease: () => {
        this.nodeControl.disconnect(nodeId)
        this.events.publish('node.changed', { type: 'node.changed', node: { id: nodeId, kind: 'byom', online: false }, removed: true })
      },
    })
  }

  ensureLocalDiskStats(): Promise<void> {
    this.localDiskRefreshing = this.localDiskRefreshing.then(async () => {
      try {
        const st = await statfs(this.dataDir)
        this.localDiskStats = { diskFreeBytes: Number(st.bavail) * Number(st.bsize), diskTotalBytes: Number(st.blocks) * Number(st.bsize) }
      } catch { /* retain previous cached sample */ }
    })
    if (this.localDiskRefreshTimer === undefined) {
      this.localDiskRefreshTimer = setInterval(() => void this.ensureLocalDiskStats(), LOCAL_DISK_REFRESH_MS)
      this.localDiskRefreshTimer.unref()
    }
    return this.localDiskRefreshing
  }

  byomNodeInfo(nodeId: string, conn: NodeMetadata | undefined): NodeInfo {
    return projectByomNodeInfo(nodeId, conn, this.autoUpgradeStatusProvider?.(nodeId), this.nodeControl.heartbeatTimeoutMs)
  }

  localNodeInfo(): NodeInfo {
    const [la1, la5, la15] = loadavg()
    const health: NodeHealthSnapshot = {
      collectedAt: Date.now(), uptimeSec: uptime(), loadAvg: [la1 ?? 0, la5 ?? 0, la15 ?? 0],
      memFreeBytes: freemem(), memTotalBytes: totalmem(),
      ...(this.localDiskStats !== undefined ? this.localDiskStats : {}),
    }
    const hubAccess = this.hubAccessInfo()
    return {
      id: 'local', kind: 'local', online: true, hostname: hostname(), platform: process.platform,
      version: hubVersion(), ...(hubAccess !== undefined ? { hubAccess } : {}), health,
    }
  }

  async listNodes(): Promise<NodeInfo[]> { await this.ensureLocalDiskStats(); return this.listNodesSync() }
  listNodesSync(): NodeInfo[] {
    return [this.localNodeInfo(), ...[...this.nodeCredentials.nodeIds()].map((id) => this.byomNodeInfo(id, this.nodeControl.get(id)))]
  }

  checkNodeUpgrade(nodeId: string, input: NodeUpgradeCheckInput = {}): Promise<NodeUpgradeCheckResult> {
    return runCheckNodeUpgrade(this.upgradeHost, nodeId, input)
  }
  upgradeNode(nodeId: string, input: { targetVersion?: string; registryUrl?: string; force?: boolean } = {}): Promise<NodeUpgradeResult> {
    return runUpgradeNode(this.upgradeHost, nodeId, input)
  }
  retryNodeAutoUpgrade(nodeId: string): NodeAutoUpgradeStatus {
    this.assertWritable()
    if (!this.autoUpgradeRetryHandler) throw new HelmxError('not_implemented', 'current runtime does not support automatic node upgrade retry', 501, { nodeId })
    return this.autoUpgradeRetryHandler(nodeId)
  }
  execEnv(req: EnvExecRequest, onChunk?: (chunk: { stream: 'stdout' | 'stderr'; text: string }) => void, signal?: AbortSignal): Promise<EnvExecResponse> {
    return this.remoteExec.execEnv(req, onChunk, signal)
  }
  resolveExecTarget(req: { nodeId?: string; cwd?: string; conversationId?: number }): { nodeId: string; cwd: string | undefined } {
    return this.remoteExec.resolveExecTarget(req)
  }
  listNodeDirectories(nodeId: string, opts: { path?: string; includeFiles?: boolean; signal?: AbortSignal } = {}): Promise<NodeDirectoryListing> {
    return runListNodeDirectories({ envFabric: this.envFabric, defaultCwd: this.toolDeps.defaultCwd, hasNode: (id) => this.hasNode(id) }, nodeId, opts)
  }

  bindEvents(): void {
    this.eventsBound = true
    const notify = (nodeId: string, online: boolean) => {
      for (const l of [...this.connectionChangedListeners]) { try { l(nodeId, online) } catch { /* ignore */ } }
    }
    this.nodeControl.onNodeChanged((nodeId, online) => {
      if (!online && !this.hasNode(nodeId)) return
      if (!online) notify(nodeId, false)
      const conn = online ? this.nodeControl.get(nodeId) : undefined
      this.events.publish('node.changed', { type: 'node.changed', node: this.byomNodeInfo(nodeId, conn) })
      if (online && conn !== undefined) notify(nodeId, true)
    })
    this.nodeControl.onNodeHealthUpdated((nodeId) => this.publishNodeChanged(nodeId))
  }

  async initialize(): Promise<void> {
    await this.loadNodeTokens()
    if (this.cliBin !== undefined) {
      const installed = await this.cliBin({
        dataDir: this.dataDir,
        onWarning: (title, body) => this.events.publish('notification', { level: 'warning', title, body }),
      })
      if (installed !== undefined) this.cliBinDirValue = installed
    }
    await Promise.all([
      this.ensureLocalDiskStats(),
      resolveHostFqdn().catch(() => undefined).then((v) => { this.hostFqdnValue = v }),
    ])
  }

  async dispose(): Promise<void> {
    this.connectionChangedListeners.clear()
    this.nodeRemovedListeners.clear()
    this.autoUpgradeStatusProvider = undefined
    this.autoUpgradeRetryHandler = undefined
    if (this.localDiskRefreshTimer !== undefined) { clearInterval(this.localDiskRefreshTimer); this.localDiskRefreshTimer = undefined }
    await this.nodeCredentials.dispose()
    await this.localDiskRefreshing
  }
}
