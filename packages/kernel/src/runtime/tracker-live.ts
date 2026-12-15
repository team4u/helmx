/**
 * Throttled live-frame emission (`onLiveChanged`), queued-steer subscriptions,
 * and context-compaction failure notification / end-of-compaction reconciliation.
 */
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import {
  sameConversationLiveContent,
  sameQueuedInputs,
  type ConversationLive,
  type QueuedConversationInput,
  type QueuedTurnSteer,
} from '@helmx/protocol'
import type { Harness } from '@earendil-works/pi-durable'
import { compactionFailureNoticeOf } from './context-usage.js'
import type { ConversationMirror, LiveStateShape } from './conversation-mirror.js'
import type { KernelDiagnosticInput } from './diagnostics.js'
import { deriveConversationLive, deriveQueuedInputs, type ObservedLiveGeneration } from './entries.js'
import { getSdkConversation, getSdkTask } from './sdk-ids.js'
import type { HelmxStore } from './store.js'
import { peekQueuedTurnSteers } from './turn-steer.js'

const LIVE_THROTTLE_MS = 75

export interface TrackerLiveHost {
  readonly harness: Harness
  readonly store: HelmxStore
  readonly mirrors: Map<number, ConversationMirror>
  readonly redactError: (text: string) => string
  readonly activeGenerationOf?: (id: number) => ObservedLiveGeneration | undefined
  readonly onLiveChanged?: (live: ConversationLive) => void
  readonly onNotification?: (payload: { level: 'info' | 'warning' | 'error'; title: string; body?: string; conversationId: number }) => void
  readonly isClosing: () => boolean
  mirrorOf(id: number): ConversationMirror
  reportDiagnostic(input: KernelDiagnosticInput): void
}

function sameGenerationModelIdentity(
  prev: ConversationLive['generation'],
  next: ConversationLive['generation'],
): boolean {
  if (prev?.taskId !== next?.taskId || prev?.attempt !== next?.attempt) {
    return prev?.model === undefined && next?.model === undefined
  }
  const a = prev?.model
  const b = next?.model
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  return a.provider === b.provider && a.model === b.model && a.thinkingLevel === b.thinkingLevel
}

export function queuedInputsOf(mirror: ConversationMirror | undefined, fallbackCreatedAt: number): QueuedConversationInput[] {
  const inbox = mirror?.inbox
  if (inbox === undefined || inbox.length === 0) {
    if (mirror !== undefined) {
      mirror.cachedQueuedInbox = undefined
      mirror.cachedQueuedInputs = undefined
    }
    return []
  }
  if (mirror!.cachedQueuedInbox === inbox && mirror!.cachedQueuedInputs !== undefined) {
    return mirror!.cachedQueuedInputs
  }
  const derived = deriveQueuedInputs(inbox, fallbackCreatedAt)
  mirror!.cachedQueuedInbox = inbox
  mirror!.cachedQueuedInputs = derived
  return derived
}

export function clearLiveTimer(host: TrackerLiveHost, id: number): void {
  const mirror = host.mirrors.get(id)
  if (mirror?.liveTimer !== undefined) {
    clearTimeout(mirror.liveTimer)
    mirror.liveTimer = undefined
  }
}

function sendLiveNow(host: TrackerLiveHost, id: number, snapshot: ConversationLive): void {
  clearLiveTimer(host, id)
  const mirror = host.mirrorOf(id)
  mirror.pendingLive = undefined
  mirror.liveDirty = false
  mirror.lastEmittedLive = snapshot
  mirror.lastEmittedInbox = mirror.inbox
  host.onLiveChanged?.(snapshot)
}

function flushPendingLive(host: TrackerLiveHost, id: number): void {
  const mirror = host.mirrors.get(id)
  if (mirror === undefined) return
  const now = Date.now()
  const snapshot =
    mirror.pendingLive ??
    (mirror.liveDirty
      ? deriveConversationLive(id, mirror.live, now, mirror.inbox, queuedInputsOf(mirror, now), host.activeGenerationOf?.(id))
      : undefined)
  mirror.pendingLive = undefined
  mirror.liveDirty = false
  if (snapshot === undefined) return
  if (mirror.lastEmittedLive !== undefined && sameConversationLiveContent(mirror.lastEmittedLive, snapshot)) return
  mirror.lastEmittedLive = snapshot
  mirror.lastEmittedInbox = mirror.inbox
  host.onLiveChanged?.(snapshot)
}

