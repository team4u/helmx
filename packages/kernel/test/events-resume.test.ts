import { strict as assert } from 'node:assert'
import { describe, it } from 'vitest'
import {
  HelmxError,
  type ConversationSummary,
  type HelmxEventFrame,
  type HelmxResumedFrame,
  type HelmxSnapshot,
} from '@helmx/protocol'
import { EventHub, type EventResumeCredentials, type HostDispatchedEvent } from '../src/runtime/events.js'
import { SecretStash } from '../src/services/secret-stash.js'
import { RecordingEventSink, startStream, type RecordedFrame } from './helpers/event-stream-sink.js'
import { waitFor } from './helpers.js'

function makeHub(opts?: {
  bootId?: string
  initialSeq?: number
  ringMaxFrames?: number
  ringMaxBytes?: number
  persistSeq?: (seq: number) => void
}) {
  const persisted: number[] = []
  const hub = new EventHub({
    initialSeq: opts?.initialSeq ?? 0,
    bootId: opts?.bootId,
    snapshot: () => ({ seq: opts?.initialSeq ?? 0, conversations: [], pendingAsks: [], plugins: [], ui: [], pluginDocs: [] }),
    persistSeq: opts?.persistSeq ?? ((seq) => persisted.push(seq)),
    ...(opts?.ringMaxFrames !== undefined ? { ringMaxFrames: opts.ringMaxFrames } : {}),
    ...(opts?.ringMaxBytes !== undefined ? { ringMaxBytes: opts.ringMaxBytes } : {}),
  })
  return { hub, persisted }
}

function connect(hub: EventHub, resume?: EventResumeCredentials) {
  const sink = new RecordingEventSink()
  const handle = hub.openStream(sink, resume)
  startStream(handle, sink)
  return { handle, sink, frames: sink.frames, abort: () => handle.close() }
}

function publishNotes(hub: EventHub, count: number, opts?: { bodyLength?: number; startTitle?: number }): void {
  const start = opts?.startTitle ?? 1
  for (let i = 0; i < count; i++) {
    hub.publish('notification', {
      level: 'info',
      title: `n${start + i}`,
      ...(opts?.bodyLength !== undefined ? { body: 'x'.repeat(opts.bodyLength) } : {}),
    })
  }
}

const noteSeqs = (frames: RecordedFrame[]) => frames.filter((f) => f.name === 'notification').map((f) => (f.data as HelmxEventFrame).seq)
const ringOf = (hub: EventHub) => (hub as unknown as { ring: Array<{ seq: number; chunk: Uint8Array }> }).ring

function assertResumedFrame(frame: RecordedFrame | undefined, expected: Omit<HelmxResumedFrame, 'serverTime'>, timeRange?: [number, number]) {
  assert.equal(frame?.name, 'resumed')
  const data = frame?.data as HelmxResumedFrame
  assert.ok(typeof data.serverTime === 'number' && Number.isSafeInteger(data.serverTime))
  if (timeRange) assert.ok(data.serverTime >= timeRange[0] && data.serverTime <= timeRange[1])
  const { serverTime: _st, ...rest } = data
  assert.deepEqual(rest, expected)
}

function sampleSummary(id: number, status: ConversationSummary['status']): ConversationSummary {
  return {
    id, title: `c${id}`, profileId: 'default', tags: [], nodeId: 'local', cwd: '/tmp/ws',
    model: 'anthropic/claude-sonnet-4', thinkingLevel: 'medium', status, unread: false, pinned: false,
    pendingAskCount: 0, stateChangeSeq: 1, completionSeq: 0, lastEntryId: 0, createdAt: 1000, updatedAt: 2000,
  }
}

// Handshake and replay frames are delivered synchronously by startStream.
function assertSnapshot(hub: EventHub, afterSeq: number, bootId = hub.bootId) {
  const { frames, abort } = connect(hub, { afterSeq, bootId })
  abort()
  assert.equal(frames[0]?.name, 'snapshot')
  return frames[0]!.data as HelmxSnapshot
}

function assertReplay(hub: EventHub, afterSeq: number, expected: readonly number[]) {
  const { frames, abort } = connect(hub, { afterSeq, bootId: 'b1' })
  abort()
  assertResumedFrame(frames[0], { bootId: 'b1', seq: afterSeq, headSeq: expected.at(-1)!, conversationLives: [] })
  assert.deepEqual(noteSeqs(frames), expected)
}

