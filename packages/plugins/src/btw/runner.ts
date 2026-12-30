/**
 * Stateful lifecycle & runner orchestration for `builtin:btw`:
 * - Resolves `#btw` targets back to their original parent conversation to prevent nested chains;
 * - Replaces any prior managed `#btw` on the parent before forking/creating;
 * - Inherits active read-only action guards (e.g. `builtin:plan`) across all turns;
 * - Unifies destroy / detach / stopAll teardown paths, supports idle TTL reaping, `keep`, `dismiss`, and `join`.
 */
import { createKeyedMutex } from '@helmx/env-io'
import { randomUUID } from 'node:crypto'
import {
  pickDefinedFields,
  CONVERSATION_ACTION_GUARD_CAPABILITY_ID, INTERACTION_TOOLS_CAPABILITY_ID, HelmxError, isPluginSummaryActive, isProfileOwnerActive, MODEL_THINKING_LEVELS,
  type ConversationActionGuardCapability, type ConversationToolPolicy, type ConversationEntry, type ConversationSummary,
  type HelmxPluginContext, type PluginActionContext, type PluginKvHandle, type PluginSessionDocHandle, type TurnOutcome,
} from '@helmx/protocol'
import { agentTurnModel, isUnsupportedOperation } from '../conversation-guards.js'
import { guard } from '../collaboration/access.js'
import { canAccess } from '../resource-access.js'
import { sameScope } from '../collaboration/contracts.js'
import { readDraftFiles, saveDraftFiles } from '../draft-input.js'
import { COLLABORATION_TOOL_CAPABILITY_IDS, collectCapabilityToolNames, PROJECT_CONTEXT_CAPABILITY_ID, type ProjectContextCapability } from '../contracts.js'
import {
  asConversationEntryEvent, asDeletedConversationId, errorMessageOf,
  getConversationOrUndefined, ignoreConversationNotFound, isConversationNotFoundError,
  listAllKvEntries, reportPluginError,
} from '../shared-helpers.js'
import {
  BTW_ACTION_ASK, BTW_JOIN_REPORT_RENDERER, BTW_MAX_ERROR_CHARS, BTW_MAX_JOIN_TURNS, BTW_MAX_NOTE_CHARS, BTW_PLUGIN_ID,
  BTW_READ_ONLY_TOOLS, BTW_TAG, formatBtwTempTitle, normalizeBtwIdleTtlMs, normalizeBtwModel,
  normalizeBtwTimeoutMs, parseBtwAskQuery, resolvePromotedBtwTitle,
  type BtwAskInput, type BtwAskResult, type BtwDismissOutput, type BtwJoinInput, type BtwJoinOutput,
  type BtwKeepOutput, type BtwKvRecord, type BtwPluginConfig, type BtwSessionState, type BtwStopOutput,
  type BtwToolCallSummary, type BtwTurnsOutput,
} from './contracts.js'
import {
  buildCrossProfileBtwPrompt, extractBtwTurnSnapshot, extractEntryToolUpdates, extractBtwTurns,
  formatBtwJoinPayload, mergeToolCalls, parseUpstreamPlanView, sliceEntriesAfterBaseline, summarizeBtwJoinPreview,
} from './prompt.js'

const SETTLE_GRACE_MS = 2_000
const MAX_DETAIL_BACKFILL_PAGES = 5

interface ActiveBtwRun {
  readonly timeout?: BtwKvRecord['timeout']
  timer: ReturnType<typeof setTimeout> | undefined
  toolCalls: BtwToolCallSummary[]
  forcedOutcome: 'aborted' | 'timeout' | undefined
  readonly settlePromise: Promise<BtwAskResult>
  resolveSettle: (result: BtwAskResult) => void
  rejectSettle: (error: unknown) => void
  read?: () => void
  beforeSubmit?: () => void
}

type SessionIdentity = Pick<BtwKvRecord, 'delegation' | 'runId' | 'parentConversationId' | 'btwConversationId' | 'question' | 'readOnly' | 'keepOpen' | 'startedAt' | 'initialTempTitle'>
interface ManagedBtwSession extends Readonly<SessionIdentity> {
  readonly profileId: string
  readonly parentProfileId: string
  readonly effectiveModel: string | undefined
  initialBaselineEntryId: number | undefined
  lastActivityAt: number
  idleTimer: ReturnType<typeof setTimeout> | undefined
  interruption?: BtwSessionState['interruption']
  releaseManage: (() => void) | undefined
  inFlightTurn: boolean
  activeRun: ActiveBtwRun | undefined
}

export interface BtwRunnerDeps {
  readonly ctx: HelmxPluginContext
  readonly kv: PluginKvHandle<BtwKvRecord>
  readonly btwDoc: PluginSessionDocHandle<BtwSessionState | null>
  readonly getConfig: () => BtwPluginConfig
  readonly now: () => number
  readonly idleTtlMs?: number
  readonly scheduleTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  readonly clearScheduledTimer?: (handle: ReturnType<typeof setTimeout>) => void
}

type TeardownMode =
  | { kind: 'detach' }
  | { kind: 'destroy'; abortIfInFlight: boolean; error?: string }
  | { kind: 'stop'; isHostClosing: boolean }

const isPositiveInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0
const isBusyStatus = (status: string): boolean => status === 'working' || status === 'blocked'
const inFlight = (s: ManagedBtwSession) => s.inFlightTurn || s.activeRun !== undefined

function isReadOnlyGuarded(ctx: HelmxPluginContext, conversationId: number): boolean {
  for (const provider of ctx.consume<ConversationActionGuardCapability>(CONVERSATION_ACTION_GUARD_CAPABILITY_ID)) {
    if (provider.pluginId === BTW_PLUGIN_ID || typeof provider.impl?.assertActionAllowed !== 'function') continue
    try {
      provider.impl.assertActionAllowed({ conversationId, pluginId: BTW_PLUGIN_ID, actionId: BTW_ACTION_ASK, idempotent: false, surface: 'plugin' })
    } catch (err: unknown) {
      if (err instanceof HelmxError && err.code === 'action_read_only_violation') return true
      if (isConversationNotFoundError(err)) return false
      throw err
    }
  }
  return false
}

function asConversationUpsertSummary(payload: unknown): ConversationSummary | undefined {
  if (payload === null || typeof payload !== 'object') return undefined
  const conv = (payload as { conversation?: unknown }).conversation
  if (conv === null || typeof conv !== 'object') return undefined
  const c = conv as Partial<ConversationSummary>
  return typeof c.id === 'number' && typeof c.status === 'string' ? (c as ConversationSummary) : undefined
}

function isValidHydratableRecord(raw: Partial<BtwKvRecord> | null | undefined, btwId: number): raw is BtwKvRecord {
  return (
    raw !== null && raw !== undefined && raw.keepOpen === true && raw.orphaned !== true &&
    typeof raw.question === 'string' && raw.question.trim() !== '' &&
    typeof raw.runId === 'string' && raw.runId.trim() !== '' &&
    isPositiveInt(raw.parentConversationId) && raw.parentConversationId !== btwId &&
    typeof raw.startedAt === 'number' && Number.isFinite(raw.startedAt) &&
    typeof raw.lastActivityAt === 'number' && Number.isFinite(raw.lastActivityAt) &&
    typeof raw.initialTempTitle === 'string' &&
    (raw.interruption === undefined || raw.interruption === 'timeout' || raw.interruption === 'aborted') &&
    (raw.timeout === undefined || (isPositiveInt(raw.timeout?.deadlineAt) && Number.isSafeInteger(raw.timeout.completionSeq) && raw.timeout.completionSeq >= 0))
  )
}

