import {
  encodeSessionDocSubParam, HelmxError, redactJsonValue,
  type HelmxEventFrame, type PluginSessionDocSnapshot, type PublicPluginSessionDoc,
  type SessionDocMultiplexFrame, type SessionDocSubscription,
} from '@helmx/protocol'
import { assertSessionDocUpdateShape } from '../event-validation.js'
import { bufferedDelivery } from './buffered-delivery.js'
import { serializeEventFrame, type EventStreamFrame, type EventStreamHandle, type EventStreamSink } from './event-stream-port.js'

export interface SessionDocSnapshot extends PluginSessionDocSnapshot {}
export interface SessionDocTarget extends SessionDocSubscription {}

type Listener = (frame: HelmxEventFrame, single: () => EventStreamFrame, multi: () => EventStreamFrame) => void
const updateType = 'plugin.session_doc.updated'
const keyOf = (target: SessionDocTarget) => `${target.pluginId}\0${target.name}\0${target.conversationId}`

function multiplex(target: SessionDocTarget, { seq, doc }: SessionDocSnapshot, action: SessionDocMultiplexFrame['action']) {
  const { pluginId, name, conversationId } = target
  return serializeEventFrame('session_doc', { action, pluginId, name, conversationId, seq, doc } satisfies SessionDocMultiplexFrame)
}

/** Session updates have their own sequence and only reach subscribers to the exact tuple. */
export class SessionDocEventHub {
  private seqValue = 0
  private readonly subscribers = new Map<string, Set<Listener>>()
  private readonly streams = new Map<() => void, readonly SessionDocTarget[]>()
  private redactFn = (text: string) => text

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
    for (const close of [...this.streams.keys()]) close()
    this.subscribers.clear()
  }

  closeForPlugin(pluginId: string): void {
    this.closeMatching((target) => target.pluginId === pluginId)
  }

  closeForConversation(conversationId: number): void {
    this.closeMatching((target) => target.conversationId === conversationId)
  }

  private closeMatching(match: (target: SessionDocTarget) => boolean): void {
    for (const [close, targets] of [...this.streams]) {
      if (targets.some(match)) close()
    }
  }

  dispatch(payload: unknown): void {
    const doc = redactJsonValue(assertSessionDocUpdateShape(payload), this.redactFn) as PublicPluginSessionDoc
    const seq = ++this.seqValue
    const listeners = this.subscribers.get(keyOf(doc))
    if (!listeners) return
    const frame: HelmxEventFrame = { seq, event: { type: updateType, doc } }
    // Each wire shape is encoded at most once, even across multiple connections.
    let single: EventStreamFrame | undefined
    let multi: EventStreamFrame | undefined
    const getSingle = () => single ??= serializeEventFrame(updateType, frame)
    const getMulti = () => multi ??= multiplex(doc, { seq, doc }, doc.deleted ? 'deleted' : 'updated')
    for (const deliver of [...listeners]) {
      try {
        deliver(frame, getSingle, getMulti)
      } catch {
        // A failing in-process listener must not suppress delivery to its peers.
      }
    }
  }

  private listen(target: SessionDocTarget, listener: Listener): () => void {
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
    const stream = bufferedDelivery<EventStreamFrame>((frame) => sink.send(frame), () => {
      this.streams.delete(stream.close)
      for (const unsubscribe of subscriptions) unsubscribe()
      sink.close()
    })
    // All targets must be subscribed before any snapshot provider can publish or close a stream.
    const subscriptions = targets.map((target, index) => this.listen(target, (frame, single, multiplexed) => {
      stream.push(frame.seq, multi ? multiplexed() : single(), index)
    }))
    this.streams.set(stream.close, targets)
    const watermarks: number[] = []
    const handshake = stream.sample(() => targets.map((target) => {
      const snap = snapshot(target)
      watermarks.push(snap.seq)
      return multi ? multiplex(target, snap, 'snapshot') : serializeEventFrame('snapshot', snap)
    }))
    return { handshake, replay: [], goLive: () => stream.goLive(watermarks), close: stream.close }
  }
}
