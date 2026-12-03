/**
 * `GET /api/events` SSE transport contract (`@helmx/hub-http`) over the real kernel `EventHub` stream port.
 *
 * Covers what lives on the transport side of the port: wire framing + response headers, `Request.signal` abort and
 * `ReadableStream.cancel` teardown, runtime `close()` ending live streams, idle `: keepalive` heartbeat (timer
 * cleanup, byte-cap accumulation, disabled), stream byte backpressure (slow consumers closed explicitly, normal
 * readers never evicted), `?afterSeq`/`?bootId` resume credentials (explicit `400 invalid_input`, snapshot fallback,
 * ring replay + pull-paced draining with live frames ordered behind the replay), snapshot provider failures mapped to
 * structured errors, and transient `conversation.live` / `.delta` frames reaching HTTP clients after the snapshot.
 * Event semantics themselves (seq/epoch/ring/redaction) are covered by the kernel's port contract tests.
 */
import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import { HelmxError, type HelmxEventFrame, type HelmxResumedFrame, type HelmxSnapshot } from '@helmx/protocol'
import { AuthService, EventHub, ProcessTokenAuthority, type SnapshotProvider } from '@helmx/kernel'
import { createHubHandler, handleApi, type KernelHttpTarget } from '../src/index.js'
import { makeConversationSummary } from '@helmx/test-kit'
import { makeTempDir, cleanupDir } from '@helmx/test-kit/node'

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

interface HubFixture {
  hub: EventHub
  snapshotValue: ReturnType<SnapshotProvider>
  persistedSeqs: number[]
}

function makeHub(opts?: {
  bootId?: string
  initialSeq?: number
  ringMaxFrames?: number
  ringMaxBytes?: number
  /** Override the snapshot provider (e.g., throw or publish re-entrantly). */
  snapshot?: SnapshotProvider
  emitDiagnostic?: ConstructorParameters<typeof EventHub>[0]['emitDiagnostic']
}): HubFixture {
  const persistedSeqs: number[] = []
  const initialSeq = opts?.initialSeq ?? 0
  const fixture: HubFixture = {
    snapshotValue: { seq: initialSeq, conversations: [], pendingAsks: [], plugins: [], ui: [], pluginDocs: [] },
    persistedSeqs,
    hub: undefined as unknown as EventHub,
  }
  fixture.hub = new EventHub({
    initialSeq,
    bootId: opts?.bootId,
    snapshot: opts?.snapshot ?? ((): ReturnType<SnapshotProvider> => fixture.snapshotValue),
    persistSeq: (seq) => persistedSeqs.push(seq),
    ...(opts?.emitDiagnostic !== undefined ? { emitDiagnostic: opts.emitDiagnostic } : {}),
    ...(opts?.ringMaxFrames !== undefined ? { ringMaxFrames: opts.ringMaxFrames } : {}),
    ...(opts?.ringMaxBytes !== undefined ? { ringMaxBytes: opts.ringMaxBytes } : {}),
  })
  return fixture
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

/** Parse accumulated SSE text into { event, data } frames (keepalive comment lines yield `null` data). */
function parseSse(text: string): Array<{ event: string; data: unknown }> {
  const frames: Array<{ event: string; data: unknown }> = []
  for (const block of text.split('\n\n')) {
    if (block === '') continue
    let event = 'message'
    let data = ''
    for (const line of block.split('\n')) {
      if (line.startsWith('event: ')) event = line.slice('event: '.length)
      else if (line.startsWith('data: ')) data += line.slice('data: '.length)
    }
    frames.push({ event, data: data === '' ? null : (JSON.parse(data) as unknown) })
  }
  return frames
}

/** Bounded single read with deadline so missed heartbeats fail promptly instead of stalling tests. */
async function readWithDeadline(reader: ReadableStreamDefaultReader<Uint8Array>, ms = 2000): Promise<ReadableStreamReadResult<Uint8Array>> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`read timed out (${ms}ms): heartbeat did not arrive`)), ms)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function readToDone(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder()
  let text = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return text
    text += decoder.decode(value, { stream: true })
  }
}

