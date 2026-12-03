/**
 * EventHub: event bus with globally persisted seq + snapshot/incremental event streams.
 *
 * Semantics (per design doc §1.2):
 * - seq increases monotonically and is persisted (helmx_seq), never regressing across restarts; publish strictly orders
 *   assemble+redact -> serialize -> persist nextSeq -> advance in-memory watermark -> append to ring -> broadcast;
 *   if any step fails, the watermark never advances and no partial state remains (never creates a bare seq gap without a ring entry);
 * - Each instance generates a random bootId (event epoch): both resume credentials (`afterSeq` + `bootId`) must validate before
 *   allowing short-disconnect resumption (initial `resumed` frame + ring replay + live delta, strictly zero duplicates/drops);
 *   cross-epoch, out-of-range (future) seq, or ring gaps always fall back to full snapshot sync rather than skipping gaps
 *   under false success; the HTTP transport validates the query parameter shape before calling in (malformed -> 400);
 * - Resume ring: stores immutable serialized frames encoded once at publish time (shared by live subscribers and replay so subscribers
 *   cannot tamper with replay data and without duplicating the SQLite event table); bounded by both frame count and bytes
 *   (default 1024 frames / 4 MiB of name+payload bytes, evicting oldest from head); a single frame exceeding the byte budget clears
 *   the ring so no client can resume across it; the transport drains replay at consumer pace (new frames arriving during the drain
 *   count separately toward its slow-consumer budget);
 * - Keeps publish and subscribe names (apps call kernel.events.publish(type, payload));
 * - openStream(sink, resume): transport-neutral stream contract consumed by `@helmx/hub-http`'s SSE adapter—subscribe+buffer
 *   first, then take the synchronous snapshot (or ring+headSeq) and return the handle whose `handshake` is `snapshot`
 *   (HelmxSnapshot with bootId) or `resumed` (HelmxResumedFrame); `goLive()` then releases buffered frames newer than the
 *   handshake watermark and joins the transient live senders; the transport owns framing, headers, keepalive, abort and backpressure;
 * - sseStream(consume): programmatic consumer API (same snapshot-first semantics), returning an unsubscribe handle;
 *   if consumer returns false or throws, that subscription is isolated and cleaned up without affecting others;
 * - Payload boundary validation/assembly lives in event-validation.ts (pure functions); the stream port contract and
 *   frame serialization live in ./event-stream-port.ts (shared with SessionDocEventHub);
 * - Unknown types pass through verbatim as CustomHelmxEvent {type, payload} without masquerading as notifications;
 * - Bounded buffering: exceeding the pending frame cap while buffering flags a slow client and closes the stream explicitly
 *   (client reconnects with snapshot to resync), never dropping frames silently; byte budgets are enforced by the transport sink;
 *   snapshot providers are synchronous, needing no async snapshot system.
 *
 * Implementation split: this module owns `EventHub`; `./session-doc-event-hub.ts` owns the per-tuple
 * `SessionDocEventHub`; shared defaults live in `./constants.ts`. `../events.ts` re-exports both.
 */
import { randomUUID } from 'node:crypto'
import { diffConversationLive } from '@helmx/protocol'
import type {
  ConversationLive,
  ConversationStreamEvent,
  ConversationSummary,
  ConversationTurnContextEvent,
  HelmxEvent,
  HelmxEventFrame,
  HelmxResumedFrame,
  HelmxSnapshot,
  HelmxTransientLiveFrame,
  MaybePromise,
} from '@helmx/protocol'
import { redactJsonValue } from '../../redact.js'
import type { KernelDiagnosticEmitter } from '../diagnostics.js'
import {
  assembleHelmxEvent,
  pruneUndefined,
  validateAndRedactConversationLive,
  validateConversationStreamEvent,
  validateConversationTurnContextEvent,
} from '../event-validation.js'
import {
  eventStreamFrameBytes,
  serializeEventFrame,
  type EventResumeCredentials,
  type EventStreamFrame,
  type EventStreamHandle,
  type EventStreamSink,
} from './event-stream-port.js'
import { MAX_PENDING_EVENTS } from './constants.js'

/**
 * Snapshot provider: omits bootId (injected by the EventHub instance as single source of truth);
 * seq is the provider-side known watermark, resolved via max against the hub's current seq.
 */
export type SnapshotProvider = () => Omit<HelmxSnapshot, 'bootId'>

