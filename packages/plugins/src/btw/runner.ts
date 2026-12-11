/**
 * Stateful lifecycle & runner orchestration for `builtin:btw`:
 * - Resolves `#btw` targets back to their original parent conversation to prevent nested `#btw -> #btw` chains;
 * - Replaces any prior managed `#btw` on the parent before forking from the parent's latest clean anchor;
 * - Probes active read-only action guards (e.g. `builtin:plan`) on the parent conversation and inherits them across all turns;
 * - Submits clean user question text into `#btw`, supports `keepOpen: false | true`, idle TTL auto-reap, `keep` promotion, and `dismiss`;
 * - Guards all turns of managed `#btw` against nested `agent_spawn`, side-effect tools, and Plan Mode write violations.
 */
import { randomUUID } from 'node:crypto'
import {
  CONVERSATION_ACTION_GUARD_CAPABILITY_ID,
  HelmxError,
  isPluginSummaryActive,
  isProfileOwnerActive,
  parseModelTierRef,
  type ConversationActionGuardCapability,
  type ConversationEntry,
  type ConversationSummary,
  type HelmxPluginContext,
  type ModelCatalog,
  type ModelExecutionMode,
  type PluginKvHandle,
  type PluginSessionDocHandle,
  type TurnOutcome,
} from '@helmx/protocol'
import {
  asConversationEntryEvent,
  asDeletedConversationId,
  createKeyedQueue,
  errorMessageOf,
  isConversationNotFoundError,
} from '../shared-helpers.js'
import {
  BTW_ACTION_ASK,
  BTW_JOIN_REPORT_RENDERER,
  BTW_MAX_ERROR_CHARS,
  BTW_MAX_JOIN_PAYLOAD_CHARS,
  BTW_MAX_NOTE_CHARS,
  BTW_MAX_SELECTED_ITEMS,
  BTW_MAX_SELECTED_ITEM_CHARS,
  BTW_PLUGIN_ID,
  BTW_READ_ONLY_TOOLS,
  BTW_TAG,
  formatBtwTempTitle,
  normalizeBtwIdleTtlMs,
  normalizeBtwModel,
  normalizeBtwTimeoutMs,
  parseBtwAskQuery,
  resolvePromotedBtwTitle,
  type BtwAskInput,
  type BtwAskResult,
  type BtwDismissOutput,
  type BtwJoinInput,
  type BtwJoinOutput,
  type BtwKeepOutput,
  type BtwKvRecord,
  type BtwPluginConfig,
  type BtwSessionState,
  type BtwStopOutput,
  type BtwToolCallSummary,
} from './contracts.js'
import {
  BTW_DISALLOWED_SIDE_EFFECT_TOOLS,
  BTW_PLAN_MODE_SECTION,
  BTW_PLAN_MODE_SECTION_ID,
  buildCrossProfileBtwPrompt,
  extractBtwTurnSnapshot,
  extractEntryToolUpdates,
  extractLatestSettledAssistantReply,
  formatBtwJoinPayload,
  mergeToolCalls,
  parseUpstreamPlanView,
  sliceEntriesAfterBaseline,
  summarizeBtwJoinPreview,
  type UpstreamPlanContext,
} from './prompt.js'

const SETTLE_GRACE_MS = 2_000
const MAX_DETAIL_BACKFILL_PAGES = 5