async function waitFor(predicate: () => boolean, message: string, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${message}`)
    await new Promise((r) => setTimeout(r, 5))
  }
}

let dataDir: string
let token: string
let liveHubs: EventHub[]
let openReaders: Array<{ cancel: () => Promise<void> }>

/** Real bearer gate + CORS + error mapping around `handleApi`, with SSE budgets tunable per test. */
function makeHandler(hub: EventHub, sse?: { keepaliveMs?: number; maxPendingBytes?: number }) {
  const kernel = {
    dataDir,
    auth: { verifyToken: (t: string) => Promise.resolve(t === token) },
    events: hub,
  } as unknown as KernelHttpTarget
  return createHubHandler({ kernel, ...(sse !== undefined ? { sse } : {}) })
}

/** Unauthenticated direct `handleApi` (same dispatcher; errors surface as thrown HelmxError). */
function directApi(hub: EventHub, sse?: { keepaliveMs?: number; maxPendingBytes?: number }) {
  const kernel = { events: hub } as unknown as KernelHttpTarget
  return (request: Request) => handleApi(request, kernel, undefined, sse !== undefined ? { sse } : undefined)
}

/** Open the SSE response without reading it (for manual per-chunk reads and unread-consumer scenarios). */
async function rawOpen(
  handler: (request: Request) => Promise<Response>,
  path = '/api/events',
  signal?: AbortSignal,
): Promise<{ response: Response; reader: ReadableStreamDefaultReader<Uint8Array> }> {
  const response = await handler(new Request(`http://127.0.0.1:3202${path}`, {
    headers: { authorization: `Bearer ${token}` },
    ...(signal !== undefined ? { signal } : {}),
  }))
  const reader = response.body!.getReader()
  openReaders.push(reader)
  return { response, reader }
}

/** Open the SSE response with a background reader that accumulates text and parsed frames until EOF. */
async function openStream(
  handler: (request: Request) => Promise<Response>,
  path = '/api/events',
  signal?: AbortSignal,
): Promise<{ response: Response; reader: ReadableStreamDefaultReader<Uint8Array>; text: () => string; frames: () => Array<{ event: string; data: unknown }>; readLoop: Promise<void> }> {
  const { response, reader } = await rawOpen(handler, path, signal)
  const decoder = new TextDecoder()
  let all = ''
  const frames: Array<{ event: string; data: unknown }> = []
  const readLoop = (async () => {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      all += decoder.decode(value, { stream: true })
      const parsed = parseSse(all)
      frames.length = 0
      for (const f of parsed) frames.push(f)
    }
  })()
  return { response, reader, text: () => all, frames: () => frames, readLoop }
}

beforeEach(async () => {
  dataDir = await makeTempDir('helmx-http-events-')
  const auth = new AuthService(dataDir, new ProcessTokenAuthority(dataDir))
  token = (await auth.setup('test-password-123')).token
  liveHubs = []
  openReaders = []
}, { timeout: 60_000 })

afterEach(async () => {
  for (const hub of liveHubs) hub.close()
  for (const reader of openReaders) await reader.cancel().catch(() => {})
  await cleanupDir(dataDir)
}, { timeout: 60_000 })

function track<T extends HubFixture>(fixture: T): T {
  liveHubs.push(fixture.hub)
  return fixture
}

// ---------------------------------------------------------------------------
// Wire protocol
// ---------------------------------------------------------------------------

test('emits SSE headers, `event: snapshot` first, then `event: <type>` + `{seq, event}` deltas', { timeout: 60_000 }, async () => {
  const { hub, snapshotValue } = track(makeHub())
  snapshotValue.conversations = [makeConversationSummary({ id: 1, title: 'person assist' })]
  const controller = new AbortController()
  const stream = await openStream(makeHandler(hub), '/api/events', controller.signal)
  assert.equal(stream.response.status, 200)
  assert.equal(stream.response.headers.get('content-type'), 'text/event-stream')
  assert.equal(stream.response.headers.get('cache-control'), 'no-cache')
  assert.equal(stream.response.headers.get('x-accel-buffering'), 'no')
  await waitFor(() => stream.frames().length >= 1, 'snapshot frame')
  hub.publish('notification', { level: 'info', title: '你好' })
  await waitFor(() => stream.frames().some((f) => f.event === 'notification'), 'notification frame')
  controller.abort()
  await stream.readLoop
  assert.ok(stream.text().startsWith('event: snapshot\ndata: '), 'first bytes must be the snapshot frame')
  const snap = stream.frames()[0]!.data as HelmxSnapshot
  assert.equal(snap.seq, 0)
  assert.equal(snap.conversations[0]?.title, 'person assist')
  assert.deepEqual(snap.bootId, hub.bootId)
  assert.deepEqual(stream.frames()[1], {
    event: 'notification',
    data: { seq: 1, event: { type: 'notification', level: 'info', title: '你好' } },
  })
})