function createRun(timeout?: BtwKvRecord['timeout']): ActiveBtwRun {
  let resolveSettle!: (result: BtwAskResult) => void
  let rejectSettle!: (error: unknown) => void
  const settlePromise = new Promise<BtwAskResult>((resolve, reject) => { resolveSettle = resolve; rejectSettle = reject })
  // Non-waiting asks and restored runs have no attached waiter.
  void settlePromise.catch(() => {})
  return {
    timeout, timer: undefined, toolCalls: [], forcedOutcome: undefined,
    settlePromise, resolveSettle, rejectSettle,
  }
}

function buildAskResult(
  session: ManagedBtwSession,
  run: ActiveBtwRun,
  fields: Partial<BtwAskResult> & { status: BtwAskResult['status']; includeBtwConversationId: boolean },
): BtwAskResult {
  return {
    id: session.runId,
    parentConversationId: session.parentConversationId,
    ...(fields.includeBtwConversationId ? { btwConversationId: session.btwConversationId } : {}),
    question: session.question,
    status: fields.status,
    keepOpen: session.keepOpen,
    readOnly: session.readOnly,
    answer: fields.answer ?? '',
    toolCalls: fields.toolCalls ?? run.toolCalls.map((t) => ({ ...t })),
    ...(session.effectiveModel !== undefined ? { model: session.effectiveModel } : {}),
    profileId: session.profileId,
    crossProfile: session.profileId !== session.parentProfileId,
    startedAt: session.startedAt,
    ...pickDefinedFields(fields, 'settledAt', 'durationMs', 'usage', 'error'),
  }
}

const sessionFields = (s: ManagedBtwSession) => ({
  parentConversationId: s.parentConversationId, btwConversationId: s.btwConversationId,
  question: s.question, readOnly: s.readOnly, startedAt: s.startedAt, profileId: s.profileId, parentProfileId: s.parentProfileId,
  ...(s.interruption ? { interruption: s.interruption } : {}),
})

const toSessionState = (s: ManagedBtwSession): BtwSessionState => ({
  id: s.runId, ...sessionFields(s),
  ...(s.initialBaselineEntryId !== undefined ? { baselineEntryId: s.initialBaselineEntryId } : {}),
})

const toKvRecord = (s: ManagedBtwSession): BtwKvRecord => ({
  runId: s.runId, delegation: s.delegation, ...sessionFields(s), keepOpen: s.keepOpen,
  lastActivityAt: s.lastActivityAt, initialTempTitle: s.initialTempTitle,
  ...(s.activeRun?.timeout ? { timeout: s.activeRun.timeout } : {}),
  ...(s.initialBaselineEntryId !== undefined ? { initialBaselineEntryId: s.initialBaselineEntryId } : {}),
})

export class BtwRunner {
  private readonly managedByParent = new Map<number, ManagedBtwSession>()
  private readonly managedByChild = new Map<number, ManagedBtwSession>()
  private readonly pendingReapIds = new Set<number>()
  private pendingReapRawKeys = new Set<string>()
  private readonly parentQueue = createKeyedMutex<number>()
  private stopping = false

  constructor(private readonly deps: BtwRunnerDeps) {}

  private scheduleTimer(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
    if (this.deps.scheduleTimer !== undefined) return this.deps.scheduleTimer(fn, ms)
    const handle = setTimeout(fn, ms)
    ;(handle as { unref?: () => void }).unref?.()
    return handle
  }

  private clearTimer(handle: ReturnType<typeof setTimeout> | undefined): undefined {
    if (handle !== undefined) (this.deps.clearScheduledTimer ?? clearTimeout)(handle)
  }

  private clearRunTimer(run: ActiveBtwRun | undefined): void {
    if (run) run.timer = this.clearTimer(run.timer)
  }

  private async background(session: ManagedBtwSession, work: () => Promise<unknown>) {
    const { host } = this.deps.ctx
    try { await host.withDelegation(session.delegation, work) }
    catch (detail) { reportPluginError(host, { logTag: 'btw', title: 'Temporary conversation task failed', detail }) }
  }

  private armRunTimer(session: ManagedBtwSession): void {
    const run = session.activeRun
    const timeout = run?.timeout
    if (!run || !timeout) return
    run.timer = this.scheduleTimer(() => {
      run.timer = undefined
      if (this.stopping || !this.isCurrent(session) || session.activeRun !== run) return
      // The settlement hook may arrive after the next turn has already started.
      void this.background(session, async () => {
        const conv = getConversationOrUndefined(this.deps.ctx.host, session.btwConversationId)
        if (conv?.completionSeq !== timeout.completionSeq || !isBusyStatus(conv.status)) return
        await this.cancelActiveRun(session, run, 'timeout')
      })
    }, Math.max(0, timeout.deadlineAt - this.deps.now()))
  }

  private effectiveIdleTtlMs(): number {
    if (typeof this.deps.idleTtlMs === 'number' && Number.isFinite(this.deps.idleTtlMs) && this.deps.idleTtlMs > 0) return Math.trunc(this.deps.idleTtlMs)
    return normalizeBtwIdleTtlMs(this.deps.getConfig().idleTtlMs)
  }

  setStopping(stopping: boolean): void { this.stopping = stopping }
  isManagedBtwConversation(conversationId: number): boolean { return this.managedByChild.has(conversationId) }
  hasToolPolicy(id: number): boolean { return this.isManagedBtwConversation(id) || this.pendingReapIds.has(id) }
  isReadOnlyBtwConversation(conversationId: number): boolean {
    if (this.pendingReapIds.has(conversationId)) return true
    const s = this.managedByChild.get(conversationId)
    return s !== undefined && (s.readOnly || isReadOnlyGuarded(this.deps.ctx, s.parentConversationId) || isReadOnlyGuarded(this.deps.ctx, conversationId))
  }

  assertAgentSpawnAllowed(parentConversationId: number): void {
    if (!this.hasToolPolicy(parentConversationId)) return
    throw new HelmxError('btw_spawn_forbidden', `Cannot spawn subagents or workflows from temporary /btw conversation #${parentConversationId}`, 409, { conversationId: parentConversationId })
  }

  liveTaskLabels(): string[] {
    const labels: string[] = []
    for (const s of this.managedByChild.values()) {
      if (inFlight(s)) labels.push(`btw:${s.parentConversationId}->${s.btwConversationId}`)
    }
    return labels
  }

  inUseItems(): Array<{ kind: string; id: string; label: string }> {
    const items: Array<{ kind: string; id: string; label: string }> = []
    for (const s of this.managedByChild.values()) {
      if (inFlight(s)) continue
      items.push({ kind: 'btw_session', id: String(s.btwConversationId), label: `Temporary /btw session #${s.btwConversationId} (parent #${s.parentConversationId})` })
    }
    return items
  }

