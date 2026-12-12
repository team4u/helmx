import { randomUUID } from 'node:crypto'
import {
  diffConversationLive, redactJsonValue,
  type ConversationLive, type ConversationStreamEvent, type ConversationTurnContextEvent,
  type HelmxEvent, type HelmxEventFrame, type HelmxResumedFrame, type HelmxSnapshot,
  type HelmxTransientLiveFrame, type MaybePromise,
} from '@helmx/protocol'
import type { KernelDiagnosticEmitter } from '../diagnostics.js'
import {
  assembleHelmxEvent, validateAndRedactConversationLive,
  validateConversationStreamEvent, validateConversationTurnContextEvent,
} from '../event-validation.js'
import { bufferedDelivery } from './buffered-delivery.js'
import {
  eventStreamFrameBytes, serializeEventFrame,
  type EventResumeCredentials, type EventStreamFrame, type EventStreamHandle, type EventStreamSink,
} from './event-stream-port.js'

export type SnapshotProvider = () => Omit<HelmxSnapshot, 'bootId'>
export type SseFrame = HelmxSnapshot | HelmxEventFrame
export type HostDispatchedEvent =
  | HelmxEvent
  | { type: 'conversation.live'; live: ConversationLive }
  | ConversationStreamEvent
  | ConversationTurnContextEvent

type HostEventDispatcher = (event: HostDispatchedEvent) => MaybePromise<void>
type Subscriber = (frame: HelmxEventFrame, bytes: EventStreamFrame) => void
interface EventPublishResult {
  readonly frame: HelmxEventFrame
  readonly internal: MaybePromise<void> | undefined
}

/** Numeric member of a shared event object; `undefined` when absent or corrupted by a subscriber. */
function numberOf(owner: unknown, member: string): number | undefined {
  const value = owner !== null && typeof owner === 'object' ? (owner as Record<string, unknown>)[member] : undefined
  return typeof value === 'number' ? value : undefined
}

/** Conversation a subscriber or stream diagnostic belongs to; read before broadcasting whenever possible. */
function conversationOf(event: HelmxEvent): number | undefined {
  if ('conversationId' in event) return numberOf(event, 'conversationId')
  if ('conversation' in event) return numberOf(event.conversation, 'id')
  return 'ask' in event ? numberOf(event.ask, 'conversationId') : undefined
}

export class EventHub {
  readonly bootId: string
  private readonly options
  private seqValue: number
  private readonly ring: Array<{ seq: number; frame: EventStreamFrame }> = []
  private ringBytes = 0
  private readonly subscribers = new Set<Subscriber>()
  private readonly streamClosers = new Set<() => void>()
  private readonly transientStreamSenders = new Set<(frame: EventStreamFrame) => void>()
  private readonly transientListeners = new Set<(frame: HelmxTransientLiveFrame) => void>()
  // Queue-only views survive settlement for resume. The snapshot orders extra views by delta activation.
  private readonly latestLives = new Map<number, ConversationLive>()
  private readonly deltaIds = new Set<number>()
  private readonly liveRevs = new Map<number, number>()
  private hostDispatcher?: HostEventDispatcher
  redact: (text: string) => string = (t) => t

  constructor(options: {
    initialSeq: number
    snapshot: SnapshotProvider
    persistSeq?: (seq: number) => void
    emitDiagnostic?: KernelDiagnosticEmitter
    bootId?: string
    ringMaxFrames?: number
    ringMaxBytes?: number
  }) {
    const { snapshot, persistSeq, emitDiagnostic, ringMaxFrames, ringMaxBytes } = options
    this.options = { snapshot, persistSeq, emitDiagnostic, ringMaxFrames, ringMaxBytes }
    this.seqValue = options.initialSeq
    this.bootId = options.bootId ?? randomUUID()
  }

  get seq(): number {
    return this.seqValue
  }

  get subscriberCount(): number {
    return this.subscribers.size
  }

  set redactFn(fn: (text: string) => string) {
    this.redact = fn
  }

  setHostDispatcher(dispatch: HostEventDispatcher): void {
    this.hostDispatcher = dispatch
  }

  close(): void {
    for (const stop of [...this.streamClosers]) stop()
    this.subscribers.clear()
    this.transientStreamSenders.clear()
    this.transientListeners.clear()
    this.latestLives.clear()
    this.deltaIds.clear()
    this.liveRevs.clear()
    this.hostDispatcher = undefined
  }

  private report(source: string, message: string, error: unknown, conversationId?: number): void {
    this.options.emitDiagnostic?.({
      level: 'error', source, message, error,
      ...(conversationId === undefined ? {} : { conversationId }),
    })
  }