interface ActiveBtwRun {
  readonly runId: string
  readonly startedAt: number
  baselineEntryId: string | undefined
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
  initialBaselineEntryId: string | undefined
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

function isSourceReadOnlyGuarded(ctx: HelmxPluginContext, parentConversationId: number): boolean {
  for (const provider of ctx.consume<ConversationActionGuardCapability>(CONVERSATION_ACTION_GUARD_CAPABILITY_ID)) {
    if (provider.pluginId === BTW_PLUGIN_ID) continue
    if (!provider.impl || typeof provider.impl.assertActionAllowed !== 'function') continue
    try {
      provider.impl.assertActionAllowed({
        conversationId: parentConversationId,
        pluginId: BTW_PLUGIN_ID,
        actionId: BTW_ACTION_ASK,
        idempotent: false,
        surface: 'plugin',
      })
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
  const candidate = conv as Partial<ConversationSummary>
  return typeof candidate.id === 'number' && typeof candidate.status === 'string'
    ? (candidate as ConversationSummary)
    : undefined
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
  id: s.runId,
  parentConversationId: s.parentConversationId,
  btwConversationId: s.btwConversationId,
  question: s.question,
  readOnly: s.readOnly,
  startedAt: s.startedAt,
  profileId: s.profileId,
  parentProfileId: s.parentProfileId,
  ...(s.initialBaselineEntryId !== undefined ? { baselineEntryId: s.initialBaselineEntryId } : {}),
})

const toKvRecord = (s: ManagedBtwSession): BtwKvRecord => ({
  runId: s.runId,
  parentConversationId: s.parentConversationId,
  btwConversationId: s.btwConversationId,
  question: s.question,
  readOnly: s.readOnly,
  keepOpen: s.keepOpen,
  startedAt: s.startedAt,
  lastActivityAt: s.lastActivityAt,
  initialTempTitle: s.initialTempTitle,
  profileId: s.profileId,
  parentProfileId: s.parentProfileId,
  ...(s.initialBaselineEntryId !== undefined ? { initialBaselineEntryId: s.initialBaselineEntryId } : {}),
})

function resolveBtwCatalogExecutionMode(
  catalog: ModelCatalog,
  modelRef: string | undefined,
): ModelExecutionMode {
  const trimmed = modelRef?.trim()
  if (!trimmed) return 'llm'
  const tierId = parseModelTierRef(trimmed)
  if (tierId !== undefined) {
    const tier = catalog.modelTiers?.find((entry) => entry.id === tierId)
    if (tier === undefined) return 'llm'
    if (tier.executionMode !== undefined) return tier.executionMode
    const target = catalog.models.find((m) => `${m.provider}/${m.modelId}` === tier.model)
    return target?.executionMode ?? 'llm'
  }
  const entry = catalog.models.find((m) => `${m.provider}/${m.modelId}` === trimmed)
  return entry?.executionMode ?? 'llm'
}

export class BtwRunner {
  private readonly deps: BtwRunnerDeps
  private readonly managedByParent = new Map<number, ManagedBtwSession>()
  private readonly managedByChild = new Map<number, ManagedBtwSession>()
  private readonly pendingReapIds = new Set<number>()
  private readonly pendingReapRawKeys = new Set<string>()
  private readonly parentQueue = createKeyedQueue<number>()
  private stopping = false

  constructor(deps: BtwRunnerDeps) {
    this.deps = deps
  }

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
    if (run?.timer !== undefined) {
      this.clearTimer(run.timer)
      run.timer = undefined
    }
  }

  private effectiveIdleTtlMs(): number {
    if (typeof this.deps.idleTtlMs === 'number' && Number.isFinite(this.deps.idleTtlMs) && this.deps.idleTtlMs > 0) {
      return Math.trunc(this.deps.idleTtlMs)
    }
    return normalizeBtwIdleTtlMs(this.deps.getConfig().idleTtlMs)
  }

  setStopping(stopping: boolean): void {
    this.stopping = stopping
  }

  isManagedBtwConversation(conversationId: number): boolean {
    return this.managedByChild.has(conversationId)
  }

  isReadOnlyBtwConversation(conversationId: number): boolean {
    const session = this.managedByChild.get(conversationId)
    return session !== undefined && (session.readOnly || isSourceReadOnlyGuarded(this.deps.ctx, session.parentConversationId))
  }

  assertAgentSpawnAllowed(parentConversationId: number): void {
    if (!this.managedByChild.has(parentConversationId)) return
    throw new HelmxError(
      'btw_spawn_forbidden',
      `Cannot spawn subagents or workflows from temporary /btw conversation #${parentConversationId}`,
      409,
      { conversationId: parentConversationId },
    )
  }

  liveTaskLabels(): string[] {
    const labels: string[] = []
    for (const session of this.managedByChild.values()) {
      if (session.inFlightTurn || session.activeRun !== undefined) {
        labels.push(`btw:${session.parentConversationId}->${session.btwConversationId}`)
      }
    }
    return labels
  }

  inUseItems(): Array<{ kind: string; id: string; label: string }> {
    const items: Array<{ kind: string; id: string; label: string }> = []
    for (const session of this.managedByChild.values()) {
      if (session.inFlightTurn || session.activeRun !== undefined) continue
      items.push({
        kind: 'btw_session',
        id: String(session.btwConversationId),
        label: `Temporary /btw session #${session.btwConversationId} (parent #${session.parentConversationId})`,
      })
    }
    return items
  }

  private resolveParentId(targetId: number): number {
    return this.managedByChild.get(targetId)?.parentConversationId ?? targetId
  }

  private findManagedByTarget(targetId: number): ManagedBtwSession | undefined {
    return this.managedByChild.get(targetId) ?? this.managedByParent.get(targetId)
  }

  private acquireManageLock(session: ManagedBtwSession): void {
    if (session.releaseManage === undefined) {
      session.releaseManage = this.deps.ctx.host.manageConversation(session.btwConversationId)
    }
  }

  private releaseManageLock(session: ManagedBtwSession): void {
    const release = session.releaseManage
    session.releaseManage = undefined
    if (release === undefined) return
    try {
      release()
    } catch {
      // Guard may already have been released.
    }
  }

  private clearIdleTimer(session: ManagedBtwSession): void {
    if (session.idleTimer !== undefined) {
      this.clearTimer(session.idleTimer)
      session.idleTimer = undefined
    }
  }

  private clearResumedTurnTimer(session: ManagedBtwSession): void {
    if (session.resumedTurnTimer !== undefined) {
      this.clearTimer(session.resumedTurnTimer)
      session.resumedTurnTimer = undefined
    }
  }

  private armIdleTimer(session: ManagedBtwSession, delayMs?: number): void {
    this.clearIdleTimer(session)
    if (!session.keepOpen || this.stopping || session.inFlightTurn || session.activeRun !== undefined) return
    if (this.managedByChild.get(session.btwConversationId) !== session) return
    session.idleTimer = this.scheduleTimer(() => {
      session.idleTimer = undefined
      void this.handleIdleTimeout(session).catch(() => undefined)
    }, delayMs ?? this.effectiveIdleTtlMs())
  }

  private armResumedTurnTimer(session: ManagedBtwSession): void {
    this.clearResumedTurnTimer(session)
    if (this.stopping || !session.inFlightTurn || session.activeRun !== undefined) return
    if (this.managedByChild.get(session.btwConversationId) !== session) return
    const timeoutMs = normalizeBtwTimeoutMs(this.deps.getConfig().timeoutMs)
    session.resumedTurnTimer = this.scheduleTimer(() => {
      session.resumedTurnTimer = undefined
      if (this.stopping || this.managedByChild.get(session.btwConversationId) !== session || !session.inFlightTurn) {
        return
      }
      void this.deps.ctx.host
        .abortConversationGuarded(session.btwConversationId, { expectedOwnership: 'helmx' })
        .catch(() => undefined)
    }, timeoutMs)
  }

  private touchSessionActivity(session: ManagedBtwSession): void {
    if (this.managedByChild.get(session.btwConversationId) !== session) return
    session.lastActivityAt = this.deps.now()
    if (session.keepOpen) {
      try {
        this.deps.kv.set(String(session.btwConversationId), toKvRecord(session))
        void this.deps.kv.flush().catch(() => undefined)
      } catch {
        // KV handle may be inactive during shutdown.
      }
      if (!session.inFlightTurn && session.activeRun === undefined) this.armIdleTimer(session)
    }
  }

  private setBtwDocPointer(session: ManagedBtwSession): void {
    const state = toSessionState(session)
    for (const cid of [session.parentConversationId, session.btwConversationId]) {
      try {
        this.deps.btwDoc.set(cid, state)
      } catch {
        // Conversation may have been deleted concurrently.
      }
    }
  }

  private clearBtwDocPointer(parentId: number, btwId: number): void {
    for (const cid of [parentId, btwId]) {
      try {
        const cur = this.deps.btwDoc.get(cid)
        if (cur !== null && cur.btwConversationId === btwId) this.deps.btwDoc.delete(cid)
      } catch {
        // Conversation may already be deleted or plugin stopping.
      }
    }
  }

  private detachSessionMaps(session: ManagedBtwSession): void {
    this.clearIdleTimer(session)
    this.clearResumedTurnTimer(session)
    if (this.managedByParent.get(session.parentConversationId) === session) {
      this.managedByParent.delete(session.parentConversationId)
    }
    if (this.managedByChild.get(session.btwConversationId) === session) {
      this.managedByChild.delete(session.btwConversationId)
    }
  }

  private async deleteKvRecordSafe(btwId: number): Promise<void> {
    try {
      this.deps.kv.delete(String(btwId))
      await this.deps.kv.flush()
    } catch {
      // KV handle may be torn down during shutdown.
    }
  }

  /** Detach in-memory tracking, release host lock, clear doc pointer, and delete KV record without deleting the conversation. */
  private async detachAndClearSession(session: ManagedBtwSession): Promise<void> {
    this.detachSessionMaps(session)
    this.releaseManageLock(session)
    this.clearBtwDocPointer(session.parentConversationId, session.btwConversationId)
    await this.deleteKvRecordSafe(session.btwConversationId)
  }

  private resolveRunIfUnsettled(
    session: ManagedBtwSession,
    run: ActiveBtwRun | undefined,
    fields: Partial<BtwAskResult> & { status: BtwAskResult['status']; includeBtwConversationId: boolean },
  ): void {
    if (run === undefined || run.settled) return
    run.settled = true
    const settledAt = this.deps.now()
    run.resolveSettle(
      buildAskResult(session, run, {
        ...fields,
        settledAt,
        durationMs: Math.max(0, settledAt - run.startedAt),
      }),
    )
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

  private async fetchTurnEntries(btwId: number, baselineEntryId: string | undefined): Promise<ConversationEntry[]> {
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
      const durationMs = Math.max(0, settledAt - run.startedAt)
      const redact = (text: string): string => this.deps.ctx.host.redact(text)

      let extracted: ReturnType<typeof extractBtwTurnSnapshot> = { answer: '', toolCalls: [] }
      try {
        extracted = extractBtwTurnSnapshot(
          await this.fetchTurnEntries(session.btwConversationId, run.baselineEntryId),
          redact,
        )
      } catch {
        // Keep fallback empty answer/tools if detail read raced deletion.
      } finally {
        this.releaseManageLock(session)
        if (!session.keepOpen) {
          this.detachSessionMaps(session)
          await this.deleteBtwRecordAndSession(session.btwConversationId, session)
        }
      }

      const stillManaged = session.keepOpen && this.managedByChild.get(session.btwConversationId) === session
      if (stillManaged) this.touchSessionActivity(session)

      const finalStatus: BtwAskResult['status'] =
        run.forcedOutcome === 'timeout'
          ? 'timeout'
          : run.forcedOutcome === 'aborted' || outcome === 'aborted'
            ? 'aborted'
            : outcome === 'failed'
              ? 'error'
              : 'completed'

      const fallbackAnswer = assistantText !== undefined && assistantText.trim() !== '' ? redact(assistantText.trim()) : ''
      const rawError = turnError?.trim() || extracted.error
      const safeError = rawError !== undefined && rawError !== '' ? redact(rawError).slice(0, BTW_MAX_ERROR_CHARS) : undefined

      const result = buildAskResult(session, run, {
        status: finalStatus,
        includeBtwConversationId: stillManaged,
        answer: extracted.answer !== '' ? extracted.answer : fallbackAnswer,
        toolCalls: mergeToolCalls(run.toolCalls, extracted.toolCalls),
        settledAt,
        durationMs,
        ...(extracted.usage !== undefined ? { usage: extracted.usage } : {}),
        ...(finalStatus !== 'completed' && safeError !== undefined ? { error: safeError } : {}),
      })
      run.resolveSettle(result)
      return result
    })()
    return run.finalizePromise
  }

