/**
 * Stateful lifecycle & runner orchestration for `builtin:btw`:
 * - Resolves `#btw` targets back to their original parent conversation to prevent nested chains;
 * - Replaces any prior managed `#btw` on the parent before forking/creating;
 * - Inherits active read-only action guards (e.g. `builtin:plan`) across all turns;
 * - Unifies destroy / detach / stopAll teardown paths, supports idle TTL reaping, `keep`, `dismiss`, and `join`.
 */
import { randomUUID } from 'node:crypto'
import {
  CONVERSATION_ACTION_GUARD_CAPABILITY_ID, HelmxError, isPluginSummaryActive, isProfileOwnerActive,
  type ConversationActionGuardCapability, type ConversationEntry, type ConversationSummary,
  type HelmxPluginContext, type ModelCatalog, type PluginKvHandle, type PluginSessionDocHandle, type TurnOutcome,
} from '@helmx/protocol'
import { PROJECT_CONTEXT_CAPABILITY_ID, type ProjectContextCapability } from '../contracts.js'
import {
  asConversationEntryEvent, asDeletedConversationId, createKeyedQueue, errorMessageOf,
  getConversationOrUndefined, ignoreConversationNotFound, isConversationNotFoundError,
  listAllKvEntries, resolveCatalogExecutionMode,
} from '../shared-helpers.js'
import {
  BTW_ACTION_ASK, BTW_JOIN_REPORT_RENDERER, BTW_MAX_ERROR_CHARS, BTW_MAX_JOIN_PAYLOAD_CHARS,
  BTW_MAX_NOTE_CHARS, BTW_MAX_SELECTED_ITEMS, BTW_MAX_SELECTED_ITEM_CHARS, BTW_PLUGIN_ID,
  BTW_READ_ONLY_TOOLS, BTW_TAG, formatBtwTempTitle, normalizeBtwIdleTtlMs, normalizeBtwModel,
  normalizeBtwTimeoutMs, parseBtwAskQuery, resolvePromotedBtwTitle,
  type BtwAskInput, type BtwAskResult, type BtwDismissOutput, type BtwJoinInput, type BtwJoinOutput,
  type BtwKeepOutput, type BtwKvRecord, type BtwPluginConfig, type BtwSessionState, type BtwStopOutput,
  type BtwToolCallSummary,
} from './contracts.js'
import {
  BTW_DISALLOWED_SIDE_EFFECT_TOOLS, BTW_PLAN_MODE_SECTION, BTW_PLAN_MODE_SECTION_ID,
  buildCrossProfileBtwPrompt, extractBtwTurnSnapshot, extractEntryToolUpdates, extractLatestSettledAssistantReply,
  formatBtwJoinPayload, mergeToolCalls, parseUpstreamPlanView, sliceEntriesAfterBaseline, summarizeBtwJoinPreview,
  type UpstreamPlanContext,
} from './prompt.js'

const SETTLE_GRACE_MS = 2_000
const MAX_DETAIL_BACKFILL_PAGES = 5

interface ActiveBtwRun {
  readonly runId: string
  readonly startedAt: number
  baselineEntryId: number | undefined
  timer: ReturnType<typeof setTimeout> | undefined
  toolCalls: BtwToolCallSummary[]
  forcedOutcome: 'aborted' | 'timeout' | undefined
  settled: boolean
  finalizePromise: Promise<BtwAskResult> | undefined
  readonly settlePromise: Promise<BtwAskResult>
  resolveSettle: (result: BtwAskResult) => void
}