  private assertRunning() {
    if (this.stopping) throw new HelmxError('plugin_stopping', 'builtin:btw plugin is stopping', 409)
  }

  private isCurrent(session: ManagedBtwSession) {
    return this.managedByChild.get(session.btwConversationId) === session
  }

  private register(session: ManagedBtwSession) {
    this.managedByParent.set(session.parentConversationId, session)
    this.managedByChild.set(session.btwConversationId, session)
  }

  private resolveParentId(targetId: number): number { return this.managedByChild.get(targetId)?.parentConversationId ?? targetId }
  private findManagedByTarget(targetId: number): ManagedBtwSession | undefined { return this.managedByChild.get(targetId) ?? this.managedByParent.get(targetId) }

  private acquireManageLock(session: ManagedBtwSession): void {
    if (session.releaseManage === undefined) session.releaseManage = this.deps.ctx.host.manageConversation(session.btwConversationId)
  }

  private releaseManageLock(session: ManagedBtwSession): void {
    const release = session.releaseManage
    session.releaseManage = undefined
    try { release?.() } catch { /* guard may already have been released */ }
  }

  private armIdleTimer(session: ManagedBtwSession, delayMs?: number): void {
    session.idleTimer = this.clearTimer(session.idleTimer)
    if (!session.keepOpen || this.stopping || inFlight(session)) return
    if (!this.isCurrent(session)) return
    session.idleTimer = this.scheduleTimer(() => {
      session.idleTimer = undefined
      void this.background(session, () => this.handleIdleTimeout(session))
    }, delayMs ?? this.effectiveIdleTtlMs())
  }

  private setInterruption(session: ManagedBtwSession, interruption: BtwSessionState['interruption']): void {
    if (session.interruption === interruption) return
    session.interruption = interruption
    this.setBtwDocPointer(session)
  }

  private touchSessionActivity(session: ManagedBtwSession): void {
    if (!this.isCurrent(session)) return
    session.lastActivityAt = this.deps.now()
    if (session.keepOpen) {
      void this.persistSession(session).catch(() => { /* KV handle may be inactive during shutdown */ })
      if (!inFlight(session)) this.armIdleTimer(session)
    }
  }

  private setBtwDocPointer(session: ManagedBtwSession): void {
    const state = toSessionState(session)
    for (const cid of [session.parentConversationId, session.btwConversationId]) {
      try { this.deps.btwDoc.set(cid, state) } catch { /* conversation may have been deleted concurrently */ }
    }
  }

  private clearBtwDocPointer(parentId: number, btwId: number): void {
    for (const cid of [parentId, btwId]) {
      try {
        const cur = this.deps.btwDoc.get(cid)
        if (cur !== null && cur.btwConversationId === btwId) this.deps.btwDoc.delete(cid)
      } catch { /* conversation may already be deleted or plugin stopping */ }
    }
  }

  private detachSessionMaps(session: ManagedBtwSession): void {
    session.idleTimer = this.clearTimer(session.idleTimer)
    if (this.managedByParent.get(session.parentConversationId) === session) this.managedByParent.delete(session.parentConversationId)
    if (this.isCurrent(session)) this.managedByChild.delete(session.btwConversationId)
  }

  private async persistSession(session: ManagedBtwSession) {
    this.deps.kv.set(String(session.btwConversationId), toKvRecord(session))
    await this.deps.kv.flush()
  }

  private async deleteKvRecords(keys: Iterable<string>): Promise<void> {
    try {
      for (const key of keys) this.deps.kv.delete(key)
      await this.deps.kv.flush()
    } catch { /* KV handle may be torn down during shutdown */ }
  }

  private takeRun(session: ManagedBtwSession) {
    this.clearRunTimer(session.activeRun)
    session.activeRun = undefined
    session.inFlightTurn = false
  }

  private settleDetachedRun(
    session: ManagedBtwSession,
    run: ActiveBtwRun | undefined,
    fields: Partial<BtwAskResult> & { status: BtwAskResult['status']; includeBtwConversationId: boolean },
  ): void {
    if (!run) return
    const settledAt = this.deps.now()
    run.resolveSettle(buildAskResult(session, run, { ...fields, settledAt, durationMs: Math.max(0, settledAt - session.startedAt) }))
  }

  private async deleteBtwRecordAndSession(btwId: number, session?: ManagedBtwSession): Promise<void> {
    this.pendingReapIds.add(btwId)
    if (session !== undefined) this.releaseManageLock(session)
    try {
      this.deps.ctx.host.guardConversationAccess(btwId, 'manage')
      await this.deps.ctx.host.deleteConversationGuarded(btwId, { expectedOwnership: 'helmx' }, { allowActive: true })
    } catch (err: unknown) {
      if (!isConversationNotFoundError(err) && !(err instanceof HelmxError && err.code === 'ownership_conflict')) throw err
    }
    this.pendingReapIds.delete(btwId)
    await this.deleteKvRecords([String(btwId)])
  }

  /** Unified teardown for detach (keep/external-flip), destroy (dismiss/idle/rollback/parent-deleted), and stopAll. */
  private async teardownSession(session: ManagedBtwSession, mode: TeardownMode): Promise<void> {
    const run = session.activeRun
    const wasInFlight = inFlight(session)
    if (mode.kind === 'destroy' && mode.error === undefined) {
      this.deps.ctx.host.guardConversationAccess(session.btwConversationId, 'manage')
      if (mode.abortIfInFlight && wasInFlight) this.deps.ctx.host.guardConversationAccess(session.btwConversationId, 'control')
    }
    this.detachSessionMaps(session)
    if (mode.kind === 'detach') {
      this.clearRunTimer(run)
      this.releaseManageLock(session)
      this.clearBtwDocPointer(session.parentConversationId, session.btwConversationId)
      await this.deleteKvRecords([String(session.btwConversationId)])
      return
    }
    this.takeRun(session)

    if (mode.kind === 'stop') {
      this.releaseManageLock(session)
      if (!mode.isHostClosing) {
        this.clearBtwDocPointer(session.parentConversationId, session.btwConversationId)
        try { this.deps.kv.set(String(session.btwConversationId), { ...toKvRecord(session), orphaned: true }) } catch { /* KV inactive */ }
      }
      this.settleDetachedRun(session, run, { status: run?.forcedOutcome ?? 'aborted', includeBtwConversationId: mode.isHostClosing && session.keepOpen })
      return
    }

    this.pendingReapIds.add(session.btwConversationId)
    if (mode.abortIfInFlight && wasInFlight) {
      try { await this.deps.ctx.host.abortConversationGuarded(session.btwConversationId, { expectedOwnership: 'helmx' }) } catch { /* ignore already-idle/missing */ }
    }
    try { await this.deleteBtwRecordAndSession(session.btwConversationId, session) }
    catch (error) {
      run?.rejectSettle(error)
      throw error
    }
    this.clearBtwDocPointer(session.parentConversationId, session.btwConversationId)
    this.settleDetachedRun(session, run, {
      status: mode.error !== undefined ? 'error' : (run?.forcedOutcome ?? 'aborted'),
      includeBtwConversationId: false,
      ...(mode.error !== undefined ? { error: mode.error } : {}),
    })
  }

