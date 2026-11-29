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
 * - **B. Startup & busy gating**:
 *   1. Never upgrades before `isHubReady()` (`KernelRuntime.started`, set after node-join grace,
 *      `pluginHost.start()`, conversation alignment, `harness.resume()`, and `pluginHost.reconcile()`).
 *      Eligible nodes connecting earlier park in `pending` and wake on `onHubReady()`.
 *   2. Before triggering `upgradeNode`, queries `describeNodeBusy(nodeId)` synchronously.
 *      Explicit boundary: covers Hub-tracked conversations bound to the node (active runs,
 *      queued inbox, compactions, settling `turn_settled` hooks), active/pending passthrough
 *      tunnels, active foreground port-forwarding sessions, and in-flight Hub-initiated remote
 *      execs. Does NOT inspect external processes outside Hub; a narrow TOCTOU window after the
 *      Hub check is guarded by the node daemon's own `setDraining(true)` + exec/tunnel drain loop.
 *      Busy nodes stay in `pending` and re-check via a bounded unref'd timer (`busyPollMs`) rather
 *      than wiring a cross-subsystem idle event bus across every workload primitive.
 * - **C. State per `(nodeId, targetVersion)` + bounded backoff retry + dedupe**:
 *   Replaces the old permanent `#autoUpgradeAttempted` blacklist. Recoverable failures (network,
 *   npm publish propagation lag, transient offline, unconfirmed restart) record `failed` and retry
 *   with capped exponential backoff up to `maxAttempts` (default 3) for each `(nodeId, targetVersion)`
 *   pair. Backoff (`backoffUntil`) is preserved across offline/reconnect cycles (offline clears the
 *   timer; reconnect resumes any remaining backoff or retries immediately once expired). Terminal
 *   capabilities (`source_mode`, `unknown_mode`, `not_supported`) are skipped terminally for the
 *   `(nodeId, targetVersion)` pair (a `source_skipped` or `unknown_mode` node that later reconnects
 *   as `release` clears the skip). Concurrent triggers while `upgrading` are strictly deduplicated.
 *   Upgrade rejections are classified by the explicit `HelmxError.code` that `kernel.nodes.upgradeNode`
 *   emits (`node_upgrade_source_mode` / `node_upgrade_not_supported` are terminal skips,
 *   `node_upgrade_busy` re-parks without consuming an attempt, everything else is recoverable);
 *   `details` payloads are diagnostics only and never drive state.
 *   Every phase change goes through `#transition` / `#drop`: the armed timer, backoff window and
 *   exhaustion flag belong to the previous phase and are reset, so `NodeInfo.autoUpgrade` never
 *   shows a stale `nextRetryAt` for the new phase. Within one entry at most one terminal notice is
 *   emitted (`notifiedTerminal`), always after the new state has been logged and published.
 * - **D. Observability**:
 *   Every state transition (`pending` / `upgrading` / `failed` / `source_skipped` / `unknown_mode`
 *   / `not_supported` / cleared on convergence) updates `statusOf(nodeId)` (projected onto
 *   `NodeInfo.autoUpgrade`), publishes `node.changed`, and logs a diagnostic line. Terminal skips
 *   emit one `info` notification; recoverable failures stay silent during retries and emit a single
 *   `warning` notification (deep-linking to `nodes:<nodeId>`) only once retries are exhausted.
 */
import {
  compareStrictSemver,
  HelmxError,
  isStrictSemver,
  type NodeAutoUpgradePhase,
  type NodeAutoUpgradeStatus,
  type NodeInstallMode,
  type NodeUpgradeResult,
} from '@helmx/protocol'

export const DEFAULT_AUTO_UPGRADE_BUSY_POLL_MS = 5_000
export const DEFAULT_AUTO_UPGRADE_RETRY_BASE_MS = 30_000
export const DEFAULT_AUTO_UPGRADE_RETRY_MAX_MS = 15 * 60_000
export const DEFAULT_AUTO_UPGRADE_MAX_ATTEMPTS = 3

