/**
 * EventHub stream port contract tests (`openStream(sink, resume?)` driven by a recording sink the way the HTTP
 * transport drives it): handshake / buffered / live frame ordering, subscribe-before-snapshot atomic window, sink-driven
 * teardown, close() lifecycle, snapshot failure cleanup, overflow + rejected-sink eviction, snapshot and event redaction,
 * monotonic sequence assignment, dual envelope/unwrapped event shapes, CustomHelmxEvent passthrough, strict rejection of
 * invalid payloads, field-level validation of conversation.upsert / ask.upsert / notification, the transient
 * `conversation.live(.delta)` protocol and internal-only dispatch — all with in-memory fixtures (no fake models/stores;
 * persistSeq captured via callback). Wire framing, keepalive and byte budgets are covered by `@helmx/hub-http` tests.
 */
import { strict as assert } from 'node:assert'
import { describe, it } from 'vitest'
import type { ConversationSummary, HelmxEventFrame, HelmxSnapshot, SessionDocMultiplexFrame } from '@helmx/protocol'
import { createDiagnosticEmitter, type KernelDiagnosticEmitter, type KernelDiagnosticEvent } from '../src/runtime/diagnostics.js'
import { EventHub, SessionDocEventHub, type SseFrame, type SnapshotProvider } from '../src/runtime/events.js'
import { RecordingEventSink, RejectingLiveSink, startStream, type RecordedFrame } from './helpers/event-stream-sink.js'
import { makeConversationSummary, waitFor } from './helpers.js'

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

interface Fixture {
  hub: EventHub
  snapshotValue: ReturnType<SnapshotProvider>
  persistedSeqs: number[]
}
function summary(id: number, title: string, doing?: string): ConversationSummary {
  return makeConversationSummary({
    id,
    title,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...(doing !== undefined ? { doing } : {}),
  })
}

function makeFixture(opts?: {
  initialSeq?: number
  emitDiagnostic?: KernelDiagnosticEmitter
}): Fixture {
  const persistedSeqs: number[] = []
  const initialSeq = opts?.initialSeq ?? 0
  const fixture: Fixture = {
    snapshotValue: { seq: initialSeq, conversations: [], pendingAsks: [], plugins: [], ui: [], pluginDocs: [] },
    persistedSeqs,
    hub: undefined as unknown as Fixture['hub'],
  }
  fixture.hub = new EventHub({
    initialSeq,
    snapshot: () => fixture.snapshotValue,
    persistSeq: (seq) => persistedSeqs.push(seq),
    ...(opts?.emitDiagnostic !== undefined ? { emitDiagnostic: opts.emitDiagnostic } : {}),
  })
  return fixture
}

// ---------------------------------------------------------------------------
// openStream(): transport-neutral stream protocol
// ---------------------------------------------------------------------------

function openModeStream(mode: 'global' | 'single' | 'multiplex', sink: RecordingEventSink) {
  const { hub } = makeFixture()
  const docs = new SessionDocEventHub()
  const target = { pluginId: 'p', name: 'state', conversationId: 1 }
  const snapshot = () => ({ seq: 0, doc: { ...target, value: null } })
  const publish = () => (mode === 'global' ? hub.publish('demo', {}) : docs.dispatch({ doc: { ...target, value: null } }))
  const stream = mode === 'global'
    ? hub.openStream(sink)
    : mode === 'single'
      ? docs.openStream(sink, { target, snapshot })
      : docs.openMultiplexStream(sink, [target], { snapshot })
  return { hub, docs, publish, stream }
}

const deliveredSeqs = (sink: RecordingEventSink): number[] => sink.frames.map(({ data }) => (data as { seq: number }).seq)

describe('event stream handoff', () => {
  it('tears down all targets if a multiplexed stream closes during a snapshot', () => {
    const docs = new SessionDocEventHub()
    const sink = new RecordingEventSink()
    const targets = [1, 2].map((conversationId) => ({ pluginId: 'p', name: 'state', conversationId }))
    const stream = docs.openMultiplexStream(sink, targets, {
      snapshot(target) {
        docs.closeForConversation(2)
        return { seq: 0, doc: { ...target, value: null } }
      },
    })
    assert.equal(stream.goLive(), false)
    assert.equal(sink.closeCount, 1)
    assert.equal(docs.subscriberCount, 0)
  })

  for (const mode of ['global', 'single', 'multiplex'] as const) {
    it(`${mode} preserves buffered order when a delivery synchronously publishes another event`, () => {
      const sink = new RecordingEventSink()
      const { hub, docs, publish, stream } = openModeStream(mode, sink)
      const record = sink.send.bind(sink)
      sink.send = (frame) => {
        const accepted = record(frame)
        if (sink.frames.length === 2) publish() // the first update after the handshake
        return accepted
      }
      publish()
      publish()
      assert.ok(startStream(stream, sink))
      publish()
      stream.close()
      assert.deepEqual(deliveredSeqs(sink), [0, 1, 2, 3, 4])
      assert.equal(hub.subscriberCount + docs.subscriberCount, 0)
    })

    it(`${mode} queues a frame published while a full backlog drains instead of closing the stream`, () => {
      const sink = new RecordingEventSink()
      const { hub, docs, publish, stream } = openModeStream(mode, sink)
      for (let i = 0; i < 512; i += 1) publish() // fills the hand-off buffer to its cap
      const record = sink.send.bind(sink)
      sink.send = (frame) => {
        const accepted = record(frame)
        if (sink.frames.length === 2) publish() // exactly one frame has been drained so far
        return accepted
      }
      assert.ok(startStream(stream, sink), 'the drained frame leaves room for exactly one new frame')
      assert.deepEqual(deliveredSeqs(sink), [0, ...Array.from({ length: 513 }, (_, i) => i + 1)])
      stream.close()
      assert.equal(hub.subscriberCount + docs.subscriberCount, 0)
    })

    it(`${mode} keeps handing over when every delivery publishes one more frame`, () => {
      const sink = new RecordingEventSink()
      const { hub, docs, publish, stream } = openModeStream(mode, sink)
      const record = sink.send.bind(sink)
      let chained = 0
      sink.send = (frame) => {
        const accepted = record(frame)
        if (accepted && chained < 2_000) {
          chained += 1
          publish()
        }
        return accepted
      }
      publish()
      assert.ok(startStream(stream, sink))
      stream.close()
      assert.equal(sink.frames.length, 2_002, 'snapshot + 2 001 chained events, none dropped and the stream stays open')
      assert.deepEqual(deliveredSeqs(sink).slice(1, 4), [1, 2, 3])
      assert.equal(deliveredSeqs(sink).at(-1), 2_001)
      assert.equal(hub.subscriberCount + docs.subscriberCount, 0)
    })
  }

  it('a session-doc sink that throws ends only its own stream, both while replaying and once live', () => {
    for (const live of [false, true]) {
      const docs = new SessionDocEventHub()
      const target = { pluginId: 'p', name: 'state', conversationId: 1 }
      const snapshot = () => ({ seq: 0, doc: { ...target, value: null } })
      const peer = new RecordingEventSink()
      const sink = new RecordingEventSink()
      const record = sink.send.bind(sink)
      sink.send = (frame) => {
        if (frame.name !== 'snapshot') throw new Error('transport exploded')
        return record(frame)
      }
      const stream = docs.openStream(sink, { target, snapshot })
      assert.ok(startStream(docs.openStream(peer, { target, snapshot }), peer))
      if (live) assert.ok(stream.goLive())
      docs.dispatch({ doc: { ...target, value: { n: 1 } } })
      assert.equal(stream.goLive(), false)
      assert.equal(sink.closeCount, 1)
      assert.equal(docs.subscriberCount, 1, 'only the healthy peer stays subscribed')
      assert.deepEqual(peer.names(), ['snapshot', 'plugin.session_doc.updated'])
      docs.close()
    }
  })

  it('multiplex frames address the subscribed tuple even if a subscriber rewrites the shared doc', () => {
    const docs = new SessionDocEventHub()
    const target = { pluginId: 'p', name: 'state', conversationId: 1 }
    docs.subscribe(target, (frame) => {
      (frame.event as { doc: { conversationId: number } }).doc.conversationId = 2
    })
    const sink = new RecordingEventSink()
    const stream = docs.openMultiplexStream(sink, [target], { snapshot: () => ({ seq: 0, doc: { ...target, value: null } }) })
    assert.ok(startStream(stream, sink))
    docs.dispatch({ doc: { ...target, value: { n: 1 } } })
    const update = sink.frames[1]!.data as SessionDocMultiplexFrame
    assert.equal(update.action, 'updated')
    assert.equal(update.conversationId, 1)
    assert.deepEqual(update.doc.value, { n: 1 })
    stream.close()
  })

  it('a subscriber that corrupts the shared event and throws cannot break delivery to peers or the host dispatcher', () => {
    const diagnostics: KernelDiagnosticEvent[] = []
    const { hub } = makeFixture({ emitDiagnostic: createDiagnosticEmitter({ sink: (event) => diagnostics.push(event) }) })
    const internal: unknown[] = []
    hub.setHostDispatcher((event) => {
      internal.push(event)
    })
    const peers: HelmxEventFrame[] = []
    hub.subscribe((frame) => {
      if (frame.event.type === 'conversation.upsert') (frame.event as { conversation: unknown }).conversation = null
      throw new Error('hostile subscriber')
    })
    hub.subscribe((frame) => peers.push(frame))
    assert.doesNotThrow(() => hub.publish('conversation.upsert', summary(7, 'still delivered')))
    assert.equal(peers.length, 1)
    assert.equal(internal.length, 1)
    assert.equal(diagnostics[0]!.conversationId, 7, 'the id is read before subscribers can corrupt the event')
    const ask = {
      id: 'ask-1',
      conversationId: 9,
      title: 'deploy approval',
      fields: [{ name: 'approve', label: 'allow deployment', type: 'confirm' }],
      status: 'pending',
      createdAt: 1_000,
    }
    assert.doesNotThrow(() => hub.publish('ask.upsert', ask))
    assert.equal(peers.length, 2)
    assert.equal(diagnostics[1]!.conversationId, 9, 'ask events are attributed through ask.conversationId')
    hub.close()
  })

  it('a stream closed by an earlier sender in the same transient broadcast is not sent to again', () => {
    const { hub } = makeFixture()
    const late = new RejectingLiveSink()
    const trigger = new RecordingEventSink()
    const record = trigger.send.bind(trigger)
    trigger.send = (frame) => {
      const accepted = record(frame)
      if (frame.name.startsWith('conversation.live')) hub.publish('notification', { level: 'info', title: 'closes late' })
      return accepted
    }
    startStream(hub.openStream(trigger), trigger)
    startStream(hub.openStream(late), late)
    hub.publishTransientLive({ conversationId: 1, text: 'streaming', tools: [], updatedAt: 1 })
    assert.equal(late.liveSends, 1, 'only the rejected durable frame reaches the late sink')
    assert.equal(late.closeCount, 1)
    assert.equal(hub.subscriberCount, 1, 'only the triggering stream stays subscribed')
    hub.close()
  })

  it('detaches a throwing transient sink and still delivers to the healthy peer', () => {
    const { hub } = makeFixture()
    const broken = new RecordingEventSink()
    const peer = new RecordingEventSink()
    const handle = hub.openStream(broken)
    startStream(handle, broken)
    startStream(hub.openStream(peer), peer)
    let attempts = 0
    broken.send = () => {
      attempts += 1
      throw new Error('disconnected')
    }
    hub.publishTransientLive({ conversationId: 1, text: 'first', tools: [], updatedAt: 1 })
    hub.publishTransientLive({ conversationId: 1, text: 'second', tools: [], updatedAt: 2 })
    assert.equal(attempts, 1, 'nothing is sent to a stream that already failed')
    assert.equal(handle.goLive(), false)
    assert.equal(broken.closeCount, 1)
    assert.equal(hub.subscriberCount, 1)
    assert.deepEqual(peer.names(), ['snapshot', 'conversation.live', 'conversation.live.delta'])
    hub.close()
  })
})