  private async fetchTurnEntries(btwId: number, baselineEntryId: number | undefined): Promise<ConversationEntry[]> {
    try {
      const chunks: ConversationEntry[][] = []
      let cursor: string | undefined
      do {
        const page = await this.deps.ctx.host.getConversationDetail(btwId, { limit: 200, ...(cursor !== undefined ? { cursor } : {}) })
        const slice = sliceEntriesAfterBaseline(page.entries, baselineEntryId)
        chunks.unshift(slice.found ? slice.entries : page.entries)
        if (slice.found) break
        cursor = page.nextCursor
      } while (cursor !== undefined && chunks.length < MAX_DETAIL_BACKFILL_PAGES)
      return chunks.flat()
    } catch (err: unknown) {
      if (isConversationNotFoundError(err)) return []
      throw err
    }
  }

  private async finalizeActiveRun(
    session: ManagedBtwSession,
    run: ActiveBtwRun,
    outcome: TurnOutcome,
    turnError?: string,
    assistantText?: string,
  ): Promise<BtwAskResult> {
    // Claim the run before any detail read. Cancellation, timeout and teardown all
    // join the same result, even if the session has already started another turn.
    if (session.activeRun !== run) return run.settlePromise
    this.takeRun(session)

    const finalStatus = run.forcedOutcome ?? (outcome === 'aborted' ? 'aborted' : outcome === 'failed' ? 'error' : 'completed')

    if (session.keepOpen && this.isCurrent(session)) {
      this.releaseManageLock(session)
      this.setInterruption(session, finalStatus === 'timeout' || finalStatus === 'aborted' ? finalStatus : undefined)
      this.touchSessionActivity(session)
    }
    const settledAt = this.deps.now()
    const redact = (text: string): string => this.deps.ctx.host.redact(text)
    let extracted: ReturnType<typeof extractBtwTurnSnapshot> = { answer: '', toolCalls: [] }
    try {
      try {
        run.read?.()
        extracted = extractBtwTurnSnapshot(await this.fetchTurnEntries(session.btwConversationId, session.initialBaselineEntryId), redact)
        run.read?.()
      } catch (error) {
        if (!isConversationNotFoundError(error)) throw error
      } finally {
        if (!session.keepOpen) {
          this.detachSessionMaps(session)
          await this.deleteBtwRecordAndSession(session.btwConversationId, session)
        }
      }
    } catch (error) {
      run.rejectSettle(error)
      throw error
    }

    const fallbackAnswer = assistantText?.trim() ? redact(assistantText.trim()) : ''
    const rawError = turnError?.trim() || extracted.error
    const safeError = rawError ? redact(rawError).slice(0, BTW_MAX_ERROR_CHARS) : undefined

    const result = buildAskResult(session, run, {
      status: finalStatus,
      includeBtwConversationId: session.keepOpen && this.isCurrent(session),
      answer: extracted.answer !== '' ? extracted.answer : fallbackAnswer,
      toolCalls: mergeToolCalls(run.toolCalls, extracted.toolCalls),
      settledAt,
      durationMs: Math.max(0, settledAt - session.startedAt),
      ...(extracted.usage !== undefined ? { usage: extracted.usage } : {}),
      ...(finalStatus !== 'completed' && safeError !== undefined ? { error: safeError } : {}),
    })
    run.resolveSettle(result)
    return result
  }

  private async cancelActiveRun(session: ManagedBtwSession, run: ActiveBtwRun, reason: 'aborted' | 'timeout'): Promise<BtwAskResult> {
    this.deps.ctx.host.guardConversationAccess(session.btwConversationId, 'control')
    run.forcedOutcome ??= reason
    this.clearRunTimer(run)
    if (session.activeRun !== run) return run.settlePromise
    try { await this.deps.ctx.host.abortConversationGuarded(session.btwConversationId, { expectedOwnership: 'helmx' }) } catch { /* may already be settled */ }
    let graceTimer: ReturnType<typeof setTimeout> | undefined
    try {
      const settled = await Promise.race([
        run.settlePromise,
        new Promise<null>((resolve) => { graceTimer = setTimeout(() => resolve(null), SETTLE_GRACE_MS) }),
      ])
      return settled ?? this.finalizeActiveRun(session, run, reason === 'timeout' ? 'failed' : 'aborted')
    } finally {
      if (graceTimer !== undefined) clearTimeout(graceTimer)
    }
  }

  private async handleIdleTimeout(session: ManagedBtwSession): Promise<void> {
    const shouldSkip = (): boolean =>
      this.stopping || !this.isCurrent(session) || inFlight(session)
    if (shouldSkip()) return
    await this.parentQueue.run(session.parentConversationId, async () => {
      if (shouldSkip()) return
      const conv = getConversationOrUndefined(this.deps.ctx.host, session.btwConversationId)
      if (conv === undefined || conv.ownedBy !== 'helmx') { await this.teardownSession(session, { kind: 'detach' }); return }
      if (isBusyStatus(conv.status)) return
      await this.teardownSession(session, { kind: 'destroy', abortIfInFlight: true })
    })
  }

  private async prepareCrossProfile(parentConversationId: number, profileId: string) {
    const { host } = this.deps.ctx
    const profile = await host.profiles.get(profileId)
    if (profile === undefined) throw new HelmxError('not_found', `Profile '${profileId}' not found`, 404, { profileId })
    const model = profile.model?.trim() || undefined
    const activePluginIds = new Set(host.listPlugins().filter(isPluginSummaryActive).map(p => p.id))
    if (!isProfileOwnerActive(profile.managedByPlugin, activePluginIds)) {
      throw new HelmxError(
        'profile_owner_inactive',
        `Profile '${profileId}' is unavailable because its managing plugin '${profile.managedByPlugin ?? 'unknown'}' is inactive`,
        409, { profileId, ...pickDefinedFields(profile, 'managedByPlugin') },
      )
    }
    const { nodeId, sourceCwd } = await host.resolveSpawnTarget({ parentConversationId, profileId, fork: false })
    const { entries } = await host.getConversationDetail(parentConversationId, { limit: 100 })
    const plan = await this.readParentPlanContext(parentConversationId)
    return { nodeId, cwd: sourceCwd, model, parentEntries: entries, plan }
  }

  private async readParentPlanContext(parentConversationId: number) {
    const planPlugin = this.deps.ctx.host.listPlugins().find((p) => p.id === 'builtin:plan')
    if (planPlugin === undefined || !isPluginSummaryActive(planPlugin)) return undefined
    try {
      return parseUpstreamPlanView(await this.deps.ctx.host.invokeAction('builtin:plan', 'get', { conversationId: parentConversationId }, { conversationId: parentConversationId }))
    } catch (error) {
      if (error instanceof HelmxError && error.code === 'resource_forbidden') throw error
      return undefined
    }
  }

  private get projectProvider() {
    return this.deps.ctx.consume<ProjectContextCapability>(PROJECT_CONTEXT_CAPABILITY_ID)[0]
  }

