/**
 * CLI streaming tests: `env exec --stream` NDJSON framing/error handling,
 * offline static help, and HubClient streamNdjson/streamSse/parseEntity contracts.
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { runCli } from '../src/index.js'
import { HubClient } from '../src/hub-client.js'
import { CliError } from '../src/errors.js'

const makeHubClient = (fetchImpl: typeof fetch, timeoutMs = 5_000) =>
  new HubClient({ baseUrl: 'http://127.0.0.1:3202', token: 'tok' }, { env: {}, out: () => {}, err: () => {}, stdin: { isTTY: false, readAll: async () => '' }, fetchImpl }, timeoutMs)

async function consume(frames: unknown[], options: { raw?: string; mime?: string } = {}) {
  let out = ''
  let err = ''
  const response = options.raw ?? `${frames.map((f) => JSON.stringify(f)).join('\n')}\n`
  const code = await runCli(['env', 'exec', '--stream', '--json', '--', 'build'], {
    env: { HELMX_HUB_URL: 'http://127.0.0.1:3202', HELMX_TOKEN: 'test-http-client-token' },
    stdout: (t) => { out += t },
    stderr: (t) => { err += t },
    fetch: async () => new Response(response, { headers: { 'content-type': options.mime ?? 'application/x-ndjson' } }),
  })
  return { code, out, error: err ? JSON.parse(err).error : undefined }
}

test('static help is offline; env exec --stream consumes chunks live, routes stdout/stderr, and handles NDJSON edge cases', async () => {
  let helpOut = ''
  assert.equal(await runCli(['nodes', 'list', '--help'], { env: {}, stdout: (t) => { helpOut += t }, stderr: (t) => assert.fail(t), fetch: async () => { assert.fail('static help must not call Hub') } }), 0)
  assert.match(helpOut, /nodes list/)

  // Incremental consumption before terminal frame
  const enc = new TextEncoder()
  let ctrl!: ReadableStreamDefaultController<Uint8Array>
  const stream = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; c.enqueue(enc.encode(`${JSON.stringify({ type: 'output', stream: 'stdout', text: 'ready' })}\n`)) } })
  let consumed = false
  assert.equal(await runCli(['env', 'exec', '--stream', '--json', '--', 'build'], {
    env: { HELMX_HUB_URL: 'http://127.0.0.1:3202', HELMX_TOKEN: 'stream-test-token' },
    fetch: async () => new Response(stream, { headers: { 'content-type': 'application/x-ndjson' } }),
    stderr: (t) => assert.fail(t),
    stdout: (t) => {
      if (JSON.parse(t).type !== 'output') return
      consumed = true
      ctrl.enqueue(enc.encode(`${JSON.stringify({ type: 'exit', ok: true, exitCode: 0, timedOut: false })}\n`))
      ctrl.close()
    },
  }), 0)
  assert.equal(consumed, true)

  // Human mode routes stdout/stderr frames cleanly
  let hOut = '', hErr = ''
  const hBody = [
    { type: 'output', stream: 'stdout', text: 'out-1\n' }, { type: 'output', stream: 'stderr', text: 'err-1\n' },
    { type: 'output', stream: 'stdout', text: 'out-2\n' }, { type: 'output', stream: 'stderr', text: 'err-2\n' },
    { type: 'exit', ok: true, exitCode: 0, timedOut: false },
  ].map((f) => JSON.stringify(f)).join('\n') + '\n'
  assert.equal(await runCli(['env', 'exec', '--stream', '--', 'build'], {
    env: { HELMX_HUB_URL: 'http://127.0.0.1:3202', HELMX_TOKEN: 'tok-stream' },
    stdout: (t) => { hOut += t }, stderr: (t) => { hErr += t },
    fetch: async () => new Response(hBody, { headers: { 'content-type': 'application/x-ndjson' } }),
  }), 0)
  assert.deepEqual([hOut, hErr], ['out-1\nout-2\n', 'err-1\nerr-2\n'])

  // Premature end, error frame, malformed frames, trailing frame without newline, failure exitCode
  const incomplete = await consume([{ type: 'output', stream: 'stdout', text: 'started' }])
  assert.deepEqual([incomplete.code, incomplete.error.code], [1, 'stream_incomplete'])

  const errFrame = await consume([{ type: 'error', error: { code: 'node_offline', message: 'node disconnected', details: { nodeId: 'build-box' } } }])
  assert.deepEqual([errFrame.code, errFrame.error], [1, { code: 'node_offline', message: 'node disconnected', details: { nodeId: 'build-box' } }])

  for (const [frames, opts] of [
    [[{ type: 'output', text: 'missing stream' }], {}],
    [[{ type: 'exit', ok: true, exitCode: '0', timedOut: false }], {}],
    [[{ type: 'done', result: { ok: true, exitCode: 0, timedOut: false } }], {}],
    [[{ type: 'exit', ok: true, exitCode: 0, timedOut: false }, { type: 'output', stream: 'stdout', text: 'late' }], {}],
    [[], { raw: '{broken}\n' }],
    [[], { mime: 'application/json', raw: '{}' }],
  ] as const) {
    const r = await consume([...frames], opts)
    assert.deepEqual([r.code, r.error.code], [1, 'invalid_response'])
  }

  const okTrail = await consume([], { raw: JSON.stringify({ type: 'exit', ok: true, exitCode: 0, timedOut: false }) })
  assert.deepEqual([okTrail.code, JSON.parse(okTrail.out).type], [0, 'exit'])
  const failExit = await consume([{ type: 'exit', ok: false, exitCode: 7, timedOut: false }])
  assert.deepEqual([failExit.code, failExit.error.code], [7, 'env_exec_failed'])
})

test('HubClient streamNdjson, streamSse, and parseEntity: timeouts, CRLF splits, 4 MiB cap, MIME/UTF-8 guards', async () => {
  const enc = new TextEncoder()

  // 1. Connect timeout on hanging streamNdjson
  const hanging = makeHubClient(((_u: unknown, init?: RequestInit) => new Promise<Response>((_r, reject) => {
    init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
  })) as typeof fetch, 60)
  await assert.rejects(() => hanging.streamNdjson('POST', '/api/env/exec', { onLine: () => {} }), (e: unknown) => e instanceof CliError && e.code === 'timeout' && /connection timed out/.test(e.message))

  // 2. Multi-frame CRLF NDJSON & > 4 MiB cap
  const manyLines = `${Array.from({ length: 200 }, (_, i) => JSON.stringify({ idx: i })).join('\r\n')}\r\n`
  const seenNdjson: number[] = []
  await makeHubClient((async () => new Response(enc.encode(manyLines), { headers: { 'content-type': 'application/x-ndjson' } })) as typeof fetch)
    .streamNdjson('POST', '/api/env/exec', { onLine: (v) => seenNdjson.push((v as { idx: number }).idx) })
  assert.deepEqual([seenNdjson.length, seenNdjson[0], seenNdjson[199]], [200, 0, 199])

  const hugeNdjson = `${JSON.stringify({ blob: 'x'.repeat(4 * 1024 * 1024 + 64) })}\n`
  await assert.rejects(
    () => makeHubClient((async () => new Response(enc.encode(hugeNdjson), { headers: { 'content-type': 'application/x-ndjson' } })) as typeof fetch).streamNdjson('POST', '/api/env/exec', { onLine: () => {} }),
    (e: unknown) => e instanceof CliError && e.code === 'invalid_response' && /maximum size limit/.test(e.message),
  )

  // 3. streamSse split CRLF chunks & > 4 MiB cap
  const sseChunks = [enc.encode('event: tick\r\ndata: one\r\n\r'), enc.encode('\nevent: tick\ndata: two\n\nevent: tick\r'), enc.encode('\ndata: three\r\n\r\n')]
  const seenSse: Array<{ event: string; data: string }> = []
  await makeHubClient((async () => new Response(new ReadableStream<Uint8Array>({ start(c) { for (const ch of sseChunks) c.enqueue(ch); c.close() } }), { headers: { 'content-type': 'text/event-stream' } })) as typeof fetch)
    .streamSse('/api/events', { onFrame: (f) => seenSse.push(f) })
  assert.deepEqual(seenSse, [{ event: 'tick', data: 'one' }, { event: 'tick', data: 'two' }, { event: 'tick', data: 'three' }])

  await assert.rejects(
    () => makeHubClient((async () => new Response(enc.encode(`data: ${'y'.repeat(4 * 1024 * 1024 + 64)}\n\n`), { headers: { 'content-type': 'text/event-stream' } })) as typeof fetch).streamSse('/api/events', { onFrame: () => {} }),
    (e: unknown) => e instanceof CliError && e.code === 'invalid_response' && /maximum size limit/.test(e.message),
  )

  // 4. parseEntity abort error
  await assert.rejects(
    () => makeHubClient((async () => {
      const resp = new Response('ok', { status: 200, headers: { 'content-type': 'application/json' } })
      Object.defineProperty(resp, 'text', { value: async () => { throw Object.assign(new Error('body aborted'), { name: 'AbortError' }) } })
      return resp
    }) as typeof fetch).get('/api/test'),
    (e: unknown) => e instanceof CliError && e.code === 'aborted',
  )

  // 5. streamSse content-type enforcement (cancels body) & strict UTF-8
  let cancelled = false
  await assert.rejects(
    () => makeHubClient((async () => new Response(new ReadableStream<Uint8Array>({ cancel() { cancelled = true } }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch).streamSse('/api/events', { onFrame: () => {} }),
    (e: unknown) => e instanceof CliError && e.code === 'invalid_response' && /text\/event-stream/.test(e.message),
  )
  assert.equal(cancelled, true)

  await assert.rejects(
    () => makeHubClient((async () => new Response(new Uint8Array([0x64, 0x61, 0x74, 0x61, 0x3a, 0x20, 0xff, 0xfe, 0x0a, 0x0a]), { status: 200, headers: { 'content-type': 'text/event-stream' } })) as typeof fetch).streamSse('/api/events', { onFrame: () => {} }),
    (e: unknown) => e instanceof CliError && e.code === 'invalid_response' && /UTF-8/.test(e.message),
  )
})
