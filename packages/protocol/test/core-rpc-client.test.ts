import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import {
  buildCoreHttpRequestTarget,
  CORE_HTTP_ROUTES,
  CoreRpcError,
  createCoreRpcClient,
  type CoreRpcFetch,
} from '../src/browser.js'

interface RecordedRequest {
  url: string
  method: string
  headers: Record<string, string>
  body?: string
  signal?: AbortSignal | null
}

function makeMockFetch(
  handler: (req: RecordedRequest) => { status?: number; body?: unknown; raw?: Response },
): { fetch: CoreRpcFetch; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = []
  const fetchFn: CoreRpcFetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString()
    const method = init?.method ?? 'GET'
    const headers: Record<string, string> = {}
    if (init?.headers) {
      const h = new Headers(init.headers)
      h.forEach((v, k) => {
        headers[k.toLowerCase()] = v
      })
    }
    const body = typeof init?.body === 'string' ? init.body : undefined
    const rec: RecordedRequest = {
      url,
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      ...(init?.signal !== undefined ? { signal: init.signal } : {}),
    }
    requests.push(rec)
    const reply = handler(rec)
    if (reply.raw) return reply.raw
    const status = reply.status ?? 200
    return new Response(JSON.stringify(reply.body ?? { ok: true }), {
      status,
      headers: { 'content-type': 'application/json' },
    })
  }
  return { fetch: fetchFn, requests }
}