  // Guarded submission checks the child. Recheck the parent after other input hooks have run.
  checkInitialInput(id: number, requestId: string) {
    const session = this.managedByChild.get(id)
    if (session && requestId === `btw:${session.runId}`) session.activeRun?.beforeSubmit?.()
  }

  async ask(targetConversationId: number, input: BtwAskInput, files?: PluginActionContext['files']): Promise<BtwAskResult> {
    this.assertRunning()
    const parsedQuery = parseBtwAskQuery(input.question, input.profileId)
    const rawQuestion = parsedQuery.question
    const keepOpen = input.keepOpen === true
    const { host } = this.deps.ctx
    const parentConversationId = this.resolveParentId(targetConversationId)
    const parentAccess = host.guardConversationAccess(parentConversationId, 'read')
    const draftAccess = host.guardConversationAccess(targetConversationId, 'read')
    const delegation = host.captureDelegation()

    const { session, run } = await this.parentQueue.run(parentConversationId, async () => {
      this.assertRunning()
      const parent = host.getConversation(parentConversationId)
      const projects = this.projectProvider
      const project = projects?.impl.resolve(parentConversationId)
      if (!projects || !project) throw new HelmxError('project_membership_missing', '无法确定原会话的项目归属。', 409)
      const scope = { pluginId: projects.pluginId, id: project.id }
      const assertSource = () => {
        parentAccess()
        const current = this.projectProvider
        if ((input.expectedScope !== undefined && !sameScope(input.expectedScope, scope)) ||
            current?.pluginId !== scope.pluginId || current.impl.resolve(parentConversationId)?.id !== scope.id) {
          throw new HelmxError('project_membership_changed', '会话归属已变更，请核对原会话后再提问。', 409)
        }
      }
      assertSource()
      const config = this.deps.getConfig()
      const effectiveModel = normalizeBtwModel(input.model) ?? normalizeBtwModel(config.model)
      const nextTurnModel = normalizeBtwModel(input.nextTurnModel)
      const timeoutMs = input.timeoutMs ?? (keepOpen ? undefined : normalizeBtwTimeoutMs(config.timeoutMs))
      const effectiveProfileId = parsedQuery.profileId ?? parent.profileId
      const cross = effectiveProfileId !== parent.profileId
        ? await this.prepareCrossProfile(parentConversationId, effectiveProfileId) : undefined

      // External agent_turn models carry native write tools that bypass kernel read-only filters.
      const model = effectiveModel ?? (cross ? cross.model : parent.model)
      const profileModel = async () => {
        if (cross || typeof host.profiles?.get !== 'function') return
        try { return (await host.profiles.get(parent.profileId))?.model }
        catch (err) { if (!isUnsupportedOperation(err)) throw err }
      }
      const checkModel = async (ref: string | undefined) => {
        const candidateModel = await agentTurnModel(host, ref, profileModel)
        if (candidateModel === undefined) return
        throw new HelmxError(
          'btw_agent_turn_model_unsupported',
          `Cannot run /btw with external agent_turn model '${candidateModel}': external agents include native write tools that cannot be restricted by kernel tool filters; configure an LLM model in builtin:btw settings (or pass --model <provider/model>)`,
          409,
          { parentConversationId: parent.id, model: candidateModel },
        )
      }

      await checkModel(model)
      if (nextTurnModel && nextTurnModel !== model) await checkModel(nextTurnModel)
      if (project.archivedAt !== undefined) {
        throw new HelmxError('project_archived', `Restore project '${project.name}' before opening /btw`, 409)
      }
      const draftFiles = await readDraftFiles(this.deps.ctx, targetConversationId, input.attachments, files)
      assertSource()
      draftAccess()
      const existing = this.managedByParent.get(parentConversationId)
      if (existing !== undefined) {
        await this.teardownSession(existing, { kind: 'destroy', abortIfInFlight: true })
        assertSource()
      }

      const readOnly = isReadOnlyGuarded(this.deps.ctx, parentConversationId)
      const tempTitle = formatBtwTempTitle(rawQuestion, cross ? effectiveProfileId : undefined)

      let btwSummary: ConversationSummary
      let thinkingLevel = input.thinkingLevel
      if (cross) {
        btwSummary = await host.createConversation({
          scope, profileId: effectiveProfileId, cwd: cross.cwd, nodeId: cross.nodeId,
          ...(effectiveModel !== undefined ? { model: effectiveModel } : {}), title: tempTitle, ownedBy: 'helmx', tags: [BTW_TAG],
        })
      } else {
        try {
          // A frozen parent prefix would also inherit its tools and action directory.
          btwSummary = await host.forkConversation(parentConversationId, { ownedBy: 'helmx', title: tempTitle })
        } catch (err: unknown) {
          if (!(err instanceof HelmxError) || err.code !== 'fork_empty_history') throw err
          assertSource()
          if (model === parent.model) thinkingLevel ??= MODEL_THINKING_LEVELS.find(level => level === parent.thinkingLevel)
          btwSummary = await host.createConversation({
            scope, profileId: parent.profileId, cwd: parent.cwd, nodeId: parent.nodeId, model: effectiveModel ?? parent.model,
            title: tempTitle, ownedBy: 'helmx',
          })
        }
      }

      const btwId = btwSummary.id
      const startedAt = this.deps.now()
      const runId = randomUUID()
      const runRecord = createRun(timeoutMs === undefined ? undefined : {
        deadlineAt: startedAt + timeoutMs, completionSeq: btwSummary.completionSeq,
      })
      const sessionRecord: ManagedBtwSession = {
        delegation, runId, parentConversationId, btwConversationId: btwId, profileId: effectiveProfileId, parentProfileId: parent.profileId,
        question: host.redact(rawQuestion), readOnly, keepOpen,
        effectiveModel: nextTurnModel ?? effectiveModel ?? btwSummary.model ?? (cross ? undefined : parent.model),
        startedAt, initialTempTitle: tempTitle, initialBaselineEntryId: undefined, lastActivityAt: startedAt,
        idleTimer: undefined, releaseManage: undefined, inFlightTurn: true, activeRun: runRecord,
      }
      this.register(sessionRecord)

      try {
        this.acquireManageLock(sessionRecord)
        await this.persistSession(sessionRecord)
        assertSource()
        runRecord.read = guard(this.deps.ctx, [parentConversationId, 'read'], [btwId, 'read'])
        const deliver = guard(this.deps.ctx, [btwId, 'send'], [btwId, 'run'])

        const needsTag = !btwSummary.tags.includes(BTW_TAG)
        const needsModel = effectiveModel !== undefined && btwSummary.model !== effectiveModel
        if (needsTag || needsModel || thinkingLevel !== undefined) {
          host.guardConversationAccess(btwId, 'write')
          await host.updateConversationGuarded(
            btwId,
            {
              ...(needsTag ? { tags: [...btwSummary.tags, BTW_TAG] } : {}),
              ...(needsModel ? { model: effectiveModel } : {}),
              ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
            },
            { expectedOwnership: 'helmx' },
          )
        }

        // A fork realigns to persisted defaults, which can differ from the parent's active turn.
        const actualModel = host.getConversation(btwId).model
        if (actualModel !== model) await checkModel(actualModel)
        const baseline = await host.getConversationDetail(btwId, { limit: 1 })
        const baselineId = baseline.entries[baseline.entries.length - 1]?.id
        sessionRecord.initialBaselineEntryId = baselineId
        if (baselineId !== undefined) await this.persistSession(sessionRecord)
        if (keepOpen) this.setBtwDocPointer(sessionRecord)

        const submittedText = cross
          ? buildCrossProfileBtwPrompt({
              parentConversationId, parentProfileId: parent.profileId, targetProfileId: effectiveProfileId,
              parentEntries: cross.parentEntries, plan: cross.plan,
              question: rawQuestion, redact: (text) => host.redact(text),
            })
          : rawQuestion

        const assertMembership = () => {
          assertSource(); deliver()
          if (this.projectProvider?.impl.resolve(btwId)?.id !== scope.id) {
            throw new HelmxError('project_membership_changed', 'Project membership changed while opening /btw. Retry the question.', 409)
          }
        }
        assertMembership()
        let attachments: string[] | undefined
        if (draftFiles.length) {
          attachments = await saveDraftFiles(this.deps.ctx, btwId, draftFiles)
          assertMembership()
        }
        runRecord.beforeSubmit = assertMembership
        await host.submitInputGuarded(btwId, submittedText, {
          whenBusy: 'reject', requestId: `btw:${runId}`,
          ...(attachments ? { attachments } : {}),
          ...pickDefinedFields(input, 'references'),
          ...(nextTurnModel !== undefined ? { model: nextTurnModel } : {}),
          ...(input.nextTurnThinkingLevel !== undefined ? { thinkingLevel: input.nextTurnThinkingLevel } : {}),
        }, { expectedOwnership: 'helmx' })
        delete runRecord.beforeSubmit
        this.armRunTimer(sessionRecord)
        return { session: sessionRecord, run: runRecord }
      } catch (err: unknown) {
        await this.teardownSession(sessionRecord, {
          kind: 'destroy', abortIfInFlight: false,
          error: host.redact(errorMessageOf(err)).slice(0, BTW_MAX_ERROR_CHARS),
        })
        throw err
      }
    })

    const result = input.wait === false ? buildAskResult(session, run, { status: 'working', includeBtwConversationId: true }) : await run.settlePromise
    parentAccess()
    if (result.btwConversationId) run.read?.()
    return result
  }