export function emitLiveThrottled(host: TrackerLiveHost, id: number, live: LiveStateShape | undefined): void {
  if (host.onLiveChanged === undefined) return
  const mirror = host.mirrors.get(id)
  const inboxItems = mirror?.inbox
  const queuedEmpty =
    !live?.run && !live?.generation && (live?.tools?.length ?? 0) === 0 &&
    (live?.nestedTools?.length ?? 0) === 0 && (inboxItems?.length ?? 0) === 0
  if (queuedEmpty) {
    if ((mirror?.lastEmittedLive?.queuedInputs?.length ?? 0) === 0) {
      clearLiveTimer(host, id)
      if (mirror !== undefined) { mirror.pendingLive = undefined; mirror.liveDirty = false }
      return
    }
    const now = Date.now()
    sendLiveNow(host, id, deriveConversationLive(id, live, now, inboxItems, queuedInputsOf(mirror, now)))
    return
  }
  if (mirror !== undefined && mirror.liveTimer !== undefined) {
    const prevInbox = mirror.lastEmittedInbox
    if (prevInbox === inboxItems || ((prevInbox?.length ?? 0) === 0 && (inboxItems?.length ?? 0) === 0)) {
      mirror.pendingLive = undefined
      mirror.liveDirty = true
      return
    }
  }
  const now = Date.now()
  const snapshot = deriveConversationLive(id, live, now, inboxItems, queuedInputsOf(mirror, now), host.activeGenerationOf?.(id))
  const prevEmitted = mirror?.lastEmittedLive
  const queuedChanged = !sameQueuedInputs(prevEmitted?.queuedInputs, snapshot.queuedInputs)
  const modelChanged = !sameGenerationModelIdentity(prevEmitted?.generation, snapshot.generation)
  if (!queuedChanged && !modelChanged && prevEmitted !== undefined && sameConversationLiveContent(prevEmitted, snapshot)) return
  if (queuedChanged || (modelChanged && snapshot.generation?.model !== undefined)) {
    sendLiveNow(host, id, snapshot)
    return
  }
  const m = host.mirrorOf(id)
  m.pendingLive = snapshot
  m.liveDirty = false
  if (m.liveTimer !== undefined) return
  const timer = setTimeout(() => { m.liveTimer = undefined; flushPendingLive(host, id) }, LIVE_THROTTLE_MS)
  timer.unref?.()
  m.liveTimer = timer
}

export function notifyGenerationModelStarted(host: TrackerLiveHost, id: number): void {
  if (host.onLiveChanged === undefined) return
  const mirror = host.mirrors.get(id)
  const activeObserved = host.activeGenerationOf?.(id)
  if (!mirror || !activeObserved || mirror.live?.run?.taskId !== activeObserved.taskId) return
  const now = Date.now()
  const snapshot = deriveConversationLive(id, mirror.live, now, mirror.inbox, queuedInputsOf(mirror, now), activeObserved)
  if (snapshot.generation?.model === undefined) return
  if (mirror.lastEmittedLive !== undefined && sameConversationLiveContent(mirror.lastEmittedLive, snapshot)) return
  sendLiveNow(host, id, snapshot)
}

export function flushLiveFinal(host: TrackerLiveHost, id: number): void {
  clearLiveTimer(host, id)
  const mirror = host.mirrors.get(id)
  if (mirror !== undefined) { mirror.pendingLive = undefined; mirror.liveDirty = false }
  if (host.onLiveChanged === undefined) return
  const now = Date.now()
  const snapshot = deriveConversationLive(id, mirror?.live, now, mirror?.inbox, queuedInputsOf(mirror, now))
  const prev = mirror?.lastEmittedLive
  if (prev !== undefined && sameConversationLiveContent(prev, snapshot) && sameQueuedInputs(prev.queuedInputs, snapshot.queuedInputs)) {
    return
  }
  const m = host.mirrorOf(id)
  m.lastEmittedLive = snapshot
  m.lastEmittedInbox = m.inbox
  host.onLiveChanged(snapshot)
}

export function listLiveViews(host: TrackerLiveHost): ConversationLive[] {
  const out: ConversationLive[] = []
  for (const [id, mirror] of host.mirrors) {
    const live = mirror.live
    const inboxItems = mirror.inbox
    const hasRun = live?.run !== undefined
    const hasStream = live?.generation !== undefined || (live?.tools?.length ?? 0) > 0 || (live?.nestedTools?.length ?? 0) > 0
    if (!hasRun && !hasStream && (inboxItems?.length ?? 0) === 0) continue
    const now = Date.now()
    const snapshot = deriveConversationLive(id, live, now, inboxItems, queuedInputsOf(mirror, now), host.activeGenerationOf?.(id))
    if (!hasRun && !hasStream && (snapshot.queuedInputs?.length ?? 0) === 0) continue
    out.push(snapshot)
  }
  return out
}

