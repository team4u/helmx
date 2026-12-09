/**
 * Hub-side automatic node version-follow coordinator (`node-auto-upgrade.ts`).
 *
 * Policy & invariants:
 * - **A. Hub-pinned version & fail-closed installMode gate**: `getTargetVersion()` (`hubVersion()`)
 *   is the sole target version. Upgrades only when a node's reported strict SemVer satisfies
 *   `version < hubVersion()` AND it explicitly reports `installMode === 'release'`.
 *   Never chases npm `latest`, never lets nodes run ahead, and never auto-downgrades.
 *   Enabled by default; disabled explicitly via `options.autoUpgradeNodes = false` or
 *   `HELMX_AUTO_UPGRADE_NODES=0|false|off|no`.
 *   Nodes reporting `installMode === 'source'` (source/link checkouts) are always exempt
 *   (`source_skipped`), regardless of version lag.
 *   Legacy/unannounced nodes with missing or unknown `installMode` (`installMode !== 'release'`)
 *   fail closed into `unknown_mode` without invoking `upgradeNode`, without arming a retry timer,
 *   and without emitting misleading failure/warning alerts, preventing old source daemons from
 *   being overwritten by npm releases.
 * - **B. Startup, online stability dwell, & busy gating**:
 *   1. Never upgrades before `isHubReady()` (`KernelRuntime.started`, set after node-join grace,
 *      `pluginHost.start()`, conversation alignment, `harness.resume()`, and `pluginHost.reconcile()`).
 *      Eligible nodes connecting earlier park in `pending` and wake on `onHubReady()`.
 *   2. Online stability dwell gate: initial connections wait `connectDwellMs` (default 45s) to
 *      filter macOS DarkWake/Power Nap wakes and brief glitches without impacting always-on servers,
 *      whereas reconnects after prior failures/interrupts require `reconnectDwellMs` (default 60s)
 *      continuous connection and wait for `max(backoffUntil, connectedAt + reconnectDwellMs)` so
 *      DarkWake/Power Nap wakes cannot bypass dwell even after a long sleep expires `backoffUntil`.
 *   3. Before triggering `upgradeNode`, queries `describeNodeBusy(nodeId)` synchronously.
 *      Explicit boundary: covers Hub-tracked conversations bound to the node (active runs,
 *      queued inbox, compactions, settling `turn_settled` hooks), active/pending passthrough
 *      tunnels, active foreground port-forwarding sessions, and in-flight Hub-initiated remote
 *      execs. Does NOT inspect external processes outside Hub; a narrow TOCTOU window after the
 *      Hub check is guarded by the node daemon's own `setDraining(true)` + exec/tunnel drain loop.
 *      Busy nodes stay in `pending` and re-check via a bounded unref'd timer (`busyPollMs`) rather
 *      than wiring a cross-subsystem idle event bus across every workload primitive.
 * - **C. State per `(nodeId, targetVersion)` + classified retry + self-healing probe + dedupe**:
 *   Upgrade rejections are classified strictly by `HelmxError.code` and connection generation:
 *   - Terminal capabilities (`source_mode`, `unknown_mode`, `not_supported`) skip terminally for
 *     `(nodeId, targetVersion)` (a `source_skipped` or `unknown_mode` node reconnecting as `release`
 *     clears the skip).
 *   - `node_upgrade_busy` re-parks on `busyPollMs` without consuming an attempt.
 *   - `node_offline` never consumes an attempt (returns cleanly without arming timers).
 *   - `node_upgrade_cooldown` aligns `backoffUntil` to `error.details.retryAfterMs` without
 *     consuming an attempt or emitting warning alerts.
 *   - Mid-flight disconnect/sleep interruption (`latestConn === undefined` or connection
 *     generation changed during upgrade) backs off via `transientInterrupts` (`1m -> 5m -> 15m`
 *     capped) without counting toward `maxAttempts` / `exhausted` or spamming alerts.
 *   - Continuous-online failures increment `attempts` toward `maxAttempts` (default 4: initial +
 *     3 retries at `1m -> 5m -> 15m`). Upon reaching `maxAttempts`, marks `exhausted = true` and
 *     emits one `warning` notification (`nodes:<nodeId>`). If the node later disconnects and
 *     reconnects after `exhaustedProbeCooldownMs` (default 1h) and remains stably connected for
 *     `reconnectDwellMs`, one silent self-healing probe is permitted (without repeating alerts).
 *   - `retryNow(nodeId)` validates eligibility, resets retry counters/exhaustion, respects the
 *     busy gate, and executes immediately with `{ force: true }` to bypass stale cooldown blocks
 *     without permitting downgrades.
 * - **D. Observability**:
 *   Every state transition (`pending` / `upgrading` / `failed` / `source_skipped` / `unknown_mode`
 *   / `not_supported` / cleared on convergence) updates `statusOf(nodeId)` (projected onto
 *   `NodeInfo.autoUpgrade`), publishes `node.changed`, and logs a diagnostic line. Passive capability
 *   or mode skips (`source_skipped`, `unknown_mode`, `not_supported`) stay silent on the global
 *   toast bus (surfaced in Node Center / NodeDetailDrawer instead); recoverable failures stay silent
 *   during retries and emit a single localized `warning` notification (deep-linking to `nodes:<nodeId>`)
 *   only once retries are exhausted.
 */
import {
  compareStrictSemver,
  HelmxError,
  isStrictSemver,
  type LocalizedText,
  type NodeAutoUpgradePhase,
  type NodeAutoUpgradeStatus,
  type NodeInstallMode,
  type NodeUpgradeResult,
} from '@helmx/protocol'

