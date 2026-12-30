/**
 * ConversationTracker: flattened pi-durable conversation view layer for Helmx.
 * Owns per-conversation mirrors, synchronous observer adoption, logical-run settlement,
 * input correlation, O(1) busy accounting, five-state summaries, and contextUsage caching.
 */
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { Models } from '@earendil-works/pi-ai'
import { InboxDoc, LiveDoc, type ConversationView, type EntryRecord, type Harness, type Observer, type Tx } from '@earendil-works/pi-durable'
import {
  HelmxError, isHubActivityBusy, type ConversationEntry, type ConversationForkSource, type ConversationInput,
  type ConversationLive, type ConversationStatus, type ConversationSummary, type HubActivityCounts,
  type QuietReplyGuard, type QuietReplyInputs, type QueuedTurnSteer, type TurnOutcome, type TurnSettledPayload,
} from '@helmx/protocol'
import { compactingOf } from './context-usage.js'
import { ContextUsageRefresh } from './context-usage-refresh.js'
import {
  ConversationMirror, emptyActivity, isBackgroundInput, isInternalTurn, isQuietTurn, type InboxItemShape, type LiveStateShape,
} from './conversation-mirror.js'
import { historyPages } from './conversation-pagination.js'
import { projectTouch, recoverTouch } from './conversation-touch.js'
import {
  endsAssistantHistory, inputsOf, windowWatermarks,
  isReportableRunFailure, lastErrorOf, loadRunInputEntriesFromSdk,
  loadTurnInputsSince, readLatestAssistantText, readToolRoundAssistant, statusNow, summaryKeyOf,
} from './conversation-tracker-helpers.js'
import { emitDiagnostic, type KernelDiagnosticInput, type KernelDiagnosticSink } from './diagnostics.js'
import { assistantTextOfEntry, toConversationEntry, observeLiveTools, type EntryRecordLike, type ObservedLiveGeneration } from './entries.js'
import { appendedSdkEntries, asConversationId, asEntryId, getSdkConversation, observeSdkConversation, readSdkEntryPage } from './sdk-ids.js'
import { summaryOf, type ConvMeta, type HelmxStore } from './store.js'
import { persistTurnFailureEntry, representsTurnFailure } from './turn-failure-entry.js'
import {
  clearLiveTimer, emitLiveThrottled, flushLiveNow, listLiveViews, noteCompactionFailure,
  notifyGenerationModelStarted, notifySteerAvailable, onSteerAvailable, peekQueuedSteers,
  reconcileFinishedCompactions, type TrackerLiveHost,
} from './tracker-live.js'

const SETTLED_RUNS_PER_CONVERSATION = 64
const MAX_IDLE_OBSERVATIONS = 128

type IdleProjection = Pick<ConversationMirror, 'runFirstEntry' | 'readingTurnId' | 'standaloneReply' | 'lastSettlementFlag'> &
  { emptyLiveAt?: number }

export interface TurnSettledListener {
  (payload: TurnSettledPayload, consumedInputs: ConversationInput[]): Promise<void> | void
}

export interface TrackerEvents {
  onSummaryChanged(summary: ConversationSummary, usageOnly?: boolean): void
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
  readonly onCompactionIdle?: (conversationId: number) => Promise<void>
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

async function scanLatestVisibleEntryId(tx: Tx, id: number, maxEntryId?: EntryRecord['id']): Promise<number> {
  const query = { conversationId: asConversationId(id), order: 'descending' as const, maxEntryId }
  for await (const entries of historyPages(cursor => tx.scanEntries(query, cursor === undefined ? 1 : 100, cursor))) {
    const { latestVisible } = windowWatermarks(entries, 0, true)
    if (latestVisible) return latestVisible
  }
  return 0
}

export class ConversationTracker {
  private readonly o: TrackerCoreOptions
  private readonly redactError: (text: string) => string
  private diagnosticSink: KernelDiagnosticSink | undefined
  private closed = false

  readonly mirrors = new Map<number, ConversationMirror>()
  private readonly idleObservations = new Set<number>()
  private readonly idleProjection = new Map<number, IdleProjection>()
  private idleReclaimQueued = false
  private readonly notifiedCompactionFailures = new Map<number, number>()

  private readonly activityBusyListeners = new Set<() => void>()
  private activityBusyAggregate = false
  private readonly totals = emptyActivity()

  private readonly usage: ContextUsageRefresh
  private readonly liveHost: TrackerLiveHost