describe('EventHub resume: same-process catch-up and bootId semantics', () => {
  it('zero-event resume (0 and non-zero initialSeq), bootId UUIDs, serverTime, and subscriber cleanup', async () => {
    const a = makeHub()
    const b = makeHub()
    assert.match(a.hub.bootId, /^[0-9a-f-]{36}$/)
    assert.notEqual(a.hub.bootId, b.hub.bootId)
    assert.equal(a.hub.currentSnapshot().bootId, a.hub.bootId)

    const { hub } = makeHub({ bootId: 'b1' })
    const t0 = Date.now()
    const first = connect(hub)
    await waitFor(() => first.frames.length >= 1)
    const t1 = Date.now()
    const snap = first.frames[0]?.data as HelmxSnapshot
    assert.equal(first.frames[0]?.name, 'snapshot')
    assert.equal(snap.bootId, 'b1')
    assert.equal(snap.seq, 0)
    assert.ok(typeof snap.serverTime === 'number' && Number.isSafeInteger(snap.serverTime) && snap.serverTime >= t0 && snap.serverTime <= t1)
    first.abort()

    const r0 = Date.now()
    const resumed = connect(hub, { afterSeq: 0, bootId: 'b1' })
    await waitFor(() => resumed.frames.length >= 1)
    assertResumedFrame(resumed.frames[0], { bootId: 'b1', seq: 0, headSeq: 0, conversationLives: [] }, [r0, Date.now()])
    hub.publish('notification', { level: 'info', title: 'live after zero catch-up' })
    await waitFor(() => resumed.frames.some((f) => f.name === 'notification'))
    assert.deepEqual((resumed.frames[1]?.data as HelmxEventFrame).event, { type: 'notification', level: 'info', title: 'live after zero catch-up' })
    assert.equal(hub.subscriberCount, 1)
    resumed.abort()
    assert.equal(hub.subscriberCount, 0)

    // Non-zero initialSeq zero-event resume
    const { hub: hub7 } = makeHub({ bootId: 'b1', initialSeq: 7 })
    const r7 = connect(hub7, { afterSeq: 7, bootId: 'b1' })
    await waitFor(() => r7.frames.length >= 1)
    assertResumedFrame(r7.frames[0], { bootId: 'b1', seq: 7, headSeq: 7, conversationLives: [] })
    r7.abort()
  })

  it('redacts replayed AskDoc copy and sends a fresh snapshot if a replayed answer is now secret', () => {
    const { hub } = makeHub()
    const stash = new SecretStash()
    hub.redactFn = (text) => stash.redact(text)
    hub.publish('ask.upsert', {
      id: 'replay', conversationId: 1, kind: 'question', title: 'Context COPY_LATER_SECRET',
      inputSchema: { type: 'object' }, initialValues: {}, status: 'pending', createdAt: 1,
    })
    stash.addRedaction('COPY_LATER_SECRET')
    const withSafeCopy = connect(hub, { bootId: hub.bootId, afterSeq: 0 })
    try {
      assert.deepEqual(withSafeCopy.frames.map(({ name }) => name), ['resumed', 'ask.upsert'])
      assert.match(JSON.stringify(withSafeCopy.frames[1]), /Context \[REDACTED\]/)
    } finally {
      withSafeCopy.abort()
    }

    hub.publish('ask.resolved', { askId: 'replay', status: 'answered', answers: { x: 'ANSWER_LATER_SECRET' } })
    stash.addRedaction('ANSWER_LATER_SECRET')
    const withSecretAnswer = connect(hub, { bootId: hub.bootId, afterSeq: 0 })
    try {
      assert.deepEqual(withSecretAnswer.frames.map(({ name }) => name), ['snapshot'])
      assert.equal(withSecretAnswer.handle.replay.length, 0)
      assert.equal((withSecretAnswer.frames[0]!.data as HelmxSnapshot).seq, 2)
    } finally {
      withSecretAnswer.abort()
    }
  })

  it('catches up 5 buffered frames plus 2 overlapping live publishes without gaps or duplicates', async () => {
    const { hub } = makeHub({ bootId: 'b1' })
    publishNotes(hub, 5)
    assert.equal(hub.seq, 5)
    const resumed = connect(hub, { afterSeq: 0, bootId: 'b1' })
    publishNotes(hub, 2, { startTitle: 6 })
    await waitFor(() => noteSeqs(resumed.frames).length >= 7)
    resumed.abort()

    assertResumedFrame(resumed.frames[0], { bootId: 'b1', seq: 0, headSeq: 5, conversationLives: [] })
    assert.deepEqual(noteSeqs(resumed.frames), [1, 2, 3, 4, 5, 6, 7])
    assert.deepEqual(
      resumed.frames.filter((f) => f.name === 'notification').map((f) => ((f.data as HelmxEventFrame).event as { title?: string }).title),
      ['n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7'],
    )
  })
})

