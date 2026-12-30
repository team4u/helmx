/**
 * `GET /api/events` SSE transport contract (`@helmx/hub-http`) over the real kernel `EventHub` stream port:
 * wire framing/headers, abort/cancel/close teardown, snapshot error mapping, `?afterSeq`/`?bootId` resume
 * & replay pacing, slow-consumer byte backpressure, idle keepalive heartbeat, and transient live frames.
 */
import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'vitest'
import { createEventSnapshotAssembler, HelmxError, type ConversationLive, type HelmxEventFrame, type HelmxResumedFrame, type HelmxSnapshot } from '@helmx/protocol'
import { type EventHub } from '@helmx/kernel'
import { AccountService } from '@helmx/platform'
import { createHubHandler, eventStreamResponse, type SseTransportOptions } from '../src/index.js'
import { createStreamAdmission } from '../src/sse.js'
import { ndjsonStreamResponse } from '../src/ndjson-stream.js'
import { makeConversationSummary, waitFor as waitForCondition, withTimeout } from '@helmx/test-kit'
import { makeTempDir, cleanupDir } from '@helmx/test-kit/node'
import { expectHttpError, collectSse, createHttpTestKernel, makeEventHub, parseSseBlocks as parseSse, readStreamToDone as readToDone } from './helpers/mock-kernel.js'

let dataDir: string
let token: string
let liveHubs: EventHub[]
let openReaders: Array<{ cancel: () => Promise<void> }>

const waitFor = (predicate: () => boolean, message: string, ms = 2000) =>
  waitForCondition(predicate, { timeoutMs: ms, intervalMs: 5, message })

function makeHub(opts?: Parameters<typeof makeEventHub>[0]) {
  const fixture = makeEventHub(opts)
  liveHubs.push(fixture.hub)
  return fixture
}

function publishNotes(hub: EventHub, count: number, opts?: { bodyLength?: number; startTitle?: number }): void {
  const start = opts?.startTitle ?? 1
  for (let i = 0; i < count; i++) {
    hub.publish('notification', { level: 'info', title: `n${start + i}`, ...(opts?.bodyLength !== undefined ? { body: 'x'.repeat(opts.bodyLength) } : {}) })
  }
}

const readWithDeadline = (reader: ReadableStreamDefaultReader<Uint8Array>, ms = 2000) =>
  withTimeout(reader.read(), ms, `read timed out (${ms}ms)`)

function makeHandler(hub: EventHub, sse?: Partial<SseTransportOptions>) {
  return createHubHandler({
    kernel: createHttpTestKernel({ dataDir, auth: { verifyToken: async (t: string) => t === token }, events: hub }),
    ...(sse !== undefined ? { sse } : {}),
  })
}

async function rawOpen(handler: (req: Request) => Promise<Response>, path = '/api/events', signal?: AbortSignal) {
  const response = await handler(new Request(`http://127.0.0.1:3202${path}`, { headers: { authorization: `Bearer ${token}` }, ...(signal ? { signal } : {}) }))
  const reader = response.body!.getReader()
  openReaders.push(reader)
  return { response, reader }
}

async function openStream(handler: (req: Request) => Promise<Response>, path = '/api/events', signal?: AbortSignal) {
  const { response, reader } = await rawOpen(handler, path, signal)
  return { response, reader, ...collectSse(reader) }
}

beforeEach(async () => {
  dataDir = await makeTempDir('helmx-http-events-')
  token = (await new AccountService(dataDir).setup('test-password-123')).token
  liveHubs = []
  openReaders = []
})

afterEach(async () => {
  for (const hub of liveHubs) hub.close()
  for (const reader of openReaders) await reader.cancel().catch(() => {})
  await cleanupDir(dataDir)
})