describe('EventHub.openStream stream port', () => {
  it('handshake is `snapshot` carrying HelmxSnapshot; goLive releases buffered frames then live {seq, event} deltas', () => {
    const { hub, snapshotValue } = makeFixture()
    snapshotValue.conversations = [summary(1, 'person assist')]
    const sink = new RecordingEventSink()
    const handle = hub.openStream(sink)
    assert.equal(hub.subscriberCount, 1, 'subscription is live before the transport starts the stream')
    assert.equal(sink.frames.length, 0, 'nothing is delivered before the handshake is written')
    // Frames published between openStream and goLive buffer inside the kernel instead of racing the handshake.
    hub.publish('notification', { level: 'info', title: '你好' })
    assert.equal(sink.frames.length, 0)
    assert.equal(startStream(handle, sink), true)
    assert.deepEqual(sink.names(), ['snapshot', 'notification'])
    const snap = sink.frames[0]!.data as HelmxSnapshot
    assert.equal(snap.seq, 0)
    assert.equal(snap.conversations.length, 1)
    assert.equal(snap.conversations[0]?.title, 'person assist')
    assert.deepEqual(snap.pendingAsks, [])
    assert.deepEqual(snap.plugins, [])
    assert.equal(snap.bootId, hub.bootId)
    assert.equal(typeof (sink.frames[0]!.data as HelmxSnapshot).serverTime, 'number')
    hub.publish('notification', { level: 'info', title: 'live' })
    assert.deepEqual(sink.frames[2], {
      name: 'notification',
      data: { seq: 2, event: { type: 'notification', level: 'info', title: 'live' } },
      bytes: sink.frames[2]!.bytes,
    })
    assert.equal(new TextDecoder().decode(sink.frames[2]!.bytes), JSON.stringify({ seq: 2, event: { type: 'notification', level: 'info', title: 'live' } }))
    handle.close()
    assert.equal(hub.subscriberCount, 0)
    assert.equal(sink.closed, true, 'kernel-initiated close closes the transport sink')
  })

  it('close() is idempotent from either side: transport abort (sink closed, then handle.close) and repeated handle.close', () => {
    const { hub } = makeFixture()
    const sink = new RecordingEventSink()
    const handle = hub.openStream(sink)
    assert.equal(startStream(handle, sink), true)
    hub.publish('notification', { level: 'info', title: 'before' })
    assert.equal(sink.frames.length, 2)
    // Transport side tears down first (abort / cancel), then calls back into the handle.
    sink.close()
    handle.close()
    handle.close()
    assert.equal(hub.subscriberCount, 0, 'transport-initiated close unsubscribes')
    hub.publish('notification', { level: 'info', title: 'after close' })
    assert.equal(sink.frames.length, 2, 'closed stream delivers nothing further')
    assert.equal(sink.closed, true, 'sink close stays idempotent from both sides')

    const second = new RecordingEventSink()
    const liveHandle = hub.openStream(second)
    assert.equal(startStream(liveHandle, second), true)
    assert.equal(liveHandle.goLive(), true, 'goLive is idempotent while open')
    hub.close()
    assert.equal(second.closed, true, 'hub.close() closes connected sinks')
    assert.equal(second.closeCount, 1)
    assert.equal(liveHandle.goLive(), false, 'closed handle never goes live again')
    liveHandle.close()
    assert.equal(hub.subscriberCount, 0)
  })

  it('goLive() is idempotent while live: a second call attaches no second transient sender, so every transient frame is delivered once', () => {
    const { hub } = makeFixture()
    const senders = (hub as unknown as { transientStreamSenders: Set<unknown> }).transientStreamSenders
    const sink = new RecordingEventSink()
    const handle = hub.openStream(sink)
    assert.equal(startStream(handle, sink), true)
    assert.equal(senders.size, 1)
    assert.equal(handle.goLive(), true, 'second goLive is a no-op success')
    assert.equal(senders.size, 1, 'exactly one transient sender per live handle')
    hub.publishTransientLive({ conversationId: 7, text: 'a', tools: [], updatedAt: 1 })
    hub.publishTransientLive({ conversationId: 7, text: 'ab', tools: [], updatedAt: 2 })
    assert.deepEqual(sink.names(), ['snapshot', 'conversation.live', 'conversation.live.delta'], 'no duplicated transient frames')
    handle.close()
    assert.equal(senders.size, 0, 'close detaches the single sender')
  })

  it('a rejected transient frame closes the handle exactly once: no further delivery attempts, goLive never re-attaches', () => {
    const { hub } = makeFixture()
    const senders = (hub as unknown as { transientStreamSenders: Set<unknown> }).transientStreamSenders
    const sink = new RecordingEventSink()
    const accept = sink.send.bind(sink)
    // Handshake and durable frames are accepted; the first transient frame is rejected like an over-budget transport.
    sink.send = (frame) => (frame.name.startsWith('conversation.live') ? false : accept(frame))
    const handle = hub.openStream(sink)
    assert.equal(startStream(handle, sink), true)
    hub.publishTransientLive({ conversationId: 7, text: 'streaming', tools: [], updatedAt: 1 })
    assert.equal(sink.closed, true, 'rejected transient frame closes the stream')
    assert.equal(sink.closeCount, 1, 'close runs exactly once')
    assert.equal(hub.subscriberCount, 0)
    assert.equal(senders.size, 0, 'sender detached by the close')
    const attempts = sink.sendAttempts
    hub.publishTransientLive({ conversationId: 7, text: 'more', tools: [], updatedAt: 2 })
    hub.publish('notification', { level: 'info', title: 'durable after close' })
    assert.equal(sink.sendAttempts, attempts, 'nothing is delivered after the handle closed')
    assert.equal(handle.goLive(), false, 'closed handle never goes live again')
    assert.equal(senders.size, 0, 'goLive after close re-attaches nothing')
    handle.close()
    assert.equal(sink.closeCount, 1, 'explicit close after a backpressure close is a no-op')
  })

  it('goLive() after close() returns false and re-attaches nothing', () => {
    const { hub } = makeFixture()
    const senders = (hub as unknown as { transientStreamSenders: Set<unknown> }).transientStreamSenders
    const sink = new RecordingEventSink()
    const handle = hub.openStream(sink)
    assert.equal(startStream(handle, sink), true)
    assert.equal(senders.size, 1)
    handle.close()
    assert.equal(handle.goLive(), false)
    assert.equal(senders.size, 0)
    const attempts = sink.sendAttempts
    hub.publishTransientLive({ conversationId: 1, text: 'late', tools: [], updatedAt: 1 })
    hub.publish('notification', { level: 'info', title: 'late durable' })
    assert.equal(sink.sendAttempts, attempts, 'closed handle delivers neither transient nor durable frames')
    assert.equal(hub.subscriberCount, 0)
  })

  it('a rejected durable frame also detaches transient delivery without a transport callback', () => {
    const { hub } = makeFixture()
    const sink = new RejectingLiveSink()
    const handle = hub.openStream(sink)
    assert.ok(startStream(handle, sink))
    hub.publish('notification', { level: 'info', title: 'rejected' })
    hub.publishTransientLive({ conversationId: 2, text: 'later', tools: [], updatedAt: 2 })
    assert.equal(sink.liveSends, 1)
    assert.equal(sink.closeCount, 1)
    assert.equal(handle.goLive(), false)
    assert.equal(hub.subscriberCount, 0)
  })

  it('sink rejecting a live frame (over budget) evicts the subscription and closes the sink', () => {
    const { hub } = makeFixture()
    const sink = new RejectingLiveSink()
    const handle = hub.openStream(sink)
    hub.publish('notification', { level: 'info', title: 'buffered' })
    assert.equal(startStream(handle, sink), false, 'goLive reports closure when the sink rejects a buffered frame')
    assert.equal(hub.subscriberCount, 0, 'rejected delivery unsubscribes')
    assert.equal(sink.closed, true)
    assert.deepEqual(sink.names(), ['snapshot'], 'only the handshake reached the sink')
    hub.publish('notification', { level: 'info', title: 'dropped' })
    assert.equal(sink.liveSends, 1, 'no further delivery attempts after eviction')
  })
})