describe('EventHub resume: snapshot fallbacks (cross-process, eviction, oversized, future, unknown bootId)', () => {
  it('cross-instance bootId, unknown bootId, and future seq fall back to snapshot', () => {
    const { hub: hub1 } = makeHub({ bootId: 'b1' })
    publishNotes(hub1, 5)
    const { hub: hub2 } = makeHub({ bootId: 'b2', initialSeq: 5 })
    publishNotes(hub2, 2, { startTitle: 6 })

    const cross = assertSnapshot(hub2, 5, 'b1')
    assert.equal(cross.bootId, 'b2')
    assert.equal(cross.seq, 7)
    assertSnapshot(hub1, 0, 'other-boot')
    assertSnapshot(hub1, 6)
  })

  it('eviction by frame count, byte budget, and oversized frame force snapshot for gaps while covered ranges resume', () => {
    const { hub: count } = makeHub({ bootId: 'b1', ringMaxFrames: 3 })
    publishNotes(count, 5)
    const { hub: bytes } = makeHub({ bootId: 'b1', ringMaxBytes: 1500 })
    publishNotes(bytes, 3, { bodyLength: 950 })
    const { hub: big } = makeHub({ bootId: 'b1', ringMaxBytes: 1500 })
    publishNotes(big, 2)
    big.publish('notification', { level: 'info', title: 'big', body: 'x'.repeat(2000) })
    publishNotes(big, 2, { startTitle: 4 })

    for (const [hub, afterSeq, retained] of [[count, 2, [3, 4, 5]], [bytes, 2, [3]], [big, 3, [4, 5]]] as const) {
      assertSnapshot(hub, afterSeq - 1)
      assertReplay(hub, afterSeq, retained)
    }
  })
})

describe('EventHub persistence ordering and ring contiguity defense-in-depth', () => {
  it('persistSeq failure leaves state untouched and next publishes resume contiguously', () => {
    const successes: number[] = []
    let failNext = true
    const { hub } = makeHub({
      bootId: 'b1',
      persistSeq: (seq) => {
        if (failNext) { failNext = false; throw new Error('disk full') }
        successes.push(seq)
      },
    })
    const frames: HelmxEventFrame[] = []
    hub.subscribe((f) => frames.push(f))

    assert.throws(() => hub.publish('notification', { level: 'info', title: 'failed' }), /disk full/)
    assert.equal(hub.seq, 0)
    assert.equal(frames.length, 0)

    publishNotes(hub, 2)
    assert.equal(hub.seq, 2)
    assert.deepEqual(successes, [1, 2])
    assert.deepEqual(frames.map((f) => f.seq), [1, 2])

    assertReplay(hub, 0, [1, 2])
  })

  it('middle hole, dropped tail, and non-contiguous append defend ring integrity', () => {
    const { hub: mid } = makeHub({ bootId: 'b1' })
    publishNotes(mid, 4)
    ringOf(mid).splice(1, 1)
    assertSnapshot(mid, 1)

    const { hub: tail } = makeHub({ bootId: 'b1' })
    publishNotes(tail, 3)
    ringOf(tail).pop()
    assertSnapshot(tail, 0)

    const { hub: reset } = makeHub({ bootId: 'b1' })
    publishNotes(reset, 2)
    ringOf(reset).pop()
    publishNotes(reset, 1, { startTitle: 3 })
    assertSnapshot(reset, 1)
    assertReplay(reset, 2, [3])
  })
})

