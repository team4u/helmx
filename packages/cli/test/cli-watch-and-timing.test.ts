/**
 * CLI SSE watch (`events watch` / `conversations watch` settle, timeout & abort) and timing observability tests.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  formatAskWaiting,
  formatConversationTiming,
  formatDurationMs,
  formatStopwatchMs,
  projectConversationForHuman,
  resolveConversationTiming,
} from '../src/timing.js'
import {
  makeCliEnv,
  makeConversationSummary,
  parseCliError,
  runCliCaptured,
  startMockHub,
  useTempDir,
  waitFor,
} from './helpers/cli-harness.js'

test('events watch: SSE snapshot + deltas, --json emits one line per event', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'helmx-cli-test-')
  const snapshot = {
    bootId: '00000000-0000-0000-0000-000000000001',
    seq: 5,
    conversations: [makeConversationSummary({ id: 1, title: 'assist', cwd: '/', model: 'm', completionSeq: 1, createdAt: 0, updatedAt: 0 })],
    pendingAsks: [],
    plugins: [],
  }
  const hub = await startMockHub(
    {
      'GET /api/events': (_body, _req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        // Split across chunk and CRLF/LF boundaries to verify parser robustness
        res.write(`event: snapshot\r\ndata: ${JSON.stringify(snapshot)}\r\n\r`)
        res.write(`\nevent: conversation.upsert\ndata: ${JSON.stringify({ seq: 6, event: { type: 'conversation.upsert', conversation: { id: 1, title: 'assist', status: 'working' } } })}\n\n`)
        res.write(': keepalive\n\n')
        res.write(`event: notification\ndata: ${JSON.stringify({ seq: 7, event: { type: 'notification', level: 'info', title: 'hi' } })}\n\n`)
        res.end()
        return null
      },
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)
  const json = await runCliCaptured(['events', 'watch', '--json'], env)
  assert.equal(json.code, 0, json.err)
  const lines = json.out.trim().split('\n').map((l) => JSON.parse(l) as { seq?: number })
  assert.equal(lines[0]?.seq, 5)
  assert.equal(lines[1]?.seq, 6)
  assert.equal(lines[2]?.seq, 7)

  const human = await runCliCaptured(['events', 'watch'], env)
  assert.equal(human.code, 0, human.err)
  assert.match(human.out, /snapshot seq=5/)
  assert.match(human.out, /conversation\.upsert/)
  assert.match(human.out, /notification/)
})

test('conversations watch: settles via SSE upserts; --json NDJSON frames; --quiet prints only the final line', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'helmx-cli-test-')
  const conv = makeConversationSummary({ id: 7, title: 'deploy', status: 'working' })
  const upsert = (seq: number, patch: Record<string, unknown>) =>
    `event: conversation.upsert\ndata: ${JSON.stringify({ seq, event: { type: 'conversation.upsert', conversation: { ...conv, ...patch } } })}\n\n`
  const hub = await startMockHub(
    {
      'GET /api/events': (_body, _req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(`event: snapshot\ndata: ${JSON.stringify({ bootId: 'b1', seq: 5, conversations: [conv], pendingAsks: [], plugins: [] })}\n\n`)
        res.write(upsert(6, { doing: 'bash: pnpm test' }))
        res.write(upsert(7, { status: 'blocked' }))
        res.write(upsert(8, { status: 'done', unread: true, doing: undefined }))
        res.end()
        return null
      },
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)

  const human = await runCliCaptured(['conversations', 'watch', '7'], env)
  assert.equal(human.code, 0, human.err)
  assert.match(human.out, /watching #7 deploy \(working\)/)
  assert.match(human.out, /doing: bash: pnpm test/)
  assert.match(human.out, /status: working -> blocked/)
  assert.match(human.out, /status: blocked -> done/)
  assert.match(human.out, /settled: done/)

  const json = await runCliCaptured(['conversations', 'watch', '7', '--json'], env)
  assert.equal(json.code, 0, json.err)
  const lines = json.out.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
  assert.equal(lines[0]?.['type'], 'watch')
  assert.deepEqual(lines[1], { type: 'doing', conversationId: 7, doing: 'bash: pnpm test' })
  assert.deepEqual(lines[2], { type: 'status', conversationId: 7, status: 'blocked' })
  assert.deepEqual(lines[3], { type: 'status', conversationId: 7, status: 'done' })
  const result = lines.at(-1) as Record<string, unknown>
  assert.equal(result['type'], 'result')
  assert.equal(result['status'], 'done')

  const quiet = await runCliCaptured(['conversations', 'watch', '7', '--quiet'], env)
  assert.equal(quiet.code, 0, quiet.err)
  assert.equal(quiet.out.trim().split('\n').length, 1)
  assert.match(quiet.out, /settled: done/)
})

test('conversations watch: error settle exits 1, not-found, stream_closed, --timeout exits 124, and the self-watch guard', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'helmx-cli-test-')
  const conv = makeConversationSummary({ id: 9, title: 'boom', status: 'working' })
  const snapshot = `event: snapshot\ndata: ${JSON.stringify({ bootId: 'b1', seq: 5, conversations: [conv], pendingAsks: [], plugins: [] })}\n\n`
  const hub = await startMockHub(
    {
      'GET /api/events': (_body, _req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(snapshot)
        res.write(`event: conversation.upsert\ndata: ${JSON.stringify({ seq: 6, event: { type: 'conversation.upsert', conversation: { ...conv, status: 'error', lastError: 'model_error: boom' } } })}\n\n`)
        res.end()
        return null
      },
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)

  const failed = await runCliCaptured(['conversations', 'watch', '9'], env)
  assert.equal(failed.code, 1)
  assert.match(failed.out, /settled: error — model_error: boom/)

  const jsonFailed = await runCliCaptured(['conversations', 'watch', '9', '--json', '--quiet'], env)
  assert.equal(jsonFailed.code, 1)
  const result = JSON.parse(jsonFailed.out.trim()) as Record<string, unknown>
  assert.equal(result['type'], 'result')
  assert.equal(result['status'], 'error')
  assert.equal(result['lastError'], 'model_error: boom')

  // Missing from the snapshot: explicit not-found, never fabricate a wait.
  const missing = await runCliCaptured(['conversations', 'watch', '404', '--json'], env)
  assert.equal(missing.code, 1)
  assert.equal(parseCliError(missing).code, 'conversation_not_found')

  // Stream ends mid-turn without settle: explicit stream_closed.
  const closed = await startMockHub(
    {
      'GET /api/events': (_body, _req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(snapshot)
        res.end()
        return null
      },
    },
    { autoRegisterCleanup: t },
  )
  const cut = await runCliCaptured(['conversations', 'watch', '9', '--json'], makeCliEnv(closed.url, dir))
  assert.equal(cut.code, 1)
  assert.equal(parseCliError(cut).code, 'stream_closed')

  // --timeout with a stream that never settles: give up with exit 124 (coreutils convention).
  const stalled = await startMockHub(
    {
      'GET /api/events': (_body, _req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.on('error', () => {})
        res.write(snapshot)
        // Bounded safety end: the CLI aborts at its --timeout well before this fires; ending the
        // response also guarantees server.close() completes in cleanup.
        const endTimer = setTimeout(() => res.end(), 5_000)
        endTimer.unref?.()
        return null
      },
    },
    { autoRegisterCleanup: t },
  )
  const timed = await runCliCaptured(['conversations', 'watch', '9', '--timeout', '150', '--json'], makeCliEnv(stalled.url, dir))
  assert.equal(timed.code, 124)
  assert.equal(parseCliError(timed).code, 'watch_timeout')

  // Invalid --timeout is rejected client-side.
  const badTimeout = await runCliCaptured(['conversations', 'watch', '9', '--timeout', '0', '--json'], env)
  assert.equal(badTimeout.code, 1)
  assert.equal(parseCliError(badTimeout).code, 'invalid_flag_value')

  // --current is intentionally not offered (watching the executing conversation is a circular wait).
  const withCurrent = await runCliCaptured(['conversations', 'watch', '9', '--current', '--json'], env)
  assert.equal(withCurrent.code, 1)
  assert.equal(parseCliError(withCurrent).code, 'unknown_flag')

  // Missing id: explicit target error.
  const noId = await runCliCaptured(['conversations', 'watch', '--json'], env)
  assert.equal(noId.code, 1)
  assert.equal(parseCliError(noId).code, 'missing_conversation_target')

  // Self-watch inside a managed turn (HELMX_ENV=1 + matching HELMX_CONVERSATION_ID): fail fast
  // instead of deadlocking on a turn that can never settle while this tool call is blocked.
  const selfEnv = makeCliEnv(hub.url, dir, { HELMX_ENV: '1', HELMX_CONVERSATION_ID: '9' })
  const self = await runCliCaptured(['conversations', 'watch', '9', '--json'], selfEnv)
  assert.equal(self.code, 1)
  assert.equal(parseCliError(self).code, 'self_watch_forbidden')

  // Managed env but a different conversation id: no false positive (agent watching a subagent run).
  const otherEnv = makeCliEnv(hub.url, dir, { HELMX_ENV: '1', HELMX_CONVERSATION_ID: '8' })
  const other = await runCliCaptured(['conversations', 'watch', '9'], otherEnv)
  assert.equal(other.code, 1)
  assert.match(other.out, /settled: error/)

  // Human terminal (no HELMX_ENV anchor) with a manually exported id: guard does not apply.
  const humanEnv = makeCliEnv(hub.url, dir, { HELMX_CONVERSATION_ID: '9' })
  const human = await runCliCaptured(['conversations', 'watch', '9'], humanEnv)
  assert.equal(human.code, 1)
  assert.match(human.out, /settled: error/)
})

test('conversations watch: a status outside the protocol enum is never accepted (upsert ignored; snapshot entry treated as absent)', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'helmx-cli-test-')
  const conv = makeConversationSummary({ id: 13, title: 'odd', status: 'working' })
  const upsert = (seq: number, conversation: Record<string, unknown>) =>
    `event: conversation.upsert\ndata: ${JSON.stringify({ seq, event: { type: 'conversation.upsert', conversation } })}\n\n`
  const hub = await startMockHub(
    {
      'GET /api/events': (_body, _req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(`event: snapshot\ndata: ${JSON.stringify({ bootId: 'b1', seq: 5, conversations: [conv], pendingAsks: [], plugins: [] })}\n\n`)
        res.write(upsert(6, { ...conv, status: 'paused' }))
        res.write(upsert(7, { ...conv, status: 'done' }))
        res.end()
        return null
      },
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)

  const human = await runCliCaptured(['conversations', 'watch', '13'], env)
  assert.equal(human.code, 0, human.err)
  assert.doesNotMatch(human.out, /paused/)
  assert.match(human.out, /status: working -> done/)
  assert.match(human.out, /settled: done/)

  const unknownSnapshot = await startMockHub(
    {
      'GET /api/events': (_body, _req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(`event: snapshot\ndata: ${JSON.stringify({ bootId: 'b1', seq: 5, conversations: [{ ...conv, status: 'paused' }], pendingAsks: [], plugins: [] })}\n\n`)
        res.end()
        return null
      },
    },
    { autoRegisterCleanup: t },
  )
  const rejected = await runCliCaptured(['conversations', 'watch', '13', '--json'], makeCliEnv(unknownSnapshot.url, dir))
  assert.equal(rejected.code, 1)
  assert.equal(parseCliError(rejected).code, 'conversation_not_found')
})

test('conversations watch: settles while the SSE connection stays open (no res.end), and the client disconnects', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'helmx-cli-test-')
  const conv = makeConversationSummary({ id: 11, title: 'deploy', status: 'working' })
  const upsert = (seq: number, patch: Record<string, unknown>) =>
    `event: conversation.upsert\ndata: ${JSON.stringify({ seq, event: { type: 'conversation.upsert', conversation: { ...conv, ...patch } } })}\n\n`
  let clientDisconnected = false
  const hub = await startMockHub(
    {
      'GET /api/events': (_body, _req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        // The mock hub consumes the request body before dispatching, so req 'close' is already
        // consumed: premature response close (client dropped the socket) is the reliable signal.
        res.on('close', () => {
          if (!res.writableEnded) clientDisconnected = true
        })
        res.write(`event: snapshot\ndata: ${JSON.stringify({ bootId: 'b1', seq: 5, conversations: [conv], pendingAsks: [], plugins: [] })}\n\n`)
        res.write(upsert(6, { doing: 'bash: pnpm test' }))
        res.write(upsert(7, { status: 'done', unread: true, doing: undefined }))
        // A real Hub never ends the SSE stream after a settle frame: keep the connection open,
        // only closing it in teardown (registered later than the hub cleanup, so it runs first).
        t.after(() => res.end())
        return null
      },
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)

  const human = await runCliCaptured(['conversations', 'watch', '11'], env)
  assert.equal(human.code, 0, human.err)
  assert.match(human.out, /watching #11 deploy \(working\)/)
  assert.match(human.out, /status: working -> done/)
  assert.match(human.out, /settled: done/)
  // Settle must actually tear down the subscription: the server observes the client socket closing.
  await waitFor(() => clientDisconnected, { timeoutMs: 5_000, message: 'watch must disconnect from the SSE stream after settle' })
})

test('conversations watch: deterministic abort against a stream that ignores AbortSignal and never rejects read()', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'helmx-cli-test-')
  const conv = makeConversationSummary({ id: 12, title: 'deploy', status: 'working' })
  const snapshotFrame = `event: snapshot\ndata: ${JSON.stringify({ bootId: 'b1', seq: 5, conversations: [conv], pendingAsks: [], plugins: [] })}\n\n`
  const upsert = (seq: number, patch: Record<string, unknown>) =>
    `event: conversation.upsert\ndata: ${JSON.stringify({ seq, event: { type: 'conversation.upsert', conversation: { ...conv, ...patch } } })}\n\n`
  const encoder = new TextEncoder()
  // Fault injection: undici long-lived streams do not reliably reject a pending read() when the
  // fetch AbortSignal fires. A plain ReadableStream that ignores init.signal models that exactly.
  const hostileFetch = (frames: string[], hangCancel = false): typeof fetch =>
    (async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          for (const frame of frames) controller.enqueue(encoder.encode(frame))
        },
        ...(hangCancel ? { cancel: (): Promise<void> => new Promise<void>(() => {}) } : {}),
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } })) as typeof fetch
  const env = makeCliEnv('http://127.0.0.1:9', dir) // baseUrl is never contacted: fetch is fully injected

  // (a) Settle inside onFrame aborts synchronously: must print the result line and exit 0
  //     immediately (loop exit must not depend on the pending read() rejecting).
  const settled = await runCliCaptured(['conversations', 'watch', '12', '--json'], env, {
    fetch: hostileFetch([snapshotFrame, upsert(6, { status: 'done', unread: true, doing: undefined })]),
  })
  assert.equal(settled.code, 0, settled.err)
  const result = JSON.parse(settled.out.trim().split('\n').at(-1) ?? '{}') as Record<string, unknown>
  assert.equal(result['type'], 'result')
  assert.equal(result['status'], 'done')

  // (b) Silent stream + --timeout: the async timeout abort must break the pending read()
  //     deterministically (exit 124, coreutils timeout convention).
  const timed = await runCliCaptured(['conversations', 'watch', '12', '--timeout', '150', '--json'], env, {
    fetch: hostileFetch([snapshotFrame]),
  })
  assert.equal(timed.code, 124)
  assert.equal(parseCliError(timed).code, 'watch_timeout')

  // (c) A cancel() that never resolves must not turn teardown into a second hang.
  const hungCancel = await runCliCaptured(['conversations', 'watch', '12', '--json'], env, {
    fetch: hostileFetch([snapshotFrame, upsert(6, { status: 'done', unread: true, doing: undefined })], true),
  })
  assert.equal(hungCancel.code, 0, hungCancel.err)
  assert.match(hungCancel.out, /"type":"result"/)
})

test('CLI timing helpers: deterministic duration/stopwatch formatting, honest conversation timing, and human projection', { timeout: 60_000 }, () => {
  // formatDurationMs: settled tiers without carry artifacts
  assert.equal(formatDurationMs(undefined), '')
  assert.equal(formatDurationMs(-1), '')
  assert.equal(formatDurationMs(Number.NaN), '')
  assert.equal(formatDurationMs(0), '0ms')
  assert.equal(formatDurationMs(450), '450ms')
  assert.equal(formatDurationMs(999), '999ms')
  assert.equal(formatDurationMs(1_000), '1.0s')
  assert.equal(formatDurationMs(12_400), '12.4s')
  assert.equal(formatDurationMs(59_949), '59.9s')
  assert.equal(formatDurationMs(59_950), '1m0s')
  assert.equal(formatDurationMs(135_000), '2m15s')
  assert.equal(formatDurationMs(3_599_499), '59m59s')
  assert.equal(formatDurationMs(3_599_500), '1h0m')
  assert.equal(formatDurationMs(7_620_000), '2h7m')

  // formatStopwatchMs: live whole-second flooring with zero-padded minor units
  assert.equal(formatStopwatchMs(undefined), '')
  assert.equal(formatStopwatchMs(-50), '')
  assert.equal(formatStopwatchMs(0), '0s')
  assert.equal(formatStopwatchMs(999), '0s')
  assert.equal(formatStopwatchMs(45_999), '45s')
  assert.equal(formatStopwatchMs(60_000), '1m00s')
  assert.equal(formatStopwatchMs(65_999), '1m05s')
  assert.equal(formatStopwatchMs(3_599_999), '59m59s')
  assert.equal(formatStopwatchMs(3_600_000), '1h00m')
  assert.equal(formatStopwatchMs(3_900_000), '1h05m')

  const now = 1_000_000

  // Blocked with pendingAskSince: waiting only vs waiting + prior cumulative run
  assert.equal(
    formatConversationTiming({ status: 'blocked', pendingAskCount: 1, pendingAskSince: now - 90_000, runDurationMs: 0 }, now),
    'waiting 1m30s',
  )
  assert.equal(
    formatConversationTiming(
      { status: 'blocked', pendingAskCount: 1, pendingAskSince: now - 45_000, runStartedAt: now - 70_000, runDurationMs: 240_000 },
      now,
    ),
    'waiting 45s (total 5m10s)',
  )
  assert.equal(
    formatConversationTiming({ status: 'blocked', pendingAskCount: 1, pendingAskSince: now - 45_000, runDurationMs: 240_000 }, now),
    'waiting 45s (total 4m0s)',
  )
  // Blocked without pendingAskSince never fabricates waiting 0s; falls back to active run or empty
  assert.equal(
    formatConversationTiming({ status: 'blocked', runStartedAt: now - 30_000, runDurationMs: 0 }, now),
    'running 30s',
  )
  assert.equal(
    formatConversationTiming({ status: 'blocked', pendingAskCount: 0, pendingAskSince: now - 45_000, runDurationMs: 0 }, now),
    '',
  )

  // Working with runStartedAt: current turn only vs current + cumulative
  assert.equal(
    formatConversationTiming({ status: 'working', runStartedAt: now - 23_000, runDurationMs: 0 }, now),
    'running 23s',
  )
  assert.equal(
    formatConversationTiming({ status: 'working', runStartedAt: now - 23_000, runDurationMs: 202_000 }, now),
    'running 23s (total 3m45s)',
  )
  // Clock skew clamps cleanly to 0s (never negative) when runStartedAt IS present
  assert.equal(
    formatConversationTiming({ status: 'working', runStartedAt: now + 500, runDurationMs: 0 }, now),
    'running 0s',
  )
  // Working without runStartedAt never fabricates 0s
  assert.equal(formatConversationTiming({ status: 'working', runDurationMs: 0 }, now), '')
  assert.equal(formatConversationTiming({ status: 'working', runDurationMs: 90_000 }, now), 'total 1m30s')

  // Idle / done / error: ignores stale live anchors and omits zero/absent duration
  assert.equal(
    formatConversationTiming({ status: 'done', runDurationMs: 135_000, runStartedAt: now - 5_000, pendingAskSince: now - 2_000 }, now),
    'total 2m15s',
  )
  assert.equal(formatConversationTiming({ status: 'idle', runDurationMs: 450 }, now), 'total 450ms')
  assert.equal(formatConversationTiming({ status: 'error', runDurationMs: 12_400 }, now), 'total 12.4s')
  assert.equal(formatConversationTiming({ status: 'idle', runDurationMs: 0 }, now), '')
  assert.equal(formatConversationTiming({ status: 'done' }, now), '')
  assert.deepEqual(resolveConversationTiming({ status: 'idle', runDurationMs: 0, pendingAskCount: 0 }, now), {
    settledRunMs: 0,
    isRunning: false,
    isBlocked: false,
  })

  // projectConversationForHuman: places timing right after status, drops raw ms/epoch keys, omits when empty
  const activeProjected = projectConversationForHuman(
    { id: 1, title: 't', status: 'working', runDurationMs: 202_000, runStartedAt: now - 23_000, entries: [] },
    now,
  )
  assert.deepEqual(Object.keys(activeProjected), ['id', 'title', 'status', 'timing', 'entries'])
  assert.equal(activeProjected.timing, 'running 23s (total 3m45s)')

  const idleProjected = projectConversationForHuman(
    { id: 2, title: 'fresh', status: 'idle', runDurationMs: 0, entries: [] },
    now,
  )
  assert.deepEqual(Object.keys(idleProjected), ['id', 'title', 'status', 'entries'])
  assert.equal('timing' in idleProjected, false)

  // formatAskWaiting: pending asks only, omits missing/zero timestamps
  assert.equal(formatAskWaiting({ status: 'pending', createdAt: now - 65_000 }, now), '1m05s')
  assert.equal(formatAskWaiting({ status: 'answered', createdAt: now - 65_000 }, now), '')
  assert.equal(formatAskWaiting({ status: 'pending', createdAt: 0 }, now), '')
  assert.equal(formatAskWaiting({ status: 'pending' }, now), '')
})

test('conversations list and get: human timing observability without fabricating 0s, and verbatim --json passthrough', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'helmx-cli-timing-')
  const baseNow = Date.now()
  const blockedWaitOnly = makeConversationSummary({
    id: 1,
    title: 'Approve deploy',
    status: 'blocked',
    pendingAskCount: 1,
    pendingAskSince: baseNow - 125_000,
    runDurationMs: 0,
  })
  const blockedWithHistory = makeConversationSummary({
    id: 2,
    title: 'Review migration',
    status: 'blocked',
    pendingAskCount: 1,
    pendingAskSince: baseNow - 45_000,
    runStartedAt: baseNow - 70_000,
    runDurationMs: 240_000,
  })
  const workingFresh = makeConversationSummary({
    id: 3,
    title: 'Indexing repo',
    status: 'working',
    runStartedAt: baseNow - 25_000,
    runDurationMs: 0,
  })
  const workingWithHistory = makeConversationSummary({
    id: 4,
    title: 'Fix auth bug',
    status: 'working',
    runStartedAt: baseNow - 25_000,
    runDurationMs: 200_000,
  })
  const doneWithHistory = makeConversationSummary({
    id: 5,
    title: 'Audit logs',
    status: 'done',
    runDurationMs: 135_000,
  })
  const idleEmpty = makeConversationSummary({
    id: 6,
    title: 'Fresh chat',
    status: 'idle',
    runDurationMs: 0,
  })
  const workingNoAnchor = makeConversationSummary({
    id: 7,
    title: 'Missing start anchor',
    status: 'working',
    runDurationMs: 0,
  })

  const listPayload = [
    blockedWaitOnly,
    blockedWithHistory,
    workingFresh,
    workingWithHistory,
    doneWithHistory,
    idleEmpty,
    workingNoAnchor,
  ]

  const hub = await startMockHub(
    {
      'GET /api/conversations': () => ({ body: listPayload }),
      'GET /api/conversations/1': () => ({ body: { ...blockedWaitOnly, entries: [] } }),
      'GET /api/conversations/4': () => ({ body: { ...workingWithHistory, entries: [], nextCursor: 'cur-4' } }),
      'GET /api/conversations/5': () => ({ body: { ...doneWithHistory, entries: [] } }),
      'GET /api/conversations/6': () => ({ body: { ...idleEmpty, entries: [] } }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)

  // 1. conversations list (human)
  const listHuman = await runCliCaptured(['conversations', 'list'], env)
  assert.equal(listHuman.code, 0, listHuman.err)
  const listLines = listHuman.out.trim().split('\n')
  assert.match(listLines[0]!, /^id\s+status\s+timing\s+profile\s+node\s+title/)
  const rowOf = (title: string): string => {
    const found = listLines.find((line) => line.includes(title))
    assert.ok(found, `missing row for "${title}" in:\n${listHuman.out}`)
    return found
  }
  assert.match(rowOf('Approve deploy'), /blocked\s+waiting 2m\d\ds\s+/)
  assert.match(rowOf('Review migration'), /blocked\s+waiting (?:4\ds|5\ds|1m\d\ds) \(total 5m\d\ds\)/)
  assert.match(rowOf('Indexing repo'), /working\s+running (?:2\ds|3\ds)\s+assistant/)
  assert.doesNotMatch(rowOf('Indexing repo'), /total/)
  assert.match(rowOf('Fix auth bug'), /working\s+running (?:2\ds|3\ds) \(total 3m[45]\ds\)/)
  assert.match(rowOf('Audit logs'), /done\s+total 2m15s\s+/)
  // Rows with no timing data must leave timing blank and never fabricate 0s
  for (const title of ['Fresh chat', 'Missing start anchor']) {
    const row = rowOf(title)
    assert.doesNotMatch(row, /\b0s\b|\b0ms\b|waiting|running|total/, `row "${title}" must omit timing: ${row}`)
  }

  // 2. conversations list (--json) preserves all new timing fields verbatim
  const listJson = await runCliCaptured(['conversations', 'list', '--json'], env)
  assert.equal(listJson.code, 0, listJson.err)
  const parsedList = JSON.parse(listJson.out) as Array<Record<string, unknown>>
  assert.equal(parsedList[0]?.['pendingAskSince'], blockedWaitOnly.pendingAskSince)
  assert.equal(parsedList[0]?.['runDurationMs'], 0)
  assert.equal(parsedList[1]?.['pendingAskSince'], blockedWithHistory.pendingAskSince)
  assert.equal(parsedList[1]?.['runStartedAt'], blockedWithHistory.runStartedAt)
  assert.equal(parsedList[1]?.['runDurationMs'], 240_000)
  assert.equal(parsedList[3]?.['runStartedAt'], workingWithHistory.runStartedAt)
  assert.equal(parsedList[3]?.['runDurationMs'], 200_000)

  // 3. conversations get (human & --json)
  const getBlocked = await runCliCaptured(['conversations', 'get', '1'], env)
  assert.equal(getBlocked.code, 0, getBlocked.err)
  assert.match(getBlocked.out, /timing\s+waiting 2m\d\ds/)
  assert.doesNotMatch(getBlocked.out, /^pendingAskSince\b/m)
  assert.doesNotMatch(getBlocked.out, /^runDurationMs\b/m)

  const getWorking = await runCliCaptured(['conversations', 'get', '4'], env)
  assert.equal(getWorking.code, 0, getWorking.err)
  assert.match(getWorking.out, /timing\s+running (?:2\ds|3\ds) \(total 3m[45]\ds\)/)
  assert.doesNotMatch(getWorking.out, /^runStartedAt\b/m)

  const getDone = await runCliCaptured(['conversations', 'get', '5'], env)
  assert.equal(getDone.code, 0, getDone.err)
  assert.match(getDone.out, /timing\s+total 2m15s/)

  const getIdle = await runCliCaptured(['conversations', 'get', '6'], env)
  assert.equal(getIdle.code, 0, getIdle.err)
  assert.doesNotMatch(getIdle.out, /^timing\b/m)
  assert.doesNotMatch(getIdle.out, /^runDurationMs\b/m)
  assert.doesNotMatch(getIdle.out, /\b0s\b/)

  const getWorkingJson = await runCliCaptured(['conversations', 'get', '4', '--json'], env)
  assert.equal(getWorkingJson.code, 0, getWorkingJson.err)
  const parsedDetail = JSON.parse(getWorkingJson.out) as Record<string, unknown>
  assert.equal(parsedDetail['runStartedAt'], workingWithHistory.runStartedAt)
  assert.equal(parsedDetail['runDurationMs'], 200_000)
  assert.equal(parsedDetail['nextCursor'], 'cur-4')

  const getBlockedJson = await runCliCaptured(['conversations', 'get', '1', '--json'], env)
  assert.equal(getBlockedJson.code, 0, getBlockedJson.err)
  const parsedBlocked = JSON.parse(getBlockedJson.out) as Record<string, unknown>
  assert.equal(parsedBlocked['pendingAskSince'], blockedWaitOnly.pendingAskSince)
  assert.equal(parsedBlocked['runDurationMs'], 0)
})

test('conversations watch and asks list: surface timing honestly in human mode and keep --json intact', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'helmx-cli-watch-asks-timing-')
  const baseNow = Date.now()
  const activeConv = makeConversationSummary({
    id: 21,
    title: 'release',
    status: 'working',
    runStartedAt: baseNow - 30_000,
    runDurationMs: 120_000,
  })
  const settledConv = { ...activeConv, status: 'done' as const, runStartedAt: undefined, runDurationMs: 155_000 }
  const hub = await startMockHub(
    {
      'GET /api/events': (_body, _req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(
          `event: snapshot\ndata: ${JSON.stringify({ bootId: 'b1', seq: 1, serverTime: baseNow, conversations: [activeConv], pendingAsks: [], plugins: [] })}\n\n`,
        )
        res.write(
          `event: conversation.upsert\ndata: ${JSON.stringify({ seq: 2, event: { type: 'conversation.upsert', conversation: settledConv } })}\n\n`,
        )
        res.end()
        return null
      },
      'GET /api/asks': () => ({
        body: [
          {
            id: 'ask-1',
            conversationId: 21,
            title: { en: 'Confirm prod deploy', 'zh-CN': '确认生产发布' },
            fields: [],
            status: 'pending',
            createdAt: baseNow - 75_000,
          },
          { id: 'ask-2', conversationId: 22, title: 'Legacy ask without time', fields: [], status: 'pending', createdAt: 0 },
        ],
      }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)

  // conversations watch (human) surfaces initial live timing and final settled total
  const watchHuman = await runCliCaptured(['conversations', 'watch', '21'], env)
  assert.equal(watchHuman.code, 0, watchHuman.err)
  assert.match(watchHuman.out, /watching #21 release \(working\) — running (?:3\ds|4\ds) \(total 2m\d\ds\)/)
  assert.match(watchHuman.out, /settled: done \(in [^,]+, total 2m35s\)/)

  // conversations watch (--json) preserves timing fields on watch.conversation and result.runDurationMs
  const watchJson = await runCliCaptured(['conversations', 'watch', '21', '--json'], env)
  assert.equal(watchJson.code, 0, watchJson.err)
  const watchFrames = watchJson.out.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
  const initialConv = watchFrames[0]?.['conversation'] as Record<string, unknown>
  assert.equal(initialConv['runStartedAt'], activeConv.runStartedAt)
  assert.equal(initialConv['runDurationMs'], 120_000)
  const finalFrame = watchFrames.at(-1) as Record<string, unknown>
  assert.equal(finalFrame['type'], 'result')
  assert.equal(finalFrame['runDurationMs'], 155_000)

  // events watch (human) appends timing on conversation.upsert when present
  const eventsHuman = await runCliCaptured(['events', 'watch'], env)
  assert.equal(eventsHuman.code, 0, eventsHuman.err)
  assert.match(eventsHuman.out, /conversation\.upsert\s+#21 release \(done\) — total 2m35s/)

  // asks list (human & --json)
  const asksHuman = await runCliCaptured(['asks', 'list'], env)
  assert.equal(asksHuman.code, 0, asksHuman.err)
  const askLines = asksHuman.out.trim().split('\n')
  assert.match(askLines[0]!, /^id\s+conversation\s+status\s+waiting\s+title/)
  const ask1Row = askLines.find((l) => l.includes('ask-1'))!
  assert.match(ask1Row, /#21\s+pending\s+1m\d\ds\s+Confirm prod deploy/)
  const ask2Row = askLines.find((l) => l.includes('ask-2'))!
  assert.doesNotMatch(ask2Row, /\b0s\b/, `missing createdAt must omit waiting time: ${ask2Row}`)

  const asksJson = await runCliCaptured(['asks', 'list', '--json'], env)
  assert.equal(asksJson.code, 0, asksJson.err)
  const parsedAsks = JSON.parse(asksJson.out) as Array<Record<string, unknown>>
  assert.equal(parsedAsks.length, 2)
  assert.deepEqual(parsedAsks[0]?.['title'], { en: 'Confirm prod deploy', 'zh-CN': '确认生产发布' })
  assert.equal(parsedAsks[0]?.['createdAt'], baseNow - 75_000)
})