  async stop(targetConversationId: number): Promise<BtwStopOutput> {
    this.deps.ctx.host.guardConversationAccess(targetConversationId, 'read')
    const session = this.findManagedByTarget(targetConversationId)
    if (session === undefined) return { stopped: false, keptOpen: false }
    const parent = this.deps.ctx.host.guardConversationAccess(session.parentConversationId, 'read')
    const control = this.deps.ctx.host.guardConversationAccess(session.btwConversationId, 'control')
    if (session.activeRun !== undefined) {
      const result = await this.cancelActiveRun(session, session.activeRun, 'aborted')
      const stillOpen = session.keepOpen && this.isCurrent(session)
      parent()
      if (stillOpen) control()
      return { stopped: true, ...(stillOpen ? { btwConversationId: session.btwConversationId } : {}), keptOpen: stillOpen, result }
    }
    let isLiveBusy = session.inFlightTurn
    if (!isLiveBusy) {
      const conv = getConversationOrUndefined(this.deps.ctx.host, session.btwConversationId)
      if (conv === undefined) { await this.teardownSession(session, { kind: 'detach' }); return { stopped: false, keptOpen: false } }
      isLiveBusy = isBusyStatus(conv.status)
    }
    if (!isLiveBusy) return { stopped: false, ...(session.keepOpen ? { btwConversationId: session.btwConversationId } : {}), keptOpen: session.keepOpen }
    await ignoreConversationNotFound(() => this.deps.ctx.host.abortConversationGuarded(session.btwConversationId, { expectedOwnership: 'helmx' }))
    return { stopped: true, btwConversationId: session.btwConversationId, keptOpen: true }
  }

  async dismiss(targetConversationId: number): Promise<BtwDismissOutput> {
    this.deps.ctx.host.guardConversationAccess(targetConversationId, 'read')
    const session = this.findManagedByTarget(targetConversationId)
    if (session === undefined) {
      const pointer = this.deps.btwDoc.get(targetConversationId)
      if (!pointer) return { dismissed: false }
      this.deps.ctx.host.guardConversationAccess(targetConversationId, 'write')
      this.deps.btwDoc.delete(targetConversationId)
      return { dismissed: true }
    }
    const check = guard(this.deps.ctx, [session.parentConversationId, 'read'], [session.btwConversationId, 'manage'])
    return this.parentQueue.run(session.parentConversationId, async () => {
      if (!this.isCurrent(session)) return { dismissed: false }
      check()
      const btwId = session.btwConversationId
      await this.teardownSession(session, { kind: 'destroy', abortIfInFlight: true })
      return { dismissed: true, btwConversationId: btwId }
    })
  }

  async keep(targetConversationId: number): Promise<BtwKeepOutput> {
    this.deps.ctx.host.guardConversationAccess(targetConversationId, 'read')
    const session = this.findManagedByTarget(targetConversationId)
    if (session === undefined) return { kept: false }
    const check = guard(this.deps.ctx, [session.parentConversationId, 'read'], [session.btwConversationId, 'manage'])
    return this.parentQueue.run(session.parentConversationId, async () => {
      if (!this.isCurrent(session)) return { kept: false }
      const btwId = session.btwConversationId
      const run = session.activeRun
      const conv = getConversationOrUndefined(this.deps.ctx.host, btwId)
      if (conv === undefined) { await this.teardownSession(session, { kind: 'detach' }); return { kept: false } }

      check()

      const nextTags = conv.tags.filter((tag) => tag !== BTW_TAG)
      const nextTitle = resolvePromotedBtwTitle(conv.title, session.initialTempTitle)
      if (nextTags.length !== conv.tags.length || nextTitle !== conv.title) {
        await this.deps.ctx.host.updateConversation(btwId, {
          ...(nextTags.length !== conv.tags.length ? { tags: nextTags } : {}),
          ...(nextTitle !== conv.title ? { title: nextTitle } : {}),
        })
      }
      check()
      this.deps.ctx.host.markConversationOwnership(btwId, 'human')
      this.takeRun(session)
      await this.teardownSession(session, { kind: 'detach' })
      this.settleDetachedRun(session, run, { status: 'completed', includeBtwConversationId: true })
      return { kept: true, conversationId: btwId, title: nextTitle }
    })
  }

  private requireSession(targetId: number): ManagedBtwSession {
    this.assertRunning()
    this.deps.ctx.host.guardConversationAccess(targetId, 'read')
    const session = this.findManagedByTarget(targetId)
    if (!session) throw new HelmxError('btw_not_found', `No active /btw session found for conversation #${targetId}`, 404)
    return session
  }

  private settledConversation(session: ManagedBtwSession): ConversationSummary {
    const id = session.btwConversationId
    this.assertRunning()
    if (!this.isCurrent(session)) throw new HelmxError('btw_not_found', `Side thread #${id} is no longer open`, 404)
    const conv = this.deps.ctx.host.getConversation(id)
    if (inFlight(session) || isBusyStatus(conv.status)) {
      throw new HelmxError('btw_in_flight', `Cannot join /btw conversation #${id} while it is running`, 409)
    }
    return conv
  }