test('wire protocol: SSE headers, snapshot/delta frames, abort/cancel/close teardown, auth 401, and snapshot errors', async () => {
  const { hub, snapshotValue } = makeHub()
  snapshotValue.conversations = [makeConversationSummary({ id: 1, title: 'person assist' })]

  // Unauthenticated 401
  assert.equal((await makeHandler(hub)(new Request('http://127.0.0.1:3202/api/events'))).status, 401)
  assert.equal(hub.subscriberCount, 0)

  // Snapshot + notification + headers + abort
  const ctrl = new AbortController()
  const stream = await openStream(makeHandler(hub), '/api/events', ctrl.signal)
  assert.equal(stream.response.status, 200)
  assert.equal(stream.response.headers.get('content-type'), 'text/event-stream')
  assert.equal(stream.response.headers.get('cache-control'), 'no-cache')
  assert.equal(stream.response.headers.get('x-accel-buffering'), 'no')
  await waitFor(() => stream.frames().length >= 1, 'snapshot')
  hub.publish('notification', { level: 'info', title: '你好' })
  await waitFor(() => stream.frames().some((f) => f.event === 'notification'), 'notification')
  ctrl.abort()
  await stream.readLoop
  assert.ok(stream.text().startsWith('event: snapshot\ndata: '))
  assert.equal((stream.frames()[0]!.data as HelmxSnapshot).conversations[0]?.title, 'person assist')
  assert.deepEqual(stream.frames()[1], { event: 'notification', data: { seq: 1, event: { type: 'notification', level: 'info', title: '你好' } } })

  // Unread abort + cancel + runtime close()
  const ctrl2 = new AbortController()
  const { reader: aborted } = await rawOpen(makeHandler(hub), '/api/events', ctrl2.signal)
  assert.equal(hub.subscriberCount, 1)
  ctrl2.abort()
  assert.equal(hub.subscriberCount, 0)
  assert.equal(await readToDone(aborted), '')

  const s1 = await openStream(makeHandler(hub))
  await waitFor(() => s1.frames().length >= 1, 's1 snap')
  await s1.reader.cancel()
  assert.equal(hub.subscriberCount, 0)

  const a = await openStream(makeHandler(hub))
  const b = await openStream(makeHandler(hub))
  assert.equal(hub.subscriberCount, 2)
  hub.close()
  assert.equal(hub.subscriberCount, 0)
  await Promise.all([a.readLoop, b.readLoop])

  // Snapshot structured error (503) & unhandled error (500 without secret leak)
  const h503 = makeHub({ snapshot: () => { throw new HelmxError('snapshot_unavailable', 'closing', 503) } }).hub
  const r503 = await makeHandler(h503)(new Request('http://127.0.0.1:3202/api/events', { headers: { authorization: `Bearer ${token}` } }))
  await expectHttpError(r503, 503, 'snapshot_unavailable')
  assert.equal(h503.subscriberCount, 0)

  const h500 = makeHub({ snapshot: () => { throw new Error('boom sk-secret-value') } }).hub
  const origErr = console.error
  console.error = () => {}
  try {
    const r500 = await makeHandler(h500)(new Request('http://127.0.0.1:3202/api/events', { headers: { authorization: `Bearer ${token}` } }))
    assert.equal(r500.status, 500)
    const text = await r500.text()
    assert.equal(text.includes('sk-secret-value'), false)
    assert.equal(JSON.parse(text).error.code, 'internal_error')
    assert.equal(h500.subscriberCount, 0)
  } finally {
    console.error = origErr
  }
})

