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
    const headers: Record<string, string> = {}
    if (init?.headers) new Headers(init.headers).forEach((v, k) => { headers[k.toLowerCase()] = v })
    const rec: RecordedRequest = {
      url: typeof input === 'string' ? input : input.toString(),
      method: init?.method ?? 'GET',
      headers,
      ...(typeof init?.body === 'string' ? { body: init.body } : {}),
      ...(init?.signal !== undefined ? { signal: init.signal } : {}),
    }
    requests.push(rec)
    const reply = handler(rec)
    return reply.raw ?? new Response(JSON.stringify(reply.body ?? { ok: true }), { status: reply.status ?? 200, headers: { 'content-type': 'application/json' } })
  }
  return { fetch: fetchFn, requests }
}

describe('createCoreRpcClient (@helmx/protocol/browser)', () => {
  test('interpolates :params, maps queryParams, strips body fields, forwards AbortSignal, and handles optional bodyMode', async () => {
    const mock = makeMockFetch(() => ({ body: [] }))
    const rpc = createCoreRpcClient({ fetch: mock.fetch, getToken: () => 'tok-1' })

    await rpc.call('conversations.list', { parentConversationId: 42, ownedBy: 'human', level: 'all' })
    assert.deepEqual([mock.requests[0]?.method, mock.requests[0]?.url, mock.requests[0]?.headers['authorization'], mock.requests[0]?.body], ['GET', '/api/conversations?ownedBy=human&parentConversationId=42&level=all', 'Bearer tok-1', undefined])

    await rpc.call('conversations.send', { conversationId: 7, wait: true, text: 'hello' })
    assert.deepEqual([mock.requests[1]?.method, mock.requests[1]?.url, JSON.parse(mock.requests[1]!.body!)], ['POST', '/api/conversations/7/input?wait=true', { text: 'hello' }])

    await rpc.call('plugins.doc', { pluginId: 'builtin:notes', name: 'meta', conversationId: 9 })
    assert.equal(mock.requests[2]?.url, '/api/plugins/builtin%3Anotes/docs/meta?conversationId=9')

    const ac = new AbortController()
    await rpc.call('conversations.reset', { conversationId: 5 }, { signal: ac.signal })
    assert.deepEqual([mock.requests[3]?.url, mock.requests[3]?.body, mock.requests[3]?.signal], ['/api/conversations/5/reset', undefined, ac.signal])

    await rpc.call('conversations.reset', { conversationId: 5, handoff: 'summary' })
    assert.deepEqual(JSON.parse(mock.requests[4]!.body!), { handoff: 'summary' })

    for (const conversationIds of [[], [1, 2, 1]]) {
      await rpc.call('conversations.search', { q: 'needle', conversationIds })
      assert.equal(mock.requests.at(-1)?.url, `/api/search?q=needle&conversationIds=${encodeURIComponent(JSON.stringify(conversationIds))}`)
    }

    await assert.rejects(
      () => rpc.call('profiles.get', {} as { id: string }),
      (err: unknown) => err instanceof CoreRpcError && err.code === 'validation_error' && err.status === 400,
    )
  })

  test('fires onUnauthorized on 401 and supports invokeAction, requestRaw, and all 84 routes', async () => {
    const unauthorized: Array<{ path: string; snapshot: unknown }> = []
    const authMock = makeMockFetch(() => ({
      status: 401,
      body: { error: { code: 'unauthorized', message: 'token expired', details: { reason: 'expired' } } },
    }))
    const authRpc = createCoreRpcClient({
      fetch: authMock.fetch,
      captureAuthSnapshot: () => ({ token: 'stale', epoch: 3 }),
      onUnauthorized: (_res, path, snapshot) => { unauthorized.push({ path, snapshot }) },
    })
    await assert.rejects(
      () => authRpc.call('nodes.list'),
      (err: unknown) => err instanceof CoreRpcError && err.code === 'unauthorized' && err.status === 401 && err.message === 'token expired' && err.details?.['reason'] === 'expired',
    )
    assert.deepEqual(unauthorized, [{ path: '/api/nodes', snapshot: { token: 'stale', epoch: 3 } }])

    const mock = makeMockFetch((req) => (req.url.endsWith('/raw') ? { raw: new Response(new Uint8Array([1, 2, 3]), { status: 200 }) } : { body: { ok: true } }))
    const rpc = createCoreRpcClient({ baseUrl: 'http://127.0.0.1:3202/', fetch: mock.fetch })
    await rpc.invokeAction('builtin:notes', 'list', { vault: 'default' }, 12)
    assert.equal(mock.requests[0]?.url, 'http://127.0.0.1:3202/api/actions/builtin%3Anotes/list')
    assert.deepEqual(JSON.parse(mock.requests[0]!.body!), { input: { vault: 'default' }, conversationId: 12 })

    // intent:'query' is a transport control parameter (?intent=query), never part of the action input body;
    // without it the URL and body are byte-identical to before (zero behaviour change for existing callers).
    await rpc.invokeAction('core:nodes', 'list', {}, undefined, { intent: 'query' })
    assert.equal(mock.requests[1]!.url, 'http://127.0.0.1:3202/api/actions/core%3Anodes/list?intent=query')
    assert.deepEqual(JSON.parse(mock.requests[1]!.body!), { input: {} })
    await rpc.invokeAction('core:nodes', 'list', {}, undefined, { signal: new AbortController().signal })
    assert.equal(mock.requests[2]!.url, 'http://127.0.0.1:3202/api/actions/core%3Anodes/list')

    const rawRes = await rpc.requestRaw('GET', '/api/raw')
    assert.deepEqual(new Uint8Array(await rawRes.arrayBuffer()), new Uint8Array([1, 2, 3]))
    assert.equal(Object.keys(CORE_HTTP_ROUTES).length, 84)
  })

  test('buildCoreHttpRequestTarget: shares path/query/body construction, controlBodyFields, and custom error mapper', () => {
    assert.deepEqual(buildCoreHttpRequestTarget(CORE_HTTP_ROUTES['conversations.send'], { conversationId: 12, wait: true, text: 'ping' }), { method: 'POST', path: '/api/conversations/12/input?wait=true', body: { text: 'ping' } })
    assert.deepEqual(buildCoreHttpRequestTarget(CORE_HTTP_ROUTES['conversations.reset'], { conversationId: 12 }), { method: 'POST', path: '/api/conversations/12/reset', body: undefined })

    for (const [key, expectedPath] of [
      ['conversations.continue', '/api/conversations/12/continue'],
      ['conversations.abort', '/api/conversations/12/abort'],
      ['conversations.delete', '/api/conversations/12'],
    ] as const) {
      assert.deepEqual(buildCoreHttpRequestTarget(CORE_HTTP_ROUTES[key], { conversationId: 12 }).body, undefined)
      assert.equal(buildCoreHttpRequestTarget(CORE_HTTP_ROUTES[key], { conversationId: 12 }).path, expectedPath)
      assert.deepEqual(buildCoreHttpRequestTarget(CORE_HTTP_ROUTES[key], { conversationId: 12, expectedStateSeq: 9 }).body, { expectedStateSeq: 9 })
      assert.equal(buildCoreHttpRequestTarget(CORE_HTTP_ROUTES[key], { conversationId: 12, unexpected: 'drop' }).body, undefined)
    }

    assert.deepEqual(
      buildCoreHttpRequestTarget(CORE_HTTP_ROUTES['conversations.continue'], { conversationId: 12, wait: true, expectedStateSeq: 0 }),
      { method: 'POST', path: '/api/conversations/12/continue?wait=true', body: { expectedStateSeq: 0 } },
    )
    assert.throws(
      () => buildCoreHttpRequestTarget(CORE_HTTP_ROUTES['skills.read'], { id: null }, (field) => { throw new Error(`custom_missing:${field}`) }),
      /custom_missing:id/,
    )
  })
})