  constructor(options: TrackerCoreOptions) {
    this.o = options
    this.redactError = options.redactError ?? ((t) => t)
    this.diagnosticSink = options.onDiagnostic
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
      onSummaryChanged: (summary, usageOnly) => options.events.onSummaryChanged(summary, usageOnly),
      modelsOf: () => options.models?.(),
      generationOf: (id) => this.mirrors.get(id)?.observeGeneration,
      liveOf: (id) => this.mirrors.get(id)?.live,
      summaryOf: (id) => this.summaryOf(id),
      onRefreshIdle: (id) => this.noteIdleObservation(id),
      isClosing: () => this.isClosing,
      emitDiagnostic: (input) => this.reportDiagnostic(input),
    })
  }

  private get isClosing(): boolean { return this.closed || (this.o.isClosed?.() ?? false) }

  private mirrorOf(id: number): ConversationMirror {
    let m = this.mirrors.get(id)
    if (!m) {
      m = new ConversationMirror()
      const projection = this.idleProjection.get(id)
      if (projection) {
        const { emptyLiveAt, ...state } = projection
        Object.assign(m, state)
        if (emptyLiveAt !== undefined) m.lastEmittedLive = { conversationId: id, text: '', tools: [], updatedAt: emptyLiveAt }
        this.idleProjection.delete(id)
      }
      this.mirrors.set(id, m)
    }
    return m
  }

  private canReclaimObservation(id: number, mirror: ConversationMirror): boolean {
    return mirror.canReleaseObservation && (mirror.detach !== undefined || mirror.observeGeneration === undefined) &&
      !this.usage.isRefreshing(id) && !this.o.activeGenerationOf?.(id)
  }

  private noteIdleObservation(id: number, mirror = this.mirrors.get(id)): void {
    if (!mirror || this.mirrors.get(id) !== mirror || this.isClosing) return
    this.idleObservations.delete(id)
    if (!this.canReclaimObservation(id, mirror)) return
    this.idleObservations.add(id)
    if (this.idleObservations.size <= MAX_IDLE_OBSERVATIONS || this.idleReclaimQueued) return
    this.idleReclaimQueued = true
    // Recheck after synchronous SDK adoption and event dispatch have finished.
    queueMicrotask(() => {
      this.idleReclaimQueued = false
      if (this.isClosing) return
      for (const oldest of this.idleObservations) {
        if (this.idleObservations.size <= MAX_IDLE_OBSERVATIONS) break
        this.idleObservations.delete(oldest)
        const candidate = this.mirrors.get(oldest)
        if (!candidate || !this.canReclaimObservation(oldest, candidate)) continue
        const { lastEmittedLive, lastSettlementFlag, readingTurnId, standaloneReply, runFirstEntry } = candidate
        // A continue without queued input or failure can lack run.first. Keep the previous settlement's lower bound.
        if (runFirstEntry !== undefined || readingTurnId !== undefined || lastSettlementFlag || lastEmittedLive !== undefined) {
          this.idleProjection.set(oldest, {
            runFirstEntry, readingTurnId, standaloneReply, lastSettlementFlag, emptyLiveAt: lastEmittedLive?.updatedAt,
          })
        }
        this.mirrors.delete(oldest)
        candidate.detach?.()
        this.usage.forgetWatermark(oldest)
      }
    })
  }

  private retainObservationUntil(id: number, mirror: ConversationMirror, work: Promise<void>): void {
    mirror.observationUsers += 1
    const release = () => {
      mirror.observationUsers -= 1
      this.noteIdleObservation(id, mirror)
    }
    void work.then(release, release)
  }

  private reportDiagnostic(input: KernelDiagnosticInput): void { emitDiagnostic(this.diagnosticSink, this.redactError, input) }
  setDiagnosticSink(sink: KernelDiagnosticSink | undefined): void { this.diagnosticSink = sink }

  private advanceLastEntryId(id: number, mirror: ConversationMirror, candidate: number, floor = mirror.lastEntryId ?? 0): boolean {
    const next = Math.max(floor, candidate)
    mirror.lastEntryId = next
    this.o.store.setLastEntryId?.(id, next)
    return next > floor
  }

  private syncAndNotifyActivity(mirror: ConversationMirror): void {
    this.syncMirrorActivity(mirror)
    this.noteActivityMutation()
  }

  private async reconcileTouch(id: number, through: number, mirror?: ConversationMirror, complete?: readonly EntryRecord[]): Promise<void> {
    const meta = this.o.store.getConversationTouch(id)
    if (!meta || through === meta.touchThrough) return
    const inherited = this.o.forkSourceOf?.(id)?.entryId ?? 0
    let at = meta.createdAt
    if (through > inherited) {
      at = complete && through > meta.touchThrough ? projectTouch(meta, complete, through)
        : await this.o.harness.commit(tx => recoverTouch(tx, meta, through, inherited), BACKGROUND_CONTEXT)
    }
    if (this.mirrors.get(id) !== mirror || this.o.store.getConversationTouch(id)?.touchThrough !== meta.touchThrough) return
    this.o.store.setConversationTouch(id, at, through)
  }

  private applyTouch(id: number, through: number, entries: readonly EntryRecord[]): boolean {
    if (!through) return false
    const meta = this.o.store.getConversationTouch(id)
    if (!meta || through <= meta.touchThrough) return false
    return this.o.store.setConversationTouch(id, projectTouch(meta, entries, through), through)
  }

  // Recovery runs before the scheduler resumes. Cold conversations do not need an observation.
  async recoverObservation(id: number, hasQuietInbox: boolean): Promise<void> {
    const mirror = this.mirrors.get(id)
    if (hasQuietInbox || mirror?.pendingAskCount || mirror?.attaching || mirror?.detach) return this.observe(id)
    const cid = asConversationId(id)
    const live = await this.o.harness.snapshot(LiveDoc, cid, BACKGROUND_CONTEXT)
    // Acknowledged failures can still need their timeline entry repaired after a crash.
    if (live?.run || live?.compactions?.length || live?.compactionFailure ||
        (live?.runFailure && live.runFailure.reason !== 'aborted')) return this.observe(id)
    const inbox = await this.o.harness.snapshot(InboxDoc, cid, BACKGROUND_CONTEXT)
    if (inbox?.items.length) return this.observe(id)
    const latestVisible = await this.o.harness.commit(tx => scanLatestVisibleEntryId(tx, id), BACKGROUND_CONTEXT)
    await this.reconcileTouch(id, latestVisible, mirror)
    const current = this.mirrors.get(id)
    if (current?.pendingAskCount || current?.attaching || current?.detach) return this.observe(id)
    const meta = this.o.store.getConv(id)
    if (!meta) return
    this.clearRunStart(meta)
    this.o.store.setLastEntryId(id, Math.max(latestVisible, meta.lastEntryId ?? 0))
    // Restart reconciliation may have cleared the last pending ask before recovery.
    if (current !== undefined) this.stopObserving(id)
  }

  observe(id: number, options?: { finishRegistration?: boolean }): Promise<void> {
    return this.withObservation(id, () => {}, options)
  }

  // Writes that can start work or append entries must hold the observation through commit and binding.
  async withObservation<T>(id: number, work: () => T | Promise<T>, { finishRegistration = false } = {}): Promise<T> {
    if (this.closed || (!finishRegistration && this.isClosing)) {
      throw new HelmxError('runtime_closed', 'kernel is closing; rejecting observation', 503)
    }
    if (this.o.store.isDeleted(id)) {
      throw new HelmxError('not_found', `conversation not found: ${id}`, 404)
    }
    const mirror = this.mirrorOf(id)
    this.idleObservations.delete(id)
    mirror.observationUsers += 1
    try {
      await this.ensureObservation(id, mirror)
      if (!finishRegistration && this.isClosing) {
        throw new HelmxError('runtime_closed', 'kernel is closing; rejecting observation', 503)
      }
      if (this.mirrors.get(id) !== mirror || this.o.store.isDeleted(id)) {
        throw new HelmxError('not_found', `conversation not found: ${id}`, 404)
      }
      return await work()
    } finally {
      mirror.observationUsers -= 1
      this.noteIdleObservation(id, mirror)
    }
  }

  private async ensureObservation(id: number, mirror: ConversationMirror): Promise<void> {
    if (mirror.attaching !== undefined) return mirror.attaching
    if (mirror.detach !== undefined) return
    const generation = Symbol('conversation observation')
    mirror.observeGeneration = generation
    // The new generation invalidates an on-demand read that started while cold.
    if (this.usage.isRefreshing(id)) this.usage.schedule(id)
    const attaching = this.attach(id, mirror, generation)
    mirror.attaching = attaching
    try { await attaching }
    finally { if (mirror.attaching === attaching) mirror.attaching = undefined }
  }

  private async attach(id: number, mirror: ConversationMirror, generation: symbol): Promise<void> {
    // SDK advances can precede the attachment promise or arrive during initial run recovery.
    let pending: Array<{ view: ConversationView; appended: readonly EntryRecord[]; observedAt: number }> | undefined = []
    let ended = false
    const isCurrent = () => this.mirrors.get(id) === mirror && mirror.observeGeneration === generation
    const observer: Observer<ConversationView> = {
      advance: (call) => {
        if (call.kind !== 'value' || !isCurrent()) return
        const appended = appendedSdkEntries(call.ops)
        for (const entry of appended) {
          if (entry.kind === 'pi.reset') this.o.store.applyEncryptedSessionReset(id, Number(entry.id), entry.model)
        }
        if (pending !== undefined) pending.push({ view: call.value, appended, observedAt: Date.now() })
        else {
          this.adopt(id, call.value, appended)
          this.noteIdleObservation(id, mirror)
        }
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
      if (!isCurrent()) throw new HelmxError('not_found', `conversation not found: ${id}`, 404)
      if (!ended) mirror.detach = detach
      const attachedAt = Date.now()
      await this.adoptInitial(id, value, generation, attachedAt)
      for (const { view, appended, observedAt } of pending) {
        if (!isCurrent()) break
        this.adopt(id, view, appended, Math.max(attachedAt, observedAt))
      }
      pending = undefined
      if (ended || this.closed) {
        throw new HelmxError('observation_ended', `observation ended during attachment: ${id}`, 503)
      }
      if (!isCurrent()) throw new HelmxError('not_found', `conversation not found: ${id}`, 404)
      // Resume uses the last published frame, even if a recovered tool stays silent indefinitely.
      if (mirror.live?.tools?.length || mirror.live?.nestedTools?.length) flushLiveNow(this.liveHost, id)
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
    for (const id of this.mirrors.keys()) this.stopObserving(id)
    this.idleProjection.clear()
    this.notifiedCompactionFailures.clear()
    this.usage.close()
  }

  stopObserving(id: number): void {
    this.idleObservations.delete(id)
    this.idleProjection.delete(id)
    const mirror = this.mirrors.get(id)
    mirror?.detach?.()
    clearLiveTimer(this.liveHost, id)
    this.o.onStopObserving?.(id)
    this.usage.clearConversation(id)
    for (const resolve of mirror?.settledWaiters ?? []) resolve()
    if (mirror !== undefined) this.syncMirrorActivity(mirror, true)
    this.mirrors.delete(id)
    this.noteActivityMutation()
  }

  deleteConversation(id: number): void {
    this.stopObserving(id)
    this.notifiedCompactionFailures.delete(id)
  }

  private clearRunStart(meta: ConvMeta | undefined): void {
    if (meta?.runStartedAt !== undefined) this.o.store.upsertConv({ ...meta, runStartedAt: undefined })
  }

  private async adoptInitial(id: number, view: ConversationView, generation: symbol, observedAt: number): Promise<void> {
    const mirror = this.mirrorOf(id)
    const live = view.docs['pi.live'] as LiveStateShape | undefined
    let assistant: EntryRecordLike | undefined
    if (live?.tools?.length) {
      assistant = view.entries.findLast((entry) => entry.kind === 'pi.assistant')
        ?? (view.before !== undefined ? await readToolRoundAssistant(this.o.harness, id, view.before, live.run?.first) : undefined)
      if (this.mirrors.get(id)?.observeGeneration !== generation) return
    }
    mirror.live = observeLiveTools(live, assistant, undefined, observedAt) ?? {}
    if (!live?.run) this.clearRunStart(this.o.store.getConv(id))
    noteCompactionFailure(this.liveHost, this.notifiedCompactionFailures, id, live)
    const { latest, latestVisible } = windowWatermarks(view.entries, mirror.lastEmittedEntry)
    mirror.lastEmittedEntry = Math.max(mirror.lastEmittedEntry, latest)
    const tail = view.entries.at(-1)
    mirror.lastAssistantEntryId = tail !== undefined && assistantTextOfEntry(tail) !== '' ? Number(tail.id)
      : view.before === undefined || (tail !== undefined && endsAssistantHistory(tail)) ? 0 : undefined
    if (latest >= 0) this.usage.advanceWatermarkTo(id, latest)
    this.advanceLastEntryId(id, mirror, latestVisible, this.o.store.getConv(id)?.lastEntryId ?? 0)
    const inboxItems = (view.docs['pi.inbox'] as { items?: InboxItemShape[] } | undefined)?.items ?? []
    mirror.adoptInbox(inboxItems)
    this.syncAndNotifyActivity(mirror)
    if (live?.run !== undefined || compactingOf(live?.compactions) === true) this.usage.schedule(id)
    if (latestVisible === 0 && view.before !== undefined) {
      const initialLastEntryId = await this.o.harness.commit(tx => scanLatestVisibleEntryId(tx, id, view.before), BACKGROUND_CONTEXT)
      if (this.mirrors.get(id)?.observeGeneration !== generation) return
      this.advanceLastEntryId(id, mirror, initialLastEntryId)
    }
    await this.reconcileTouch(id, mirror.lastEntryId ?? 0, mirror, view.before === undefined ? view.entries : undefined)
    if (this.mirrors.get(id)?.observeGeneration !== generation) return
    // The last durable failure may have settled just before the previous process stopped.
    await this.recordTurnFailure(id, live?.runFailure, view.entries)
    if (this.mirrors.get(id)?.observeGeneration !== generation || !live?.run) return
    const first = live.run.first !== undefined ? Number(live.run.first) : undefined
    mirror.runTaskId = live.run.taskId
    mirror.consumedInputs = new Set<string>()
    if (first !== undefined) { mirror.runFirstEntry = first; mirror.readingTurnId = first }
    const loaded = await loadRunInputEntriesFromSdk(this.o.harness, id, live.run.inputs)
    if (this.mirrors.get(id)?.observeGeneration !== generation) return
    if (loaded.hasContinueSubmission && first !== undefined) {
      const conversation = await getSdkConversation(this.o.harness, id, BACKGROUND_CONTEXT)
      if (this.mirrors.get(id)?.observeGeneration !== generation) return
      if (conversation) {
        const continued = await loadTurnInputsSince(conversation, first)
        if (this.mirrors.get(id)?.observeGeneration !== generation) return
        mirror.adoptContinued(continued)
      }
    }
    for (const input of inputsOf(loaded.entries)) mirror.track(input)
    for (const { submissionId, requestId } of loaded.pairs) mirror.submissionIndex.set(submissionId, requestId)
    mirror.adoptInbox(inboxItems)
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
    if (isQuietTurn(mirror.currentInputs())) {
      mirror.quietReading.visit({ id: first ?? 0, kind: 'helmx.input', quiet: true })
      mirror.readingTurnId = undefined
    }
    if (this.o.store.getConv(id)) mirror.lastSummaryKey = summaryKeyOf(this.summaryOf(id))
    this.syncAndNotifyActivity(mirror)
  }

  private adopt(id: number, view: ConversationView, appended: readonly EntryRecord[], observedAt?: number): void {
    const mirror = this.mirrorOf(id)
    const prev = mirror.live
    const next = view.docs['pi.live'] as LiveStateShape | undefined
    const live = observeLiveTools(next, appended.findLast((entry) => entry.kind === 'pi.assistant'), prev, observedAt)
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
    }
    if (prev?.run !== undefined || live?.run !== undefined) {
      const liveFirst = prev?.run === undefined && live?.run?.first !== undefined && Number.isFinite(Number(live.run.first))
        ? Number(live.run.first)
        : undefined
      const min = liveFirst !== undefined ? Math.max(mirror.runFirstEntry ?? 0, liveFirst) : mirror.runFirstEntry
      for (const input of inputsOf(appended, min)) mirror.track(input)
    }
    const previousInbox = mirror.inbox
    const prevSteers = new Set<number>((previousInbox ?? []).filter((i) => i.mode === 'steer').map((i) => i.id))
    const inboxItems = (view.docs['pi.inbox'] as { items?: InboxItemShape[] } | undefined)?.items ?? []
    const hasNewSteer = inboxItems.some((item) => item.mode === 'steer' && !prevSteers.has(item.id))
    mirror.adoptInbox(inboxItems)
    const previousWatermark = mirror.lastEmittedEntry
    this.emitNewEntries(id, appended, live?.run?.first)
    const { latestVisible, newCompaction } = windowWatermarks(appended, previousWatermark)

    // Only the transition to an idle, empty compaction set without a new entry needs reconciliation.
    if (prev?.compactions?.length && !live?.compactions?.length && !live?.run) {
      if (!newCompaction) this.retainObservationUntil(id, mirror, reconcileFinishedCompactions(this.liveHost, id, mirror.observeGeneration, prev.compactions))
      if (!inboxItems.length && !live?.compactionFailure && this.o.onCompactionIdle) {
        const dispatch = this.o.onCompactionIdle(id).catch(error => {
          this.reportDiagnostic({ level: 'error', source: 'tracker.compaction', message: 'Could not resume internal inputs', error, conversationId: id })
        })
        this.retainObservationUntil(id, mirror, dispatch)
      }
    }

    const prevLast = mirror.lastEntryId ?? this.o.store.getConv(id)?.lastEntryId ?? 0
    const lastEntryAdvanced = this.advanceLastEntryId(id, mirror, latestVisible, prevLast)
    const prevRun = prev?.run
    const runContinued = prevRun !== undefined && isContinuedRun(prevRun, live?.run)
    // One commit can answer a turn and place the next turn's queued inputs. Do not let
    // a later human delivery change the exchange time sent to the previous turn's hooks.
    const nextFirst = prevRun && !runContinued ? live?.run?.first : undefined
    const split = nextFirst !== undefined && nextFirst <= latestVisible
    const through = split ? appended.findLast(e => e.id < nextFirst && e.kind !== 'pi.system')?.id ?? 0 : latestVisible
    let touched = this.applyTouch(id, through, appended)

    if (live?.runFailure?.taskId !== prev?.runFailure?.taskId) {
      const persisted = this.recordTurnFailure(id, live?.runFailure, appended)
      if (persisted !== undefined) {
        this.retainObservationUntil(id, mirror, persisted)
        this.o.onSettleInflight?.(persisted)
      }
    }
    const settledInAdopt = this.settleEndedRun(id, mirror, view, prevRun, live, runContinued, assistant)
    if (split) touched = this.applyTouch(id, latestVisible, appended)
    if (live?.run) this.advanceLiveRun(id, mirror, live.run, runContinued)
    else if (!settledInAdopt && previousInbox !== inboxItems) this.clearQueuedTracking(id)

    emitLiveThrottled(this.liveHost, id)
    this.emitRunSummary(id, touched)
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

  private emitNewEntries(id: number, entries: readonly EntryRecord[], first?: number): void {
    const sink = this.o.events.onEntryCommitted
    const mirror = this.mirrors.get(id)
    let watermark = mirror?.lastEmittedEntry ?? 0
    for (const raw of entries) {
      const numeric = Number(raw.id)
      if (!Number.isFinite(numeric) || numeric <= watermark) continue
      const entry = toConversationEntry(raw)
      if (mirror) {
        const input = entry.kind === 'helmx.input' || entry.kind === 'pi.user'
        const mixed = !!first && first < numeric && !!mirror.readingTurnId && input
        const { hidden } = mirror.quietReading.visit({ ...entry, published: !!entry.replySource }, mixed)
        if (hidden) entry.quiet = true
        if (entry.kind === 'helmx.rewind' || (entry.kind === 'pi.reset' && !first) || (input && entry.quiet && !mixed)) {
          mirror.readingTurnId = undefined
          mirror.standaloneReply = false
        }
        if (entry.replySource) {
          mirror.readingTurnId = numeric
          mirror.standaloneReply = true
        } else if (input && !entry.quiet) {
          // The first public steer into a hidden run owns the visible question.
          if (!mirror.readingTurnId || mirror.standaloneReply || (!isBackgroundInput(entry.data) && (!first || numeric === first))) {
            mirror.readingTurnId = numeric
            mirror.standaloneReply = false
          }
        }
        if (!entry.quiet && mirror.readingTurnId) entry.readingTurnId = mirror.readingTurnId
      }
      if (!entry.quiet && entry.kind === 'pi.assistant') {
        const text = assistantTextOfEntry(entry)
        if (text) this.o.events.onAssistantText(id, numeric, text)
      }
      sink?.(id, entry)
      watermark = numeric
    }
    if (mirror && watermark > mirror.lastEmittedEntry) mirror.lastEmittedEntry = watermark
  }

  registerInput(conversationId: number, input: ConversationInput): void { this.mirrorOf(conversationId).track(input) }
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
    return mirror?.live?.run ? mirror.currentInputs() : []
  }

  currentTurn(conversationId: number): { inputs: ConversationInput[]; publishTurnReply?: (guard?: QuietReplyGuard) => void } {
    const inputs = this.currentRunInputs(conversationId)
    const mirror = this.mirrors.get(conversationId)
    // The consumed set survives task handovers and is replaced for each logical run.
    const turn = mirror?.consumedInputs
    if (!mirror || !turn || !isQuietTurn(inputs)) return { inputs }
    return { inputs, publishTurnReply: guard => {
      if (this.mirrors.get(conversationId) !== mirror || !mirror.live?.run || mirror.consumedInputs !== turn) {
        throw new HelmxError('turn_expired', `Turn already ended for conversation ${conversationId}`, 409)
      }
      mirror.replyGuard = guard ?? (() => true)
    } }
  }

  // Keep live tools and generation private until the final answer has been selected.
  resolveQuietReply(id: number, hasText: boolean, fallback: (inputs: QuietReplyInputs) => true | string | undefined): true | string | undefined {
    const mirror = this.mirrors.get(id)
    const inputs = this.currentRunInputs(id)
    if (!mirror || !isQuietTurn(inputs)) return
    const requests = inputs.map(({ id, meta }) => ({ id, meta: structuredClone(meta) }))
    const allowed = mirror.replyGuard?.(requests)
    const reply = allowed === false ? undefined : allowed && hasText ? true : fallback(requests)
    mirror.replyRequested = Boolean(reply)
    return reply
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
    if (mirror && !mirror.live?.run) mirror.retainInbox()
  }

  private markConsumed(conversationId: number, submissionId: number): void {
    const mirror = this.mirrors.get(conversationId)
    const id = mirror?.submissionIndex.get(submissionId)
    const input = id !== undefined && mirror?.consume(id)
    if (input) this.o.events.onInputCommitted(conversationId, input)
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
    if (mirror && taskId !== undefined) this.noteSettledRun(mirror, taskId)
    const all = mirror?.retainInbox(true) ?? []
    if (mirror) mirror.consumedInputs = undefined
    this.emitSettled(conversationId, 'aborted', all, undefined)
    this.noteActivityMutation()
  }

  private noteSettledRun(mirror: ConversationMirror, taskId: number): void {
    const runs = mirror.settledRuns ??= new Set<number>()
    runs.add(taskId)
    if (runs.size > SETTLED_RUNS_PER_CONVERSATION) runs.delete(runs.values().next().value!)
  }

  private settleEndedRun(
    id: number, mirror: ConversationMirror, view: ConversationView,
    prevRun: LiveStateShape['run'] | undefined, live: LiveStateShape | undefined, runContinued: boolean,
    assistant: { entryId: number; text: string } | undefined,
  ): boolean {
    if (prevRun === undefined || runContinued) return false
    if (!mirror.settledRuns?.has(prevRun.taskId)) {
      this.noteSettledRun(mirror, prevRun.taskId)
      mirror.lastSettledRun = prevRun.taskId
      if (!live?.run) mirror.quietReading.reset()
      const failure = live?.runFailure?.taskId === prevRun.taskId ? live.runFailure : undefined
      for (const subId of (failure ?? prevRun).inputs) this.markConsumed(id, subId)
      const consumed = this.mirrors.get(id)?.takeConsumed() ?? []
      if (failure) {
        if (failure.reason === 'aborted') this.emitSettled(id, 'aborted', consumed, undefined)
        else this.emitSettled(id, 'failed', consumed, `${failure.reason}${failure.detail ? `: ${failure.detail}` : ''}`)
      } else {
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
    if (!live?.run) {
      this.clearQueuedTracking(id)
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
    if (mirror.runTaskId !== run.taskId) {
      mirror.runTaskId = run.taskId
      if (!runContinued) {
        mirror.consumedInputs = new Set<string>()
        const staged = mirror.stagedContinueInputs
        if (staged) {
          mirror.stagedContinueInputs = undefined
          mirror.adoptContinued(staged)
          if (isQuietTurn(staged)) mirror.quietReading.visit({ id: run.first ?? 0, kind: 'helmx.input', quiet: true })
        }
      }
      mirror.settledRuns?.delete(run.taskId)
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
      // Only consumed inputs decide the audience. A published reply always belongs to the user.
      const internal = !m.replyRequested && isInternalTurn(inputs)
      const quietCompletion = outcome === 'completed' && internal
      m.replyGuard = undefined
      m.replyRequested = false
      m.lastSettlementFlag = quietCompletion ? (isQuietTurn(inputs) ? 'quiet' : 'quietCompletion') : undefined
      flushLiveNow(this.liveHost, conversationId)
      const settledAt = Date.now()
      const meta = this.o.store.getConv(conversationId)
      if (meta) {
        let isBackground = false
        if (meta.parentConversationId !== undefined && this.o.ownershipOf !== undefined) {
          try { isBackground = this.o.ownershipOf(conversationId) !== 'human' } catch { isBackground = false }
        }
        const unread = internal ? meta.unread : outcome === 'completed' && !isBackground
        const elapsedMs = meta.runStartedAt !== undefined && settledAt >= meta.runStartedAt ? settledAt - meta.runStartedAt : 0
        const updated: ConvMeta = {
          ...meta, unread, completionSeq: meta.completionSeq + 1, stateChangeSeq: meta.stateChangeSeq + 1,
          runDurationMs: meta.runDurationMs + elapsedMs, runStartedAt: undefined, updatedAt: settledAt,
        }
        this.o.store.upsertConv(updated)
        const settledSummary = this.buildSummary(conversationId, updated, statusNow(updated, outcome), 0, undefined)
        this.publishSummary(conversationId, settledSummary)
        this.usage.schedule(conversationId, { publishWhenReady: settledSummary.contextUsage === undefined })
      }
      const payload: TurnSettledPayload = { conversation: this.summaryOf(conversationId, outcome), inputs, outcome, error, settledAt, ...(quietCompletion ? { quiet: true } : {}) }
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
    this.noteIdleObservation(conversationId, mirror)
  }

  hasQueuedInputs(conversationId: number): boolean {
    return this.mirrors.get(conversationId)?.inbox?.some(item => item.mode !== 'write') === true
  }

  isConversationBusy(conversationId: number): boolean {
    const m = this.mirrors.get(conversationId)
    return m !== undefined && isHubActivityBusy(m.activity)
  }

  activitySnapshot(): HubActivityCounts { return { ...this.totals } }

  onActivityBusyEntered(listener: () => void): () => void {
    this.activityBusyListeners.add(listener)
    return () => { this.activityBusyListeners.delete(listener) }
  }

  private syncMirrorActivity(mirror: ConversationMirror, removing = false): void {
    const counts = mirror.activity
    const set = (key: keyof HubActivityCounts, value: number) => {
      this.totals[key] += value - counts[key]
      counts[key] = value
    }
    set('activeConversations', Number(!removing && mirror.live?.run !== undefined))
    set('activeCompactions', removing ? 0 : mirror.live?.compactions?.length ?? 0)
    set('queuedConversations', Number(counts.activeConversations + counts.activeCompactions > 0 && !!mirror.inbox?.length))
    set('settlingConversations', Number(!removing && mirror.settledInflight > 0))
  }

  private noteActivityMutation(): void {
    const busy = isHubActivityBusy(this.totals)
    if (busy === this.activityBusyAggregate) return
    this.activityBusyAggregate = busy
    if (!busy) return
    for (const listener of this.activityBusyListeners) {
      try { listener() } catch (error) {
        this.reportDiagnostic({ level: 'warn', source: 'tracker.activity', message: 'activity busy-transition listener failed (heartbeat may lag until its next periodic write)', error })
      }
    }
  }

  activeRunFirstEntryId(conversationId: number): number | undefined { return this.mirrors.get(conversationId)?.live?.run?.first }
  listLiveViews(): ConversationLive[] { return listLiveViews(this.liveHost) }
  notifyGenerationModelStarted(conversationId: number): void { notifyGenerationModelStarted(this.liveHost, conversationId) }
  peekQueuedSteers(conversationId: number): readonly QueuedTurnSteer[] { return peekQueuedSteers(this.liveHost, conversationId) }
  onSteerAvailable(conversationId: number, listener: () => void): () => void {
    const release = onSteerAvailable(this.liveHost, conversationId, listener)
    return () => {
      release()
      this.noteIdleObservation(conversationId)
    }
  }

  hasSnapshotActivity(meta: Pick<ConvMeta, 'id' | 'failureAckTaskId'>): boolean {
    const mirror = this.mirrors.get(meta.id)
    return Boolean(mirror?.pendingAskCount || mirror?.inbox?.length || mirror?.live?.run ||
      mirror?.live?.compactions?.length || this.usage.peek(meta.id)?.compacting || isReportableRunFailure(meta, mirror?.live?.runFailure))
  }

  private buildSummary(
    conversationId: number, meta: ConvMeta, status: ConversationStatus,
    pendingAskCount: number, doing: string | undefined,
  ): ConversationSummary {
    const mirror = this.mirrors.get(conversationId)
    const summary = summaryOf({
      meta, status, pendingAskCount, doing,
      lastError: status === 'error' ? lastErrorOf(mirror?.live, this.redactError) : undefined,
      failureTaskId: status === 'error' ? this.lastRunFailureTaskId(conversationId) : undefined,
      lastEntryId: mirror?.lastEntryId ?? meta.lastEntryId ?? 0,
      pendingAskSince: pendingAskCount > 0 ? this.o.store.earliestPendingAskCreatedAt?.(conversationId) : undefined,
      effectiveModelRef: this.o.effectiveModelRefOf?.(conversationId),
      runtimeModelOverride: this.o.hasRuntimeModelOverride?.(conversationId),
      forkedFrom: this.o.forkSourceOf?.(conversationId),
    })
    // The active run, unlike the request's busy policy or paged history, includes promoted steers.
    const inputs = mirror?.live?.run?.inputs
    if (doing !== undefined && inputs && mirror) {
      if (isQuietTurn(mirror.currentInputs())) summary.quiet = true
      const submissions = new Set(inputs)
      for (const [submission, request] of mirror.submissionIndex) {
        if (mirror.consumedInputs?.has(request)) submissions.add(submission)
      }
      if (submissions.size) summary.runSubmissionIds = [...submissions]
    } else {
      const flag = mirror?.lastSettlementFlag ?? this.idleProjection.get(conversationId)?.lastSettlementFlag
      if (flag) summary[flag] = true
    }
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

  private emitRunSummary(id: number, touched: boolean): void {
    const mirror = this.mirrors.get(id)
    const meta = mirror?.live?.run ? this.o.store.getConv(id) : undefined
    if (!mirror || !meta) return
    const candidate = this.summaryOf(id)
    if (mirror.lastSummaryKey === summaryKeyOf(candidate)) {
      if (touched) this.publishSummary(id, candidate)
      return
    }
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
    if (count === 0 && !this.mirrors.has(conversationId)) return
    const mirror = this.mirrorOf(conversationId)
    const meta = this.o.store.getConv(conversationId)
    if (mirror.pendingAskCount === count && (count === 0 || !meta || mirror.lastSummaryKey === summaryKeyOf(this.summaryOf(conversationId, count)))) {
      return
    }
    mirror.pendingAskCount = count
    if (meta) this.o.store.advancePendingAskState(conversationId)
    this.publishSummary(conversationId, this.summaryOf(conversationId, count))
    this.noteIdleObservation(conversationId, mirror)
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