  publish(type: string, payload: unknown, options?: { internalPayload?: unknown }): EventPublishResult {
    const seq = this.seqValue + 1
    const event = assembleHelmxEvent(type, payload, (t) => this.redact(t))
    const internal = options?.internalPayload === undefined
      ? event
      : assembleHelmxEvent(type, options.internalPayload, (t) => this.redact(t))
    const frame = { seq, event }
    // Serialize once before persistence. Neither failure may leave a gap in the replay ring.
    const bytes = serializeEventFrame(event.type, frame)
    this.options.persistSeq?.(seq)
    this.seqValue = seq
    this.pushRing(seq, bytes)
    this.reconcileLive(event)
    // Read the id before broadcasting: subscribers receive the shared event object and may mutate it.
    const conversationId = conversationOf(event)
    for (const deliver of [...this.subscribers]) {
      try {
        deliver(frame, bytes)
      } catch (error) {
        this.report('events.subscriber', `Event subscriber failed while handling ${event.type}`, error, conversationId)
      }
    }
    return { frame, internal: this.hostDispatcher?.(internal) }
  }

  dispatchInternalOnly(type: string, payload: unknown): MaybePromise<void> | undefined {
    const event = assembleHelmxEvent(type, payload, (t) => this.redact(t))
    return this.hostDispatcher?.(event)
  }

  dispatchTransientStream(event: ConversationStreamEvent): MaybePromise<void> | undefined {
    const validated = validateConversationStreamEvent(event)
    return this.hostDispatcher?.(validated)
  }

  dispatchTransientTurnContext(event: ConversationTurnContextEvent): MaybePromise<void> | undefined {
    const validated = validateConversationTurnContextEvent(event)
    return this.hostDispatcher?.(validated)
  }

  publishTransientLive(live: ConversationLive): MaybePromise<void> | undefined {
    const validated = validateAndRedactConversationLive(live, (t) => this.redact(t))
    const { conversationId: id, text, thinking, tools, generation, queuedInputs } = validated
    const rev = (this.liveRevs.get(id) ?? 0) + 1
    this.liveRevs.set(id, rev)
    const stamped = { ...validated, rev }
    const base = this.latestLives.get(id)
    let bytes: EventStreamFrame | undefined
    if (this.transientStreamSenders.size) {
      bytes = base?.rev === undefined
        ? serializeEventFrame('conversation.live', { live: stamped })
        : serializeEventFrame('conversation.live.delta', { delta: diffConversationLive(base, stamped, base.rev, rev) })
    }
    if (text || thinking || tools.length || generation !== undefined || queuedInputs?.length) {
      this.latestLives.set(id, stamped)
      this.deltaIds.add(id)
    } else {
      this.latestLives.delete(id)
      this.deltaIds.delete(id)
    }
    if (bytes) {
      for (const send of [...this.transientStreamSenders]) {
        // An earlier sender in this same broadcast may have closed this stream already.
        if (!this.transientStreamSenders.has(send)) continue
        try {
          send(bytes)
        } catch (error) {
          this.report('events.transient_stream', 'Transient live stream sender failed while handling conversation.live', error, id)
        }
      }
    }
    const frame = { live: validated }
    for (const listen of [...this.transientListeners]) {
      try {
        listen(frame)
      } catch (error) {
        this.report('events.transient_listener', 'Transient live listener failed while handling conversation.live', error, id)
      }
    }
    return this.hostDispatcher?.({ type: 'conversation.live', live: validated })
  }

  subscribeTransientLive(listener: (frame: HelmxTransientLiveFrame) => void): () => void {
    this.transientListeners.add(listener)
    return () => { this.transientListeners.delete(listener) }
  }

  private reconcileLive(event: HelmxEvent): void {
    if (event.type === 'conversation.deleted' && 'conversationId' in event) {
      this.latestLives.delete(event.conversationId)
      this.deltaIds.delete(event.conversationId)
      this.liveRevs.delete(event.conversationId)
    }
    if (event.type !== 'conversation.upsert' || !('conversation' in event)) return
    const { id, status } = event.conversation
    if (status === 'working' || status === 'blocked') return
    this.deltaIds.delete(id)
    const live = this.latestLives.get(id)
    if (live?.queuedInputs?.length) {
      this.latestLives.set(id, { conversationId: id, text: '', tools: [], queuedInputs: live.queuedInputs, updatedAt: live.updatedAt })
    } else this.latestLives.delete(id)
  }

