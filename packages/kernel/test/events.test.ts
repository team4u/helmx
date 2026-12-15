/**
 * EventHub & SessionDocEventHub stream port contract tests: handoff ordering/overflow,
 * subscribe-before-snapshot atomic window, close/goLive idempotency & eviction, redaction,
 * monotonic seq, dual-shape event validation, transient `conversation.live(.delta)` protocol,
 * `internalPayload`/`dispatchInternalOnly`, and subscriber/stream diagnostic isolation.
 */
import { strict as assert } from 'node:assert'
import { describe, it } from 'vitest'
import type { ConversationSummary, HelmxEventFrame, HelmxSnapshot, SessionDocMultiplexFrame } from '@helmx/protocol'
import { createDiagnosticEmitter, type KernelDiagnosticEmitter, type KernelDiagnosticEvent } from '../src/runtime/diagnostics.js'
import { EventHub, SessionDocEventHub, type SseFrame, type SnapshotProvider } from '../src/runtime/events.js'
import { RecordingEventSink, RejectingLiveSink, startStream, type RecordedFrame } from './helpers/event-stream-sink.js'
import { makeConversationSummary } from './helpers.js'

const summary = (id: number, title: string, doing?: string): ConversationSummary =>
  makeConversationSummary({ id, title, createdAt: 1_000, updatedAt: 1_000, ...(doing !== undefined ? { doing } : {}) })

function makeFixture(opts?: { initialSeq?: number; emitDiagnostic?: KernelDiagnosticEmitter }) {
  const persistedSeqs: number[] = []
  const initialSeq = opts?.initialSeq ?? 0
  const snapshotValue: ReturnType<SnapshotProvider> = { seq: initialSeq, conversations: [], pendingAsks: [], plugins: [], ui: [], pluginDocs: [] }
  const hub = new EventHub({
    initialSeq,
    snapshot: () => snapshotValue,
    persistSeq: (seq) => persistedSeqs.push(seq),
    ...(opts?.emitDiagnostic !== undefined ? { emitDiagnostic: opts.emitDiagnostic } : {}),
  })
  return { hub, snapshotValue, persistedSeqs }
}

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