test('resume credentials: malformed 400, ring replay + live ordering, large pull-paced replay, unread overflow, and unknown bootId fallback', async () => {
  const { hub } = makeHub({ bootId: 'b1' })
  const handler = makeHandler(hub)
  for (const q of [
    'afterSeq=-1&bootId=b1', 'afterSeq=1.5&bootId=b1', 'afterSeq=abc&bootId=b1', 'afterSeq=1e3&bootId=b1',
    'afterSeq=0x1&bootId=b1', 'afterSeq=&bootId=b1', 'afterSeq=99999999999999999&bootId=b1', 'afterSeq=9999999999999999&bootId=b1',
    'afterSeq=1&bootId=', `afterSeq=1&bootId=${'b'.repeat(65)}`, 'afterSeq=1&bootId=b1&bootId=b2',
    'afterSeq=1&afterSeq=2&bootId=b1', 'afterSeq=1', 'bootId=b1',
  ]) {
    const res = await handler(new Request(`http://127.0.0.1:3202/api/events?${q}`, { headers: { authorization: `Bearer ${token}` } }))
    await expectHttpError(res, 400, 'invalid_input', q)
    assert.equal(hub.subscriberCount, 0)
  }

  // Ring replay + buffered live + keepalive
  publishNotes(hub, 5)
  const c1 = new AbortController()
  const resumed = await openStream(makeHandler(hub, { keepaliveMs: 10, maxPendingBytes: 64 * 1024 }), `/api/events?afterSeq=0&bootId=${hub.bootId}`, c1.signal)
  publishNotes(hub, 2, { startTitle: 6 })
  await waitFor(() => resumed.frames().filter((f) => f.event === 'notification').length >= 7, 'replay+live', 5000)
  assert.equal(resumed.frames()[0]!.event, 'resumed')
  const head = resumed.frames()[0]!.data as HelmxResumedFrame
  assert.deepEqual([head.bootId, head.seq, head.headSeq], ['b1', 0, 5])
  assert.deepEqual(resumed.frames().filter((f) => f.event === 'notification').map((f) => (f.data as HelmxEventFrame).seq), [1, 2, 3, 4, 5, 6, 7])
  await waitFor(() => resumed.text().includes(': keepalive\n\n'), 'post-replay keepalive', 3000)
  c1.abort(); await resumed.readLoop

  // Unknown bootId -> snapshot fallback
  const fb = await openStream(makeHandler(hub), '/api/events?afterSeq=0&bootId=other-boot')
  await waitFor(() => fb.frames().length >= 1, 'fallback snap')
  assert.equal(fb.frames()[0]!.event, 'snapshot')
  assert.equal((fb.frames()[0]!.data as HelmxSnapshot).bootId, 'b1')
  await fb.reader.cancel()

  // Large replay pull-pacing
  const { hub: bigHub } = makeHub({ bootId: 'b1', ringMaxBytes: 256 * 1024 })
  publishNotes(bigHub, 40, { bodyLength: 1000 })
  const c2 = new AbortController()
  const big = await openStream(makeHandler(bigHub, { keepaliveMs: 0, maxPendingBytes: 4096 }), '/api/events?afterSeq=0&bootId=b1', c2.signal)
  await waitFor(() => big.frames().filter((f) => f.event === 'notification').length >= 40, 'full replay', 10_000)
  assert.deepEqual(big.frames().filter((f) => f.event === 'notification').map((f) => (f.data as HelmxEventFrame).seq), Array.from({ length: 40 }, (_, i) => i + 1))
  c2.abort(); await big.readLoop

  // Unread consumer overflowing during catch-up
  const { hub: ovHub } = makeHub({ bootId: 'b1', ringMaxBytes: 256 * 1024 })
  publishNotes(ovHub, 20, { bodyLength: 1000 })
  const c3 = new AbortController()
  const { reader: ovReader } = await rawOpen(makeHandler(ovHub, { keepaliveMs: 0, maxPendingBytes: 4096 }), '/api/events?afterSeq=0&bootId=b1', c3.signal)
  publishNotes(ovHub, 30, { bodyLength: 900, startTitle: 21 })
  await waitFor(() => ovHub.subscriberCount === 0, 'eviction', 5000)
  assert.equal(await readToDone(ovReader), '')
  c3.abort()
})

test('an explicitly undefined byte budget uses the default for SSE snapshots', async () => {
  const { hub } = makeHub()
  const { response, reader } = await rawOpen(makeHandler(hub, { maxPendingBytes: undefined }))
  assert.equal(response.status, 200)
  assert.match(new TextDecoder().decode((await readWithDeadline(reader)).value), /event: snapshot/)
})

test('invalid stream budgets fail at handler creation', () => {
  const { hub } = makeHub()
  for (const value of [NaN, Infinity, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, null, '1024']) {
    assert.throws(() => makeHandler(hub, { maxPendingBytes: value as number }), /maxPendingBytes/, String(value))
  }
})