  private pushRing(seq: number, frame: EventStreamFrame): void {
    const { ringMaxFrames = 1024, ringMaxBytes = 4 * 1024 * 1024 } = this.options
    const size = eventStreamFrameBytes(frame)
    if (size > ringMaxBytes || (this.ring.length && this.ring.at(-1)!.seq !== seq - 1)) {
      this.ring.length = 0
      this.ringBytes = 0
      if (size > ringMaxBytes) return
    }
    this.ring.push({ seq, frame })
    this.ringBytes += size
    while (this.ring.length && (this.ring.length > ringMaxFrames || this.ringBytes > ringMaxBytes)) {
      this.ringBytes -= eventStreamFrameBytes(this.ring.shift()!.frame)
    }
  }

  private canResume({ bootId, afterSeq }: EventResumeCredentials): boolean {
    if (bootId !== this.bootId || afterSeq > this.seq) return false
    if (afterSeq === this.seq) return true
    // Check every position against the head, including the tail, before promising a gapless replay.
    const beforeRing = this.seq - this.ring.length
    return afterSeq >= beforeRing && this.ring.every((entry, i) => entry.seq === beforeRing + i + 1)
  }

  currentSnapshot(): HelmxSnapshot {
    const snap = this.options.snapshot()
    const result = redactJsonValue(snap, (t) => this.redact(t), { stripUndefined: 'object-proto-only' }) as HelmxSnapshot
    if (this.deltaIds.size) {
      const missing = new Set(this.deltaIds)
      result.conversationLives = (result.conversationLives ?? []).map((item) => {
        missing.delete(item.conversationId)
        return this.deltaIds.has(item.conversationId) ? this.latestLives.get(item.conversationId)! : item
      })
      for (const id of missing) result.conversationLives.push(this.latestLives.get(id)!)
    }
    return { ...result, seq: Math.max(snap.seq, this.seq), bootId: this.bootId, serverTime: Date.now() }
  }

  subscribe(listener: (frame: HelmxEventFrame) => void): () => void {
    this.subscribers.add(listener)
    return () => { this.subscribers.delete(listener) }
  }

  private buffered(send: (frame: HelmxEventFrame, bytes: EventStreamFrame) => boolean, sink?: EventStreamSink) {
    const transient = (frame: EventStreamFrame) => {
      try {
        if (sink && !sink.send(frame)) stream.close()
      } catch (error) {
        stream.close()
        throw error
      }
    }
    const push: Subscriber = (frame, bytes) => stream.push(frame.seq, { frame, bytes })
    const stream = bufferedDelivery<{ frame: HelmxEventFrame; bytes: EventStreamFrame }>(
      ({ frame, bytes }) => send(frame, bytes),
      () => {
        this.subscribers.delete(push)
        this.streamClosers.delete(stream.close)
        this.transientStreamSenders.delete(transient)
        sink?.close()
      },
      (error, { frame: { event } }) => this.report('events.stream_consumer',
        `Event stream consumer failed while handling ${event.type}`, error, conversationOf(event)),
      () => { if (sink) this.transientStreamSenders.add(transient) },
    )
    this.subscribers.add(push)
    this.streamClosers.add(stream.close)
    return stream
  }

  sseStream(consume: (frame: SseFrame) => boolean | void): { unsubscribe(): void } {
    const stream = this.buffered((frame) => consume(frame) !== false)
    const snap = stream.sample(() => this.currentSnapshot())
    try {
      if (consume(snap) === false) stream.close()
    } catch (error) {
      this.report('events.stream_consumer', 'Event stream consumer failed while handling snapshot', error)
      stream.close()
    }
    stream.goLive([snap.seq])
    return { unsubscribe: stream.close }
  }

  openStream(sink: EventStreamSink, resume?: EventResumeCredentials): EventStreamHandle {
    const stream = this.buffered((_, bytes) => sink.send(bytes), sink)
    return stream.sample(() => {
      if (!resume || !this.canResume(resume)) {
        const snap = this.currentSnapshot()
        const handshake = [serializeEventFrame('snapshot', snap)]
        return { handshake, replay: [], goLive: () => stream.goLive([snap.seq]), close: stream.close }
      }
      const headSeq = this.seq
      const resumed: HelmxResumedFrame = {
        bootId: this.bootId, seq: resume.afterSeq, headSeq,
        conversationLives: [...this.latestLives.values()], serverTime: Date.now(),
      }
      const handshake = [serializeEventFrame('resumed', resumed)]
      const replay = this.ring.filter((item) => item.seq > resume.afterSeq).map((item) => item.frame)
      return { handshake, replay, goLive: () => stream.goLive([headSeq]), close: stream.close }
    })
  }
}
