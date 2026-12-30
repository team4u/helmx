import {
  encodeSessionDocSubParam, HelmxError, redactJsonValue,
  type HelmxEventFrame, type PluginSessionDocSnapshot, type PublicPluginSessionDoc,
  type SessionDocMultiplexFrame, type SessionDocSubscription,
} from '@helmx/protocol'
import { assertSessionDocUpdateShape } from '../event-validation.js'
import { assertStreamOpen, bufferedDelivery, closeStreams } from './buffered-delivery.js'
import { eventStreamFrameBytes, serializeEventFrame, type CaptureDocument, type EventStreamFrame, type EventStreamHandle, type EventStreamSink } from './event-stream-port.js'

export interface SessionDocSnapshot extends PluginSessionDocSnapshot {}
export interface SessionDocTarget extends SessionDocSubscription {}

const updateType = 'plugin.session_doc.updated'
interface UpdateFrame extends HelmxEventFrame {
  event: { type: typeof updateType; doc: PublicPluginSessionDoc }
}
type Listener = (frame: UpdateFrame, single: () => EventStreamFrame) => void
const keyOf = (target: SessionDocTarget) => `${target.pluginId}\0${target.name}\0${target.conversationId}`

/** The frame addresses the subscribed tuple, never the shared (and mutable) document carried inside it. */
function multiplex(target: SessionDocTarget, seq: number, doc: PublicPluginSessionDoc, action: SessionDocMultiplexFrame['action'], coalesceKey?: string) {
  const { pluginId, name, conversationId } = target
  return serializeEventFrame('session_doc', { action, pluginId, name, conversationId, seq, doc } satisfies SessionDocMultiplexFrame, coalesceKey)
}

/** Session updates have their own sequence and only reach subscribers to the exact tuple. */
export class SessionDocEventHub {
  private seqValue = 0
  private closed = false
  private readonly subscribers = new Map<string, Set<Listener>>()
  private readonly streams = new Map<() => void, readonly SessionDocTarget[]>()
  private redactFn = (text: string) => text

  constructor(private readonly captureDocument?: CaptureDocument) {}

  set redact(fn: (text: string) => string) {
    this.redactFn = fn
  }

  get seq(): number {
    return this.seqValue
  }

  get subscriberCount(): number {
    let total = 0
    for (const set of this.subscribers.values()) total += set.size
    return total
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    // Unsubscribe closures capture their own set: empty it so a retained closure cannot pin listeners.
    for (const set of this.subscribers.values()) set.clear()
    this.subscribers.clear()
    closeStreams(this.streams.keys())
  }

  closeForPlugin(pluginId: string): void {
    this.closeMatching((target) => target.pluginId === pluginId)
  }

  closeForConversation(conversationId: number): void {
    this.closeMatching((target) => target.conversationId === conversationId)
  }

  private closeMatching(match: (target: SessionDocTarget) => boolean): void {
    closeStreams([...this.streams].flatMap(([close, targets]) => targets.some(match) ? [close] : []))
  }

  dispatch(payload: unknown): void {
    const doc = redactJsonValue(assertSessionDocUpdateShape(payload), (t) => this.redactFn(t)) as PublicPluginSessionDoc
    const seq = ++this.seqValue
    const targetKey = keyOf(doc)
    const listeners = this.subscribers.get(targetKey)
    if (!listeners) return
    const frame: UpdateFrame = { seq, event: { type: updateType, doc } }
    // The dedicated wire shape is encoded at most once and shared by every connection.
    let single: EventStreamFrame | undefined
    const getSingle = () => single ??= serializeEventFrame(updateType, frame, targetKey)
    for (const deliver of [...listeners]) {
      try {
        deliver(frame, getSingle)
      } catch {
        // A failing in-process listener must not suppress delivery to its peers.
      }
    }
  }

  private listen(target: SessionDocTarget, listener: Listener): () => void {
    assertStreamOpen(this.closed)
    const key = keyOf(target)
    const set = this.subscribers.get(key) ?? new Set<Listener>()
    this.subscribers.set(key, set)
    set.add(listener)
    return () => {
      if (set.delete(listener) && !set.size && this.subscribers.get(key) === set) this.subscribers.delete(key)
    }
  }

  subscribe(doc: SessionDocTarget, listener: (frame: HelmxEventFrame) => void): () => void {
    return this.listen(doc, (frame) => listener(frame))
  }

  openStream(sink: EventStreamSink, options: { target: SessionDocTarget; snapshot: () => SessionDocSnapshot }): EventStreamHandle {
    return this.open(sink, [options.target], () => options.snapshot(), false)
  }

  openMultiplexStream(
    sink: EventStreamSink,
    subs: readonly SessionDocSubscription[],
    options: { snapshot: (sub: SessionDocSubscription) => SessionDocSnapshot },
  ): EventStreamHandle {
    if (!Array.isArray(subs) || !subs.length) {
      throw new HelmxError('validation_error', 'session doc multiplex subscription requires at least one target', 400)
    }
    const seen = new Set<string>()
    const targets: SessionDocTarget[] = []
    for (const sub of subs) {
      const key = encodeSessionDocSubParam(sub)
      if (seen.has(key)) throw new HelmxError('validation_error', `duplicate session doc subscription: ${key}`, 400)
      seen.add(key)
      targets.push({ pluginId: sub.pluginId, name: sub.name, conversationId: sub.conversationId })
    }
    return this.open(sink, targets, (target) => options.snapshot(target), true)
  }

  private open(
    sink: EventStreamSink, targets: SessionDocTarget[],
    snapshot: (target: SessionDocTarget) => SessionDocSnapshot, multi: boolean,
  ): EventStreamHandle {
    // A subscription stays bound to the registrations sampled at open, including coalesced updates.
    const documentChecks: Array<() => boolean> = []
    const documentsCurrent = () => documentChecks.every(check => check())
    const guard = (frame: EventStreamFrame) => documentChecks.length ? { ...frame, documentsCurrent } : frame
    const stream = bufferedDelivery<EventStreamFrame>((frame) => sink.send(guard(frame)), (error) => {
      this.streams.delete(stream.close)
      for (const unsubscribe of subscriptions) unsubscribe()
      sink.close(error)
    }, undefined, undefined, eventStreamFrameBytes)
    // All targets must be subscribed before any snapshot provider can publish or close a stream.
    const subscriptions = targets.map((target, index) => {
      const targetKey = keyOf(target)
      return this.listen(target, (frame, single) => {
        const { doc } = frame.event
        stream.push(frame.seq, multi ? multiplex(target, frame.seq, doc, doc.deleted === true ? 'deleted' : 'updated', targetKey) : single(), index)
      })
    })
    this.streams.set(stream.close, targets)
    const watermarks: number[] = []
    const samples = stream.sample(() => targets.map((target) => {
      const snap = snapshot(target)
      if (this.captureDocument) documentChecks.push(this.captureDocument(snap.doc))
      watermarks.push(snap.seq)
      return { target, snap }
    }))
    function* handshake(): Generator<EventStreamFrame> {
      while (samples.length > 0) {
        const { target, snap } = samples.shift()!
        yield guard(multi ? multiplex(target, snap.seq, snap.doc, 'snapshot') : serializeEventFrame('snapshot', snap))
      }
    }
    return { handshake: stream.sampleFrames(handshake()), replay: [], goLive: () => stream.goLive(watermarks), close: stream.close }
  }
}