interface EventSubscription {
  unsubscribe(): void
}

/** Internal buffered subscription shared by `sseStream` and `openStream`: frames buffer until `goLive(watermark)` flushes the newer ones. */
interface BufferedSubscription {
  /** `false` once stopped (unsubscribe, hub.close, overflow or a rejected delivery). */
  isActive(): boolean
  unsubscribe(): void
  goLive(watermark: number): boolean
}

/** Result of a single publish delivery. */
interface EventPublishResult {
  /** Validated and redacted event frame for this publish (already in the resume ring and broadcast). */
  readonly frame: HelmxEventFrame
  /** Internal host listener delivery promise/result (once; undefined if not installed). Callers can await
   * when needed (public emitEvent contract) or fire-and-forget on kernel auto-events (trackers, etc.,
   * where errors per listener are isolated internally and the returned promise never rejects). */
  readonly internal: MaybePromise<void> | undefined
}

/** Stream output frame delivered to programmatic `sseStream` consumers: initial snapshot/resumed control frame or incremental {seq, event}. */
export type SseFrame = HelmxSnapshot | HelmxEventFrame

/** Resume ring entry: immutable serialized frame encoded at publish time (prevents subscriber mutation of replay data). */
interface RingEntry {
  seq: number
  frame: EventStreamFrame
}

/** Event dispatched internally to plugin host listeners (`HelmxEvent` plus transient `conversation.live`, `conversation.stream`, and `conversation.turn_context`). */
export type HostDispatchedEvent =
  | HelmxEvent
  | { type: 'conversation.live'; live: ConversationLive }
  | ConversationStreamEvent
  | ConversationTurnContextEvent

/** Internal host event dispatcher installed by `KernelRuntime`. */
type HostEventDispatcher = (event: HostDispatchedEvent) => MaybePromise<void>

/** Default resume ring capacity: 1024 frames / 4 MiB bytes (evicts oldest entries from head when exceeded). */
const DEFAULT_RING_MAX_FRAMES = 1024
const DEFAULT_RING_MAX_BYTES = 4 * 1024 * 1024

function isActiveLiveView(live: ConversationLive): boolean {
  return (
    live.text !== '' ||
    (live.thinking !== undefined && live.thinking !== '') ||
    live.tools.length > 0 ||
    live.generation !== undefined ||
    (live.queuedInputs?.length ?? 0) > 0
  )
}

function extractEventConversationId(event: HelmxEvent): number | undefined {
  if ('conversationId' in event && typeof event.conversationId === 'number') return event.conversationId
  if ('conversation' in event && event.conversation !== null && typeof event.conversation === 'object') {
    const id = (event.conversation as { id?: unknown }).id
    if (typeof id === 'number') return id
  }
  if ('ask' in event && event.ask !== null && typeof event.ask === 'object') {
    const id = (event.ask as { conversationId?: unknown }).conversationId
    if (typeof id === 'number') return id
  }
  return undefined
}

export class EventHub {
  private seqValue: number
  /** Event epoch identifier (generated randomly per instance): one of the two resume credentials; seq is contiguous only within the same epoch. */
  readonly bootId: string
  /** Resume ring (contiguous seq range evicted from head; cleared if a single frame exceeds budget so nobody resumes across it). */
  private readonly ring: RingEntry[] = []
  private ringBytes = 0
  private readonly ringMaxFrames: number
  private readonly ringMaxBytes: number
  private readonly subscribers = new Set<(frame: HelmxEventFrame, bytes: EventStreamFrame) => void>()
  /** Connected live-stream transient senders (`EventStreamHandle.goLive` joiners; excluded from durable `subscribers` / `seq` / `ring`). */
  private readonly transientStreamSenders = new Set<(frame: EventStreamFrame) => void>()
  /** Programmatic transient `conversation.live` listeners (never consume durable `seq`). */
  private readonly transientListeners = new Set<(frame: HelmxTransientLiveFrame) => void>()
  /** Latest active live views per conversation (reconciled into `HelmxResumedFrame.conversationLives`). */
  private readonly latestLives = new Map<number, ConversationLive>()
  /** Exact redacted+stamped live snapshot last broadcast to SSE streams (baseline for `conversation.live.delta`). */
  private readonly latestLiveDeltaBase = new Map<number, ConversationLive>()
  /** Monotonic per-conversation live revision counter for delta continuity validation. */
  private readonly liveRevs = new Map<number, number>()
  /** Internal host event dispatcher (installed by runtime; invoked once per publish as the single dispatch boundary). */
  private hostDispatcher: HostEventDispatcher | undefined
  private readonly snapshot: SnapshotProvider
  private readonly persistSeq: (seq: number) => void
  private readonly emitDiagnostic: KernelDiagnosticEmitter | undefined
  private readonly streamClosers = new Set<() => void>()
  /** redact(text) -> redacted text (secret plaintext -> marker; reused recursively by redactJsonValue). */
  redact: (text: string) => string = (t) => t

