/**
 * `POST /api/actions/:pluginId/:actionId?intent=query` — real read-only refresh gate over real HTTP:
 * strict intent parsing, server-side `readOnly` re-check with real user / process-token identities,
 * and proof that a refused call never reaches a write handler. Plan Mode is not involved.
 */
import assert from 'node:assert/strict'
import {
  ACTION_CATALOG_HEADERS, ACTION_FINGERPRINT_HEADER, ACTION_VERSION_HEADER, createCoreRpcClient,
  type ActionManifest, type ApiErrorBody,
} from '@helmx/protocol'
import { test, type TestContext } from 'vitest'
import { createPluginHostHarness, expectHttpError } from './helpers/mock-kernel.js'

const ECHO_INPUT = { type: 'object', properties: { value: { type: 'number' } }, required: ['value'], additionalProperties: false }
const ECHO_OUTPUT = { type: 'object', properties: { value: { type: 'number' }, by: { type: 'string' } }, required: ['value', 'by'] }

const RO_PLUGIN_ID = 'test:ro-gate'
const roBase = `/api/actions/${encodeURIComponent(RO_PLUGIN_ID)}`

async function openActions(t: TestContext) {
  const executed: string[] = []
  const env = await createPluginHostHarness(t, [{
    id: RO_PLUGIN_ID,
    definePlugin(ctx) {
      for (const action of [
        { id: 'pure_read', description: 'Read only', idempotent: true, readOnly: true },
        { id: 'idempotent_write', description: 'Idempotent write', idempotent: true },
        { id: 'plain', description: 'Plain' },
      ] as const) {
        ctx.action({
          ...action, inputSchema: ECHO_INPUT, outputSchema: ECHO_OUTPUT,
          handler: ({ value }: { value: number }) => { executed.push(action.id); return { value, by: 'plugin' } },
        })
      }
    },
  }], { prefix: 'helmx-intent-query-' })
  async function invoke(path: string, value: unknown, headers: Record<string, string> = {}, extra = {}) {
    const res = await env.req(`${roBase}/${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ input: { value }, ...extra }),
    })
    const body: unknown = await res.json()
    return { status: res.status, body }
  }
  async function reject(path: string, value: unknown, status: number, code: string, headers?: Record<string, string>) {
    const res = await invoke(path, value, headers)
    assert.equal(res.status, status, path)
    const { error } = res.body as ApiErrorBody
    assert.equal(error.code, code, path)
    return error
  }
  return { env, executed, invoke, reject }
}

test('v1 catalog, CORS, strict headers and handler admission for plugin and core Actions', async t => {
  const executed: string[] = []
  const spec = (id: string) => ({
    id, description: id, inputSchema: ECHO_INPUT, outputSchema: ECHO_OUTPUT,
    stable: true as const, idempotent: true, readOnly: true,
    handler: ({ value }: { value: number }) => { executed.push(id); return { value, by: id } },
  })
  const env = await createPluginHostHarness(t, [{
    id: RO_PLUGIN_ID,
    definePlugin(ctx) { ctx.action({ ...spec('read'), contractVersion: 3, acceptsFiles: true }) },
  }], { extraCoreActions: host => host.registerCoreAction('core:nodes', { ...spec('list'), cli: { hidden: true } }) })
  const origin = 'https://example.test'
  const preflight = await env.req('/api/actions', { method: 'OPTIONS', headers: { origin } })
  const catalog = await env.req('/api/actions', { headers: { origin, ...ACTION_CATALOG_HEADERS } })
  for (const [name, value] of Object.entries(ACTION_CATALOG_HEADERS)) {
    assert.ok(preflight.headers.get('access-control-allow-headers')?.includes(name))
    assert.ok(catalog.headers.get('access-control-expose-headers')?.includes(name))
    assert.equal(catalog.headers.get(name), value)
  }
  const wrong = { ...ACTION_CATALOG_HEADERS, [ACTION_FINGERPRINT_HEADER]: 'f'.repeat(64) }
  await expectHttpError(await env.req('/api/actions', { headers: wrong }), 409, 'contract_mismatch')
  await expectHttpError(await env.req('/api/nodes', { headers: wrong }), 409, 'contract_mismatch')
  const rpc = createCoreRpcClient({ fetch: async (url, init) => env.req(String(url), init) })
  const actions = await rpc.listActions()
  for (const [owner, id] of [[RO_PLUGIN_ID, 'read'], ['core:nodes', 'list']] as const) {
    const entry = actions.find(a => a.pluginId === owner && a.id === id)
    assert.ok(entry?.stable && entry.contract)
    const { fingerprint } = entry.contract
    const path = `/api/actions/${encodeURIComponent(owner)}/${id}?intent=query`
    const send = (headers: Record<string, string>) => env.req(path, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ input: { value: 1 } }),
    })
    await expectHttpError(await send({}), 409, 'contract_required')
    await expectHttpError(await send(wrong), 409, 'contract_mismatch')
    await expectHttpError(await send({ [ACTION_VERSION_HEADER]: '2', [ACTION_FINGERPRINT_HEADER]: fingerprint }), 409, 'contract_mismatch')
    const invalid: Record<string, string>[] = [
      { [ACTION_VERSION_HEADER]: '1' }, { [ACTION_FINGERPRINT_HEADER]: fingerprint },
      ...['', '01', '1.0', '1, 1', '9007199254740992'].map(v => ({ [ACTION_VERSION_HEADER]: v, [ACTION_FINGERPRINT_HEADER]: fingerprint })),
      ...['', 'bad', `${fingerprint}, ${fingerprint}`].map(f => ({ [ACTION_VERSION_HEADER]: '1', [ACTION_FINGERPRINT_HEADER]: f })),
    ]
    for (const headers of invalid) await expectHttpError(await send(headers), 400, 'validation_error')
    assert.deepEqual(executed, [])
    const files = owner === RO_PLUGIN_ID ? [new File(['data'], 'a.txt')] : undefined
    assert.deepEqual(await rpc.invokeAction(owner, id, { value: 2 }, undefined, { intent: 'query', files }), { value: 2, by: id })
    assert.deepEqual(executed.splice(0), [id])
  }
})

test('intent=query rejects malformed intent and invalid input before dispatch, defaults only on absence', async (t) => {
  const { env, executed, invoke, reject } = await openActions(t)
  const catalog = await (await env.req('/api/actions')).json() as ActionManifest[]
  const find = (id: string) => catalog.find((a) => a.pluginId === RO_PLUGIN_ID && a.id === id)
  assert.equal(find('pure_read')?.readOnly, true)
  assert.equal(find('pure_read')?.idempotent, true)
  assert.equal(find('idempotent_write')?.readOnly, undefined)

  // Both read and write inputs must fail validation before the readOnly decision.
  for (const id of ['pure_read', 'idempotent_write']) {
    await reject(`${id}?intent=query`, 'x', 400, 'validation_error')
  }
  assert.deepEqual(executed, [])

  // Empty and repeated parameters must never downgrade a write to an unrestricted call.
  const malformed = [
    ...['Query', 'QUERY', 'mutation', '1', 'query ', ' query'].map((raw) => `?intent=${encodeURIComponent(raw)}`),
    '?intent=', '?intent', '?intent=query&intent=', '?intent=&intent=query', '?intent=query&intent=query', '?intent=query&intent=mutation',
  ]
  for (const [id, queries] of [['idempotent_write', malformed], ['pure_read', ['?intent=', '?intent=query&intent=']]] as const) {
    for (const query of queries) {
      assert.match((await reject(id + query, 3, 400, 'validation_error')).message, /intent/)
    }
  }
  assert.deepEqual(executed, [])
  for (const query of ['', '?other=1']) {
    assert.deepEqual(await invoke('idempotent_write' + query, 3), { status: 200, body: { value: 3, by: 'plugin' } })
  }
  assert.deepEqual(executed.splice(0), ['idempotent_write', 'idempotent_write'])
  assert.equal((await invoke('pure_read', 4, {}, { intent: 'query' })).status, 400)
  assert.deepEqual(executed, [])
  await reject('nope?intent=query', 1, 404, 'unknown_action')
  assert.equal((await invoke('pure_read?intent=query', 1, { authorization: '' })).status, 401)
})

test.for(['user', 'scoped process'] as const)('intent=query enforces scope and readOnly for %s tokens', async (caller, t) => {
  const { env, invoke, executed, reject } = await openActions(t)
  const token = caller === 'user' ? undefined : env.processTokens.createScopedProcessToken({
    nodeId: 'local', principal: 'refresher', allowActions: [`${RO_PLUGIN_ID}.idempotent_write`, `${RO_PLUGIN_ID}.pure_read`],
  })
  if (token) t.onTestFinished(() => token.dispose())
  const auth = token ? { authorization: `Bearer ${token.token}` } : undefined
  const value = token ? 1 : 2
  const rpc = createCoreRpcClient({ fetch: async (path, init) => env.req(String(path), init), getToken: () => token?.token ?? null })
  const catalog = await rpc.listActions()
  const read = catalog.find(action => action.id === 'pure_read')
  assert.ok(read?.contract && !read.stable)
  assert.equal(catalog.some(action => action.id === 'plain'), !token)
  await reject('pure_read', value, 409, 'contract_mismatch', {
    ...auth, [ACTION_VERSION_HEADER]: '1', [ACTION_FINGERPRINT_HEADER]: '0'.repeat(64),
  })
  assert.deepEqual(executed, [])
  assert.deepEqual(await invoke('idempotent_write', 1, auth), { status: 200, body: { value: 1, by: 'plugin' } })
  assert.deepEqual(executed, ['idempotent_write'])
  assert.deepEqual(await rpc.invokeAction(RO_PLUGIN_ID, 'pure_read', { value }, undefined, { intent: 'query' }), { value, by: 'plugin' })
  // Scope must win over readOnly for an action outside allowActions.
  for (const [id, code] of [
    ['idempotent_write', 'action_not_read_only'],
    ['plain', token ? 'process_token_action_forbidden' : 'action_not_read_only'],
  ] as const) {
    const error = await reject(`${id}?intent=query`, value, 403, code, auth)
    assert.partialDeepStrictEqual(error.details, { pluginId: RO_PLUGIN_ID, actionId: id })
  }
  assert.deepEqual(executed, ['idempotent_write', 'pure_read'])
})