const FALSY_ENV_VALUES = new Set(['0', 'false', 'off', 'no'])
const UPGRADE_IN_FLIGHT_REASON = 'another upgrade is already in progress for this node'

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
  /** Base exponential backoff delay after a recoverable failure (default 30_000ms). */
  retryBaseMs?: number
  /** Maximum exponential backoff cap (default 15 minutes). */
  retryMaxMs?: number
  /** Maximum automatic upgrade attempts per `(nodeId, targetVersion)` before stopping automatic retries (default 3). */
  maxAttempts?: number
  /** Clock override for deterministic tests (default `Date.now`). */
  now?: () => number
}

export interface NodeAutoUpgradeDeps {
  isEnabled(): boolean
  isHubReady(): boolean
  getTargetVersion(): string
  getOnlineNode(nodeId: string): { version?: string; installMode?: NodeInstallMode } | undefined
  listOnlineNodeIds(): string[]
  hasNode(nodeId: string): boolean
  hasUpgradeInFlight(nodeId: string): boolean
  describeNodeBusy(nodeId: string): string | undefined
  /**
   * Rejects with the `HelmxError` codes emitted by `kernel.nodes.upgradeNode`; the coordinator
   * classifies the outcome by `code` only (see policy C above).
   */
  runUpgrade(nodeId: string, targetVersion: string): Promise<NodeUpgradeResult>
  publishNodeChanged(nodeId: string): void
  publishNotification(payload: { level: 'info' | 'warning' | 'error'; title: string; body?: string; view?: string }): void
  log(message: string): void
  policy?: NodeAutoUpgradeRetryPolicy
}

interface InternalEntry {
  nodeId: string
  targetVersion: string
  status: NodeAutoUpgradePhase
  attempts: number
  updatedAt: number
  nextRetryAt?: number
  backoffUntil?: number
  exhausted: boolean
  reason?: string
  notifiedTerminal: boolean
  timer?: NodeJS.Timeout
}

type EvalTrigger = 'connect' | 'hub_ready' | 'timer'

/** Terminal capability skip derived from an upgrade rejection (keyed on the explicit `HelmxError.code`). */
interface TerminalSkip {
  status: 'source_skipped' | 'not_supported'
  level: 'info' | 'warning'
  title: string
}

/** `undefined` means the rejection is not a terminal skip (busy or recoverable failure). */
function classifyTerminalSkip(error: unknown, nodeId: string): TerminalSkip | undefined {
  if (!(error instanceof HelmxError)) return undefined
  if (error.code === 'node_upgrade_source_mode') {
    return { status: 'source_skipped', level: 'info', title: `Auto-upgrade skipped for source node ${nodeId}` }
  }
  if (error.code === 'node_upgrade_not_supported') {
    return { status: 'not_supported', level: 'warning', title: `Auto-upgrade not supported on node ${nodeId}` }
  }
  return undefined
}

function isBusyUpgradeError(error: unknown): boolean {
  return error instanceof HelmxError && error.code === 'node_upgrade_busy'
}

export class NodeAutoUpgradeCoordinator {
  readonly #deps: NodeAutoUpgradeDeps
  readonly #busyPollMs: number
  readonly #retryBaseMs: number
  readonly #retryMaxMs: number
  readonly #maxAttempts: number
  readonly #now: () => number
  readonly #entries = new Map<string, InternalEntry>()
  readonly #inflight = new Set<Promise<void>>()
  #disposed = false

  constructor(deps: NodeAutoUpgradeDeps) {
    this.#deps = deps
    const policy = deps.policy ?? {}
    this.#busyPollMs =
      policy.busyPollMs !== undefined && Number.isFinite(policy.busyPollMs) && policy.busyPollMs > 0
        ? policy.busyPollMs
        : DEFAULT_AUTO_UPGRADE_BUSY_POLL_MS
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
    this.#evaluate(nodeId, 'connect')
  }

