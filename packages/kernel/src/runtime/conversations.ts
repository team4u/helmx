/**
 * ConversationTracker: flattened pi-durable conversation view layer for Helmx.
 * Owns per-conversation mirrors, synchronous observer adoption, logical-run settlement,
 * input correlation, O(1) busy accounting, five-state summaries, and contextUsage caching.
 */
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { Models } from '@earendil-works/pi-ai'
import type { ConversationView, EntryRecord, Harness, Observer } from '@earendil-works/pi-durable'
import {
  HelmxError, isHubActivityBusy, type ConversationEntry, type ConversationForkSource, type ConversationInput,
  type ConversationLive, type ConversationStatus, type ConversationSummary, type HubActivityCounts,
  type QueuedTurnSteer, type TurnOutcome, type TurnSettledPayload,
} from '@helmx/protocol'
import { compactingOf } from './context-usage.js'
import { ContextUsageRefresh } from './context-usage-refresh.js'
import {
  createConversationMirror, inputFromMeta, mergeInputMeta,
  type ConversationMirror, type HelmxInputMeta, type InboxItemShape, type LiveStateShape,
} from './conversation-mirror.js'
import { coveredByRewind, rewindIntervalOf, type RewindInterval } from './conversation-service/input-rewind.js'
import {
  collectWindowWatermarks, detectCompactionTransitions, endsAssistantHistory, extractHelmxInputMetas,
  isReportableRunFailure, lastErrorOf, latestVisibleEntryIdOf, loadRunInputEntriesFromSdk,
  loadTurnInputsSince, readLatestAssistantText, readToolRoundAssistant, statusNow, summaryKeyOf,
} from './conversation-tracker-helpers.js'
import { emitDiagnostic, type KernelDiagnosticInput, type KernelDiagnosticSink } from './diagnostics.js'
import { assistantTextOfEntry, toConversationEntry, withLiveToolArguments, type EntryRecordLike, type ObservedLiveGeneration } from './entries.js'
import { appendedSdkEntries, asConversationId, asEntryId, getSdkConversation, observeSdkConversation, readSdkEntryPage, scanSdkEntries } from './sdk-ids.js'
import { summaryOf, type ConvMeta, type HelmxStore } from './store.js'
import { persistTurnFailureEntry, representsTurnFailure } from './turn-failure-entry.js'
import {
  clearLiveTimer, emitLiveThrottled, flushLiveFinal, listLiveViews, noteCompactionFailure,
  notifyGenerationModelStarted, notifySteerAvailable, onSteerAvailable, peekQueuedSteers,
  reconcileFinishedCompactions, type TrackerLiveHost,
} from './tracker-live.js'

const SETTLED_RUNS_PER_CONVERSATION = 64

export interface TurnSettledListener {
  (payload: TurnSettledPayload, consumedInputs: ConversationInput[]): Promise<void> | void
}

export interface TrackerEvents {
  onSummaryChanged(summary: ConversationSummary): void
  onInputCommitted(conversationId: number, input: ConversationInput): void
  onAssistantText(conversationId: number, entryId: number, text: string): void
  onTurnSettled: TurnSettledListener
  onEntryCommitted?(conversationId: number, entry: ConversationEntry): void
  onLiveChanged?(live: ConversationLive): void
  onNotification?(payload: { level: 'info' | 'warning' | 'error'; title: string; body?: string; conversationId: number }): void
}

export interface TrackerCoreOptions {
  readonly harness: Harness
  readonly store: HelmxStore
  readonly events: TrackerEvents
  readonly redactError?: (text: string) => string
  readonly ownershipOf?: (id: number) => 'helmx' | 'human'
  readonly models?: () => Models
  readonly isClosed?: () => boolean
  readonly hasRuntimeModelOverride?: (conversationId: number) => boolean
  readonly effectiveModelRefOf?: (conversationId: number) => string | undefined
  readonly forkSourceOf?: (conversationId: number) => ConversationForkSource | undefined
  readonly activeGenerationOf?: (conversationId: number) => ObservedLiveGeneration | undefined
  readonly onStopObserving?: (conversationId: number) => void
  readonly onSettleInflight?: (run: Promise<void>) => void
  readonly onDiagnostic?: KernelDiagnosticSink
}

export interface RunIdentityShape { taskId: number; inputs: number[]; first?: number }

export function isContinuedRun(prev: RunIdentityShape, next: RunIdentityShape | undefined): boolean {
  if (next === undefined) return false
  if (next.taskId === prev.taskId) return true
  if (prev.first !== undefined && next.first !== undefined) return next.first === prev.first
  return prev.inputs.length > 0 && prev.inputs.every((id) => next.inputs.includes(id))
}

function collectInboxIds(mirror: ConversationMirror): { submissionIds: Set<number>; requestIds: Set<string> } {
  const submissionIds = new Set<number>()
  const requestIds = new Set<string>()
  for (const item of mirror.inbox ?? []) {
    if (item.mode === 'write') continue
    submissionIds.add(item.id)
    const data = item.entry?.data as HelmxInputMeta | undefined
    const reqId = item.entry?.kind === 'helmx.input' && typeof data?.id === 'string' ? data.id : mirror.submissionIndex.get(item.id)
    if (reqId !== undefined) requestIds.add(reqId)
  }
  return { submissionIds, requestIds }
}

function upsertTracked(mirror: ConversationMirror, input: ConversationInput): void {
  const existing = mirror.trackedInputs.get(input.id)
  mirror.trackedInputs.set(input.id, existing === undefined ? input : mergeInputMeta(existing, input))
}

function collectMirrorInputs(mirror: ConversationMirror, runInputs: readonly number[], excludeRequestIds?: Set<string>): ConversationInput[] {
  const out: ConversationInput[] = []
  const seen = new Set<string>()
  const collect = (input: ConversationInput | undefined): void => {
    if (input && !seen.has(input.id)) { seen.add(input.id); out.push(input) }
  }
  for (const subId of runInputs) {
    const reqId = mirror.submissionIndex.get(subId)
    if (reqId !== undefined) collect(mirror.trackedInputs.get(reqId))
  }
  for (const reqId of mirror.consumedInputs ?? []) collect(mirror.trackedInputs.get(reqId))
  const bound = new Set(mirror.submissionIndex.values())
  for (const [reqId, input] of mirror.trackedInputs) {
    if (!bound.has(reqId) && !excludeRequestIds?.has(reqId)) collect(input)
  }
  return out
}