interface ManagedBtwSession {
  readonly runId: string
  readonly parentConversationId: number
  readonly btwConversationId: number
  readonly profileId: string
  readonly parentProfileId: string
  readonly crossProfile: boolean
  readonly question: string
  readonly readOnly: boolean
  readonly keepOpen: boolean
  readonly effectiveModel: string | undefined
  readonly prefixInherited: boolean
  readonly startedAt: number
  readonly initialTempTitle: string
  initialBaselineEntryId: number | undefined
  lastActivityAt: number
  idleTimer: ReturnType<typeof setTimeout> | undefined
  resumedTurnTimer: ReturnType<typeof setTimeout> | undefined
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
const isNotSupportedErr = (err: unknown): boolean =>
  err instanceof HelmxError && err.status === 501 && (err.code === 'unsupported' || err.code === 'not_supported')

function isSourceReadOnlyGuarded(ctx: HelmxPluginContext, parentConversationId: number): boolean {
  for (const provider of ctx.consume<ConversationActionGuardCapability>(CONVERSATION_ACTION_GUARD_CAPABILITY_ID)) {
    if (provider.pluginId === BTW_PLUGIN_ID || typeof provider.impl?.assertActionAllowed !== 'function') continue
    try {
      provider.impl.assertActionAllowed({ conversationId: parentConversationId, pluginId: BTW_PLUGIN_ID, actionId: BTW_ACTION_ASK, idempotent: false, surface: 'plugin' })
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
    typeof raw.initialTempTitle === 'string'
  )
}

function validateJoinInput(input: BtwJoinInput): { note?: string; selected?: string[] } {
  let note: string | undefined
  if (input.note !== undefined) {
    if (typeof input.note !== 'string') throw new HelmxError('validation_error', 'note must be a string', 400)
    const trimmed = input.note.trim()
    if (trimmed.length > BTW_MAX_NOTE_CHARS) throw new HelmxError('validation_error', `note must be within ${BTW_MAX_NOTE_CHARS} characters`, 400)
    if (trimmed !== '') note = trimmed
  }
  let selected: string[] | undefined
  if (input.selected !== undefined) {
    if (!Array.isArray(input.selected) || input.selected.length === 0 || input.selected.length > BTW_MAX_SELECTED_ITEMS) {
      throw new HelmxError('validation_error', `selected must be a non-empty array of 1..${BTW_MAX_SELECTED_ITEMS} strings`, 400)
    }
    selected = input.selected.map((rawItem) => {
      if (typeof rawItem !== 'string') throw new HelmxError('validation_error', 'every selected item must be a non-empty string', 400)
      const trimmed = rawItem.trim()
      if (trimmed === '' || trimmed.length > BTW_MAX_SELECTED_ITEM_CHARS) {
        throw new HelmxError('validation_error', `each selected item must be 1..${BTW_MAX_SELECTED_ITEM_CHARS} characters`, 400)
      }
      return trimmed
    })
  }
  return { ...(note !== undefined ? { note } : {}), ...(selected !== undefined ? { selected } : {}) }
}

function buildAskResult(
  session: ManagedBtwSession,
  run: ActiveBtwRun,
  fields: Partial<BtwAskResult> & { status: BtwAskResult['status']; includeBtwConversationId: boolean },
): BtwAskResult {
  return {
    id: run.runId,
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
    crossProfile: session.crossProfile,
    prefixInherited: session.prefixInherited,
    startedAt: run.startedAt,
    ...(fields.settledAt !== undefined ? { settledAt: fields.settledAt } : {}),
    ...(fields.durationMs !== undefined ? { durationMs: fields.durationMs } : {}),
    ...(fields.usage !== undefined ? { usage: fields.usage } : {}),
    ...(fields.error !== undefined ? { error: fields.error } : {}),
  }
}

const toSessionState = (s: ManagedBtwSession): BtwSessionState => ({
  id: s.runId, parentConversationId: s.parentConversationId, btwConversationId: s.btwConversationId,
  question: s.question, readOnly: s.readOnly, startedAt: s.startedAt, profileId: s.profileId, parentProfileId: s.parentProfileId,
  ...(s.initialBaselineEntryId !== undefined ? { baselineEntryId: s.initialBaselineEntryId } : {}),
})

const toKvRecord = (s: ManagedBtwSession): BtwKvRecord => ({
  runId: s.runId, parentConversationId: s.parentConversationId, btwConversationId: s.btwConversationId,
  question: s.question, readOnly: s.readOnly, keepOpen: s.keepOpen, startedAt: s.startedAt,
  lastActivityAt: s.lastActivityAt, initialTempTitle: s.initialTempTitle, profileId: s.profileId, parentProfileId: s.parentProfileId,
  ...(s.initialBaselineEntryId !== undefined ? { initialBaselineEntryId: s.initialBaselineEntryId } : {}),
})

export class BtwRunner {
  private readonly deps: BtwRunnerDeps
  private readonly managedByParent = new Map<number, ManagedBtwSession>()
  private readonly managedByChild = new Map<number, ManagedBtwSession>()
  // A detach leaves the host's last converged prompt intact until the next model request.
  private readonly projectPrefixes = new Set<number>()
  private readonly pendingReapIds = new Set<number>()
  private readonly pendingReapRawKeys = new Set<string>()
  private readonly parentQueue = createKeyedQueue<number>()
  private stopping = false

  constructor(deps: BtwRunnerDeps) { this.deps = deps }

  private scheduleTimer(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
    if (this.deps.scheduleTimer !== undefined) return this.deps.scheduleTimer(fn, ms)
    const handle = setTimeout(fn, ms)
    ;(handle as { unref?: () => void }).unref?.()
    return handle
  }

  private clearTimer(handle: ReturnType<typeof setTimeout> | undefined): void {
    if (handle === undefined) return
    if (this.deps.clearScheduledTimer !== undefined) this.deps.clearScheduledTimer(handle)
    else clearTimeout(handle)
  }

  private clearRunTimer(run: ActiveBtwRun | undefined): void {
    if (run?.timer !== undefined) { this.clearTimer(run.timer); run.timer = undefined }
  }

  private clearSessionTimers(session: ManagedBtwSession): void {
    if (session.idleTimer !== undefined) { this.clearTimer(session.idleTimer); session.idleTimer = undefined }
    if (session.resumedTurnTimer !== undefined) { this.clearTimer(session.resumedTurnTimer); session.resumedTurnTimer = undefined }
  }

  private effectiveIdleTtlMs(): number {
    if (typeof this.deps.idleTtlMs === 'number' && Number.isFinite(this.deps.idleTtlMs) && this.deps.idleTtlMs > 0) return Math.trunc(this.deps.idleTtlMs)
    return normalizeBtwIdleTtlMs(this.deps.getConfig().idleTtlMs)
  }

  setStopping(stopping: boolean): void { this.stopping = stopping }
  isManagedBtwConversation(conversationId: number): boolean { return this.managedByChild.has(conversationId) }
  isReadOnlyBtwConversation(conversationId: number): boolean {
    const s = this.managedByChild.get(conversationId)
    return s !== undefined && (s.readOnly || isSourceReadOnlyGuarded(this.deps.ctx, s.parentConversationId))
  }

  assertAgentSpawnAllowed(parentConversationId: number): void {
    if (!this.managedByChild.has(parentConversationId)) return
    throw new HelmxError('btw_spawn_forbidden', `Cannot spawn subagents or workflows from temporary /btw conversation #${parentConversationId}`, 409, { conversationId: parentConversationId })
  }

  liveTaskLabels(): string[] {
    const labels: string[] = []
    for (const s of this.managedByChild.values()) {
      if (s.inFlightTurn || s.activeRun !== undefined) labels.push(`btw:${s.parentConversationId}->${s.btwConversationId}`)
    }
    return labels
  }

  inUseItems(): Array<{ kind: string; id: string; label: string }> {
    const items: Array<{ kind: string; id: string; label: string }> = []
    for (const s of this.managedByChild.values()) {
      if (s.inFlightTurn || s.activeRun !== undefined) continue
      items.push({ kind: 'btw_session', id: String(s.btwConversationId), label: `Temporary /btw session #${s.btwConversationId} (parent #${s.parentConversationId})` })
    }
    return items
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
    if (session.idleTimer !== undefined) { this.clearTimer(session.idleTimer); session.idleTimer = undefined }
    if (!session.keepOpen || this.stopping || session.inFlightTurn || session.activeRun !== undefined) return
    if (this.managedByChild.get(session.btwConversationId) !== session) return
    session.idleTimer = this.scheduleTimer(() => {
      session.idleTimer = undefined
      void this.handleIdleTimeout(session).catch(() => undefined)
    }, delayMs ?? this.effectiveIdleTtlMs())
  }

  private armResumedTurnTimer(session: ManagedBtwSession): void {
    if (session.resumedTurnTimer !== undefined) { this.clearTimer(session.resumedTurnTimer); session.resumedTurnTimer = undefined }
    if (this.stopping || !session.inFlightTurn || session.activeRun !== undefined || this.managedByChild.get(session.btwConversationId) !== session) return
    session.resumedTurnTimer = this.scheduleTimer(() => {
      session.resumedTurnTimer = undefined
      if (this.stopping || this.managedByChild.get(session.btwConversationId) !== session || !session.inFlightTurn) return
      void this.deps.ctx.host.abortConversationGuarded(session.btwConversationId, { expectedOwnership: 'helmx' }).catch(() => undefined)
    }, normalizeBtwTimeoutMs(this.deps.getConfig().timeoutMs))
  }

  private touchSessionActivity(session: ManagedBtwSession): void {
    if (this.managedByChild.get(session.btwConversationId) !== session) return
    session.lastActivityAt = this.deps.now()
    if (session.keepOpen) {
      try {
        this.deps.kv.set(String(session.btwConversationId), toKvRecord(session))
        void this.deps.kv.flush().catch(() => undefined)
      } catch { /* KV handle may be inactive during shutdown */ }
      if (!session.inFlightTurn && session.activeRun === undefined) this.armIdleTimer(session)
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
    this.clearSessionTimers(session)
    if (this.managedByParent.get(session.parentConversationId) === session) this.managedByParent.delete(session.parentConversationId)
    if (this.managedByChild.get(session.btwConversationId) === session) this.managedByChild.delete(session.btwConversationId)
  }

  private async deleteKvRecordSafe(btwId: number): Promise<void> {
    try { this.deps.kv.delete(String(btwId)); await this.deps.kv.flush() } catch { /* KV handle may be torn down */ }
  }

  private resolveRunIfUnsettled(
    session: ManagedBtwSession,
    run: ActiveBtwRun | undefined,
    fields: Partial<BtwAskResult> & { status: BtwAskResult['status']; includeBtwConversationId: boolean },
  ): void {
    if (run === undefined || run.settled) return
    run.settled = true
    const settledAt = this.deps.now()
    run.resolveSettle(buildAskResult(session, run, { ...fields, settledAt, durationMs: Math.max(0, settledAt - run.startedAt) }))
  }

  private async deleteBtwRecordAndSession(btwId: number, session?: ManagedBtwSession): Promise<void> {
    if (session !== undefined) this.releaseManageLock(session)
    try {
      await this.deps.ctx.host.deleteConversationGuarded(btwId, { expectedOwnership: 'helmx' }, { allowActive: true })
    } catch (err: unknown) {
      if (!isConversationNotFoundError(err)) {
        if (err instanceof HelmxError && err.code === 'ownership_conflict') await this.deleteKvRecordSafe(btwId)
        return
      }
    }
    await this.deleteKvRecordSafe(btwId)
  }

  /** Unified teardown for detach (keep/external-flip), destroy (dismiss/idle/rollback/parent-deleted), and stopAll. */
  private async teardownSession(session: ManagedBtwSession, mode: TeardownMode): Promise<void> {
    if (mode.kind === 'detach') {
      this.detachSessionMaps(session)
      this.releaseManageLock(session)
      this.clearBtwDocPointer(session.parentConversationId, session.btwConversationId)
      await this.deleteKvRecordSafe(session.btwConversationId)
      return
    }
    const run = session.activeRun
    this.clearRunTimer(run)
    const wasInFlight = session.inFlightTurn || run !== undefined
    session.activeRun = undefined
    session.inFlightTurn = false
    this.detachSessionMaps(session)

    if (mode.kind === 'stop') {
      this.releaseManageLock(session)
      if (!mode.isHostClosing) {
        this.clearBtwDocPointer(session.parentConversationId, session.btwConversationId)
        try { this.deps.kv.set(String(session.btwConversationId), { ...toKvRecord(session), orphaned: true }) } catch { /* KV inactive */ }
      }
      this.resolveRunIfUnsettled(session, run, { status: run?.forcedOutcome ?? 'aborted', includeBtwConversationId: mode.isHostClosing && session.keepOpen })
      return
    }

    if (mode.abortIfInFlight && wasInFlight) {
      try { await this.deps.ctx.host.abortConversationGuarded(session.btwConversationId, { expectedOwnership: 'helmx' }) } catch { /* ignore already-idle/missing */ }
    }
    await this.deleteBtwRecordAndSession(session.btwConversationId, session)
    this.clearBtwDocPointer(session.parentConversationId, session.btwConversationId)
    this.resolveRunIfUnsettled(session, run, {
      status: mode.error !== undefined ? 'error' : (run?.forcedOutcome ?? 'aborted'),
      includeBtwConversationId: false,
      ...(mode.error !== undefined ? { error: mode.error } : {}),
    })
  }

  private async fetchTurnEntries(btwId: number, baselineEntryId: number | undefined): Promise<ConversationEntry[]> {
    try {
      const firstPage = await this.deps.ctx.host.getConversationDetail(btwId, { limit: 200 })
      const chunks: ConversationEntry[][] = [firstPage.entries]
      const firstSlice = sliceEntriesAfterBaseline(firstPage.entries, baselineEntryId)
      if (firstSlice.found) return firstSlice.entries
      let cursor = firstPage.nextCursor
      for (let pages = 1; cursor !== undefined && pages < MAX_DETAIL_BACKFILL_PAGES; pages += 1) {
        const page = await this.deps.ctx.host.getConversationDetail(btwId, { limit: 200, cursor })
        chunks.unshift(page.entries)
        const slice = sliceEntriesAfterBaseline(page.entries, baselineEntryId)
        if (slice.found) return [...slice.entries, ...chunks.slice(1).flat()]
        cursor = page.nextCursor
      }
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
    if (run.finalizePromise !== undefined) return run.finalizePromise
    run.finalizePromise = (async () => {
      this.clearRunTimer(run)
      run.settled = true
      if (session.activeRun === run) session.activeRun = undefined
      session.inFlightTurn = false

      const settledAt = this.deps.now()
      const redact = (text: string): string => this.deps.ctx.host.redact(text)
      let extracted: ReturnType<typeof extractBtwTurnSnapshot> = { answer: '', toolCalls: [] }
      try {
        extracted = extractBtwTurnSnapshot(await this.fetchTurnEntries(session.btwConversationId, run.baselineEntryId), redact)
      } catch { /* keep fallback empty answer/tools if detail read raced deletion */ } finally {
        this.releaseManageLock(session)
        if (!session.keepOpen) {
          this.detachSessionMaps(session)
          await this.deleteBtwRecordAndSession(session.btwConversationId, session)
        }
      }

      const stillManaged = session.keepOpen && this.managedByChild.get(session.btwConversationId) === session
      if (stillManaged) this.touchSessionActivity(session)

      const finalStatus: BtwAskResult['status'] =
        run.forcedOutcome === 'timeout' ? 'timeout'
          : run.forcedOutcome === 'aborted' || outcome === 'aborted' ? 'aborted'
            : outcome === 'failed' ? 'error' : 'completed'

      const fallbackAnswer = assistantText?.trim() ? redact(assistantText.trim()) : ''
      const rawError = turnError?.trim() || extracted.error
      const safeError = rawError ? redact(rawError).slice(0, BTW_MAX_ERROR_CHARS) : undefined

      const result = buildAskResult(session, run, {
        status: finalStatus,
        includeBtwConversationId: stillManaged,
        answer: extracted.answer !== '' ? extracted.answer : fallbackAnswer,
        toolCalls: mergeToolCalls(run.toolCalls, extracted.toolCalls),
        settledAt,
        durationMs: Math.max(0, settledAt - run.startedAt),
        ...(extracted.usage !== undefined ? { usage: extracted.usage } : {}),
        ...(finalStatus !== 'completed' && safeError !== undefined ? { error: safeError } : {}),
      })
      run.resolveSettle(result)
      return result
    })()
    return run.finalizePromise
  }

  private async cancelActiveRun(session: ManagedBtwSession, run: ActiveBtwRun, reason: 'aborted' | 'timeout'): Promise<BtwAskResult> {
    if (run.forcedOutcome === undefined) run.forcedOutcome = reason
    this.clearRunTimer(run)
    if (run.finalizePromise !== undefined) return run.finalizePromise
    try { await this.deps.ctx.host.abortConversationGuarded(session.btwConversationId, { expectedOwnership: 'helmx' }) } catch { /* may already be settled */ }
    let graceTimer: ReturnType<typeof setTimeout> | undefined
    const settled = await Promise.race([
      run.settlePromise,
      new Promise<null>((resolve) => { graceTimer = setTimeout(() => resolve(null), SETTLE_GRACE_MS) }),
    ])
    if (graceTimer !== undefined) clearTimeout(graceTimer)
    return settled ?? this.finalizeActiveRun(session, run, reason === 'timeout' ? 'failed' : 'aborted')
  }

  private async handleIdleTimeout(session: ManagedBtwSession): Promise<void> {
    const shouldSkip = (): boolean =>
      this.stopping || this.managedByChild.get(session.btwConversationId) !== session || session.inFlightTurn || session.activeRun !== undefined
    if (shouldSkip()) return
    await this.parentQueue.enqueue(session.parentConversationId, async () => {
      if (shouldSkip()) return
      const conv = getConversationOrUndefined(this.deps.ctx.host, session.btwConversationId)
      if (conv === undefined || conv.ownedBy !== 'helmx') { await this.teardownSession(session, { kind: 'detach' }); return }
      if (isBusyStatus(conv.status)) return
      await this.teardownSession(session, { kind: 'destroy', abortIfInFlight: true })
    })
  }

  private async readParentPlanContext(parentConversationId: number): Promise<UpstreamPlanContext | undefined> {
    const planPlugin = this.deps.ctx.host.listPlugins().find((p) => p.id === 'builtin:plan')
    if (planPlugin === undefined || !isPluginSummaryActive(planPlugin)) return undefined
    try {
      return parseUpstreamPlanView(await this.deps.ctx.host.invokeAction('builtin:plan', 'get', { conversationId: parentConversationId }, { conversationId: parentConversationId }))
    } catch { return undefined }
  }

  /** Reject external agent_turn models before mutating state: they carry native write tools that bypass kernel read-only filters. */
  private async guardAgentTurnModel(
    parent: ConversationSummary,
    effectiveModel: string | undefined,
    isCrossProfile: boolean,
    crossTargetProfileModel: string | undefined,
  ): Promise<void> {
    if (typeof this.deps.ctx.host.listModels !== 'function') return
    let catalog: ModelCatalog | undefined
    try { catalog = await this.deps.ctx.host.listModels() } catch (err) { if (!isNotSupportedErr(err)) throw err }
    if (catalog === undefined) return

    let candidateModel = effectiveModel
    if (candidateModel === undefined) {
      if (isCrossProfile) {
        candidateModel = crossTargetProfileModel || catalog.defaultModel?.trim() || undefined
      } else {
        let parentProfileModel: string | undefined
        if (!parent.model?.trim() && typeof this.deps.ctx.host.profiles?.get === 'function') {
          try { parentProfileModel = (await this.deps.ctx.host.profiles.get(parent.profileId))?.model?.trim() || undefined }
          catch (err) { if (!isNotSupportedErr(err)) throw err }
        }
        candidateModel = parent.model?.trim() || parentProfileModel || catalog.defaultModel?.trim() || undefined
      }
    }
    if (candidateModel !== undefined && resolveCatalogExecutionMode(catalog, candidateModel) === 'agent_turn') {
      throw new HelmxError(
        'btw_agent_turn_model_unsupported',
        `Cannot run read-only /btw with external agent_turn model '${candidateModel}': external agents include native write tools that cannot be restricted by kernel tool filters; configure a dedicated read-only LLM model in builtin:btw settings (or pass --model <provider/model>)`,
        409,
        { parentConversationId: parent.id, model: candidateModel },
      )
    }
  }

  private get projectProvider() {
    return this.deps.ctx.consume<ProjectContextCapability>(PROJECT_CONTEXT_CAPABILITY_ID)[0]
  }

  handleTurnContext(conversationId: number): void {
    if (this.projectProvider?.impl.resolve(conversationId)) this.projectPrefixes.add(conversationId)
    else this.projectPrefixes.delete(conversationId)
  }

  async ask(targetConversationId: number, input: BtwAskInput): Promise<BtwAskResult> {
    if (this.stopping) throw new HelmxError('plugin_stopping', 'builtin:btw plugin is stopping', 409)
    const parsedQuery = parseBtwAskQuery(input.question, input.profileId)
    const rawQuestion = parsedQuery.question
    const keepOpen = input.keepOpen === true
    const parentConversationId = this.resolveParentId(targetConversationId)

    const { session, run } = await this.parentQueue.enqueue(parentConversationId, async () => {
      if (this.stopping) throw new HelmxError('plugin_stopping', 'builtin:btw plugin is stopping', 409)
      const parent = this.deps.ctx.host.getConversation(parentConversationId)
      const projects = this.projectProvider
      const project = projects?.impl.resolve(parentConversationId)
      const config = this.deps.getConfig()
      const effectiveModel = normalizeBtwModel(input.model) ?? normalizeBtwModel(config.model)
      const timeoutMs = normalizeBtwTimeoutMs(input.timeoutMs, normalizeBtwTimeoutMs(config.timeoutMs))
      const effectiveProfileId = parsedQuery.profileId ?? parent.profileId
      const isCrossProfile = effectiveProfileId !== parent.profileId

      let resolvedCrossTarget: { nodeId: string; sourceCwd: string } | undefined
      let crossParentEntries: ConversationEntry[] = []
      let crossPlanContext: UpstreamPlanContext | undefined
      let crossTargetProfileModel: string | undefined

      if (isCrossProfile) {
        const targetProfile = await this.deps.ctx.host.profiles.get(effectiveProfileId)
        if (targetProfile === undefined) throw new HelmxError('not_found', `Profile '${effectiveProfileId}' not found`, 404, { profileId: effectiveProfileId })
        crossTargetProfileModel = targetProfile.model?.trim() || undefined
        const activePluginIds = new Set(this.deps.ctx.host.listPlugins().filter(isPluginSummaryActive).map((p) => p.id))
        if (!isProfileOwnerActive(targetProfile.managedByPlugin, activePluginIds)) {
          throw new HelmxError(
            'profile_owner_inactive',
            `Profile '${effectiveProfileId}' is unavailable because its managing plugin '${targetProfile.managedByPlugin ?? 'unknown'}' is inactive`,
            409,
            { profileId: effectiveProfileId, ...(targetProfile.managedByPlugin !== undefined ? { managedByPlugin: targetProfile.managedByPlugin } : {}) },
          )
        }
        resolvedCrossTarget = await this.deps.ctx.host.resolveSpawnTarget({ parentConversationId, profileId: effectiveProfileId, fork: false })
        crossParentEntries = (await this.deps.ctx.host.getConversationDetail(parentConversationId, { limit: 100 })).entries
        crossPlanContext = await this.readParentPlanContext(parentConversationId)
      }

      await this.guardAgentTurnModel(parent, effectiveModel, isCrossProfile, crossTargetProfileModel)

      if (project?.archivedAt !== undefined) {
        throw new HelmxError('project_archived', `Restore project '${project.name}' before opening /btw`, 409)
      }
      const existing = this.managedByParent.get(parentConversationId)
      if (existing !== undefined) await this.teardownSession(existing, { kind: 'destroy', abortIfInFlight: true })

      const readOnly = isSourceReadOnlyGuarded(this.deps.ctx, parentConversationId)
      const requestInheritPrefix = !isCrossProfile && !readOnly && !project && !this.projectPrefixes.has(parentConversationId)
        && (effectiveModel === undefined || effectiveModel === parent.model)
      const tempTitle = formatBtwTempTitle(rawQuestion, isCrossProfile ? effectiveProfileId : undefined)

      let btwSummary: ConversationSummary
      let forkedFromHistory = false
      if (isCrossProfile) {
        btwSummary = await this.deps.ctx.host.createConversation({
          profileId: effectiveProfileId, cwd: resolvedCrossTarget!.sourceCwd, nodeId: resolvedCrossTarget!.nodeId,
          ...(effectiveModel !== undefined ? { model: effectiveModel } : {}), title: tempTitle, ownedBy: 'helmx', tags: [BTW_TAG],
        })
      } else {
        try {
          btwSummary = await this.deps.ctx.host.forkConversation(parentConversationId, { ownedBy: 'helmx', title: tempTitle, inheritPromptPrefix: requestInheritPrefix })
          forkedFromHistory = true
        } catch (err: unknown) {
          if (!(err instanceof HelmxError) || err.code !== 'fork_empty_history') throw err
          btwSummary = await this.deps.ctx.host.createConversation({
            profileId: parent.profileId, cwd: parent.cwd, nodeId: parent.nodeId, model: effectiveModel ?? parent.model,
            ...(parent.thinkingLevel !== undefined ? { thinkingLevel: parent.thinkingLevel } : {}), title: tempTitle, ownedBy: 'helmx',
          })
        }
      }

      const btwId = btwSummary.id
      let resolveSettle!: (result: BtwAskResult) => void
      const settlePromise = new Promise<BtwAskResult>((resolve) => { resolveSettle = resolve })
      const startedAt = this.deps.now()
      const runId = randomUUID()
      const runRecord: ActiveBtwRun = {
        runId, startedAt, baselineEntryId: undefined, timer: undefined, toolCalls: [], forcedOutcome: undefined,
        settled: false, finalizePromise: undefined, settlePromise, resolveSettle,
      }
      const sessionRecord: ManagedBtwSession = {
        runId, parentConversationId, btwConversationId: btwId, profileId: effectiveProfileId, parentProfileId: parent.profileId,
        crossProfile: isCrossProfile, question: this.deps.ctx.host.redact(rawQuestion), readOnly, keepOpen,
        effectiveModel: effectiveModel ?? btwSummary.model ?? (isCrossProfile ? undefined : parent.model),
        prefixInherited: !isCrossProfile && forkedFromHistory && requestInheritPrefix,
        startedAt, initialTempTitle: tempTitle, initialBaselineEntryId: undefined, lastActivityAt: startedAt,
        idleTimer: undefined, resumedTurnTimer: undefined, releaseManage: undefined, inFlightTurn: true, activeRun: runRecord,
      }
      this.managedByParent.set(parentConversationId, sessionRecord)
      this.managedByChild.set(btwId, sessionRecord)

      try {
        this.acquireManageLock(sessionRecord)
        this.deps.kv.set(String(btwId), toKvRecord(sessionRecord))
        await this.deps.kv.flush()

        // Cross-profile and empty-history conversations bypass the fork initializer.
        if (projects && project && !forkedFromHistory) {
          await this.deps.ctx.host.invokeAction(projects.pluginId, 'attach', { projectId: project.id, conversationId: btwId })
        }

        const needsTag = !btwSummary.tags.includes(BTW_TAG)
        const needsModel = effectiveModel !== undefined && btwSummary.model !== effectiveModel
        if (needsTag || needsModel) {
          await this.deps.ctx.host.updateConversationGuarded(
            btwId,
            { ...(needsTag ? { tags: [...btwSummary.tags, BTW_TAG] } : {}), ...(needsModel ? { model: effectiveModel } : {}) },
            { expectedOwnership: 'helmx' },
          )
        }

        const baseline = await this.deps.ctx.host.getConversationDetail(btwId, { limit: 1 })
        const baselineId = baseline.entries[baseline.entries.length - 1]?.id
        runRecord.baselineEntryId = baselineId
        sessionRecord.initialBaselineEntryId = baselineId
        if (baselineId !== undefined) {
          this.deps.kv.set(String(btwId), toKvRecord(sessionRecord))
          await this.deps.kv.flush()
        }
        if (keepOpen) this.setBtwDocPointer(sessionRecord)

        runRecord.timer = this.scheduleTimer(() => {
          runRecord.timer = undefined
          void this.cancelActiveRun(sessionRecord, runRecord, 'timeout').catch(() => undefined)
        }, timeoutMs)

        const submittedText = isCrossProfile
          ? buildCrossProfileBtwPrompt({
              parentConversationId, parentProfileId: parent.profileId, targetProfileId: effectiveProfileId,
              parentEntries: crossParentEntries, ...(crossPlanContext !== undefined ? { plan: crossPlanContext } : {}),
              question: rawQuestion, redact: (text) => this.deps.ctx.host.redact(text),
            })
          : rawQuestion

        const current = this.projectProvider?.impl
        if (current?.resolve(parentConversationId)?.id !== project?.id || current?.resolve(btwId)?.id !== project?.id) {
          throw new HelmxError('project_membership_changed', 'Project membership changed while opening /btw. Retry the question.', 409)
        }
        await this.deps.ctx.host.submitInputGuarded(btwId, submittedText, { origin: 'agent', whenBusy: 'reject', requestId: `btw:${runId}` }, { expectedOwnership: 'helmx' })
        return { session: sessionRecord, run: runRecord }
      } catch (err: unknown) {
        await this.teardownSession(sessionRecord, {
          kind: 'destroy', abortIfInFlight: false,
          error: this.deps.ctx.host.redact(errorMessageOf(err)).slice(0, BTW_MAX_ERROR_CHARS),
        })
        throw err
      }
    })

    return input.wait === false ? buildAskResult(session, run, { status: 'working', includeBtwConversationId: true }) : run.settlePromise
  }

  async stop(targetConversationId: number): Promise<BtwStopOutput> {
    const session = this.findManagedByTarget(targetConversationId)
    if (session === undefined) return { stopped: false, keptOpen: false }
    if (session.activeRun !== undefined) {
      const result = await this.cancelActiveRun(session, session.activeRun, 'aborted')
      const stillOpen = session.keepOpen && this.managedByChild.get(session.btwConversationId) === session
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
    const session = this.findManagedByTarget(targetConversationId)
    if (session === undefined) {
      let hadDoc = false
      try {
        if (this.deps.btwDoc.get(targetConversationId) !== null) { hadDoc = true; this.deps.btwDoc.delete(targetConversationId) }
      } catch { /* ignore if conversation doesn't exist */ }
      return { dismissed: hadDoc }
    }
    return this.parentQueue.enqueue(session.parentConversationId, async () => {
      if (this.managedByChild.get(session.btwConversationId) !== session) return { dismissed: false }
      const btwId = session.btwConversationId
      await this.teardownSession(session, { kind: 'destroy', abortIfInFlight: true })
      return { dismissed: true, btwConversationId: btwId }
    })
  }

  async keep(targetConversationId: number): Promise<BtwKeepOutput> {
    const session = this.findManagedByTarget(targetConversationId)
    if (session === undefined) return { kept: false }
    return this.parentQueue.enqueue(session.parentConversationId, async () => {
      if (this.managedByChild.get(session.btwConversationId) !== session) return { kept: false }
      const btwId = session.btwConversationId
      const run = session.activeRun
      this.clearRunTimer(run)
      const conv = getConversationOrUndefined(this.deps.ctx.host, btwId)
      if (conv === undefined) { await this.teardownSession(session, { kind: 'detach' }); return { kept: false } }

      session.activeRun = undefined
      session.inFlightTurn = false
      await this.teardownSession(session, { kind: 'detach' })

      const nextTags = conv.tags.filter((tag) => tag !== BTW_TAG)
      const nextTitle = resolvePromotedBtwTitle(conv.title, session.initialTempTitle)
      if (nextTags.length !== conv.tags.length || nextTitle !== conv.title) {
        await this.deps.ctx.host.updateConversation(btwId, {
          ...(nextTags.length !== conv.tags.length ? { tags: nextTags } : {}),
          ...(nextTitle !== conv.title ? { title: nextTitle } : {}),
        })
      }
      this.deps.ctx.host.markConversationOwnership(btwId, 'human')
      this.resolveRunIfUnsettled(session, run, { status: 'completed', includeBtwConversationId: true })
      return { kept: true, conversationId: btwId, title: nextTitle }
    })
  }

  async join(targetConversationId: number, input: BtwJoinInput = {}): Promise<BtwJoinOutput> {
    if (this.stopping) throw new HelmxError('plugin_stopping', 'builtin:btw plugin is stopping', 409)
    const { note: normalizedNote, selected: normalizedSelected } = validateJoinInput(input)
    const session = this.findManagedByTarget(targetConversationId)
    if (session === undefined) throw new HelmxError('btw_not_found', `No active /btw session found for conversation #${targetConversationId}`, 404, { conversationId: targetConversationId })

    return this.parentQueue.enqueue(session.parentConversationId, async () => {
      if (this.stopping) throw new HelmxError('plugin_stopping', 'builtin:btw plugin is stopping', 409)
      if (this.managedByChild.get(session.btwConversationId) !== session) {
        throw new HelmxError('btw_not_found', `No active /btw session found for conversation #${targetConversationId}`, 404, { conversationId: targetConversationId })
      }
      const btwConv = getConversationOrUndefined(this.deps.ctx.host, session.btwConversationId)
      if (btwConv === undefined) {
        await this.teardownSession(session, { kind: 'detach' })
        throw new HelmxError('btw_not_found', `Temporary /btw conversation #${session.btwConversationId} no longer exists`, 404, { btwConversationId: session.btwConversationId })
      }
      this.deps.ctx.host.getConversation(session.parentConversationId)
      if (session.inFlightTurn || session.activeRun !== undefined || isBusyStatus(btwConv.status)) {
        throw new HelmxError('btw_in_flight', `Cannot join /btw conversation #${session.btwConversationId} while it is ${btwConv.status === 'blocked' ? 'blocked' : 'working'}`, 409, { btwConversationId: session.btwConversationId, status: btwConv.status })
      }

      const redact = (text: string): string => this.deps.ctx.host.redact(text)
      const latestReply = extractLatestSettledAssistantReply(await this.fetchTurnEntries(session.btwConversationId, session.initialBaselineEntryId), redact)
      if (latestReply === '') {
        throw new HelmxError('btw_no_reply', `No settled assistant reply available yet in /btw conversation #${session.btwConversationId}`, 409, { btwConversationId: session.btwConversationId })
      }

      const safeNote = normalizedNote !== undefined ? redact(normalizedNote) : undefined
      const safeSelected = normalizedSelected?.map(redact)
      const fromProfileId = btwConv.profileId || session.profileId
      const bodyForDisplay = safeSelected !== undefined ? safeSelected.map((item) => `- ${item}`).join('\n') : latestReply
      const boundedExcerpt = bodyForDisplay.length <= BTW_MAX_JOIN_PAYLOAD_CHARS ? bodyForDisplay : `${bodyForDisplay.slice(0, BTW_MAX_JOIN_PAYLOAD_CHARS - 1).trimEnd()}…`

      const payload = formatBtwJoinPayload({
        fromProfileId, btwConversationId: session.btwConversationId, question: session.question, body: latestReply,
        ...(safeNote !== undefined ? { note: safeNote } : {}), ...(safeSelected !== undefined ? { selected: safeSelected } : {}),
      })
      const summary = summarizeBtwJoinPreview({
        ...(safeNote !== undefined ? { note: safeNote } : {}), ...(safeSelected !== undefined ? { selected: safeSelected } : {}), body: latestReply,
      })

      const shouldDismiss = input.dismiss === true
      const requestId = `btw-join:${session.runId}:${randomUUID()}`
      await this.deps.ctx.host.deliverAgentReport(session.parentConversationId, payload, {
        whenBusy: 'followUp', requestId,
        meta: {
          renderer: BTW_JOIN_REPORT_RENDERER, fromProfileId, parentProfileId: session.parentProfileId,
          btwConversationId: session.btwConversationId, question: session.question,
          ...(safeNote !== undefined ? { note: safeNote } : {}),
          ...(safeSelected !== undefined ? { selected: safeSelected, selectedCount: safeSelected.length } : {}),
          excerpt: boundedExcerpt, summary, dismissed: shouldDismiss,
        },
      })

      if (shouldDismiss) await this.teardownSession(session, { kind: 'destroy', abortIfInFlight: true })
      else this.touchSessionActivity(session)

      return {
        joined: true, parentConversationId: session.parentConversationId, btwConversationId: session.btwConversationId,
        fromProfileId, dismissed: shouldDismiss, requestId,
        ...(safeSelected !== undefined ? { selectedCount: safeSelected.length } : {}),
      }
    })
  }

  handleTurnSettled(conversationId: number, outcome: TurnOutcome, error?: string, assistantText?: string): void {
    if (this.stopping) return
    const session = this.managedByChild.get(conversationId)
    if (session === undefined) return
    if (session.activeRun !== undefined) {
      void this.finalizeActiveRun(session, session.activeRun, outcome, error, assistantText).catch(() => undefined)
      return
    }
    if (session.resumedTurnTimer !== undefined) { this.clearTimer(session.resumedTurnTimer); session.resumedTurnTimer = undefined }
    session.inFlightTurn = false
    this.releaseManageLock(session)
    this.touchSessionActivity(session)
  }

  handleConversationUpsert(payload: unknown): void {
    if (this.stopping) return
    const conv = asConversationUpsertSummary(payload)
    if (conv === undefined) return
    const session = this.managedByChild.get(conv.id)
    if (session === undefined) return
    if (conv.ownedBy !== 'helmx') {
      session.inFlightTurn = false
      void this.teardownSession(session, { kind: 'detach' })
      return
    }
    if (isBusyStatus(conv.status)) {
      session.inFlightTurn = true
      this.acquireManageLock(session)
      if (session.idleTimer !== undefined) { this.clearTimer(session.idleTimer); session.idleTimer = undefined }
      return
    }
    if (session.activeRun === undefined) {
      const wasInFlight = session.inFlightTurn
      if (session.resumedTurnTimer !== undefined) { this.clearTimer(session.resumedTurnTimer); session.resumedTurnTimer = undefined }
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
    if (session.activeRun !== undefined && !session.activeRun.settled) {
      const rawEntry = (payload as { entry: ConversationEntry }).entry
      if (rawEntry.id !== session.activeRun.baselineEntryId) {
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
    this.projectPrefixes.delete(conversationId)
    const childSession = this.managedByChild.get(conversationId)
    if (childSession !== undefined) {
      const run = childSession.activeRun
      childSession.inFlightTurn = false
      await this.teardownSession(childSession, { kind: 'detach' })
      if (run !== undefined && run.finalizePromise === undefined) await this.finalizeActiveRun(childSession, run, 'aborted')
      return
    }
    const parentSession = this.managedByParent.get(conversationId)
    if (parentSession !== undefined) await this.teardownSession(parentSession, { kind: 'destroy', abortIfInFlight: true })
  }

  filterBeforeTurn(turn: {
    conversation: { id: number }
    tools: ReadonlyArray<{ name: string }>
    sections: ReadonlyArray<{ id: string; text: string }>
  }): { tools: Array<{ name: string }>; sections: Array<{ id: string; text: string }> } | undefined {
    const session = this.managedByChild.get(turn.conversation.id)
    if (session === undefined) return undefined
    if (session.readOnly || isSourceReadOnlyGuarded(this.deps.ctx, session.parentConversationId)) {
      return {
        tools: turn.tools.filter((tool) => BTW_READ_ONLY_TOOLS.has(tool.name) && !BTW_DISALLOWED_SIDE_EFFECT_TOOLS.has(tool.name)),
        sections: [...turn.sections.filter((s) => s.id !== BTW_PLAN_MODE_SECTION_ID), { id: BTW_PLAN_MODE_SECTION_ID, text: BTW_PLAN_MODE_SECTION }],
      }
    }
    const tools = turn.tools.filter((tool) => !BTW_DISALLOWED_SIDE_EFFECT_TOOLS.has(tool.name))
    return tools.length === turn.tools.length ? undefined : { tools, sections: [...turn.sections] }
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
      if (!isValidHydratableRecord(raw, btwId)) { this.pendingReapIds.add(btwId); continue }

      const parentConv = getConversationOrUndefined(this.deps.ctx.host, raw.parentConversationId)
      const btwConv = parentConv ? getConversationOrUndefined(this.deps.ctx.host, btwId) : undefined
      if (!parentConv || !btwConv || btwConv.ownedBy !== 'helmx') { this.pendingReapIds.add(btwId); continue }

      const inFlightTurn = isBusyStatus(btwConv.status)
      if (!inFlightTurn && idleTtlMs - (now - raw.lastActivityAt) <= 0) { this.pendingReapIds.add(btwId); continue }

      const candidate: HydrateCandidate = { record: raw, parentConv, btwConv, inFlightTurn }
      const existing = candidatesByParent.get(raw.parentConversationId)
      if (existing !== undefined) {
        const isNewer =
          raw.lastActivityAt > existing.record.lastActivityAt ||
          (raw.lastActivityAt === existing.record.lastActivityAt &&
            (raw.startedAt > existing.record.startedAt || (raw.startedAt === existing.record.startedAt && btwId > existing.record.btwConversationId)))
        if (isNewer) { this.pendingReapIds.add(existing.record.btwConversationId); candidatesByParent.set(raw.parentConversationId, candidate) }
        else this.pendingReapIds.add(btwId)
      } else {
        candidatesByParent.set(raw.parentConversationId, candidate)
      }
    }

    for (const { record, parentConv, btwConv, inFlightTurn } of candidatesByParent.values()) {
      if (this.managedByParent.has(record.parentConversationId) || this.managedByChild.has(record.btwConversationId)) continue
      const effectiveProfileId = record.profileId?.trim() || btwConv.profileId
      const parentProfileId = record.parentProfileId?.trim() || parentConv.profileId
      const session: ManagedBtwSession = {
        runId: record.runId, parentConversationId: record.parentConversationId, btwConversationId: record.btwConversationId,
        profileId: effectiveProfileId, parentProfileId, crossProfile: effectiveProfileId !== parentProfileId,
        question: this.deps.ctx.host.redact(record.question), readOnly: record.readOnly === true, keepOpen: true,
        effectiveModel: btwConv.model, prefixInherited: false, startedAt: record.startedAt,
        initialTempTitle: record.initialTempTitle,
        initialBaselineEntryId: record.initialBaselineEntryId || undefined,
        lastActivityAt: record.lastActivityAt, idleTimer: undefined, resumedTurnTimer: undefined,
        releaseManage: undefined, inFlightTurn, activeRun: undefined,
      }
      this.managedByParent.set(session.parentConversationId, session)
      this.managedByChild.set(session.btwConversationId, session)
      this.setBtwDocPointer(session)
      if (inFlightTurn) { this.acquireManageLock(session); this.armResumedTurnTimer(session) }
      else this.armIdleTimer(session, Math.max(1_000, idleTtlMs - Math.max(0, now - session.lastActivityAt)))
    }
  }

  async reconcileOrphanedSessions(): Promise<void> {
    const reapIds = new Set<number>(this.pendingReapIds)
    this.pendingReapIds.clear()
    const rawKeysToDelete = new Set<string>(this.pendingReapRawKeys)
    this.pendingReapRawKeys.clear()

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
      if (conv !== undefined && conv.ownedBy === 'helmx') await this.deleteBtwRecordAndSession(btwId)
      else await this.deleteKvRecordSafe(btwId)
    }

    if (rawKeysToDelete.size > 0 && !this.stopping) {
      try {
        for (const key of rawKeysToDelete) this.deps.kv.delete(key)
        await this.deps.kv.flush()
      } catch { /* KV handle may be torn down during shutdown */ }
    }
  }

  async stopAll(): Promise<void> {
    this.stopping = true
    const isHostClosing = this.deps.ctx.host.isClosing === true
    const sessions = [...this.managedByChild.values()]
    this.pendingReapIds.clear()
    this.pendingReapRawKeys.clear()
    for (const session of sessions) await this.teardownSession(session, { kind: 'stop', isHostClosing })
    this.projectPrefixes.clear()
    this.managedByParent.clear()
    this.managedByChild.clear()
    try { await this.deps.kv.flush() } catch { /* KV handle may be inactive during teardown */ }
  }
}