  set redactFn(fn: (text: string) => string) {
    this.redact = fn
  }

  constructor(options: {
    initialSeq: number
    snapshot: SnapshotProvider
    persistSeq?: (seq: number) => void
    /** Optional structured diagnostic emitter for isolated subscriber/stream callback errors. */
    emitDiagnostic?: KernelDiagnosticEmitter
    /** Event epoch ID (random UUID by default; injectable in tests). */
    bootId?: string
    /** Resume ring frame capacity; defaults to 1024 (tunable in tests to verify eviction). */
    ringMaxFrames?: number
    /** Resume ring byte capacity; defaults to 4 MiB (tunable in tests to verify eviction). */
    ringMaxBytes?: number
  }) {
    this.seqValue = options.initialSeq
    this.bootId = options.bootId ?? randomUUID()
    this.snapshot = options.snapshot
    this.persistSeq = options.persistSeq ?? (() => {})
    this.emitDiagnostic = options.emitDiagnostic
    this.ringMaxFrames = options.ringMaxFrames ?? DEFAULT_RING_MAX_FRAMES
    this.ringMaxBytes = options.ringMaxBytes ?? DEFAULT_RING_MAX_BYTES
  }

  get seq(): number {
    return this.seqValue
  }

  /** Number of currently active subscribers (for diagnostics and tests). */
  get subscriberCount(): number {
    return this.subscribers.size
  }

  /** Clear all subscriptions (called on kernel.close to eliminate subscriber leaks). */
  close(): void {
    for (const stop of [...this.streamClosers]) stop()
    this.subscribers.clear()
    this.transientStreamSenders.clear()
    this.transientListeners.clear()
    this.latestLives.clear()
    this.latestLiveDeltaBase.clear()
    this.liveRevs.clear()
    this.hostDispatcher = undefined
  }

  /**
   * Install the internal host event dispatcher (single dispatch boundary for ctx.host.onEvent listeners):
   * invoked exactly once after SSE broadcast per publish with the validated+redacted HelmxEvent envelope
   * (matching protocol onEvent contract). Must return synchronously (may return a promise) and never throw
   * (listener errors are isolated internally), avoiding false errors after broadcast has already succeeded.
   */
  setHostDispatcher(dispatch: HostEventDispatcher): void {
    this.hostDispatcher = dispatch
  }

  /**
   * Publish an event (strict ordering: assemble+redact -> serialize -> persist -> advance memory -> ring -> broadcast
   * -> internal host dispatch). Failures in buildEvent/persistSeq throw without advancing the watermark, appending to
   * the ring, or broadcasting—persistence errors never leave a bare seq gap (otherwise the next successful publish would
   * create a gap in the ring and break resume). Each frame is serialized once (immutable bytes), shared by ring replay and all subscribers.
   *
   * Returns the emitted frame and internal host listener dispatch (exactly once): callers needing to await async internal listeners
   * (public emitEvent) await `internal`; kernel auto-events (trackers, etc.) ignore the return value (fire-and-forget) so synchronous
   * observation paths (e.g., SDK callbacks) are never blocked.
   */
  publish(
    type: string,
    payload: unknown,
    options?: { internalPayload?: unknown },
  ): EventPublishResult {
    const nextSeq = this.seqValue + 1
    const event = this.buildEvent(type, payload)
    const internalEvent =
      options?.internalPayload !== undefined ? this.buildEvent(type, options.internalPayload) : event
    const frame: HelmxEventFrame = { seq: nextSeq, event }
    // V8 cannot freeze non-empty TypedArray views; immutability is guaranteed structurally: the ring only retains these isolated
    // serialized bytes (never sharing mutable event object graphs with subscribers), and all internal consumers (ring replay /
    // sink delivery) treat them as read-only.
    const bytes = serializeEventFrame(String(event.type), frame)
    this.persistSeq(nextSeq)
    this.seqValue = nextSeq
    this.pushRing(nextSeq, bytes)
    this.reconcileLatestLivesOnDurableEvent(event)
    const conversationId = extractEventConversationId(event)
    for (const deliver of [...this.subscribers]) {
      try {
        deliver(frame, bytes)
      } catch (error) {
        // Isolate errors from individual subscriber callbacks (cleanup is handled per-subscriber) without impacting others.
        this.emitDiagnostic?.({
          level: 'error',
          source: 'events.subscriber',
          message: `Event subscriber failed while handling ${event.type}`,
          error,
          ...(conversationId !== undefined ? { conversationId } : {}),
        })
      }
    }
    return { frame, internal: this.hostDispatcher?.(internalEvent) }
  }