export class ConversationTracker {
  private readonly o: TrackerCoreOptions
  private readonly redactError: (text: string) => string
  private diagnosticSink: KernelDiagnosticSink | undefined
  private closed = false

  private readonly mirrors = new Map<number, ConversationMirror>()
  private readonly lastEntryIds = new Map<number, number>()
  private readonly settledRuns = new Set<string>()
  private readonly notifiedCompactionFailures = new Map<number, number>()

  private readonly activityBusyListeners = new Set<() => void>()
  private activityBusyAggregate = false
  private busyActiveTotal = 0
  private busyCompactionsTotal = 0
  private busyQueuedTotal = 0
  private busySettlingTotal = 0

  private readonly usage: ContextUsageRefresh
  private readonly liveHost: TrackerLiveHost

  /** @internal Test/diagnostic read surface preserving `tracker.core.{mirrors,store,events}` accessors. */
  readonly core: { readonly mirrors: Map<number, ConversationMirror>; readonly store: HelmxStore; readonly events: TrackerEvents }
  /** @internal Test/diagnostic surface preserving `tracker.settlement.{settledRuns,emitSettled,noteSettledRun}`. */
  readonly settlement: {
    readonly settledRuns: Set<string>
    emitSettled: (id: number, outcome: TurnOutcome, inputs: ConversationInput[], error: string | undefined, assistantText?: string) => void
    noteSettledRun: (conversationId: number, runKey: string) => void
  }

  constructor(options: TrackerCoreOptions) {
    this.o = options
    this.redactError = options.redactError ?? ((t) => t)
    this.diagnosticSink = options.onDiagnostic
    this.core = { mirrors: this.mirrors, store: options.store, events: options.events }
    this.settlement = {
      settledRuns: this.settledRuns,
      emitSettled: (id, outcome, inputs, error, assistantText) => this.emitSettled(id, outcome, inputs, error, assistantText),
      noteSettledRun: (cid, key) => this.noteSettledRun(cid, key),
    }
    this.liveHost = {
      harness: options.harness, store: options.store, mirrors: this.mirrors, redactError: this.redactError,
      activeGenerationOf: options.activeGenerationOf,
      ...(options.events.onLiveChanged !== undefined ? { onLiveChanged: (live: ConversationLive) => options.events.onLiveChanged?.(live) } : {}),
      onNotification: (n) => options.events.onNotification?.(n),
      isClosing: () => this.isClosing,
      mirrorOf: (id) => this.mirrorOf(id),
      reportDiagnostic: (input) => this.reportDiagnostic(input),
    }
    this.usage = new ContextUsageRefresh({
      harness: options.harness, store: options.store,
      onSummaryChanged: (s) => options.events.onSummaryChanged(s),
      modelsOf: () => options.models?.(),
      generationOf: (id) => this.mirrors.get(id)?.observeGeneration,
      liveOf: (id) => this.mirrors.get(id)?.live,
      summaryOf: (id) => this.summaryOf(id),
      isClosing: () => this.isClosing,
      emitDiagnostic: (input) => this.reportDiagnostic(input),
    })
  }

  private get isClosing(): boolean { return this.closed || (this.o.isClosed?.() ?? false) }

  private mirrorOf(id: number): ConversationMirror {
    let m = this.mirrors.get(id)
    if (!m) { m = createConversationMirror(); this.mirrors.set(id, m) }
    return m
  }

  private reportDiagnostic(input: KernelDiagnosticInput): void { emitDiagnostic(this.diagnosticSink, this.redactError, input) }
  setDiagnosticSink(sink: KernelDiagnosticSink | undefined): void { this.diagnosticSink = sink }

  private advanceLastEntryId(id: number, candidate: number, floor = this.lastEntryIds.get(id) ?? 0): boolean {
    const next = Math.max(floor, candidate)
    this.lastEntryIds.set(id, next)
    this.o.store.setLastEntryId?.(id, next)
    return next > floor
  }

  private syncAndNotifyActivity(mirror: ConversationMirror): void {
    this.syncMirrorActivity(mirror)
    this.noteActivityMutation()
  }

  async observe(id: number): Promise<void> {
    if (this.isClosing) return
    const mirror = this.mirrorOf(id)
    if (mirror.attaching !== undefined) return mirror.attaching
    if (mirror.detach !== undefined) return
    const generation = Symbol('conversation observation')
    mirror.observeGeneration = generation
    const attaching = this.attach(id, mirror, generation)
    mirror.attaching = attaching
    try {
      await attaching
    } finally {
      if (mirror.attaching === attaching) mirror.attaching = undefined
    }
  }

  private async attach(id: number, mirror: ConversationMirror, generation: symbol): Promise<void> {
    // SDK advances can precede the attachment promise or arrive during initial run recovery.
    let pending: Array<{ view: ConversationView; appended: readonly EntryRecord[] }> | undefined = []
    let ended = false
    const isCurrent = () => this.mirrors.get(id) === mirror && mirror.observeGeneration === generation
    const observer: Observer<ConversationView> = {
      advance: (call) => {
        if (call.kind !== 'value' || !isCurrent()) return
        const appended = appendedSdkEntries(call.ops)
        if (pending !== undefined) pending.push({ view: call.value, appended })
        else this.adopt(id, call.value, appended)
      },
      end: () => {
        ended = true
        if (!isCurrent()) return
        mirror.detach = undefined
        clearLiveTimer(this.liveHost, id)
      },
    }
    // Store the release function itself. Capturing the Observation would pin the initial snapshot.
    let release: (() => void) | undefined
    try {
      const { detach, value } = await observeSdkConversation(this.o.harness, id, observer, BACKGROUND_CONTEXT)
      release = detach
      if (!isCurrent()) { detach(); return }
      if (!ended) mirror.detach = detach
      await this.adoptInitial(id, value, generation)
      for (const { view, appended } of pending) {
        if (!isCurrent()) break
        this.adopt(id, view, appended)
      }
    } catch (error) {
      release?.()
      if (isCurrent()) {
        mirror.detach = undefined
        mirror.observeGeneration = undefined
        clearLiveTimer(this.liveHost, id)
      }
      throw error
    } finally {
      pending = undefined
    }
  }