describe('createCoreRpcClient (@helmx/protocol/browser)', () => {
  test('interpolates :params, maps aliased queryParams (parentConversationId -> parent), and strips consumed fields from body', async () => {
    const mock = makeMockFetch(() => ({ body: [] }))
    const rpc = createCoreRpcClient({
      fetch: mock.fetch,
      getToken: () => 'tok-1',
    })

    await rpc.call('conversations.list', { parentConversationId: 42, ownedBy: 'human', all: false })
    assert.equal(mock.requests[0]?.method, 'GET')
    assert.equal(mock.requests[0]?.url, '/api/conversations?ownedBy=human&parent=42&all=false')
    assert.equal(mock.requests[0]?.headers['authorization'], 'Bearer tok-1')
    assert.equal(mock.requests[0]?.body, undefined)

    await rpc.call('conversations.send', { conversationId: 7, wait: true, text: 'hello' })
    assert.equal(mock.requests[1]?.method, 'POST')
    assert.equal(mock.requests[1]?.url, '/api/conversations/7/input?wait=true')
    assert.deepEqual(JSON.parse(mock.requests[1]!.body!), { text: 'hello' })

    await rpc.call('plugins.doc', { pluginId: 'builtin:notes', name: 'meta', conversationId: 9 })
    assert.equal(mock.requests[2]?.url, '/api/plugins/builtin%3Anotes/docs/meta?conversationId=9')
  })

  test('handles optional bodyMode, missing path param error, and AbortSignal forwarding', async () => {
    const mock = makeMockFetch(() => ({ body: { ok: true } }))
    const rpc = createCoreRpcClient({ fetch: mock.fetch })
    const ac = new AbortController()

    await rpc.call('conversations.reset', { conversationId: 5 }, { signal: ac.signal })
    assert.equal(mock.requests[0]?.url, '/api/conversations/5/reset')
    assert.equal(mock.requests[0]?.body, undefined)
    assert.equal(mock.requests[0]?.signal, ac.signal)

    await rpc.call('conversations.reset', { conversationId: 5, handoff: 'summary' })
    assert.deepEqual(JSON.parse(mock.requests[1]!.body!), { handoff: 'summary' })

    await assert.rejects(
      () => rpc.call('profiles.get', {} as { id: string }),
      (err: unknown) => err instanceof CoreRpcError && err.code === 'validation_error' && err.status === 400,
    )
  })

  test('fires onUnauthorized with captured auth snapshot on 401 and throws structured CoreRpcError', async () => {
    const unauthorized: Array<{ path: string; snapshot: unknown }> = []
    const mock = makeMockFetch(() => ({
      status: 401,
      body: { error: { code: 'unauthorized', message: 'token expired', details: { reason: 'expired' } } },
    }))
    const rpc = createCoreRpcClient({
      fetch: mock.fetch,
      captureAuthSnapshot: () => ({ token: 'stale', epoch: 3 }),
      onUnauthorized: (_res, path, snapshot) => {
        unauthorized.push({ path, snapshot })
      },
    })

    await assert.rejects(
      () => rpc.call('nodes.list'),
      (err: unknown) =>
        err instanceof CoreRpcError &&
        err.code === 'unauthorized' &&
        err.status === 401 &&
        err.message === 'token expired' &&
        err.details?.['reason'] === 'expired',
    )
    assert.deepEqual(unauthorized, [{ path: '/api/nodes', snapshot: { token: 'stale', epoch: 3 } }])
  })

  test('supports invokeAction and binary requestRaw while covering all 82 core routes', async () => {
    const mock = makeMockFetch((req) => {
      if (req.url.endsWith('/raw')) {
        return { raw: new Response(new Uint8Array([1, 2, 3]), { status: 200 }) }
      }
      return { body: { ok: true } }
    })
    const rpc = createCoreRpcClient({ baseUrl: 'http://127.0.0.1:3202/', fetch: mock.fetch })
    await rpc.invokeAction('builtin:notes', 'list', { vault: 'default' }, 12)
    assert.equal(mock.requests[0]?.url, 'http://127.0.0.1:3202/api/actions/builtin%3Anotes/list')
    assert.deepEqual(JSON.parse(mock.requests[0]!.body!), { input: { vault: 'default' }, conversationId: 12 })

    const rawRes = await rpc.requestRaw('GET', '/api/raw')
    assert.deepEqual(new Uint8Array(await rawRes.arrayBuffer()), new Uint8Array([1, 2, 3]))
    assert.equal(Object.keys(CORE_HTTP_ROUTES).length, 82)
  })

  test('buildCoreHttpRequestTarget: shares path/query/body construction and supports custom missing-param error mapper', () => {
    const target = buildCoreHttpRequestTarget(CORE_HTTP_ROUTES['conversations.send'], {
      conversationId: 12,
      wait: true,
      text: 'ping',
    })
    assert.deepEqual(target, {
      method: 'POST',
      path: '/api/conversations/12/input?wait=true',
      body: { text: 'ping' },
    })

    const optEmpty = buildCoreHttpRequestTarget(CORE_HTTP_ROUTES['conversations.reset'], {
      conversationId: 12,
    })
    assert.deepEqual(optEmpty, {
      method: 'POST',
      path: '/api/conversations/12/reset',
      body: undefined,
    })

    for (const [key, expectedPath] of [
      ['conversations.continue', '/api/conversations/12/continue'],
      ['conversations.abort', '/api/conversations/12/abort'],
      ['conversations.delete', '/api/conversations/12'],
    ] as const) {
      const bare = buildCoreHttpRequestTarget(CORE_HTTP_ROUTES[key], { conversationId: 12 })
      assert.equal(bare.path, expectedPath)
      assert.equal(bare.body, undefined, `${key} without expectedStateSeq must keep body undefined`)

      const withSeq = buildCoreHttpRequestTarget(CORE_HTTP_ROUTES[key], {
        conversationId: 12,
        expectedStateSeq: 9,
      })
      assert.equal(withSeq.path, expectedPath)
      assert.deepEqual(withSeq.body, { expectedStateSeq: 9 }, `${key} must serialize optional expectedStateSeq`)

      const extraIgnored = buildCoreHttpRequestTarget(CORE_HTTP_ROUTES[key], {
        conversationId: 12,
        unexpected: 'drop',
      })
      assert.equal(extraIgnored.body, undefined, `${key} bodyMode=none must never forward undeclared fields`)
    }

    const continueWaitWithSeq = buildCoreHttpRequestTarget(CORE_HTTP_ROUTES['conversations.continue'], {
      conversationId: 12,
      wait: true,
      expectedStateSeq: 0,
    })
    assert.deepEqual(continueWaitWithSeq, {
      method: 'POST',
      path: '/api/conversations/12/continue?wait=true',
      body: { expectedStateSeq: 0 },
    })

    assert.throws(
      () =>
        buildCoreHttpRequestTarget(CORE_HTTP_ROUTES['skills.read'], { id: null }, (field) => {
          throw new Error(`custom_missing:${field}`)
        }),
      /custom_missing:id/,
    )
  })
})