  /**
   * Validate and redact an event and deliver it exclusively to the internal host
   * dispatcher (`ctx.host.onEvent`), without advancing `seq`, persisting, appending
   * to the replay ring, or broadcasting to SSE subscribers.
   */
  dispatchInternalOnly(type: string, payload: unknown): MaybePromise<void> | undefined {
    const event = this.buildEvent(type, payload)
    return this.hostDispatcher?.(event)
  }

  /**
   * Dispatch an in-process content-free `conversation.stream` event exclusively to
   * `ctx.host.onEvent` listeners without advancing `seq`, persisting, entering the replay
   * ring, or broadcasting to any SSE stream.
   */
  dispatchTransientStream(event: ConversationStreamEvent): MaybePromise<void> | undefined {
    const validated = validateConversationStreamEvent(event)
    return this.hostDispatcher?.(validated)
  }

  /**
   * Dispatch an in-process content-free `conversation.turn_context` event exclusively to
   * `ctx.host.onEvent` listeners without advancing `seq`, persisting, entering the replay
   * ring, or broadcasting to any SSE stream.
   */
  dispatchTransientTurnContext(event: ConversationTurnContextEvent): MaybePromise<void> | undefined {
    const validated = validateConversationTurnContextEvent(event)
    return this.hostDispatcher?.(validated)
  }

  /**
   * Publish a transient `conversation.live` frame without touching `seqValue`, `persistSeq`,
   * or the durable replay ring buffer. Validates and redacts the live view, updates
   * `latestLives` for `resumed` reconciliation, broadcasts `event: conversation.live`
   * directly to connected `/api/events` SSE clients, and dispatches `{ type: 'conversation.live', live }`
   * synchronously to the internal host dispatcher (`ctx.host.onEvent`).
   */
  publishTransientLive(live: ConversationLive): MaybePromise<void> | undefined {
    const validated = validateAndRedactConversationLive(live, (t) => this.redact(t))
    const nextRev = (this.liveRevs.get(validated.conversationId) ?? 0) + 1
    this.liveRevs.set(validated.conversationId, nextRev)
    const stamped: ConversationLive = { ...validated, rev: nextRev }
    let bytes: EventStreamFrame | undefined
    if (this.transientStreamSenders.size > 0) {
      const prevBase = this.latestLiveDeltaBase.get(stamped.conversationId)
      if (prevBase !== undefined && prevBase.rev !== undefined) {
        bytes = serializeEventFrame('conversation.live.delta', {
          delta: diffConversationLive(prevBase, stamped, prevBase.rev, nextRev),
        })
      } else {
        bytes = serializeEventFrame('conversation.live', { live: stamped } satisfies HelmxTransientLiveFrame)
      }
    }
    if (isActiveLiveView(stamped)) {
      this.latestLives.set(stamped.conversationId, stamped)
      this.latestLiveDeltaBase.set(stamped.conversationId, stamped)
    } else {
      this.latestLives.delete(stamped.conversationId)
      this.latestLiveDeltaBase.delete(stamped.conversationId)
    }
    if (bytes !== undefined) {
      for (const send of [...this.transientStreamSenders]) {
        try {
          send(bytes)
        } catch (error) {
          // isolate broken stream sender (stream cleanup already ran on shutdown)
          this.emitDiagnostic?.({
            level: 'error',
            source: 'events.transient_stream',
            message: 'Transient live stream sender failed while handling conversation.live',
            error,
            conversationId: validated.conversationId,
          })
        }
      }
    }
    if (this.transientListeners.size > 0) {
      const listenerFrame = { live: validated } satisfies HelmxTransientLiveFrame
      for (const listen of [...this.transientListeners]) {
        try {
          listen(listenerFrame)
        } catch (error) {
          // isolate broken programmatic listener
          this.emitDiagnostic?.({
            level: 'error',
            source: 'events.transient_listener',
            message: 'Transient live listener failed while handling conversation.live',
            error,
            conversationId: validated.conversationId,
          })
        }
      }
    }
    return this.hostDispatcher?.({ type: 'conversation.live', live: validated })
  }