describe('event stream handoff, backpressure, and fault isolation', () => {
  it.each(['global', 'single', 'multiplex'] as const)('%s: preserves re-entrant order, drains full 512 backlog, and hands over 2000 chained frames', (mode) => {
    // 1. Re-entrant publish during drain
    {
      const sink = new RecordingEventSink()
      const { hub, docs, publish, stream } = openModeStream(mode, sink)
      const record = sink.send.bind(sink)
      sink.send = (f) => { const ok = record(f); if (sink.frames.length === 2) publish(); return ok }
      publish(); publish()
      assert.ok(startStream(stream, sink))
      publish(); stream.close()
      assert.deepEqual(deliveredSeqs(sink), [0, 1, 2, 3, 4])
      assert.equal(hub.subscriberCount + docs.subscriberCount, 0)
    }
    // 2. Full 512 backlog + 1 during drain
    {
      const sink = new RecordingEventSink()
      const { hub, docs, publish, stream } = openModeStream(mode, sink)
      for (let i = 0; i < 512; i++) publish()
      const record = sink.send.bind(sink)
      sink.send = (f) => { const ok = record(f); if (sink.frames.length === 2) publish(); return ok }
      assert.ok(startStream(stream, sink))
      assert.deepEqual(deliveredSeqs(sink), [0, ...Array.from({ length: 513 }, (_, i) => i + 1)])
      stream.close(); assert.equal(hub.subscriberCount + docs.subscriberCount, 0)
    }
    // 3. 2000 chained publishes
    {
      const sink = new RecordingEventSink()
      const { hub, docs, publish, stream } = openModeStream(mode, sink)
      const record = sink.send.bind(sink); let chained = 0
      sink.send = (f) => { const ok = record(f); if (ok && chained < 2_000) { chained++; publish() } return ok }
      publish()
      assert.ok(startStream(stream, sink)); stream.close()
      assert.equal(sink.frames.length, 2_002)
      assert.deepEqual(deliveredSeqs(sink).slice(1, 4), [1, 2, 3])
      assert.equal(deliveredSeqs(sink).at(-1), 2_001)
      assert.equal(hub.subscriberCount + docs.subscriberCount, 0)
    }
  })

  it('SessionDocEventHub: multiplex close during snapshot, throwing sink isolation, and shared-doc mutation safety', () => {
    // Multiplex close during snapshot
    const docs1 = new SessionDocEventHub()
    const sink1 = new RecordingEventSink()
    const targets = [1, 2].map((conversationId) => ({ pluginId: 'p', name: 'state', conversationId }))
    const s1 = docs1.openMultiplexStream(sink1, targets, {
      snapshot(target) { docs1.closeForConversation(2); return { seq: 0, doc: { ...target, value: null } } },
    })
    assert.equal(s1.goLive(), false); assert.equal(sink1.closeCount, 1); assert.equal(docs1.subscriberCount, 0)

    // Throwing sink ends only itself (replay & live)
    for (const live of [false, true]) {
      const docs = new SessionDocEventHub()
      const target = { pluginId: 'p', name: 'state', conversationId: 1 }
      const snap = () => ({ seq: 0, doc: { ...target, value: null } })
      const peer = new RecordingEventSink(); const sink = new RecordingEventSink()
      const record = sink.send.bind(sink)
      sink.send = (f) => { if (f.name !== 'snapshot') throw new Error('boom'); return record(f) }
      const stream = docs.openStream(sink, { target, snapshot: snap })
      assert.ok(startStream(docs.openStream(peer, { target, snapshot: snap }), peer))
      if (live) assert.ok(stream.goLive())
      docs.dispatch({ doc: { ...target, value: { n: 1 } } })
      assert.equal(stream.goLive(), false); assert.equal(sink.closeCount, 1)
      assert.equal(docs.subscriberCount, 1); assert.deepEqual(peer.names(), ['snapshot', 'plugin.session_doc.updated'])
      docs.close()
    }

    // Multiplex addresses subscribed tuple even if subscriber mutates doc
    const docs3 = new SessionDocEventHub()
    const t3 = { pluginId: 'p', name: 'state', conversationId: 1 }
    docs3.subscribe(t3, (f) => { (f.event as { doc: { conversationId: number } }).doc.conversationId = 2 })
    const sink3 = new RecordingEventSink()
    const s3 = docs3.openMultiplexStream(sink3, [t3], { snapshot: () => ({ seq: 0, doc: { ...t3, value: null } }) })
    assert.ok(startStream(s3, sink3))
    docs3.dispatch({ doc: { ...t3, value: { n: 1 } } })
    const upd = sink3.frames[1]!.data as SessionDocMultiplexFrame
    assert.equal(upd.action, 'updated'); assert.equal(upd.conversationId, 1); assert.deepEqual(upd.doc.value, { n: 1 })
    s3.close()
  })

  it('EventHub openStream lifecycle: handshake/buffered/live, atomic window, overflow, close/goLive idempotency, eviction, and sseStream', () => {
    // Handshake + buffered + live
    const { hub, snapshotValue } = makeFixture()
    snapshotValue.conversations = [summary(1, 'person assist')]
    const sink = new RecordingEventSink()
    const handle = hub.openStream(sink)
    assert.equal(hub.subscriberCount, 1); assert.equal(sink.frames.length, 0)
    hub.publish('notification', { level: 'info', title: '你好' })
    assert.equal(sink.frames.length, 0)
    assert.equal(startStream(handle, sink), true)
    assert.deepEqual(sink.names(), ['snapshot', 'notification'])
    const snap = sink.frames[0]!.data as HelmxSnapshot
    assert.equal(snap.seq, 0); assert.equal(snap.conversations[0]?.title, 'person assist')
    assert.equal(snap.bootId, hub.bootId); assert.equal(typeof snap.serverTime, 'number')
    hub.publish('notification', { level: 'info', title: 'live' })
    assert.equal(new TextDecoder().decode(sink.frames[2]!.bytes), JSON.stringify({ seq: 2, event: { type: 'notification', level: 'info', title: 'live' } }))

    // goLive idempotent -> single transient sender
    const senders = (hub as unknown as { transientStreamSenders: Set<unknown> }).transientStreamSenders
    assert.equal(senders.size, 1); assert.equal(handle.goLive(), true); assert.equal(senders.size, 1)
    hub.publishTransientLive({ conversationId: 7, text: 'a', tools: [], updatedAt: 1 })
    hub.publishTransientLive({ conversationId: 7, text: 'ab', tools: [], updatedAt: 2 })
    assert.deepEqual(sink.names(), ['snapshot', 'notification', 'notification', 'conversation.live', 'conversation.live.delta'])

    // Close idempotency & goLive after close
    sink.close(); handle.close(); handle.close()
    assert.equal(hub.subscriberCount, 0); assert.equal(senders.size, 0); assert.equal(handle.goLive(), false)
    const beforeClosed = sink.sendAttempts
    hub.publishTransientLive({ conversationId: 1, text: 'late', tools: [], updatedAt: 3 })
    hub.publish('notification', { level: 'info', title: 'after' })
    assert.equal(sink.sendAttempts, beforeClosed)

    // Rejected transient frame, rejected durable frame, rejected buffered frame, throwing transient sink, re-entrant transient close
    const tSink = new RecordingEventSink()
    const tAccept = tSink.send.bind(tSink)
    tSink.send = (f) => (f.name.startsWith('conversation.live') ? false : tAccept(f))
    const tHandle = hub.openStream(tSink); assert.equal(startStream(tHandle, tSink), true)
    hub.publishTransientLive({ conversationId: 7, text: 'x', tools: [], updatedAt: 4 })
    assert.equal(tSink.closed, true); assert.equal(tSink.closeCount, 1); assert.equal(hub.subscriberCount, 0); assert.equal(tHandle.goLive(), false)
    tHandle.close(); assert.equal(tSink.closeCount, 1)

    const rejLive = new RejectingLiveSink()
    const rlH = hub.openStream(rejLive); assert.ok(startStream(rlH, rejLive))
    hub.publish('notification', { level: 'info', title: 'rej' })
    hub.publishTransientLive({ conversationId: 2, text: 'later', tools: [], updatedAt: 5 })
    assert.equal(rejLive.liveSends, 1); assert.equal(rejLive.closeCount, 1); assert.equal(rlH.goLive(), false)

    const rejBuf = new RejectingLiveSink()
    const rbH = hub.openStream(rejBuf)
    hub.publish('notification', { level: 'info', title: 'buf' })
    assert.equal(startStream(rbH, rejBuf), false); assert.equal(hub.subscriberCount, 0); assert.deepEqual(rejBuf.names(), ['snapshot'])
    hub.publish('notification', { level: 'info', title: 'drop' }); assert.equal(rejBuf.liveSends, 1)

    // Re-entrant close during transient broadcast + throwing transient sink
    const late = new RejectingLiveSink(); const trig = new RecordingEventSink()
    const rec = trig.send.bind(trig)
    trig.send = (f) => { const ok = rec(f); if (f.name.startsWith('conversation.live')) hub.publish('notification', { level: 'info', title: 'x' }); return ok }
    const trigH = hub.openStream(trig); startStream(trigH, trig); startStream(hub.openStream(late), late)
    hub.publishTransientLive({ conversationId: 1, text: 's', tools: [], updatedAt: 6 })
    assert.equal(late.liveSends, 1); assert.equal(late.closeCount, 1); assert.equal(hub.subscriberCount, 1)
    trigH.close()

    const broken = new RecordingEventSink(); const peer = new RecordingEventSink()
    const brkH = hub.openStream(broken); startStream(brkH, broken); const pH = hub.openStream(peer); startStream(pH, peer)
    let attempts = 0; broken.send = () => { attempts++; throw new Error('disc') }
    hub.publishTransientLive({ conversationId: 99, text: 'first', tools: [], updatedAt: 7 })
    hub.publishTransientLive({ conversationId: 99, text: 'second', tools: [], updatedAt: 8 })
    assert.equal(attempts, 1); assert.equal(brkH.goLive(), false); assert.equal(broken.closeCount, 1)
    assert.deepEqual(peer.names(), ['snapshot', 'conversation.live', 'conversation.live.delta'])
    hub.close(); assert.equal(peer.closed, true); assert.equal(pH.goLive(), false)

    // Atomic subscribe -> snapshot window (initialSeq=5 -> seq=6)
    const win = makeFixture({ initialSeq: 5 })
    const wSink = new RecordingEventSink(); const wH = win.hub.openStream(wSink)
    win.hub.publish('notification', { level: 'warning', title: 'race' })
    assert.equal(startStream(wH, wSink), true)
    assert.equal((wSink.frames[0]!.data as HelmxSnapshot).seq, 5)
    assert.equal((wSink.frames[1]!.data as HelmxEventFrame).seq, 6)
    wH.close()

    // Buffered-phase overflow (>512 during snapshot)
    let reent = false
    const ovfHub = new EventHub({
      initialSeq: 0, persistSeq: () => {},
      snapshot: () => {
        if (!reent) { reent = true; for (let i = 0; i < 600; i++) ovfHub.publish('notification', { level: 'info', title: `r${i}` }) }
        return { bootId: 'b', seq: 0, conversations: [], pendingAsks: [], plugins: [], ui: [], pluginDocs: [] }
      },
    })
    const oSink = new RecordingEventSink(); const oH = ovfHub.openStream(oSink)
    assert.equal(oSink.closed, true); assert.equal(ovfHub.subscriberCount, 0); assert.equal(startStream(oH, oSink), false); assert.deepEqual(oSink.frames, [])

    // sseStream programmatic consumer returning false unsubscribes
    const sse = makeFixture(); const sFrames: SseFrame[] = []
    const sub = sse.hub.sseStream((f) => { sFrames.push(f); return sFrames.length < 2 })
    sse.hub.publish('notification', { level: 'info', title: 'one' })
    sse.hub.publish('notification', { level: 'info', title: 'two' })
    assert.equal(sse.hub.subscriberCount, 0)
    sse.hub.publish('notification', { level: 'info', title: 'three' })
    assert.equal(sFrames.length, 2); sub.unsubscribe()
  })
})

