/**
 * `SessionDocEventHub`: per-`(pluginId, name, conversationId)` conversation document streams (see class doc below).
 * Streams are exposed through the transport-neutral port in `./event-stream-port.ts`; SSE framing, headers, keepalive,
 * abort and byte backpressure belong to `@helmx/hub-http`.
 */
import { encodeSessionDocSubParam, HelmxError } from '@helmx/protocol'
import type {
  HelmxEventFrame,
  PublicPluginSessionDoc,
  SessionDocMultiplexAction,
  SessionDocMultiplexFrame,
  SessionDocSubscription,
} from '@helmx/protocol'
import { redactJsonValue } from '../../redact.js'
import { assertSessionDocUpdateShape } from '../event-validation.js'
import {
  serializeEventFrame,
  type EventStreamFrame,
  type EventStreamHandle,
  type EventStreamSink,
} from './event-stream-port.js'
import { MAX_PENDING_EVENTS } from './constants.js'

/** Initial frame payload for a session-doc subscription: {seq, doc}; read atomically via synchronous provider. */
export interface SessionDocSnapshot {
  seq: number
  doc: PublicPluginSessionDoc
}

export interface SessionDocTarget {
  pluginId: string
  name: string
  conversationId: number
}

interface SessionDocStreamEntry {
  targets: ReadonlyArray<SessionDocTarget>
  stop: () => void
}

/** Pending frame buffered during snapshot collection (retains seq so flush emits only frames with seq > snapshot.seq). */
interface SessionDocQueuedFrame {
  seq: number
  frame: EventStreamFrame
}

interface SessionDocMultiplexQueuedFrame {
  key: string
  seq: number
  frame: EventStreamFrame
}

/**
 * SessionDocEventHub: dedicated event stream for conversation documents.
 *
 * plugin.session_doc.updated never enters the global event bus (prevents write amplification and cross-conversation leaks);
 * this hub dispatches updates for a (pluginId, name, conversationId) tuple exclusively to streams subscribed to that tuple.
 * Frame shape matches the global stream (HelmxEventFrame {seq, event}), while seq uses its own monotonic counter;
 * the initial snapshot frame is fetched via the stream's synchronous provider (e.g., kernel.plugins.getPublicSessionDoc) right after
 * subscribing, guaranteeing an atomic window without dropped or duplicated frames between snapshot and first delta.
 *
 * Lifecycle: each stream registers as (targets, stop); hub.close() shuts down all streams (closing the transport sink and
 * unsubscribing); closeForPlugin / closeForConversation are driven by runtime listeners on core events
 * (plugin.changed enabled=false / conversation.deleted), purely event-driven with zero polling overhead.
 */
export class SessionDocEventHub {
  private seqValue = 0
  private readonly subscribers = new Map<string, Set<(frame: HelmxEventFrame, getSingleFrame: () => EventStreamFrame) => void>>()
  /** Close handles for each dedicated stream (used by close()/set-close; multiple connections to the same tuple register independently). */
  private readonly streams = new Set<SessionDocStreamEntry>()
  /** Max pending frames buffered between subscription setup and goLive (overflow closes stream to reconnect). */
  private readonly maxPending = MAX_PENDING_EVENTS
  private redactFn: (text: string) => string = (t) => t

  set redact(fn: (text: string) => string) {
    this.redactFn = fn
  }

  get seq(): number {
    return this.seqValue
  }

  private static keyOf(doc: SessionDocTarget): string {
    return `${doc.pluginId}\0${doc.name}\0${doc.conversationId}`
  }

  /** Number of currently active subscribers (actual listener count, for diagnostics and tests). */
  get subscriberCount(): number {
    let total = 0
    for (const set of this.subscribers.values()) total += set.size
    return total
  }

  /** Truly close all dedicated streams and clear subscribers (called on kernel.close to eliminate leaks). */
  close(): void {
    this.closeStreams(() => true)
    this.subscribers.clear()
  }

  /** Close all dedicated streams for a plugin (plugin disable/uninstall: plugin.changed enabled=false). */
  closeForPlugin(pluginId: string): void {
    this.closeStreams((entry) => entry.targets.some((t) => t.pluginId === pluginId))
  }

  /** Close all dedicated streams for a conversation (conversation deleted: conversation.deleted). */
  closeForConversation(conversationId: number): void {
    this.closeStreams((entry) => entry.targets.some((t) => t.conversationId === conversationId))
  }

  private closeStreams(match: (entry: SessionDocStreamEntry) => boolean): void {
    for (const entry of [...this.streams]) {
      if (match(entry)) entry.stop()
    }
  }