  close(): void {
    this.closed = true
    for (const id of [...this.mirrors.keys()]) this.stopObserving(id)
  }

  stopObserving(id: number): void {
    const mirror = this.mirrors.get(id)
    mirror?.detach?.()
    clearLiveTimer(this.liveHost, id)
    this.o.onStopObserving?.(id)
    this.usage.clearConversation(id)
    for (const resolve of mirror?.settledWaiters ?? []) resolve()
    if (mirror !== undefined) this.removeMirrorActivity(mirror)
    this.mirrors.delete(id)
    this.lastEntryIds.delete(id)
    for (const runKey of this.settledRuns) if (runKey.startsWith(`${id}:`)) this.settledRuns.delete(runKey)
    this.noteActivityMutation()
  }

  deleteConversation(id: number): void {
    this.stopObserving(id)
    this.notifiedCompactionFailures.delete(id)
  }

  private async adoptInitial(id: number, view: ConversationView, generation: symbol): Promise<void> {
    const mirror = this.mirrorOf(id)
    const live = view.docs['pi.live'] as LiveStateShape | undefined
    let liveWithInputs = live
    if (live?.tools?.length) {
      const assistant = view.entries.findLast((entry) => entry.kind === 'pi.assistant')
        ?? (view.before !== undefined ? await readToolRoundAssistant(this.o.harness, id, view.before, live.run?.first) : undefined)
      if (this.mirrors.get(id)?.observeGeneration !== generation) return
      liveWithInputs = withLiveToolArguments(live, assistant)
    }
    mirror.live = liveWithInputs ?? {}
    if (!live?.run) {
      const meta = this.o.store.getConv(id)
      if (meta?.runStartedAt !== undefined) this.o.store.upsertConv({ ...meta, runStartedAt: undefined })
    }
    noteCompactionFailure(this.liveHost, this.notifiedCompactionFailures, id, live)
    const watermarks = collectWindowWatermarks(view.entries, mirror.lastEmittedEntry, mirror.lastSeenEntryId)
    mirror.lastEmittedEntry = watermarks.watermark
    mirror.lastSeenEntryId = watermarks.seenEntryId
    const tail = view.entries.at(-1)
    mirror.lastAssistantEntryId = tail !== undefined && assistantTextOfEntry(tail) !== '' ? Number(tail.id)
      : view.before === undefined || (tail !== undefined && endsAssistantHistory(tail)) ? 0 : undefined
    if (watermarks.usageWatermark >= 0) this.usage.advanceWatermarkTo(id, watermarks.usageWatermark)
    let initialLastEntryId = latestVisibleEntryIdOf(view.entries)
    this.advanceLastEntryId(id, initialLastEntryId, this.o.store.getConv(id)?.lastEntryId ?? 0)
    const inboxItems = (view.docs['pi.inbox'] as { items?: InboxItemShape[] } | undefined)?.items ?? []
    mirror.inbox = inboxItems
    this.adoptInputsFromInbox(id, inboxItems)
    this.syncAndNotifyActivity(mirror)
    if (live?.run !== undefined || compactingOf(live?.compactions) === true) this.usage.schedule(id)
    if (initialLastEntryId === 0 && view.before !== undefined) {
      initialLastEntryId = await this.scanLatestVisibleEntryId(id)
      if (this.mirrors.get(id)?.observeGeneration !== generation) return
      this.advanceLastEntryId(id, initialLastEntryId)
    }
    // The last durable failure may have settled just before the previous process stopped.
    await this.recordTurnFailure(id, live?.runFailure, view.entries)
    if (this.mirrors.get(id)?.observeGeneration !== generation || !live?.run) return
    const first = live.run.first !== undefined ? Number(live.run.first) : undefined
    mirror.runTaskId = live.run.taskId
    mirror.consumedInputs = new Set<string>()
    if (first !== undefined) mirror.runFirstEntry = first
    const loaded = await loadRunInputEntriesFromSdk(this.o.harness, id, live.run.inputs)
    if (this.mirrors.get(id)?.observeGeneration !== generation) return
    if (loaded.hasContinueSubmission && first !== undefined) {
      const conversation = await getSdkConversation(this.o.harness, id, BACKGROUND_CONTEXT)
      if (this.mirrors.get(id)?.observeGeneration !== generation) return
      if (conversation) {
        const continued = await loadTurnInputsSince(conversation, first)
        if (this.mirrors.get(id)?.observeGeneration !== generation) return
        this.adoptContinuedInputs(id, continued)
      }
    }
    this.adoptInputsFromEntries(id, loaded.entries)
    for (const { submissionId, requestId } of loaded.pairs) mirror.submissionIndex.set(submissionId, requestId)
    this.adoptInputsFromInbox(id, inboxItems)
    for (const submissionId of live.run.inputs) this.markConsumed(id, submissionId)
    const currentMeta = this.o.store.getConv(id)
    if (currentMeta !== undefined && currentMeta.runStartedAt === undefined) {
      let earliestTs: number | undefined
      for (const entry of loaded.entries) {
        const ts = (entry.data as { createdAt?: unknown } | undefined)?.createdAt
        if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0 && (earliestTs === undefined || ts < earliestTs)) earliestTs = ts
      }
      this.o.store.upsertConv({ ...currentMeta, runStartedAt: earliestTs ?? Date.now() })
    }
    if (this.o.store.getConv(id)) mirror.lastSummaryKey = summaryKeyOf(this.summaryOf(id))
    this.syncAndNotifyActivity(mirror)
  }

  private async scanLatestVisibleEntryId(id: number): Promise<number> {
    const conversation = await getSdkConversation(this.o.harness, id, BACKGROUND_CONTEXT)
    if (!conversation || typeof conversation.entries !== 'function') return 0
    const cuts: RewindInterval[] = []
    for (let cursor: unknown = undefined; ;) {
      const page = await scanSdkEntries(conversation, 'descending', 100, cursor, BACKGROUND_CONTEXT)
      for (const raw of page.items) {
        if (raw.kind === 'helmx.rewind') {
          const cut = rewindIntervalOf(raw)
          if (cut !== undefined) cuts.push(cut)
        }
        const numeric = Number(raw.id)
        if (!Number.isSafeInteger(numeric) || numeric <= 0 || raw.kind === 'pi.system') continue
        if (raw.kind !== 'helmx.rewind' && coveredByRewind(numeric, cuts)) continue
        return numeric
      }
      if (page.next === undefined) return 0
      cursor = page.next
    }
  }

  private adopt(id: number, view: ConversationView, appended: readonly EntryRecord[]): void {
    const mirror = this.mirrorOf(id)
    const prev = mirror.live
    const next = view.docs['pi.live'] as LiveStateShape | undefined
    const live = withLiveToolArguments(next, appended.findLast((entry) => entry.kind === 'pi.assistant'), prev)
    mirror.live = live ?? {}
    noteCompactionFailure(this.liveHost, this.notifiedCompactionFailures, id, live)
    this.usage.noteBoundary(id, { ...view, entries: appended }, prev, live)

    let assistant: { entryId: number; text: string } | undefined
    for (const raw of appended) {
      const entryId = Number(raw.id)
      if (!Number.isSafeInteger(entryId) || entryId <= mirror.lastEmittedEntry) continue
      if (endsAssistantHistory(raw)) {
        mirror.lastAssistantEntryId = 0
        assistant = undefined
      }
      const text = assistantTextOfEntry(raw)
      if (text === '') continue
      mirror.lastAssistantEntryId = entryId
      assistant = { entryId, text }
      this.o.events.onAssistantText(id, entryId, text)
    }
    if (prev?.run !== undefined || live?.run !== undefined) {
      const liveFirst = prev?.run === undefined && live?.run?.first !== undefined && Number.isFinite(Number(live.run.first))
        ? Number(live.run.first)
        : undefined
      this.adoptInputsFromEntries(id, appended, liveFirst !== undefined ? Math.max(mirror.runFirstEntry ?? 0, liveFirst) : mirror.runFirstEntry)
    }
    const previousInbox = mirror.inbox
    const prevSteers = new Set<number>((previousInbox ?? []).filter((i) => i.mode === 'steer').map((i) => i.id))
    const inboxItems = (view.docs['pi.inbox'] as { items?: InboxItemShape[] } | undefined)?.items ?? []
    const hasNewSteer = inboxItems.some((item) => item.mode === 'steer' && !prevSteers.has(item.id))
    mirror.inbox = inboxItems
    this.adoptInputsFromInbox(id, inboxItems)
    this.emitNewEntries(id, appended)

    const compaction = detectCompactionTransitions(appended, prev, live, mirror.lastSeenEntryId)
    mirror.lastSeenEntryId = compaction.nextSeenEntryId
    if (compaction.finishedCompactionsToReconcile.length > 0) {
      void reconcileFinishedCompactions(this.liveHost, id, mirror.observeGeneration, compaction.finishedCompactionsToReconcile)
    }

    const prevLast = this.lastEntryIds.get(id) ?? this.o.store.getConv(id)?.lastEntryId ?? 0
    const lastEntryAdvanced = this.advanceLastEntryId(id, latestVisibleEntryIdOf(appended), prevLast)

    if (live?.runFailure?.taskId !== prev?.runFailure?.taskId) {
      const persisted = this.recordTurnFailure(id, live?.runFailure, appended)
      if (persisted !== undefined) this.o.onSettleInflight?.(persisted)
    }
    const prevRun = prev?.run
    const runContinued = prevRun !== undefined && isContinuedRun(prevRun, live?.run)
    const settledInAdopt = this.settleEndedRun(id, mirror, view, prevRun, live, runContinued, assistant)
    if (live?.run) this.advanceLiveRun(id, mirror, live.run, runContinued)
    else if (!settledInAdopt && previousInbox !== inboxItems) this.clearQueuedTracking(id)

    emitLiveThrottled(this.liveHost, id, live)
    this.emitRunSummary(id)
    if (!settledInAdopt && !live?.run && lastEntryAdvanced && this.o.store.getConv(id) !== undefined) {
      this.publishSummary(id, this.summaryOf(id))
    }
    this.syncAndNotifyActivity(mirror)
    if (hasNewSteer && live?.run !== undefined) notifySteerAvailable(this.liveHost, id)
  }

  private recordTurnFailure(
    id: number, failure: LiveStateShape['runFailure'], entries: readonly EntryRecord[],
  ): Promise<void> | undefined {
    if (!failure || failure.reason === 'aborted' || failure.reason === 'reset' ||
      entries.some((entry) => representsTurnFailure(entry, failure))) return undefined
    return persistTurnFailureEntry(this.o.harness, id, failure, this.redactError, () =>
      !this.isClosing && !this.o.store.isDeleted(id),
    ).catch((error: unknown) => {
      if (!this.isClosing && !this.o.store.isDeleted(id)) {
        this.reportDiagnostic({ level: 'error', source: 'timeline', message: 'Could not persist turn failure history', error, conversationId: id })
      }
    })
  }

  private emitNewEntries(id: number, entries: ReadonlyArray<EntryRecordLike>): void {
    const sink = this.o.events.onEntryCommitted
    const mirror = this.mirrors.get(id)
    let watermark = mirror?.lastEmittedEntry ?? 0
    for (const raw of entries) {
      const numeric = Number(raw.id)
      if (!Number.isFinite(numeric) || numeric <= watermark) continue
      sink?.(id, toConversationEntry(raw))
      watermark = numeric
    }
    if (mirror && watermark > mirror.lastEmittedEntry) mirror.lastEmittedEntry = watermark
  }

  registerInput(conversationId: number, input: ConversationInput): void { upsertTracked(this.mirrorOf(conversationId), input) }
  bindSubmission(conversationId: number, requestId: string, submissionId: number): void { this.mirrorOf(conversationId).submissionIndex.set(submissionId, requestId) }
  dropInput(conversationId: number, requestId: string): void { this.mirrors.get(conversationId)?.trackedInputs.delete(requestId) }

  dropSubmission(conversationId: number, submissionId: number, requestId?: string): void {
    const mirror = this.mirrors.get(conversationId)
    if (!mirror) return
    const resolved = requestId ?? mirror.submissionIndex.get(submissionId)
    mirror.submissionIndex.delete(submissionId)
    if (resolved !== undefined) mirror.trackedInputs.delete(resolved)
  }

  currentRunInputs(conversationId: number): ConversationInput[] {
    const mirror = this.mirrors.get(conversationId)
    const run = mirror?.live?.run
    if (!run || !mirror) return []
    const out: ConversationInput[] = []
    const seen = new Set<string>()
    const add = (input: ConversationInput | undefined): void => { if (input && !seen.has(input.id)) { seen.add(input.id); out.push(input) } }
    for (const reqId of mirror.consumedInputs ?? []) add(mirror.trackedInputs.get(reqId))
    for (const subId of run.inputs) { const r = mirror.submissionIndex.get(subId); if (r !== undefined) add(mirror.trackedInputs.get(r)) }
    const bound = new Set(mirror.submissionIndex.values())
    for (const [reqId, input] of mirror.trackedInputs) if (!bound.has(reqId)) add(input)
    return out
  }

  stageContinueInputs(conversationId: number, inputs: ReadonlyArray<ConversationInput>): void {
    this.mirrorOf(conversationId).stagedContinueInputs = inputs.length > 0 ? [...inputs] : undefined
  }

  clearStagedContinueInputs(conversationId: number): void {
    const mirror = this.mirrors.get(conversationId)
    if (mirror) mirror.stagedContinueInputs = undefined
  }

  clearQueuedTracking(conversationId: number): void {
    const mirror = this.mirrors.get(conversationId)
    if (!mirror || mirror.live?.run !== undefined) return
    const kept = collectInboxIds(mirror)
    for (const [subId, reqId] of [...mirror.submissionIndex]) {
      if (!kept.submissionIds.has(subId)) mirror.submissionIndex.delete(subId)
      if (!kept.requestIds.has(reqId)) mirror.trackedInputs.delete(reqId)
    }
    for (const reqId of [...mirror.trackedInputs.keys()]) {
      if (!kept.requestIds.has(reqId)) mirror.trackedInputs.delete(reqId)
    }
  }

  private adoptContinuedInputs(conversationId: number, inputs: ReadonlyArray<ConversationInput>): void {
    if (inputs.length === 0) return
    const mirror = this.mirrorOf(conversationId)
    const consumedSet = (mirror.consumedInputs ??= new Set<string>())
    for (const input of inputs) { upsertTracked(mirror, input); consumedSet.add(input.id) }
  }

  private adoptInputsFromInbox(id: number, items: ReadonlyArray<InboxItemShape>): void {
    for (const item of items) {
      if (item.mode === 'write') continue
      const data = item.entry?.data as HelmxInputMeta | undefined
      if (item.entry?.kind !== 'helmx.input' || !data || typeof data.id !== 'string' || typeof data.text !== 'string') continue
      const mirror = this.mirrorOf(id)
      mirror.submissionIndex.set(item.id, data.id)
      upsertTracked(mirror, inputFromMeta(data))
    }
  }

  private adoptInputsFromEntries(id: number, entries: ReadonlyArray<EntryRecord>, minEntryId?: number): void {
    const metas = extractHelmxInputMetas(entries, minEntryId)
    if (metas.length === 0) return
    const mirror = this.mirrorOf(id)
    for (const meta of metas) upsertTracked(mirror, inputFromMeta(meta))
  }

  private markConsumed(conversationId: number, submissionId: number): void {
    const mirror = this.mirrors.get(conversationId)
    const reqId = mirror?.submissionIndex.get(submissionId)
    const input = reqId !== undefined ? mirror?.trackedInputs.get(reqId) : undefined
    if (!mirror || !input) return
    const consumedSet = (mirror.consumedInputs ??= new Set<string>())
    if (consumedSet.has(input.id)) return
    consumedSet.add(input.id)
    this.o.events.onInputCommitted(conversationId, input)
  }

  private takeConsumed(conversationId: number): ConversationInput[] {
    const mirror = this.mirrors.get(conversationId)
    const consumedSet = mirror?.consumedInputs
    const out: ConversationInput[] = []
    if (mirror && consumedSet) {
      for (const reqId of consumedSet) {
        const input = mirror.trackedInputs.get(reqId)
        if (input !== undefined) out.push(input)
      }
      for (const [subId, reqId] of mirror.submissionIndex) if (consumedSet.has(reqId)) mirror.submissionIndex.delete(subId)
      for (const reqId of consumedSet) mirror.trackedInputs.delete(reqId)
    }
    if (mirror) mirror.consumedInputs = undefined
    return out
  }

  private takeCurrentRunInputs(conversationId: number): ConversationInput[] {
    const mirror = this.mirrors.get(conversationId)
    if (!mirror) return []
    const kept = collectInboxIds(mirror)
    const out = collectMirrorInputs(mirror, mirror.live?.run?.inputs ?? [], kept.requestIds)
    const nextTracked = new Map<string, ConversationInput>()
    for (const reqId of kept.requestIds) {
      const existing = mirror.trackedInputs.get(reqId)
      if (existing !== undefined) nextTracked.set(reqId, existing)
    }
    const nextIndex = new Map<number, string>()
    for (const [subId, reqId] of mirror.submissionIndex) {
      if (kept.submissionIds.has(subId) && kept.requestIds.has(reqId)) nextIndex.set(subId, reqId)
    }
    mirror.trackedInputs = nextTracked
    mirror.submissionIndex = nextIndex
    this.adoptInputsFromInbox(conversationId, mirror.inbox ?? [])
    return out
  }

  async waitTurnSettled(conversationId: number): Promise<void> {
    const mirror = this.mirrors.get(conversationId)
    if (mirror !== undefined && mirror.settledInflight > 0) {
      await new Promise<void>((resolve) => { mirror.settledWaiters.push(resolve) })
    }
    const settledError = this.mirrors.get(conversationId)?.settledError
    if (settledError !== undefined) throw settledError
  }

  hasLiveWork(conversationId: number): boolean { return this.mirrors.get(conversationId)?.live?.run !== undefined }
  hasRunnableWork(conversationId: number): boolean {
    const m = this.mirrors.get(conversationId)
    return m !== undefined && (m.live?.run !== undefined || (m.live?.compactions?.length ?? 0) > 0)
  }
  isCompacting(conversationId: number): boolean { return (this.mirrors.get(conversationId)?.live?.compactions?.length ?? 0) > 0 }

  lastRunFailureFirst(conversationId: number): number | undefined {
    const first = this.mirrors.get(conversationId)?.live?.runFailure?.first
    return typeof first === 'number' && Number.isSafeInteger(first) && first > 0 ? first : undefined
  }
  lastRunFailureTaskId(conversationId: number): number | undefined {
    const taskId = this.mirrors.get(conversationId)?.live?.runFailure?.taskId
    return typeof taskId === 'number' && Number.isSafeInteger(taskId) ? taskId : undefined
  }
  generationAttemptOf(conversationId: number): number {
    const attempt = this.mirrors.get(conversationId)?.live?.generation?.attempt
    return typeof attempt === 'number' && Number.isSafeInteger(attempt) && attempt >= 1 ? attempt : 1
  }

  settleAborted(conversationId: number): void {
    const mirror = this.mirrors.get(conversationId)
    const taskId = mirror?.runTaskId
    if (taskId !== undefined && mirror?.lastSettledRun === taskId) {
      if (mirror) mirror.consumedInputs = undefined
      this.clearQueuedTracking(conversationId)
      return
    }
    if (taskId !== undefined) this.noteSettledRun(conversationId, `${conversationId}:${taskId}`)
    const all = this.takeCurrentRunInputs(conversationId)
    if (mirror) mirror.consumedInputs = undefined
    this.emitSettled(conversationId, 'aborted', all, undefined)
    this.noteActivityMutation()
  }

  private noteSettledRun(conversationId: number, runKey: string): void {
    this.settledRuns.add(runKey)
    const order = this.mirrorOf(conversationId).settledRunOrder
    order.push(runKey)
    while (order.length > SETTLED_RUNS_PER_CONVERSATION) {
      const evicted = order.shift()
      if (evicted !== undefined) this.settledRuns.delete(evicted)
    }
  }

  private settleEndedRun(
    id: number, mirror: ConversationMirror, view: ConversationView,
    prevRun: LiveStateShape['run'] | undefined, live: LiveStateShape | undefined, runContinued: boolean,
    assistant: { entryId: number; text: string } | undefined,
  ): boolean {
    if (prevRun === undefined || (live?.run && live.run.taskId === prevRun.taskId) || runContinued) return false
    const runKey = `${id}:${prevRun.taskId}`
    if (!this.settledRuns.has(runKey)) {
      this.noteSettledRun(id, runKey)
      mirror.lastSettledRun = prevRun.taskId
      const failure = live?.runFailure
      if (failure && failure.taskId === prevRun.taskId) {
        for (const subId of failure.inputs) this.markConsumed(id, subId)
        const consumed = this.takeConsumed(id)
        if (failure.reason === 'aborted') this.emitSettled(id, 'aborted', consumed, undefined)
        else this.emitSettled(id, 'failed', consumed, `${failure.reason}${failure.detail ? `: ${failure.detail}` : ''}`)
      } else {
        for (const subId of prevRun.inputs) this.markConsumed(id, subId)
        const consumed = this.takeConsumed(id)
        const first = Number(prevRun.first ?? mirror.runFirstEntry ?? 1)
        const tail = Number(view.entries.at(-1)?.id ?? view.before ?? 0)
        const nextFirst = live?.run?.first
        const last = nextFirst === undefined ? tail : Math.min(tail, Number(nextFirst) - 1)
        const candidateId = mirror.lastAssistantEntryId
        let answer: string | (() => Promise<string | undefined>) | undefined
        if (first <= last && (candidateId === undefined || candidateId >= first)) {
          const candidate = candidateId !== undefined && candidateId <= last ? candidateId : undefined
          const observed = view.entries.at(-1)
          if (assistant !== undefined && assistant.entryId === candidate) answer = assistant.text
          else if (candidate !== undefined && observed !== undefined && Number(observed.id) === candidate) answer = assistantTextOfEntry(observed)
          else answer = () => this.readSettledAssistant(id, candidate, { minEntryId: first, maxEntryId: last })
        }
        this.emitSettled(id, 'completed', consumed, undefined, answer)
      }
    }
    mirror.consumedInputs = undefined
    if (!live?.run) this.clearQueuedTracking(id)
    if (!live?.run) {
      const tail = view.entries.length ? Number(view.entries[view.entries.length - 1]?.id) : undefined
      if (tail !== undefined && Number.isFinite(tail) && (mirror.runFirstEntry === undefined || tail + 1 > mirror.runFirstEntry)) {
        mirror.runFirstEntry = tail + 1
      }
    }
    return true
  }

  private advanceLiveRun(id: number, mirror: ConversationMirror, run: NonNullable<LiveStateShape['run']>, runContinued: boolean): void {
    if (!runContinued) {
      const meta = this.o.store.getConv(id)
      if (meta !== undefined && meta.runStartedAt === undefined) this.o.store.upsertConv({ ...meta, runStartedAt: Date.now() })
    }
    const runKey = `${id}:${run.taskId}`
    if (mirror.runTaskId !== run.taskId) {
      mirror.runTaskId = run.taskId
      if (!runContinued) {
        mirror.consumedInputs = new Set<string>()
        const staged = mirror.stagedContinueInputs
        if (staged) { mirror.stagedContinueInputs = undefined; this.adoptContinuedInputs(id, staged) }
      }
      this.settledRuns.delete(runKey)
      const idx = mirror.settledRunOrder.indexOf(runKey)
      if (idx >= 0) mirror.settledRunOrder.splice(idx, 1)
      const first = run.first !== undefined ? Number(run.first) : undefined
      if (first !== undefined && (mirror.runFirstEntry === undefined || first > mirror.runFirstEntry)) mirror.runFirstEntry = first
    }
    for (const subId of run.inputs) this.markConsumed(id, subId)
  }

  private emitSettled(
    conversationId: number, outcome: TurnOutcome, inputs: ConversationInput[],
    error: string | undefined, assistantText?: string | (() => Promise<string | undefined>),
  ): void {
    const m = this.mirrorOf(conversationId)
    if (m.settledInflight === 0) m.settledError = undefined
    m.settledInflight += 1
    this.syncAndNotifyActivity(m)
    let completion: Promise<void> | void
    try {
      flushLiveFinal(this.liveHost, conversationId)
      const settledAt = Date.now()
      const meta = this.o.store.getConv(conversationId)
      if (meta) {
        let isBackground = false
        if (meta.parentConversationId !== undefined && this.o.ownershipOf !== undefined) {
          try { isBackground = this.o.ownershipOf(conversationId) !== 'human' } catch { isBackground = false }
        }
        const unread = outcome === 'completed' && !isBackground
        const elapsedMs = meta.runStartedAt !== undefined && settledAt >= meta.runStartedAt ? settledAt - meta.runStartedAt : 0
        const updated: ConvMeta = {
          ...meta, unread, completionSeq: meta.completionSeq + 1, stateChangeSeq: meta.stateChangeSeq + 1,
          runDurationMs: meta.runDurationMs + elapsedMs, runStartedAt: undefined, updatedAt: settledAt,
        }
        this.o.store.upsertConv(updated)
        const settledStatus = unread ? 'done' : statusNow(updated, outcome)
        const settledSummary = this.buildSummary(conversationId, updated, settledStatus, 0, undefined)
        this.publishSummary(conversationId, settledSummary)
        this.usage.schedule(conversationId, { publishWhenReady: settledSummary.contextUsage === undefined })
      }
      const payload: TurnSettledPayload = { conversation: this.summaryOf(conversationId, outcome), inputs, outcome, error, settledAt }
      const dispatch = (text: string | undefined) => this.o.events.onTurnSettled(
        text !== undefined && text.trim() !== '' ? { ...payload, assistantText: text } : payload, inputs,
      )
      if (typeof assistantText === 'function' || m.pendingSettlementDispatch !== undefined) {
        // Admit the historical read before shutdown seals the SDK line, independently of earlier hook dispatches.
        const answer = typeof assistantText === 'function' ? Promise.resolve().then(assistantText) : Promise.resolve(assistantText)
        let delivery: Promise<void> | void
        const dispatchStarted = Promise.allSettled([m.pendingSettlementDispatch, answer]).then(([, result]) => {
          if (result.status === 'rejected') throw result.reason
          if (this.mirrors.get(conversationId) === m) delivery = dispatch(result.value)
        })
        // Preserve settlement order while an answer is loaded. Hooks can run across turns.
        const barrier = dispatchStarted.then(() => undefined, () => undefined)
        m.pendingSettlementDispatch = barrier
        void barrier.then(() => { if (m.pendingSettlementDispatch === barrier) m.pendingSettlementDispatch = undefined })
        completion = dispatchStarted.then(() => delivery)
      } else {
        completion = dispatch(assistantText)
      }
    } catch (err) {
      this.endSettled(conversationId)
      throw err
    }
    if (completion === undefined) {
      this.endSettled(conversationId)
    } else {
      this.o.onSettleInflight?.(completion)
      void completion.then(
        () => { if (this.mirrors.get(conversationId) === m) this.endSettled(conversationId) },
        (err: unknown) => {
          const mirror = this.mirrors.get(conversationId)
          if (mirror !== m) return
          mirror.settledError = err
          this.endSettled(conversationId)
        },
      )
    }
  }

  private endSettled(conversationId: number): void {
    const mirror = this.mirrors.get(conversationId)
    if (!mirror || mirror.settledInflight === 0) return
    mirror.settledInflight -= 1
    this.syncAndNotifyActivity(mirror)
    if (mirror.settledInflight > 0) return
    const waiters = mirror.settledWaiters
    mirror.settledWaiters = []
    for (const resolve of waiters) resolve()
  }

  hasQueuedInputs(conversationId: number): boolean {
    return this.mirrors.get(conversationId)?.inbox?.some(item => item.mode !== 'write') === true
  }

  isConversationBusy(conversationId: number): boolean {
    const m = this.mirrors.get(conversationId)
    return m !== undefined && (m.busyActive > 0 || m.busyCompactions > 0 || m.busyQueued > 0 || m.busySettling > 0)
  }

  activitySnapshot(): HubActivityCounts {
    return {
      activeConversations: this.busyActiveTotal, activeCompactions: this.busyCompactionsTotal,
      queuedConversations: this.busyQueuedTotal, settlingConversations: this.busySettlingTotal,
    }
  }

  onActivityBusyEntered(listener: () => void): () => void {
    this.activityBusyListeners.add(listener)
    return () => { this.activityBusyListeners.delete(listener) }
  }

  private syncMirrorActivity(mirror: ConversationMirror): void {
    const nextActive: 0 | 1 = mirror.live?.run !== undefined ? 1 : 0
    const nextCompactions = mirror.live?.compactions?.length ?? 0
    const nextQueued: 0 | 1 = (nextActive > 0 || nextCompactions > 0) && (mirror.inbox?.length ?? 0) > 0 ? 1 : 0
    const nextSettling: 0 | 1 = mirror.settledInflight > 0 ? 1 : 0
    this.busyActiveTotal += nextActive - mirror.busyActive
    this.busyCompactionsTotal += nextCompactions - mirror.busyCompactions
    this.busyQueuedTotal += nextQueued - mirror.busyQueued
    this.busySettlingTotal += nextSettling - mirror.busySettling
    mirror.busyActive = nextActive
    mirror.busyCompactions = nextCompactions
    mirror.busyQueued = nextQueued
    mirror.busySettling = nextSettling
  }

  private removeMirrorActivity(mirror: ConversationMirror): void {
    this.busyActiveTotal -= mirror.busyActive
    this.busyCompactionsTotal -= mirror.busyCompactions
    this.busyQueuedTotal -= mirror.busyQueued
    this.busySettlingTotal -= mirror.busySettling
    mirror.busyActive = 0
    mirror.busyCompactions = 0
    mirror.busyQueued = 0
    mirror.busySettling = 0
  }

  private noteActivityMutation(): void {
    const busy = isHubActivityBusy(this.activitySnapshot())
    if (busy === this.activityBusyAggregate) return
    this.activityBusyAggregate = busy
    if (!busy) return
    for (const listener of this.activityBusyListeners) {
      try { listener() } catch (error) {
        this.reportDiagnostic({ level: 'warn', source: 'tracker.activity', message: 'activity busy-transition listener failed (heartbeat may lag until its next periodic write)', error })
      }
    }
  }

  listLiveViews(): ConversationLive[] { return listLiveViews(this.liveHost) }
  notifyGenerationModelStarted(conversationId: number): void { notifyGenerationModelStarted(this.liveHost, conversationId) }
  peekQueuedSteers(conversationId: number): readonly QueuedTurnSteer[] { return peekQueuedSteers(this.liveHost, conversationId) }
  onSteerAvailable(conversationId: number, listener: () => void): () => void { return onSteerAvailable(this.liveHost, conversationId, listener) }

  private buildSummary(
    conversationId: number, meta: ConvMeta, status: ConversationStatus,
    pendingAskCount: number, doing: string | undefined,
  ): ConversationSummary {
    const summary = summaryOf({
      meta, status, pendingAskCount, doing,
      lastError: status === 'error' ? lastErrorOf(this.mirrors.get(conversationId)?.live, this.redactError) : undefined,
      failureTaskId: status === 'error' ? this.lastRunFailureTaskId(conversationId) : undefined,
      lastEntryId: this.lastEntryIds.get(conversationId) ?? meta.lastEntryId ?? 0,
      pendingAskSince: pendingAskCount > 0 ? this.o.store.earliestPendingAskCreatedAt?.(conversationId) : undefined,
      effectiveModelRef: this.o.effectiveModelRefOf?.(conversationId),
      runtimeModelOverride: this.o.hasRuntimeModelOverride?.(conversationId),
      forkedFrom: this.o.forkSourceOf?.(conversationId),
    })
    // The active run, unlike the request's busy policy or paged history, includes promoted steers.
    const mirror = this.mirrors.get(conversationId)
    const inputs = mirror?.live?.run?.inputs
    if (doing !== undefined && inputs?.length === 1 && (mirror?.consumedInputs?.size ?? 0) <= 1) summary.runSubmissionId = inputs[0]
    const usage = this.usage.peek(conversationId)
    return usage === undefined ? summary : { ...summary, contextUsage: usage }
  }

  summaryOf(conversationId: number, pendingAskOverride?: number | TurnOutcome): ConversationSummary {
    const meta = this.o.store.getConv(conversationId)
    if (!meta) throw new HelmxError('not_found', `conversation not found: ${conversationId}`, 404)
    const mirror = this.mirrors.get(conversationId)
    const live = mirror?.live
    const pendingAsks = typeof pendingAskOverride === 'number' ? pendingAskOverride : (mirror?.pendingAskCount ?? 0)
    const status: ConversationStatus =
      pendingAskOverride === 'aborted' ? 'idle'
        : pendingAsks > 0 ? 'blocked'
          : live?.run ? 'working'
            : live?.runFailure && isReportableRunFailure(meta, live.runFailure) ? 'error'
              : meta.unread ? 'done' : 'idle'
    const doing = live?.run
      ? live.tools?.length ? `${live.tools[live.tools.length - 1]?.name}: ${live.tools[live.tools.length - 1]?.status ?? 'running'}` : 'thinking...'
      : undefined
    return this.buildSummary(conversationId, meta, status, pendingAsks, doing)
  }

  private emitRunSummary(id: number): void {
    const mirror = this.mirrors.get(id)
    const meta = mirror?.live?.run ? this.o.store.getConv(id) : undefined
    if (!mirror || !meta) return
    const candidate = this.summaryOf(id)
    if (mirror.lastSummaryKey === summaryKeyOf(candidate)) return
    if (candidate.status !== 'blocked') {
      this.o.store.upsertConv({ ...meta, stateChangeSeq: meta.stateChangeSeq + 1, updatedAt: Date.now() })
    }
    this.publishSummary(id, candidate.status !== 'blocked' ? this.summaryOf(id) : candidate)
  }

  private publishSummary(conversationId: number, summary: ConversationSummary): void {
    this.mirrorOf(conversationId).lastSummaryKey = summaryKeyOf(summary)
    this.o.events.onSummaryChanged(summary)
  }

  scheduleContextUsageRefresh(conversationId: number, options?: { publishWhenReady?: boolean }): void { this.usage.schedule(conversationId, options) }
  ensureContextUsage(conversationId: number): Promise<void> { return this.usage.ensure(conversationId) }

  onModelsChanged(providers: readonly string[]): void {
    const wanted = providers.length > 0 ? new Set(providers) : undefined
    const targets = new Set<number>(this.usage.cachedConversationIds())
    for (const [id, mirror] of this.mirrors) {
      if (mirror.observeGeneration !== undefined && (mirror.live?.run !== undefined || compactingOf(mirror.live?.compactions) === true)) {
        targets.add(id)
      }
    }
    for (const id of targets) {
      const meta = this.o.store.getConv(id)
      if (!meta || meta.model === '') continue
      const slash = meta.model.indexOf('/')
      if (wanted !== undefined && !wanted.has(slash > 0 ? meta.model.slice(0, slash) : meta.model)) continue
      this.usage.schedule(id)
    }
  }

  restorePendingAskCount(conversationId: number, count: number): void {
    this.mirrorOf(conversationId).pendingAskCount = count
  }

  setPendingAskCount(conversationId: number, count: number): void {
    const mirror = this.mirrorOf(conversationId)
    const meta = this.o.store.getConv(conversationId)
    if (mirror.pendingAskCount === count && (count === 0 || !meta || mirror.lastSummaryKey === summaryKeyOf(this.summaryOf(conversationId, count)))) {
      return
    }
    mirror.pendingAskCount = count
    if (meta) this.o.store.advancePendingAskState(conversationId)
    this.publishSummary(conversationId, this.summaryOf(conversationId, count))
  }

  private readSettledAssistant(id: number, entryId: number | undefined, bounds: { minEntryId: number; maxEntryId: number }): Promise<string | undefined> {
    // Use one read-only SDK transaction so close drains the entire read after admission.
    return this.o.harness.commit(async (tx) => {
      if (entryId !== undefined) return assistantTextOfEntry(await tx.entry(asEntryId(entryId))) || undefined
      return readLatestAssistantText((query, limit, cursor) => tx.scanEntries({ ...query, conversationId: asConversationId(id) }, limit, cursor), bounds)
    }, BACKGROUND_CONTEXT)
  }

  async getLastAssistantText(conversationId: number): Promise<string | undefined> {
    const entryId = this.mirrors.get(conversationId)?.lastAssistantEntryId
    if (entryId === 0 || this.o.store.getConv(conversationId) === undefined) return undefined
    const conversation = await getSdkConversation(this.o.harness, conversationId, BACKGROUND_CONTEXT)
    if (conversation === undefined) return undefined
    const text = entryId !== undefined
      ? assistantTextOfEntry((await readSdkEntryPage(conversation, entryId)).items[0]) || undefined
      : await readLatestAssistantText((query, limit, cursor) => conversation.entries(query, limit, cursor, BACKGROUND_CONTEXT))
    return this.o.store.getConv(conversationId) === undefined ? undefined : text
  }
}