  private async cancelActiveRun(
    session: ManagedBtwSession,
    run: ActiveBtwRun,
    reason: 'aborted' | 'timeout',
  ): Promise<BtwAskResult> {
    if (run.forcedOutcome === undefined) run.forcedOutcome = reason
    this.clearRunTimer(run)
    if (run.finalizePromise !== undefined) return run.finalizePromise

    try {
      await this.deps.ctx.host.abortConversationGuarded(session.btwConversationId, { expectedOwnership: 'helmx' })
    } catch {
      // Conversation may already be idle/settled; settle wait / forced finalize handles cleanup.
    }

    let graceTimer: ReturnType<typeof setTimeout> | undefined
    const settled = await Promise.race([
      run.settlePromise,
      new Promise<null>((resolve) => {
        graceTimer = setTimeout(() => resolve(null), SETTLE_GRACE_MS)
      }),
    ])
    if (graceTimer !== undefined) clearTimeout(graceTimer)
    return settled ?? this.finalizeActiveRun(session, run, reason === 'timeout' ? 'failed' : 'aborted')
  }

  private async destroyManagedSession(session: ManagedBtwSession): Promise<void> {
    const run = session.activeRun
    this.clearRunTimer(run)
    const wasInFlight = session.inFlightTurn || run !== undefined
    session.activeRun = undefined
    session.inFlightTurn = false
    this.detachSessionMaps(session)

    if (wasInFlight) {
      try {
        await this.deps.ctx.host.abortConversationGuarded(session.btwConversationId, { expectedOwnership: 'helmx' })
      } catch {
        // Ignore already-idle or missing sessions during destroy.
      }
    }

    await this.deleteBtwRecordAndSession(session.btwConversationId, session)
    this.clearBtwDocPointer(session.parentConversationId, session.btwConversationId)
    this.resolveRunIfUnsettled(session, run, { status: run?.forcedOutcome ?? 'aborted', includeBtwConversationId: false })
  }