// ---------------------------------------------------------------------------
// Slow consumer during the buffered phase (frame-count cap)
// ---------------------------------------------------------------------------

describe('EventHub buffered-phase overflow', () => {
  it('re-entrant publishing during snapshot() overflowing the frame buffer closes the stream before any frame', () => {
    // Provider publishes 600 events synchronously during first call (>512 buffer cap).
    let reentrant = false
    const persisted: number[] = []
    const snapValue: HelmxSnapshot = { bootId: 'test-boot', seq: 0, conversations: [], pendingAsks: [], plugins: [], ui: [], pluginDocs: [] }
    const hub = new EventHub({
      initialSeq: 0,
      snapshot: () => {
        if (!reentrant) {
          reentrant = true
          for (let i = 0; i < 600; i++) hub.publish('notification', { level: 'info', title: `r${i}` })
        }
        return snapValue
      },
      persistSeq: (s) => persisted.push(s),
    })
    const sink = new RecordingEventSink()
    const handle = hub.openStream(sink)
    assert.equal(sink.closed, true, 'overflow closes the sink synchronously (client fetches a fresh snapshot)')
    assert.equal(hub.subscriberCount, 0, 'subscriber evicted after buffer overflow')
    assert.equal(startStream(handle, sink), false)
    assert.deepEqual(sink.frames, [], 'must never silently truncate the buffer and masquerade as a complete stream')
  })
})

// ---------------------------------------------------------------------------
// Atomic window: subscribe before taking the snapshot so no frames are lost
// ---------------------------------------------------------------------------

describe('EventHub atomic subscribe -> snapshot window', () => {
  it('events published during the window (higher seq) are buffered and delivered after the snapshot without loss or duplication', () => {
    // initialSeq matches snapshot.seq=5; a seq=6 event published before goLive must follow the snapshot exactly once.
    const { hub, snapshotValue } = makeFixture({ initialSeq: 5 })
    snapshotValue.conversations = [summary(1, 'race baseline')]
    const sink = new RecordingEventSink()
    const handle = hub.openStream(sink)
    hub.publish('notification', { level: 'warning', title: 'race event' })
    assert.equal(startStream(handle, sink), true)
    const snap = sink.frames[0]!.data as HelmxSnapshot
    assert.equal(snap.seq, 5)
    const eventFrames = sink.frames.slice(1)
    assert.equal(eventFrames.length, 1)
    assert.equal((eventFrames[0]!.data as HelmxEventFrame).seq, 6)
    assert.equal(((eventFrames[0]!.data as HelmxEventFrame).event as { title?: string }).title, 'race event')
    handle.close()
  })
})

// ---------------------------------------------------------------------------
// Redaction: snapshots and events
// ---------------------------------------------------------------------------

describe('EventHub redaction', () => {
  it('recursively redacts handshake snapshot fields: secret plaintext never appears', () => {
    const { hub, snapshotValue } = makeFixture()
    hub.redactFn = (t) => t.replaceAll('sk-secret', '[REDACTED]')
    snapshotValue.conversations = [{ ...summary(1, 'secret conversation'), doing: 'uploading sk-secret-token' }]
    const sink = new RecordingEventSink()
    const handle = hub.openStream(sink)
    assert.equal(startStream(handle, sink), true)
    const text = new TextDecoder().decode(sink.frames[0]!.bytes)
    assert.ok(!text.includes('sk-secret'), 'plaintext secret in snapshot must be redacted')
    assert.ok(text.includes('[REDACTED]'))
    handle.close()
  })

  it('recursively redacts published event payloads before serialization (safe with quotes/newlines)', () => {
    const { hub } = makeFixture()
    hub.redactFn = (t) => t.replaceAll('leak-me', '[REDACTED]')
    const sink = new RecordingEventSink()
    const handle = hub.openStream(sink)
    assert.equal(startStream(handle, sink), true)
    hub.publish('custom.progress', {
      note: 'value with "quotes" and leak-me',
      multi: 'line1\nleak-me\nline3',
      nested: { deep: { key_leak_me: 'x' } },
    })
    const frame = sink.frames[1]!.data as { event: { type: string; payload: Record<string, unknown> } }
    assert.equal(frame.event.type, 'custom.progress')
    assert.ok(!new TextDecoder().decode(sink.frames[1]!.bytes).includes('leak-me'), 'event payload must not leak plaintext secrets')
    handle.close()
  })

  it('snapshot containing non-JSON value (Date) throws HelmxError explicitly in currentSnapshot and from openStream without leaking the subscription', () => {
    const { hub, snapshotValue } = makeFixture()
    snapshotValue.conversations = [{ ...summary(1, 'x'), createdAt: new Date(0) as unknown as number }]
    assert.throws(() => hub.currentSnapshot(), /non-JSON objects/)
    const sink = new RecordingEventSink()
    assert.throws(() => hub.openStream(sink), /non-JSON objects/)
    assert.equal(hub.subscriberCount, 0, 'snapshot failure must unsubscribe')
    assert.equal(sink.closed, true, 'snapshot failure closes the sink so the transport never writes a stream')
  })
})

// ---------------------------------------------------------------------------
// Monotonic sequence assignment and event shapes
// ---------------------------------------------------------------------------