export const DEFAULT_AUTO_UPGRADE_BUSY_POLL_MS = 5_000
export const DEFAULT_AUTO_UPGRADE_CONNECT_DWELL_MS = 45_000
export const DEFAULT_AUTO_UPGRADE_RECONNECT_DWELL_MS = 60_000
export const DEFAULT_AUTO_UPGRADE_RETRY_BASE_MS = 60_000
export const DEFAULT_AUTO_UPGRADE_RETRY_MAX_MS = 15 * 60_000
export const DEFAULT_AUTO_UPGRADE_MAX_ATTEMPTS = 4
export const DEFAULT_AUTO_UPGRADE_EXHAUSTED_PROBE_COOLDOWN_MS = 60 * 60_000

const FALSY_ENV_VALUES = new Set(['0', 'false', 'off', 'no'])
const UPGRADE_IN_FLIGHT_REASON = 'another upgrade is already in progress for this node'
const WAITING_HUB_READY_REASON = 'waiting for Hub startup and recovery to complete'
const WAITING_STABILITY_REASON = 'waiting for node connection to stabilize'

/** Resolve `HELMX_AUTO_UPGRADE_NODES` env flag (enabled by default; `0`/`false`/`off`/`no` disables). */
export function resolveAutoUpgradeNodesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env['HELMX_AUTO_UPGRADE_NODES']
  if (raw === undefined) return true
  const normalized = raw.trim().toLowerCase()
  if (normalized === '') return true
  return !FALSY_ENV_VALUES.has(normalized)
}

export interface NodeAutoUpgradeRetryPolicy {
  /** Delay between busy re-checks while a node has active Hub-visible work (default 5_000ms). */
  busyPollMs?: number
  /** Initial stability dwell window after first connection before auto-upgrading (default 45_000ms; 0 disables). */
  connectDwellMs?: number
  /** Stability dwell window after reconnects following prior failures or interruptions (default 60_000ms; 0 disables). */
  reconnectDwellMs?: number
  /** Base exponential backoff delay after a recoverable failure or transient interrupt (default 60_000ms). */
  retryBaseMs?: number
  /** Maximum exponential backoff cap (default 15 minutes). */
  retryMaxMs?: number
  /** Maximum continuous-online automatic upgrade attempts per `(nodeId, targetVersion)` before stopping automatic retries (default 4). */
  maxAttempts?: number
  /** Cooldown before an exhausted node that reconnects gets one silent self-healing probe (default 1 hour). */
  exhaustedProbeCooldownMs?: number
  /** Clock override for deterministic tests (default `Date.now`). */
  now?: () => number
}

export interface NodeAutoUpgradeDeps {
  isEnabled(): boolean
  isHubReady(): boolean
  getTargetVersion(): string
  getOnlineNode(nodeId: string): {
    version?: string
    installMode?: NodeInstallMode
    upgradeSupport?: { readonly upgrade: boolean }
  } | undefined
  listOnlineNodeIds(): string[]
  hasNode(nodeId: string): boolean
  hasUpgradeInFlight(nodeId: string): boolean
  describeNodeBusy(nodeId: string): string | undefined
  /**
   * Rejects with the `HelmxError` codes emitted by `kernel.nodes.upgradeNode`; the coordinator
   * classifies the outcome by `code` and connection generation (see policy C above).
   */
  runUpgrade(nodeId: string, targetVersion: string, options?: { force?: boolean }): Promise<NodeUpgradeResult>
  publishNodeChanged(nodeId: string): void
  publishNotification(payload: {
    level: 'info' | 'warning' | 'error'
    title: LocalizedText
    body?: LocalizedText
    view?: string
  }): void
  log(message: string): void
  policy?: NodeAutoUpgradeRetryPolicy
}

interface InternalEntry {
  nodeId: string
  targetVersion: string
  status: NodeAutoUpgradePhase
  attempts: number
  transientInterrupts: number
  updatedAt: number
  nextRetryAt?: number
  backoffUntil?: number
  exhausted: boolean
  exhaustedAt?: number
  disconnectedSinceExhausted: boolean
  manualRetryPending: boolean
  handshakeUnsupported: boolean
  reason?: string
  notifiedTerminal: boolean
  timer?: NodeJS.Timeout
}

interface ConnectionState {
  gen: number
  connectedAt: number
}

type EvalTrigger = 'connect' | 'hub_ready' | 'timer' | 'manual_retry'

/** `undefined` means the rejection is not a terminal skip (busy, offline, cooldown, or recoverable failure). */
function classifyTerminalSkip(error: unknown): 'source_skipped' | 'not_supported' | undefined {
  if (!(error instanceof HelmxError)) return undefined
  if (error.code === 'node_upgrade_source_mode') return 'source_skipped'
  if (error.code === 'node_upgrade_not_supported') return 'not_supported'
  return undefined
}

function isErrorCode(error: unknown, code: string): boolean {
  return error instanceof HelmxError && error.code === code
}

function readCooldownRetryAfterMs(error: unknown): number | undefined {
  if (!(error instanceof HelmxError) || error.code !== 'node_upgrade_cooldown') return undefined
  const details = error.details
  if (details === null || typeof details !== 'object' || Array.isArray(details)) return undefined
  const raw = (details as Record<string, unknown>)['retryAfterMs']
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.ceil(raw) : undefined
}