describe('EventHub redaction, shapes, and strict payload validation', () => {
  it('redacts snapshots and events, rejects non-JSON snapshots cleanly, and preserves contiguous seq on errors', () => {
    const { hub, snapshotValue, persistedSeqs } = makeFixture()
    hub.redactFn = (t) => t.replaceAll('sk-secret', '[REDACTED]').replaceAll('leak-me', '[REDACTED]')
    snapshotValue.conversations = [{ ...summary(1, 'sec'), doing: 'uploading sk-secret-token' }]
    const sink = new RecordingEventSink(); const h = hub.openStream(sink)
    assert.equal(startStream(h, sink), true)
    const snapTxt = new TextDecoder().decode(sink.frames[0]!.bytes)
    assert.ok(!snapTxt.includes('sk-secret') && snapTxt.includes('[REDACTED]'))

    hub.publish('custom.progress', { note: 'v "q" leak-me', multi: 'l1\nleak-me\nl3', nested: { a: 'x' } })
    assert.equal(new TextDecoder().decode(sink.frames[1]!.bytes).includes('leak-me'), false)
    h.close()

    // Non-JSON Date in snapshot throws without leaking subscription
    snapshotValue.conversations = [{ ...summary(1, 'x'), createdAt: new Date(0) as unknown as number }]
    assert.throws(() => hub.currentSnapshot(), /non-JSON objects/)
    const badSink = new RecordingEventSink()
    assert.throws(() => hub.openStream(badSink), /non-JSON objects/)
    assert.equal(hub.subscriberCount, 0); assert.equal(badSink.closed, true)

    // Contiguous seq & cyclic rejection
    const cyclic: Record<string, unknown> = {}; cyclic.self = cyclic
    assert.throws(() => hub.publish('custom.x', cyclic), /free of cycles/)
    assert.throws(() => hub.publish('conversation.deleted', { conversationId: 'NaN!' }))
    assert.equal(hub.seq, 1); assert.deepEqual(persistedSeqs, [1])
    hub.publish('conversation.deleted', { conversationId: 7 })
    assert.equal(hub.seq, 2); assert.deepEqual(persistedSeqs, [1, 2])
  })

  it('accepts dual enveloped/unwrapped core shapes and CustomHelmxEvent passthrough', () => {
    const { hub } = makeFixture()
    const frames: HelmxEventFrame[] = []
    const off = hub.subscribe((f) => frames.push(f))
    const plugin = { id: 'builtin:herdr', name: 'Herdr', enabled: true, hooks: [], actions: [], tools: [] }
    const ui = [{ pluginId: 'builtin:herdr', surface: 'sidebar.item', spec: { id: 's1', label: 'Herdr' } }]
    hub.publish('plugin.changed', { type: 'plugin.changed', plugin, ui })
    hub.publish('plugin.changed', { plugin, ui })
    assert.throws(() => hub.publish('plugin.changed', plugin), /plugin\.changed|invalid_event/)
    hub.publish('plugin.changed', { plugin, ui: [] })

    const conv = summary(3, 'dual')
    hub.publish('conversation.upsert', conv)
    hub.publish('conversation.upsert', { type: 'conversation.upsert', conversation: conv })
    hub.publish('conversation.deleted', { conversationId: 9 })
    hub.publish('conversation.deleted', { type: 'conversation.deleted', conversationId: 10 })

    const node = {
      id: 'gpu-box', kind: 'byom', online: true, hostname: 'gpu', platform: 'linux', connectedAt: 1_000, lastSeenAt: 2_000, hubUrl: 'http://127.0.0.1:3202',
      health: { collectedAt: 1_999, uptimeSec: 42, loadAvg: [0.1, 0.2, 0.3] as [number, number, number], memFreeBytes: 1, memTotalBytes: 2, diskFreeBytes: 3, diskTotalBytes: 4 },
    }
    hub.publish('node.changed', { type: 'node.changed', node })
    hub.publish('node.changed', { node: { ...node, online: false, lastSeenAt: 3_000 } })
    hub.publish('node.changed', { type: 'node.changed', node: { id: 'gpu-box', kind: 'byom', online: false }, removed: true })

    const profile = { id: 'researcher', name: 'Researcher', model: 'openai/gpt-5', thinkingLevel: 'high', nodeId: 'local', cwd: '/w', tags: ['a'], skills: ['git-commit'], restrictToCwd: false }
    hub.publish('profile.changed', { type: 'profile.changed', profile })
    hub.publish('profile.changed', { profile: { ...profile, name: 'Senior' } })
    hub.publish('profile.changed', { type: 'profile.changed', profile, removed: true })

    hub.publish('workflow.progress', { step: 3 })
    hub.publish('herdr.pane.update', 'pane-2')
    hub.publish('notification', { level: 'error', title: 't' })
    off()

    const evs = frames.map((f) => f.event as Record<string, any>)
    assert.deepEqual(evs[0]!.ui, ui); assert.equal('type' in evs[0]!.plugin, false); assert.deepEqual(evs[1]!.ui, ui)
    assert.equal(evs[3]!.conversation.id, 3); assert.equal(evs[4]!.conversation.id, 3)
    assert.equal(evs[5]!.conversationId, 9); assert.equal(evs[6]!.conversationId, 10)
    assert.equal(evs[7]!.node.health.diskTotalBytes, 4); assert.equal('removed' in evs[7]!, false); assert.equal('payload' in evs[7]!, false)
    assert.equal(evs[8]!.node.lastSeenAt, 3_000); assert.equal(evs[9]!.removed, true)
    assert.deepEqual(evs[10]!.profile.skills, ['git-commit']); assert.equal('removed' in evs[10]!, false); assert.equal('payload' in evs[10]!, false)
    assert.equal(evs[11]!.profile.name, 'Senior'); assert.equal(evs[12]!.removed, true)
    assert.deepEqual(evs[13], { type: 'workflow.progress', payload: { step: 3 } })
    assert.deepEqual(evs[14], { type: 'herdr.pane.update', payload: 'pane-2' })
    assert.equal(evs[15]!.payload, undefined)
  })

  it('rejects invalid conversation.upsert, ask.upsert, notification, node.changed, and profile.changed payloads without advancing seq', () => {
    const baseAsk = { id: 'ask-1', conversationId: 3, title: 'deploy', fields: [{ name: 'approve', label: 'ok', type: 'confirm' }], status: 'pending', createdAt: 1_000 }
    const invalidTables: Array<[string, RegExp, unknown[]]> = [
      ['conversation.upsert', /conversation\.upsert|invalid_event/, [
        'not-a-summary', { id: 1, profileId: 'assistant' },
        { ...summary(1, 'x'), status: 'busy' }, { ...summary(1, 'x'), id: 1.5 },
        { ...summary(1, 'x'), tags: ['a', 2] }, { ...summary(1, 'x'), ownedBy: 'alien' },
        { ...summary(1, 'x'), ownedBy: 'bot' }, { ...summary(1, 'x'), parentConversationId: '7' },
        { ...summary(1, 'x'), doing: 42 },
      ]],
      ['ask.upsert', /ask\.upsert|invalid_event|thinkingLevelField|requires non-empty options|AskSpec-shaped|valid LocalizedText/i, [
        'oops', { id: 'ask-1' }, { ...baseAsk, status: 'expired' }, { ...baseAsk, id: '' }, { ...baseAsk, conversationId: 3.5 },
        { ...baseAsk, fields: [] }, { ...baseAsk, fields: [{ name: 'x', label: 'X', type: 'radio' }] },
        { ...baseAsk, fields: [{ name: 'env', label: 'e', type: 'select' }] }, { ...baseAsk, expectedStateSeq: '3' },
        { ...baseAsk, title: {} }, { ...baseAsk, title: { fr: 'Oui' } }, { ...baseAsk, title: { en: '   ' } },
        { ...baseAsk, fields: [{ name: 'd', label: { en: 'D', 'zh-CN': '审' }, type: 'select', options: [{ label: { en: '  ' }, value: 'a' }] }] },
        { ...baseAsk, fields: [{ name: 'note', label: 'N', type: 'text', thinkingLevelField: 'lvl' }] },
        { ...baseAsk, fields: [{ name: 'm', label: 'M', type: 'model', thinkingLevelField: '  ' }] },
        { ...baseAsk, fields: [{ name: 'd', label: 'D', type: 'choice' }] },
        { ...baseAsk, fields: [{ name: 'd', label: 'D', type: 'choice', options: [{ label: 'Go', value: 'go', description: { fr: 'Aller' } }] }] },
        { ...baseAsk, hint: {} },
      ]],
      ['notification', /notification|invalid_event/, [
        { level: 'fatal', title: 'x' }, { title: 'no level' }, { level: 'info' }, { level: 'info', title: '' },
        { level: 'info', title: '   ' }, { level: 'info', title: {} }, { level: 'info', title: { en: '   ' } },
        { level: 'info', title: { fr: 'bonjour' } }, { level: 'info', title: 42 }, { level: 'info', title: 'x', body: 1 },
        { level: 'info', title: 'x', body: {} }, { level: 'info', title: 'x', conversationId: 1.5 }, { level: 'info', title: 'x', conversationId: '3' },
      ]],
      ['node.changed', /node\.changed|invalid_event|removed/, [
        { type: 'node.changed' }, { node: { kind: 'byom', online: true } }, { node: { id: 42, kind: 'byom', online: true } },
        { node: { id: '', kind: 'byom', online: true } }, { node: { id: 'x', kind: 'ssh', online: true } },
        { node: { id: 'x', kind: 'byom', online: 'yes' } }, { node: { id: 'x', kind: 'byom', online: false }, removed: 'true' },
        { node: { id: 'x', kind: 'byom', online: true, installMode: 'dev' } },
        { node: { id: 'x', kind: 'byom', online: true, autoUpgrade: { status: 'bogus', targetVersion: '0.2.0', attempts: 1, updatedAt: 1 } } },
        { node: { id: 'x', kind: 'byom', online: true, autoUpgrade: { status: 'failed', targetVersion: '0.2.0', attempts: 3, updatedAt: 1, exhausted: 'yes' } } },
        'gpu-box',
      ]],
      ['profile.changed', /profile\.changed|invalid_event|removed/, [
        { type: 'profile.changed' }, { profile: { name: 'no id' } }, { profile: { id: 42 } }, { profile: { id: '' } },
        { profile: { id: 'x', tags: 'team-a' } }, { profile: { id: 'x', skills: [7] } }, { profile: { id: 'x' }, removed: 'true' }, 'researcher',
      ]],
    ]

    const { hub, persistedSeqs } = makeFixture()
    hub.publish('notification', { level: 'info', title: 'baseline' })
    for (const [type, pat, payloads] of invalidTables) {
      for (const bad of payloads) assert.throws(() => hub.publish(type, bad), pat)
    }
    assert.equal(hub.seq, 1); assert.deepEqual(persistedSeqs, [1])

    // Valid optional & i18n shapes succeed
    const frames: HelmxEventFrame[] = []
    const off = hub.subscribe((f) => frames.push(f))
    hub.publish('conversation.upsert', { ...summary(4, 'ok'), ownedBy: 'helmx', parentConversationId: 1, doing: 'bash' })
    hub.publish('ask.upsert', { ...baseAsk, expectedStateSeq: 7, ownerPluginId: 'builtin:workflow' })
    hub.publish('ask.upsert', { ...baseAsk, id: 'ask-2', status: 'answered' as never })
    hub.publish('ask.upsert', {
      ...baseAsk, id: 'ask-3', title: { en: 'Plan', 'zh-CN': '计划' }, description: { en: 'Sum', 'zh-CN': '摘' }, hint: { en: 'Reply', 'zh-CN': '回复' },
      fields: [
        { name: 'd', label: { en: 'D', 'zh-CN': '决' }, type: 'choice', defaultValue: 'a', options: [{ label: { en: 'A', 'zh-CN': '甲' }, description: { en: 'Desc', 'zh-CN': '明' }, value: 'a' }] },
        { name: 'm', label: { en: 'M', 'zh-CN': '模' }, type: 'model', defaultValue: '', thinkingLevelField: 'lvl' },
      ],
    })
    hub.publish('notification', { level: 'warning', title: { en: 'Fail', 'zh-CN': '失败' }, body: { en: 'Check', 'zh-CN': '查看' }, view: 'nodes:mac' })
    hub.publish('node.changed', { node: { id: 'x', kind: 'byom', online: true, installMode: 'source', autoUpgrade: { status: 'source_skipped', targetVersion: '0.2.0', attempts: 0, updatedAt: 100, reason: 'source_mode' } } })
    hub.publish('node.changed', { node: { id: 'e', kind: 'byom', online: true, installMode: 'release', autoUpgrade: { status: 'failed', targetVersion: '0.2.0', attempts: 3, updatedAt: 100, exhausted: true, reason: 'ENOENT' } } })
    hub.publish('node.changed', { node: { id: 'l1', kind: 'byom', online: true, autoUpgrade: { status: 'unknown_mode', targetVersion: '0.2.0', attempts: 0, updatedAt: 101, reason: 'legacy' } } })
    hub.publish('node.changed', { node: { id: 'l2', kind: 'byom', online: true } })
    hub.publish('profile.changed', { profile: { id: 'x' } })
    off()
    assert.equal(hub.seq, 11)
    assert.deepEqual(frames[4]!.event, { type: 'notification', level: 'warning', title: { en: 'Fail', 'zh-CN': '失败' }, body: { en: 'Check', 'zh-CN': '查看' }, view: 'nodes:mac' })
  })
})