  private async handleIdleTimeout(session: ManagedBtwSession): Promise<void> {
    const shouldSkip = (): boolean =>
      this.stopping ||
      this.managedByChild.get(session.btwConversationId) !== session ||
      session.inFlightTurn ||
      session.activeRun !== undefined
    if (shouldSkip()) return

    await this.parentQueue.enqueue(session.parentConversationId, async () => {
      if (shouldSkip()) return
      let conv: ConversationSummary
      try {
        conv = this.deps.ctx.host.getConversation(session.btwConversationId)
      } catch (err: unknown) {
        if (isConversationNotFoundError(err)) await this.detachAndClearSession(session)
        return
      }
      if (conv.ownedBy !== 'helmx') {
        await this.detachAndClearSession(session)
        return
      }
      if (conv.status === 'working' || conv.status === 'blocked') return
      await this.destroyManagedSession(session)
    })
  }

  private async readParentPlanContext(parentConversationId: number): Promise<UpstreamPlanContext | undefined> {
    const planPlugin = this.deps.ctx.host.listPlugins().find((p) => p.id === 'builtin:plan')
    if (planPlugin === undefined || !isPluginSummaryActive(planPlugin)) return undefined
    try {
      const raw = await this.deps.ctx.host.invokeAction(
        'builtin:plan',
        'get',
        { conversationId: parentConversationId },
        { conversationId: parentConversationId },
      )
      return parseUpstreamPlanView(raw)
    } catch {
      // Gracefully skip when builtin:plan is unavailable or parent is ineligible (e.g. non-top-level).
      return undefined
    }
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
      const config = this.deps.getConfig()
      const effectiveModel = normalizeBtwModel(input.model) ?? normalizeBtwModel(config.model)
      const timeoutMs = normalizeBtwTimeoutMs(input.timeoutMs, normalizeBtwTimeoutMs(config.timeoutMs))
      const effectiveProfileId = parsedQuery.profileId ?? parent.profileId
      const isCrossProfile = effectiveProfileId !== parent.profileId

      let resolvedCrossTarget: { nodeId: string; sourceCwd: string } | undefined
      let crossParentEntries: ConversationEntry[] = []
      let crossPlanContext: UpstreamPlanContext | undefined
      let crossTargetProfileModel: string | undefined

      // Validate cross-profile target and resolve node/cwd BEFORE destroying any existing #btw.
      if (isCrossProfile) {
        const targetProfile = await this.deps.ctx.host.profiles.get(effectiveProfileId)
        if (targetProfile === undefined) {
          throw new HelmxError('not_found', `Profile '${effectiveProfileId}' not found`, 404, {
            profileId: effectiveProfileId,
          })
        }
        crossTargetProfileModel = targetProfile.model?.trim() || undefined
        const activePluginIds = new Set(
          this.deps.ctx.host.listPlugins().filter(isPluginSummaryActive).map((p) => p.id),
        )
        if (!isProfileOwnerActive(targetProfile.managedByPlugin, activePluginIds)) {
          throw new HelmxError(
            'profile_owner_inactive',
            `Profile '${effectiveProfileId}' is unavailable because its managing plugin '${targetProfile.managedByPlugin ?? 'unknown'}' is inactive`,
            409,
            {
              profileId: effectiveProfileId,
              ...(targetProfile.managedByPlugin !== undefined ? { managedByPlugin: targetProfile.managedByPlugin } : {}),
            },
          )
        }

        // Fail fast on offline nodes / cwd scope violations; never fall back to local.
        resolvedCrossTarget = await this.deps.ctx.host.resolveSpawnTarget({
          parentConversationId,
          profileId: effectiveProfileId,
          fork: false,
        })

        const parentDetail = await this.deps.ctx.host.getConversationDetail(parentConversationId, { limit: 100 })
        crossParentEntries = parentDetail.entries
        crossPlanContext = await this.readParentPlanContext(parentConversationId)
      }

      // Guard against external agent_turn models BEFORE destroying any existing #btw or forking:
      // external coding agents carry native write tools that bypass kernel read-only tool filtering.
      if (typeof this.deps.ctx.host.listModels === 'function') {
        let catalog: ModelCatalog | undefined
        try {
          catalog = await this.deps.ctx.host.listModels()
        } catch (err) {
          if (!(err instanceof HelmxError && err.status === 501 && (err.code === 'unsupported' || err.code === 'not_supported'))) throw err
        }
        if (catalog !== undefined) {
          let candidateModel = effectiveModel
          if (candidateModel === undefined) {
            if (isCrossProfile) {
              candidateModel = crossTargetProfileModel || catalog.defaultModel?.trim() || undefined
            } else {
              let parentProfileModel: string | undefined
              if (!parent.model?.trim() && typeof this.deps.ctx.host.profiles?.get === 'function') {
                try {
                  parentProfileModel = (await this.deps.ctx.host.profiles.get(parent.profileId))?.model?.trim() || undefined
                } catch (err) {
                  if (!(err instanceof HelmxError && err.status === 501 && (err.code === 'unsupported' || err.code === 'not_supported'))) throw err
                }
              }
              candidateModel = parent.model?.trim() || parentProfileModel || catalog.defaultModel?.trim() || undefined
            }
          }
          if (candidateModel !== undefined && resolveBtwCatalogExecutionMode(catalog, candidateModel) === 'agent_turn') {
            throw new HelmxError(
              'btw_agent_turn_model_unsupported',
              `Cannot run read-only /btw with external agent_turn model '${candidateModel}': external agents include native write tools that cannot be restricted by kernel tool filters; configure a dedicated read-only LLM model in builtin:btw settings (or pass --model <provider/model>)`,
              409,
              { parentConversationId, model: candidateModel },
            )
          }
        }
      }

      // Replace any prior managed #btw on this parent before creating/forking cleanly.
      const existing = this.managedByParent.get(parentConversationId)
      if (existing !== undefined) await this.destroyManagedSession(existing)

      const readOnly = isSourceReadOnlyGuarded(this.deps.ctx, parentConversationId)
      const requestInheritPrefix =
        !isCrossProfile && !readOnly && (effectiveModel === undefined || effectiveModel === parent.model)
      const tempTitle = formatBtwTempTitle(rawQuestion, isCrossProfile ? effectiveProfileId : undefined)

      let btwSummary: ConversationSummary
      let forkedFromHistory = false
      if (isCrossProfile) {
        btwSummary = await this.deps.ctx.host.createConversation({
          profileId: effectiveProfileId,
          cwd: resolvedCrossTarget!.sourceCwd,
          nodeId: resolvedCrossTarget!.nodeId,
          ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
          title: tempTitle,
          ownedBy: 'helmx',
          tags: [BTW_TAG],
        })
      } else {
        try {
          btwSummary = await this.deps.ctx.host.forkConversation(parentConversationId, {
            ownedBy: 'helmx',
            title: tempTitle,
            inheritPromptPrefix: requestInheritPrefix,
          })
          forkedFromHistory = true
        } catch (err: unknown) {
          if (!(err instanceof HelmxError) || err.code !== 'fork_empty_history') throw err
          btwSummary = await this.deps.ctx.host.createConversation({
            profileId: parent.profileId,
            cwd: parent.cwd,
            nodeId: parent.nodeId,
            model: effectiveModel ?? parent.model,
            ...(parent.thinkingLevel !== undefined ? { thinkingLevel: parent.thinkingLevel } : {}),
            title: tempTitle,
            ownedBy: 'helmx',
          })
        }
      }

      const btwId = btwSummary.id
      let resolveSettle!: (result: BtwAskResult) => void
      const settlePromise = new Promise<BtwAskResult>((resolve) => {
        resolveSettle = resolve
      })
      const startedAt = this.deps.now()
      const runId = randomUUID()
      const runRecord: ActiveBtwRun = {
        runId,
        startedAt,
        baselineEntryId: undefined,
        timer: undefined,
        toolCalls: [],
        forcedOutcome: undefined,
        settled: false,
        finalizePromise: undefined,
        settlePromise,
        resolveSettle,
      }
      const sessionRecord: ManagedBtwSession = {
        runId,
        parentConversationId,
        btwConversationId: btwId,
        profileId: effectiveProfileId,
        parentProfileId: parent.profileId,
        crossProfile: isCrossProfile,
        question: this.deps.ctx.host.redact(rawQuestion),
        readOnly,
        keepOpen,
        effectiveModel: effectiveModel ?? btwSummary.model ?? (isCrossProfile ? undefined : parent.model),
        prefixInherited: !isCrossProfile && forkedFromHistory && requestInheritPrefix,
        startedAt,
        initialTempTitle: tempTitle,
        initialBaselineEntryId: undefined,
        lastActivityAt: startedAt,
        idleTimer: undefined,
        resumedTurnTimer: undefined,
        releaseManage: undefined,
        inFlightTurn: true,
        activeRun: runRecord,
      }

      this.managedByParent.set(parentConversationId, sessionRecord)
      this.managedByChild.set(btwId, sessionRecord)

      try {
        this.acquireManageLock(sessionRecord)
        this.deps.kv.set(String(btwId), toKvRecord(sessionRecord))
        await this.deps.kv.flush()

        const needsTag = !btwSummary.tags.includes(BTW_TAG)
        const needsModel = effectiveModel !== undefined && btwSummary.model !== effectiveModel
        if (needsTag || needsModel) {
          await this.deps.ctx.host.updateConversationGuarded(
            btwId,
            {
              ...(needsTag ? { tags: [...btwSummary.tags, BTW_TAG] } : {}),
              ...(needsModel ? { model: effectiveModel } : {}),
            },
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
              parentConversationId,
              parentProfileId: parent.profileId,
              targetProfileId: effectiveProfileId,
              parentEntries: crossParentEntries,
              ...(crossPlanContext !== undefined ? { plan: crossPlanContext } : {}),
              question: rawQuestion,
              redact: (text) => this.deps.ctx.host.redact(text),
            })
          : rawQuestion

        await this.deps.ctx.host.submitInputGuarded(
          btwId,
          submittedText,
          { origin: 'agent', whenBusy: 'reject', requestId: `btw:${runId}` },
          { expectedOwnership: 'helmx' },
        )
        return { session: sessionRecord, run: runRecord }
      } catch (err: unknown) {
        this.clearRunTimer(runRecord)
        sessionRecord.activeRun = undefined
        sessionRecord.inFlightTurn = false
        this.detachSessionMaps(sessionRecord)
        await this.deleteBtwRecordAndSession(btwId, sessionRecord)
        if (keepOpen) this.clearBtwDocPointer(parentConversationId, btwId)
        this.resolveRunIfUnsettled(sessionRecord, runRecord, {
          status: 'error',
          includeBtwConversationId: false,
          error: this.deps.ctx.host.redact(errorMessageOf(err)).slice(0, BTW_MAX_ERROR_CHARS),
        })
        throw err
      }
    })

    return input.wait === false
      ? buildAskResult(session, run, { status: 'working', includeBtwConversationId: true })
      : run.settlePromise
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
      try {
        const conv = this.deps.ctx.host.getConversation(session.btwConversationId)
        isLiveBusy = conv.status === 'working' || conv.status === 'blocked'
      } catch (err: unknown) {
        if (isConversationNotFoundError(err)) {
          await this.detachAndClearSession(session)
          return { stopped: false, keptOpen: false }
        }
      }
    }
    if (!isLiveBusy) {
      return { stopped: false, ...(session.keepOpen ? { btwConversationId: session.btwConversationId } : {}), keptOpen: session.keepOpen }
    }

    try {
      await this.deps.ctx.host.abortConversationGuarded(session.btwConversationId, { expectedOwnership: 'helmx' })
    } catch (err: unknown) {
      if (!isConversationNotFoundError(err)) throw err
    }
    return { stopped: true, btwConversationId: session.btwConversationId, keptOpen: true }
  }

  async dismiss(targetConversationId: number): Promise<BtwDismissOutput> {
    const session = this.findManagedByTarget(targetConversationId)
    if (session === undefined) {
      let hadDoc = false
      try {
        if (this.deps.btwDoc.get(targetConversationId) !== null) {
          hadDoc = true
          this.deps.btwDoc.delete(targetConversationId)
        }
      } catch {
        // Ignore if conversation doesn't exist.
      }
      return { dismissed: hadDoc }
    }

    return this.parentQueue.enqueue(session.parentConversationId, async () => {
      if (this.managedByChild.get(session.btwConversationId) !== session) return { dismissed: false }
      const btwId = session.btwConversationId
      await this.destroyManagedSession(session)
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

      let conv: ConversationSummary
      try {
        conv = this.deps.ctx.host.getConversation(btwId)
      } catch (err: unknown) {
        if (isConversationNotFoundError(err)) {
          await this.detachAndClearSession(session)
          return { kept: false }
        }
        throw err
      }

      // Detach from plugin management before promoting so hooks/guards cease immediately.
      session.activeRun = undefined
      session.inFlightTurn = false
      await this.detachAndClearSession(session)

      const nextTags = conv.tags.filter((tag) => tag !== BTW_TAG)
      const nextTitle = resolvePromotedBtwTitle(conv.title, session.initialTempTitle)
      const tagsChanged = nextTags.length !== conv.tags.length
      const titleChanged = nextTitle !== conv.title
      if (tagsChanged || titleChanged) {
        await this.deps.ctx.host.updateConversation(btwId, {
          ...(tagsChanged ? { tags: nextTags } : {}),
          ...(titleChanged ? { title: nextTitle } : {}),
        })
      }
      this.deps.ctx.host.markConversationOwnership(btwId, 'human')
      this.resolveRunIfUnsettled(session, run, { status: 'completed', includeBtwConversationId: true })

      return { kept: true, conversationId: btwId, title: nextTitle }
    })
  }

  async join(targetConversationId: number, input: BtwJoinInput = {}): Promise<BtwJoinOutput> {
    if (this.stopping) throw new HelmxError('plugin_stopping', 'builtin:btw plugin is stopping', 409)

    let normalizedNote: string | undefined
    if (input.note !== undefined) {
      if (typeof input.note !== 'string') {
        throw new HelmxError('validation_error', 'note must be a string', 400)
      }
      const trimmed = input.note.trim()
      if (trimmed.length > BTW_MAX_NOTE_CHARS) {
        throw new HelmxError('validation_error', `note must be within ${BTW_MAX_NOTE_CHARS} characters`, 400)
      }
      if (trimmed !== '') normalizedNote = trimmed
    }

    let normalizedSelected: string[] | undefined
    if (input.selected !== undefined) {
      if (!Array.isArray(input.selected) || input.selected.length === 0 || input.selected.length > BTW_MAX_SELECTED_ITEMS) {
        throw new HelmxError(
          'validation_error',
          `selected must be a non-empty array of 1..${BTW_MAX_SELECTED_ITEMS} strings`,
          400,
        )
      }
      const cleaned: string[] = []
      for (const rawItem of input.selected) {
        if (typeof rawItem !== 'string') {
          throw new HelmxError('validation_error', 'every selected item must be a non-empty string', 400)
        }
        const trimmed = rawItem.trim()
        if (trimmed === '' || trimmed.length > BTW_MAX_SELECTED_ITEM_CHARS) {
          throw new HelmxError(
            'validation_error',
            `each selected item must be 1..${BTW_MAX_SELECTED_ITEM_CHARS} characters`,
            400,
          )
        }
        cleaned.push(trimmed)
      }
      normalizedSelected = cleaned
    }

    const session = this.findManagedByTarget(targetConversationId)
    if (session === undefined) {
      throw new HelmxError(
        'btw_not_found',
        `No active /btw session found for conversation #${targetConversationId}`,
        404,
        { conversationId: targetConversationId },
      )
    }

    return this.parentQueue.enqueue(session.parentConversationId, async () => {
      if (this.stopping) throw new HelmxError('plugin_stopping', 'builtin:btw plugin is stopping', 409)
      if (this.managedByChild.get(session.btwConversationId) !== session) {
        throw new HelmxError(
          'btw_not_found',
          `No active /btw session found for conversation #${targetConversationId}`,
          404,
          { conversationId: targetConversationId },
        )
      }

      let btwConv: ConversationSummary
      try {
        btwConv = this.deps.ctx.host.getConversation(session.btwConversationId)
      } catch (err: unknown) {
        if (isConversationNotFoundError(err)) {
          await this.detachAndClearSession(session)
          throw new HelmxError(
            'btw_not_found',
            `Temporary /btw conversation #${session.btwConversationId} no longer exists`,
            404,
            { btwConversationId: session.btwConversationId },
          )
        }
        throw err
      }

      // Ensure parent still exists before preparing payload.
      this.deps.ctx.host.getConversation(session.parentConversationId)

      if (session.inFlightTurn || session.activeRun !== undefined || btwConv.status === 'working' || btwConv.status === 'blocked') {
        throw new HelmxError(
          'btw_in_flight',
          `Cannot join /btw conversation #${session.btwConversationId} while it is ${btwConv.status === 'blocked' ? 'blocked' : 'working'}`,
          409,
          { btwConversationId: session.btwConversationId, status: btwConv.status },
        )
      }

      const redact = (text: string): string => this.deps.ctx.host.redact(text)
      const btwEntries = await this.fetchTurnEntries(session.btwConversationId, session.initialBaselineEntryId)
      const latestReply = extractLatestSettledAssistantReply(btwEntries, redact)
      if (latestReply === '') {
        throw new HelmxError(
          'btw_no_reply',
          `No settled assistant reply available yet in /btw conversation #${session.btwConversationId}`,
          409,
          { btwConversationId: session.btwConversationId },
        )
      }

      const safeNote = normalizedNote !== undefined ? redact(normalizedNote) : undefined
      const safeSelected = normalizedSelected?.map((item) => redact(item))
      const fromProfileId = btwConv.profileId || session.profileId
      const bodyForDisplay =
        safeSelected !== undefined ? safeSelected.map((item) => `- ${item}`).join('\n') : latestReply
      const boundedExcerpt =
        bodyForDisplay.length <= BTW_MAX_JOIN_PAYLOAD_CHARS
          ? bodyForDisplay
          : `${bodyForDisplay.slice(0, BTW_MAX_JOIN_PAYLOAD_CHARS - 1).trimEnd()}…`

      const payload = formatBtwJoinPayload({
        fromProfileId,
        btwConversationId: session.btwConversationId,
        question: session.question,
        body: latestReply,
        ...(safeNote !== undefined ? { note: safeNote } : {}),
        ...(safeSelected !== undefined ? { selected: safeSelected } : {}),
      })
      const summary = summarizeBtwJoinPreview({
        ...(safeNote !== undefined ? { note: safeNote } : {}),
        ...(safeSelected !== undefined ? { selected: safeSelected } : {}),
        body: latestReply,
      })

      const shouldDismiss = input.dismiss === true
      const requestId = `btw-join:${session.runId}:${randomUUID()}`
      await this.deps.ctx.host.deliverAgentReport(session.parentConversationId, payload, {
        whenBusy: 'followUp',
        requestId,
        meta: {
          renderer: BTW_JOIN_REPORT_RENDERER,
          fromProfileId,
          parentProfileId: session.parentProfileId,
          btwConversationId: session.btwConversationId,
          question: session.question,
          ...(safeNote !== undefined ? { note: safeNote } : {}),
          ...(safeSelected !== undefined ? { selected: safeSelected, selectedCount: safeSelected.length } : {}),
          excerpt: boundedExcerpt,
          summary,
          dismissed: shouldDismiss,
        },
      })

      if (shouldDismiss) {
        await this.destroyManagedSession(session)
      } else {
        this.touchSessionActivity(session)
      }

      return {
        joined: true,
        parentConversationId: session.parentConversationId,
        btwConversationId: session.btwConversationId,
        fromProfileId,
        dismissed: shouldDismiss,
        requestId,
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
    this.clearResumedTurnTimer(session)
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

    // If ownership was flipped externally to human, stop managing without deleting.
    if (conv.ownedBy !== 'helmx') {
      session.inFlightTurn = false
      void this.detachAndClearSession(session)
      return
    }
    if (conv.status === 'working' || conv.status === 'blocked') {
      session.inFlightTurn = true
      this.acquireManageLock(session)
      this.clearIdleTimer(session)
      return
    }
    if (session.activeRun === undefined) {
      const wasInFlight = session.inFlightTurn
      this.clearResumedTurnTimer(session)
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

    const childSession = this.managedByChild.get(conversationId)
    if (childSession !== undefined) {
      const run = childSession.activeRun
      childSession.inFlightTurn = false
      await this.detachAndClearSession(childSession)
      if (run !== undefined && run.finalizePromise === undefined) {
        await this.finalizeActiveRun(childSession, run, 'aborted')
      }
      return
    }
    const parentSession = this.managedByParent.get(conversationId)
    if (parentSession !== undefined) await this.destroyManagedSession(parentSession)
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
        sections: [
          ...turn.sections.filter((section) => section.id !== BTW_PLAN_MODE_SECTION_ID),
          { id: BTW_PLAN_MODE_SECTION_ID, text: BTW_PLAN_MODE_SECTION },
        ],
      }
    }
    const tools = turn.tools.filter((tool) => !BTW_DISALLOWED_SIDE_EFFECT_TOOLS.has(tool.name))
    return tools.length === turn.tools.length ? undefined : { tools, sections: [...turn.sections] }
  }

  /**
   * Hydrate surviving `keepOpen: true` `#btw` sessions from durable KV during `service.prepare()`
   * so in-memory tracking, `btwDoc` pointers, `manageConversation` locks, and all multi-turn
   * guards are armed BEFORE `harness.resume()` resumes any in-flight turn.
   */
  hydrateFromKv(): void {
    this.pendingReapIds.clear()
    this.pendingReapRawKeys.clear()

    interface HydrateCandidate {
      record: BtwKvRecord
      parentConv: ConversationSummary
      btwConv: ConversationSummary
      inFlightTurn: boolean
    }

    const now = this.deps.now()
    const idleTtlMs = this.effectiveIdleTtlMs()
    const candidatesByParent = new Map<number, HydrateCandidate>()

    let cursor: string | undefined
    do {
      const page = this.deps.kv.list(cursor !== undefined ? { cursor } : undefined)
      for (const item of page.items) {
        const raw = item.value as Partial<BtwKvRecord> | null | undefined
        const btwId = raw?.btwConversationId
        if (typeof btwId !== 'number' || !Number.isInteger(btwId) || btwId <= 0) {
          this.pendingReapRawKeys.add(item.key)
          continue
        }
        if (this.managedByChild.has(btwId)) continue
        if (item.key !== String(btwId)) this.pendingReapRawKeys.add(item.key)

        if (
          raw === null ||
          raw === undefined ||
          raw.keepOpen !== true ||
          raw.orphaned === true ||
          typeof raw.question !== 'string' ||
          raw.question.trim() === '' ||
          typeof raw.runId !== 'string' ||
          raw.runId.trim() === '' ||
          typeof raw.parentConversationId !== 'number' ||
          !Number.isInteger(raw.parentConversationId) ||
          raw.parentConversationId <= 0 ||
          raw.parentConversationId === btwId ||
          typeof raw.startedAt !== 'number' ||
          !Number.isFinite(raw.startedAt) ||
          typeof raw.lastActivityAt !== 'number' ||
          !Number.isFinite(raw.lastActivityAt) ||
          typeof raw.initialTempTitle !== 'string'
        ) {
          this.pendingReapIds.add(btwId)
          continue
        }

        const record = raw as BtwKvRecord
        let parentConv: ConversationSummary
        try {
          parentConv = this.deps.ctx.host.getConversation(record.parentConversationId)
        } catch (err: unknown) {
          if (isConversationNotFoundError(err)) {
            this.pendingReapIds.add(btwId)
            continue
          }
          throw err
        }

        let btwConv: ConversationSummary
        try {
          btwConv = this.deps.ctx.host.getConversation(btwId)
        } catch (err: unknown) {
          if (isConversationNotFoundError(err)) {
            this.pendingReapIds.add(btwId)
            continue
          }
          throw err
        }

        if (btwConv.ownedBy !== 'helmx') {
          this.pendingReapIds.add(btwId)
          continue
        }

        const inFlightTurn = btwConv.status === 'working' || btwConv.status === 'blocked'
        if (!inFlightTurn && idleTtlMs - (now - record.lastActivityAt) <= 0) {
          this.pendingReapIds.add(btwId)
          continue
        }

        const candidate: HydrateCandidate = { record, parentConv, btwConv, inFlightTurn }
        const existing = candidatesByParent.get(record.parentConversationId)
        if (existing !== undefined) {
          const candidateIsNewer =
            record.lastActivityAt > existing.record.lastActivityAt ||
            (record.lastActivityAt === existing.record.lastActivityAt &&
              (record.startedAt > existing.record.startedAt ||
                (record.startedAt === existing.record.startedAt && btwId > existing.record.btwConversationId)))
          if (candidateIsNewer) {
            this.pendingReapIds.add(existing.record.btwConversationId)
            candidatesByParent.set(record.parentConversationId, candidate)
          } else {
            this.pendingReapIds.add(btwId)
          }
        } else {
          candidatesByParent.set(record.parentConversationId, candidate)
        }
      }
      cursor = page.nextCursor
    } while (cursor !== undefined)

    for (const { record, parentConv, btwConv, inFlightTurn } of candidatesByParent.values()) {
      if (this.managedByParent.has(record.parentConversationId) || this.managedByChild.has(record.btwConversationId)) {
        continue
      }
      const effectiveProfileId =
        typeof record.profileId === 'string' && record.profileId.trim() !== '' ? record.profileId : btwConv.profileId
      const parentProfileId =
        typeof record.parentProfileId === 'string' && record.parentProfileId.trim() !== ''
          ? record.parentProfileId
          : parentConv.profileId
      const initialBaselineEntryId =
        typeof record.initialBaselineEntryId === 'string' && record.initialBaselineEntryId !== ''
          ? record.initialBaselineEntryId
          : undefined

      const session: ManagedBtwSession = {
        runId: record.runId,
        parentConversationId: record.parentConversationId,
        btwConversationId: record.btwConversationId,
        profileId: effectiveProfileId,
        parentProfileId,
        crossProfile: effectiveProfileId !== parentProfileId,
        question: this.deps.ctx.host.redact(record.question),
        readOnly: record.readOnly === true,
        keepOpen: true,
        effectiveModel: btwConv.model,
        prefixInherited: false,
        startedAt: record.startedAt,
        initialTempTitle: record.initialTempTitle,
        initialBaselineEntryId,
        lastActivityAt: record.lastActivityAt,
        idleTimer: undefined,
        resumedTurnTimer: undefined,
        releaseManage: undefined,
        inFlightTurn,
        activeRun: undefined,
      }

      this.managedByParent.set(session.parentConversationId, session)
      this.managedByChild.set(session.btwConversationId, session)
      this.setBtwDocPointer(session)

      if (inFlightTurn) {
        this.acquireManageLock(session)
        this.armResumedTurnTimer(session)
      } else {
        const remainingTtlMs = Math.max(1_000, idleTtlMs - Math.max(0, now - session.lastActivityAt))
        this.armIdleTimer(session, remainingTtlMs)
      }
    }
  }

  async reconcileOrphanedSessions(): Promise<void> {
    const reapIds = new Set<number>(this.pendingReapIds)
    this.pendingReapIds.clear()
    const rawKeysToDelete = new Set<string>(this.pendingReapRawKeys)
    this.pendingReapRawKeys.clear()

    let cursor: string | undefined
    do {
      const page = this.deps.kv.list(cursor !== undefined ? { cursor } : undefined)
      for (const item of page.items) {
        const raw = item.value as Partial<BtwKvRecord> | null | undefined
        const btwId = raw?.btwConversationId
        if (typeof btwId !== 'number' || !Number.isInteger(btwId) || btwId <= 0) {
          rawKeysToDelete.add(item.key)
          continue
        }
        if (!this.managedByChild.has(btwId)) {
          reapIds.add(btwId)
          if (item.key !== String(btwId)) rawKeysToDelete.add(item.key)
        }
      }
      cursor = page.nextCursor
    } while (cursor !== undefined)

    for (const btwId of reapIds) {
      if (this.stopping || this.managedByChild.has(btwId)) continue
      let conv: ConversationSummary | undefined
      try {
        conv = this.deps.ctx.host.getConversation(btwId)
      } catch (err: unknown) {
        if (!isConversationNotFoundError(err)) throw err
      }
      if (conv !== undefined && conv.ownedBy === 'helmx') {
        await this.deleteBtwRecordAndSession(btwId)
      } else {
        await this.deleteKvRecordSafe(btwId)
      }
    }

    if (rawKeysToDelete.size > 0 && !this.stopping) {
      try {
        for (const key of rawKeysToDelete) {
          this.deps.kv.delete(key)
        }
        await this.deps.kv.flush()
      } catch {
        // KV handle may be torn down during shutdown.
      }
    }
  }

  async stopAll(): Promise<void> {
    this.stopping = true
    const isHostClosing = this.deps.ctx.host.isClosing === true
    const sessions = [...this.managedByChild.values()]
    this.pendingReapIds.clear()
    this.pendingReapRawKeys.clear()

    for (const session of sessions) {
      const run = session.activeRun
      this.clearRunTimer(run)
      session.activeRun = undefined
      session.inFlightTurn = false
      this.detachSessionMaps(session)
      this.releaseManageLock(session)

      if (!isHostClosing) {
        this.clearBtwDocPointer(session.parentConversationId, session.btwConversationId)
        try {
          this.deps.kv.set(String(session.btwConversationId), {
            ...toKvRecord(session),
            orphaned: true,
          })
        } catch {
          // KV handle may be inactive.
        }
      }

      this.resolveRunIfUnsettled(session, run, {
        status: run?.forcedOutcome ?? 'aborted',
        includeBtwConversationId: isHostClosing && session.keepOpen,
      })
    }

    this.managedByParent.clear()
    this.managedByChild.clear()

    try {
      await this.deps.kv.flush()
    } catch {
      // KV handle may be inactive during teardown.
    }
  }
}
