import { randomUUID } from 'node:crypto'
import {
  diffConversationLive, HelmxError, redactJsonValue,
  type ConversationLive, type ConversationStreamEvent, type ConversationTurnContextEvent,
  type HelmxEvent, type HelmxEventFrame, type HelmxResumedFrame, type HelmxSnapshot,
  type HelmxTransientLiveFrame, type MaybePromise,
} from '@helmx/protocol'
import type { KernelDiagnosticEmitter } from '../diagnostics.js'
import { assembleHelmxEvent, validateAndRedactConversationLive, validateConversationLive, validateConversationStreamEvent, validateConversationTurnContextEvent } from '../event-validation.js'
import { bufferedDelivery } from './buffered-delivery.js'
import { boundLiveView } from './live-view.js'
import { snapshotFrames } from './snapshot-frames.js'
import { eventStreamFrameBytes, serializeEventFrame, type EventResumeCredentials, type EventStreamFrame, type EventStreamHandle, type EventStreamSink } from './event-stream-port.js'

export type SnapshotProvider = () => Omit<HelmxSnapshot, 'bootId'>
export type SseFrame = HelmxSnapshot | HelmxEventFrame
export type HostDispatchedEvent = HelmxEvent | { type: 'conversation.live'; live: ConversationLive } | ConversationStreamEvent | ConversationTurnContextEvent

type HostEventDispatcher = (event: HostDispatchedEvent) => MaybePromise<void>
type Subscriber = (frame: HelmxEventFrame, bytes: EventStreamFrame) => void