test('direct stream entry points reject invalid budgets before acquiring capacity', () => {
  const request = new Request('http://hub/stream')
  const admit = createStreamAdmission(1)
  const options = { maxPendingBytes: NaN, keepaliveMs: 0, admit }
  assert.throws(() => ndjsonStreamResponse(request, options, () => {}), /maxPendingBytes/)
  assert.throws(() => eventStreamResponse(() => assert.fail('opened'), { request, ...options, guardFor: () => assert.fail('guarded') }), /maxPendingBytes/)
  admit()()
})

test('backpressure, re-entrant snapshot overflow, idle heartbeat lifecycle, and transient live frames', async () => {
  // Slow consumer evicted; steady reader stays subscribed
  const { hub } = makeHub()
  const c1 = new AbortController()
  const { reader } = await rawOpen(makeHandler(hub, { maxPendingBytes: 1024 }), '/api/events', c1.signal)
  assert.match(new TextDecoder().decode((await readWithDeadline(reader)).value), /event: snapshot/)
  for (let i = 0; i < 64 && hub.subscriberCount > 0; i++) hub.publish('notification', { level: 'info', title: `n${i}`, body: 'x'.repeat(64) })
  assert.equal(hub.subscriberCount, 0)
  assert.equal((await readWithDeadline(reader)).done, true, 'overflow closes the reader')
  hub.publish('notification', { level: 'info', title: 'after close' })
  assert.equal((await readWithDeadline(reader)).done, true)
  c1.abort()

  const steady = await openStream(makeHandler(hub, { maxPendingBytes: 16 * 1024 }))
  await waitFor(() => steady.frames().length >= 1, 'steady snap')
  for (let i = 0; i < 25 && hub.subscriberCount > 0; i++) {
    hub.publish('notification', { level: 'info', title: `event${i}` })
    await waitFor(() => steady.text().includes(`event${i}`), `event${i}`)
  }
  assert.equal(hub.subscriberCount, 1)
  await steady.reader.cancel()

  // Re-entrant publishing overflowing inside snapshot provider
  let reentrant = false
  const { hub: reHub } = makeHub({
    snapshot: () => {
      if (!reentrant) { reentrant = true; for (let i = 0; i < 600; i++) reHub.publish('notification', { level: 'info', title: `r${i}` }) }
      return { seq: 0, conversations: [], pendingAsks: [], plugins: [], ui: [], pluginDocs: [] }
    },
  })
  assert.equal((await readWithDeadline((await rawOpen(makeHandler(reHub))).reader)).done, true, 're-entrant overflow closes before opening')
  assert.equal(reHub.subscriberCount, 0)

  // Heartbeat delivery, abort/cancel/pre-abort cleanup, byte-cap eviction, and keepaliveMs=0 silence
  const { hub: hbHub } = makeHub()
  const dec = new TextDecoder()
  const c2 = new AbortController()
  const { reader: hbReader } = await rawOpen(makeHandler(hbHub, { keepaliveMs: 20 }), '/api/events', c2.signal)
  assert.match(dec.decode((await readWithDeadline(hbReader)).value ?? new Uint8Array()), /event: snapshot/)
  assert.equal(dec.decode((await readWithDeadline(hbReader)).value ?? new Uint8Array()), ': keepalive\n\n')
  assert.equal(hbHub.seq, 0)
  hbHub.publish('notification', { level: 'info', title: 'post-hb' })
  assert.match(dec.decode((await readWithDeadline(hbReader)).value ?? new Uint8Array()), /event: notification/)
  c2.abort(); assert.equal((await readWithDeadline(hbReader)).done, true)
  assert.equal(hbHub.subscriberCount, 0)

  const pre = new AbortController(); pre.abort()
  const preRes = await makeHandler(hbHub, { keepaliveMs: 10 })(new Request('http://127.0.0.1:3202/api/events', { headers: { authorization: `Bearer ${token}` }, signal: pre.signal }))
  assert.equal(hbHub.subscriberCount, 0)
  assert.equal((await readWithDeadline(preRes.body!.getReader())).done, true)

  const c3 = new AbortController()
  const { reader: capped } = await rawOpen(makeHandler(hbHub, { keepaliveMs: 5, stallMs: 20, maxPendingBytes: 320 }), '/api/events', c3.signal)
  await waitFor(() => hbHub.subscriberCount === 0, 'hb eviction', 3000)
  await assert.rejects(readWithDeadline(capped), /stopped reading/); c3.abort()

  const silent = await openStream(makeHandler(hbHub, { keepaliveMs: 0 }))
  await waitFor(() => silent.frames().length >= 1, 'silent snap')
  const won = await Promise.race([silent.reader.read().then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 60))])
  assert.equal(won, false)
  await silent.reader.cancel()

  // Transient conversation.live + delta with redaction and zero seq advance
  const { hub: liveHub } = makeHub()
  liveHub.redactFn = (t) => t.replaceAll('sk-secret-xyz', '[REDACTED]')
  const liveStream = await openStream(makeHandler(liveHub, { keepaliveMs: 0 }))
  await waitFor(() => liveStream.frames().length >= 1, 'live snap')
  liveHub.publishTransientLive({ conversationId: 42, text: 'token=sk-secret-xyz', thinking: 'think sk-secret-xyz', tools: [], updatedAt: 1000 })
  liveHub.publishTransientLive({ conversationId: 42, text: 'token=sk-secret-xyz more', tools: [], updatedAt: 1100 })
  await waitFor(() => liveStream.frames().some((f) => f.event === 'conversation.live.delta'), 'delta')
  assert.deepEqual(liveStream.frames().find((f) => f.event === 'conversation.live')?.data, {
    live: { conversationId: 42, text: 'token=[REDACTED]', thinking: 'think [REDACTED]', tools: [], updatedAt: 1000, rev: 1 },
  })
  const delta = liveStream.frames().find((f) => f.event === 'conversation.live.delta')!.data as { delta: { baseRev: number; rev: number } }
  assert.deepEqual([delta.delta.baseRev, delta.delta.rev, liveHub.seq], [1, 2, 0])
})


