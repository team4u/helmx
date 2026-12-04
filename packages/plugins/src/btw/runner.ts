/**
 * Stateful lifecycle & runner orchestration for `builtin:btw`:
 * - Resolves `#btw` targets back to their original parent conversation to prevent nested `#btw -> #btw` chains;
 * - Replaces any prior managed `#btw` on the parent before forking from the parent's latest clean anchor;
 * - Probes active read-only action guards (e.g. `builtin:plan`) on the parent conversation and inherits them across all turns;
 * - Submits clean user question text (zero XML wrapper) into `#btw`;
 * - Supports `keepOpen: false` (default CLI one-shot settle-and-reap) and `keepOpen: true` (native multi-turn side thread
 *   with lightweight `btwDoc` pointer, idle TTL auto-reap, in-place `keep` promotion, and explicit `dismiss`);
 * - Guards all turns of managed `#btw` against nested `agent_spawn`, side-effect tools, and Plan Mode write violations.
 */
import { randomUUID } from 'node:crypto'
import {
  CONVERSATION_ACTION_GUARD_CAPABILITY_ID,
  HelmxError,
  type ConversationActionGuardCapability,
  type ConversationEntry,
  type ConversationSummary,
  type HelmxPluginContext,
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
  BTW_MAX_ERROR_CHARS,
  BTW_MAX_QUESTION_CHARS,
  BTW_PLUGIN_ID,
  BTW_READ_ONLY_TOOLS,
  BTW_TAG,
  formatBtwTempTitle,
  normalizeBtwIdleTtlMs,
  normalizeBtwModel,
  normalizeBtwTimeoutMs,
  resolvePromotedBtwTitle,
  type BtwAskInput,
  type BtwAskResult,
  type BtwDismissOutput,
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
  extractBtwTurnSnapshot,
  extractEntryToolUpdates,
  mergeToolCalls,
  sliceEntriesAfterBaseline,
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
  readonly question: string
  readonly readOnly: boolean
  readonly keepOpen: boolean
  readonly effectiveModel: string | undefined
  readonly prefixInherited: boolean
  readonly startedAt: number
  readonly initialTempTitle: string
  lastActivityAt: number
  idleTimer: ReturnType<typeof setTimeout> | undefined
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
  const providers = ctx.consume<ConversationActionGuardCapability>(CONVERSATION_ACTION_GUARD_CAPABILITY_ID)
  for (const provider of providers) {
    if (provider.pluginId === BTW_PLUGIN_ID) continue
    const impl = provider.impl
    if (!impl || typeof impl.assertActionAllowed !== 'function') continue
    try {
      impl.assertActionAllowed({
        conversationId: parentConversationId,
        pluginId: BTW_PLUGIN_ID,
        actionId: BTW_ACTION_ASK,
        idempotent: false,
        surface: 'plugin',
      })
    } catch (err: unknown) {
      if (err instanceof HelmxError && err.code === 'action_read_only_violation') {
        return true
      }
      if (isConversationNotFoundError(err)) {
        return false
      }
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
  if (typeof candidate.id !== 'number' || typeof candidate.status !== 'string') return undefined
  return candidate as ConversationSummary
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
    prefixInherited: session.prefixInherited,
    startedAt: run.startedAt,
    ...(fields.settledAt !== undefined ? { settledAt: fields.settledAt } : {}),
    ...(fields.durationMs !== undefined ? { durationMs: fields.durationMs } : {}),
    ...(fields.usage !== undefined ? { usage: fields.usage } : {}),
    ...(fields.error !== undefined ? { error: fields.error } : {}),
  }
}

function toSessionState(session: ManagedBtwSession): BtwSessionState {
  return {
    id: session.runId,
    parentConversationId: session.parentConversationId,
    btwConversationId: session.btwConversationId,
    question: session.question,
    readOnly: session.readOnly,
    startedAt: session.startedAt,
  }
}

function toKvRecord(session: ManagedBtwSession): BtwKvRecord {
  return {
    runId: session.runId,
    parentConversationId: session.parentConversationId,
    btwConversationId: session.btwConversationId,
    readOnly: session.readOnly,
    keepOpen: session.keepOpen,
    startedAt: session.startedAt,
    lastActivityAt: session.lastActivityAt,
    initialTempTitle: session.initialTempTitle,
  }
}

export class BtwRunner {
  private readonly deps: BtwRunnerDeps
  private readonly managedByParent = new Map<number, ManagedBtwSession>()
  private readonly managedByChild = new Map<number, ManagedBtwSession>()
  private readonly parentQueue = createKeyedQueue<number>()
  private stopping = false

  constructor(deps: BtwRunnerDeps) {
    this.deps = deps
  }

  private scheduleTimer(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
    if (this.deps.scheduleTimer !== undefined) {
      return this.deps.scheduleTimer(fn, ms)
    }
    const handle = setTimeout(fn, ms)
    ;(handle as { unref?: () => void }).unref?.()
    return handle
  }

  private clearTimer(handle: ReturnType<typeof setTimeout> | undefined): void {
    if (handle === undefined) return
    if (this.deps.clearScheduledTimer !== undefined) {
      this.deps.clearScheduledTimer(handle)
      return
    }
    clearTimeout(handle)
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
    if (session === undefined) return false
    return session.readOnly || isSourceReadOnlyGuarded(this.deps.ctx, session.parentConversationId)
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

  private resolveParentId(targetId: number): number {
    return this.managedByChild.get(targetId)?.parentConversationId ?? targetId
  }

  private findManagedByTarget(targetId: number): ManagedBtwSession | undefined {
    return this.managedByChild.get(targetId) ?? this.managedByParent.get(targetId)
  }

  private acquireManageLock(session: ManagedBtwSession): void {
    if (session.releaseManage !== undefined) return
    session.releaseManage = this.deps.ctx.host.manageConversation(session.btwConversationId)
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

  private armIdleTimer(session: ManagedBtwSession): void {
    this.clearIdleTimer(session)
    if (!session.keepOpen || this.stopping || session.inFlightTurn || session.activeRun !== undefined) {
      return
    }
    if (this.managedByChild.get(session.btwConversationId) !== session) return
    const ttlMs = this.effectiveIdleTtlMs()
    session.idleTimer = this.scheduleTimer(() => {
      session.idleTimer = undefined
      void this.handleIdleTimeout(session).catch(() => undefined)
    }, ttlMs)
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
      if (!session.inFlightTurn && session.activeRun === undefined) {
        this.armIdleTimer(session)
      }
    }
  }

  private setBtwDocPointer(session: ManagedBtwSession): void {
    const state = toSessionState(session)
    try {
      this.deps.btwDoc.set(session.parentConversationId, state)
    } catch {
      // Parent conversation may have been deleted concurrently.
    }
    try {
      this.deps.btwDoc.set(session.btwConversationId, state)
    } catch {
      // Child conversation may have been deleted concurrently.
    }
  }

  private clearBtwDocPointer(parentId: number, btwId: number): void {
    for (const cid of [parentId, btwId]) {
      try {
        const cur = this.deps.btwDoc.get(cid)
        if (cur !== null && cur.btwConversationId === btwId) {
          this.deps.btwDoc.delete(cid)
        }
      } catch {
        // Conversation may already be deleted or plugin stopping.
      }
    }
  }

  private detachSessionMaps(session: ManagedBtwSession): void {
    this.clearIdleTimer(session)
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

  private async deleteBtwRecordAndSession(btwId: number, session?: ManagedBtwSession): Promise<void> {
    if (session !== undefined) {
      this.releaseManageLock(session)
    }
    try {
      await this.deps.ctx.host.deleteConversationGuarded(
        btwId,
        { expectedOwnership: 'helmx' },
        { allowActive: true },
      )
    } catch (err: unknown) {
      if (!isConversationNotFoundError(err)) {
        if (err instanceof HelmxError && err.code === 'ownership_conflict') {
          await this.deleteKvRecordSafe(btwId)
        }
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
      let pages = 1
      while (cursor !== undefined && pages < MAX_DETAIL_BACKFILL_PAGES) {
        const page = await this.deps.ctx.host.getConversationDetail(btwId, { limit: 200, cursor })
        chunks.unshift(page.entries)
        const slice = sliceEntriesAfterBaseline(page.entries, baselineEntryId)
        if (slice.found) {
          return [...slice.entries, ...chunks.slice(1).flat()]
        }
        cursor = page.nextCursor
        pages += 1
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
      if (run.timer !== undefined) {
        this.clearTimer(run.timer)
        run.timer = undefined
      }
      run.settled = true
      if (session.activeRun === run) {
        session.activeRun = undefined
      }
      session.inFlightTurn = false

      const settledAt = this.deps.now()
      const durationMs = Math.max(0, settledAt - run.startedAt)
      const redact = (text: string): string => this.deps.ctx.host.redact(text)

      let extracted: ReturnType<typeof extractBtwTurnSnapshot> = { answer: '', toolCalls: [] }
      try {
        const turnEntries = await this.fetchTurnEntries(session.btwConversationId, run.baselineEntryId)
        extracted = extractBtwTurnSnapshot(turnEntries, redact)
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
      if (stillManaged) {
        this.touchSessionActivity(session)
      }

      const finalStatus: BtwAskResult['status'] =
        run.forcedOutcome === 'timeout'
          ? 'timeout'
          : run.forcedOutcome === 'aborted' || outcome === 'aborted'
            ? 'aborted'
            : outcome === 'failed'
              ? 'error'
              : 'completed'

      const fallbackAnswer =
        assistantText !== undefined && assistantText.trim() !== '' ? redact(assistantText.trim()) : ''
      const answer = extracted.answer !== '' ? extracted.answer : fallbackAnswer
      const toolCalls = mergeToolCalls(run.toolCalls, extracted.toolCalls)
      const rawError = turnError?.trim() || extracted.error
      const safeError =
        rawError !== undefined && rawError !== '' ? redact(rawError).slice(0, BTW_MAX_ERROR_CHARS) : undefined

      const result = buildAskResult(session, run, {
        status: finalStatus,
        includeBtwConversationId: stillManaged,
        answer,
        toolCalls,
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
    if (run.forcedOutcome === undefined) {
      run.forcedOutcome = reason
    }
    if (run.timer !== undefined) {
      this.clearTimer(run.timer)
      run.timer = undefined
    }
    if (run.finalizePromise !== undefined) {
      return run.finalizePromise
    }

    try {
      await this.deps.ctx.host.abortConversationGuarded(session.btwConversationId, { expectedOwnership: 'helmx' })
    } catch (err: unknown) {
      if (!isConversationNotFoundError(err)) {
        // Conversation may already be idle/settled; settle wait / forced finalize handles cleanup.
      }
    }

    let graceTimer: ReturnType<typeof setTimeout> | undefined
    const settled = await Promise.race([
      run.settlePromise,
      new Promise<null>((resolve) => {
        graceTimer = setTimeout(() => resolve(null), SETTLE_GRACE_MS)
      }),
    ])
    if (graceTimer !== undefined) clearTimeout(graceTimer)
    if (settled !== null) return settled

    return this.finalizeActiveRun(session, run, reason === 'timeout' ? 'failed' : 'aborted')
  }

  private async destroyManagedSession(session: ManagedBtwSession): Promise<void> {
    const run = session.activeRun
    if (run !== undefined && run.timer !== undefined) {
      this.clearTimer(run.timer)
      run.timer = undefined
    }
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

    if (run !== undefined && !run.settled) {
      run.settled = true
      const settledAt = this.deps.now()
      run.resolveSettle(
        buildAskResult(session, run, {
          status: run.forcedOutcome ?? 'aborted',
          includeBtwConversationId: false,
          settledAt,
          durationMs: Math.max(0, settledAt - run.startedAt),
        }),
      )
    }
  }

  private async handleIdleTimeout(session: ManagedBtwSession): Promise<void> {
    if (this.stopping) return
    if (this.managedByChild.get(session.btwConversationId) !== session) return
    if (session.inFlightTurn || session.activeRun !== undefined) return

    await this.parentQueue.enqueue(session.parentConversationId, async () => {
      if (this.stopping) return
      if (this.managedByChild.get(session.btwConversationId) !== session) return
      if (session.inFlightTurn || session.activeRun !== undefined) return

      let conv: ConversationSummary
      try {
        conv = this.deps.ctx.host.getConversation(session.btwConversationId)
      } catch (err: unknown) {
        if (isConversationNotFoundError(err)) {
          this.detachSessionMaps(session)
          this.releaseManageLock(session)
          await this.deleteKvRecordSafe(session.btwConversationId)
          this.clearBtwDocPointer(session.parentConversationId, session.btwConversationId)
          return
        }
        return
      }

      if (conv.ownedBy !== 'helmx') {
        this.detachSessionMaps(session)
        this.releaseManageLock(session)
        await this.deleteKvRecordSafe(session.btwConversationId)
        this.clearBtwDocPointer(session.parentConversationId, session.btwConversationId)
        return
      }

      if (conv.status === 'working' || conv.status === 'blocked') {
        return
      }

      await this.destroyManagedSession(session)
    })
  }

  async ask(targetConversationId: number, input: BtwAskInput): Promise<BtwAskResult> {
    if (this.stopping) {
      throw new HelmxError('plugin_stopping', 'builtin:btw plugin is stopping', 409)
    }
    const rawQuestion = typeof input.question === 'string' ? input.question.trim() : ''
    if (rawQuestion === '' || rawQuestion.length > BTW_MAX_QUESTION_CHARS) {
      throw new HelmxError(
        'validation_error',
        `question must be a non-empty string within ${BTW_MAX_QUESTION_CHARS} characters`,
        400,
      )
    }

    const keepOpen = input.keepOpen === true
    const parentConversationId = this.resolveParentId(targetConversationId)

    const { session, run } = await this.parentQueue.enqueue(
      parentConversationId,
      async (): Promise<{ session: ManagedBtwSession; run: ActiveBtwRun }> => {
        if (this.stopping) {
          throw new HelmxError('plugin_stopping', 'builtin:btw plugin is stopping', 409)
        }
        const parent = this.deps.ctx.host.getConversation(parentConversationId)
        const config = this.deps.getConfig()
        const configuredModel = normalizeBtwModel(config.model)
        const requestedModel = normalizeBtwModel(input.model)
        const effectiveModel = requestedModel ?? configuredModel
        const defaultTimeoutMs = normalizeBtwTimeoutMs(config.timeoutMs)
        const timeoutMs = normalizeBtwTimeoutMs(input.timeoutMs, defaultTimeoutMs)

        // Replace any prior managed #btw on this parent before forking cleanly from parent's latest anchor.
        const existing = this.managedByParent.get(parentConversationId)
        if (existing !== undefined) {
          await this.destroyManagedSession(existing)
        }

        const readOnly = isSourceReadOnlyGuarded(this.deps.ctx, parentConversationId)
        const modelMatchesParent = effectiveModel === undefined || effectiveModel === parent.model
        const requestInheritPrefix = !readOnly && modelMatchesParent

        const tempTitle = formatBtwTempTitle(rawQuestion)
        let btwSummary: ConversationSummary
        let forkedFromHistory = false
        try {
          btwSummary = await this.deps.ctx.host.forkConversation(parentConversationId, {
            ownedBy: 'helmx',
            title: tempTitle,
            inheritPromptPrefix: requestInheritPrefix,
          })
          forkedFromHistory = true
        } catch (err: unknown) {
          if (!(err instanceof HelmxError) || err.code !== 'fork_empty_history') {
            throw err
          }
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

        const btwId = btwSummary.id
        const prefixInherited = forkedFromHistory && requestInheritPrefix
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
          question: this.deps.ctx.host.redact(rawQuestion),
          readOnly,
          keepOpen,
          effectiveModel: effectiveModel ?? parent.model,
          prefixInherited,
          startedAt,
          initialTempTitle: tempTitle,
          lastActivityAt: startedAt,
          idleTimer: undefined,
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
          runRecord.baselineEntryId = baseline.entries[baseline.entries.length - 1]?.id

          if (keepOpen) {
            this.setBtwDocPointer(sessionRecord)
          }

          runRecord.timer = this.scheduleTimer(() => {
            runRecord.timer = undefined
            void this.cancelActiveRun(sessionRecord, runRecord, 'timeout').catch(() => undefined)
          }, timeoutMs)

          await this.deps.ctx.host.submitInputGuarded(
            btwId,
            rawQuestion,
            {
              origin: 'agent',
              whenBusy: 'reject',
              requestId: `btw:${runId}`,
            },
            { expectedOwnership: 'helmx' },
          )
          return { session: sessionRecord, run: runRecord }
        } catch (err: unknown) {
          if (runRecord.timer !== undefined) {
            this.clearTimer(runRecord.timer)
            runRecord.timer = undefined
          }
          sessionRecord.activeRun = undefined
          sessionRecord.inFlightTurn = false
          this.detachSessionMaps(sessionRecord)
          await this.deleteBtwRecordAndSession(btwId, sessionRecord)
          if (keepOpen) {
            this.clearBtwDocPointer(parentConversationId, btwId)
          }
          const errMsg = this.deps.ctx.host.redact(errorMessageOf(err)).slice(0, BTW_MAX_ERROR_CHARS)
          const failedResult = buildAskResult(sessionRecord, runRecord, {
            status: 'error',
            includeBtwConversationId: false,
            settledAt: this.deps.now(),
            durationMs: Math.max(0, this.deps.now() - startedAt),
            error: errMsg,
          })
          runRecord.settled = true
          runRecord.resolveSettle(failedResult)
          throw err
        }
      },
    )

    if (input.wait === false) {
      return buildAskResult(session, run, { status: 'working', includeBtwConversationId: true })
    }
    return run.settlePromise
  }

  async stop(targetConversationId: number): Promise<BtwStopOutput> {
    const session = this.findManagedByTarget(targetConversationId)
    if (session === undefined) {
      return { stopped: false, keptOpen: false }
    }
    if (session.activeRun !== undefined) {
      const result = await this.cancelActiveRun(session, session.activeRun, 'aborted')
      const stillOpen = session.keepOpen && this.managedByChild.get(session.btwConversationId) === session
      return {
        stopped: true,
        ...(stillOpen ? { btwConversationId: session.btwConversationId } : {}),
        keptOpen: stillOpen,
        result,
      }
    }

    let isLiveBusy = session.inFlightTurn
    if (!isLiveBusy) {
      try {
        const conv = this.deps.ctx.host.getConversation(session.btwConversationId)
        isLiveBusy = conv.status === 'working' || conv.status === 'blocked'
      } catch (err: unknown) {
        if (isConversationNotFoundError(err)) {
          this.detachSessionMaps(session)
          this.releaseManageLock(session)
          await this.deleteKvRecordSafe(session.btwConversationId)
          this.clearBtwDocPointer(session.parentConversationId, session.btwConversationId)
          return { stopped: false, keptOpen: false }
        }
      }
    }
    if (!isLiveBusy) {
      return {
        stopped: false,
        ...(session.keepOpen ? { btwConversationId: session.btwConversationId } : {}),
        keptOpen: session.keepOpen,
      }
    }

    try {
      await this.deps.ctx.host.abortConversationGuarded(session.btwConversationId, { expectedOwnership: 'helmx' })
    } catch (err: unknown) {
      if (!isConversationNotFoundError(err)) {
        throw err
      }
    }
    return {
      stopped: true,
      btwConversationId: session.btwConversationId,
      keptOpen: true,
    }
  }

  async dismiss(targetConversationId: number): Promise<BtwDismissOutput> {
    const session = this.findManagedByTarget(targetConversationId)
    if (session === undefined) {
      let hadDoc = false
      try {
        const existingDoc = this.deps.btwDoc.get(targetConversationId)
        if (existingDoc !== null) {
          hadDoc = true
          this.deps.btwDoc.delete(targetConversationId)
        }
      } catch {
        // Ignore if conversation doesn't exist.
      }
      return { dismissed: hadDoc }
    }

    return this.parentQueue.enqueue(session.parentConversationId, async (): Promise<BtwDismissOutput> => {
      if (this.managedByChild.get(session.btwConversationId) !== session) {
        return { dismissed: false }
      }
      const btwId = session.btwConversationId
      await this.destroyManagedSession(session)
      return { dismissed: true, btwConversationId: btwId }
    })
  }

  async keep(targetConversationId: number): Promise<BtwKeepOutput> {
    const session = this.findManagedByTarget(targetConversationId)
    if (session === undefined) {
      return { kept: false }
    }

    return this.parentQueue.enqueue(session.parentConversationId, async (): Promise<BtwKeepOutput> => {
      if (this.managedByChild.get(session.btwConversationId) !== session) {
        return { kept: false }
      }
      const btwId = session.btwConversationId
      const parentId = session.parentConversationId
      const run = session.activeRun
      if (run !== undefined && run.timer !== undefined) {
        this.clearTimer(run.timer)
        run.timer = undefined
      }

      let conv: ConversationSummary
      try {
        conv = this.deps.ctx.host.getConversation(btwId)
      } catch (err: unknown) {
        if (isConversationNotFoundError(err)) {
          this.detachSessionMaps(session)
          this.releaseManageLock(session)
          await this.deleteKvRecordSafe(btwId)
          this.clearBtwDocPointer(parentId, btwId)
          return { kept: false }
        }
        throw err
      }

      // Detach from plugin management before promoting so hooks/guards cease immediately.
      session.activeRun = undefined
      session.inFlightTurn = false
      this.detachSessionMaps(session)
      this.releaseManageLock(session)
      this.clearBtwDocPointer(parentId, btwId)
      await this.deleteKvRecordSafe(btwId)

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

      if (run !== undefined && !run.settled) {
        run.settled = true
        run.resolveSettle(
          buildAskResult(session, run, {
            status: 'completed',
            includeBtwConversationId: true,
            settledAt: this.deps.now(),
            durationMs: Math.max(0, this.deps.now() - run.startedAt),
          }),
        )
      }

      return {
        kept: true,
        conversationId: btwId,
        title: nextTitle,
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
      this.detachSessionMaps(session)
      this.releaseManageLock(session)
      this.clearBtwDocPointer(session.parentConversationId, session.btwConversationId)
      void this.deleteKvRecordSafe(session.btwConversationId)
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
      session.inFlightTurn = false
      this.releaseManageLock(session)
      if (wasInFlight) {
        this.touchSessionActivity(session)
      }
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
        if (deltas.length > 0) {
          session.activeRun.toolCalls = mergeToolCalls(session.activeRun.toolCalls, deltas)
        }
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
      this.detachSessionMaps(childSession)
      childSession.inFlightTurn = false
      this.releaseManageLock(childSession)
      await this.deleteKvRecordSafe(childSession.btwConversationId)
      this.clearBtwDocPointer(childSession.parentConversationId, childSession.btwConversationId)
      if (run !== undefined && run.finalizePromise === undefined) {
        await this.finalizeActiveRun(childSession, run, 'aborted')
      }
      return
    }

    const parentSession = this.managedByParent.get(conversationId)
    if (parentSession !== undefined) {
      await this.destroyManagedSession(parentSession)
    }
  }

  filterBeforeTurn(turn: {
    conversation: { id: number }
    tools: ReadonlyArray<{ name: string }>
    sections: ReadonlyArray<{ id: string; text: string }>
  }):
    | {
        tools: Array<{ name: string }>
        sections: Array<{ id: string; text: string }>
      }
    | undefined {
    const conversationId = turn.conversation.id
    const session = this.managedByChild.get(conversationId)
    if (session === undefined) return undefined

    const readOnly = session.readOnly || isSourceReadOnlyGuarded(this.deps.ctx, session.parentConversationId)
    if (readOnly) {
      const tools = turn.tools.filter(
        (tool) => BTW_READ_ONLY_TOOLS.has(tool.name) && !BTW_DISALLOWED_SIDE_EFFECT_TOOLS.has(tool.name),
      )
      const sections = [
        ...turn.sections.filter((section) => section.id !== BTW_PLAN_MODE_SECTION_ID),
        { id: BTW_PLAN_MODE_SECTION_ID, text: BTW_PLAN_MODE_SECTION },
      ]
      return { tools, sections }
    }

    const tools = turn.tools.filter((tool) => !BTW_DISALLOWED_SIDE_EFFECT_TOOLS.has(tool.name))
    if (tools.length === turn.tools.length) return undefined
    return { tools, sections: [...turn.sections] }
  }

  async reconcileOrphanedSessions(): Promise<void> {
    const records: BtwKvRecord[] = []
    let cursor: string | undefined
    do {
      const page = this.deps.kv.list(cursor !== undefined ? { cursor } : undefined)
      for (const item of page.items) {
        if (!this.managedByChild.has(item.value.btwConversationId)) {
          records.push(item.value)
        }
      }
      cursor = page.nextCursor
    } while (cursor !== undefined)

    for (const record of records) {
      await this.deleteBtwRecordAndSession(record.btwConversationId)
    }
  }

  async stopAll(): Promise<void> {
    this.stopping = true
    const sessions = [...this.managedByChild.values()]
    await Promise.allSettled(sessions.map((session) => this.destroyManagedSession(session)))
  }
}