export class NodeAutoUpgradeCoordinator {
  readonly #deps: NodeAutoUpgradeDeps
  readonly #busyPollMs: number
  readonly #connectDwellMs: number
  readonly #reconnectDwellMs: number
  readonly #retryBaseMs: number
  readonly #retryMaxMs: number
  readonly #maxAttempts: number
  readonly #exhaustedProbeCooldownMs: number
  readonly #now: () => number
  readonly #entries = new Map<string, InternalEntry>()
  readonly #connectionState = new Map<string, ConnectionState>()
  readonly #inflight = new Set<Promise<void>>()
  #connectionSeq = 0
  #disposed = false

  constructor(deps: NodeAutoUpgradeDeps) {
    this.#deps = deps
    const policy = deps.policy ?? {}
    this.#busyPollMs =
      policy.busyPollMs !== undefined && Number.isFinite(policy.busyPollMs) && policy.busyPollMs > 0
        ? policy.busyPollMs
        : DEFAULT_AUTO_UPGRADE_BUSY_POLL_MS
    this.#connectDwellMs =
      policy.connectDwellMs !== undefined && Number.isFinite(policy.connectDwellMs) && policy.connectDwellMs >= 0
        ? policy.connectDwellMs
        : DEFAULT_AUTO_UPGRADE_CONNECT_DWELL_MS
    this.#reconnectDwellMs =
      policy.reconnectDwellMs !== undefined && Number.isFinite(policy.reconnectDwellMs) && policy.reconnectDwellMs >= 0
        ? policy.reconnectDwellMs
        : DEFAULT_AUTO_UPGRADE_RECONNECT_DWELL_MS
    this.#retryBaseMs =
      policy.retryBaseMs !== undefined && Number.isFinite(policy.retryBaseMs) && policy.retryBaseMs > 0
        ? policy.retryBaseMs
        : DEFAULT_AUTO_UPGRADE_RETRY_BASE_MS
    this.#retryMaxMs =
      policy.retryMaxMs !== undefined && Number.isFinite(policy.retryMaxMs) && policy.retryMaxMs > 0
        ? Math.max(this.#retryBaseMs, policy.retryMaxMs)
        : Math.max(this.#retryBaseMs, DEFAULT_AUTO_UPGRADE_RETRY_MAX_MS)
    this.#maxAttempts =
      policy.maxAttempts !== undefined && Number.isInteger(policy.maxAttempts) && policy.maxAttempts > 0
        ? policy.maxAttempts
        : DEFAULT_AUTO_UPGRADE_MAX_ATTEMPTS
    this.#exhaustedProbeCooldownMs =
      policy.exhaustedProbeCooldownMs !== undefined &&
      Number.isFinite(policy.exhaustedProbeCooldownMs) &&
      policy.exhaustedProbeCooldownMs > 0
        ? policy.exhaustedProbeCooldownMs
        : DEFAULT_AUTO_UPGRADE_EXHAUSTED_PROBE_COOLDOWN_MS
    this.#now = policy.now ?? Date.now
  }

  /** Snapshot projected onto `NodeInfo.autoUpgrade` (`undefined` when no auto-upgrade state applies). */
  statusOf(nodeId: string): NodeAutoUpgradeStatus | undefined {
    const entry = this.#entries.get(nodeId)
    if (entry === undefined) return undefined
    return {
      status: entry.status,
      targetVersion: entry.targetVersion,
      attempts: entry.attempts,
      updatedAt: entry.updatedAt,
      ...(entry.nextRetryAt !== undefined ? { nextRetryAt: entry.nextRetryAt } : {}),
      ...(entry.exhausted ? { exhausted: true } : {}),
      ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
    }
  }

  /** Called when a registered BYOM node comes online. */
  onNodeOnline(nodeId: string): void {
    if (this.#disposed) return
    this.#connectionState.set(nodeId, { gen: ++this.#connectionSeq, connectedAt: this.#now() })
    this.#evaluate(nodeId, 'connect')
  }

  /** Called when a BYOM node disconnects. */
  onNodeOffline(nodeId: string): void {
    if (this.#disposed) return
    this.#connectionState.delete(nodeId)
    const entry = this.#entries.get(nodeId)
    if (entry === undefined) return
    // Active upgrade expects the old socket to drop as the replacement candidate takes over.
    if (entry.status === 'upgrading') return
    this.#clearTimer(entry)
    entry.nextRetryAt = undefined
    if (entry.status === 'failed' && entry.exhausted) {
      entry.disconnectedSinceExhausted = true
      return
    }
    if (entry.status === 'pending') {
      if (entry.attempts === 0 && entry.transientInterrupts === 0 && !entry.notifiedTerminal) {
        this.#entries.delete(nodeId)
      } else {
        entry.status = 'failed'
        entry.manualRetryPending = false
      }
    }
  }

  /** Called when a node is removed from the Hub token registry. */
  onNodeRemoved(nodeId: string): void {
    this.#connectionState.delete(nodeId)
    this.#drop(nodeId)
  }

  /** Called once `KernelRuntime.start()` completes startup recovery, scheduler resume, and plugin reconcile. */
  onHubReady(): void {
    if (this.#disposed) return
    for (const nodeId of this.#deps.listOnlineNodeIds()) {
      this.#ensureConnectionState(nodeId)
      this.#evaluate(nodeId, 'hub_ready')
    }
  }

  /**
   * Immediately retry Hub-managed automatic upgrade for an eligible online remote node.
   * Validates eligibility explicitly, resets retry/exhaustion state, honors the Hub busy gate,
   * and schedules/launches an immediate upgrade with `{ force: true }` to bypass stale cooldowns.
   */
  retryNow(nodeId: string): NodeAutoUpgradeStatus {
    if (this.#disposed) {
      throw new HelmxError('hub_closing', 'Hub auto-upgrade coordinator is closing', 503, { nodeId })
    }
    if (nodeId === 'local') {
      throw new HelmxError('cannot_upgrade_local', 'local runs in-process with Hub; upgrade Hub to upgrade local', 400, { nodeId })
    }
    if (!this.#deps.hasNode(nodeId)) {
      throw new HelmxError('not_found', `node not found: ${nodeId}`, 404, { nodeId })
    }
    if (!this.#deps.isEnabled()) {
      throw new HelmxError('auto_upgrade_disabled', 'automatic node upgrades are disabled on this Hub', 409, { nodeId })
    }
    const conn = this.#deps.getOnlineNode(nodeId)
    if (conn === undefined) {
      throw new HelmxError('node_offline', `node offline: ${nodeId}`, 409, { nodeId })
    }
    if (!this.#deps.isHubReady()) {
      throw new HelmxError('hub_starting', 'Hub is still starting (recovery in progress); retry shortly', 503, { nodeId })
    }

    let targetVersion: string
    try {
      targetVersion = this.#deps.getTargetVersion()
    } catch (error) {
      if (error instanceof HelmxError) throw error
      throw new HelmxError(
        'version_unavailable',
        `Hub target version unavailable: ${error instanceof Error ? error.message : String(error)}`,
        500,
        { nodeId },
      )
    }

    if (conn.version === undefined || !isStrictSemver(conn.version)) {
      throw new HelmxError(
        'node_auto_upgrade_not_eligible',
        `node ${nodeId} version is missing or not strict SemVer`,
        409,
        { nodeId, version: conn.version },
      )
    }
    if (compareStrictSemver(conn.version, targetVersion) >= 0) {
      if (this.#drop(nodeId)) this.#deps.publishNodeChanged(nodeId)
      throw new HelmxError(
        'node_already_up_to_date',
        `node ${nodeId} (${conn.version}) is already up to date with Hub ${targetVersion}`,
        409,
        { nodeId, version: conn.version, targetVersion },
      )
    }
    if (conn.installMode === 'source') {
      throw new HelmxError(
        'node_upgrade_source_mode',
        `node ${nodeId} runs in source/link mode (source_mode); update the source repository and restart helmx-node manually`,
        501,
        { nodeId, installMode: 'source' },
      )
    }
    if (conn.installMode !== 'release') {
      throw new HelmxError(
        'node_auto_upgrade_not_eligible',
        `node ${nodeId} has installMode=${String(conn.installMode ?? 'unknown')}; manual upgrade is required once`,
        409,
        { nodeId, installMode: conn.installMode },
      )
    }
    if (conn.upgradeSupport?.upgrade === false) {
      throw new HelmxError(
        'node_upgrade_not_supported',
        `node ${nodeId} does not support upgrades (outdated @helmx/node)`,
        501,
        { nodeId },
      )
    }

    const existing = this.#entries.get(nodeId)
    if (existing !== undefined && existing.targetVersion !== targetVersion) {
      this.#drop(nodeId)
    }
    const current = this.#entries.get(nodeId)
    if (current?.status === 'not_supported') {
      throw new HelmxError(
        'node_upgrade_not_supported',
        current.reason ?? `node ${nodeId} does not support upgrades`,
        501,
        { nodeId },
      )
    }
    if (current?.status === 'upgrading' || this.#deps.hasUpgradeInFlight(nodeId)) {
      throw new HelmxError(
        'node_upgrade_busy',
        `node ${nodeId} already has an upgrade in progress`,
        409,
        { nodeId },
      )
    }

    this.#ensureConnectionState(nodeId)
    const entry = this.#entryOf(nodeId, targetVersion)
    this.#clearTimer(entry)
    entry.attempts = 0
    entry.transientInterrupts = 0
    entry.exhausted = false
    entry.exhaustedAt = undefined
    entry.disconnectedSinceExhausted = false
    entry.backoffUntil = undefined
    entry.nextRetryAt = undefined
    entry.notifiedTerminal = false
    entry.manualRetryPending = true

    this.#evaluate(nodeId, 'manual_retry')
    const status = this.statusOf(nodeId)
    if (status === undefined) {
      throw new HelmxError('node_auto_upgrade_not_eligible', `node ${nodeId} could not enter auto-upgrade`, 409, { nodeId })
    }
    return status
  }

  /** Dispose coordinator: cancel all pending retry/poll timers and suppress late callbacks. */
  dispose(): void {
    this.#disposed = true
    for (const entry of this.#entries.values()) {
      this.#clearTimer(entry)
    }
    this.#entries.clear()
    this.#connectionState.clear()
  }

  #ensureConnectionState(nodeId: string): ConnectionState {
    let connState = this.#connectionState.get(nodeId)
    if (connState === undefined) {
      connState = { gen: ++this.#connectionSeq, connectedAt: this.#now() }
      this.#connectionState.set(nodeId, connState)
    }
    return connState
  }

  #computeBackoffMs(failureCount: number): number {
    const exp = Math.min(Math.max(0, failureCount - 1), 10)
    return Math.min(this.#retryMaxMs, this.#retryBaseMs * Math.pow(5, exp))
  }

  #remainingReconnectDwellMs(nodeId: string): number {
    const connState = this.#connectionState.get(nodeId)
    if (connState === undefined) return 0
    return Math.max(0, connState.connectedAt + this.#reconnectDwellMs - this.#now())
  }

  #clearTimer(entry: InternalEntry): void {
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer)
      entry.timer = undefined
    }
  }

  #scheduleTimer(entry: InternalEntry, delayMs: number): void {
    this.#clearTimer(entry)
    if (this.#disposed) return
    const boundedDelay = Math.max(1, Math.floor(delayMs))
    entry.nextRetryAt = this.#now() + boundedDelay
    const timer = setTimeout(() => {
      if (entry.timer === timer) entry.timer = undefined
      if (this.#disposed) return
      this.#evaluate(entry.nodeId, 'timer')
    }, boundedDelay)
    timer.unref?.()
    entry.timer = timer
  }

  /**
   * Live per-`(nodeId, targetVersion)` state, created on first contact. Callers have already discarded
   * stale-target state, so every surviving entry shares `targetVersion`. A fresh entry is born `pending`
   * (lagging node observed, gate decision pending) and the caller immediately applies its transition.
   */
  #entryOf(nodeId: string, targetVersion: string): InternalEntry {
    let entry = this.#entries.get(nodeId)
    if (entry === undefined) {
      entry = {
        nodeId,
        targetVersion,
        status: 'pending',
        attempts: 0,
        transientInterrupts: 0,
        updatedAt: this.#now(),
        exhausted: false,
        disconnectedSinceExhausted: false,
        manualRetryPending: false,
        handshakeUnsupported: false,
        notifiedTerminal: false,
      }
      this.#entries.set(nodeId, entry)
    }
    return entry
  }

  /** Discard the node's state (converged, invalid version, offline while pending, removed). Returns whether an entry was dropped. */
  #drop(nodeId: string): boolean {
    const entry = this.#entries.get(nodeId)
    if (entry === undefined) return false
    this.#clearTimer(entry)
    this.#entries.delete(nodeId)
    return true
  }

  /**
   * Move an entry to `phase` in place, stamping `reason` and `updatedAt`. The armed timer, backoff window
   * and exhaustion flag belong to the previous phase and are reset here; callers set what the new phase
   * needs (re-armed timer, `backoffUntil`, `exhausted`) before logging and publishing so the projected
   * `NodeInfo.autoUpgrade` is never stale.
   */
  #transition(entry: InternalEntry, phase: NodeAutoUpgradePhase, reason: string): void {
    this.#clearTimer(entry)
    entry.status = phase
    entry.reason = reason
    entry.updatedAt = this.#now()
    entry.nextRetryAt = undefined
    entry.backoffUntil = undefined
    entry.exhausted = false
    entry.exhaustedAt = undefined
    entry.disconnectedSinceExhausted = false
  }

  /** Emit the terminal notice for this entry at most once; must be called after the state is logged and published. */
  #notifyTerminal(entry: InternalEntry, level: 'info' | 'warning', title: LocalizedText, body: LocalizedText): void {
    if (entry.notifiedTerminal) return
    entry.notifiedTerminal = true
    this.#deps.publishNotification({ level, title, body, view: `nodes:${entry.nodeId}` })
  }

