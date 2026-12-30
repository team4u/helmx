import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { CORE_OPERATIONS, pinAction } from '../src/index.js'
import {
  ACTION_CATALOG_HEADERS,
  ACTION_FINGERPRINT_HEADER,
  ACTION_VERSION_HEADER,
  buildCoreHttpRequestTarget,
  CORE_HTTP_ROUTES,
  CoreRpcError,
  createCoreRpcClient,
  type CoreRpcFetch,
} from '../src/browser.js'

function makeMockFetch(reply: (url: string) => Response) {
  const requests: Array<{ url: string; method: string; headers: Headers; body?: string; signal?: AbortSignal | null }> = []
  const fetch: CoreRpcFetch = async (input, init) => {
    const url = String(input)
    requests.push({
      url, method: init?.method ?? 'GET', headers: new Headers(init?.headers), signal: init?.signal,
      body: typeof init?.body === 'string' ? init.body : undefined,
    })
    return reply(url)
  }
  return { fetch, requests }
}

describe('createCoreRpcClient (@helmx/protocol/browser)', () => {
  test('interpolates :params, maps queryParams, strips body fields, forwards AbortSignal, and handles optional bodyMode', async () => {
    const mock = makeMockFetch(() => Response.json([]))
    const rpc = createCoreRpcClient({ fetch: mock.fetch, getToken: () => 'tok-1' })

    await rpc.call('conversations.list', { parentConversationId: 42, ownedBy: 'human', level: 'all', q: 'cg', fuzzy: true })
    assert.deepEqual([mock.requests[0]!.method, mock.requests[0]!.url, mock.requests[0]!.headers.get('authorization'), mock.requests[0]!.body], ['GET', '/api/conversations?ownedBy=human&parentConversationId=42&level=all&q=cg&fuzzy=true', 'Bearer tok-1', undefined])

    await rpc.call('conversations.send', { conversationId: 7, wait: true, text: 'hello' })
    assert.deepEqual([mock.requests[1]!.method, mock.requests[1]!.url, JSON.parse(mock.requests[1]!.body!)], ['POST', '/api/conversations/7/input?wait=true', { text: 'hello' }])

    await rpc.call('plugins.doc', { pluginId: 'builtin:notes', name: 'meta', conversationId: 9 })
    assert.equal(mock.requests[2]!.url, '/api/plugins/builtin%3Anotes/docs/meta?conversationId=9')

    const ac = new AbortController()
    await rpc.call('conversations.reset', { conversationId: 5 }, { signal: ac.signal })
    assert.deepEqual([mock.requests[3]!.url, mock.requests[3]!.body, mock.requests[3]!.signal], ['/api/conversations/5/reset', undefined, ac.signal])

    await rpc.call('conversations.reset', { conversationId: 5, handoff: 'summary' })
    assert.deepEqual(JSON.parse(mock.requests[4]!.body!), { handoff: 'summary' })

    for (const conversationIds of [[], [1, 2, 1]]) {
      await rpc.call('conversations.search', { q: 'needle', conversationIds })
      assert.equal(mock.requests.at(-1)?.url, `/api/search?q=needle&conversationIds=${encodeURIComponent(JSON.stringify(conversationIds))}`)
    }

    const query = { q: '#42', anchorRowId: 42, viewedConversationIds: [42] }
    await rpc.call('conversations.query', query, { signal: ac.signal })
    const sent = mock.requests.at(-1)!
    assert.deepEqual([sent.method, sent.url, JSON.parse(sent.body!), sent.signal], ['POST', '/api/conversations/query', query, ac.signal])

    await assert.rejects(
      () => rpc.call('profiles.get', {} as { id: string }),
      (err: unknown) => err instanceof CoreRpcError && err.code === 'validation_error' && err.status === 400,
    )
  })

  test('fires onUnauthorized on 401 and supports invokeAction, requestRaw, and all registered core routes', async () => {
    const unauthorized: Array<{ path: string; snapshot: unknown }> = []
    const authMock = makeMockFetch(() => Response.json({
      error: { code: 'unauthorized', message: 'token expired', details: { reason: 'expired' } },
    }, { status: 401 }))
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

    const mock = makeMockFetch((url) => url.endsWith('/raw') ? new Response(new Uint8Array([1, 2, 3])) : Response.json({ ok: true }))
    const rpc = createCoreRpcClient({ baseUrl: 'http://127.0.0.1:3202/', fetch: mock.fetch })
    await rpc.invokeAction('builtin:notes', 'list', { vault: 'default' }, 12)
    assert.equal(mock.requests[0]!.url, 'http://127.0.0.1:3202/api/actions/builtin%3Anotes/list')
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
    assert.deepEqual(Object.keys(CORE_HTTP_ROUTES).sort(), CORE_OPERATIONS.map(op => op.key).sort())
  })

  test('contract fingerprints ignore schema annotations while preserving fields, defaults and array order', () => {
    const action = { pluginId: 'test:document', id: 'read', description: 'Read', outputSchema: {} }
    const inputSchema = {
      title: 'Read', type: 'object', properties: { title: { description: 'Name', type: 'string' }, description: { type: 'string' } },
      default: { title: 'Sample' }, required: ['title', 'description'],
    }
    const pin = () => pinAction({ ...action, inputSchema })
    const baseline = pin()
    const shared = { title: 'Item', type: 'string' }
    const aliased = { ...action, inputSchema: { type: 'object', properties: { schema: { const: shared }, item: shared } }, outputSchema: shared }
    const original = pinAction(aliased)
    assert.deepEqual(original, pinAction(JSON.parse(JSON.stringify(aliased))))
    shared.title = 'Other'
    assert.notDeepEqual(pinAction(aliased), original)
    assert.equal(inputSchema.properties.title.description, 'Name')
    inputSchema.title = 'Changed'
    inputSchema.properties.title.description = 'New name'
    assert.deepEqual(pin(), baseline)
    inputSchema.properties.title.type = 'number'
    assert.notDeepEqual(pin(), baseline)
    inputSchema.properties.title.type = 'string'
    inputSchema.default.title = 'Other'
    assert.notDeepEqual(pin(), baseline)
    inputSchema.default.title = 'Sample'
    inputSchema.required.reverse()
    assert.notDeepEqual(pin(), baseline)
  })

  test('catalog pins are instance-local, survive DTO mutation, and refuse drift or partial refresh', async () => {
    const action = { pluginId: 'core:nodes', id: 'list', description: 'List', inputSchema: {}, outputSchema: {}, stable: true as const }
    const contract = pinAction(action)
    const changed = pinAction({ ...action, readOnly: true })
    const entry = { ...action, contract }
    let catalog: unknown[] = [entry]
    let headers: HeadersInit = ACTION_CATALOG_HEADERS
    const mock = makeMockFetch(url => url === '/api/actions' ? Response.json(catalog, { headers }) : Response.json({ ok: true }))
    const rpc = createCoreRpcClient({ fetch: mock.fetch })
    const [listed] = await rpc.listActions()
    for (const [name, value] of Object.entries(ACTION_CATALOG_HEADERS)) assert.equal(mock.requests[0]!.headers.get(name), value)
    Object.assign(listed!.contract!, changed)
    const invoke = () => rpc.invokeAction(action.pluginId, action.id, {}, 7, { intent: 'query' })
    await invoke()
    const post = mock.requests[1]!
    assert.equal(post.url, '/api/actions/core%3Anodes/list?intent=query')
    assert.equal(post.headers.get(ACTION_VERSION_HEADER), '1')
    assert.equal(post.headers.get(ACTION_FINGERPRINT_HEADER), contract.fingerprint)
    assert.deepEqual(JSON.parse(post.body!), { input: {}, conversationId: 7 })
    const mismatch = { name: 'CoreRpcError', code: 'contract_mismatch', status: 409 }
    for (catalog of [
      [null], [{}], [{ pluginId: 'demo', id: 'x' }, { pluginId: 'demo', id: 'x' }],
      [action], [{ ...action, stable: undefined }], [entry, entry], [{ ...action, contract: changed }],
      [{ ...action, contract: pinAction(action, 2) }], [{ ...entry, id: 'other' }],
    ]) {
      await assert.rejects(rpc.listActions(), mismatch)
    }
    headers = {}
    catalog = [entry]
    await assert.rejects(rpc.listActions(), mismatch)
    const before = mock.requests.length
    for (const expectedContract of [changed, { ...contract, pluginId: 'ext:nodes' }, { ...contract, fingerprint: '' }]) {
      await assert.rejects(rpc.invokeAction(action.pluginId, action.id, {}, undefined, { expectedContract }), mismatch)
    }
    await assert.rejects(rpc.invokeAction(action.pluginId, action.id, {}, undefined, { headers: { 'X-Helmx-Action-Version': '2' } }), mismatch)
    assert.equal(mock.requests.length, before)
    await invoke()
    assert.equal(mock.requests.at(-1)!.headers.get(ACTION_FINGERPRINT_HEADER), contract.fingerprint)
    const other = createCoreRpcClient({ fetch: mock.fetch })
    await other.invokeAction(action.pluginId, action.id)
    assert.equal(mock.requests.at(-1)!.headers.has(ACTION_VERSION_HEADER), false)
    await other.invokeAction(action.pluginId, action.id, {}, undefined, { expectedContract: changed, files: [new File(['test'], 'a.txt')] })
    assert.equal(mock.requests.at(-1)!.headers.get(ACTION_FINGERPRINT_HEADER), changed.fingerprint)
    assert.equal(mock.requests.at(-1)!.headers.has('content-type'), false)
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