test('large snapshots stream within frame budgets and complete before live events', async () => {
  const { hub, snapshotValue } = makeHub({ bootId: 'large-snapshot', captureDocument: () => () => true })
  snapshotValue.pluginDocs = Array.from({ length: 5 }, (_, index) => ({
    pluginId: 'p:large', name: `doc-${index}`, value: String(index).repeat(1024 * 1024),
  }))
  let largeValuesRedacted = 0
  hub.redactFn = (value) => { if (value.length >= 1024 * 1024) largeValuesRedacted++; return value }
  const { reader } = await rawOpen(makeHandler(hub, { keepaliveMs: 0 }))
  // Opening the connection may read ahead one part. Further docs must be serialized only on pull.
  assert.ok(largeValuesRedacted < snapshotValue.pluginDocs.length)
  publishNotes(hub, 1)
  const assemble = createEventSnapshotAssembler()
  const names: string[] = []
  const decoder = new TextDecoder()
  let snapshot: HelmxSnapshot | undefined
  for (;;) {
    const { value, done } = await readWithDeadline(reader)
    assert.ok(!done && value)
    assert.ok(value.byteLength < 4 * 1024 * 1024)
    const [wire] = parseSse(decoder.decode(value))
    assert.ok(wire)
    names.push(wire.event)
    const frame = assemble(wire.event, wire.data)
    if (frame?.event === 'snapshot') snapshot = frame.payload as HelmxSnapshot
    if (frame?.event === 'notification') break
  }
  assert.equal(names[0], 'snapshot')
  assert.deepEqual(names.slice(-2), ['snapshot.end', 'notification'])
  assert.equal(snapshot?.seq, 0)
  assert.deepEqual(snapshot?.pluginDocs, snapshotValue.pluginDocs)
  await reader.cancel()
  assert.equal(hub.subscriberCount, 0)
})

test('stalled streams release their admission and subscriptions without new events', async () => {
  const { hub } = makeHub()
  const handler = makeHandler(hub, { keepaliveMs: 0, stallMs: 20, admit: createStreamAdmission(1) })
  const request = () => new Request('http://localhost/api/events', { headers: { authorization: `Bearer ${token}` } })
  const slow = await handler(request())
  assert.equal(hub.subscriberCount, 1)
  const rejected = await handler(request())
  await expectHttpError(rejected, 429, 'stream_capacity_exceeded')
  await waitFor(() => hub.subscriberCount === 0, 'stalled snapshot released')
  await assert.rejects(slow.body!.getReader().read(), /stopped reading/)
  const resumed = await handler(request())
  assert.equal(resumed.status, 200)
  await resumed.body!.cancel()
  assert.equal(hub.subscriberCount, 0)
})