describe('EventHub.publish event shapes', () => {
  it('failed validation does not advance seq (no seq gaps); subsequent valid events stay contiguous', () => {
    const { hub, persistedSeqs } = makeFixture()
    hub.publish('notification', { level: 'info', title: 'a' })
    assert.equal(hub.seq, 1)
    assert.deepEqual(persistedSeqs, [1])
    assert.throws(() => hub.publish('conversation.deleted', { conversationId: 'NaN!' }))
    assert.equal(hub.seq, 1, 'failure must not advance memory seq')
    assert.deepEqual(persistedSeqs, [1], 'failure must not persist seq')
    hub.publish('conversation.deleted', { conversationId: 7 })
    assert.equal(hub.seq, 2)
    assert.deepEqual(persistedSeqs, [1, 2])
  })

  it('cyclic references in payload throw explicitly without silent fallback', () => {
    const { hub } = makeFixture()
    const cyclic: Record<string, unknown> = { self: null }
    cyclic['self'] = cyclic
    assert.throws(() => hub.publish('custom.x', cyclic), /free of cycles/)
    assert.equal(hub.seq, 0)
  })

  it('plugin.changed accepts both enveloped {type,plugin,ui} and unwrapped {plugin,ui}; rejects bare summary missing ui', () => {
    const { hub } = makeFixture()
    const plugin = {
      id: 'builtin:herdr',
      name: 'Herdr',
      enabled: true,
      hooks: [],
      actions: [],
      tools: [],
    }
    const ui = [
      { pluginId: 'builtin:herdr', surface: 'sidebar.item', spec: { id: 's1', label: 'Herdr' } },
    ]
    const frames: HelmxEventFrame[] = []
    const off = hub.subscribe((f) => frames.push(f))
    // Enveloped form (matching PluginHost emitEvent: {type, plugin, ui}).
    hub.publish('plugin.changed', { type: 'plugin.changed', plugin, ui })
    // Direct unwrapped {plugin, ui} form.
    hub.publish('plugin.changed', { plugin, ui })
    off()
    const e1 = frames[0]?.event as { type: string; plugin: { id: string }; ui: unknown[] }
    const e2 = frames[1]?.event as { type: string; plugin: { id: string }; ui: unknown[] }
    assert.equal(e1.type, 'plugin.changed')
    assert.equal(e1.plugin.id, 'builtin:herdr')
    assert.deepEqual(e1.ui, ui, 'enveloped form preserves ui list')
    assert.ok(!('type' in (e1.plugin as Record<string, unknown>)), 'envelope must not nest extra type under plugin')
    assert.equal(e2.type, 'plugin.changed')
    assert.equal(e2.plugin.id, 'builtin:herdr')
    assert.deepEqual(e2.ui, ui, 'direct form preserves ui list')
    // Legacy bare summary missing ui is rejected (no compatibility shims).
    assert.throws(() => hub.publish('plugin.changed', plugin), /plugin\.changed|invalid_event/)
    // Unload/disable emits empty ui list (client clears contributions for that plugin).
    hub.publish('plugin.changed', { plugin, ui: [] })
    const off2 = hub.subscribe(() => {})
    off2()
  })

  it('other core event types accept both enveloped and unwrapped shapes', () => {
    const { hub } = makeFixture()
    const conv = summary(3, 'dual shape')
    const frames: HelmxEventFrame[] = []
    const off = hub.subscribe((f) => frames.push(f))
    hub.publish('conversation.upsert', conv)
    hub.publish('conversation.upsert', { type: 'conversation.upsert', conversation: conv })
    hub.publish('conversation.deleted', { conversationId: 9 })
    hub.publish('conversation.deleted', { type: 'conversation.deleted', conversationId: 10 })
    off()
    const events = frames.map((f) => f.event)
    const up1 = events[0] as { conversation: { id: number } }
    const up2 = events[1] as { conversation: { id: number } }
    assert.equal(up1.conversation.id, 3)
    assert.equal(up2.conversation.id, 3)
    const del1 = events[2] as { conversationId: number }
    const del2 = events[3] as { conversationId: number }
    assert.equal(del1.conversationId, 9)
    assert.equal(del2.conversationId, 10)
  })

  it('conversation.upsert rejects invalid shapes without advancing seq (missing fields / wrong types / wrong optional field types)', () => {
    const { hub, persistedSeqs } = makeFixture()
    hub.publish('notification', { level: 'info', title: 'baseline' })
    assert.equal(hub.seq, 1)
    assert.throws(() => hub.publish('conversation.upsert', 'not-a-summary'), /conversation\.upsert|invalid_event/)
    assert.throws(() => hub.publish('conversation.upsert', { id: 1, profileId: 'assistant' }), /conversation\.upsert/)
    assert.throws(
      () => hub.publish('conversation.upsert', { ...summary(1, 'x'), status: 'busy' as never }),
      /conversation\.upsert/,
    )
    assert.throws(
      () => hub.publish('conversation.upsert', { ...summary(1, 'x'), id: 1.5 }),
      /conversation\.upsert/,
    )
    assert.throws(
      () => hub.publish('conversation.upsert', { ...summary(1, 'x'), tags: ['a', 2 as never] }),
      /conversation\.upsert/,
    )
    assert.throws(
      () => hub.publish('conversation.upsert', { ...summary(1, 'x'), ownedBy: 'alien' as never }),
      /conversation\.upsert/,
    )
    assert.throws(
      () => hub.publish('conversation.upsert', { ...summary(1, 'x'), ownedBy: 'bot' as never }),
      /conversation\.upsert/,
    )
    assert.throws(
      () => hub.publish('conversation.upsert', { ...summary(1, 'x'), parentConversationId: '7' as never }),
      /conversation\.upsert/,
    )
    assert.throws(
      () => hub.publish('conversation.upsert', { ...summary(1, 'x'), doing: 42 as never }),
      /conversation\.upsert/,
    )
    // Valid summary with optional fields passes unaffected.
    hub.publish('conversation.upsert', {
      ...summary(4, 'ok'),
      ownedBy: 'helmx',
      parentConversationId: 1,
      doing: 'bash: pnpm test',
    })
    assert.equal(hub.seq, 2)
    assert.deepEqual(persistedSeqs, [1, 2])
  })

  it('ask.upsert rejects invalid shapes without advancing seq (missing fields / invalid status / invalid field shapes)', () => {
    const { hub, persistedSeqs } = makeFixture()
    hub.publish('notification', { level: 'info', title: 'baseline' })
    const baseAsk = {
      id: 'ask-1',
      conversationId: 3,
      title: 'deploy approval',
      fields: [{ name: 'approve', label: 'allow deployment', type: 'confirm' }],
      status: 'pending',
      createdAt: 1_000,
    }
    assert.throws(() => hub.publish('ask.upsert', 'oops'), /ask\.upsert|invalid_event/)
    assert.throws(() => hub.publish('ask.upsert', { id: 'ask-1' }), /ask\.upsert/)
    assert.throws(() => hub.publish('ask.upsert', { ...baseAsk, status: 'expired' as never }), /ask\.upsert/)
    assert.throws(() => hub.publish('ask.upsert', { ...baseAsk, id: '' }), /ask\.upsert/)
    assert.throws(() => hub.publish('ask.upsert', { ...baseAsk, conversationId: 3.5 }), /ask\.upsert/)
    assert.throws(() => hub.publish('ask.upsert', { ...baseAsk, fields: [] }), /ask\.upsert/)
    assert.throws(
      () => hub.publish('ask.upsert', { ...baseAsk, fields: [{ name: 'x', label: 'X', type: 'radio' as never }] }),
      /ask\.upsert/,
    )
    assert.throws(
      () => hub.publish('ask.upsert', {
        ...baseAsk,
        fields: [{ name: 'env', label: 'environment', type: 'select' as never }],
      }),
      /ask\.upsert/,
    )
    assert.throws(
      () => hub.publish('ask.upsert', { ...baseAsk, expectedStateSeq: '3' as never }),
      /ask\.upsert/,
    )
    assert.throws(
      () => hub.publish('ask.upsert', { ...baseAsk, title: {} as never }),
      /ask\.upsert/,
    )
    assert.throws(
      () => hub.publish('ask.upsert', { ...baseAsk, title: { fr: 'Oui' } as never }),
      /ask\.upsert/,
    )
    assert.throws(
      () => hub.publish('ask.upsert', { ...baseAsk, title: { en: '   ' } }),
      /ask\.upsert/,
    )
    assert.throws(
      () =>
        hub.publish('ask.upsert', {
          ...baseAsk,
          fields: [
            {
              name: 'decision',
              label: { en: 'Decision', 'zh-CN': '审批决策' },
              type: 'select',
              options: [{ label: { en: '  ' }, value: 'approve' }],
            },
          ],
        }),
      /ask\.upsert/,
    )
    assert.equal(hub.seq, 1, 'invalid input must not advance seq')
    assert.deepEqual(persistedSeqs, [1])
    hub.publish('ask.upsert', { ...baseAsk, expectedStateSeq: 7, ownerPluginId: 'builtin:workflow' })
    hub.publish('ask.upsert', { ...baseAsk, id: 'ask-2', status: 'answered' as never })
    hub.publish('ask.upsert', {
      ...baseAsk,
      id: 'ask-3-i18n',
      title: { en: 'Plan Approval v1', 'zh-CN': '计划审批 v1' },
      description: { en: 'Summary', 'zh-CN': '摘要' },
      hint: { en: 'Reply in composer to send custom feedback', 'zh-CN': '可在输入框直接回复反馈' },
      fields: [
        {
          name: 'decision',
          label: { en: 'Decision', 'zh-CN': '审批决策' },
          type: 'choice',
          defaultValue: 'approve_handoff',
          options: [
            {
              label: { en: 'Approve & Hand Off', 'zh-CN': '批准并交接新上下文执行' },
              description: { en: 'Starts execution in a fresh context window', 'zh-CN': '开启全新上下文窗口执行' },
              value: 'approve_handoff',
            },
            {
              label: { en: 'Approve', 'zh-CN': '批准' },
              value: 'approve',
            },
          ],
        },
        {
          name: 'executionModel',
          label: { en: 'Execution Model', 'zh-CN': '执行模型' },
          type: 'model',
          defaultValue: '',
          thinkingLevelField: 'executionThinkingLevel',
        },
      ],
    })
    assert.equal(hub.seq, 4)

    assert.throws(
      () =>
        hub.publish('ask.upsert', {
          ...baseAsk,
          id: 'ask-bad-thinking-type',
          fields: [{ name: 'note', label: 'Note', type: 'text', thinkingLevelField: 'lvl' }],
        }),
      /thinkingLevelField/i,
    )
    assert.throws(
      () =>
        hub.publish('ask.upsert', {
          ...baseAsk,
          id: 'ask-bad-thinking-blank',
          fields: [{ name: 'm', label: 'M', type: 'model', thinkingLevelField: '  ' }],
        }),
      /thinkingLevelField/i,
    )

    assert.throws(
      () =>
        hub.publish('ask.upsert', {
          ...baseAsk,
          id: 'ask-bad-choice',
          fields: [{ name: 'decision', label: 'Decision', type: 'choice' }],
        }),
      /requires non-empty options/i,
    )
    assert.throws(
      () =>
        hub.publish('ask.upsert', {
          ...baseAsk,
          id: 'ask-bad-opt-desc',
          fields: [
            {
              name: 'decision',
              label: 'Decision',
              type: 'choice',
              options: [{ label: 'Go', value: 'go', description: { fr: 'Aller' } as never }],
            },
          ],
        }),
      /AskSpec-shaped|valid LocalizedText/i,
    )
    assert.throws(
      () =>
        hub.publish('ask.upsert', {
          ...baseAsk,
          id: 'ask-bad-hint',
          hint: {} as never,
        }),
      /AskSpec-shaped|valid LocalizedText/i,
    )
  })

  it('notification rejects invalid payloads without advancing seq (never coerces level/title)', () => {
    const { hub, persistedSeqs } = makeFixture()
    hub.publish('notification', { level: 'info', title: 'baseline' })
    assert.equal(hub.seq, 1)
    assert.throws(() => hub.publish('notification', { level: 'fatal', title: 'x' }), /notification|invalid_event/)
    assert.throws(() => hub.publish('notification', { title: 'missing level' }), /notification/)
    assert.throws(() => hub.publish('notification', { level: 'info' }), /notification/)
    assert.throws(() => hub.publish('notification', { level: 'info', title: '' }), /notification/)
    assert.throws(() => hub.publish('notification', { level: 'info', title: '   ' }), /notification/)
    assert.throws(() => hub.publish('notification', { level: 'info', title: {} }), /notification/)
    assert.throws(() => hub.publish('notification', { level: 'info', title: { en: '   ' } }), /notification/)
    assert.throws(() => hub.publish('notification', { level: 'info', title: { fr: 'bonjour' } as never }), /notification/)
    assert.throws(() => hub.publish('notification', { level: 'info', title: 42 as never }), /notification/)
    assert.throws(() => hub.publish('notification', { level: 'info', title: 'x', body: 1 as never }), /notification/)
    assert.throws(() => hub.publish('notification', { level: 'info', title: 'x', body: {} as never }), /notification/)
    assert.throws(
      () => hub.publish('notification', { level: 'info', title: 'x', conversationId: 1.5 }),
      /notification/,
    )
    assert.throws(
      () => hub.publish('notification', { level: 'info', title: 'x', conversationId: '3' as never }),
      /notification/,
    )
    assert.equal(hub.seq, 1, 'invalid input must not advance seq')
    assert.deepEqual(persistedSeqs, [1], 'invalid input must not persist seq')
    const frames: HelmxEventFrame[] = []
    const off = hub.subscribe((f) => frames.push(f))
    try {
      hub.publish('notification', { level: 'warning', title: 'only title' })
      hub.publish('notification', { level: 'error', title: 'full fields', body: 'details', conversationId: 9 })
      hub.publish('notification', {
        level: 'warning',
        title: { en: 'Auto-upgrade failed', 'zh-CN': '自动升级失败' },
        body: { en: 'Check node details', 'zh-CN': '查看节点详情' },
        view: 'nodes:mac',
      })
    } finally {
      off()
    }
    assert.deepEqual(frames.at(-1)?.event, {
      type: 'notification',
      level: 'warning',
      title: { en: 'Auto-upgrade failed', 'zh-CN': '自动升级失败' },
      body: { en: 'Check node details', 'zh-CN': '查看节点详情' },
      view: 'nodes:mac',
    })
    assert.equal(hub.seq, 4)
    assert.deepEqual(persistedSeqs, [1, 2, 3, 4])
  })

  it('node.changed accepts enveloped and unwrapped shapes, preserving complete NodeInfo including health and removed', () => {
    const { hub } = makeFixture()
    const frames: HelmxEventFrame[] = []
    const off = hub.subscribe((f) => frames.push(f))
    const node = {
      id: 'gpu-box',
      kind: 'byom',
      online: true,
      hostname: 'gpu',
      platform: 'linux',
      connectedAt: 1_000,
      lastSeenAt: 2_000,
      hubUrl: 'http://127.0.0.1:3202',
      health: {
        collectedAt: 1_999,
        uptimeSec: 42,
        loadAvg: [0.1, 0.2, 0.3] as [number, number, number],
        memFreeBytes: 1,
        memTotalBytes: 2,
        diskFreeBytes: 3,
        diskTotalBytes: 4,
      },
    }
    // Enveloped form (KernelRuntime form: {type, node}).
    hub.publish('node.changed', { type: 'node.changed', node })
    // Direct {node} form without envelope type.
    hub.publish('node.changed', { node: { ...node, online: false, lastSeenAt: 3_000 } })
    // removed: true (published by removeNode).
    hub.publish('node.changed', { type: 'node.changed', node: { id: 'gpu-box', kind: 'byom', online: false }, removed: true })
    off()
    assert.equal(frames.length, 3)
    const e1 = frames[0]?.event
    assert.ok(e1 && 'node' in e1)
    assert.equal(e1.type, 'node.changed')
    assert.equal(e1.node.id, 'gpu-box')
    assert.equal(e1.node.kind, 'byom')
    assert.equal(e1.node.online, true)
    assert.equal(e1.node.hostname, 'gpu')
    assert.equal(e1.node.health?.diskTotalBytes, 4, 'full NodeInfo including health is preserved')
    assert.equal('removed' in e1, false, 'omits removed when unset')
    const e2 = frames[1]?.event
    assert.ok(e2 && 'node' in e2)
    assert.equal(e2.node.online, false)
    assert.equal(e2.node.lastSeenAt, 3_000)
    const e3 = frames[2]?.event
    assert.ok(e3 && 'node' in e3)
    assert.equal(e3.node.id, 'gpu-box')
    assert.equal(e3.removed, true, 'removed: true passes through for Web list removal')
    assert.ok(!('payload' in e1), 'must not fall into CustomHelmxEvent payload wrapper')
  })

  it('node.changed rejects invalid inputs without advancing seq', () => {
    const { hub, persistedSeqs } = makeFixture()
    hub.publish('notification', { level: 'info', title: 'baseline' })
    assert.equal(hub.seq, 1)
    assert.throws(() => hub.publish('node.changed', { type: 'node.changed' }), /node\.changed|invalid_event/)
    assert.throws(() => hub.publish('node.changed', { node: { kind: 'byom', online: true } }), /node\.changed/)
    assert.throws(
      () => hub.publish('node.changed', { node: { id: 42 as unknown as string, kind: 'byom', online: true } }),
      /node\.changed/,
    )
    assert.throws(() => hub.publish('node.changed', { node: { id: '', kind: 'byom', online: true } }), /node\.changed/)
    assert.throws(
      () => hub.publish('node.changed', { node: { id: 'x', kind: 'ssh' as never, online: true } }),
      /node\.changed/,
    )
    assert.throws(
      () => hub.publish('node.changed', { node: { id: 'x', kind: 'byom', online: 'yes' as never } }),
      /node\.changed/,
    )
    assert.throws(
      () => hub.publish('node.changed', { node: { id: 'x', kind: 'byom', online: false }, removed: 'true' as never }),
      /removed/,
    )
    assert.throws(
      () => hub.publish('node.changed', { node: { id: 'x', kind: 'byom', online: true, installMode: 'dev' as never } }),
      /node\.changed/,
    )
    assert.throws(
      () =>
        hub.publish('node.changed', {
          node: {
            id: 'x',
            kind: 'byom',
            online: true,
            autoUpgrade: { status: 'bogus' as never, targetVersion: '0.2.0', attempts: 1, updatedAt: 1 },
          },
        }),
      /node\.changed/,
    )
    assert.throws(
      () =>
        hub.publish('node.changed', {
          node: {
            id: 'x',
            kind: 'byom',
            online: true,
            autoUpgrade: { status: 'failed', targetVersion: '0.2.0', attempts: 3, updatedAt: 1, exhausted: 'yes' as never },
          },
        }),
      /node\.changed/,
    )
    assert.throws(() => hub.publish('node.changed', 'gpu-box'), /node\.changed/)
    assert.equal(hub.seq, 1, 'invalid input must not advance seq')
    assert.deepEqual(persistedSeqs, [1], 'invalid input must not persist seq')
    hub.publish('node.changed', {
      node: {
        id: 'x',
        kind: 'byom',
        online: true,
        installMode: 'source',
        autoUpgrade: { status: 'source_skipped', targetVersion: '0.2.0', attempts: 0, updatedAt: 100, reason: 'source_mode' },
      },
    })
    hub.publish('node.changed', {
      node: {
        id: 'exhausted-node',
        kind: 'byom',
        online: true,
        installMode: 'release',
        autoUpgrade: {
          status: 'failed',
          targetVersion: '0.2.0',
          attempts: 3,
          updatedAt: 100,
          exhausted: true,
          reason: 'spawn npm ENOENT',
        },
      },
    })
    // Legacy node omitting installMode with unknown_mode autoUpgrade (and legacy NodeInfo omitting both fields) remain valid.
    hub.publish('node.changed', {
      node: {
        id: 'legacy-code2',
        kind: 'byom',
        online: true,
        autoUpgrade: {
          status: 'unknown_mode',
          targetVersion: '0.2.0',
          attempts: 0,
          updatedAt: 101,
          reason: 'unknown_mode: legacy node did not report installMode; restart or upgrade helmx-node manually once',
        },
      },
    })
    hub.publish('node.changed', {
      node: { id: 'legacy-minimal', kind: 'byom', online: true },
    })
    assert.equal(hub.seq, 5)
  })

  it('profile.changed accepts enveloped and unwrapped shapes, preserving the full Profile payload and removed flag', () => {
    const { hub } = makeFixture()
    const frames: HelmxEventFrame[] = []
    const off = hub.subscribe((f) => frames.push(f))
    const profile = {
      id: 'researcher',
      name: 'Researcher',
      model: 'openai/gpt-5',
      thinkingLevel: 'high',
      nodeId: 'local',
      cwd: '/root/code/helm',
      tags: ['team-a'],
      skills: ['git-commit'],
      restrictToCwd: false,
    }
    // Enveloped form (ProfileService publish form: {type, profile}).
    hub.publish('profile.changed', { type: 'profile.changed', profile })
    // Direct {profile} form without envelope type (update with scalar change).
    hub.publish('profile.changed', { profile: { ...profile, name: 'Senior Researcher' } })
    // removed: true (published by ProfileService.delete).
    hub.publish('profile.changed', { type: 'profile.changed', profile, removed: true })
    off()
    assert.equal(frames.length, 3)
    const e1 = frames[0]?.event
    assert.ok(e1 && 'profile' in e1)
    assert.equal(e1.type, 'profile.changed')
    assert.equal(e1.profile.id, 'researcher')
    assert.equal(e1.profile.name, 'Researcher')
    assert.deepEqual(e1.profile.skills, ['git-commit'], 'full Profile fields are preserved')
    assert.equal('removed' in e1, false, 'omits removed when unset')
    const e2 = frames[1]?.event
    assert.ok(e2 && 'profile' in e2)
    assert.equal(e2.profile.name, 'Senior Researcher')
    const e3 = frames[2]?.event
    assert.ok(e3 && 'profile' in e3)
    assert.equal(e3.removed, true, 'removed: true passes through for Web catalog refresh')
    assert.ok(!('payload' in e1), 'must not fall into CustomHelmxEvent payload wrapper')
  })

  it('profile.changed rejects invalid inputs without advancing seq', () => {
    const { hub, persistedSeqs } = makeFixture()
    hub.publish('notification', { level: 'info', title: 'baseline' })
    assert.equal(hub.seq, 1)
    assert.throws(() => hub.publish('profile.changed', { type: 'profile.changed' }), /profile\.changed|invalid_event/)
    assert.throws(() => hub.publish('profile.changed', { profile: { name: 'no id' } }), /profile\.changed/)
    assert.throws(
      () => hub.publish('profile.changed', { profile: { id: 42 as unknown as string } }),
      /profile\.changed/,
    )
    assert.throws(() => hub.publish('profile.changed', { profile: { id: '' } }), /profile\.changed/)
    assert.throws(
      () => hub.publish('profile.changed', { profile: { id: 'x', tags: 'team-a' as never } }),
      /profile\.changed/,
    )
    assert.throws(
      () => hub.publish('profile.changed', { profile: { id: 'x', skills: [7 as never] } }),
      /profile\.changed/,
    )
    assert.throws(
      () => hub.publish('profile.changed', { profile: { id: 'x' }, removed: 'true' as never }),
      /removed/,
    )
    assert.throws(() => hub.publish('profile.changed', 'researcher'), /profile\.changed/)
    assert.equal(hub.seq, 1, 'invalid input must not advance seq')
    assert.deepEqual(persistedSeqs, [1], 'invalid input must not persist seq')
    hub.publish('profile.changed', { profile: { id: 'x' } })
    assert.equal(hub.seq, 2)
  })

  it('unknown event types pass through as CustomHelmxEvent {type, payload} without posing as notifications', () => {
    const { hub } = makeFixture()
    const frames: HelmxEventFrame[] = []
    const off = hub.subscribe((f) => frames.push(f))
    hub.publish('workflow.progress', { step: 3, detail: { done: true } })
    hub.publish('herdr.pane.update', 'pane-2 info')
    hub.publish('notification', { level: 'error', title: 't' })
    off()
    assert.equal(frames.length, 3)
    const e1 = frames[0]?.event as { type: string; payload: unknown }
    assert.equal(e1.type, 'workflow.progress')
    assert.deepEqual(e1.payload, { step: 3, detail: { done: true } })
    const e2 = frames[1]?.event as { type: string; payload: unknown }
    assert.equal(e2.type, 'herdr.pane.update')
    assert.equal(e2.payload, 'pane-2 info')
    const core = frames[2]?.event as { type: string; title?: string; payload?: unknown }
    assert.equal(core.type, 'notification')
    assert.equal(core.title, 't')
    assert.equal(core.payload, undefined, 'notification does not carry payload field')
  })

  it('subscriber callback exception isolates failing subscriber without affecting peers', () => {
    const { hub } = makeFixture()
    const good: HelmxEventFrame[] = []
    const bad = (): void => {
      throw new Error('consumer boom')
    }
    hub.subscribe(bad)
    hub.subscribe((f) => good.push(f))
    assert.doesNotThrow(() => hub.publish('notification', { level: 'info', title: 'isolated' }))
    assert.equal(good.length, 1)
    assert.equal((good[0]?.event as { title?: string }).title, 'isolated')
  })
})