describe('EventHub transient delta, internalPayload/dispatchInternalOnly, and B9 diagnostic isolation', () => {
  it('transient conversation.live.delta LCP compression, baseline resets, and snapshot handshake baseline', () => {
    const { hub } = makeFixture()
    const inProc: Array<{ live: { text: string; rev?: number } }> = []
    const hostEvs: Array<{ type: string; live?: { text: string; rev?: number } }> = []
    hub.subscribeTransientLive((f) => inProc.push(f))
    hub.setHostDispatcher((ev) => { hostEvs.push(ev as never) })
    const sink = new RecordingEventSink(); const h = hub.openStream(sink); assert.ok(startStream(h, sink))
    const frames = (): RecordedFrame[] => sink.frames.slice(1)

    const longPrefix = 'A'.repeat(2000)
    hub.publishTransientLive({ conversationId: 7, text: longPrefix, tools: [], generation: { taskId: 1, attempt: 1, message: { content: [{ type: 'text', text: longPrefix }], usage: { output: 100 } } }, updatedAt: 1000 })
    hub.publishTransientLive({ conversationId: 7, text: longPrefix + ' world', tools: [], generation: { taskId: 1, attempt: 1, message: { content: [{ type: 'text', text: longPrefix + ' world' }], usage: { output: 102 } } }, updatedAt: 1100 })
    assert.equal(frames()[0]!.name, 'conversation.live'); assert.equal((frames()[0]!.data as any).live.rev, 1)
    assert.equal(frames()[1]!.name, 'conversation.live.delta')
    assert.deepEqual((frames()[1]!.data as any).delta.text, [2000, ' world'])
    assert.ok(frames()[1]!.bytes.byteLength < 400)
    assert.equal(inProc[0]!.live.rev, undefined); assert.equal(hostEvs[1]!.live?.rev, undefined)
    assert.equal(hub.currentSnapshot().conversationLives?.find((l) => l.conversationId === 7)?.rev, 2)

    // New stream inherits rev=2 in handshake so next transient is a delta against baseRev=2
    const sink2 = new RecordingEventSink(); const h2 = hub.openStream(sink2); assert.ok(startStream(h2, sink2))
    assert.equal((sink2.frames[0]!.data as HelmxSnapshot).conversationLives?.[0]?.rev, 2)
    hub.publishTransientLive({ conversationId: 7, text: longPrefix + ' world!', tools: [], updatedAt: 1150 })
    assert.equal(sink2.frames[1]!.name, 'conversation.live.delta'); assert.equal((sink2.frames[1]!.data as any).delta.baseRev, 2)
    h2.close()

    // Terminal upsert resets baseline; inactive resets baseline; delete clears conversationLives; transient never enters ring
    hub.publish('conversation.upsert', { ...summary(7, 'done'), status: 'idle' })
    hub.publishTransientLive({ conversationId: 7, text: 'new turn', tools: [], updatedAt: 1200 })
    assert.equal(frames()[4]!.name, 'conversation.live'); assert.equal((frames()[4]!.data as any).live.rev, 4)
    hub.publishTransientLive({ conversationId: 7, text: '', tools: [], updatedAt: 1300 })
    hub.publishTransientLive({ conversationId: 7, text: 'after idle', tools: [], updatedAt: 1400 })
    assert.equal(frames()[5]!.name, 'conversation.live.delta'); assert.equal(frames()[6]!.name, 'conversation.live')
    hub.publish('conversation.deleted', { conversationId: 7 })
    assert.equal(hub.currentSnapshot().conversationLives, undefined)
    const res = hub.openStream(new RecordingEventSink(), { afterSeq: hub.seq, bootId: hub.bootId })
    assert.equal(res.replay.length, 0); res.close(); h.close(); hub.close()
  })

  it('dispatchInternalOnly and publish({ internalPayload }) enforce validation, redaction, atomicity, and ring projection', () => {
    const { hub, persistedSeqs } = makeFixture({ initialSeq: 10 })
    hub.redactFn = (t) => t.replaceAll('SECRET_VAL', '[REDACTED]').replaceAll('RAW_SECRET', '[REDACTED]')
    const sse: HelmxEventFrame[] = []; const host: unknown[] = []
    hub.subscribe((f) => sse.push(f)); hub.setHostDispatcher((ev) => { host.push(ev) })

    hub.dispatchInternalOnly('conversation.entry', { conversationId: 3, entry: { id: '99', kind: 'pi.system', data: { token: 'SECRET_VAL' } } })
    assert.equal(hub.seq, 10); assert.deepEqual(persistedSeqs, []); assert.equal(sse.length, 0); assert.equal(host.length, 1)
    assert.equal(JSON.stringify(host[0]).includes('SECRET_VAL'), false)
    assert.throws(() => hub.dispatchInternalOnly('conversation.entry', { conversationId: 'bad', entry: { id: '1', kind: 'pi.system' } }), /conversation\.entry requires/)

    const sink = new RecordingEventSink(); const h = hub.openStream(sink); assert.ok(startStream(h, sink))
    hub.publish('conversation.entry', { conversationId: 2, entry: { id: '12', kind: 'pi.tool-result', data: { preview: 'short RAW_SECRET' } } }, {
      internalPayload: { conversationId: 2, entry: { id: '12', kind: 'pi.tool-result', data: { full: 'full RAW_SECRET' } } },
    })
    assert.equal(hub.seq, 11); assert.deepEqual(persistedSeqs, [11])
    assert.deepEqual((sse[0]!.event as any).entry.data, { preview: 'short [REDACTED]' })
    assert.deepEqual((host[1] as any).entry.data, { full: 'full [REDACTED]' })

    assert.throws(() => hub.publish('conversation.entry', { conversationId: 2, entry: { id: '13', kind: 'pi.tool-result' } }, {
      internalPayload: { conversationId: 'invalid', entry: { id: '13', kind: 'pi.tool-result' } },
    }), /conversation\.entry requires/)
    assert.equal(hub.seq, 11); assert.equal(sse.length, 1); assert.equal(host.length, 2)

    h.close()
    const rSink = new RecordingEventSink(); const res = hub.openStream(rSink, { afterSeq: 10, bootId: hub.bootId })
    assert.deepEqual(res.handshake.map((f) => f.name), ['resumed']); assert.deepEqual(res.replay.map((f) => f.name), ['conversation.entry'])
    assert.ok(startStream(res, rSink)); assert.deepEqual((rSink.frames[1]!.data as any).event.entry.data, { preview: 'short [REDACTED]' })
    res.close(); hub.close()
  })

  it('B9 diagnostic isolation across hostile subscribers, transient senders/listeners, sseStream, and throwing sinks', () => {
    const diags: KernelDiagnosticEvent[] = []
    const secret = 'sk-events-diag-secret'
    const { hub } = makeFixture({ emitDiagnostic: createDiagnosticEmitter({ sink: (e) => diags.push(e), redact: (t) => t.replaceAll(secret, '[REDACTED]') }) })
    const hostEvs: unknown[] = []; const good: HelmxEventFrame[] = []
    hub.setHostDispatcher((e) => { hostEvs.push(e) })

    // 1. Hostile subscriber corrupting event & throwing still attributes conversationId and delivers to peers & host
    const offBad = hub.subscribe((f) => {
      if (f.event.type === 'conversation.upsert') (f.event as { conversation: unknown }).conversation = null
      throw new Error(`sub boom: ${secret}`)
    })
    const offGood = hub.subscribe((f) => good.push(f))
    assert.doesNotThrow(() => hub.publish('conversation.upsert', summary(7, 'ok')))
    assert.doesNotThrow(() => hub.publish('ask.upsert', { id: 'a1', conversationId: 9, title: 't', fields: [{ name: 'k', label: 'l', type: 'confirm' }], status: 'pending', createdAt: 1 }))
    assert.equal(good.length, 2); assert.equal(hostEvs.length, 2)
    assert.equal(diags[0]!.source, 'events.subscriber'); assert.equal(diags[0]!.conversationId, 7)
    assert.ok(diags[0]!.error?.includes('sub boom: [REDACTED]') && !diags[0]!.error?.includes(secret))
    assert.equal(diags[1]!.conversationId, 9)
    offBad()

    // 2. Transient sender & listener throws isolate and emit distinct diagnostics
    const sink = new RecordingEventSink(); const h = hub.openStream(sink); assert.ok(startStream(h, sink))
    const senders = (hub as unknown as { transientStreamSenders: Set<(f: unknown) => void> }).transientStreamSenders
    const badSender = () => { throw new Error('transient sender exploded') }
    senders.add(badSender)
    const healthyT: number[] = []
    const offBT = hub.subscribeTransientLive(() => { throw new Error('transient listener exploded') })
    const offGT = hub.subscribeTransientLive((f) => healthyT.push(f.live.conversationId))
    assert.doesNotThrow(() => hub.publishTransientLive({ conversationId: 7, text: 'hi', tools: [], updatedAt: 2_000 }))
    assert.ok(sink.names().includes('conversation.live')); assert.deepEqual(healthyT, [7])
    assert.ok(diags.some((d) => d.source === 'events.transient_stream' && d.conversationId === 7))
    assert.ok(diags.some((d) => d.source === 'events.transient_listener' && d.conversationId === 7))
    senders.delete(badSender); offBT(); offGT(); h.close()

    // 3. sseStream snapshot throw + live throw -> single events.stream_consumer diagnostic
    const cSnap = diags.length
    assert.doesNotThrow(() => hub.sseStream(() => { throw new Error('snap boom') }))
    assert.equal(hub.subscriberCount, 1); assert.equal(diags[cSnap]!.source, 'events.stream_consumer')

    let seenSnap = false
    hub.sseStream(() => { if (!seenSnap) { seenSnap = true; return true } throw new Error('live boom') })
    const cLive = diags.length
    assert.doesNotThrow(() => hub.publish('conversation.upsert', summary(11, 'd')))
    assert.equal(hub.subscriberCount, 1); assert.equal(diags.length, cLive + 1)
    assert.equal(diags[cLive]!.source, 'events.stream_consumer'); assert.equal(diags[cLive]!.conversationId, 11)

    // 4. Sink throwing during buffered goLive flush & during live publish
    const throwBuf = Object.assign(new RecordingEventSink(), { send: (): never => { throw new Error('buf sink') } })
    const tbH = hub.openStream(throwBuf)
    hub.publish('conversation.upsert', summary(12, 'b'))
    const cBuf = diags.length
    assert.equal(tbH.goLive(), false); assert.equal(hub.subscriberCount, 1); assert.equal(throwBuf.closed, true)
    assert.equal(diags[cBuf]!.source, 'events.stream_consumer'); assert.equal(diags[cBuf]!.conversationId, 12)

    const throwLive = Object.assign(new RecordingEventSink(), { send: (f: { name: string }): boolean => { if (f.name === 'snapshot') return true; throw new Error('live sink') } })
    const tlH = hub.openStream(throwLive); assert.ok(startStream(tlH, throwLive))
    const cLS = diags.length
    assert.doesNotThrow(() => hub.publish('conversation.upsert', summary(13, 'l')))
    assert.equal(hub.subscriberCount, 1); assert.equal(diags.length, cLS + 1)
    assert.equal(diags[cLS]!.source, 'events.stream_consumer'); assert.equal(diags[cLS]!.conversationId, 13)
    tlH.close(); offGood(); hub.close()
  })
})
