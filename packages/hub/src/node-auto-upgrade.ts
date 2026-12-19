/**
 * Hub-side automatic node version-follow coordinator (`node-auto-upgrade.ts`).
 * Models per-`(nodeId, targetVersion)` lifecycle as an explicit discriminated-union state machine
 * driven by a single `#evaluate(nodeId, trigger)` reducer.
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

export function resolveAutoUpgradeNodesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env['HELMX_AUTO_UPGRADE_NODES']?.trim().toLowerCase()
  return !raw || !FALSY_ENV_VALUES.has(raw)
}

export interface NodeAutoUpgradeRetryPolicy {
  busyPollMs?: number
  connectDwellMs?: number
  reconnectDwellMs?: number
  retryBaseMs?: number
  retryMaxMs?: number
  maxAttempts?: number
  exhaustedProbeCooldownMs?: number
  now?: () => number
}

interface OnlineNode {
  version?: string
  installMode?: NodeInstallMode
  upgradeSupport?: { readonly upgrade: boolean }
}

export interface NodeAutoUpgradeDeps {
  isEnabled(): boolean
  isHubReady(): boolean
  getTargetVersion(): string
  getOnlineNode(nodeId: string): OnlineNode | undefined
  listOnlineNodeIds(): string[]
  hasNode(nodeId: string): boolean
  hasUpgradeInFlight(nodeId: string): boolean
  describeNodeBusy(nodeId: string): string | undefined
  runUpgrade(nodeId: string, targetVersion: string, options?: { force?: boolean }): Promise<NodeUpgradeResult>
  publishNodeChanged(nodeId: string): void
  publishNotification(payload: { level: 'info' | 'warning' | 'error'; title: LocalizedText; body?: LocalizedText; view?: string }): void
  log(message: string): void
  policy?: NodeAutoUpgradeRetryPolicy
}

type SkipStatus = 'source_skipped' | 'unknown_mode' | 'not_supported'

type UpgradeEligibility = { status: 'invalid_version' } | { status: 'eligible' | 'current' | SkipStatus; version: string }

function upgradeEligibility(node: OnlineNode, targetVersion: string): UpgradeEligibility {
  const { version, installMode, upgradeSupport } = node
  if (!version || !isStrictSemver(version)) return { status: 'invalid_version' }
  if (compareStrictSemver(version, targetVersion) >= 0) return { status: 'current', version }
  if (installMode === 'source') return { status: 'source_skipped', version }
  if (installMode !== 'release') return { status: 'unknown_mode', version }
  if (upgradeSupport?.upgrade === false) return { status: 'not_supported', version }
  return { status: 'eligible', version }
}
type EvalTrigger = 'connect' | 'hub_ready' | 'timer' | 'manual_retry'

interface EntryBase {
  readonly nodeId: string
  readonly targetVersion: string
  attempts: number
  transientInterrupts: number
  updatedAt: number
  reason: string
  timer?: NodeJS.Timeout
  nextRetryAt?: number
}

type NodeUpgradeEntry =
  | (EntryBase & { kind: 'pending'; manualForce: boolean })
  | (EntryBase & { kind: 'upgrading'; notifiedTerminal: boolean })
  | (EntryBase & { kind: 'failed_backoff'; backoffUntil?: number; manualForce: boolean })
  | (EntryBase & { kind: 'failed_exhausted'; exhaustedAt: number; disconnectedSinceExhausted: boolean; notifiedTerminal: boolean })
  | (EntryBase & { kind: 'skip'; status: SkipStatus; handshakeUnsupported: boolean })

const phaseOf = (e: NodeUpgradeEntry): NodeAutoUpgradePhase =>
  e.kind === 'skip' ? e.status : e.kind === 'failed_backoff' || e.kind === 'failed_exhausted' ? 'failed' : e.kind

const posNum = (v: number | undefined, fb: number) => (v !== undefined && Number.isFinite(v) && v > 0 ? v : fb)
const nonNeg = (v: number | undefined, fb: number) => (v !== undefined && Number.isFinite(v) && v >= 0 ? v : fb)
const isCode = (e: unknown, code: string) => e instanceof HelmxError && e.code === code

function readCooldownMs(error: unknown): number | undefined {
  if (!isCode(error, 'node_upgrade_cooldown')) return undefined
  const details = (error as HelmxError).details
  const raw = details && typeof details === 'object' && !Array.isArray(details)
    ? (details as Record<string, unknown>)['retryAfterMs'] : undefined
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
  readonly #entries = new Map<string, NodeUpgradeEntry>()
  readonly #conns = new Map<string, { connectedAt: number }>()
  #disposed = false

  constructor(deps: NodeAutoUpgradeDeps) {
    this.#deps = deps
    const p = deps.policy ?? {}
    this.#busyPollMs = posNum(p.busyPollMs, DEFAULT_AUTO_UPGRADE_BUSY_POLL_MS)
    this.#connectDwellMs = nonNeg(p.connectDwellMs, DEFAULT_AUTO_UPGRADE_CONNECT_DWELL_MS)
    this.#reconnectDwellMs = nonNeg(p.reconnectDwellMs, DEFAULT_AUTO_UPGRADE_RECONNECT_DWELL_MS)
    this.#retryBaseMs = posNum(p.retryBaseMs, DEFAULT_AUTO_UPGRADE_RETRY_BASE_MS)
    this.#retryMaxMs = Math.max(this.#retryBaseMs, posNum(p.retryMaxMs, DEFAULT_AUTO_UPGRADE_RETRY_MAX_MS))
    this.#maxAttempts = p.maxAttempts !== undefined && Number.isInteger(p.maxAttempts) && p.maxAttempts > 0
      ? p.maxAttempts : DEFAULT_AUTO_UPGRADE_MAX_ATTEMPTS
    this.#exhaustedProbeCooldownMs = posNum(p.exhaustedProbeCooldownMs, DEFAULT_AUTO_UPGRADE_EXHAUSTED_PROBE_COOLDOWN_MS)
    this.#now = p.now ?? Date.now
  }

  statusOf(nodeId: string): NodeAutoUpgradeStatus | undefined {
    const e = this.#entries.get(nodeId)
    if (!e) return undefined
    return {
      status: phaseOf(e),
      targetVersion: e.targetVersion,
      attempts: e.attempts,
      updatedAt: e.updatedAt,
      ...(e.nextRetryAt !== undefined ? { nextRetryAt: e.nextRetryAt } : {}),
      ...(e.kind === 'failed_exhausted' ? { exhausted: true } : {}),
      reason: e.reason,
    }
  }

  onNodeOnline(nodeId: string): void {
    if (this.#disposed) return
    this.#conns.set(nodeId, { connectedAt: this.#now() })
    this.#evaluate(nodeId, 'connect')
  }

  onNodeOffline(nodeId: string): void {
    if (this.#disposed) return
    this.#conns.delete(nodeId)
    const e = this.#entries.get(nodeId)
    if (!e || e.kind === 'upgrading') return
    this.#clearTimer(e)
    e.nextRetryAt = undefined
    if (e.kind === 'failed_exhausted') { e.disconnectedSinceExhausted = true; return }
    if (e.kind === 'pending') {
      if (e.attempts === 0 && e.transientInterrupts === 0) this.#entries.delete(nodeId)
      else this.#set(nodeId, { ...e, kind: 'failed_backoff', manualForce: false })
    }
  }

  onNodeRemoved(nodeId: string): void {
    this.#conns.delete(nodeId)
    this.#drop(nodeId)
  }

  onHubReady(): void {
    if (this.#disposed) return
    for (const nodeId of this.#deps.listOnlineNodeIds()) {
      this.#ensureConn(nodeId)
      this.#evaluate(nodeId, 'hub_ready')
    }
  }

  retryNow(nodeId: string): NodeAutoUpgradeStatus {
    const err = (code: string, msg: string, status: number, extra?: Record<string, unknown>) =>
      new HelmxError(code, msg, status, { nodeId, ...extra })
    if (this.#disposed) throw err('hub_closing', 'Hub auto-upgrade coordinator is closing', 503)
    if (nodeId === 'local') throw err('cannot_upgrade_local', 'local runs in-process with Hub; upgrade Hub to upgrade local', 400)
    if (!this.#deps.hasNode(nodeId)) throw err('not_found', `node not found: ${nodeId}`, 404)
    if (!this.#deps.isEnabled()) throw err('auto_upgrade_disabled', 'automatic node upgrades are disabled on this Hub', 409)
    const conn = this.#deps.getOnlineNode(nodeId)
    if (!conn) throw err('node_offline', `node offline: ${nodeId}`, 409)
    if (!this.#deps.isHubReady()) throw err('hub_starting', 'Hub is still starting (recovery in progress); retry shortly', 503)

    let targetVersion: string
    try { targetVersion = this.#deps.getTargetVersion() } catch (error) {
      if (error instanceof HelmxError) throw error
      throw err('version_unavailable', `Hub target version unavailable: ${error instanceof Error ? error.message : String(error)}`, 500)
    }
    const eligibility = upgradeEligibility(conn, targetVersion)
    if (eligibility.status === 'invalid_version') {
      throw err('node_auto_upgrade_not_eligible', `node ${nodeId} version is missing or not strict SemVer`, 409, { version: conn.version })
    }
    if (eligibility.status === 'current') {
      if (this.#drop(nodeId)) this.#deps.publishNodeChanged(nodeId)
      throw err('node_already_up_to_date', `node ${nodeId} (${conn.version}) is already up to date with Hub ${targetVersion}`, 409, { version: conn.version, targetVersion })
    }
    if (eligibility.status === 'source_skipped') {
      throw err('node_upgrade_source_mode', `node ${nodeId} runs in source/link mode (source_mode); update the source repository and restart helmx-node manually`, 501, { installMode: 'source' })
    }
    if (eligibility.status === 'unknown_mode') {
      throw err('node_auto_upgrade_not_eligible', `node ${nodeId} has installMode=${String(conn.installMode ?? 'unknown')}; manual upgrade is required once`, 409, { installMode: conn.installMode })
    }
    if (eligibility.status === 'not_supported') {
      throw err('node_upgrade_not_supported', `node ${nodeId} does not support upgrades (outdated @helmx/node)`, 501)
    }
    const existing = this.#entries.get(nodeId)
    if (existing && existing.targetVersion !== targetVersion) this.#drop(nodeId)
    const cur = this.#entries.get(nodeId)
    if (cur?.kind === 'skip' && cur.status === 'not_supported') throw err('node_upgrade_not_supported', cur.reason, 501)
    if (cur?.kind === 'upgrading' || this.#deps.hasUpgradeInFlight(nodeId)) {
      throw err('node_upgrade_busy', `node ${nodeId} already has an upgrade in progress`, 409)
    }

    this.#ensureConn(nodeId)
    this.#drop(nodeId)
    this.#set(nodeId, { kind: 'pending', nodeId, targetVersion, attempts: 0, transientInterrupts: 0, updatedAt: this.#now(), reason: '', manualForce: true })
    this.#evaluate(nodeId, 'manual_retry')
    const status = this.statusOf(nodeId)
    if (!status) throw err('node_auto_upgrade_not_eligible', `node ${nodeId} could not enter auto-upgrade`, 409)
    return status
  }

  dispose(): void {
    this.#disposed = true
    for (const e of this.#entries.values()) this.#clearTimer(e)
    this.#entries.clear()
    this.#conns.clear()
  }

  #ensureConn(nodeId: string) {
    let c = this.#conns.get(nodeId)
    if (!c) { c = { connectedAt: this.#now() }; this.#conns.set(nodeId, c) }
    return c
  }

  #backoffMs(count: number): number {
    return Math.min(this.#retryMaxMs, this.#retryBaseMs * Math.pow(5, Math.min(Math.max(0, count - 1), 10)))
  }

  #remainingDwell(nodeId: string, dwellMs: number): number {
    const c = this.#conns.get(nodeId)
    return c ? Math.max(0, c.connectedAt + dwellMs - this.#now()) : 0
  }

  #clearTimer(e: NodeUpgradeEntry): void {
    if (e.timer !== undefined) { clearTimeout(e.timer); e.timer = undefined }
  }

  #set<T extends NodeUpgradeEntry>(nodeId: string, next: T): T {
    const prev = this.#entries.get(nodeId)
    if (prev && prev !== next) this.#clearTimer(prev)
    this.#entries.set(nodeId, next)
    return next
  }

  #drop(nodeId: string): boolean {
    const e = this.#entries.get(nodeId)
    if (!e) return false
    this.#clearTimer(e)
    this.#entries.delete(nodeId)
    return true
  }

  #emit(nodeId: string, detail: string): void {
    this.#deps.log(`[node-auto-upgrade] node=${nodeId} ${detail}`)
    this.#deps.publishNodeChanged(nodeId)
  }

  #armTimer(e: NodeUpgradeEntry, delayMs: number): void {
    this.#clearTimer(e)
    if (this.#disposed) return
    const bounded = Math.max(1, Math.floor(delayMs))
    e.nextRetryAt = this.#now() + bounded
    const timer = setTimeout(() => {
      if (e.timer === timer) e.timer = undefined
      if (!this.#disposed) this.#evaluate(e.nodeId, 'timer')
    }, bounded)
    timer.unref?.()
    e.timer = timer
  }

  #park(nodeId: string, targetVersion: string, reason: string, pollMs?: number): void {
    const prev = this.#entries.get(nodeId)
    const changed = !prev || prev.kind !== 'pending' || prev.reason !== reason
    const manualForce = !!prev && (prev.kind === 'pending' || prev.kind === 'failed_backoff') && prev.manualForce
    const next = this.#set(nodeId, {
      kind: 'pending', nodeId, targetVersion, attempts: prev?.attempts ?? 0,
      transientInterrupts: prev?.transientInterrupts ?? 0, updatedAt: this.#now(), reason, manualForce,
    })
    if (pollMs !== undefined) this.#armTimer(next, pollMs)
    if (changed) this.#emit(nodeId, `status=pending target=${targetVersion}${pollMs !== undefined ? ` retryMs=${pollMs}` : ''} reason="${reason}"`)
  }

  #recordSkip(nodeId: string, targetVersion: string, version: string, status: SkipStatus, reason: string, handshakeUnsupported = false): void {
    const prev = this.#entries.get(nodeId)
    const same = prev?.kind === 'skip' && prev.status === status
    this.#set(nodeId, {
      kind: 'skip', nodeId, targetVersion, status, handshakeUnsupported,
      attempts: same ? prev.attempts : 0, transientInterrupts: same ? prev.transientInterrupts : 0,
      updatedAt: this.#now(), reason,
    })
    if (!same || prev.reason !== reason) this.#emit(nodeId, `status=${status} version=${version} target=${targetVersion}`)
  }

  #toBackoff(prev: EntryBase, reason: string, backoffMs: number, online: boolean, logExtra = ''): void {
    const next = this.#set(prev.nodeId, {
      kind: 'failed_backoff', nodeId: prev.nodeId, targetVersion: prev.targetVersion,
      attempts: prev.attempts, transientInterrupts: prev.transientInterrupts,
      updatedAt: this.#now(), reason, backoffUntil: this.#now() + backoffMs, manualForce: false,
    })
    const retry = online ? Math.max(backoffMs, this.#remainingDwell(prev.nodeId, this.#reconnectDwellMs)) : 'after-backoff-on-reconnect'
    if (typeof retry === 'number') this.#armTimer(next, retry)
    this.#emit(prev.nodeId, `status=failed ${logExtra}target=${prev.targetVersion} attempt=${prev.attempts}/${this.#maxAttempts} retryMs=${retry} reason="${reason}"`)
  }

  #toExhausted(prev: EntryBase, reason: string, exhaustedAt: number, opts: { disconnected: boolean; notified: boolean; notifyNow: boolean; logDetail: string }): void {
    const next = this.#set(prev.nodeId, {
      kind: 'failed_exhausted', nodeId: prev.nodeId, targetVersion: prev.targetVersion,
      attempts: prev.attempts, transientInterrupts: prev.transientInterrupts,
      updatedAt: this.#now(), reason, exhaustedAt, disconnectedSinceExhausted: opts.disconnected, notifiedTerminal: opts.notified,
    })
    this.#emit(prev.nodeId, opts.logDetail)
    if (opts.notifyNow && !next.notifiedTerminal) {
      next.notifiedTerminal = true
      const v = prev.targetVersion.replace(/^v/i, '')
      this.#deps.publishNotification({
        level: 'warning',
        title: { en: `Auto-upgrade failed for node ${prev.nodeId}`, 'zh-CN': `节点 ${prev.nodeId} 自动升级失败` },
        body: {
          en: `Stopped after ${prev.attempts} failed attempts to upgrade to v${v}. Open node details to inspect diagnostics or run a manual upgrade.`,
          'zh-CN': `自动升级至 v${v} 连续失败 ${prev.attempts} 次，已停止自动重试；点击查看节点诊断详情或手动升级。`,
        },
        view: `nodes:${prev.nodeId}`,
      })
    }
  }

  #evaluate(nodeId: string, trigger: EvalTrigger): void {
    if (this.#disposed) return
    if (!this.#deps.isEnabled()) {
      const e = this.#entries.get(nodeId)
      if (e && e.kind !== 'upgrading') this.#clearTimer(e)
      return
    }
    const conn = this.#deps.getOnlineNode(nodeId)
    if (!conn) return
    const connState = this.#ensureConn(nodeId)

    let targetVersion: string
    try { targetVersion = this.#deps.getTargetVersion() } catch (error) {
      this.#deps.log(`[node-auto-upgrade] node=${nodeId} skipped: hub version unavailable (${error instanceof Error ? error.message : String(error)})`)
      return
    }

    const existing = this.#entries.get(nodeId)
    if (existing?.kind === 'upgrading') return
    if (existing && existing.targetVersion !== targetVersion) this.#drop(nodeId)

    const eligibility = upgradeEligibility(conn, targetVersion)
    if (eligibility.status === 'invalid_version') {
      if (this.#drop(nodeId)) this.#deps.publishNodeChanged(nodeId)
      return
    }
    const { version } = eligibility
    if (eligibility.status === 'current') {
      if (this.#drop(nodeId)) this.#emit(nodeId, `status=converged version=${version} target=${targetVersion}`)
      return
    }
    if (eligibility.status === 'source_skipped') {
      return this.#recordSkip(nodeId, targetVersion, version, 'source_skipped',
        `source_mode: node ${nodeId} (${version}) runs in source/link mode (Hub ${targetVersion}); update source checkout and restart helmx-node manually`)
    }
    if (eligibility.status === 'unknown_mode') {
      const detail = conn.installMode === undefined ? 'did not report installMode' : `reported unknown installMode (${String(conn.installMode)})`
      return this.#recordSkip(nodeId, targetVersion, version, 'unknown_mode',
        `unknown_mode: legacy node ${nodeId} (${version}) ${detail} (Hub ${targetVersion}); auto-upgrade skipped — restart or upgrade helmx-node manually once`)
    }
    if (eligibility.status === 'not_supported') {
      return this.#recordSkip(nodeId, targetVersion, version, 'not_supported',
        `node ${nodeId} does not support upgrades (outdated @helmx/node)`, true)
    }

    const cur = this.#entries.get(nodeId)
    if (cur?.kind === 'skip') {
      if (cur.status === 'not_supported' && !cur.handshakeUnsupported) return
      this.#drop(nodeId)
    }
    const active = this.#entries.get(nodeId)
    const manualForce = !!active && (active.kind === 'pending' || active.kind === 'failed_backoff') && active.manualForce

    let priorExhaustedAt: number | undefined
    let notifiedTerminal = false
    if (active?.kind === 'failed_exhausted') {
      if (!active.disconnectedSinceExhausted || this.#now() - active.exhaustedAt < this.#exhaustedProbeCooldownMs) return
      const dwell = this.#remainingDwell(nodeId, this.#reconnectDwellMs)
      if (dwell > 0) {
        if (!active.timer) { this.#armTimer(active, dwell); this.#deps.publishNodeChanged(nodeId) }
        return
      }
      if (!this.#deps.isHubReady()) return
      if (this.#deps.hasUpgradeInFlight(nodeId) || this.#deps.describeNodeBusy(nodeId) !== undefined) {
        this.#armTimer(active, this.#busyPollMs)
        return
      }
      active.disconnectedSinceExhausted = false
      priorExhaustedAt = active.exhaustedAt
      notifiedTerminal = active.notifiedTerminal
    } else if (active?.kind === 'failed_backoff' && !manualForce) {
      const remBackoff = trigger !== 'timer' && active.backoffUntil !== undefined ? Math.max(0, active.backoffUntil - this.#now()) : 0
      const waitMs = Math.max(remBackoff, this.#remainingDwell(nodeId, this.#reconnectDwellMs))
      if (waitMs > 0) {
        if (!active.timer || active.nextRetryAt === undefined || active.nextRetryAt < this.#now() + Math.max(1, Math.floor(waitMs))) {
          this.#armTimer(active, waitMs)
          this.#deps.publishNodeChanged(nodeId)
        }
        return
      }
      active.backoffUntil = undefined
    }

    if (!this.#deps.isHubReady()) return this.#park(nodeId, targetVersion, WAITING_HUB_READY_REASON)
    if (active?.kind !== 'failed_backoff' && active?.kind !== 'failed_exhausted' && !manualForce) {
      const dwellMs = (active?.attempts ?? 0) > 0 || (active?.transientInterrupts ?? 0) > 0 ? this.#reconnectDwellMs : this.#connectDwellMs
      const rem = this.#remainingDwell(nodeId, dwellMs)
      if (rem > 0) return this.#park(nodeId, targetVersion, WAITING_STABILITY_REASON, rem)
    }

    const busyReason = this.#deps.hasUpgradeInFlight(nodeId) ? UPGRADE_IN_FLIGHT_REASON : this.#deps.describeNodeBusy(nodeId)
    if (busyReason !== undefined) return this.#park(nodeId, targetVersion, busyReason, this.#busyPollMs)

    const attempts = (active?.attempts ?? 0) + 1
    const upgrading = this.#set(nodeId, {
      kind: 'upgrading', nodeId, targetVersion, attempts, transientInterrupts: active?.transientInterrupts ?? 0,
      updatedAt: this.#now(), reason: `upgrading from ${version} to ${targetVersion}`, notifiedTerminal,
    })
    this.#emit(nodeId, `status=upgrading version=${version} target=${targetVersion} attempt=${attempts}${manualForce ? ' force=true' : ''}`)

    void this.#executeUpgrade(upgrading, { force: manualForce, connection: connState, priorExhaustedAt }).catch((error) => {
      this.#deps.log(`[node-auto-upgrade] node=${nodeId} failed to record upgrade result: ${error instanceof Error ? error.message : String(error)}`)
    })
  }

  async #executeUpgrade(
    entry: Extract<NodeUpgradeEntry, { kind: 'upgrading' }>,
    ctx: { force: boolean; connection: { connectedAt: number }; priorExhaustedAt?: number },
  ): Promise<void> {
    const { nodeId, targetVersion } = entry
    try {
      await this.#deps.runUpgrade(nodeId, targetVersion, ctx.force ? { force: true } : undefined)
      if (this.#disposed || this.#entries.get(nodeId) !== entry) return
      this.#drop(nodeId)
      this.#emit(nodeId, `status=succeeded target=${targetVersion} attempts=${entry.attempts}`)
    } catch (error) {
      if (this.#disposed || this.#entries.get(nodeId) !== entry) return
      if (!this.#deps.hasNode(nodeId)) { this.#drop(nodeId); return }
      const message = error instanceof Error ? error.message : String(error)

      if (isCode(error, 'node_upgrade_source_mode') || isCode(error, 'node_upgrade_not_supported')) {
        const status: SkipStatus = isCode(error, 'node_upgrade_source_mode') ? 'source_skipped' : 'not_supported'
        this.#set(nodeId, {
          kind: 'skip', nodeId, targetVersion, status, handshakeUnsupported: false,
          attempts: entry.attempts, transientInterrupts: entry.transientInterrupts, updatedAt: this.#now(), reason: message,
        })
        return this.#emit(nodeId, `status=${status} target=${targetVersion} reason="${message}"`)
      }

      if (isCode(error, 'node_upgrade_busy')) {
        entry.attempts = Math.max(0, entry.attempts - 1)
        if (!this.#deps.getOnlineNode(nodeId)) { this.#drop(nodeId); this.#deps.publishNodeChanged(nodeId); return }
        return this.#park(nodeId, targetVersion, UPGRADE_IN_FLIGHT_REASON, this.#busyPollMs)
      }

      const latestConn = this.#deps.getOnlineNode(nodeId)
      if (latestConn?.version && isStrictSemver(latestConn.version) && compareStrictSemver(latestConn.version, targetVersion) >= 0) {
        this.#drop(nodeId)
        return this.#emit(nodeId, `status=converged version=${latestConn.version} target=${targetVersion}`)
      }

      const offlineErr = isCode(error, 'node_offline')
      const cooldownErr = isCode(error, 'node_upgrade_cooldown')
      const disconnected = !latestConn || this.#conns.get(nodeId) !== ctx.connection
      if (offlineErr || cooldownErr || disconnected) {
        entry.attempts = Math.max(0, entry.attempts - 1)
        if (cooldownErr) {
          const cd = readCooldownMs(error) ?? this.#retryMaxMs
          return this.#toBackoff(entry, message, cd, latestConn !== undefined, `cooldownMs=${cd} `)
        }
        if (ctx.priorExhaustedAt !== undefined) {
          const extra = offlineErr ? '' : `transient=true target=${targetVersion} `
          return this.#toExhausted(entry, message, ctx.priorExhaustedAt, {
            disconnected: !latestConn, notified: entry.notifiedTerminal, notifyNow: false,
            logDetail: `status=failed exhausted=true ${extra}reason="${message}"`,
          })
        }
        if (offlineErr) {
          if (entry.attempts === 0 && entry.transientInterrupts === 0) { this.#drop(nodeId); this.#deps.publishNodeChanged(nodeId); return }
          return this.#toBackoff(entry, message, this.#backoffMs(Math.max(1, entry.attempts || entry.transientInterrupts)), latestConn !== undefined)
        }
        entry.transientInterrupts += 1
        return this.#toBackoff(entry, message, this.#backoffMs(entry.transientInterrupts), latestConn !== undefined, `transient=${entry.transientInterrupts} `)
      }

      entry.transientInterrupts = 0
      if (entry.attempts >= this.#maxAttempts) {
        return this.#toExhausted(entry, message, this.#now(), {
          disconnected: false, notified: entry.notifiedTerminal, notifyNow: true,
          logDetail: `status=failed exhausted=true target=${targetVersion} attempt=${entry.attempts}/${this.#maxAttempts} reason="${message}"`,
        })
      }
      this.#toBackoff(entry, message, this.#backoffMs(entry.attempts), true)
    }
  }
}