  /**
   * Publish a session document update: dispatches only to listeners subscribed to that tuple.
   * Validates shape (pure helper in event-validation.ts) + applies JSON redaction at boundary (same discipline as
   * EventHub.buildEvent); invalid payloads throw HelmxError explicitly without advancing seq or falling back silently.
   */
  dispatch(payload: unknown): void {
    const clean = redactJsonValue(assertSessionDocUpdateShape(payload), (t) => this.redactFn(t)) as PublicPluginSessionDoc
    this.seqValue += 1
    const key = SessionDocEventHub.keyOf(clean)
    const subs = this.subscribers.get(key)
    if (subs === undefined || subs.size === 0) return
    const frame: HelmxEventFrame = {
      seq: this.seqValue,
      event: { type: 'plugin.session_doc.updated', doc: clean },
    }
    let cachedFrame: EventStreamFrame | undefined
    const getSingleFrame = (): EventStreamFrame => {
      cachedFrame ??= serializeEventFrame('plugin.session_doc.updated', frame)
      return cachedFrame
    }
    for (const deliver of [...subs]) {
      try {
        deliver(frame, getSingleFrame)
      } catch {
        // Isolate subscriber callback throws without affecting other subscribers.
      }
    }
  }

  private subscribeWithFrame(
    doc: SessionDocTarget,
    listener: (frame: HelmxEventFrame, getSingleFrame: () => EventStreamFrame) => void,
  ): () => void {
    const key = SessionDocEventHub.keyOf(doc)
    let set = this.subscribers.get(key)
    if (set === undefined) {
      set = new Set()
      this.subscribers.set(key, set)
    }
    set.add(listener)
    return () => {
      const cur = this.subscribers.get(key)
      if (cur === undefined) return
      cur.delete(listener)
      if (cur.size === 0) this.subscribers.delete(key)
    }
  }

  /**
   * Subscribe to incremental frames for a specific tuple; returns an unsubscribe function.
   * Matches EventHub.subscribe semantics: the stream subscribes+buffers first, then captures a synchronous snapshot.
   */
  subscribe(doc: SessionDocTarget, listener: (frame: HelmxEventFrame) => void): () => void {
    return this.subscribeWithFrame(doc, (frame) => listener(frame))
  }

  /**
   * Dedicated session-doc stream: the handshake is `snapshot` ({seq, doc}), followed by incremental
   * `plugin.session_doc.updated` + HelmxEventFrame frames.
   *
   * Atomic window: registers buffered subscription first, then invokes the synchronous snapshot provider
   * (provider also checks plugin/conversation existence; failures throw synchronously to the transport after
   * unsubscribing), and `goLive()` flushes only buffered frames with seq > snapshot.seq—zero dropped or duplicated frames.
   *
   * Backpressure & cleanup: the buffered phase is bounded by MAX_PENDING_EVENTS (overflow closes the stream explicitly);
   * the streaming phase is byte-bounded by the transport sink. A transport-initiated close (abort / cancel / overflow)
   * calls back into the handle so both sides tear down exactly once; reconnecting re-subscribes and resets the snapshot.
   */
  openStream(sink: EventStreamSink, options: { target: SessionDocTarget; snapshot: () => SessionDocSnapshot }): EventStreamHandle {
    /** Buffered frames arriving before goLive (switches to sink byte backpressure afterward). */
    let pending: SessionDocQueuedFrame[] = []
    let streaming = false
    let closed = false
    let unsubscribe: (() => void) | undefined
    /** Stream handle registered once the snapshot succeeded; removed on close (delete is idempotent). */
    let streamEntry: SessionDocStreamEntry | undefined

    const close = (): void => {
      if (closed) return
      closed = true
      unsubscribe?.()
      unsubscribe = undefined
      if (streamEntry !== undefined) {
        this.streams.delete(streamEntry)
        streamEntry = undefined
      }
      pending = []
      sink.close()
    }

    // Subscribe+buffer first (same sync window as snapshot read so no frames are lost; buffered frames keep seq for deduplication).
    unsubscribe = this.subscribeWithFrame(options.target, (frame, getSingleFrame) => {
      if (closed) return
      const bytes = getSingleFrame()
      if (streaming) {
        if (!sink.send(bytes)) close()
        return
      }
      if (pending.length >= this.maxPending) {
        // Backlog exceeded before snapshot flushed (only possible on synchronous burst in provider): close stream explicitly.
        close()
        return
      }
      pending.push({ seq: frame.seq, frame: bytes })
    })

    // Synchronous snapshot fetch (if provider fails: unsubscribe synchronously without creating a stream or faking a snapshot).
    let snap: SessionDocSnapshot
    try {
      snap = options.snapshot()
    } catch (error) {
      close()
      throw error
    }
    const handshake = [serializeEventFrame('snapshot', snap)]
    streamEntry = { targets: [options.target], stop: close }
    if (!closed) this.streams.add(streamEntry)

    return {
      handshake,
      replay: [],
      goLive: (): boolean => {
        if (closed) return false
        if (streaming) return true
        streaming = true
        // Buffered frames with seq <= snapshot.seq are already reflected in the snapshot and skipped to avoid duplicates.
        for (const frame of pending) {
          if (frame.seq <= snap.seq) continue
          if (!sink.send(frame.frame)) {
            close()
            return false
          }
        }
        pending = []
        return true
      },
      close,
    }
  }

