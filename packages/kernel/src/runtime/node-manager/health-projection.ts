/**
 * Local disk/health telemetry monitor and canonical `NodeInfo` projection helpers.
 */
import { statfs } from 'node:fs/promises'
import { freemem, hostname, loadavg, totalmem, uptime } from 'node:os'
import type {
  HubAccessInfo,
  NodeAutoUpgradeStatus,
  NodeHealthSnapshot,
  NodeInfo,
  NodeInstallMode,
} from '@helmx/protocol'
import { resolveHostFqdn } from '../hub-access.js'
import { hubVersion } from '../semver.js'

/** Background refresh interval for local disk stats (unref timer, never blocks process exit). */
const LOCAL_DISK_REFRESH_MS = 30_000

export interface ByomConnectionSnapshot {
  hostname?: string
  platform?: string
  version?: string
  installMode?: NodeInstallMode
  hubUrl?: string
  connectedAt?: number
  lastSeenAt?: number
  health?: NodeHealthSnapshot
  healthReceivedAt?: number
}

export class LocalNodeTelemetry {
  private readonly dataDir: string
  /** Cached local node disk stats (collected asynchronously via fs.statfs; reused by synchronous snapshots). */
  private localDiskStats: { diskFreeBytes: number; diskTotalBytes: number } | undefined
  /** Background refresh timer for local disk stats (unref'd; cleaned up on close). */
  private localDiskRefreshTimer: NodeJS.Timeout | undefined
  /** In-flight local disk stats refresh (singleflight to prevent stacking). */
  private localDiskRefreshing: Promise<void> = Promise.resolve()
  /** Cached canonical FQDN for Hub host access URLs when `os.hostname()` is a short label. */
  private hostFqdnValue: string | undefined

  constructor(dataDir: string) {
    this.dataDir = dataDir
  }

  get hostFqdn(): string | undefined {
    return this.hostFqdnValue
  }

  /** Refresh cached canonical host FQDN (best-effort; short `os.hostname()` remains fallback). */
  async refreshHostFqdn(): Promise<void> {
    this.hostFqdnValue = await resolveHostFqdn().catch(() => undefined)
  }

  /** Collect local disk space once via fs.statfs(dataDir) (retains previous cache on error so list is never blocked). */
  private async refreshLocalDiskStats(): Promise<void> {
    try {
      const st = await statfs(this.dataDir)
      this.localDiskStats = {
        diskFreeBytes: Number(st.bavail) * Number(st.bsize),
        diskTotalBytes: Number(st.blocks) * Number(st.bsize),
      }
    } catch {
      // Disk stat failure does not fail the node list itself (health disk fields stay omitted); keep the last valid cached sample.
    }
  }

  /** Asynchronously refresh local disk cache (singleflight); first call also schedules periodic background refreshes. */
  ensureLocalDiskStats(): Promise<void> {
    this.localDiskRefreshing = this.localDiskRefreshing.then(() => this.refreshLocalDiskStats())
    if (this.localDiskRefreshTimer === undefined) {
      this.localDiskRefreshTimer = setInterval(
        () => void this.ensureLocalDiskStats(),
        LOCAL_DISK_REFRESH_MS,
      )
      this.localDiskRefreshTimer.unref()
    }
    return this.localDiskRefreshing
  }

  /** Live health snapshot for the local node (memory/load sampled live; disk uses the most recent cached sample). */
  localHealthSnapshot(): NodeHealthSnapshot {
    const [la1, la5, la15] = loadavg()
    const health: NodeHealthSnapshot = {
      collectedAt: Date.now(),
      uptimeSec: uptime(),
      loadAvg: [la1 ?? 0, la5 ?? 0, la15 ?? 0],
      memFreeBytes: freemem(),
      memTotalBytes: totalmem(),
    }
    const disk = this.localDiskStats
    if (disk !== undefined) {
      health.diskFreeBytes = disk.diskFreeBytes
      health.diskTotalBytes = disk.diskTotalBytes
    }
    return health
  }

  stopRefreshTimer(): void {
    if (this.localDiskRefreshTimer !== undefined) {
      clearInterval(this.localDiskRefreshTimer)
      this.localDiskRefreshTimer = undefined
    }
  }

  async dispose(): Promise<void> {
    this.stopRefreshTimer()
    await this.localDiskRefreshing
  }
}

/**
 * Assemble NodeInfo for a registered (byom) node: shared by onNodeChanged events and listNodesSync
 * (single source of truth for optional field projection, eliminating duplicate assembly logic).
 */
export function projectByomNodeInfo(
  nodeId: string,
  conn: ByomConnectionSnapshot | undefined,
  autoUpgrade: NodeAutoUpgradeStatus | undefined,
  options?: { now?: number; healthTtlMs?: number },
): NodeInfo {
  const now = options?.now ?? Date.now()
  const healthTtlMs = options?.healthTtlMs
  const healthExpired =
    conn?.health !== undefined &&
    conn.healthReceivedAt !== undefined &&
    healthTtlMs !== undefined &&
    now - conn.healthReceivedAt > healthTtlMs
  return {
    id: nodeId,
    kind: 'byom',
    online: conn !== undefined,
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

/** Local node NodeInfo (version always comes from Hub itself; health is a live snapshot). */
export function projectLocalNodeInfo(
  hubAccess: HubAccessInfo | undefined,
  health: NodeHealthSnapshot,
): NodeInfo {
  return {
    id: 'local',
    kind: 'local',
    online: true,
    hostname: hostname(),
    platform: process.platform,
    version: hubVersion(),
    ...(hubAccess !== undefined ? { hubAccess } : {}),
    health,
  }
}