test('Request.signal abort and ReadableStream.cancel unsubscribe immediately and end the response stream', { timeout: 60_000 }, async () => {
  const { hub } = track(makeHub())
  const handler = makeHandler(hub)
  const controller = new AbortController()
  // Opened without any read: abort must still unsubscribe synchronously and the handshake stays readable to EOF.
  const { reader: aborted } = await rawOpen(handler, '/api/events', controller.signal)
  assert.equal(hub.subscriberCount, 1)
  controller.abort()
  assert.equal(hub.subscriberCount, 0, 'abort must unsubscribe synchronously')
  assert.match(await readToDone(aborted), /event: snapshot/, 'initial frame written before close remains readable')
  hub.publish('notification', { level: 'info', title: 'after abort' })
  assert.equal(hub.subscriberCount, 0)

  const second = await openStream(makeHandler(hub))
  await waitFor(() => second.frames().length >= 1, 'snapshot frame')
  assert.equal(hub.subscriberCount, 1)
  await second.reader.cancel()
  assert.equal(hub.subscriberCount, 0, 'cancel must unsubscribe synchronously')
})

test('runtime close() ends connected streams (EOF) and leaves zero subscribers', { timeout: 60_000 }, async () => {
  const { hub } = track(makeHub())
  const first = await openStream(makeHandler(hub))
  const second = await openStream(makeHandler(hub))
  assert.equal(hub.subscriberCount, 2)
  hub.close()
  assert.equal(hub.subscriberCount, 0)
  await first.readLoop
  await second.readLoop
  assert.match(first.text(), /event: snapshot/)
})

test('unauthenticated request returns 401 without opening a stream', { timeout: 60_000 }, async () => {
  const { hub } = track(makeHub())
  const res = await makeHandler(hub)(new Request('http://127.0.0.1:3202/api/events'))
  assert.equal(res.status, 401)
  assert.equal(hub.subscriberCount, 0)
})

test('snapshot provider failure maps to a structured error response and leaks no subscription', { timeout: 60_000 }, async () => {
  const hub = track(makeHub({ snapshot: () => { throw new HelmxError('snapshot_unavailable', 'store is closing', 503) } })).hub
  const res = await makeHandler(hub)(new Request('http://127.0.0.1:3202/api/events', { headers: { authorization: `Bearer ${token}` } }))
  assert.equal(res.status, 503)
  const body = (await res.json()) as { error: { code: string; message: string } }
  assert.equal(body.error.code, 'snapshot_unavailable')
  assert.equal(hub.subscriberCount, 0)
})

test('unhandled snapshot error becomes 500 internal_error without leaking details', { timeout: 60_000 }, async () => {
  const hub = track(makeHub({ snapshot: () => { throw new Error('boom sk-secret-value') } })).hub
  const originalError = console.error
  console.error = () => {}
  try {
    const res = await makeHandler(hub)(new Request('http://127.0.0.1:3202/api/events', { headers: { authorization: `Bearer ${token}` } }))
    assert.equal(res.status, 500)
    const text = await res.text()
    assert.equal(text.includes('sk-secret-value'), false)
    assert.equal(((JSON.parse(text) as { error: { code: string } }).error).code, 'internal_error')
    assert.equal(hub.subscriberCount, 0)
  } finally {
    console.error = originalError
  }
})

// ---------------------------------------------------------------------------
// Resume credentials (HTTP query validation) + replay transport
// ---------------------------------------------------------------------------