  /**
   * Hold the node in `pending` behind a gate (Hub startup, connection stability dwell, or busy work),
   * re-checking on a bounded timer when `pollMs` is given. Only a real change of gate outcome is logged
   * and published: re-evaluations landing on the same pending reason must not spam `node.changed`.
   */
  #park(nodeId: string, targetVersion: string, reason: string, pollMs?: number): void {
    const current = this.#entries.get(nodeId)
    const changed = current === undefined || current.status !== 'pending' || current.reason !== reason
    const entry = this.#entryOf(nodeId, targetVersion)
    this.#transition(entry, 'pending', reason)
    if (pollMs !== undefined) this.#scheduleTimer(entry, pollMs)
    if (changed) {
      this.#deps.log(
        `[node-auto-upgrade] node=${nodeId} status=pending target=${targetVersion}${pollMs !== undefined ? ` retryMs=${pollMs}` : ''} reason="${reason}"`,
      )
      this.#deps.publishNodeChanged(nodeId)
    }
  }

  /**
   * Record a passive mode/capability skip for the current connection (`source_skipped` / `unknown_mode` /
   * `not_supported`): stays silent on the global toast bus (surfaced in Node Center and logs instead). An entry
   * already in the same skip is refreshed in place; any other phase is replaced by a fresh entry.
   */
  #recordPassiveSkip(
    nodeId: string,
    targetVersion: string,
    version: string,
    skip: { status: 'source_skipped' | 'unknown_mode' | 'not_supported'; reason: string; handshakeUnsupported?: boolean },
  ): void {
    const current = this.#entries.get(nodeId)
    const sameSkip = current?.status === skip.status
    if (current !== undefined && !sameSkip) this.#drop(nodeId)
    const entry = this.#entryOf(nodeId, targetVersion)
    const changed = !sameSkip || entry.reason !== skip.reason
    this.#transition(entry, skip.status, skip.reason)
    entry.handshakeUnsupported = skip.handshakeUnsupported === true
    if (changed) {
      this.#deps.log(`[node-auto-upgrade] node=${nodeId} status=${skip.status} version=${version} target=${targetVersion}`)
      this.#deps.publishNodeChanged(nodeId)
    }
  }

  #scheduleFailedWait(entry: InternalEntry, waitMs: number): void {
    const targetRetryAt = this.#now() + Math.max(1, Math.floor(waitMs))
    if (entry.timer !== undefined && entry.nextRetryAt !== undefined && entry.nextRetryAt >= targetRetryAt) {
      return
    }
    this.#scheduleTimer(entry, waitMs)
    this.#deps.publishNodeChanged(entry.nodeId)
  }

  #restoreFailedWaiting(
    entry: InternalEntry,
    reason: string,
    backoffMs: number | undefined,
    scheduleTimer: boolean,
  ): void {
    this.#transition(entry, 'failed', reason)
    if (backoffMs !== undefined) {
      const now = this.#now()
      entry.backoffUntil = now + backoffMs
      if (scheduleTimer) {
        const waitMs = Math.max(backoffMs, this.#remainingReconnectDwellMs(entry.nodeId))
        this.#scheduleTimer(entry, waitMs)
      }
    }
  }

  #markExhausted(entry: InternalEntry, targetVersion: string, reason: string, exhaustedAt: number): void {
    this.#transition(entry, 'failed', reason)
    entry.exhausted = true
    entry.exhaustedAt = exhaustedAt
    entry.disconnectedSinceExhausted = false
    this.#deps.log(
      `[node-auto-upgrade] node=${entry.nodeId} status=failed exhausted=true target=${targetVersion} attempt=${entry.attempts}/${this.#maxAttempts} reason="${reason}"`,
    )
    this.#deps.publishNodeChanged(entry.nodeId)
    const version = targetVersion.replace(/^v/i, '')
    this.#notifyTerminal(
      entry,
      'warning',
      {
        en: `Auto-upgrade failed for node ${entry.nodeId}`,
        'zh-CN': `节点 ${entry.nodeId} 自动升级失败`,
      },
      {
        en: `Stopped after ${entry.attempts} failed attempts to upgrade to v${version}. Open node details to inspect diagnostics or run a manual upgrade.`,
        'zh-CN': `自动升级至 v${version} 连续失败 ${entry.attempts} 次，已停止自动重试；点击查看节点诊断详情或手动升级。`,
      },
    )
  }

  #evaluate(nodeId: string, trigger: EvalTrigger): void {
    if (this.#disposed) return
    if (!this.#deps.isEnabled()) {
      const existing = this.#entries.get(nodeId)
      if (existing !== undefined && existing.status !== 'upgrading') {
        this.#clearTimer(existing)
      }
      return
    }
    const conn = this.#deps.getOnlineNode(nodeId)
    if (conn === undefined) return
    const connState = this.#ensureConnectionState(nodeId)

    let targetVersion: string
    try {
      targetVersion = this.#deps.getTargetVersion()
    } catch (error) {
      this.#deps.log(
        `[node-auto-upgrade] node=${nodeId} skipped: hub version unavailable (${error instanceof Error ? error.message : String(error)})`,
      )
      return
    }

    const existing = this.#entries.get(nodeId)
    // Concurrency deduplication: never overlap an in-flight upgrade for the same node.
    if (existing !== undefined && existing.status === 'upgrading') {
      return
    }

    // Target version changed (e.g. different Hub release): discard stale per-(nodeId, targetVersion) state.
    if (existing !== undefined && existing.targetVersion !== targetVersion) {
      this.#drop(nodeId)
    }

    // Strict SemVer version gate: only upgrade when node version < Hub version (never downgrade, never guess).
    if (conn.version === undefined || !isStrictSemver(conn.version)) {
      if (this.#drop(nodeId)) this.#deps.publishNodeChanged(nodeId)
      return
    }
    if (compareStrictSemver(conn.version, targetVersion) >= 0) {
      if (this.#drop(nodeId)) {
        this.#deps.log(`[node-auto-upgrade] node=${nodeId} status=converged version=${conn.version} target=${targetVersion}`)
        this.#deps.publishNodeChanged(nodeId)
      }
      return
    }

    // Source/link mode exemption: always skip npm self-upgrade regardless of version lag.
    if (conn.installMode === 'source') {
      this.#recordPassiveSkip(nodeId, targetVersion, conn.version, {
        status: 'source_skipped',
        reason: `source_mode: node ${nodeId} (${conn.version}) runs in source/link mode (Hub ${targetVersion}); update source checkout and restart helmx-node manually`,
      })
      return
    }

    // Fail-closed installMode gate: only nodes explicitly reporting `installMode === 'release'`
    // may auto-upgrade. Older daemons omitting `installMode` (or reporting an unknown value) could
    // be source/link checkouts and must never be overwritten by npm releases.
    const reportedMode: unknown = conn.installMode
    if (reportedMode !== 'release') {
      const modeDetail =
        reportedMode === undefined
          ? 'did not report installMode'
          : `reported unknown installMode (${String(reportedMode)})`
      this.#recordPassiveSkip(nodeId, targetVersion, conn.version, {
        status: 'unknown_mode',
        reason: `unknown_mode: legacy node ${nodeId} (${conn.version}) ${modeDetail} (Hub ${targetVersion}); auto-upgrade skipped — restart or upgrade helmx-node manually once`,
      })
      return
    }

    // Handshake capability gate: skip upfront when the connected daemon did not declare upgrade support,
    // avoiding a dwell wait and fake `upgrading` transition that would immediately fail with 501.
    if (conn.upgradeSupport?.upgrade === false) {
      this.#recordPassiveSkip(nodeId, targetVersion, conn.version, {
        status: 'not_supported',
        reason: `node ${nodeId} does not support upgrades (outdated @helmx/node)`,
        handshakeUnsupported: true,
      })
      return
    }

    // Clear prior passive skips once the node reconnects as an upgrade-capable release daemon.
    const skipped = this.#entries.get(nodeId)
    if (
      skipped !== undefined &&
      (skipped.status === 'source_skipped' ||
        skipped.status === 'unknown_mode' ||
        (skipped.status === 'not_supported' && skipped.handshakeUnsupported))
    ) {
      this.#drop(nodeId)
    }
    const activeEntry = this.#entries.get(nodeId)

    // Terminal capability skip (`not_supported` returned by RPC) for this (nodeId, targetVersion).
    if (activeEntry !== undefined && activeEntry.status === 'not_supported') {
      return
    }

    let priorExhaustedAt: number | undefined
    if (activeEntry !== undefined && activeEntry.status === 'failed') {
      if (activeEntry.exhausted) {
        const probeEligible =
          activeEntry.disconnectedSinceExhausted &&
          activeEntry.exhaustedAt !== undefined &&
          this.#now() - activeEntry.exhaustedAt >= this.#exhaustedProbeCooldownMs
        if (!probeEligible) {
          return
        }
        const remainingDwellMs = connState.connectedAt + this.#reconnectDwellMs - this.#now()
        if (remainingDwellMs > 0) {
          if (activeEntry.timer === undefined) {
            this.#scheduleTimer(activeEntry, remainingDwellMs)
            this.#deps.publishNodeChanged(nodeId)
          }
          return
        }
        if (!this.#deps.isHubReady()) {
          return
        }
        const probeBusyReason = this.#deps.hasUpgradeInFlight(nodeId)
          ? UPGRADE_IN_FLIGHT_REASON
          : this.#deps.describeNodeBusy(nodeId)
        if (probeBusyReason !== undefined) {
          this.#scheduleTimer(activeEntry, this.#busyPollMs)
          return
        }
        activeEntry.disconnectedSinceExhausted = false
        priorExhaustedAt = activeEntry.exhaustedAt
      } else if (!activeEntry.manualRetryPending) {
        // Respect both remaining backoff and reconnect stability dwell (`max(backoffUntil, connectedAt + reconnectDwellMs)`),
        // so waking after a long sleep cannot bypass dwell at 0ms even when `backoffUntil` already elapsed.
        const remainingBackoffMs =
          trigger !== 'timer' && activeEntry.backoffUntil !== undefined
            ? Math.max(0, activeEntry.backoffUntil - this.#now())
            : 0
        const remainingDwellMs = Math.max(0, connState.connectedAt + this.#reconnectDwellMs - this.#now())
        const waitMs = Math.max(remainingBackoffMs, remainingDwellMs)
        if (waitMs > 0) {
          this.#scheduleFailedWait(activeEntry, waitMs)
          return
        }
        activeEntry.backoffUntil = undefined
      }
    }

    // Hub startup/recovery completion gate: hold off until KernelRuntime.start() converges.
    if (!this.#deps.isHubReady()) {
      this.#park(nodeId, targetVersion, WAITING_HUB_READY_REASON)
      return
    }

    // Online stability dwell gate for pending/fresh nodes (skipped on explicit manual retry).
    if (activeEntry?.status !== 'failed' && !activeEntry?.manualRetryPending) {
      const dwellMs =
        (activeEntry?.attempts ?? 0) > 0 || (activeEntry?.transientInterrupts ?? 0) > 0
          ? this.#reconnectDwellMs
          : this.#connectDwellMs
      const remainingDwellMs = connState.connectedAt + dwellMs - this.#now()
      if (remainingDwellMs > 0) {
        this.#park(nodeId, targetVersion, WAITING_STABILITY_REASON, remainingDwellMs)
        return
      }
    }

    // Busy gate: never interrupt an in-flight manual upgrade or Hub-visible active work bound to this node.
    const busyReason = this.#deps.hasUpgradeInFlight(nodeId)
      ? UPGRADE_IN_FLIGHT_REASON
      : this.#deps.describeNodeBusy(nodeId)
    if (busyReason !== undefined) {
      this.#park(nodeId, targetVersion, busyReason, this.#busyPollMs)
      return
    }

    // All gates passed: transition synchronously to `upgrading` before awaiting so concurrent triggers deduplicate.
    const entry = this.#entryOf(nodeId, targetVersion)
    const useForce = entry.manualRetryPending
    entry.manualRetryPending = false
    const connectionGenAtStart = connState.gen
    this.#transition(entry, 'upgrading', `upgrading from ${conn.version} to ${targetVersion}`)
    entry.attempts += 1
    this.#deps.log(
      `[node-auto-upgrade] node=${nodeId} status=upgrading version=${conn.version} target=${targetVersion} attempt=${entry.attempts}${useForce ? ' force=true' : ''}`,
    )
    this.#deps.publishNodeChanged(nodeId)

    const task = this.#executeUpgrade(nodeId, targetVersion, entry, {
      force: useForce,
      connectionGenAtStart,
      priorExhaustedAt,
    })
    this.#inflight.add(task)
    void task.finally(() => {
      this.#inflight.delete(task)
    })
  }

  async #executeUpgrade(
    nodeId: string,
    targetVersion: string,
    entry: InternalEntry,
    context: { force: boolean; connectionGenAtStart: number; priorExhaustedAt?: number },
  ): Promise<void> {
    try {
      await this.#deps.runUpgrade(
        nodeId,
        targetVersion,
        context.force ? { force: true } : undefined,
      )
      if (this.#disposed || this.#entries.get(nodeId) !== entry) return
      this.#drop(nodeId)
      this.#deps.log(
        `[node-auto-upgrade] node=${nodeId} status=succeeded target=${targetVersion} attempts=${entry.attempts}`,
      )
      this.#deps.publishNodeChanged(nodeId)
    } catch (error) {
      if (this.#disposed || this.#entries.get(nodeId) !== entry) return
      if (!this.#deps.hasNode(nodeId)) {
        this.#drop(nodeId)
        return
      }
      const message = error instanceof Error ? error.message : String(error)

      // Terminal capability rejection: no retry timer, no further attempts, silent on global toast bus.
      const terminalStatus = classifyTerminalSkip(error)
      if (terminalStatus !== undefined) {
        this.#transition(entry, terminalStatus, message)
        entry.handshakeUnsupported = false
        this.#deps.log(`[node-auto-upgrade] node=${nodeId} status=${terminalStatus} target=${targetVersion} reason="${message}"`)
        this.#deps.publishNodeChanged(nodeId)
        return
      }

      // Busy (manual upgrade in flight): does not consume an attempt; re-park on the busy poll while online.
      if (isErrorCode(error, 'node_upgrade_busy')) {
        entry.attempts = Math.max(0, entry.attempts - 1)
        if (this.#deps.getOnlineNode(nodeId) === undefined) {
          this.#drop(nodeId)
          this.#deps.publishNodeChanged(nodeId)
          return
        }
        this.#park(nodeId, targetVersion, UPGRADE_IN_FLIGHT_REASON, this.#busyPollMs)
        return
      }

      // Check if the node actually converged while an unconfirmed/late RPC error was settling.
      const latestConn = this.#deps.getOnlineNode(nodeId)
      if (
        latestConn?.version !== undefined &&
        isStrictSemver(latestConn.version) &&
        compareStrictSemver(latestConn.version, targetVersion) >= 0
      ) {
        this.#drop(nodeId)
        this.#deps.log(
          `[node-auto-upgrade] node=${nodeId} status=converged version=${latestConn.version} target=${targetVersion}`,
        )
        this.#deps.publishNodeChanged(nodeId)
        return
      }

      // Node already went offline before the RPC could run: do not consume attempts.
      if (isErrorCode(error, 'node_offline')) {
        entry.attempts = Math.max(0, entry.attempts - 1)
        if (context.priorExhaustedAt !== undefined) {
          this.#transition(entry, 'failed', message)
          entry.exhausted = true
          entry.exhaustedAt = context.priorExhaustedAt
          entry.disconnectedSinceExhausted = latestConn === undefined
          this.#deps.log(`[node-auto-upgrade] node=${nodeId} status=failed exhausted=true reason="${message}"`)
          this.#deps.publishNodeChanged(nodeId)
          return
        }
        if (entry.attempts === 0 && entry.transientInterrupts === 0) {
          this.#drop(nodeId)
          this.#deps.publishNodeChanged(nodeId)
          return
        }
        const resumeBackoffMs = this.#computeBackoffMs(Math.max(1, entry.attempts || entry.transientInterrupts))
        this.#restoreFailedWaiting(entry, message, resumeBackoffMs, latestConn !== undefined)
        this.#deps.log(
          `[node-auto-upgrade] node=${nodeId} status=failed target=${targetVersion} attempt=${entry.attempts}/${this.#maxAttempts} retryMs=${latestConn !== undefined ? resumeBackoffMs : 'after-backoff-on-reconnect'} reason="${message}"`,
        )
        this.#deps.publishNodeChanged(nodeId)
        return
      }

      // Node-local update-blocked.json cooldown rejection: align backoff without consuming an attempt or warning.
      if (isErrorCode(error, 'node_upgrade_cooldown')) {
        entry.attempts = Math.max(0, entry.attempts - 1)
        const cooldownMs = readCooldownRetryAfterMs(error) ?? this.#retryMaxMs
        this.#restoreFailedWaiting(entry, message, cooldownMs, latestConn !== undefined)
        this.#deps.log(
          `[node-auto-upgrade] node=${nodeId} status=failed cooldownMs=${cooldownMs} target=${targetVersion} attempt=${entry.attempts}/${this.#maxAttempts} reason="${message}"`,
        )
        this.#deps.publishNodeChanged(nodeId)
        return
      }

      // Mid-upgrade disconnect or sleep/wake connection replacement: back off without counting toward exhaustion.
      const currentGen = this.#connectionState.get(nodeId)?.gen
      if (latestConn === undefined || currentGen !== context.connectionGenAtStart) {
        entry.attempts = Math.max(0, entry.attempts - 1)
        if (context.priorExhaustedAt !== undefined) {
          this.#transition(entry, 'failed', message)
          entry.exhausted = true
          entry.exhaustedAt = context.priorExhaustedAt
          entry.disconnectedSinceExhausted = latestConn === undefined
          this.#deps.log(
            `[node-auto-upgrade] node=${nodeId} status=failed exhausted=true transient=true target=${targetVersion} reason="${message}"`,
          )
          this.#deps.publishNodeChanged(nodeId)
          return
        }
        entry.transientInterrupts += 1
        const backoffMs = this.#computeBackoffMs(entry.transientInterrupts)
        this.#restoreFailedWaiting(entry, message, backoffMs, latestConn !== undefined)
        this.#deps.log(
          `[node-auto-upgrade] node=${nodeId} status=failed transient=${entry.transientInterrupts} target=${targetVersion} attempt=${entry.attempts}/${this.#maxAttempts} retryMs=${latestConn !== undefined ? backoffMs : 'after-backoff-on-reconnect'} reason="${message}"`,
        )
        this.#deps.publishNodeChanged(nodeId)
        return
      }

      // Continuous-online failure: counts toward maxAttempts and exhausts once reached (one terminal warning).
      entry.transientInterrupts = 0
      if (entry.attempts >= this.#maxAttempts) {
        this.#markExhausted(entry, targetVersion, message, this.#now())
        return
      }

      const backoffMs = this.#computeBackoffMs(entry.attempts)
      this.#restoreFailedWaiting(entry, message, backoffMs, true)
      this.#deps.log(
        `[node-auto-upgrade] node=${nodeId} status=failed target=${targetVersion} attempt=${entry.attempts}/${this.#maxAttempts} retryMs=${Math.max(backoffMs, this.#remainingReconnectDwellMs(nodeId))} reason="${message}"`,
      )
      this.#deps.publishNodeChanged(nodeId)
    }
  }
}
