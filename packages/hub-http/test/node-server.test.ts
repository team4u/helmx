/**
 * `@helmx/hub-http` node adapter tests: `writeWebResponse` (null-body finish, multi-value set-cookie,
 * error rejection & stream cancel) and `startHub(port: 0)` listener lifecycle (loopback bind,
 * setHubUrl, bearer/CORS passthrough, disconnect abort & close() SSE release).
 */
import { test, onTestFinished } from 'vitest'
import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import http from 'node:http'
import type { HubListenInfo } from '@helmx/kernel'
import { deferred, waitFor } from '@helmx/test-kit'
import { startHub, writeWebResponse } from '../src/index.js'
import { expectHttpError, makeEventHub, createHttpTestKernel } from './helpers/mock-kernel.js'

class MockServerRes extends EventEmitter {
  writable = true
  writableEnded = false
  headersSent = false
  written: { status: number; statusText?: string; headers: Record<string, string | string[]> } | undefined
  constructor(private readonly mode: 'ok' | 'end-err' | 'write-err' = 'ok') { super() }
  writeHead(status: number, statusText: string | undefined, headers: Record<string, string | string[]>): this {
    this.headersSent = true
    this.written = { status, ...(statusText !== undefined ? { statusText } : {}), headers }
    return this
  }
  write(): boolean {
    if (this.mode === 'write-err') queueMicrotask(() => this.emit('error', new Error('stream socket reset')))
    return true
  }
  end(): this {
    if (this.mode === 'end-err') { queueMicrotask(() => this.emit('error', new Error('mock write fail'))); return this }
    this.writableEnded = true
    if (this.mode === 'ok') queueMicrotask(() => this.emit('finish'))
    return this
  }
  destroy(): this { return this }
}

test('writeWebResponse: null-body finish & multi-value set-cookie, end error, and stream error cancellation', async () => {
  const okRes = new MockServerRes('ok')
  await writeWebResponse(
    new Response(null, { status: 204, headers: [['set-cookie', 'a=1; Path=/'], ['set-cookie', 'b=2; Path=/'], ['x-trace', 't-1']] }),
    okRes as unknown as http.ServerResponse,
  )
  assert.equal(okRes.written?.status, 204)
  assert.equal(okRes.written?.statusText, undefined)
  assert.deepEqual(okRes.written?.headers['set-cookie'], ['a=1; Path=/', 'b=2; Path=/'])
  assert.equal(okRes.written?.headers['x-trace'], 't-1')
  assert.equal(okRes.writableEnded, true)

  await assert.rejects(
    writeWebResponse(new Response(null, { status: 204 }), new MockServerRes('end-err') as unknown as http.ServerResponse),
    /mock write fail/,
  )

  let streamCancelled = false
  const body = new ReadableStream<Uint8Array>({
    pull(c) { c.enqueue(new TextEncoder().encode('chunk')) },
    cancel() { streamCancelled = true },
  })
  await assert.rejects(
    writeWebResponse(new Response(body, { status: 200 }), new MockServerRes('write-err') as unknown as http.ServerResponse),
    /stream socket reset/,
  )
  assert.equal(streamCancelled, true)
})