describe('EventHub transient conversation.live separation and default ring capacity', () => {
  it('publish refuses conversation.live while publishTransientLive bypasses seq/persistSeq/ring and redacts+dispatches', async () => {
    const { hub, persisted } = makeHub({ bootId: 'b1', ringMaxFrames: 3 })
    try {
      assert.throws(
        () => hub.publish('conversation.live' as never, { live: { conversationId: 1, text: 'x', tools: [] } } as never),
        (err: unknown) => err instanceof HelmxError && err.code === 'invalid_event',
      )
      assert.equal(hub.seq, 0)
      assert.deepEqual(persisted, [])

      publishNotes(hub, 2)
      for (let i = 0; i < 1500; i++) hub.publishTransientLive({ conversationId: 1, text: `delta-${i}`, tools: [], updatedAt: 1000 + i })
      assert.equal(hub.seq, 2)
      assert.deepEqual(persisted, [1, 2])
      publishNotes(hub, 1, { startTitle: 3 })
      assert.deepEqual(persisted, [1, 2, 3])

      const resumed = connect(hub, { afterSeq: 0, bootId: 'b1' })
      try {
        await waitFor(() => noteSeqs(resumed.frames).length >= 3)
        assert.equal(resumed.frames[0]?.name, 'resumed')
        const data = resumed.frames[0]?.data as HelmxResumedFrame
        assert.equal(data.seq, 0)
        assert.equal(data.headSeq, 3)
        assert.equal(data.conversationLives?.length, 1)
        assert.equal(data.conversationLives?.[0]?.text, 'delta-1499')
        assert.deepEqual(noteSeqs(resumed.frames), [1, 2, 3])
      } finally {
        resumed.abort()
      }
    } finally {
      hub.close()
    }

    // Redaction + hostDispatcher delivery
    const { hub: hRedact } = makeHub({ bootId: 'b1' })
    hRedact.redactFn = (text) => text.replaceAll('sk-secret-xyz', '[REDACTED]')
    const dispatched: HostDispatchedEvent[] = []
    hRedact.setHostDispatcher((evt) => { dispatched.push(evt) })
    const conn = connect(hRedact)
    try {
      await waitFor(() => conn.frames.length >= 1)
      hRedact.publishTransientLive({ conversationId: 42, text: 'token=sk-secret-xyz', thinking: 'think sk-secret-xyz', tools: [], updatedAt: 1000 })
      await waitFor(() => conn.frames.some((f) => f.name === 'conversation.live'))
      assert.deepEqual(conn.frames.find((f) => f.name === 'conversation.live')?.data, {
        live: { conversationId: 42, text: 'token=[REDACTED]', thinking: 'think [REDACTED]', tools: [], updatedAt: 1000, rev: 1 },
      })
      assert.equal(hRedact.seq, 0)
      assert.deepEqual(dispatched, [{
        type: 'conversation.live',
        live: { conversationId: 42, text: 'token=[REDACTED]', thinking: 'think [REDACTED]', tools: [], updatedAt: 1000 },
      }])
    } finally {
      conn.abort()
      hRedact.close()
    }
  })

  it('reconciles resumed.conversationLives across terminal/queued/deleted/inactive states and retains 300 frames in default ring', async () => {
    const { hub } = makeHub({ bootId: 'b1' })
    try {
      hub.publishTransientLive({ conversationId: 1, text: 'working-1', tools: [], updatedAt: 1001 })
      hub.publishTransientLive({
        conversationId: 2, text: 'working-2', tools: [],
        queuedInputs: [{ id: 'q1', submissionId: 101, text: 'next', mode: 'followUp', origin: 'human', createdAt: 10 }],
        updatedAt: 1002,
      })
      hub.publishTransientLive({ conversationId: 3, text: 'working-3', tools: [], updatedAt: 1003 })
      hub.publishTransientLive({ conversationId: 4, text: 'working-4', tools: [], updatedAt: 1004 })

      hub.publish('conversation.upsert', { conversation: sampleSummary(1, 'idle') })
      hub.publish('conversation.upsert', { conversation: sampleSummary(2, 'done') })
      hub.publish('conversation.deleted', { conversationId: 3 })
      hub.publishTransientLive({ conversationId: 4, text: '', tools: [], updatedAt: 1005 })

      const resumed = connect(hub, { afterSeq: 0, bootId: 'b1' })
      try {
        await waitFor(() => resumed.frames.some((f) => f.name === 'resumed'))
        assert.deepEqual((resumed.frames[0]?.data as HelmxResumedFrame).conversationLives, [{
          conversationId: 2, text: '', tools: [],
          queuedInputs: [{ id: 'q1', submissionId: 101, text: 'next', mode: 'followUp', origin: 'human', createdAt: 10 }],
          updatedAt: 1002,
        }])
      } finally {
        resumed.abort()
      }
    } finally {
      hub.close()
    }

    const { hub: h300 } = makeHub({ bootId: 'b1' })
    try {
      publishNotes(h300, 300)
      assertReplay(h300, 0, Array.from({ length: 300 }, (_, i) => i + 1))
    } finally {
      h300.close()
    }
  })
})
