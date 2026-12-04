/**
 * Stateful lifecycle & runner orchestration for `builtin:btw`:
 * - Probes active read-only action guards (e.g. `builtin:plan`) on the parent conversation;
 * - Forks a temporary `ownedBy: 'helmx'` conversation with `inheritPromptPrefix: true` (falling
 *   back cleanly on `fork_empty_history` or model override);
 * - Streams live tool progress into non-durable `ctx.sessionDoc('btw')`;
 * - Snapshots the redacted answer on settle/abort/timeout and immediately reaps `#btw` + KV.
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
  normalizeBtwModel,
  normalizeBtwTimeoutMs,
  type BtwAskInput,
  type BtwDismissOutput,
  type BtwKvRecord,
  type BtwPluginConfig,
  type BtwSessionSnapshot,
  type BtwStopOutput,
  type BtwToolCallSummary,
} from './contracts.js'
import {
  BTW_DISALLOWED_SIDE_EFFECT_TOOLS,
  BTW_PLAN_MODE_SECTION,
  BTW_PLAN_MODE_SECTION_ID,
  buildBtwPrompt,
  extractBtwTurnSnapshot,
  extractEntryToolUpdates,
  mergeToolCalls,
  sliceEntriesAfterBaseline,
} from './prompt.js'

const SETTLE_GRACE_MS = 2_000
const MAX_DETAIL_BACKFILL_PAGES = 5

interface ActiveBtwRun {
  readonly runId: string
  readonly parentConversationId: number
  readonly btwConversationId: number
  readonly question: string
  readonly effectiveModel: string | undefined
  readonly prefixInherited: boolean
  readonly sourceReadOnly: boolean
  readonly startedAt: number
  baselineEntryId: string | undefined
  releaseManage: (() => void) | undefined
  timer: ReturnType<typeof setTimeout> | undefined
  toolCalls: BtwToolCallSummary[]
  forcedOutcome: 'aborted' | 'timeout' | undefined
  superseded: boolean
  settled: boolean
  finalizePromise: Promise<BtwSessionSnapshot> | undefined
  readonly settlePromise: Promise<BtwSessionSnapshot>
  resolveSettle: (snapshot: BtwSessionSnapshot) => void
}

export interface BtwRunnerDeps {
  readonly ctx: HelmxPluginContext
  readonly kv: PluginKvHandle<BtwKvRecord>
  readonly btwDoc: PluginSessionDocHandle<BtwSessionSnapshot | null>
  readonly getConfig: () => BtwPluginConfig
  readonly now: () => number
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
      throw err
    }
  }
  return false
}

function buildSnapshot(
  run: ActiveBtwRun,
  fields: Partial<BtwSessionSnapshot> & { status: BtwSessionSnapshot['status'] },
): BtwSessionSnapshot {
  return {
    id: run.runId,
    parentConversationId: run.parentConversationId,
    question: run.question,
    status: fields.status,
    ...(fields.status === 'working' ? { btwConversationId: run.btwConversationId } : {}),
    answer: fields.answer ?? '',
    toolCalls: fields.toolCalls ?? run.toolCalls.map((t) => ({ ...t })),
    ...(run.effectiveModel !== undefined ? { model: run.effectiveModel } : {}),
    prefixInherited: run.prefixInherited,
    startedAt: run.startedAt,
    ...(fields.settledAt !== undefined ? { settledAt: fields.settledAt } : {}),
    ...(fields.durationMs !== undefined ? { durationMs: fields.durationMs } : {}),
    ...(fields.usage !== undefined ? { usage: fields.usage } : {}),
    ...(fields.error !== undefined ? { error: fields.error } : {}),
  }
}

export class BtwRunner {
  private readonly deps: BtwRunnerDeps
  private readonly activeByParent = new Map<number, ActiveBtwRun>()
  private readonly activeByChild = new Map<number, ActiveBtwRun>()
  private readonly readOnlyBtwIds = new Set<number>()
  private readonly parentQueue = createKeyedQueue<number>()
  private stopping = false

  constructor(deps: BtwRunnerDeps) {
    this.deps = deps
  }

  setStopping(stopping: boolean): void {
    this.stopping = stopping
  }

  isReadOnlyBtwConversation(conversationId: number): boolean {
    return this.readOnlyBtwIds.has(conversationId)
  }

  isActiveBtwConversation(conversationId: number): boolean {
    return this.activeByChild.has(conversationId)
  }

  liveTaskLabels(): string[] {
    return Array.from(
      this.activeByParent.values(),
      (run) => `btw:${run.parentConversationId}->${run.btwConversationId}`,
    )
  }

  private async fetchTurnEntries(btwId: number, baselineEntryId: string | undefined): Promise<ConversationEntry[]> {
    try {
      const firstPage = await this.deps.ctx.host.getConversationDetail(btwId, { limit: 200 })
      const chunks: ConversationEntry[][] = [firstPage.entries]
      let firstSlice = sliceEntriesAfterBaseline(firstPage.entries, baselineEntryId)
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

  private async deleteBtwRecordAndSession(btwId: number, releaseManage?: () => void): Promise<void> {
    if (releaseManage !== undefined) {
      try {
        releaseManage()
      } catch {
        // Guard may already have been released.
      }
    }
    this.readOnlyBtwIds.delete(btwId)
    try {
      await this.deps.ctx.host.deleteConversationGuarded(
        btwId,
        { expectedOwnership: 'helmx' },
        { allowActive: true },
      )
    } catch (err: unknown) {
      if (!isConversationNotFoundError(err)) {
        if (err instanceof HelmxError && err.code === 'ownership_conflict') {
          this.deps.kv.delete(String(btwId))
          await this.deps.kv.flush()
        }
        return
      }
    }
    this.deps.kv.delete(String(btwId))
    await this.deps.kv.flush()
  }

  private async finalizeRun(
    run: ActiveBtwRun,
    outcome: TurnOutcome,
    turnError?: string,
    assistantText?: string,
  ): Promise<BtwSessionSnapshot> {
    if (run.finalizePromise !== undefined) return run.finalizePromise
    run.finalizePromise = (async () => {
      if (run.timer !== undefined) {
        clearTimeout(run.timer)
        run.timer = undefined
      }
      run.settled = true
      if (this.activeByParent.get(run.parentConversationId) === run) {
        this.activeByParent.delete(run.parentConversationId)
      }
      if (this.activeByChild.get(run.btwConversationId) === run) {
        this.activeByChild.delete(run.btwConversationId)
      }

      const settledAt = this.deps.now()
      const durationMs = Math.max(0, settledAt - run.startedAt)
      const redact = (text: string): string => this.deps.ctx.host.redact(text)

      let extracted: ReturnType<typeof extractBtwTurnSnapshot> = { answer: '', toolCalls: [] }
      try {
        const turnEntries = await this.fetchTurnEntries(run.btwConversationId, run.baselineEntryId)
        extracted = extractBtwTurnSnapshot(turnEntries, redact)
      } catch {
        // Keep fallback empty answer/tools if detail read raced deletion.
      } finally {
        const release = run.releaseManage
        run.releaseManage = undefined
        await this.deleteBtwRecordAndSession(run.btwConversationId, release)
      }

      const finalStatus: BtwSessionSnapshot['status'] =
        run.forcedOutcome === 'timeout'
          ? 'timeout'
          : run.forcedOutcome === 'aborted' || outcome === 'aborted'
            ? 'aborted'
            : outcome === 'failed'
              ? 'error'
              : 'completed'

      const fallbackAnswer = assistantText !== undefined && assistantText.trim() !== '' ? redact(assistantText.trim()) : ''
      const answer = extracted.answer !== '' ? extracted.answer : fallbackAnswer
      const toolCalls = mergeToolCalls(run.toolCalls, extracted.toolCalls)
      const rawError = turnError?.trim() || extracted.error
      const safeError = rawError !== undefined && rawError !== '' ? redact(rawError).slice(0, BTW_MAX_ERROR_CHARS) : undefined

      const snapshot = buildSnapshot(run, {
        status: finalStatus,
        answer,
        toolCalls,
        settledAt,
        durationMs,
        ...(extracted.usage !== undefined ? { usage: extracted.usage } : {}),
        ...(finalStatus !== 'completed' && safeError !== undefined ? { error: safeError } : {}),
      })

      if (!run.superseded) {
        await this.deps.btwDoc.set(run.parentConversationId, snapshot)
      }
      run.resolveSettle(snapshot)
      return snapshot
    })()
    return run.finalizePromise
  }

  private async cancelAndReapRun(
    run: ActiveBtwRun,
    reason: 'aborted' | 'timeout',
    opts: { supersede?: boolean } = {},
  ): Promise<BtwSessionSnapshot> {
    if (opts.supersede === true) {
      run.superseded = true
    }
    if (run.forcedOutcome === undefined) {
      run.forcedOutcome = reason
    }
    if (run.timer !== undefined) {
      clearTimeout(run.timer)
      run.timer = undefined
    }
    if (run.finalizePromise !== undefined) {
      return run.finalizePromise
    }

    try {
      await this.deps.ctx.host.abortConversationGuarded(run.btwConversationId, { expectedOwnership: 'helmx' })
    } catch (err: unknown) {
      if (!isConversationNotFoundError(err)) {
        // Conversation may already be idle/settled; settle wait / forced finalize handles cleanup.
      }
    }

    // Wait briefly for `onTurnSettled` to run naturally so final partial/assistant text is captured,
    // then force finalize+reap if no turn was running or settlement timed out.
    let graceTimer: ReturnType<typeof setTimeout> | undefined
    const settled = await Promise.race([
      run.settlePromise,
      new Promise<null>((resolve) => {
        graceTimer = setTimeout(() => resolve(null), SETTLE_GRACE_MS)
      }),
    ])
    if (graceTimer !== undefined) clearTimeout(graceTimer)
    if (settled !== null) return settled

    return this.finalizeRun(run, reason === 'timeout' ? 'failed' : 'aborted')
  }

  async ask(parentConversationId: number, input: BtwAskInput): Promise<BtwSessionSnapshot> {
    if (this.stopping) {
      throw new HelmxError('plugin_stopping', 'builtin:btw plugin is stopping', 503)
    }
    const rawQuestion = typeof input.question === 'string' ? input.question.trim() : ''
    if (rawQuestion === '' || rawQuestion.length > BTW_MAX_QUESTION_CHARS) {
      throw new HelmxError(
        'validation_error',
        `question must be a non-empty string within ${BTW_MAX_QUESTION_CHARS} characters`,
        400,
      )
    }

    const run = await this.parentQueue.enqueue(parentConversationId, async (): Promise<ActiveBtwRun> => {
      if (this.stopping) {
        throw new HelmxError('plugin_stopping', 'builtin:btw plugin is stopping', 503)
      }
      const parent = this.deps.ctx.host.getConversation(parentConversationId)
      const config = this.deps.getConfig()
      const configuredModel = normalizeBtwModel(config.model)
      const requestedModel = normalizeBtwModel(input.model)
      const effectiveModel = requestedModel ?? configuredModel
      const defaultTimeoutMs = normalizeBtwTimeoutMs(config.timeoutMs)
      const timeoutMs = normalizeBtwTimeoutMs(input.timeoutMs, defaultTimeoutMs)

      const existing = this.activeByParent.get(parentConversationId)
      if (existing !== undefined) {
        await this.cancelAndReapRun(existing, 'aborted', { supersede: true })
      }

      const sourceReadOnly = isSourceReadOnlyGuarded(this.deps.ctx, parentConversationId)
      const modelMatchesParent = effectiveModel === undefined || effectiveModel === parent.model
      const requestInheritPrefix = !sourceReadOnly && modelMatchesParent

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
      let resolveSettle!: (snapshot: BtwSessionSnapshot) => void
      const settlePromise = new Promise<BtwSessionSnapshot>((resolve) => {
        resolveSettle = resolve
      })
      const startedAt = this.deps.now()
      const runRecord: ActiveBtwRun = {
        runId: randomUUID(),
        parentConversationId,
        btwConversationId: btwId,
        question: this.deps.ctx.host.redact(rawQuestion),
        effectiveModel: effectiveModel ?? parent.model,
        prefixInherited,
        sourceReadOnly,
        startedAt,
        baselineEntryId: undefined,
        releaseManage: undefined,
        timer: undefined,
        toolCalls: [],
        forcedOutcome: undefined,
        superseded: false,
        settled: false,
        finalizePromise: undefined,
        settlePromise,
        resolveSettle,
      }

      if (sourceReadOnly) {
        this.readOnlyBtwIds.add(btwId)
      }

      try {
        runRecord.releaseManage = this.deps.ctx.host.manageConversation(btwId)
        this.deps.kv.set(String(btwId), {
          runId: runRecord.runId,
          parentConversationId,
          btwConversationId: btwId,
          startedAt,
        })
        await this.deps.kv.flush()

        const needsTag = !btwSummary.tags.includes(BTW_TAG)
        const needsModel = effectiveModel !== undefined && btwSummary.model !== effectiveModel
        if (needsTag || needsModel) {
          const updated = await this.deps.ctx.host.updateConversationGuarded(
            btwId,
            {
              ...(needsTag ? { tags: [...btwSummary.tags, BTW_TAG] } : {}),
              ...(needsModel ? { model: effectiveModel } : {}),
            },
            { expectedOwnership: 'helmx' },
          )
          void updated
        }

        const baseline = await this.deps.ctx.host.getConversationDetail(btwId, { limit: 1 })
        runRecord.baselineEntryId = baseline.entries[baseline.entries.length - 1]?.id

        this.activeByParent.set(parentConversationId, runRecord)
        this.activeByChild.set(btwId, runRecord)

        runRecord.timer = setTimeout(() => {
          void this.cancelAndReapRun(runRecord, 'timeout').catch(() => undefined)
        }, timeoutMs)

        await this.deps.btwDoc.set(parentConversationId, buildSnapshot(runRecord, { status: 'working' }))

        await this.deps.ctx.host.submitInputGuarded(
          btwId,
          buildBtwPrompt(rawQuestion),
          {
            origin: 'agent',
            whenBusy: 'reject',
            requestId: `btw:${runRecord.runId}`,
          },
          { expectedOwnership: 'helmx' },
        )
        return runRecord
      } catch (err: unknown) {
        if (runRecord.timer !== undefined) {
          clearTimeout(runRecord.timer)
          runRecord.timer = undefined
        }
        if (this.activeByParent.get(parentConversationId) === runRecord) {
          this.activeByParent.delete(parentConversationId)
        }
        if (this.activeByChild.get(btwId) === runRecord) {
          this.activeByChild.delete(btwId)
        }
        const release = runRecord.releaseManage
        runRecord.releaseManage = undefined
        await this.deleteBtwRecordAndSession(btwId, release)
        const errMsg = this.deps.ctx.host.redact(errorMessageOf(err)).slice(0, BTW_MAX_ERROR_CHARS)
        const failedSnapshot = buildSnapshot(runRecord, {
          status: 'error',
          settledAt: this.deps.now(),
          durationMs: Math.max(0, this.deps.now() - startedAt),
          error: errMsg,
        })
        await this.deps.btwDoc.set(parentConversationId, failedSnapshot)
        runRecord.resolveSettle(failedSnapshot)
        throw err
      }
    })

    if (input.wait === false) {
      return buildSnapshot(run, { status: 'working' })
    }
    return run.settlePromise
  }

  async stop(parentConversationId: number): Promise<BtwStopOutput> {
    const active = this.activeByParent.get(parentConversationId)
    if (active === undefined) {
      return {
        stopped: false,
        snapshot: this.deps.btwDoc.get(parentConversationId) ?? null,
      }
    }
    const snapshot = await this.cancelAndReapRun(active, 'aborted')
    return { stopped: true, snapshot }
  }

  async dismiss(parentConversationId: number): Promise<BtwDismissOutput> {
    if (this.activeByParent.has(parentConversationId)) {
      return { dismissed: false }
    }
    const current = this.deps.btwDoc.get(parentConversationId)
    await this.deps.btwDoc.delete(parentConversationId)
    return { dismissed: current !== null && current !== undefined }
  }

  handleTurnSettled(conversationId: number, outcome: TurnOutcome, error?: string, assistantText?: string): void {
    if (this.stopping) return
    const run = this.activeByChild.get(conversationId)
    if (run === undefined) return
    void this.finalizeRun(run, outcome, error, assistantText).catch(() => undefined)
  }

  handleConversationEntry(payload: unknown): void {
    if (this.stopping) return
    const meta = asConversationEntryEvent(payload)
    if (meta === undefined) return
    const run = this.activeByChild.get(meta.conversationId)
    if (run === undefined || run.settled) return
    const rawEntry = (payload as { entry: ConversationEntry }).entry
    if (rawEntry.id === run.baselineEntryId) return
    const deltas = extractEntryToolUpdates(rawEntry, (text) => this.deps.ctx.host.redact(text))
    if (deltas.length === 0) return
    run.toolCalls = mergeToolCalls(run.toolCalls, deltas)
    this.deps.btwDoc.set(run.parentConversationId, buildSnapshot(run, { status: 'working' }))
  }

  async handleConversationDeleted(payload: unknown): Promise<void> {
    if (this.stopping) return
    const conversationId = asDeletedConversationId(payload)
    if (conversationId === undefined) return
    const childRun = this.activeByChild.get(conversationId)
    if (childRun !== undefined && childRun.finalizePromise === undefined) {
      await this.finalizeRun(childRun, 'aborted')
      return
    }
    const parentRun = this.activeByParent.get(conversationId)
    if (parentRun !== undefined) {
      await this.cancelAndReapRun(parentRun, 'aborted', { supersede: true })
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
    if (!this.activeByChild.has(conversationId)) return undefined

    if (this.readOnlyBtwIds.has(conversationId)) {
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
        if (!this.activeByChild.has(item.value.btwConversationId)) {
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
    const active = [...this.activeByParent.values()]
    await Promise.allSettled(active.map((run) => this.cancelAndReapRun(run, 'aborted')))
  }
}
