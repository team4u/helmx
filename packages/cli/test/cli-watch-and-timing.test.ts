/**
 * CLI SSE watch (`events watch` / `conversations watch` settle, timeout & abort),
 * timing observability, and HubClient.streamSse CR/CRLF framing tests.
 */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { HubClient } from '../src/hub-client.js'
import {
  formatAskWaiting,
  formatConversationTiming,
  formatDurationMs,
  formatStopwatchMs,
  projectConversationForHuman,
  resolveConversationTiming,
} from '../src/timing.js'
import {
  assertMatches,
  assertNotMatches,
  makeConversationSummary,
  openMockHubCli,
  openOfflineCli,
  waitFor,
} from './helpers/cli-harness.js'

const sseSnap = (conversations: unknown[], extra: Record<string, unknown> = {}) =>
  `event: snapshot\ndata: ${JSON.stringify({ bootId: 'b1', seq: 5, conversations, pendingAsks: [], plugins: [], ...extra })}\n\n`
const sseUpsert = (seq: number, conversation: unknown) =>
  `event: conversation.upsert\ndata: ${JSON.stringify({ seq, event: { type: 'conversation.upsert', conversation } })}\n\n`

test('events watch & conversations watch: SSE snapshot/deltas, NDJSON frames, --quiet, error/timeout/self-watch, unknown status, open-socket disconnect', async (t) => {
  // 1. events watch with chunk-split CRLF/LF + keepalive
  const snap1 = { bootId: '00000000-0000-0000-0000-000000000001', seq: 5, conversations: [makeConversationSummary({ id: 1, title: 'assist', cwd: '/', model: 'm', completionSeq: 1, createdAt: 0, updatedAt: 0 })], pendingAsks: [], plugins: [] }
  const evCli = await openMockHubCli(t, {
    'GET /api/events': (_b, _req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`event: snapshot\r\ndata: ${JSON.stringify(snap1)}\r\n\r`)
      res.write(`\n${sseUpsert(6, { id: 1, title: 'assist', status: 'working' })}`)
      res.write(': keepalive\n\n')
      res.write(`event: notification\ndata: ${JSON.stringify({ seq: 7, event: { type: 'notification', level: 'info', title: 'hi' } })}\n\n`)
      res.end()
      return null
    },
  })
  const evLines = (await evCli.ok(['events', 'watch', '--json'])).out.trim().split('\n').map((l) => JSON.parse(l) as { seq?: number })
  assert.deepEqual(evLines.map((l) => l.seq), [5, 6, 7])
  assertMatches((await evCli.ok(['events', 'watch'])).out, [/snapshot seq=5/, /conversation\.upsert/, /notification/])

  // 2. conversations watch settle (human / --json / --quiet)
  const conv7 = makeConversationSummary({ id: 7, title: 'deploy', status: 'working' })
  const w7 = await openMockHubCli(t, {
    'GET /api/events': (_b, _req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(sseSnap([conv7]) + sseUpsert(6, { ...conv7, doing: 'bash: pnpm test' }) + sseUpsert(7, { ...conv7, status: 'blocked' }) + sseUpsert(8, { ...conv7, status: 'done', unread: true, doing: undefined }))
      return null
    },
  })
  assertMatches((await w7.ok(['conversations', 'watch', '7'])).out, [/watching #7 deploy \(working\)/, /doing: bash: pnpm test/, /status: working -> blocked/, /status: blocked -> done/, /settled: done/])
  const w7Json = (await w7.ok(['conversations', 'watch', '7', '--json'])).out.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
  assert.equal(w7Json[0]?.['type'], 'watch')
  assert.deepEqual(w7Json.slice(1, 4), [
    { type: 'doing', conversationId: 7, doing: 'bash: pnpm test' },
    { type: 'status', conversationId: 7, status: 'blocked' },
    { type: 'status', conversationId: 7, status: 'done' },
  ])
  assert.equal(w7Json.at(-1)?.['type'], 'result')
  assert.equal(w7Json.at(-1)?.['status'], 'done')
  const quietOut = (await w7.ok(['conversations', 'watch', '7', '--quiet'])).out.trim()
  assert.equal(quietOut.split('\n').length, 1)
  assert.match(quietOut, /settled: done/)

  // 3. error settle, not-found, stream_closed, --timeout (124), guards & self-watch
  const conv9 = makeConversationSummary({ id: 9, title: 'boom', status: 'working' })
  let mode: 'error' | 'closed' | 'stalled' = 'error'
  const w9 = await openMockHubCli(t, {
    'GET /api/events': (_b, _req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.on('error', () => {})
      res.write(sseSnap([conv9]))
      if (mode === 'error') res.end(sseUpsert(6, { ...conv9, status: 'error', lastError: 'model_error: boom' }))
      else if (mode === 'closed') res.end()
      else setTimeout(() => res.end(), 5_000).unref?.()
      return null
    },
  })
  const errHuman = await w9.run(['conversations', 'watch', '9'])
  assert.equal(errHuman.code, 1)
  assert.match(errHuman.out, /settled: error — model_error: boom/)
  const errJson = await w9.run(['conversations', 'watch', '9', '--json', '--quiet'])
  assert.equal(errJson.code, 1)
  assert.deepEqual(
    (({ type, status, lastError }) => ({ type, status, lastError }))(JSON.parse(errJson.out.trim())),
    { type: 'result', status: 'error', lastError: 'model_error: boom' },
  )
  await w9.fail(['conversations', 'watch', '404'], 'conversation_not_found')
  mode = 'closed'
  await w9.fail(['conversations', 'watch', '9'], 'stream_closed')
  mode = 'stalled'
  await w9.fail(['conversations', 'watch', '9', '--timeout', '150'], 'watch_timeout', { exitCode: 124 })

  mode = 'error'
  for (const [argv, code] of [
    [['conversations', 'watch', '9', '--timeout', '0'], 'invalid_flag_value'],
    [['conversations', 'watch', '9', '--current'], 'unknown_flag'],
    [['conversations', 'watch'], 'missing_conversation_target'],
  ] as const) await w9.fail(argv, code)
  await w9.fail(['conversations', 'watch', '9'], 'self_watch_forbidden', { extraEnv: { HELMX_ENV: '1', HELMX_CONVERSATION_ID: '9' } })
  for (const extraEnv of [{ HELMX_ENV: '1', HELMX_CONVERSATION_ID: '8' }, { HELMX_CONVERSATION_ID: '9' }]) {
    const r = await w9.run(['conversations', 'watch', '9'], { extraEnv })
    assert.equal(r.code, 1)
    assert.match(r.out, /settled: error/)
  }

  // 4. Unknown status outside protocol enum ignored in upsert, rejected in snapshot
  const conv13 = makeConversationSummary({ id: 13, title: 'odd', status: 'working' })
  let unknownSnap = false
  const w13 = await openMockHubCli(t, {
    'GET /api/events': (_b, _req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(sseSnap([unknownSnap ? { ...conv13, status: 'paused' } : conv13]))
      if (!unknownSnap) res.write(sseUpsert(6, { ...conv13, status: 'paused' }) + sseUpsert(7, { ...conv13, status: 'done' }))
      res.end()
      return null
    },
  })
  const h13 = (await w13.ok(['conversations', 'watch', '13'])).out
  assertNotMatches(h13, [/paused/])
  assertMatches(h13, [/status: working -> done/, /settled: done/])
  unknownSnap = true
  await w13.fail(['conversations', 'watch', '13'], 'conversation_not_found')

  // 5. Open SSE connection disconnects immediately on settle
  const conv11 = makeConversationSummary({ id: 11, title: 'deploy', status: 'working' })
  let disconnected = false
  const w11 = await openMockHubCli(t, {
    'GET /api/events': (_b, _req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.on('close', () => { if (!res.writableEnded) disconnected = true })
      res.write(sseSnap([conv11]) + sseUpsert(6, { ...conv11, doing: 'bash: pnpm test' }) + sseUpsert(7, { ...conv11, status: 'done', unread: true, doing: undefined }))
      t.onTestFinished(() => { res.end() })
      return null
    },
  })
  assertMatches((await w11.ok(['conversations', 'watch', '11'])).out, [/watching #11 deploy \(working\)/, /status: working -> done/, /settled: done/])
  await waitFor(() => disconnected, { timeoutMs: 5_000, message: 'watch must disconnect after settle' })
})

test('CLI watches a split snapshot and keeps the wire parts separate for JSON output', async (t) => {
  const conv = makeConversationSummary({ id: 12, title: 'deploy', status: 'working' })
  const continuation = (event: string, payload: object) => `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`
  const cli = await openMockHubCli(t, {
    'GET /api/events': (_b, _req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(sseSnap([], { more: true })
        + continuation('snapshot.part', { seq: 5, conversations: [conv] })
        + continuation('snapshot.end', { seq: 5 })
        + sseUpsert(6, { ...conv, status: 'done' }))
      return null
    },
  })
  assert.match((await cli.ok(['conversations', 'watch', '12'])).out, /settled: done/)
  assert.match((await cli.ok(['events', 'watch'])).out, /snapshot seq=5 conversations=1/)
  const records = (await cli.ok(['events', 'watch', '--json'])).out.trim().split('\n').map((line) => JSON.parse(line))
  assert.deepEqual(records.slice(0, 3).map((frame) => frame.type), ['snapshot', 'snapshot.part', 'snapshot.end'])
})

test('conversations watch: deterministic abort against hostile stream ignoring AbortSignal & hanging cancel()', async (t) => {
  const { ok, fail } = openOfflineCli(t, { prefix: 'helmx-cli-watch-' })
  const conv = makeConversationSummary({ id: 12, title: 'deploy', status: 'working' })
  const snap = sseSnap([conv])
  const done = sseUpsert(6, { ...conv, status: 'done', unread: true, doing: undefined })
  const enc = new TextEncoder()
  const hostileFetch = (frames: string[], hangCancel = false): typeof fetch =>
    (async () => new Response(new ReadableStream<Uint8Array>({
      start(c) { for (const f of frames) c.enqueue(enc.encode(f)) },
      ...(hangCancel ? { cancel: () => new Promise<void>(() => {}) } : {}),
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } })) as typeof fetch

  const settled = await ok(['conversations', 'watch', '12', '--json'], { fetch: hostileFetch([snap, done]) })
  const res = JSON.parse(settled.out.trim().split('\n').at(-1) ?? '{}') as Record<string, unknown>
  assert.deepEqual([res['type'], res['status']], ['result', 'done'])

  await fail(['conversations', 'watch', '12', '--timeout', '150'], 'watch_timeout', { exitCode: 124, fetch: hostileFetch([snap]) })
  assert.match((await ok(['conversations', 'watch', '12', '--json'], { fetch: hostileFetch([snap, done], true) })).out, /"type":"result"/)
})

test('CLI timing helpers: duration/stopwatch formatting, conversation timing, human projection, and ask waiting', () => {
  for (const [ms, expected] of [
    [undefined, ''], [-1, ''], [Number.NaN, ''], [0, '0ms'], [450, '450ms'], [999, '999ms'],
    [1_000, '1.0s'], [12_400, '12.4s'], [59_949, '59.9s'], [59_950, '1m0s'], [135_000, '2m15s'],
    [3_599_499, '59m59s'], [3_599_500, '1h0m'], [7_620_000, '2h7m'],
  ] as const) assert.equal(formatDurationMs(ms), expected)

  for (const [ms, expected] of [
    [undefined, ''], [-50, ''], [0, '0s'], [999, '0s'], [45_999, '45s'],
    [60_000, '1m00s'], [65_999, '1m05s'], [3_599_999, '59m59s'], [3_600_000, '1h00m'], [3_900_000, '1h05m'],
  ] as const) assert.equal(formatStopwatchMs(ms), expected)

  const now = 1_000_000
  const convCases: Array<[Parameters<typeof formatConversationTiming>[0], string]> = [
    [{ status: 'blocked', pendingAskCount: 1, pendingAskSince: now - 90_000, runDurationMs: 0 }, 'waiting 1m30s'],
    [{ status: 'blocked', pendingAskCount: 1, pendingAskSince: now - 45_000, runStartedAt: now - 70_000, runDurationMs: 240_000 }, 'waiting 45s (total 5m10s)'],
    [{ status: 'blocked', pendingAskCount: 1, pendingAskSince: now - 45_000, runDurationMs: 240_000 }, 'waiting 45s (total 4m0s)'],
    [{ status: 'blocked', runStartedAt: now - 30_000, runDurationMs: 0 }, 'running 30s'],
    [{ status: 'blocked', pendingAskCount: 0, pendingAskSince: now - 45_000, runDurationMs: 0 }, ''],
    [{ status: 'working', runStartedAt: now - 23_000, runDurationMs: 0 }, 'running 23s'],
    [{ status: 'working', runStartedAt: now - 23_000, runDurationMs: 202_000 }, 'running 23s (total 3m45s)'],
    [{ status: 'working', runStartedAt: now + 500, runDurationMs: 0 }, 'running 0s'],
    [{ status: 'working', runDurationMs: 0 }, ''],
    [{ status: 'working', runDurationMs: 90_000 }, 'total 1m30s'],
    [{ status: 'done', runDurationMs: 135_000, runStartedAt: now - 5_000, pendingAskSince: now - 2_000 }, 'total 2m15s'],
    [{ status: 'idle', runDurationMs: 450 }, 'total 450ms'],
    [{ status: 'error', runDurationMs: 12_400 }, 'total 12.4s'],
    [{ status: 'idle', runDurationMs: 0 }, ''],
    [{ status: 'done' }, ''],
  ]
  for (const [input, expected] of convCases) assert.equal(formatConversationTiming(input, now), expected)
  assert.deepEqual(resolveConversationTiming({ status: 'idle', runDurationMs: 0, pendingAskCount: 0 }, now), { settledRunMs: 0, isRunning: false, isBlocked: false })

  const active = projectConversationForHuman({ id: 1, title: 't', status: 'working', runDurationMs: 202_000, runStartedAt: now - 23_000, entries: [] }, now)
  assert.deepEqual(Object.keys(active), ['id', 'title', 'status', 'timing', 'entries'])
  assert.equal(active.timing, 'running 23s (total 3m45s)')

  const idle = projectConversationForHuman({ id: 2, title: 'fresh', status: 'idle', runDurationMs: 0, entries: [] }, now)
  assert.deepEqual(Object.keys(idle), ['id', 'title', 'status', 'entries'])
  assert.equal('timing' in idle, false)

  assert.equal(formatAskWaiting({ status: 'pending', createdAt: now - 65_000 }, now), '1m05s')
  assert.equal(formatAskWaiting({ status: 'answered', createdAt: now - 65_000 }, now), '')
  assert.equal(formatAskWaiting({ status: 'pending', createdAt: 0 }, now), '')
  assert.equal(formatAskWaiting({ status: 'pending' }, now), '')
})

test('conversations list/get/watch & asks list: honest human timing and verbatim --json passthrough', async (t) => {
  const now = Date.now()
  const blockedWaitOnly = makeConversationSummary({ id: 1, title: 'Approve deploy', status: 'blocked', pendingAskCount: 1, pendingAskSince: now - 125_000, runDurationMs: 0 })
  const blockedWithHistory = makeConversationSummary({ id: 2, title: 'Review migration', status: 'blocked', pendingAskCount: 1, pendingAskSince: now - 45_000, runStartedAt: now - 70_000, runDurationMs: 240_000 })
  const workingFresh = makeConversationSummary({ id: 3, title: 'Indexing repo', status: 'working', runStartedAt: now - 25_000, runDurationMs: 0 })
  const workingWithHistory = makeConversationSummary({ id: 4, title: 'Fix auth bug', status: 'working', runStartedAt: now - 25_000, runDurationMs: 200_000 })
  const doneWithHistory = makeConversationSummary({ id: 5, title: 'Audit logs', status: 'done', runDurationMs: 135_000 })
  const idleEmpty = makeConversationSummary({ id: 6, title: 'Fresh chat', status: 'idle', runDurationMs: 0 })
  const workingNoAnchor = makeConversationSummary({ id: 7, title: 'Missing start anchor', status: 'working', runDurationMs: 0 })
  const activeConv = makeConversationSummary({ id: 21, title: 'release', status: 'working', runStartedAt: now - 30_000, runDurationMs: 120_000 })
  const settledConv = { ...activeConv, status: 'done' as const, runStartedAt: undefined, runDurationMs: 155_000 }

  const { ok, json } = await openMockHubCli(t, {
    'GET /api/conversations': () => ({ body: { conversations: [blockedWaitOnly, blockedWithHistory, workingFresh, workingWithHistory, doneWithHistory, idleEmpty, workingNoAnchor] } }),
    'GET /api/conversations/1': () => ({ body: { ...blockedWaitOnly, entries: [] } }),
    'GET /api/conversations/4': () => ({ body: { ...workingWithHistory, entries: [], nextCursor: 'cur-4' } }),
    'GET /api/conversations/5': () => ({ body: { ...doneWithHistory, entries: [] } }),
    'GET /api/conversations/6': () => ({ body: { ...idleEmpty, entries: [] } }),
    'GET /api/events': (_b, _req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(sseSnap([activeConv], { seq: 1, serverTime: now }) + sseUpsert(2, settledConv))
      return null
    },
    'GET /api/asks': () => ({
      body: [
        { id: 'ask-1', conversationId: 21, title: { en: 'Confirm prod deploy', 'zh-CN': '确认生产发布' }, fields: [], status: 'pending', createdAt: now - 75_000 },
        { id: 'ask-2', conversationId: 22, title: 'Legacy ask without time', fields: [], status: 'pending', createdAt: 0 },
      ],
    }),
  })

  // conversations list
  const listLines = (await ok(['conversations', 'list'])).out.trim().split('\n')
  assert.match(listLines[0]!, /^id\s+status\s+timing\s+profile\s+node\s+title/)
  const rowOf = (title: string) => { const l = listLines.find((x) => x.includes(title)); assert.ok(l); return l }
  assert.match(rowOf('Approve deploy'), /blocked\s+waiting 2m\d\ds\s+/)
  assert.match(rowOf('Review migration'), /blocked\s+waiting (?:4\ds|5\ds|1m\d\ds) \(total 5m\d\ds\)/)
  assert.match(rowOf('Indexing repo'), /working\s+running (?:2\ds|3\ds)\s+assistant/)
  assert.doesNotMatch(rowOf('Indexing repo'), /total/)
  assert.match(rowOf('Fix auth bug'), /working\s+running (?:2\ds|3\ds) \(total 3m[45]\ds\)/)
  assert.match(rowOf('Audit logs'), /done\s+total 2m15s\s+/)
  for (const title of ['Fresh chat', 'Missing start anchor']) assert.doesNotMatch(rowOf(title), /\b0s\b|\b0ms\b|waiting|running|total/)

  const { conversations: parsedList } = await json<{ conversations: Array<Record<string, unknown>> }>(['conversations', 'list'])
  assert.deepEqual([parsedList[0]?.['pendingAskSince'], parsedList[0]?.['runDurationMs'], parsedList[1]?.['runStartedAt'], parsedList[1]?.['runDurationMs'], parsedList[3]?.['runDurationMs']],
    [blockedWaitOnly.pendingAskSince, 0, blockedWithHistory.runStartedAt, 240_000, 200_000])

  // conversations get
  const g1 = (await ok(['conversations', 'get', '1'])).out
  assert.match(g1, /timing\s+waiting 2m\d\ds/)
  assertNotMatches(g1, [/^pendingAskSince\b/m, /^runDurationMs\b/m])
  const g4 = (await ok(['conversations', 'get', '4'])).out
  assert.match(g4, /timing\s+running (?:2\ds|3\ds) \(total 3m[45]\ds\)/)
  assert.doesNotMatch(g4, /^runStartedAt\b/m)
  assert.match((await ok(['conversations', 'get', '5'])).out, /timing\s+total 2m15s/)
  assertNotMatches((await ok(['conversations', 'get', '6'])).out, [/^timing\b/m, /^runDurationMs\b/m, /\b0s\b/])

  const g4Json = await json<Record<string, unknown>>(['conversations', 'get', '4'])
  assert.deepEqual([g4Json['runStartedAt'], g4Json['runDurationMs'], g4Json['nextCursor']], [workingWithHistory.runStartedAt, 200_000, 'cur-4'])
  const g1Json = await json<Record<string, unknown>>(['conversations', 'get', '1'])
  assert.deepEqual([g1Json['pendingAskSince'], g1Json['runDurationMs']], [blockedWaitOnly.pendingAskSince, 0])

  // conversations watch + events watch + asks list
  assertMatches((await ok(['conversations', 'watch', '21'])).out, [
    /watching #21 release \(working\) — running (?:3\ds|4\ds) \(total 2m\d\ds\)/,
    /settled: done \(in [^,]+, total 2m35s\)/,
  ])
  const wFrames = (await ok(['conversations', 'watch', '21', '--json'])).out.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
  const initConv = wFrames[0]?.['conversation'] as Record<string, unknown>
  assert.deepEqual([initConv['runStartedAt'], initConv['runDurationMs']], [activeConv.runStartedAt, 120_000])
  assert.deepEqual([wFrames.at(-1)?.['type'], wFrames.at(-1)?.['runDurationMs']], ['result', 155_000])

  assert.match((await ok(['events', 'watch'])).out, /conversation\.upsert\s+#21 release \(done\) — total 2m35s/)

  const askLines = (await ok(['asks', 'list'])).out.trim().split('\n')
  assert.match(askLines[0]!, /^id\s+conversation\s+status\s+waiting\s+title/)
  assert.match(askLines.find((l) => l.includes('ask-1'))!, /#21\s+pending\s+1m\d\ds\s+Confirm prod deploy/)
  assert.doesNotMatch(askLines.find((l) => l.includes('ask-2'))!, /\b0s\b/)
  const asksJson = await json<Array<Record<string, unknown>>>(['asks', 'list'])
  assert.equal(asksJson.length, 2)
  assert.deepEqual(asksJson[0]?.['title'], { en: 'Confirm prod deploy', 'zh-CN': '确认生产发布' })
  assert.equal(asksJson[0]?.['createdAt'], now - 75_000)
})

test('HubClient.streamSse CR/CRLF cross-chunk framing and end-of-stream handling', async () => {
  const collect = async (chunks: string[]) => {
    const enc = new TextEncoder()
    const client = new HubClient({ baseUrl: 'http://127.0.0.1:3202', token: 'tok' }, {
      env: {}, out: () => {}, err: () => {}, stdin: { isTTY: false, readAll: async () => '' },
      fetchImpl: (async () => new Response(new ReadableStream<Uint8Array>({
        start(c) { for (const ch of chunks) c.enqueue(enc.encode(ch)); c.close() },
      }), { headers: { 'content-type': 'text/event-stream' } })) as typeof fetch,
    }, 5_000)
    const frames: Array<{ event: string; data: string }> = []
    await client.streamSse('/api/events', { onFrame: (f) => frames.push(f) })
    return frames
  }
  for (const [chunks, expected] of [
    [['data: one\r', '\n', '\n'], [{ event: 'message', data: 'one' }]],
    [['\r', '\n\r', '\ndata: two\r\n\r\n'], [{ event: 'message', data: 'two' }]],
    [['event: tick\r', '\ndata: a\r\n\r\n'], [{ event: 'tick', data: 'a' }]],
    [['data: three\n\ndata: tail\r'], [{ event: 'message', data: 'three' }]],
    [['data: x\n\n\r'], [{ event: 'message', data: 'x' }]],
  ] as const) assert.deepEqual(await collect([...chunks]), expected)
})