  private async readTurns(session: ManagedBtwSession) {
    const read = guard(this.deps.ctx, [session.parentConversationId, 'read'], [session.btwConversationId, 'read'])
    const before = this.settledConversation(session)
    // A single tool-heavy turn can span many pages. Retain only questions and assistant entries.
    const pages: ConversationEntry[][] = []
    let cursor: string | undefined
    do {
      const page = await this.deps.ctx.host.getConversationDetail(before.id, { limit: 200, cursor })
      const boundary = page.entries.findLastIndex(e => e.id <= (session.initialBaselineEntryId ?? 0) || e.kind === 'pi.reset')
      pages.push(page.entries.slice(boundary + 1).filter(e => e.kind === 'helmx.input' || e.kind === 'pi.assistant'))
      if (boundary >= 0) break
      cursor = page.nextCursor
    } while (cursor)
    const conv = this.settledConversation(session)
    if (conv.lastEntryId !== before.lastEntryId || conv.completionSeq !== before.completionSeq) {
      throw new HelmxError('btw_turns_changed', 'The side thread changed. Reopen the turn list.', 409)
    }
    const turns = extractBtwTurns(pages.reverse().flat(), session, text => this.deps.ctx.host.redact(text))
    read()
    return { conv, turns }
  }

  async turns(targetConversationId: number): Promise<BtwTurnsOutput> {
    const { conv, turns } = await this.readTurns(this.requireSession(targetConversationId))
    return { btwConversationId: conv.id, turns }
  }

  async join(targetConversationId: number, input: BtwJoinInput = {}): Promise<BtwJoinOutput> {
    const session = this.requireSession(targetConversationId)
    const check = guard(this.deps.ctx, [session.parentConversationId, 'send'], [session.parentConversationId, 'run'],
      [session.btwConversationId, input.dismiss ? 'manage' : 'read'])
    const ids = input.turnIds
    if (ids && (!ids.length || ids.length > BTW_MAX_JOIN_TURNS || new Set(ids).size !== ids.length)) {
      throw new HelmxError('validation_error', `Select 1 to ${BTW_MAX_JOIN_TURNS} distinct turns.`, 400)
    }
    const note = input.note?.trim()
    if (note && note.length > BTW_MAX_NOTE_CHARS) throw new HelmxError('validation_error', `Note exceeds ${BTW_MAX_NOTE_CHARS} characters.`, 400)
    return this.parentQueue.run(session.parentConversationId, async () => {
      const { conv, turns } = await this.readTurns(session)
      const selected = ids ? turns.filter(turn => ids.includes(turn.id)) : turns.slice(-1)
      if (ids && selected.length !== ids.length) {
        throw new HelmxError('btw_turns_changed', 'A selected turn is unavailable. Reopen the turn list.', 409)
      }
      if (!selected.length) throw new HelmxError('btw_no_reply', 'No completed side-thread turn is available.', 409)
      const report = {
        fromProfileId: conv.profileId, btwConversationId: conv.id, turns: selected,
        ...(note ? { note: this.deps.ctx.host.redact(note) } : {}),
      }
      const requestId = `btw-join:${session.runId}:${randomUUID()}`
      check()
      await this.deps.ctx.host.deliverAgentReport(session.parentConversationId, formatBtwJoinPayload(report), {
        requestId, assertBeforeCommit: check,
        meta: {
          renderer: BTW_JOIN_REPORT_RENDERER, ...report, parentProfileId: session.parentProfileId,
          summary: summarizeBtwJoinPreview(report),
        },
      })

      check()
      const current = getConversationOrUndefined(this.deps.ctx.host, conv.id)
      const dismissed = input.dismiss === true && this.isCurrent(session) && current !== undefined &&
        !session.inFlightTurn && !isBusyStatus(current.status) && current.lastEntryId === conv.lastEntryId
      if (dismissed) await this.teardownSession(session, { kind: 'destroy', abortIfInFlight: false })
      else this.touchSessionActivity(session)
      return {
        joined: true, parentConversationId: session.parentConversationId, btwConversationId: conv.id,
        fromProfileId: conv.profileId, dismissed, requestId, turnCount: selected.length,
      }
    })
  }

  handleTurnSettled(conversationId: number, outcome: TurnOutcome, error?: string, assistantText?: string): void {
    if (this.stopping) return
    const session = this.managedByChild.get(conversationId)
    if (session === undefined) return
    if (session.activeRun !== undefined) {
      const run = session.activeRun
      void this.background(session, () => this.finalizeActiveRun(session, run, outcome, error, assistantText))
      return
    }
    this.setInterruption(session, outcome === 'aborted' ? 'aborted' : undefined)
    session.inFlightTurn = false
    this.releaseManageLock(session)
    this.touchSessionActivity(session)
  }

  handleConversationUpsert(payload: unknown): void {
    if (this.stopping) return
    const conv = asConversationUpsertSummary(payload)
    if (conv === undefined) return
    if (conv.ownedBy === 'human') this.pendingReapIds.delete(conv.id)
    const session = this.managedByChild.get(conv.id)
    if (session === undefined) return
    if (conv.ownedBy !== 'helmx') {
      session.inFlightTurn = false
      void this.teardownSession(session, { kind: 'detach' })
      return
    }
    if (isBusyStatus(conv.status)) {
      session.inFlightTurn = true
      if (session.interruption) {
        this.setInterruption(session, undefined)
        this.touchSessionActivity(session)
      }
      this.acquireManageLock(session)
      session.idleTimer = this.clearTimer(session.idleTimer)
      return
    }
    if (session.activeRun === undefined) {
      const wasInFlight = session.inFlightTurn
      session.inFlightTurn = false
      this.releaseManageLock(session)
      if (wasInFlight) this.touchSessionActivity(session)
    }
  }

  handleConversationEntry(payload: unknown): void {
    if (this.stopping) return
    const meta = asConversationEntryEvent(payload)
    if (meta === undefined) return
    const session = this.managedByChild.get(meta.conversationId)
    if (session === undefined) return
    if (session.activeRun) {
      if (!canAccess(() => this.deps.ctx.host.guardConversationAccess(meta.conversationId, 'read', session.delegation))) return
      const rawEntry = (payload as { entry: ConversationEntry }).entry
      if (rawEntry.id !== session.initialBaselineEntryId) {
        const deltas = extractEntryToolUpdates(rawEntry, (text) => this.deps.ctx.host.redact(text))
        if (deltas.length > 0) session.activeRun.toolCalls = mergeToolCalls(session.activeRun.toolCalls, deltas)
      }
    }
    this.touchSessionActivity(session)
  }

