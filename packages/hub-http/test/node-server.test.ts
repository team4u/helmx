// @test-pool: node-shared
/**
 * `@helmx/hub-http` node adapter tests: `writeWebResponse` (Web Response -> node `res`) unit
 * semantics with mock `ServerResponse` objects, and `startHub(port: 0)` real-listener behaviour
 * that is independent of kernel domain routing: loopback binding, listen-info write-back
 * (`setHubUrl` / `setHubListenInfo`), bearer-gate pass-through, and in-flight request abortion
 * on both client disconnect and `close()` (SSE subscriptions are released with zero leaks).
 *
 * The Web Standard handler itself (auth, routing, redaction through the real listener) is covered by
 * `http.test.ts` in this package; static hosting by `static-web.test.ts`.
 *
 * Runner: tsx --test; every case has explicit timeout: 60_000 against deadlocks.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import type http from 'node:http'
import type { HubListenInfo } from '@helmx/kernel'
import { startHub, writeWebResponse, type HttpEventHub, type NodeServerKernelTarget } from '../src/index.js'

// ---------------------------------------------------------------------------
// writeWebResponse: mock `ServerResponse` objects
// ---------------------------------------------------------------------------

test('writeWebResponse: null-body response resolves on finish, preserves multi-value set-cookie and status', { timeout: 60_000 }, async () => {
  class MockServerResponse extends EventEmitter {
    writableEnded = false
    headersSent = false
    written: { status: number; statusText?: string; headers: Record<string, string | string[]> } | undefined
    writeHead(status: number, statusText: string | undefined, headers: Record<string, string | string[]>): this {
      this.headersSent = true
      this.written = { status, ...(statusText !== undefined ? { statusText } : {}), headers }
      return this
    }
    end(): this {
      this.writableEnded = true
      queueMicrotask(() => this.emit('finish'))
      return this
    }
  }
  const res = new MockServerResponse()
  await writeWebResponse(
    new Response(null, {
      status: 204,
      headers: [
        ['set-cookie', 'a=1; Path=/'],
        ['set-cookie', 'b=2; Path=/'],
        ['x-trace', 't-1'],
      ],
    }),
    res as unknown as http.ServerResponse,
  )
  assert.ok(res.written !== undefined)
  assert.ok(res.written.status === 204)
  assert.ok(res.written.statusText === undefined, 'empty statusText is omitted, never passed as an empty string')
  assert.deepEqual(res.written.headers['set-cookie'], ['a=1; Path=/', 'b=2; Path=/'])
  assert.ok(res.written.headers['x-trace'] === 't-1')
  assert.ok(res.writableEnded === true)
})

test('writeWebResponse rejects on res error events for null-body responses', { timeout: 60_000 }, async () => {
  class MockServerResponse extends EventEmitter {
    writableEnded = false
    headersSent = false
    writeHead(): this {
      this.headersSent = true
      return this
    }
    end(): this {
      queueMicrotask(() => {
        this.emit('error', new Error('mock write fail'))
      })
      return this
    }
  }
  await assert.rejects(
    writeWebResponse(new Response(null, { status: 204 }), new MockServerResponse() as unknown as http.ServerResponse),
    /mock write fail/,
  )
})

test('writeWebResponse: streaming response rejects on res error and destroys (cancels) the source stream', { timeout: 60_000 }, async () => {
  let streamCancelled = false
  const streamBody = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(new TextEncoder().encode('chunk'))
    },
    cancel() {
      streamCancelled = true
    },
  })
  class MockStreamResponse extends EventEmitter {
    writable = true
    writableEnded = false
    writeHead(): this {
      return this
    }
    write(): boolean {
      queueMicrotask(() => {
        this.emit('error', new Error('stream socket reset'))
      })
      return true
    }
    end(): this {
      this.writableEnded = true
      return this
    }
    destroy(): this {
      return this
    }
  }
  await assert.rejects(
    writeWebResponse(
      new Response(streamBody, { status: 200 }),
      new MockStreamResponse() as unknown as http.ServerResponse,
    ),
    /stream socket reset/,
  )
  assert.equal(streamCancelled, true, 'source ReadableStream should be destroyed on response error')
})

// ---------------------------------------------------------------------------
// startHub: real listener with a minimal kernel stub
// ---------------------------------------------------------------------------

/** Minimal kernel: bearer gate only (`verifyToken` configurable) plus an SSE event hub counting live subscriptions. */
class CountingEventHub implements HttpEventHub {
  live = 0
  response(request: Request): Response {
    this.live += 1
    const encoder = new TextEncoder()
    let closed = false
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        controller.enqueue(encoder.encode('event: snapshot\ndata: {"seq":0}\n\n'))
        request.signal.addEventListener('abort', () => {
          if (closed) return
          closed = true
          this.live -= 1
          try {
            controller.close()
          } catch {
            /* already closed */
          }
        })
      },
      cancel: () => {
        if (closed) return
        closed = true
        this.live -= 1
      },
    })
    return new Response(stream, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } })
  }
}