// ---------------------------------------------------------------------------
// sseStream: public programmatic consumer (the transport path is `openStream` above)
// ---------------------------------------------------------------------------

describe('EventHub.sseStream programmatic consumer', () => {
  it('returns unsubscribe handle; returning false unsubscribes and halts delivery', () => {
    const { hub } = makeFixture()
    const frames: SseFrame[] = []
    const sub = hub.sseStream((frame) => {
      frames.push(frame)
      return frames.length < 2 // return false after second frame
    })
    assert.equal(hub.subscriberCount, 1)
    hub.publish('notification', { level: 'info', title: 'one' })
    hub.publish('notification', { level: 'info', title: 'two' })
    assert.equal(hub.subscriberCount, 0, 'returning false auto-unsubscribes')
    hub.publish('notification', { level: 'info', title: 'three' })
    assert.equal(frames.length, 2)
    sub.unsubscribe() // idempotent
    assert.equal(hub.subscriberCount, 0)
  })
})

describe('EventHub transient conversation.live.delta protocol', () => {
  it('emits full conversation.live on baseline then compact LCP conversation.live.delta, resetting after terminal upsert/delete/inactive', () => {
    const { hub } = makeFixture()
    const inProcessFrames: Array<{ live: { text: string; rev?: number } }> = []
    const hostDispatched: Array<{ type: string; live?: { text: string; rev?: number } }> = []
    hub.subscribeTransientLive((f) => inProcessFrames.push(f))
    hub.setHostDispatcher((ev) => {
      hostDispatched.push(ev as { type: string; live?: { text: string; rev?: number } })
    })

    const sink = new RecordingEventSink()
    const handle = hub.openStream(sink)
    assert.equal(startStream(handle, sink), true)
    const frames = (): RecordedFrame[] => sink.frames.slice(1) // skip the snapshot handshake

    const longPrefix = 'A'.repeat(2000)
    // 1. First transient live -> full `conversation.live` with rev: 1
    hub.publishTransientLive({
      conversationId: 7,
      text: longPrefix,
      tools: [],
      generation: {
        taskId: 1,
        attempt: 1,
        message: { content: [{ type: 'text', text: longPrefix }], usage: { output: 100 } },
      },
      updatedAt: 1000,
    })
    // 2. Second transient live -> compact `conversation.live.delta` (baseRev: 1 -> rev: 2)
    hub.publishTransientLive({
      conversationId: 7,
      text: longPrefix + ' world',
      tools: [],
      generation: {
        taskId: 1,
        attempt: 1,
        message: { content: [{ type: 'text', text: longPrefix + ' world' }], usage: { output: 102 } },
      },
      updatedAt: 1100,
    })

    assert.equal(frames()[0]?.name, 'conversation.live')
    const f1 = frames()[0]!.data as { live: { text: string; rev?: number } }
    assert.equal(f1.live.rev, 1)
    assert.equal(f1.live.text.length, 2000)

    assert.equal(frames()[1]?.name, 'conversation.live.delta')
    const f2 = frames()[1]!.data as { delta: { baseRev: number; rev: number; text?: [number, string] } }
    assert.equal(f2.delta.baseRev, 1)
    assert.equal(f2.delta.rev, 2)
    assert.deepEqual(f2.delta.text, [2000, ' world'])
    assert.ok(frames()[1]!.bytes.byteLength < 400, 'delta frame must stay compact instead of resending 2KB prefix')

    // In-process listeners & host dispatcher still receive un-stamped full ConversationLive (no `rev`)
    assert.equal(inProcessFrames.length, 2)
    assert.equal(inProcessFrames[0]?.live.rev, undefined)
    assert.equal(inProcessFrames[1]?.live.text, longPrefix + ' world')
    assert.equal(hostDispatched[1]?.live?.rev, undefined)

    // Newly connecting client receives exact rev: 2 baseline in currentSnapshot() and resumed frame
    const snap = hub.currentSnapshot()
    const snapLive = snap.conversationLives?.find((l) => l.conversationId === 7)
    assert.equal(snapLive?.rev, 2)
    assert.equal(snapLive?.text, longPrefix + ' world')

    // 3. Terminal conversation.upsert clears delta baseline -> next live emits full `conversation.live` (rev: 3)
    hub.publish('conversation.upsert', { ...summary(7, 'done'), status: 'idle' })
    hub.publishTransientLive({ conversationId: 7, text: 'new turn', tools: [], updatedAt: 1200 })
    assert.equal(frames()[2]?.name, 'conversation.upsert', 'durable frames keep flowing on the same stream')
    assert.equal(frames()[3]?.name, 'conversation.live')
    assert.equal((frames()[3]!.data as { live: { rev?: number; text: string } }).live.rev, 3)
    assert.equal((frames()[3]!.data as { live: { rev?: number; text: string } }).live.text, 'new turn')

    // 4. Inactive live clears delta baseline -> subsequent active live emits full `conversation.live`
    hub.publishTransientLive({ conversationId: 7, text: '', tools: [], updatedAt: 1300 })
    hub.publishTransientLive({ conversationId: 7, text: 'after idle', tools: [], updatedAt: 1400 })
    assert.equal(frames()[4]?.name, 'conversation.live.delta')
    assert.equal(frames()[5]?.name, 'conversation.live')
    assert.equal((frames()[5]!.data as { live: { text: string } }).live.text, 'after idle')

    // 5. conversation.deleted clears rev and baseline completely
    hub.publish('conversation.deleted', { conversationId: 7 })
    assert.equal(hub.currentSnapshot().conversationLives, undefined)

    handle.close()
    hub.close()
  })

  it('transient senders attach on goLive and detach on close; the handshake carries the live baseline for later deltas', () => {
    const { hub } = makeFixture()
    // Live before subscribing: the snapshot handshake must carry the exact rev baseline ...
    hub.publishTransientLive({ conversationId: 1, text: 'streaming', tools: [], updatedAt: 1 })
    const sink = new RecordingEventSink()
    const handle = hub.openStream(sink)
    assert.equal(sink.frames.length, 0, 'nothing is delivered before the handshake is written')
    // (Transport contract: goLive() runs synchronously after openStream, so no transient baseline can drift in between.)
    assert.equal(startStream(handle, sink), true)
    assert.equal(((sink.frames[0]!.data as HelmxSnapshot).conversationLives?.[0] as { rev?: number } | undefined)?.rev, 1)
    // ... so the next transient frame is a compact delta against baseRev 1 instead of a full re-send.
    hub.publishTransientLive({ conversationId: 1, text: 'streaming more', tools: [], updatedAt: 2 })
    assert.deepEqual(sink.names(), ['snapshot', 'conversation.live.delta'])
    assert.equal(((sink.frames[1]!.data as { delta: { baseRev: number } }).delta).baseRev, 1)
    handle.close()
    const delivered = sink.frames.length
    hub.publishTransientLive({ conversationId: 1, text: 'after close', tools: [], updatedAt: 3 })
    assert.equal(sink.frames.length, delivered, 'closed stream receives no transient frames')
    const resumed = hub.openStream(new RecordingEventSink(), { afterSeq: 0, bootId: hub.bootId })
    assert.equal(resumed.replay.length, 0, 'transient frames never occupy ring slots')
    resumed.close()
    hub.close()
    assert.equal(hub.subscriberCount, 0)
  })
})