  /** Subscribe to transient `conversation.live` frames (test / in-process consumption). */
  subscribeTransientLive(listener: (frame: HelmxTransientLiveFrame) => void): () => void {
    this.transientListeners.add(listener)
    return () => {
      this.transientListeners.delete(listener)
    }
  }

  private reconcileLatestLivesOnDurableEvent(event: HelmxEvent): void {
    if (event.type === 'conversation.upsert' && 'conversation' in event) {
      const conv = event.conversation as ConversationSummary
      if (conv.status !== 'working' && conv.status !== 'blocked') {
        // Clients clear/rewrite their local live slot on terminal upsert, so drop the delta baseline
        // to force the next publishTransientLive to emit a self-contained full `conversation.live` frame.
        this.latestLiveDeltaBase.delete(conv.id)
        const existing = this.latestLives.get(conv.id)
        if (existing !== undefined) {
          if ((existing.queuedInputs?.length ?? 0) > 0) {
            this.latestLives.set(conv.id, {
              conversationId: existing.conversationId,
              text: '',
              tools: [],
              queuedInputs: existing.queuedInputs,
              updatedAt: existing.updatedAt,
            })
          } else {
            this.latestLives.delete(conv.id)
          }
        }
      }
    } else if (event.type === 'conversation.deleted' && 'conversationId' in event) {
      const id = (event as { conversationId: number }).conversationId
      this.latestLives.delete(id)
      this.latestLiveDeltaBase.delete(id)
      this.liveRevs.delete(id)
    }
  }

  /** Append to ring: if non-contiguous (defensive guard against any bare seq gap), drop stale segments and rebuild
   * from this frame; evict oldest entries from head when exceeding frame/byte limits; clear the ring if a single frame exceeds
   * the byte budget so no client can resume across it (better to fall back to snapshot than silently skip gaps). */
  private pushRing(seq: number, frame: EventStreamFrame): void {
    const last = this.ring[this.ring.length - 1]
    if (last !== undefined && last.seq + 1 !== seq) {
      this.ring.length = 0
      this.ringBytes = 0
    }
    const bytes = eventStreamFrameBytes(frame)
    if (bytes > this.ringMaxBytes) {
      this.ring.length = 0
      this.ringBytes = 0
      return
    }
    this.ring.push({ seq, frame })
    this.ringBytes += bytes
    while (this.ring.length > this.ringMaxFrames || this.ringBytes > this.ringMaxBytes) {
      const evicted = this.ring.shift()
      if (evicted === undefined) break
      this.ringBytes -= eventStreamFrameBytes(evicted.frame)
    }
  }

  /** Return the current snapshot (reused by HTTP GET and SSE initial frame) after pruning undefineds and applying
   * recursive redaction, injecting this instance's bootId as the single source of truth for the event epoch. */
  currentSnapshot(): HelmxSnapshot {
    const snap = this.snapshot()
    const redacted = redactJsonValue(pruneUndefined(snap, new WeakSet()), (t) => this.redact(t)) as HelmxSnapshot
    // Align snapshot conversationLives with the active SSE delta baseline (carrying exact `rev`) so newly
    // connecting clients seamlessly consume subsequent shared `conversation.live.delta` frames.
    if (this.latestLiveDeltaBase.size > 0) {
      const aligned: ConversationLive[] = []
      const seen = new Set<number>()
      for (const item of redacted.conversationLives ?? []) {
        const base = this.latestLiveDeltaBase.get(item.conversationId)
        aligned.push(base !== undefined ? base : item)
        seen.add(item.conversationId)
      }
      for (const [conversationId, base] of this.latestLiveDeltaBase) {
        if (!seen.has(conversationId)) aligned.push(base)
      }
      redacted.conversationLives = aligned
    }
    return { ...redacted, seq: Math.max(snap.seq, this.seqValue), bootId: this.bootId, serverTime: Date.now() }
  }