test('malformed ?afterSeq/?bootId return explicit 400 invalid_input and never subscribe', { timeout: 60_000 }, async () => {
  const { hub } = track(makeHub({ bootId: 'b1' }))
  const handler = makeHandler(hub)
  const badCases = [
    'afterSeq=-1&bootId=b1',
    'afterSeq=1.5&bootId=b1',
    'afterSeq=abc&bootId=b1',
    'afterSeq=1e3&bootId=b1',
    'afterSeq=0x1&bootId=b1',
    'afterSeq=&bootId=b1',
    'afterSeq=99999999999999999&bootId=b1',
    'afterSeq=9999999999999999&bootId=b1',
    'afterSeq=1&bootId=',
    `afterSeq=1&bootId=${'b'.repeat(65)}`,
    'afterSeq=1&bootId=b1&bootId=b2',
    'afterSeq=1&afterSeq=2&bootId=b1',
    'afterSeq=1',
    'bootId=b1',
  ]
  for (const query of badCases) {
    const res = await handler(new Request(`http://127.0.0.1:3202/api/events?${query}`, { headers: { authorization: `Bearer ${token}` } }))
    assert.equal(res.status, 400, `${query} must return explicit 400`)
    const body = (await res.json()) as { error?: { code?: string; message?: string } }
    assert.equal(body.error?.code, 'invalid_input')
    assert.ok(typeof body.error?.message === 'string' && body.error.message.length > 0)
    assert.equal(hub.subscriberCount, 0)
  }
})

test('resumed stream replays ring frames ahead of buffered live frames, then starts idle keepalive', { timeout: 60_000 }, async () => {
  const { hub } = track(makeHub({ bootId: 'b1' }))
  publishNotes(hub, 5)
  const controller = new AbortController()
  const stream = await openStream(
    makeHandler(hub, { keepaliveMs: 10, maxPendingBytes: 64 * 1024 }),
    `/api/events?afterSeq=0&bootId=${encodeURIComponent(hub.bootId)}`,
    controller.signal,
  )
  // Frames published after the subscription was opened but before the consumer reads: buffered behind the replay.
  publishNotes(hub, 2, { startTitle: 6 })
  await waitFor(() => stream.frames().filter((f) => f.event === 'notification').length >= 7, 'replay + live frames', 5000)
  const head = stream.frames()[0]!.data as HelmxResumedFrame
  assert.equal(stream.frames()[0]!.event, 'resumed')
  assert.equal(head.bootId, 'b1')
  assert.equal(head.seq, 0)
  assert.equal(head.headSeq, 5)
  const notes = stream.frames().filter((f) => f.event === 'notification').map((f) => (f.data as HelmxEventFrame).seq)
  assert.deepEqual(notes, [1, 2, 3, 4, 5, 6, 7], 'buffered 6..7 join replayed 1..5 in exact sequence')
  // Once the replay drains, the heartbeat runs; it never fabricates business events.
  await waitFor(() => stream.text().includes(': keepalive\n\n'), 'post-replay keepalive', 3000)
  assert.equal(hub.subscriberCount, 1)
  controller.abort()
  await stream.readLoop
  assert.equal(hub.subscriberCount, 0)
})

test('large replay exceeding the pending byte budget still reaches an active reader via pull pacing', { timeout: 60_000 }, async () => {
  const { hub } = track(makeHub({ bootId: 'b1', ringMaxBytes: 256 * 1024 }))
  publishNotes(hub, 40, { bodyLength: 1000 })
  const controller = new AbortController()
  const stream = await openStream(
    makeHandler(hub, { keepaliveMs: 0, maxPendingBytes: 4096 }),
    `/api/events?afterSeq=0&bootId=${encodeURIComponent(hub.bootId)}`,
    controller.signal,
  )
  await waitFor(() => stream.frames().filter((f) => f.event === 'notification').length >= 40, 'full replay', 10_000)
  assert.equal(hub.subscriberCount, 1, 'fast consumer stays subscribed throughout a large replay')
  const seqs = stream.frames().filter((f) => f.event === 'notification').map((f) => (f.data as HelmxEventFrame).seq)
  assert.deepEqual(seqs, Array.from({ length: 40 }, (_, i) => i + 1))
  controller.abort()
  await stream.readLoop
})

test('unread consumer with live frames overflowing the budget during catch-up is closed without leaking', { timeout: 60_000 }, async () => {
  const { hub } = track(makeHub({ bootId: 'b1', ringMaxBytes: 256 * 1024 }))
  publishNotes(hub, 20, { bodyLength: 1000 })
  const controller = new AbortController()
  // Open without reading: replay waits for pull while live publishes exceed the budget.
  const { reader } = await rawOpen(
    makeHandler(hub, { keepaliveMs: 0, maxPendingBytes: 4096 }),
    `/api/events?afterSeq=0&bootId=${encodeURIComponent(hub.bootId)}`,
    controller.signal,
  )
  publishNotes(hub, 30, { bodyLength: 900, startTitle: 21 })
  await waitFor(() => hub.subscriberCount === 0, 'slow consumer eviction', 5000)
  const text = await readToDone(reader)
  assert.match(text, /event: resumed/)
  assert.equal(text.includes('n21'), false, 'live frames must not enter the closed stream')
  controller.abort()
})