export function peekQueuedSteers(host: TrackerLiveHost, id: number, now = Date.now()): readonly QueuedTurnSteer[] {
  return peekQueuedTurnSteers(host.mirrors.get(id)?.inbox, now)
}

function invokeSteerListener(host: TrackerLiveHost, id: number, listener: () => void): void {
  try {
    listener()
  } catch (error) {
    host.reportDiagnostic({ level: 'warn', source: 'tracker_live.steer_listener', message: `steer listener failed for conversation ${id}`, error, conversationId: id })
  }
}

export function onSteerAvailable(host: TrackerLiveHost, id: number, listener: () => void): () => void {
  host.mirrorOf(id).steerListeners.add(listener)
  let active = true
  if (peekQueuedSteers(host, id).length > 0) {
    queueMicrotask(() => {
      if (!active || !host.mirrors.get(id)?.steerListeners.has(listener) || peekQueuedSteers(host, id).length === 0) return
      invokeSteerListener(host, id, listener)
    })
  }
  return () => {
    if (!active) return
    active = false
    host.mirrors.get(id)?.steerListeners.delete(listener)
  }
}

export function notifySteerAvailable(host: TrackerLiveHost, id: number): void {
  const listeners = host.mirrors.get(id)?.steerListeners
  if (!listeners || listeners.size === 0) return
  for (const listener of [...listeners]) {
    if (listeners.has(listener)) invokeSteerListener(host, id, listener)
  }
}

export function noteCompactionFailure(
  host: TrackerLiveHost,
  notified: Map<number, number>,
  id: number,
  live: LiveStateShape | undefined,
): void {
  const failure = live?.compactionFailure
  if (failure === undefined || notified.get(id) === failure.taskId) return
  notified.set(id, failure.taskId)
  host.onNotification?.({
    level: 'error',
    title: 'Context compaction failed',
    body: compactionFailureNoticeOf(failure, host.redactError),
    conversationId: id,
  })
}

export async function reconcileFinishedCompactions(
  host: TrackerLiveHost,
  id: number,
  generation: symbol | undefined,
  finished: ReadonlyArray<{ taskId: number; trigger: string; blocking: boolean }>,
): Promise<void> {
  const isCurrent = () => !host.isClosing() && host.store.getConv(id) !== undefined && host.mirrors.get(id)?.observeGeneration === generation
  try {
    if (!isCurrent()) return
    let hasCleanEmpty = false
    let hasManualEmpty = false
    for (const task of finished) {
      const record = await getSdkTask(host.harness, task.taskId, BACKGROUND_CONTEXT)
      if (!isCurrent()) return
      if (!record || record.state.status !== 'terminal' || record.state.outcome.status !== 'completed') continue
      if (host.mirrors.get(id)?.live?.compactionFailure?.taskId === task.taskId) continue
      const result = record.state.outcome.result as { entryId?: unknown; submissionId?: unknown } | undefined
      if (result?.entryId !== undefined || result?.submissionId !== undefined) continue
      hasCleanEmpty = true
      if (task.trigger === 'manual') hasManualEmpty = true
    }
    if (!hasCleanEmpty || !isCurrent()) return
    if (hasManualEmpty) {
      host.onNotification?.({
        level: 'info',
        title: 'Current context does not need compaction',
        body: 'History messages are within the retention window; no new summary was generated.',
        conversationId: id,
      })
    }
    const mirror = host.mirrors.get(id)!
    const canContinue = (m: ConversationMirror) =>
      (m.inbox ?? []).some((item) => item.mode === 'steer' || item.mode === 'followUp') &&
      m.live?.run === undefined &&
      (m.live?.compactions?.length ?? 0) === 0
    if (!canContinue(mirror)) return
    const conv = await getSdkConversation(host.harness, id, BACKGROUND_CONTEXT)
    if (!isCurrent()) return
    const latestMirror = host.mirrors.get(id)
    if (!latestMirror || !canContinue(latestMirror)) return
    try {
      await conv?.submit({ type: 'continue' }, BACKGROUND_CONTEXT)
    } catch (error) {
      const e = error as { name?: string; code?: string }
      if (e?.name === 'ConversationBusy' || e?.code === 'not_found') return
      throw error
    }
  } catch (error) {
    if (host.isClosing()) return
    host.reportDiagnostic({ level: 'error', source: 'tracker.compaction', message: 'compaction end reconciliation failed', error, conversationId: id })
  }
}
