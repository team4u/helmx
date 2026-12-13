/**
 * TrackerLive: throttled live-frame pushes (`onLiveChanged`) and live view snapshots for the ConversationTracker.
 *
 * Sole writer of mirror.pendingLive / liveDirty / liveTimer / lastEmittedLive / lastEmittedInbox.
 *
 * Throttle discipline (75ms window):
 * - Only the latest snapshot per window is retained; identical content is deduplicated structurally;
 * - Queued-input changes (enqueue/dequeue) bypass the throttle and flush synchronously so steer/followUp pills
 *   appear at the timeline tail as soon as observed;
 * - Idle views are never emitted, except a cleanup frame when a previously emitted queue drains;
 * - Terminal flush (flushFinal) is issued by TrackerSettlement before turn_settled; the timer is cleared on
 *   observer end / stopObserving / close so no ghost frame follows deletion.
 */

import type { ConversationLive, QueuedConversationInput, QueuedTurnSteer } from '@helmx/protocol'
import { sameConversationLiveContent, sameQueuedInputs } from '@helmx/protocol'
import { deriveConversationLive, deriveQueuedInputs } from '../entries.js'
import { peekQueuedTurnSteers } from '../turn-steer.js'
import type { ConversationMirror, LiveStateShape } from '../conversation-mirror.js'
import type { TrackerCore } from './tracker-core.js'

/** Live throttling window (ms): 75ms inside 50-100ms range balances SSE frame rate against commit load. */
const LIVE_THROTTLE_MS = 75

export class TrackerLive {
  constructor(private readonly core: TrackerCore) {}

  /** Throttled live view emitter: retains only the latest snapshot per window and deduplicates identical content.
   *
   * Changes to queuedInputs (enqueue/dequeue) bypass the 75ms throttle and flush immediately so steer/followUp pills
   * appear at the timeline tail as soon as observed (subject only to observer commit timing). */
  emitThrottled(id: number, live: LiveStateShape | undefined): void {
    if (this.core.events.onLiveChanged === undefined) return
    const mirror = this.core.mirrors.get(id)
    const inboxItems = mirror?.inbox
    const queuedEmpty =
      !live?.run &&
      !live?.generation &&
      (live?.tools?.length ?? 0) === 0 &&
      (live?.nestedTools?.length ?? 0) === 0 &&
      (inboxItems?.length ?? 0) === 0
    if (queuedEmpty) {
      // Do not emit idle views (terminal flushes are handled by emitSettled); however, if inputs were previously
      // queued and the authoritative inbox is now empty, emit a cleanup frame so client pills do not linger.
      if ((mirror?.lastEmittedLive?.queuedInputs?.length ?? 0) === 0) {
        this.clearTimer(id)
        if (mirror !== undefined) {
          mirror.pendingLive = undefined
          mirror.liveDirty = false
        }
        return
      }
      const now = Date.now()
      const cleanup = deriveConversationLive(id, live, now, inboxItems, this.queuedInputsOf(mirror, now))
      this.sendNow(id, cleanup)
      return
    }
    // Defer `deriveConversationLive` per-token allocations while `liveTimer` is already armed and the inbox queue
    // has not changed; `flushPending` derives once from the latest mirror when the 75ms timer fires.
    if (mirror !== undefined && mirror.liveTimer !== undefined) {
      const prevInbox = mirror.lastEmittedInbox
      const inboxUnchanged =
        prevInbox === inboxItems ||
        ((prevInbox?.length ?? 0) === 0 && (inboxItems?.length ?? 0) === 0)
      if (inboxUnchanged) {
        mirror.pendingLive = undefined
        mirror.liveDirty = true
        return
      }
    }
    const now = Date.now()
    const snapshot = deriveConversationLive(
      id,
      live,
      now,
      inboxItems,
      this.queuedInputsOf(mirror, now),
      this.core.activeGenerationOf?.(id),
    )
    const prevEmitted = mirror?.lastEmittedLive
    // Align previous-queue check: uninitialized counts as empty (so first empty queue never falsely bypasses throttle);
    // only actual queue changes bypass the 75ms throttle.
    const queuedChanged = !sameQueuedInputs(prevEmitted?.queuedInputs, snapshot.queuedInputs)
    const modelChanged = !sameGenerationModelIdentity(prevEmitted?.generation, snapshot.generation)
    if (!queuedChanged && !modelChanged && prevEmitted !== undefined && sameConversationLiveContent(prevEmitted, snapshot)) return
    if (queuedChanged || (modelChanged && snapshot.generation?.model !== undefined)) {
      // Immediate priority for queue enqueue/dequeue and first observed generation model: cancel timer and flush synchronously.
      this.clearTimer(id)
      this.sendNow(id, snapshot)
      return
    }
    const m = this.core.mirrorOf(id)
    m.pendingLive = snapshot
    m.liveDirty = false
    if (m.liveTimer !== undefined) return
    const timer = setTimeout(() => {
      m.liveTimer = undefined
      this.flushPending(id)
    }, LIVE_THROTTLE_MS)
    timer.unref?.()
    m.liveTimer = timer
  }