const numField = (o: unknown, k: string): number | undefined => {
  const v = o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined
  return typeof v === 'number' ? v : undefined
}
const conversationOf = (e: HelmxEvent): number | undefined =>
  'conversationId' in e ? numField(e, 'conversationId') : 'conversation' in e ? numField(e.conversation, 'id') : 'ask' in e ? numField(e.ask, 'conversationId') : undefined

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
  private readonly latestLives = new Map<number, ConversationLive>()
  private readonly deltaIds = new Set<number>()
  private readonly liveRevs = new Map<number, number>()
  private hostDispatcher?: HostEventDispatcher
  redact: (text: string) => string = (t) => t

  constructor(options: {
    initialSeq: number; snapshot: SnapshotProvider; persistSeq?: (seq: number) => void
    emitDiagnostic?: KernelDiagnosticEmitter; bootId?: string; ringMaxFrames?: number; ringMaxBytes?: number
  }) {
    const { snapshot, persistSeq, emitDiagnostic, ringMaxFrames, ringMaxBytes } = options
    this.options = { snapshot, persistSeq, emitDiagnostic, ringMaxFrames, ringMaxBytes }
    this.seqValue = options.initialSeq
    this.bootId = options.bootId ?? randomUUID()
  }

  get seq(): number { return this.seqValue }
  get subscriberCount(): number { return this.subscribers.size }
  set redactFn(fn: (text: string) => string) { this.redact = fn }
  setHostDispatcher(dispatch: HostEventDispatcher): void { this.hostDispatcher = dispatch }

  close(): void {
    for (const stop of [...this.streamClosers]) stop()
    this.subscribers.clear(); this.transientStreamSenders.clear(); this.transientListeners.clear()
    this.latestLives.clear(); this.deltaIds.clear(); this.liveRevs.clear(); this.hostDispatcher = undefined
  }

  private report(source: string, message: string, error: unknown, conversationId?: number): void {
    this.options.emitDiagnostic?.({ level: 'error', source, message, error, ...(conversationId === undefined ? {} : { conversationId }) })
  }

  publish(type: string, payload: unknown, options?: { internalPayload?: unknown }): { readonly frame: HelmxEventFrame; readonly internal: MaybePromise<void> | undefined } {
    const seq = this.seqValue + 1
    const event = assembleHelmxEvent(type, payload, (t) => this.redact(t))
    const internal = options?.internalPayload === undefined ? event : assembleHelmxEvent(type, options.internalPayload, (t) => this.redact(t))
    const frame = { seq, event }
    const bytes = serializeEventFrame(event.type, frame)
    this.options.persistSeq?.(seq)
    this.seqValue = seq
    this.pushRing(seq, bytes)
    this.reconcileLive(event)
    const cid = conversationOf(event)
    for (const deliver of [...this.subscribers]) {
      try { deliver(frame, bytes) } catch (err) { this.report('events.subscriber', `Event subscriber failed while handling ${event.type}`, err, cid) }
    }
    return { frame, internal: this.hostDispatcher?.(internal) }
  }

  dispatchInternalOnly(type: string, payload: unknown): MaybePromise<void> | undefined {
    return this.hostDispatcher?.(assembleHelmxEvent(type, payload, (t) => this.redact(t)))
  }
  dispatchTransientStream(event: ConversationStreamEvent): MaybePromise<void> | undefined {
    return this.hostDispatcher?.(validateConversationStreamEvent(event))
  }
  dispatchTransientTurnContext(event: ConversationTurnContextEvent): MaybePromise<void> | undefined {
    return this.hostDispatcher?.(validateConversationTurnContextEvent(event))
  }

  publishTransientLive(live: ConversationLive): MaybePromise<void> | undefined {
    const view = this.publicLive(live)
    const { conversationId: id, text, thinking, tools, generation, queuedInputs } = view
    const rev = (this.liveRevs.get(id) ?? 0) + 1
    this.liveRevs.set(id, rev)
    const stamped = { ...view, rev }
    const base = this.latestLives.get(id)
    const bytes = this.transientStreamSenders.size
      ? base?.rev === undefined
        ? serializeEventFrame('conversation.live', { live: stamped })
        : serializeEventFrame('conversation.live.delta', { delta: diffConversationLive(base, stamped, base.rev, rev) })
      : undefined
    if (text || thinking || tools.length || generation !== undefined || queuedInputs?.length) {
      this.latestLives.set(id, stamped); this.deltaIds.add(id)
    } else {
      this.latestLives.delete(id); this.deltaIds.delete(id)
    }
    if (bytes) {
      for (const send of [...this.transientStreamSenders]) {
        if (!this.transientStreamSenders.has(send)) continue
        try { send(bytes) } catch (err) { this.report('events.transient_stream', 'Transient live stream sender failed while handling conversation.live', err, id) }
      }
    }
    const frame = { live: view }
    for (const listen of [...this.transientListeners]) {
      try { listen(frame) } catch (err) { this.report('events.transient_listener', 'Transient live listener failed while handling conversation.live', err, id) }
    }
    return this.hostDispatcher?.({ type: 'conversation.live', live: view })
  }

  subscribeTransientLive(listener: (frame: HelmxTransientLiveFrame) => void): () => void {
    this.transientListeners.add(listener)
    return () => { this.transientListeners.delete(listener) }
  }

  private reconcileLive(event: HelmxEvent): void {
    if (event.type === 'conversation.deleted' && 'conversationId' in event) {
      this.latestLives.delete(event.conversationId); this.deltaIds.delete(event.conversationId); this.liveRevs.delete(event.conversationId)
    }
    if (event.type !== 'conversation.upsert' || !('conversation' in event)) return
    const { id, status } = event.conversation
    if (status === 'working' || status === 'blocked') return
    this.deltaIds.delete(id)
    const live = this.latestLives.get(id)
    if (live?.queuedInputs?.length) this.latestLives.set(id, { conversationId: id, text: '', tools: [], queuedInputs: live.queuedInputs, updatedAt: live.updatedAt })
    else this.latestLives.delete(id)
  }

  private pushRing(seq: number, frame: EventStreamFrame): void {
    const { ringMaxFrames = 1024, ringMaxBytes = 4 * 1024 * 1024 } = this.options
    const size = eventStreamFrameBytes(frame)
    if (size > ringMaxBytes || (this.ring.length && this.ring.at(-1)!.seq !== seq - 1)) {
      this.ring.length = 0; this.ringBytes = 0
      if (size > ringMaxBytes) return
    }
    this.ring.push({ seq, frame }); this.ringBytes += size
    while (this.ring.length && (this.ring.length > ringMaxFrames || this.ringBytes > ringMaxBytes)) {
      this.ringBytes -= eventStreamFrameBytes(this.ring.shift()!.frame)
    }
  }

  private canResume({ bootId, afterSeq }: EventResumeCredentials): boolean {
    if (bootId !== this.bootId || afterSeq > this.seq) return false
    if (afterSeq === this.seq) return true
    const beforeRing = this.seq - this.ring.length
    return afterSeq >= beforeRing && this.ring.every((e, i) => e.seq === beforeRing + i + 1)
  }

  private replayAfter(afterSeq: number): EventStreamFrame[] | undefined {
    const replay: EventStreamFrame[] = []
    for (const { seq, frame } of this.ring) {
      if (seq <= afterSeq) continue
      if (frame.name !== 'ask.upsert' && frame.name !== 'ask.resolved') {
        replay.push(frame)
        continue
      }
      const { event: { type, ...payload } } = JSON.parse(Buffer.from(frame.data).toString('utf8')) as HelmxEventFrame
      try {
        const event = assembleHelmxEvent(type, payload, (text) => this.redact(text))
        replay.push(serializeEventFrame(type, { seq, event }))
      } catch (error) {
        if (error instanceof HelmxError && error.code === 'invalid_event') return undefined
        throw error
      }
    }
    return replay
  }

  private publicLive(live: ConversationLive): ConversationLive {
    const redact = (text: string) => this.redact(text)
    return boundLiveView(validateAndRedactConversationLive(boundLiveView(validateConversationLive(live), redact), redact), redact)
  }

  private sampleSnapshot(): HelmxSnapshot {
    const snap = this.options.snapshot()
    const result = { ...snap }
    if (snap.conversationLives !== undefined || this.deltaIds.size > 0) {
      const missing = new Set(this.deltaIds)
      result.conversationLives = (snap.conversationLives ?? []).map((item) => {
        missing.delete(item.conversationId)
        return this.deltaIds.has(item.conversationId)
          ? this.latestLives.get(item.conversationId)!
          : this.publicLive(item)
      })
      for (const id of missing) result.conversationLives.push(this.latestLives.get(id)!)
    }
    return { ...result, seq: Math.max(snap.seq, this.seq), bootId: this.bootId, serverTime: Date.now() }
  }

  currentSnapshot(): HelmxSnapshot {
    return redactJsonValue(this.sampleSnapshot(), (text) => this.redact(text), { stripUndefined: 'object-proto-only' }) as HelmxSnapshot
  }

  subscribe(listener: (frame: HelmxEventFrame) => void): () => void {
    this.subscribers.add(listener)
    return () => { this.subscribers.delete(listener) }
  }

  private buffered(send: (frame: HelmxEventFrame, bytes: EventStreamFrame) => boolean, sink?: EventStreamSink) {
    const transient = (frame: EventStreamFrame) => {
      try { if (sink && !sink.send(frame)) stream.close() } catch (err) { stream.close(); throw err }
    }
    const push: Subscriber = (frame, bytes) => stream.push(frame.seq, { frame, bytes })
    const stream = bufferedDelivery<{ frame: HelmxEventFrame; bytes: EventStreamFrame }>(
      ({ frame, bytes }) => send(frame, bytes),
      (error) => {
        this.subscribers.delete(push); this.streamClosers.delete(stream.close)
        this.transientStreamSenders.delete(transient); sink?.close(error)
      },
      (err, { frame: { event } }) => this.report('events.stream_consumer', `Event stream consumer failed while handling ${event.type}`, err, conversationOf(event)),
      () => { if (sink) this.transientStreamSenders.add(transient) },
      ({ bytes }) => eventStreamFrameBytes(bytes),
    )
    this.subscribers.add(push); this.streamClosers.add(stream.close)
    return stream
  }

  sseStream(consume: (frame: SseFrame) => boolean | void): { unsubscribe(): void } {
    const stream = this.buffered((frame) => consume(frame) !== false)
    const snap = stream.sample(() => this.currentSnapshot())
    try { if (consume(snap) === false) stream.close() } catch (err) {
      this.report('events.stream_consumer', 'Event stream consumer failed while handling snapshot', err)
      stream.close()
    }
    stream.goLive([snap.seq])
    return { unsubscribe: stream.close }
  }

  openStream(sink: EventStreamSink, resume?: EventResumeCredentials): EventStreamHandle {
    const stream = this.buffered((_, bytes) => sink.send(bytes), sink)
    return stream.sample(() => {
      const replay = resume && this.canResume(resume) ? this.replayAfter(resume.afterSeq) : undefined
      if (!resume || replay === undefined) {
        const snap = this.sampleSnapshot()
        const seq = snap.seq
        return { handshake: stream.sampleFrames(snapshotFrames('snapshot', snap, (text) => this.redact(text))), replay: [], goLive: () => stream.goLive([seq]), close: stream.close }
      }
      const headSeq = this.seq
      const resumed: HelmxResumedFrame = {
        bootId: this.bootId, seq: resume.afterSeq, headSeq,
        conversationLives: [...this.latestLives.values()], serverTime: Date.now(),
      }
      return {
        handshake: stream.sampleFrames(snapshotFrames('resumed', resumed, (text) => this.redact(text))),
        replay,
        goLive: () => stream.goLive([headSeq]),
        close: stream.close,
      }
    })
  }
}