test('unknown bootId falls back to a snapshot on a normal 200 event-stream', { timeout: 60_000 }, async () => {
  const { hub } = track(makeHub({ bootId: 'b1' }))
  publishNotes(hub, 2)
  const stream = await openStream(makeHandler(hub), '/api/events?afterSeq=0&bootId=other-boot')
  assert.equal(stream.response.status, 200)
  assert.match(stream.response.headers.get('content-type') ?? '', /^text\/event-stream/)
  await waitFor(() => stream.frames().length >= 1, 'snapshot frame')
  assert.equal(stream.frames()[0]!.event, 'snapshot')
  assert.equal((stream.frames()[0]!.data as HelmxSnapshot).bootId, 'b1')
})

// ---------------------------------------------------------------------------
// Backpressure: slow consumer
// ---------------------------------------------------------------------------

test('exceeding the pending byte budget closes the slow consumer explicitly; chunk-by-chunk readers stay subscribed', { timeout: 60_000 }, async () => {
  const { hub } = track(makeHub())
  const handler = makeHandler(hub, { maxPendingBytes: 1024 })
  const controller = new AbortController()
  const { reader } = await rawOpen(handler, '/api/events', controller.signal)
  const first = await reader.read()
  assert.match(new TextDecoder().decode(first.value), /event: snapshot/)
  // Stall reads: a few unread frames exceed the 1 KiB cap and the subscriber is evicted, never silently dropped.
  for (let i = 0; i < 64; i++) {
    hub.publish('notification', { level: 'info', title: `n${i}`, body: 'x'.repeat(64) })
    if (hub.subscriberCount === 0) break
  }
  assert.equal(hub.subscriberCount, 0, 'subscriber evicted once pending bytes exceed the cap')
  const drained = await readToDone(reader)
  assert.match(drained, /event: notification\ndata: \{"seq":1,/, 'already-queued frames drain before EOF')
  assert.equal(drained.includes('after close'), false)
  hub.publish('notification', { level: 'info', title: 'after close' })
  assert.equal((await reader.read()).done, true, 'closed stream delivers nothing further')
  controller.abort()

  const steady = await openStream(makeHandler(hub, { maxPendingBytes: 16 * 1024 }))
  await waitFor(() => steady.frames().length >= 1, 'snapshot frame')
  for (let i = 0; i < 50 && hub.subscriberCount > 0; i++) {
    hub.publish('notification', { level: 'info', title: `event${i}` })
    await waitFor(() => steady.text().includes(`event${i}`), `event${i} delivered`)
  }
  assert.equal(hub.subscriberCount, 1, 'consumer reading chunk by chunk stays subscribed')
  await steady.reader.cancel()
})

test('re-entrant publishing inside the snapshot provider overflowing the frame buffer closes the stream before any frame', { timeout: 60_000 }, async () => {
  let reentrant = false
  const { hub } = track(makeHub({
    snapshot: () => {
      if (!reentrant) {
        reentrant = true
        for (let i = 0; i < 600; i++) hub.publish('notification', { level: 'info', title: `r${i}` })
      }
      return { seq: 0, conversations: [], pendingAsks: [], plugins: [], ui: [], pluginDocs: [] }
    },
  }))
  const { reader } = await rawOpen(makeHandler(hub))
  const text = await readToDone(reader)
  assert.equal(text, '', 'overflow before the snapshot must end the stream without masquerading as complete')
  assert.equal(hub.subscriberCount, 0, 'subscriber evicted after buffer overflow')
})

// ---------------------------------------------------------------------------
// Idle heartbeat
// ---------------------------------------------------------------------------

test('idle heartbeat emits `: keepalive` comment lines without business events or seq advancement', { timeout: 60_000 }, async () => {
  const { hub } = track(makeHub())
  const controller = new AbortController()
  const { reader } = await rawOpen(makeHandler(hub, { keepaliveMs: 20 }), '/api/events', controller.signal)
  const decoder = new TextDecoder()
  assert.match(decoder.decode((await reader.read()).value ?? new Uint8Array()), /event: snapshot/)
  const beatText = decoder.decode((await readWithDeadline(reader)).value ?? new Uint8Array())
  assert.equal(beatText, ': keepalive\n\n')
  assert.equal(hub.seq, 0)
  // Real events still flow after a heartbeat.
  hub.publish('notification', { level: 'info', title: 'post-heartbeat' })
  const eventChunk = await readWithDeadline(reader)
  assert.match(decoder.decode(eventChunk.value ?? new Uint8Array()), /event: notification/)
  controller.abort()
  await readToDone(reader)
})

test('abort and cancel stop the heartbeat timer (no bytes after close) and pre-aborted requests never subscribe', { timeout: 60_000 }, async () => {
  const { hub } = track(makeHub())
  const handler = makeHandler(hub, { keepaliveMs: 10 })
  const controller = new AbortController()
  const aborted = (await rawOpen(handler, '/api/events', controller.signal)).reader
  await readWithDeadline(aborted) // snapshot
  controller.abort()
  assert.equal(hub.subscriberCount, 0)
  await readToDone(aborted)
  await new Promise((r) => setTimeout(r, 50))
  assert.equal((await aborted.read()).done, true, 'no heartbeat bytes after abort')

  const cancelled = (await rawOpen(handler)).reader
  await readWithDeadline(cancelled)
  await cancelled.cancel()
  assert.equal(hub.subscriberCount, 0)
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(hub.subscriberCount, 0)

  const preAborted = new AbortController()
  preAborted.abort()
  const preRes = await handler(new Request('http://127.0.0.1:3202/api/events', {
    headers: { authorization: `Bearer ${token}` },
    signal: preAborted.signal,
  }))
  assert.equal(hub.subscriberCount, 0, 'pre-aborted request must clean up the subscription synchronously')
  assert.equal((await preRes.body!.getReader().read()).done, true, 'pre-aborted stream ends without frames')
})

test('heartbeat accumulation obeys the byte cap and closes unread consumers; keepaliveMs=0 emits no idle bytes', { timeout: 60_000 }, async () => {
  const { hub } = track(makeHub())
  const controller = new AbortController()
  // 320B budget: the ~150B snapshot fits, ~14B heartbeats trip the cap within a few ticks.
  const { reader: capped } = await rawOpen(makeHandler(hub, { keepaliveMs: 5, maxPendingBytes: 320 }), '/api/events', controller.signal)
  await waitFor(() => hub.subscriberCount === 0, 'heartbeat overflow eviction', 3000)
  await readToDone(capped)
  controller.abort()

  const silent = await openStream(makeHandler(hub, { keepaliveMs: 0 }))
  await waitFor(() => silent.frames().length >= 1, 'snapshot frame')
  const won = await Promise.race([
    silent.reader.read().then(() => true),
    new Promise<boolean>((r) => setTimeout(() => r(false), 80)),
  ])
  assert.equal(won, false, 'idle stream with keepalive disabled must emit zero bytes')
})

// ---------------------------------------------------------------------------
// Transient live frames over HTTP
// ---------------------------------------------------------------------------

test('transient conversation.live frames reach HTTP clients only after the snapshot and never advance seq', { timeout: 60_000 }, async () => {
  const { hub } = track(makeHub())
  hub.redactFn = (t) => t.replaceAll('sk-secret-xyz', '[REDACTED]')
  const stream = await openStream(makeHandler(hub, { keepaliveMs: 0 }))
  await waitFor(() => stream.frames().length >= 1, 'snapshot frame')
  hub.publishTransientLive({ conversationId: 42, text: 'token=sk-secret-xyz', thinking: 'think sk-secret-xyz', tools: [], updatedAt: 1000 })
  hub.publishTransientLive({ conversationId: 42, text: 'token=sk-secret-xyz more', tools: [], updatedAt: 1100 })
  await waitFor(() => stream.frames().some((f) => f.event === 'conversation.live.delta'), 'delta frame')
  const live = stream.frames().find((f) => f.event === 'conversation.live')
  assert.deepEqual(live?.data, {
    live: { conversationId: 42, text: 'token=[REDACTED]', thinking: 'think [REDACTED]', tools: [], updatedAt: 1000, rev: 1 },
  })
  const delta = stream.frames().find((f) => f.event === 'conversation.live.delta')!.data as { delta: { baseRev: number; rev: number } }
  assert.equal(delta.delta.baseRev, 1)
  assert.equal(delta.delta.rev, 2)
  assert.equal(hub.seq, 0, 'transient frames never increment durable seq')
})