  /** Immediately flush a live frame when a registered `streamSimple` request starts with an observed model.
   * Ensures providers that run tools for long stretches with 0 text/thinking blocks (`pi.live.generation.message === undefined`)
   * still emit `ConversationLive.generation` with `{ taskId, attempt, model }` right away. */
  notifyGenerationModelStarted(id: number): void {
    if (this.core.events.onLiveChanged === undefined) return
    const mirror = this.core.mirrors.get(id)
    if (mirror === undefined) return
    const live = mirror.live
    const activeObserved = this.core.activeGenerationOf?.(id)
    if (activeObserved === undefined) return
    if (live?.run === undefined || live.run.taskId !== activeObserved.taskId) return
    const now = Date.now()
    const snapshot = deriveConversationLive(
      id,
      live,
      now,
      mirror.inbox,
      this.queuedInputsOf(mirror, now),
      activeObserved,
    )
    if (snapshot.generation?.model === undefined) return
    const prevEmitted = mirror.lastEmittedLive
    if (prevEmitted !== undefined && sameConversationLiveContent(prevEmitted, snapshot)) return
    this.sendNow(id, snapshot)
  }

  /** Force terminal flush: emits a synchronous frame from current live mirror (canceling timer and dropping stale pending). */
  flushFinal(conversationId: number): void {
    this.clearTimer(conversationId)
    const mirror = this.core.mirrors.get(conversationId)
    if (mirror !== undefined) {
      mirror.pendingLive = undefined
      mirror.liveDirty = false
    }
    if (this.core.events.onLiveChanged === undefined) return
    const now = Date.now()
    const snapshot = deriveConversationLive(
      conversationId,
      mirror?.live,
      now,
      mirror?.inbox,
      this.queuedInputsOf(mirror, now),
    )
    const prevEmitted = mirror?.lastEmittedLive
    if (
      prevEmitted !== undefined &&
      sameConversationLiveContent(prevEmitted, snapshot) &&
      sameQueuedInputs(prevEmitted.queuedInputs, snapshot.queuedInputs)
    ) {
      return
    }
    const m = this.core.mirrorOf(conversationId)
    m.lastEmittedLive = snapshot
    m.lastEmittedInbox = m.inbox
    this.core.events.onLiveChanged(snapshot)
  }

  /** Clear live throttling timer (idempotent). */
  clearTimer(id: number): void {
    const mirror = this.core.mirrors.get(id)
    const timer = mirror?.liveTimer
    if (timer !== undefined && mirror !== undefined) {
      clearTimeout(timer)
      mirror.liveTimer = undefined
    }
  }

  /** Read-only snapshot of currently queued `steer` inputs in arrival order (excludes `followUp` and `write`). */
  peekQueuedSteers(conversationId: number, now = Date.now()): readonly QueuedTurnSteer[] {
    return peekQueuedTurnSteers(this.core.mirrors.get(conversationId)?.inbox, now)
  }