describe('EventHub internalPayload & dispatchInternalOnly', () => {
  it('dispatchInternalOnly validates & redacts and invokes hostDispatcher without advancing seq, ring, or SSE subscribers', () => {
    const { hub, persistedSeqs } = makeFixture({ initialSeq: 10 })
    hub.redactFn = (t) => t.replaceAll('SECRET_VAL', '[REDACTED]')
    const sseFrames: HelmxEventFrame[] = []
    const hostEvents: unknown[] = []
    hub.subscribe((frame) => sseFrames.push(frame))
    hub.setHostDispatcher((ev) => { hostEvents.push(ev) })

    hub.dispatchInternalOnly('conversation.entry', {
      conversationId: 3,
      entry: { id: '99', kind: 'pi.system', data: { token: 'SECRET_VAL' } },
    })

    assert.equal(hub.seq, 10, 'dispatchInternalOnly must not advance seq')
    assert.deepEqual(persistedSeqs, [], 'dispatchInternalOnly must not persist seq')
    assert.equal(sseFrames.length, 0, 'dispatchInternalOnly must not broadcast to SSE subscribers')
    assert.equal(hostEvents.length, 1)
    assert.equal(JSON.stringify(hostEvents[0]).includes('SECRET_VAL'), false, 'must redact secrets')
    assert.throws(
      () => hub.dispatchInternalOnly('conversation.entry', { conversationId: 'bad', entry: { id: '1', kind: 'pi.system' } }),
      /conversation\.entry requires/,
    )
    assert.equal(hub.seq, 10)
    hub.close()
  })

  it('publish with internalPayload sends payload to streams/ring and redacted internalPayload to hostDispatcher atomically', () => {
    const { hub, persistedSeqs } = makeFixture({ initialSeq: 5 })
    hub.redactFn = (t) => t.replaceAll('RAW_SECRET', '[REDACTED]')
    const sseFrames: HelmxEventFrame[] = []
    const hostEvents: unknown[] = []
    hub.subscribe((frame) => sseFrames.push(frame))
    hub.setHostDispatcher((ev) => { hostEvents.push(ev) })

    const sink = new RecordingEventSink()
    const handle = hub.openStream(sink)
    assert.equal(startStream(handle, sink), true)

    hub.publish(
      'conversation.entry',
      { conversationId: 2, entry: { id: '12', kind: 'pi.tool-result', data: { preview: 'short RAW_SECRET' } } },
      { internalPayload: { conversationId: 2, entry: { id: '12', kind: 'pi.tool-result', data: { full: 'full RAW_SECRET' } } } },
    )

    assert.equal(hub.seq, 6)
    assert.deepEqual(persistedSeqs, [6])
    assert.equal(sseFrames.length, 1)
    assert.deepEqual(
      (sseFrames[0]?.event as { entry?: { data?: unknown } }).entry?.data,
      { preview: 'short [REDACTED]' },
    )
    assert.deepEqual(
      ((sink.frames[1]!.data as HelmxEventFrame).event as { entry?: { data?: unknown } }).entry?.data,
      { preview: 'short [REDACTED]' },
    )
    assert.equal(hostEvents.length, 1)
    assert.deepEqual(
      (hostEvents[0] as { entry?: { data?: unknown } }).entry?.data,
      { full: 'full [REDACTED]' },
    )

    // Invalid internalPayload must fail BEFORE persisting or advancing seq or broadcasting SSE.
    assert.throws(
      () =>
        hub.publish(
          'conversation.entry',
          { conversationId: 2, entry: { id: '13', kind: 'pi.tool-result' } },
          { internalPayload: { conversationId: 'invalid', entry: { id: '13', kind: 'pi.tool-result' } } },
        ),
      /conversation\.entry requires/,
    )
    assert.equal(hub.seq, 6, 'atomic validation failure on internalPayload must not advance seq')
    assert.deepEqual(persistedSeqs, [6], 'atomic validation failure must not persist seq')
    assert.equal(sseFrames.length, 1, 'atomic validation failure must not broadcast SSE')
    assert.equal(sink.frames.length, 2)
    assert.equal(hostEvents.length, 1)

    // Replay ring serves projected payload on resume.
    handle.close()
    const replaySink = new RecordingEventSink()
    const resumed = hub.openStream(replaySink, { afterSeq: 5, bootId: hub.bootId })
    assert.deepEqual(resumed.handshake.map((f) => f.name), ['resumed'])
    assert.deepEqual(resumed.replay.map((f) => f.name), ['conversation.entry'])
    assert.equal(startStream(resumed, replaySink), true)
    assert.deepEqual(
      ((replaySink.frames[1]!.data as HelmxEventFrame).event as { entry?: { data?: unknown } }).entry?.data,
      { preview: 'short [REDACTED]' },
    )
    resumed.close()
    hub.close()
  })
})