test('oversized live input queues preserve snapshots, resume, and other conversations', async () => {
  const { hub, snapshotValue } = makeHub({ bootId: 'live-budget' })
  const text = 'a'.repeat(900 * 1024)
  const live: ConversationLive = {
    conversationId: 39, text: '', tools: [], updatedAt: 1,
    queuedInputs: Array.from({ length: 5 }, (_, i) => ({ id: `input-${i}`, submissionId: i + 1, text, mode: 'followUp', origin: 'human', createdAt: 1, ...(i === 0 ? { meta: { renderer: 'ext:queued-report', title: 'dropped in preview' } } : {}) })),
  }
  snapshotValue.conversationLives = [live]
  const handler = makeHandler(hub, { keepaliveMs: 0 })
  const decoder = new TextDecoder()
  const wire = async (reader: ReadableStreamDefaultReader<Uint8Array>) => {
    const { value } = await readWithDeadline(reader)
    assert.ok(value)
    assert.ok(value.byteLength < 512 * 1024)
    return parseSse(decoder.decode(value))[0]!
  }
  const { reader } = await rawOpen(handler)
  const first = await wire(reader)
  assert.equal(first.event, 'snapshot')
  const assertQueue = (view: ConversationLive | undefined) => {
    assert.deepEqual(view?.queuedInputs?.map((input) => input.submissionId), [1, 2, 3, 4, 5])
    // 超限预览必须显式标记截断，并保留卡片识别所需的 renderer；其余业务字段不进入全局推送。
    assert.ok(view?.queuedInputs?.every((input) => input.text.endsWith('…') && input.truncated === true))
    assert.deepEqual(view?.queuedInputs?.[0]?.meta, { renderer: 'ext:queued-report' })
    assert.equal(view?.queuedInputs?.[1]?.meta, undefined)
  }
  assertQueue((first.data as HelmxSnapshot).conversationLives?.[0])
  hub.publishTransientLive(live)
  const update = await wire(reader)
  assert.equal(update.event, 'conversation.live')
  assertQueue((update.data as { live: ConversationLive }).live)
  hub.publishTransientLive({ ...live, conversationId: 40, queuedInputs: undefined, text: 'still live' })
  assert.equal((await wire(reader)).event, 'conversation.live')
  await reader.cancel()

  const { reader: resumed } = await rawOpen(handler, '/api/events?afterSeq=0&bootId=live-budget')
  const frame = await wire(resumed)
  assert.equal(frame.event, 'resumed')
  assertQueue((frame.data as HelmxResumedFrame).conversationLives?.find((item) => item.conversationId === 39))
  await resumed.cancel()
})

test.each(['drain', 'cancel', 'abort'] as const)('NDJSON holds capacity after producer completion through %s', async (end) => {
  const admit = createStreamAdmission(1)
  const client = new AbortController()
  let disposed = 0
  const response = ndjsonStreamResponse(new Request('http://localhost', { signal: client.signal }), {
    maxPendingBytes: 384, keepaliveMs: 0, admit,
  }, (write, signal, finish) => {
    write('first')
    write('second')
    write('overflow')
    assert.equal(signal.aborted, true)
    finish()
    return () => { disposed++ }
  })
  assert.equal(disposed, 1)
  const reader = response.body!.getReader()
  assert.equal(new TextDecoder().decode((await reader.read()).value), '"first"\n')
  assert.throws(admit, { code: 'stream_capacity_exceeded', status: 429 })
  if (end === 'drain') {
    assert.equal(await readToDone(reader), '"second"\n{"type":"error","error":{"code":"stream_backpressure","message":"Stream output exceeded the unread byte budget"}}\n')
  } else if (end === 'abort') {
    client.abort(new Error('lost client'))
    await assert.rejects(reader.read(), /lost client/)
  } else await reader.cancel()
  admit()()
  assert.equal(disposed, 1)
})