function makeStubKernel(
  overrides: { verifyToken?: (token: string) => Promise<boolean>; events?: HttpEventHub } & Partial<NodeServerKernelTarget> = {},
): NodeServerKernelTarget {
  return {
    auth: { verifyToken: overrides.verifyToken ?? (async () => true) },
    events: overrides.events ?? new CountingEventHub(),
    ...overrides,
  } as unknown as NodeServerKernelTarget
}

/** Poll until `predicate` holds (bounded); the abort path is asynchronous relative to the client side. */
async function waitFor(condition: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const start = Date.now()
  while (!condition()) {
    if (Date.now() - start > timeoutMs) assert.fail(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

test('startHub(port:0) binds 127.0.0.1, reports url/port and writes listen info back to the kernel hooks', { timeout: 60_000 }, async () => {
  const urls: string[] = []
  const listenInfos: HubListenInfo[] = []
  const hub = await startHub({
    kernel: makeStubKernel({
      setHubUrl: (url) => {
        urls.push(url)
      },
      setHubListenInfo: (info) => {
        listenInfos.push(info)
      },
    }),
    port: 0,
  })
  try {
    assert.ok(hub.url.startsWith('http://127.0.0.1:'))
    const port = Number(new URL(hub.url).port)
    assert.ok(Number.isInteger(port) && port > 0)
    assert.deepEqual(urls, [hub.url], 'setHubUrl receives the concrete listening URL exactly once')
    assert.equal(listenInfos.length, 1)
    assert.ok(listenInfos[0]!.host === '127.0.0.1')
    assert.ok(listenInfos[0]!.port === port)
    // Loopback binding: no resolvedAddress is added when it equals the requested hostname
    assert.equal(listenInfos[0]!.resolvedAddress, undefined)
  } finally {
    await hub.close()
  }
  // Kernels without the hooks (embedded / test targets) are tolerated
  const bare = makeStubKernel()
  const hub2 = await startHub({ kernel: bare, port: 0 })
  await hub2.close()
})

test('startHub real listener: bearer gate and CORS envelope of the kernel handler pass through unchanged', { timeout: 60_000 }, async () => {
  const hub = await startHub({ kernel: makeStubKernel({ verifyToken: async () => false }), port: 0 })
  try {
    const unauth = await fetch(`${hub.url}/api/conversations`)
    assert.equal(unauth.status, 401)
    assert.equal(unauth.headers.get('content-type'), 'application/json; charset=utf-8')
    const body = (await unauth.json()) as { error: { code: string } }
    assert.equal(body.error.code, 'unauthorized')
    const preflight = await fetch(`${hub.url}/api/conversations`, {
      method: 'OPTIONS',
      headers: { origin: 'http://localhost:3201' },
    })
    assert.equal(preflight.status, 204)
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'http://localhost:3201')
  } finally {
    await hub.close()
  }
})

test('client disconnect aborts the in-flight request signal: SSE subscription is released without waiting for close()', { timeout: 60_000 }, async () => {
  const events = new CountingEventHub()
  const hub = await startHub({ kernel: makeStubKernel({ events }), port: 0 })
  try {
    const client = new AbortController()
    const sse = await fetch(`${hub.url}/api/events`, { headers: { authorization: 'Bearer t' }, signal: client.signal })
    assert.equal(sse.status, 200)
    const reader = sse.body!.getReader()
    const first = await reader.read()
    assert.ok(new TextDecoder().decode(first.value).includes('snapshot'))
    assert.equal(events.live, 1)
    client.abort()
    await waitFor(() => events.live === 0, 'SSE subscription release after client disconnect')
  } finally {
    await hub.close()
  }
})

test('close() aborts in-flight requests (SSE), releases subscriptions and finishes promptly', { timeout: 60_000 }, async () => {
  const events = new CountingEventHub()
  const hub = await startHub({ kernel: makeStubKernel({ events }), port: 0 })
  const sse = await fetch(`${hub.url}/api/events`, { headers: { authorization: 'Bearer t' } })
  assert.equal(sse.status, 200)
  const reader = sse.body!.getReader()
  await reader.read()
  assert.equal(events.live, 1)
  const start = Date.now()
  await hub.close()
  const elapsed = Date.now() - start
  assert.ok(elapsed < 5_000, `close should finish promptly, actual ${elapsed}ms`)
  await waitFor(() => events.live === 0, 'SSE subscription release after close()')
})