describe('EventHub subscriber/stream diagnostic isolation (B9)', () => {
  it('emits diagnostics for throwing subscribers, transient streams/listeners, and sseStream/openStream consumers while preserving fault isolation', () => {
    const diagnostics: KernelDiagnosticEvent[] = []
    const secret = 'sk-events-diag-secret'
    const emitDiagnostic = createDiagnosticEmitter({
      sink: (event) => diagnostics.push(event),
      redact: (text) => text.replaceAll(secret, '[REDACTED]'),
    })
    const { hub } = makeFixture({ emitDiagnostic })

    // 1. publish(): throwing subscriber is isolated while healthy peer receives frame.
    const healthySubFrames: HelmxEventFrame[] = []
    const offBadSub = hub.subscribe(() => {
      throw new Error(`subscriber exploded: ${secret}`)
    })
    const offGoodSub = hub.subscribe((frame) => healthySubFrames.push(frame))
    assert.doesNotThrow(() => hub.publish('conversation.deleted', { conversationId: 42 }))
    assert.equal(healthySubFrames.length, 1)
    assert.equal(diagnostics.length, 1)
    assert.equal(diagnostics[0]!.level, 'error')
    assert.equal(diagnostics[0]!.source, 'events.subscriber')
    assert.match(diagnostics[0]!.message, /conversation\.deleted/)
    assert.equal(diagnostics[0]!.conversationId, 42)
    assert.ok(diagnostics[0]!.error?.includes('subscriber exploded: [REDACTED]'))
    assert.equal(diagnostics[0]!.error?.includes(secret), false)
    offBadSub()

    // 2. publishTransientLive(): throwing transient stream sender & listener both isolate and emit diagnostics.
    const sink = new RecordingEventSink()
    const handle = hub.openStream(sink)
    assert.equal(startStream(handle, sink), true)

    const internals = hub as unknown as { transientStreamSenders: Set<(frame: unknown) => void> }
    const brokenSender = (): void => {
      throw new Error('transient sender exploded')
    }
    internals.transientStreamSenders.add(brokenSender)

    const healthyTransient: number[] = []
    const offBadTransient = hub.subscribeTransientLive(() => {
      throw new Error('transient listener exploded')
    })
    const offGoodTransient = hub.subscribeTransientLive((f) => healthyTransient.push(f.live.conversationId))

    assert.doesNotThrow(() =>
      hub.publishTransientLive({
        conversationId: 7,
        text: 'streaming text',
        tools: [],
        updatedAt: 2_000,
      }),
    )
    assert.ok(sink.names().includes('conversation.live'))
    assert.deepEqual(healthyTransient, [7], 'healthy transient listener must still receive frame')

    const transientStreamDiag = diagnostics.find((d) => d.source === 'events.transient_stream')
    assert.ok(transientStreamDiag, 'throwing transient stream sender must emit events.transient_stream')
    assert.equal(transientStreamDiag.conversationId, 7)
    assert.match(transientStreamDiag.error ?? '', /transient sender exploded/)

    const transientListenerDiag = diagnostics.find((d) => d.source === 'events.transient_listener')
    assert.ok(transientListenerDiag, 'throwing transient listener must emit events.transient_listener')
    assert.equal(transientListenerDiag.conversationId, 7)
    assert.match(transientListenerDiag.error ?? '', /transient listener exploded/)

    internals.transientStreamSenders.delete(brokenSender)
    offBadTransient()
    offGoodTransient()
    handle.close()

    // 3. sseStream(): initial snapshot consume throw unsubscribes cleanly and emits events.stream_consumer.
    const countBeforeSnap = diagnostics.length
    assert.doesNotThrow(() =>
      hub.sseStream(() => {
        throw new Error('snapshot consumer exploded')
      }),
    )
    assert.equal(hub.subscriberCount, 1, 'only healthy subscriber remains after throwing snapshot consumer')
    assert.equal(diagnostics.length, countBeforeSnap + 1)
    assert.equal(diagnostics[countBeforeSnap]!.source, 'events.stream_consumer')
    assert.match(diagnostics[countBeforeSnap]!.message, /snapshot/)
    assert.match(diagnostics[countBeforeSnap]!.error ?? '', /snapshot consumer exploded/)

    // 4. openBufferedSubscription()/sseStream(): incremental frame consume throw unsubscribes and emits events.stream_consumer (not duplicate events.subscriber).
    let seenSnap = false
    hub.sseStream(() => {
      if (!seenSnap) {
        seenSnap = true
        return true
      }
      throw new Error('live consumer exploded')
    })
    assert.equal(hub.subscriberCount, 2)
    const countBeforeLive = diagnostics.length
    assert.doesNotThrow(() => hub.publish('conversation.upsert', summary(11, 'live diag')))
    assert.equal(hub.subscriberCount, 1, 'throwing sseStream consumer must be evicted')
    assert.equal(healthySubFrames.length, 2, 'healthy peer subscriber still receives frame')
    assert.equal(diagnostics.length, countBeforeLive + 1, 'stream consumer failure must emit one diagnostic without duplicating events.subscriber')
    assert.equal(diagnostics[countBeforeLive]!.source, 'events.stream_consumer')
    assert.match(diagnostics[countBeforeLive]!.message, /conversation\.upsert/)
    assert.equal(diagnostics[countBeforeLive]!.conversationId, 11)
    assert.match(diagnostics[countBeforeLive]!.error ?? '', /live consumer exploded/)

    // 5. A sink whose send() throws during the goLive buffered flush is isolated (diagnostic + eviction), never escaping goLive().
    const throwingSink: RecordingEventSink = Object.assign(new RecordingEventSink(), {
      send: (): never => {
        throw new Error('sink exploded')
      },
    })
    const sinkHandle = hub.openStream(throwingSink)
    hub.publish('conversation.upsert', summary(12, 'sink diag')) // buffered until goLive
    assert.equal(hub.subscriberCount, 2)
    const countBeforeSink = diagnostics.length
    assert.equal(sinkHandle.goLive(), false, 'sink throwing during the buffered flush closes the stream')
    assert.equal(hub.subscriberCount, 1, 'throwing sink must be evicted')
    assert.equal(diagnostics.length, countBeforeSink + 1)
    assert.equal(diagnostics[countBeforeSink]!.source, 'events.stream_consumer')
    assert.equal(diagnostics[countBeforeSink]!.conversationId, 12)
    assert.match(diagnostics[countBeforeSink]!.error ?? '', /sink exploded/)
    assert.equal(throwingSink.closed, true)

    // 6. Live delivery through publish() (openStream): a sink throwing on a live frame is evicted with exactly one
    //    events.stream_consumer diagnostic (never a duplicate events.subscriber) while the healthy peer still receives the frame.
    const liveSink: RecordingEventSink = Object.assign(new RecordingEventSink(), {
      send: (frame: { name: string }): boolean => {
        if (frame.name === 'snapshot') return true
        throw new Error('live sink exploded')
      },
    })
    const liveHandle = hub.openStream(liveSink)
    assert.equal(startStream(liveHandle, liveSink), true)
    const healthyBeforeLiveSink = healthySubFrames.length
    const countBeforeLiveSink = diagnostics.length
    assert.doesNotThrow(() => hub.publish('conversation.upsert', summary(13, 'live sink diag')))
    assert.equal(hub.subscriberCount, 1, 'throwing sink must be evicted')
    assert.equal(healthySubFrames.length, healthyBeforeLiveSink + 1, 'healthy peer subscriber still receives frame')
    assert.equal(diagnostics.length, countBeforeLiveSink + 1, 'stream consumer failure must emit one diagnostic without duplicating events.subscriber')
    assert.equal(diagnostics[countBeforeLiveSink]!.source, 'events.stream_consumer')
    assert.match(diagnostics[countBeforeLiveSink]!.message, /conversation\.upsert/)
    assert.equal(diagnostics[countBeforeLiveSink]!.conversationId, 13)
    assert.match(diagnostics[countBeforeLiveSink]!.error ?? '', /live sink exploded/)
    liveHandle.close()

    offGoodSub()
    hub.close()
  })
})