  async handleConversationDeleted(payload: unknown): Promise<void> {
    if (this.stopping) return
    const conversationId = asDeletedConversationId(payload)
    if (conversationId === undefined) return
    this.pendingReapIds.delete(conversationId)
    const childSession = this.managedByChild.get(conversationId)
    if (childSession !== undefined) {
      const run = childSession.activeRun
      childSession.inFlightTurn = false
      await this.teardownSession(childSession, { kind: 'detach' })
      if (run) await this.finalizeActiveRun(childSession, run, 'aborted')
      return
    }
    const parentSession = this.managedByParent.get(conversationId)
    if (parentSession !== undefined) await this.deps.ctx.host.withDelegation(parentSession.delegation,
      () => this.teardownSession(parentSession, { kind: 'destroy', abortIfInFlight: true }))
  }

  toolPolicy(conversationId: number): ConversationToolPolicy {
    // The harness can resume a discarded turn between prepare and guarded deletion.
    if (this.pendingReapIds.has(conversationId)) return { allowsTool: () => false, readOnlyActions: true }
    const readOnly = this.isReadOnlyBtwConversation(conversationId)
    const excluded = collectCapabilityToolNames(this.deps.ctx, [...COLLABORATION_TOOL_CAPABILITY_IDS, INTERACTION_TOOLS_CAPABILITY_ID])
    return {
      allowsTool: name => !excluded.has(name) && (!readOnly || BTW_READ_ONLY_TOOLS.has(name)),
      readOnlyActions: true,
    }
  }

  /** Hydrate surviving `keepOpen: true` `#btw` sessions from durable KV during `service.prepare()`. */
  hydrateFromKv(): void {
    this.pendingReapIds.clear()
    this.pendingReapRawKeys.clear()
    interface HydrateCandidate { record: BtwKvRecord; parentConv: ConversationSummary; btwConv: ConversationSummary; inFlightTurn: boolean }

    const now = this.deps.now()
    const idleTtlMs = this.effectiveIdleTtlMs()
    const candidatesByParent = new Map<number, HydrateCandidate>()

    for (const item of listAllKvEntries(this.deps.kv)) {
      const raw = item.value as Partial<BtwKvRecord> | null | undefined
      const btwId = raw?.btwConversationId
      if (!isPositiveInt(btwId)) { this.pendingReapRawKeys.add(item.key); continue }
      if (this.managedByChild.has(btwId)) continue
      if (item.key !== String(btwId)) this.pendingReapRawKeys.add(item.key)
      const btwConv = getConversationOrUndefined(this.deps.ctx.host, btwId)
      if (!btwConv || btwConv.ownedBy !== 'helmx') { this.pendingReapRawKeys.add(item.key); continue }
      if (!isValidHydratableRecord(raw, btwId)) { this.pendingReapIds.add(btwId); continue }

      const parentConv = getConversationOrUndefined(this.deps.ctx.host, raw.parentConversationId)
      if (!parentConv) { this.pendingReapIds.add(btwId); continue }

      const inFlightTurn = isBusyStatus(btwConv.status)
      if (!inFlightTurn && idleTtlMs - (now - raw.lastActivityAt) <= 0) { this.pendingReapIds.add(btwId); continue }

      const candidate: HydrateCandidate = { record: raw, parentConv, btwConv, inFlightTurn }
      const existing = candidatesByParent.get(raw.parentConversationId)?.record
      if (existing) {
        const newer = raw.lastActivityAt - existing.lastActivityAt || raw.startedAt - existing.startedAt || btwId - existing.btwConversationId
        this.pendingReapIds.add(newer > 0 ? existing.btwConversationId : btwId)
        if (newer <= 0) continue
      }
      candidatesByParent.set(raw.parentConversationId, candidate)
    }

    for (const { record, parentConv, btwConv, inFlightTurn } of candidatesByParent.values()) {
      if (this.managedByParent.has(record.parentConversationId) || this.managedByChild.has(record.btwConversationId)) continue
      const effectiveProfileId = record.profileId?.trim() || btwConv.profileId
      const parentProfileId = record.parentProfileId?.trim() || parentConv.profileId
      const activeRun = inFlightTurn && record.timeout?.completionSeq === btwConv.completionSeq
        ? createRun(record.timeout) : undefined
      const session: ManagedBtwSession = {
        delegation: record.delegation, runId: record.runId, parentConversationId: record.parentConversationId, btwConversationId: record.btwConversationId,
        profileId: effectiveProfileId, parentProfileId,
        question: this.deps.ctx.host.redact(record.question), readOnly: record.readOnly === true, keepOpen: true,
        effectiveModel: btwConv.model, startedAt: record.startedAt,
        initialTempTitle: record.initialTempTitle,
        initialBaselineEntryId: record.initialBaselineEntryId || undefined,
        lastActivityAt: record.lastActivityAt, idleTimer: undefined, interruption: inFlightTurn ? undefined : record.interruption,
        releaseManage: undefined, inFlightTurn, activeRun,
      }
      this.register(session)
      this.setBtwDocPointer(session)
      if (inFlightTurn) { this.acquireManageLock(session); this.armRunTimer(session) }
      else this.armIdleTimer(session, Math.max(1_000, idleTtlMs - Math.max(0, now - session.lastActivityAt)))
    }
  }

  async reconcileOrphanedSessions(): Promise<void> {
    const reapIds = new Set(this.pendingReapIds)
    const rawKeysToDelete = this.pendingReapRawKeys
    this.pendingReapRawKeys = new Set()

    for (const item of listAllKvEntries(this.deps.kv)) {
      const btwId = (item.value as Partial<BtwKvRecord> | null | undefined)?.btwConversationId
      if (!isPositiveInt(btwId)) { rawKeysToDelete.add(item.key); continue }
      if (!this.managedByChild.has(btwId)) {
        reapIds.add(btwId)
        if (item.key !== String(btwId)) rawKeysToDelete.add(item.key)
      }
    }

    for (const btwId of reapIds) {
      if (this.stopping || this.managedByChild.has(btwId)) continue
      const conv = getConversationOrUndefined(this.deps.ctx.host, btwId)
      if (conv !== undefined && conv.ownedBy === 'helmx') {
        const record = this.deps.kv.get(String(btwId))
        if (!record) throw new HelmxError('btw_not_found', 'Missing temporary conversation record', 409)
        try { await this.deps.ctx.host.withDelegation(record.delegation, () => this.deleteBtwRecordAndSession(btwId)) }
        catch (detail) {
          if (!(detail instanceof HelmxError && detail.code === 'resource_forbidden')) throw detail
          reportPluginError(this.deps.ctx.host, { logTag: 'btw', title: `Cannot reap temporary conversation #${btwId}`, detail })
        }
      } else {
        this.pendingReapIds.delete(btwId)
        await this.deleteKvRecords([String(btwId)])
      }
    }

    if (rawKeysToDelete.size > 0 && !this.stopping) await this.deleteKvRecords(rawKeysToDelete)
  }

  async stopAll(): Promise<void> {
    this.stopping = true
    const isHostClosing = this.deps.ctx.host.isClosing === true
    const sessions = [...this.managedByChild.values()]
    this.pendingReapIds.clear()
    this.pendingReapRawKeys.clear()
    for (const session of sessions) await this.teardownSession(session, { kind: 'stop', isHostClosing })
    this.managedByParent.clear()
    this.managedByChild.clear()
    try { await this.deps.kv.flush() } catch { /* KV handle may be inactive during teardown */ }
  }
}