  /** Subscribe to incremental frames; returns an unsubscribe function (HTTP layer consumes response(); this entrypoint serves programmatic callers and tests). */
  subscribe(listener: (frame: HelmxEventFrame) => void): () => void {
    this.subscribers.add(listener)
    return () => {
      this.subscribers.delete(listener)
    }
  }

  /**
   * Programmatic stream: registers a buffered subscription first, then captures a snapshot; after emitting the snapshot,
   * flushes buffered frames with seq > snapshot.seq. Unsubscribes cleanly before finishing/rethrowing if the consumer returns
   * false/throws or if snapshot fails, preventing subscriber leaks.
   */
  sseStream(consume: (frame: SseFrame) => boolean | void): EventSubscription {
    const subscription = this.openBufferedSubscription((frame) => consume(frame) !== false)
    let snap: HelmxSnapshot
    try {
      snap = this.currentSnapshot()
    } catch (error) {
      subscription.unsubscribe()
      throw error
    }
    try {
      if (consume(snap) === false) {
        subscription.unsubscribe()
        return { unsubscribe: subscription.unsubscribe }
      }
    } catch (error) {
      this.emitDiagnostic?.({
        level: 'error',
        source: 'events.stream_consumer',
        message: 'Event stream consumer failed while handling snapshot',
        error,
      })
      subscription.unsubscribe()
      return { unsubscribe: subscription.unsubscribe }
    }
    subscription.goLive(snap.seq)
    return { unsubscribe: subscription.unsubscribe }
  }

  /**
   * Open one live event stream for a transport sink (SSE framing, headers, keepalive, abort and byte budgets belong to
   * `@helmx/hub-http`). Synchronous and atomic: subscribes (buffering) first, then samples the resume range or the
   * snapshot within the same window, so frames published in between are neither lost nor duplicated. The returned
   * handle carries the handshake (`snapshot`, or `resumed` plus ring replay when the credentials are eligible) and
   * `goLive()`, which flushes buffered frames newer than the handshake watermark and joins the transient live senders.
   * Snapshot provider failures throw synchronously after unsubscribing (no leaked subscription); the transport maps
   * them to its error response. Cross-epoch, future seq or ring gaps fall back to a full snapshot instead of a false `resumed`.
   */
  openStream(sink: EventStreamSink, resume?: EventResumeCredentials): EventStreamHandle {
    const subscription = this.openBufferedSubscription((_frame, bytes) => sink.send(bytes), () => sink.close())
    try {
      if (resume !== undefined && this.canResume(resume)) {
        // Resume: sample headSeq + ring slice (subscription is already live so subsequent publishes buffer or deliver directly without a gap).
        const headSeq = this.seqValue
        const resumedFrame: HelmxResumedFrame = {
          bootId: this.bootId,
          seq: resume.afterSeq,
          headSeq,
          conversationLives: [...this.latestLives.values()],
          serverTime: Date.now(),
        }
        return this.liveStream(
          subscription,
          sink,
          [serializeEventFrame('resumed', resumedFrame)],
          this.ring.filter((entry) => entry.seq > resume.afterSeq).map((entry) => entry.frame),
          headSeq,
        )
      }
      const snap = this.currentSnapshot()
      return this.liveStream(subscription, sink, [serializeEventFrame('snapshot', snap)], [], snap.seq)
    } catch (error) {
      // Snapshot providers throw synchronously: unsubscribe and close the sink before the error reaches the transport.
      subscription.unsubscribe()
      throw error
    }
  }

  /**
   * Wrap a live buffered subscription as the transport-facing handle. Per-handle state is explicit: `goLive` releases
   * buffered frames then attaches exactly one transient sender (a second call is a no-op returning `true`); once the
   * handle closed — explicitly, through the transport, because the sink rejected a frame, or because its subscription
   * was stopped underneath (e.g. `hub.close()`) — `goLive` returns `false` and nothing is re-attached. Transient
   * `conversation.live*` frames flow only after the handshake (the snapshot carries the live baseline).
   */
  private liveStream(
    subscription: BufferedSubscription,
    sink: EventStreamSink,
    handshake: readonly EventStreamFrame[],
    replay: readonly EventStreamFrame[],
    liveSeq: number,
  ): EventStreamHandle {
    let transient: ((frame: EventStreamFrame) => void) | undefined
    let closed = false
    let live = false
    const close = (): void => {
      if (closed) return
      closed = true
      if (transient !== undefined) {
        this.transientStreamSenders.delete(transient)
        transient = undefined
      }
      subscription.unsubscribe()
    }
    const sendTransient = (frame: EventStreamFrame): void => {
      if (!sink.send(frame)) close()
    }
    return {
      handshake,
      replay,
      goLive: (): boolean => {
        if (closed) return false
        // The subscription may have been stopped underneath the handle (hub.close / overflow) by a sink that did not
        // call back into close(): treat the handle as closed rather than reporting a live stream.
        if (!subscription.isActive() || !subscription.goLive(liveSeq)) {
          close()
          return false
        }
        if (live) return true
        live = true
        transient = sendTransient
        this.transientStreamSenders.add(transient)
        return true
      },
      close,
    }
  }