  /**
   * Multiplexed session-doc stream: subscribes to a validated non-empty list
   * of `(pluginId, name, conversationId)` tuples over one connection.
   *
   * - Subscribes to all targets first so concurrent dispatches during snapshot
   *   collection are buffered and deduplicated per tuple via `seq <= snapshot.seq`.
   * - Validates every tuple via `options.snapshot(sub)` before opening the stream
   *   (failing fast with teardown + rethrow when any target is disabled/unregistered/missing).
   * - Handshake: initial `SessionDocMultiplexFrame` (`action: 'snapshot'`) per target,
   *   followed by `'updated'` or `'deleted'` frames only for subscribed tuples.
   */
  openMultiplexStream(
    sink: EventStreamSink,
    subs: readonly SessionDocSubscription[],
    options: {
      snapshot: (sub: SessionDocSubscription) => SessionDocSnapshot
    },
  ): EventStreamHandle {
    if (!Array.isArray(subs) || subs.length === 0) {
      throw new HelmxError('validation_error', 'session doc multiplex subscription requires at least one target', 400)
    }
    const seen = new Set<string>()
    const targets: SessionDocSubscription[] = []
    for (const sub of subs) {
      const canonical = encodeSessionDocSubParam(sub)
      if (seen.has(canonical)) {
        throw new HelmxError('validation_error', `duplicate session doc subscription: ${canonical}`, 400)
      }
      seen.add(canonical)
      targets.push({ pluginId: sub.pluginId, name: sub.name, conversationId: sub.conversationId })
    }

    let pending: SessionDocMultiplexQueuedFrame[] = []
    let streaming = false
    let closed = false
    const unsubscribes: Array<() => void> = []
    let streamEntry: SessionDocStreamEntry | undefined

    const close = (): void => {
      if (closed) return
      closed = true
      while (unsubscribes.length > 0) {
        unsubscribes.pop()?.()
      }
      if (streamEntry !== undefined) {
        this.streams.delete(streamEntry)
        streamEntry = undefined
      }
      pending = []
      sink.close()
    }

    for (const target of targets) {
      const key = SessionDocEventHub.keyOf(target)
      const unsub = this.subscribe(target, (frame) => {
        if (closed) return
        const doc = (frame.event as { doc: PublicPluginSessionDoc }).doc
        const action: SessionDocMultiplexAction = doc.deleted === true ? 'deleted' : 'updated'
        const multiplexFrame: SessionDocMultiplexFrame = {
          action,
          pluginId: target.pluginId,
          name: target.name,
          conversationId: target.conversationId,
          seq: frame.seq,
          doc,
        }
        const bytes = serializeEventFrame('session_doc', multiplexFrame)
        if (streaming) {
          if (!sink.send(bytes)) close()
          return
        }
        if (pending.length >= this.maxPending) {
          close()
          return
        }
        pending.push({ key, seq: frame.seq, frame: bytes })
      })
      unsubscribes.push(unsub)
    }

    const snapshotSeqs = new Map<string, number>()
    const handshake: EventStreamFrame[] = []
    try {
      for (const target of targets) {
        const key = SessionDocEventHub.keyOf(target)
        const snap = options.snapshot(target)
        snapshotSeqs.set(key, snap.seq)
        handshake.push(
          serializeEventFrame('session_doc', {
            action: 'snapshot',
            pluginId: target.pluginId,
            name: target.name,
            conversationId: target.conversationId,
            seq: snap.seq,
            doc: snap.doc,
          } satisfies SessionDocMultiplexFrame),
        )
      }
    } catch (error) {
      close()
      throw error
    }

    streamEntry = { targets, stop: close }
    if (!closed) this.streams.add(streamEntry)

    return {
      handshake,
      replay: [],
      goLive: (): boolean => {
        if (closed) return false
        if (streaming) return true
        streaming = true
        for (const item of pending) {
          const snapSeq = snapshotSeqs.get(item.key) ?? -1
          if (item.seq <= snapSeq) continue
          if (!sink.send(item.frame)) {
            close()
            return false
          }
        }
        pending = []
        return true
      },
      close,
    }
  }
}
