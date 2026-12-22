import { strict as assert } from 'node:assert'
import { describe, it } from 'vitest'
import {
  HelmxError,
  type ConversationSummary,
  type HelmxEventFrame,
  type HelmxResumedFrame,
  type HelmxSnapshot,
} from '@helmx/protocol'
import { EventHub, type EventResumeCredentials, type EventStreamHandle, type HostDispatchedEvent } from '../src/runtime/events.js'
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

function connect(hub: EventHub, resume?: EventResumeCredentials): {
  handle: EventStreamHandle
  sink: RecordingEventSink
  frames: RecordedFrame[]
  abort: () => void
} {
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
  it('cross-instance bootId, unknown bootId, and future seq fall back to snapshot', async () => {
    const { hub: hub1 } = makeHub({ bootId: 'b1' })
    publishNotes(hub1, 5)
    const { hub: hub2 } = makeHub({ bootId: 'b2', initialSeq: 5 })
    publishNotes(hub2, 2, { startTitle: 6 })

    const cross = connect(hub2, { afterSeq: 5, bootId: 'b1' })
    await waitFor(() => cross.frames.length >= 1)
    cross.abort()
    assert.equal(cross.frames[0]?.name, 'snapshot')
    assert.equal((cross.frames[0]?.data as HelmxSnapshot).bootId, 'b2')
    assert.equal((cross.frames[0]?.data as HelmxSnapshot).seq, 7)

    const unknown = connect(hub1, { afterSeq: 0, bootId: 'other-boot' })
    await waitFor(() => unknown.frames.length >= 1)
    unknown.abort()
    assert.equal(unknown.frames[0]?.name, 'snapshot')

    const future = connect(hub1, { afterSeq: 6, bootId: 'b1' })
    await waitFor(() => future.frames.length >= 1)
    future.abort()
    assert.equal(future.frames[0]?.name, 'snapshot')
  })

  it('eviction by frame count, byte budget, and oversized frame force snapshot for gaps while covered ranges resume', async () => {
    // Count eviction: ringMaxFrames=3 retains [3,4,5]
    const { hub: hCount } = makeHub({ bootId: 'b1', ringMaxFrames: 3 })
    publishNotes(hCount, 5)
    const cMiss = connect(hCount, { afterSeq: 1, bootId: 'b1' })
    await waitFor(() => cMiss.frames.length >= 1)
    cMiss.abort()
    assert.equal(cMiss.frames[0]?.name, 'snapshot')
    const cHit = connect(hCount, { afterSeq: 2, bootId: 'b1' })
    await waitFor(() => noteSeqs(cHit.frames).length >= 3)
    cHit.abort()
    assertResumedFrame(cHit.frames[0], { bootId: 'b1', seq: 2, headSeq: 5, conversationLives: [] })
    assert.deepEqual(noteSeqs(cHit.frames), [3, 4, 5])

    // Byte eviction: ringMaxBytes=1500 retains [3]
    const { hub: hBytes } = makeHub({ bootId: 'b1', ringMaxBytes: 1500 })
    publishNotes(hBytes, 3, { bodyLength: 950 })
    const bMiss = connect(hBytes, { afterSeq: 1, bootId: 'b1' })
    await waitFor(() => bMiss.frames.length >= 1)
    bMiss.abort()
    assert.equal(bMiss.frames[0]?.name, 'snapshot')
    const bHit = connect(hBytes, { afterSeq: 2, bootId: 'b1' })
    await waitFor(() => noteSeqs(bHit.frames).length >= 1)
    bHit.abort()
    assert.deepEqual(noteSeqs(bHit.frames), [3])

    // Oversized single frame clears ring (no skip-resume), subsequent frames still resume
    const { hub: hBig } = makeHub({ bootId: 'b1', ringMaxBytes: 1500 })
    publishNotes(hBig, 2)
    hBig.publish('notification', { level: 'info', title: 'big', body: 'x'.repeat(2000) })
    publishNotes(hBig, 2, { startTitle: 4 })
    const oMiss = connect(hBig, { afterSeq: 2, bootId: 'b1' })
    await waitFor(() => oMiss.frames.length >= 1)
    oMiss.abort()
    assert.equal(oMiss.frames[0]?.name, 'snapshot')
    const oHit = connect(hBig, { afterSeq: 3, bootId: 'b1' })
    await waitFor(() => noteSeqs(oHit.frames).length >= 2)
    oHit.abort()
    assert.deepEqual(noteSeqs(oHit.frames), [4, 5])
  })
})

describe('EventHub persistence ordering and ring contiguity defense-in-depth', () => {
  it('persistSeq failure leaves state untouched and next publishes resume contiguously', async () => {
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

    const resumed = connect(hub, { afterSeq: 0, bootId: 'b1' })
    await waitFor(() => noteSeqs(resumed.frames).length >= 2)
    resumed.abort()
    assertResumedFrame(resumed.frames[0], { bootId: 'b1', seq: 0, headSeq: 2, conversationLives: [] })
    assert.deepEqual(noteSeqs(resumed.frames), [1, 2])
  })

  it('middle hole, dropped tail, and non-contiguous append defend ring integrity', async () => {
    const { hub: hMid } = makeHub({ bootId: 'b1' })
    publishNotes(hMid, 4)
    ringOf(hMid).splice(1, 1)
    const cMid = connect(hMid, { afterSeq: 1, bootId: 'b1' })
    await waitFor(() => cMid.frames.length >= 1)
    cMid.abort()
    assert.equal(cMid.frames[0]?.name, 'snapshot')

    const { hub: hTail } = makeHub({ bootId: 'b1' })
    publishNotes(hTail, 3)
    ringOf(hTail).pop()
    const cTail = connect(hTail, { afterSeq: 0, bootId: 'b1' })
    await waitFor(() => cTail.frames.length >= 1)
    cTail.abort()
    assert.equal(cTail.frames[0]?.name, 'snapshot')

    const { hub: hReset } = makeHub({ bootId: 'b1' })
    publishNotes(hReset, 2)
    ringOf(hReset).pop()
    publishNotes(hReset, 1, { startTitle: 3 })
    const cMiss = connect(hReset, { afterSeq: 1, bootId: 'b1' })
    await waitFor(() => cMiss.frames.length >= 1)
    cMiss.abort()
    assert.equal(cMiss.frames[0]?.name, 'snapshot')
    const cHit = connect(hReset, { afterSeq: 2, bootId: 'b1' })
    await waitFor(() => noteSeqs(cHit.frames).length >= 1)
    cHit.abort()
    assertResumedFrame(cHit.frames[0], { bootId: 'b1', seq: 2, headSeq: 3, conversationLives: [] })
    assert.deepEqual(noteSeqs(cHit.frames), [3])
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
      const r300 = connect(h300, { afterSeq: 0, bootId: 'b1' })
      try {
        await waitFor(() => noteSeqs(r300.frames).length >= 300)
        assert.equal(r300.frames[0]?.name, 'resumed')
        const head = r300.frames[0]?.data as HelmxResumedFrame
        assert.equal(head.seq, 0)
        assert.equal(head.headSeq, 300)
      } finally {
        r300.abort()
      }
    } finally {
      h300.close()
    }
  })
})