  /**
   * Register a listener notified when one or more `steer` items arrive or are promoted in `pi.inbox`.
   * If a `steer` item is already queued at subscription time, schedules one microtask notification
   * (guarded against early unsubscribe/consumption) so callers never miss a pre-subscription arrival.
   */
  onSteerAvailable(conversationId: number, listener: () => void): () => void {
    const mirror = this.core.mirrorOf(conversationId)
    mirror.steerListeners.add(listener)
    let active = true
    if (this.peekQueuedSteers(conversationId).length > 0) {
      queueMicrotask(() => {
        if (!active) return
        if (!this.core.mirrors.get(conversationId)?.steerListeners.has(listener)) return
        if (this.peekQueuedSteers(conversationId).length === 0) return
        this.invokeSteerListener(conversationId, listener)
      })
    }
    return () => {
      if (!active) return
      active = false
      this.core.mirrors.get(conversationId)?.steerListeners.delete(listener)
    }
  }

  /** Invoke all active steer arrival listeners for `conversationId`, isolating individual listener failures. */
  notifySteerAvailable(conversationId: number): void {
    const listeners = this.core.mirrors.get(conversationId)?.steerListeners
    if (listeners === undefined || listeners.size === 0) return
    for (const listener of [...listeners]) {
      if (!listeners.has(listener)) continue
      this.invokeSteerListener(conversationId, listener)
    }
  }

  private invokeSteerListener(conversationId: number, listener: () => void): void {
    try {
      listener()
    } catch (error) {
      this.core.reportDiagnostic({
        level: 'warn',
        source: 'tracker_live.steer_listener',
        message: `steer listener failed for conversation ${conversationId}`,
        error,
        conversationId,
      })
    }
  }

  /** Live views for SSE snapshot: only conversations with an active run, streaming generation, or non-empty queue.
   *
   * Derived synchronously from live/inbox mirrors (independent of throttled push cache) so reconnect initial frames
   * restore queued pills and streaming text without resurrecting idle conversations that have nothing to show. */
  listViews(): ConversationLive[] {
    const out: ConversationLive[] = []
    for (const [id, mirror] of this.core.mirrors) {
      const live = mirror.live
      const inboxItems = mirror.inbox
      const hasRun = live?.run !== undefined
      const hasStream =
        live?.generation !== undefined || (live?.tools?.length ?? 0) > 0 || (live?.nestedTools?.length ?? 0) > 0
      if (!hasRun && !hasStream && (inboxItems?.length ?? 0) === 0) continue
      const now = Date.now()
      const snapshot = deriveConversationLive(
        id,
        live,
        now,
        inboxItems,
        this.queuedInputsOf(mirror, now),
        this.core.activeGenerationOf?.(id),
      )
      // On idle conversations, keep only when queued inputs exist (queue-only); never emit empty idle live views.
      if (!hasRun && !hasStream && (snapshot.queuedInputs?.length ?? 0) === 0) continue
      out.push(snapshot)
    }
    return out
  }

  /** Synchronously send one live frame (shared by terminal flushes / queue cleanup) and record the emitted snapshot. */
  private sendNow(id: number, snapshot: ConversationLive): void {
    this.clearTimer(id)
    const mirror = this.core.mirrorOf(id)
    mirror.pendingLive = undefined
    mirror.liveDirty = false
    mirror.lastEmittedLive = snapshot
    mirror.lastEmittedInbox = mirror.inbox
    this.core.events.onLiveChanged?.(snapshot)
  }

  /** Flush pending snapshot inside throttle window (runs on timer expiry or immediate queue change). */
  private flushPending(id: number): void {
    const mirror = this.core.mirrors.get(id)
    if (mirror === undefined) return
    const now = Date.now()
    const snapshot =
      mirror.pendingLive ??
      (mirror.liveDirty
        ? deriveConversationLive(
            id,
            mirror.live,
            now,
            mirror.inbox,
            this.queuedInputsOf(mirror, now),
            this.core.activeGenerationOf?.(id),
          )
        : undefined)
    mirror.pendingLive = undefined
    mirror.liveDirty = false
    if (snapshot === undefined) return
    if (mirror.lastEmittedLive !== undefined && sameConversationLiveContent(mirror.lastEmittedLive, snapshot)) return
    mirror.lastEmittedLive = snapshot
    mirror.lastEmittedInbox = mirror.inbox
    this.core.events.onLiveChanged?.(snapshot)
  }

  /** Reuse derived `QueuedConversationInput[]` while `mirror.inbox` holds the same array reference. */
  private queuedInputsOf(mirror: ConversationMirror | undefined, fallbackCreatedAt: number): QueuedConversationInput[] {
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