test('startHub(port:0): listen-info hooks, bearer/CORS passthrough, client disconnect abort, and close() SSE cleanup', async () => {
  const urls: string[] = []
  const infos: HubListenInfo[] = []
  const hub = await startHub({
    kernel: createHttpTestKernel({ setHubUrl(u, info) {
      urls.push(u)
      infos.push(info)
      return () => { urls.pop() }
    } }),
    port: 0,
  })
  try {
    const port = Number(new URL(hub.url).port)
    assert.ok(hub.url.startsWith('http://127.0.0.1:') && Number.isInteger(port) && port > 0)
    assert.deepEqual(urls, [hub.url])
    assert.deepEqual([infos.length, infos[0]!.host, infos[0]!.port, infos[0]!.resolvedAddress], [1, '127.0.0.1', port, undefined])
  } finally { await hub.close() }
  assert.deepEqual(urls, [])
  await (await startHub({ kernel: createHttpTestKernel({}), port: 0 })).close()

  // Bearer gate & CORS preflight
  const authHub = await startHub({ kernel: createHttpTestKernel({ auth: { verifyToken: async () => false } }), port: 0 })
  try {
    const unauth = await fetch(`${authHub.url}/api/conversations`)
    await expectHttpError(unauth, 401, 'unauthorized')
    const pre = await fetch(`${authHub.url}/api/conversations`, { method: 'OPTIONS', headers: { origin: 'http://localhost:3201' } })
    assert.equal(pre.status, 204)
    assert.equal(pre.headers.get('access-control-allow-origin'), 'http://localhost:3201')
  } finally { await authHub.close() }

  // Client disconnect & hub.close() both release SSE subscriptions promptly
  const events = makeEventHub().hub
  const sseHub = await startHub({ kernel: createHttpTestKernel({ events, auth: { verifyToken: async () => true } }), port: 0 })
  try {
    const client = new AbortController()
    const s1 = await fetch(`${sseHub.url}/api/events`, { headers: { authorization: 'Bearer t' }, signal: client.signal })
    assert.ok(new TextDecoder().decode((await s1.body!.getReader().read()).value).includes('snapshot'))
    assert.equal(events.subscriberCount, 1)
    client.abort()
    await waitFor(() => events.subscriberCount === 0, { timeoutMs: 5_000 })

    const s2 = await fetch(`${sseHub.url}/api/events`, { headers: { authorization: 'Bearer t' } })
    await s2.body!.getReader().read()
    assert.equal(events.subscriberCount, 1)
    const t0 = Date.now()
    await sseHub.close()
    assert.ok(Date.now() - t0 < 5_000)
    await waitFor(() => events.subscriberCount === 0, { timeoutMs: 5_000 })
  } finally { await sseHub.close() }
})

test('closing a file watch releases its subscription and leaves the same Hub serving requests', async () => {
  const stopped = deferred()
  const hub = await startHub({
    port: 0,
    kernel: createHttpTestKernel({
      auth: { verifyToken: async () => true },
      conversations: {
        async readConversationFile() {
          return { name: 'README.md', resolvedPath: '/workspace/README.md', insideCwd: true, mimeType: 'text/plain', bytes: new TextEncoder().encode('workspace file') }
        },
        async watchConversationFile(_id, _path, { emit, signal }) {
          const aborted = once(signal, 'abort')
          emit({ type: 'ready', mode: 'native' })
          await aborted
          stopped.resolve()
        },
      },
    }),
  })
  const client = http.get(`${hub.url}/api/conversations/1/files/watch?path=README.md`, { headers: { authorization: 'Bearer t' } })
  try {
    const [response] = await once(client, 'response')
    assert.equal(response.statusCode, 200)
    const [frame] = await once(response, 'data')
    assert.deepEqual(JSON.parse(String(frame)), { type: 'ready', mode: 'native' })
    response.destroy()
    await stopped.promise
    const next = await fetch(`${hub.url}/api/conversations/1/files/content?path=README.md`, { headers: { authorization: 'Bearer t' } })
    assert.equal(next.status, 200)
    assert.equal(await next.text(), 'workspace file')
  } finally {
    client.destroy()
    await hub.close()
  }
})

test.each(['listen', 'setHubUrl'] as const)('startup failure at %s releases attached gateways and socket', async (step) => {
  const calls: string[] = []
  let listener: http.Server | undefined
  const fail = () => { throw new Error(`failed ${step}`) }
  const kernel = createHttpTestKernel({
    nodeControl: { attach(server) {
      listener = server
      calls.push('attach')
      return { async close() { calls.push('close') } }
    } },
    ...(step === 'listen' ? {} : { [step]: fail }),
  })
  onTestFinished(() => { if (listener?.listening) listener.close() })
  const port = step === 'listen' ? -1 : 0
  await assert.rejects(startHub({ kernel, port }), step === 'listen' ? { code: 'ERR_SOCKET_BAD_PORT' } : /failed setHub/)
  assert.deepEqual(calls, ['attach', 'close'])
  assert.equal(listener?.listening, false)
})