  /** Eligibility for resumption: same epoch, not beyond headSeq, and when (afterSeq, headSeq] is non-empty, the ring must cover
   * the interval contiguously (first frame <= afterSeq+1, last frame === headSeq, consecutive +1 steps; linear scan is cheap over
   * <=1024 frames). Otherwise fall back to snapshot—a missing tail frame would leave the client stuck behind headSeq indefinitely
   * while keepalives keep the idle watchdog happy, so never issue a false `resumed`. Equal afterSeq == headSeq resumes with zero
   * replay frames, still requiring matching bootId. */
  private canResume(resume: EventResumeCredentials): boolean {
    if (resume.bootId !== this.bootId) return false
    const headSeq = this.seqValue
    if (resume.afterSeq > headSeq) return false
    if (resume.afterSeq === headSeq) return true
    if (this.ring.length === 0) return false
    if (this.ring[0]!.seq > resume.afterSeq + 1) return false
    if (this.ring[this.ring.length - 1]!.seq !== headSeq) return false
    for (let i = 1; i < this.ring.length; i++) {
      if (this.ring[i]!.seq !== this.ring[i - 1]!.seq + 1) return false
    }
    return true
  }

  /**
   * Open an internal buffered subscription: buffers frames first (pairing frames with pre-serialized bytes to avoid re-encoding
   * on flush), then goLive(watermark) flushes newer buffered frames and switches to live delivery. If onFrame returns false
   * (write failure / overflow / consumer stop) or throws, unsubscribes immediately and invokes onStop.
   */
  private openBufferedSubscription(
    onFrame: (frame: HelmxEventFrame, bytes: EventStreamFrame) => boolean,
    onStop?: () => void,
  ): BufferedSubscription {
    let buffer: Array<{ seq: number; frame: HelmxEventFrame; bytes: EventStreamFrame }> = []
    let live = false
    let done = false
    const stop = (): void => {
      if (done) return
      done = true
      this.subscribers.delete(push)
      this.streamClosers.delete(stop)
      onStop?.()
    }
    const deliver = (frame: HelmxEventFrame, bytes: EventStreamFrame): void => {
      let ok = false
      try {
        ok = onFrame(frame, bytes)
      } catch (error) {
        const conversationId = extractEventConversationId(frame.event)
        this.emitDiagnostic?.({
          level: 'error',
          source: 'events.stream_consumer',
          message: `Event stream consumer failed while handling ${frame.event.type}`,
          error,
          ...(conversationId !== undefined ? { conversationId } : {}),
        })
        ok = false
      }
      if (!ok) stop()
    }
    const push = (frame: HelmxEventFrame, bytes: EventStreamFrame): void => {
      if (done) return
      if (!live) {
        if (buffer.length >= MAX_PENDING_EVENTS) {
          // Overflow while buffering during subscription setup (only possible if snapshot provider bursts synchronously): close explicitly.
          stop()
          return
        }
        buffer.push({ seq: frame.seq, frame, bytes })
        return
      }
      deliver(frame, bytes)
    }
    this.subscribers.add(push)
    this.streamClosers.add(stop)
    return {
      isActive: (): boolean => !done,
      unsubscribe: stop,
      goLive(watermark: number): boolean {
        if (done) return false
        live = true
        for (const item of buffer) {
          if (item.seq <= watermark) continue
          deliver(item.frame, item.bytes)
          if (done) return false
        }
        buffer = []
        return true
      },
    }
  }

  /** Assemble + validate + redact (delegates to pure helpers in event-validation.ts with instance redactor). */
  private buildEvent(type: string, payload: unknown): HelmxEvent {
    return assembleHelmxEvent(type, payload, (t) => this.redact(t))
  }
}
