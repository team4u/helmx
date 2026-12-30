import { statfs } from 'node:fs/promises'
import { freemem, hostname, loadavg, totalmem, uptime } from 'node:os'
import {
  HelmxError,
  buildNodeConnectGuide,
  nodeProtocolDiagnostic,
  pickDefinedFields,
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
import type { NodeMetadata } from '@helmx/envfabric'
import type { ExecutionTargetPort } from './execution-ports.js'
import { requireHttpUrl } from '../shared/request-validation.js'
import type { NodeCredentialPort } from '../platform-ports.js'
import { buildHubAccessInfo, resolveHostFqdn, type HubListenInfo } from './hub-access.js'
import { hubVersion } from './semver.js'
import type { CliBinDirectoryPort } from './runtime-bootstrap.js'
import { NodeRemoteExec, type NodeRemoteExecDeps } from './node-manager/remote-exec.js'
import { listNodeDirectories as runListNodeDirectories } from './node-manager/dir-browser.js'
import { checkNodeUpgrade as runCheckNodeUpgrade, upgradeNode as runUpgradeNode, type NodeUpgradeHost } from './node-manager/upgrade-machine.js'

const LOCAL_DISK_REFRESH_MS = 30_000

interface NodeManagerOptions extends NodeRemoteExecDeps, NodeUpgradeHost {
  readonly dataDir: string
  readonly nodeCredentials: NodeCredentialPort
  readonly hubListenInfo?: () => HubListenInfo | undefined
  readonly publicUrl?: string
  readonly events: { publish(type: 'notification', payload: unknown): void; publish(type: 'node.changed', payload: unknown): void }
  readonly cliBin?: CliBinDirectoryPort
}

function projectByomNodeInfo(
  nodeId: string, conn: NodeMetadata | undefined, autoUpgrade: NodeAutoUpgradeStatus | undefined, healthTtlMs?: number,
): NodeInfo {
  const healthExpired = conn?.health !== undefined && conn.healthReceivedAt !== undefined && healthTtlMs !== undefined && Date.now() - conn.healthReceivedAt > healthTtlMs
  return {
    id: nodeId, kind: 'byom', online: conn !== undefined && conn.protocol.rpcVersion !== null,
    ...(conn && { protocol: conn.protocol, protocolDiagnostic: nodeProtocolDiagnostic(conn.protocol) }),
    ...(conn && pickDefinedFields(conn, 'hostname', 'platform', 'version', 'installMode', 'hubUrl', 'connectedAt', 'lastSeenAt')),
    ...(conn?.health !== undefined && !healthExpired ? { health: conn.health } : {}),
    ...(autoUpgrade !== undefined ? { autoUpgrade } : {}),
  }
}

export class NodeManager {
  readonly envFabric: ExecutionTargetPort
  readonly NODE_UPGRADE_TIMEOUT_MS: number
  private readonly remoteExec: NodeRemoteExec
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

  constructor(private readonly ports: NodeManagerOptions) {
    this.envFabric = ports.envFabric
    this.NODE_UPGRADE_TIMEOUT_MS = ports.nodeUpgradeTimeoutMs
    this.remoteExec = new NodeRemoteExec(ports)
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
  getOnlineNode(nodeId: string): NodeMetadata | undefined { return this.ports.nodeControl.get(nodeId) }
  listOnlineNodeIds(): string[] { return this.ports.nodeControl.list().map((c) => c.nodeId) }
  hasUpgradeInFlight(nodeId: string): boolean { return this.ports.nodeControl.hasUpgradeWaiter(nodeId) }
  publishNodeChanged(nodeId: string): void {
    if (!this.hasNode(nodeId)) return
    this.ports.events.publish('node.changed', { type: 'node.changed', node: this.byomNodeInfo(nodeId, this.ports.nodeControl.get(nodeId)) })
  }
  publishNotification(payload: { level: 'info' | 'warning' | 'error'; title: LocalizedText; body?: LocalizedText; view?: string }): void {
    this.ports.events.publish('notification', payload)
  }

  loadNodeTokens(): Promise<void> { return this.ports.nodeCredentials.load() }
  hasNode(nodeId: string): boolean { return this.ports.nodeCredentials.has(nodeId) }
  nodeDigestOf(nodeId: string): string | undefined { return this.ports.nodeCredentials.digestOf(nodeId) }
  get cliBinDir(): string | undefined { return this.cliBinDirValue }

  private hubAccessInfo(): HubAccessInfo | undefined {
    return buildHubAccessInfo({
      listen: this.ports.hubListenInfo?.(), hubUrl: this.ports.toolDeps.hubUrl,
      ...(this.ports.publicUrl !== undefined ? { publicUrl: this.ports.publicUrl } : {}),
      ...(this.hostFqdnValue !== undefined ? { hostFqdn: this.hostFqdnValue } : {}),
    })
  }

  getHubAccess(): HubAccessInfo {
    const info = this.hubAccessInfo()
    if (!info) throw new HelmxError('hub_access_unavailable', 'Hub access endpoints are unavailable', 503)
    return info
  }

  private nodeCredentialChanged(nodeId: string): void {
    const wasOnline = this.ports.nodeControl.get(nodeId) !== undefined
    this.ports.nodeControl.disconnect(nodeId)
    if (!wasOnline || !this.eventsBound) {
      this.ports.events.publish('node.changed', { type: 'node.changed', node: this.byomNodeInfo(nodeId, undefined) })
    }
  }

  async bindNodeDigest(nodeId: string, tokenDigest: string) {
    const changed = await this.ports.nodeCredentials.bindDigest(nodeId, tokenDigest, () => this.nodeCredentialChanged(nodeId))
    return { nodeId, changed }
  }

  async issueNodeToken(nodeId: string, opts?: { hubUrl?: string }): Promise<NodeIssuedToken & { connectGuide: NodeConnectGuide }> {
    this.ports.nodeCredentials.assertIssuableNodeId(nodeId)
    const explicitHubUrl = opts?.hubUrl !== undefined ? requireHttpUrl(opts.hubUrl, 'hubUrl').trim().replace(/\/+$/, '') : undefined
    return this.ports.nodeCredentials.issueToken(nodeId, ({ token, createdAt }) => {
      this.nodeCredentialChanged(nodeId)
      const hubAccess = this.hubAccessInfo()
      const connectGuide = buildNodeConnectGuide(explicitHubUrl ?? resolveDefaultHubUrl(hubAccess, this.ports.toolDeps.hubUrl), { nodeId, token })
      return { nodeId, token, createdAt, ...(hubAccess !== undefined ? { hubAccess } : {}), connectGuide }
    })
  }

  async removeNode(nodeId: string): Promise<void> {
    await this.ports.nodeCredentials.removeToken(nodeId, {
      beforeRelease: () => {
        for (const l of [...this.nodeRemovedListeners]) { try { l(nodeId) } catch { /* ignore */ } }
      },
      afterRelease: () => {
        this.ports.nodeControl.disconnect(nodeId)
        this.ports.events.publish('node.changed', { type: 'node.changed', node: { id: nodeId, kind: 'byom', online: false }, removed: true })
      },
    })
  }

  ensureLocalDiskStats(): Promise<void> {
    this.localDiskRefreshing = this.localDiskRefreshing.then(async () => {
      try {
        const st = await statfs(this.ports.dataDir)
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
    return projectByomNodeInfo(nodeId, conn, this.autoUpgradeStatusProvider?.(nodeId), this.ports.nodeControl.heartbeatTimeoutMs)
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
    return [this.localNodeInfo(), ...[...this.ports.nodeCredentials.nodeIds()].map((id) => this.byomNodeInfo(id, this.ports.nodeControl.get(id)))]
  }

  checkNodeUpgrade(nodeId: string, input: NodeUpgradeCheckInput = {}): Promise<NodeUpgradeCheckResult> {
    return runCheckNodeUpgrade(this.ports, nodeId, input)
  }
  upgradeNode(nodeId: string, input: { targetVersion?: string; registryUrl?: string; force?: boolean } = {}): Promise<NodeUpgradeResult> {
    return runUpgradeNode(this.ports, nodeId, input)
  }
  retryNodeAutoUpgrade(nodeId: string): NodeAutoUpgradeStatus {
    this.ports.assertWritable?.()
    if (!this.autoUpgradeRetryHandler) throw new HelmxError('not_implemented', 'current runtime does not support automatic node upgrade retry', 501, { nodeId })
    return this.autoUpgradeRetryHandler(nodeId)
  }
  execEnv(req: EnvExecRequest, onChunk?: (chunk: { stream: 'stdout' | 'stderr'; text: string }) => void, signal?: AbortSignal): Promise<EnvExecResponse> {
    return this.remoteExec.execEnv(req, onChunk, signal)
  }
  resolveExecTarget(req: { nodeId?: string; cwd?: string; conversationId?: number }): { nodeId: string; cwd: string | undefined } {
    return this.remoteExec.resolveExecTarget(req)
  }
  async listNodeDirectories(nodeId: string, opts: { path?: string; includeFiles?: boolean; signal?: AbortSignal } = {}): Promise<NodeDirectoryListing> {
    this.ports.toolDeps.assertNodeAccess(nodeId, 'read')
    return runListNodeDirectories({ envFabric: this.envFabric, defaultCwd: this.ports.toolDeps.defaultCwd, hasNode: (id) => this.hasNode(id) }, nodeId, opts)
  }

  bindEvents(): void {
    this.eventsBound = true
    const notify = (nodeId: string, online: boolean) => {
      for (const l of [...this.connectionChangedListeners]) { try { l(nodeId, online) } catch { /* ignore */ } }
    }
    this.ports.nodeControl.onNodeChanged((nodeId, online) => {
      if (!online && !this.hasNode(nodeId)) return
      if (!online) notify(nodeId, false)
      const conn = online ? this.ports.nodeControl.get(nodeId) : undefined
      this.ports.events.publish('node.changed', { type: 'node.changed', node: this.byomNodeInfo(nodeId, conn) })
      if (online && conn !== undefined) notify(nodeId, true)
    })
    this.ports.nodeControl.onNodeHealthUpdated((nodeId) => this.publishNodeChanged(nodeId))
  }

  async initialize(): Promise<void> {
    await this.loadNodeTokens()
    if (this.ports.cliBin !== undefined) {
      const installed = await this.ports.cliBin({
        dataDir: this.ports.dataDir,
        onWarning: (title, body) => this.ports.events.publish('notification', { level: 'warning', title, body }),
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
    await this.ports.nodeCredentials.dispose()
    await this.localDiskRefreshing
  }
}