  /** Called when a BYOM node disconnects. */
  onNodeOffline(nodeId: string): void {
    if (this.#disposed) return
    const entry = this.#entries.get(nodeId)
    if (entry === undefined) return
    // Active upgrade expects the old socket to drop as the replacement candidate takes over.
    if (entry.status === 'upgrading') return
    this.#clearTimer(entry)
    entry.nextRetryAt = undefined
    if (entry.status === 'pending') {
      this.#entries.delete(nodeId)
      return
    }
  }

  /** Called when a node is removed from the Hub token registry. */
  onNodeRemoved(nodeId: string): void {
    this.#drop(nodeId)
  }

  /** Called once `KernelRuntime.start()` completes startup recovery, scheduler resume, and plugin reconcile. */
  onHubReady(): void {
    if (this.#disposed) return
    for (const nodeId of this.#deps.listOnlineNodeIds()) {
      this.#evaluate(nodeId, 'hub_ready')
    }
  }

  /** Dispose coordinator: cancel all pending retry/poll timers and suppress late callbacks. */
  dispose(): void {
    this.#disposed = true
    for (const entry of this.#entries.values()) {
      this.#clearTimer(entry)
    }
    this.#entries.clear()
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
        updatedAt: this.#now(),
        exhausted: false,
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
  }

  /** Emit the terminal notice for this entry at most once; must be called after the state is logged and published. */
  #notifyTerminal(entry: InternalEntry, level: 'info' | 'warning', title: string, body: string): void {
    if (entry.notifiedTerminal) return
    entry.notifiedTerminal = true
    this.#deps.publishNotification({ level, title, body, view: `nodes:${entry.nodeId}` })
  }

  /**
   * Hold the node in `pending` behind a gate (Hub startup or busy work), re-checking on a bounded timer
   * when `pollMs` is given. Only a real change of gate outcome is logged and published: re-evaluations
   * landing on the same pending reason must not spam `node.changed`.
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
   * Record a terminal mode skip for the current connection (`source_skipped` / `unknown_mode`): an entry
   * already in the same skip is refreshed in place (so its one-time info notice is not repeated), while
   * any other phase is replaced by a fresh entry so attempts and the terminal notice restart.
   */
  #recordModeSkip(
    nodeId: string,
    targetVersion: string,
    version: string,
    skip: { status: 'source_skipped' | 'unknown_mode'; reason: string; notificationTitle: string },
  ): void {
    const current = this.#entries.get(nodeId)
    const sameSkip = current?.status === skip.status
    if (current !== undefined && !sameSkip) this.#drop(nodeId)
    const entry = this.#entryOf(nodeId, targetVersion)
    const changed = !sameSkip || entry.reason !== skip.reason
    this.#transition(entry, skip.status, skip.reason)
    if (changed) {
      this.#deps.log(`[node-auto-upgrade] node=${nodeId} status=${skip.status} version=${version} target=${targetVersion}`)
      this.#deps.publishNodeChanged(nodeId)
    }
    this.#notifyTerminal(entry, 'info', skip.notificationTitle, skip.reason)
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
      this.#recordModeSkip(nodeId, targetVersion, conn.version, {
        status: 'source_skipped',
        reason: `source_mode: node ${nodeId} (${conn.version}) runs in source/link mode (Hub ${targetVersion}); update source checkout and restart helmx-node manually`,
        notificationTitle: `Auto-upgrade skipped for source node ${nodeId}`,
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
      this.#recordModeSkip(nodeId, targetVersion, conn.version, {
        status: 'unknown_mode',
        reason: `unknown_mode: legacy node ${nodeId} (${conn.version}) ${modeDetail} (Hub ${targetVersion}); auto-upgrade skipped — restart or upgrade helmx-node manually once`,
        notificationTitle: `Auto-upgrade skipped for legacy node ${nodeId}`,
      })
      return
    }

    // If a node previously skipped as `source_skipped` or `unknown_mode` reconnects as `release`, clear the old skip.
    const skipped = this.#entries.get(nodeId)
    if (skipped !== undefined && (skipped.status === 'source_skipped' || skipped.status === 'unknown_mode')) {
      this.#drop(nodeId)
    }
    const activeEntry = this.#entries.get(nodeId)

    // Terminal capability skip (`not_supported`) for this (nodeId, targetVersion).
    if (activeEntry !== undefined && activeEntry.status === 'not_supported') {
      return
    }

    // Respect bounded retries and backoff window for recoverable failures across offline/reconnect cycles.
    if (activeEntry !== undefined && activeEntry.status === 'failed') {
      if (activeEntry.exhausted) {
        return
      }
      if (trigger !== 'timer' && activeEntry.backoffUntil !== undefined) {
        const remainingMs = activeEntry.backoffUntil - this.#now()
        if (remainingMs > 0) {
          if (activeEntry.timer === undefined) {
            this.#scheduleTimer(activeEntry, remainingMs)
            this.#deps.publishNodeChanged(nodeId)
          }
          return
        }
        activeEntry.backoffUntil = undefined
      } else if (trigger === 'timer') {
        activeEntry.backoffUntil = undefined
      }
    }

    // Hub startup/recovery completion gate: hold off until KernelRuntime.start() converges.
    if (!this.#deps.isHubReady()) {
      this.#park(nodeId, targetVersion, 'waiting for Hub startup and recovery to complete')
      return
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
    this.#transition(entry, 'upgrading', `upgrading from ${conn.version} to ${targetVersion}`)
    entry.attempts += 1
    this.#deps.log(
      `[node-auto-upgrade] node=${nodeId} status=upgrading version=${conn.version} target=${targetVersion} attempt=${entry.attempts}`,
    )
    this.#deps.publishNodeChanged(nodeId)

    const task = this.#executeUpgrade(nodeId, targetVersion, entry)
    this.#inflight.add(task)
    void task.finally(() => {
      this.#inflight.delete(task)
    })
  }

  async #executeUpgrade(nodeId: string, targetVersion: string, entry: InternalEntry): Promise<void> {
    try {
      await this.#deps.runUpgrade(nodeId, targetVersion)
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

      // Terminal capability rejection: no retry timer, no further attempts for this (nodeId, targetVersion).
      const terminal = classifyTerminalSkip(error, nodeId)
      if (terminal !== undefined) {
        this.#transition(entry, terminal.status, message)
        this.#deps.log(`[node-auto-upgrade] node=${nodeId} status=${terminal.status} target=${targetVersion} reason="${message}"`)
        this.#deps.publishNodeChanged(nodeId)
        this.#notifyTerminal(entry, terminal.level, terminal.title, message)
        return
      }

      // Busy (manual upgrade in flight): does not consume an attempt; re-park on the busy poll while online.
      if (isBusyUpgradeError(error)) {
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

      // Recoverable failure: bounded exponential backoff while online (preserved across disconnects);
      // notify once only when all automatic retries are exhausted.
      this.#transition(entry, 'failed', message)
      if (entry.attempts >= this.#maxAttempts) {
        entry.exhausted = true
        this.#deps.log(
          `[node-auto-upgrade] node=${nodeId} status=failed exhausted=true target=${targetVersion} attempt=${entry.attempts}/${this.#maxAttempts} reason="${message}"`,
        )
        this.#deps.publishNodeChanged(nodeId)
        this.#notifyTerminal(
          entry,
          'warning',
          `Auto-upgrade failed for node ${nodeId}`,
          `${message} (stopped after ${entry.attempts} attempts; check the node environment or run a manual upgrade)`,
        )
        return
      }

      const backoffMs = Math.min(this.#retryMaxMs, this.#retryBaseMs * Math.pow(2, Math.min(entry.attempts - 1, 10)))
      entry.backoffUntil = this.#now() + backoffMs
      if (latestConn !== undefined) this.#scheduleTimer(entry, backoffMs)
      this.#deps.log(
        `[node-auto-upgrade] node=${nodeId} status=failed target=${targetVersion} attempt=${entry.attempts}/${this.#maxAttempts} retryMs=${latestConn !== undefined ? backoffMs : 'after-backoff-on-reconnect'} reason="${message}"`,
      )
      this.#deps.publishNodeChanged(nodeId)
    }
  }
}
