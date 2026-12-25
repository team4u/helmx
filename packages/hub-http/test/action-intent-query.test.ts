/**
 * `POST /api/actions/:pluginId/:actionId?intent=query` — real read-only refresh gate over real HTTP:
 * strict intent parsing, server-side `readOnly` re-check with real user / process-token identities,
 * and proof that a refused call never reaches a write handler. Plan Mode is not involved.
 */
import assert from 'node:assert/strict'
import { test, type TestContext } from 'vitest'
import { createPluginHostHarness } from './helpers/mock-kernel.js'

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
    return { status: res.status, body: await res.json() as any }
  }
  return { env, executed, invoke }
}

test('intent=query rejects malformed intent and invalid input before dispatch, defaults only on absence', async (t) => {
  const { env, executed, invoke } = await openActions(t)
  const catalog = await (await env.req('/api/actions')).json() as Array<{ pluginId: string; id: string; readOnly?: boolean; idempotent?: boolean }>
  const find = (id: string) => catalog.find((a) => a.pluginId === RO_PLUGIN_ID && a.id === id)
  assert.equal(find('pure_read')?.readOnly, true)
  assert.equal(find('pure_read')?.idempotent, true)
  assert.equal(find('idempotent_write')?.readOnly, undefined)

  // Both read and write inputs must fail validation before the readOnly decision.
  for (const id of ['pure_read', 'idempotent_write']) {
    const bad = await invoke(`${id}?intent=query`, 'x')
    assert.equal(bad.status, 400)
    assert.equal(bad.body.error.code, 'validation_error')
  }
  assert.deepEqual(executed, [])

  // Empty and repeated parameters must never downgrade a write to an unrestricted call.
  const malformed = [
    ...['Query', 'QUERY', 'mutation', '1', 'query ', ' query'].map((raw) => `?intent=${encodeURIComponent(raw)}`),
    '?intent=', '?intent', '?intent=query&intent=', '?intent=&intent=query', '?intent=query&intent=query', '?intent=query&intent=mutation',
  ]
  for (const [id, queries] of [['idempotent_write', malformed], ['pure_read', ['?intent=', '?intent=query&intent=']]] as const) {
    for (const query of queries) {
      const res = await invoke(id + query, 3)
      assert.equal(res.status, 400, query)
      assert.equal(res.body.error.code, 'validation_error', query)
      assert.match(res.body.error.message, /intent/)
    }
  }
  assert.deepEqual(executed, [])
  for (const query of ['', '?other=1']) {
    assert.deepEqual(await invoke('idempotent_write' + query, 3), { status: 200, body: { value: 3, by: 'plugin' } })
  }
  assert.deepEqual(executed.splice(0), ['idempotent_write', 'idempotent_write'])
  assert.equal((await invoke('pure_read', 4, {}, { intent: 'query' })).status, 400)
  assert.deepEqual(executed, [])
  const missing = await invoke('nope?intent=query', 1)
  assert.equal(missing.status, 404)
  assert.equal(missing.body.error.code, 'unknown_action')
  assert.equal((await invoke('pure_read?intent=query', 1, { authorization: '' })).status, 401)
})

test.for(['user', 'scoped process'] as const)('intent=query enforces scope and readOnly for %s tokens', async (caller, t) => {
  const { env, invoke, executed } = await openActions(t)
  const token = caller === 'user' ? undefined : env.processTokens.createScopedProcessToken({
    nodeId: 'local', principal: 'refresher', allowActions: [`${RO_PLUGIN_ID}.idempotent_write`, `${RO_PLUGIN_ID}.pure_read`],
  })
  if (token) t.onTestFinished(() => token.dispose())
  const auth = token ? { authorization: `Bearer ${token.token}` } : undefined
  const value = token ? 1 : 2
  assert.deepEqual(await invoke('idempotent_write', 1, auth), { status: 200, body: { value: 1, by: 'plugin' } })
  assert.deepEqual(executed, ['idempotent_write'])
  assert.deepEqual(await invoke('pure_read?intent=query', value, auth), { status: 200, body: { value, by: 'plugin' } })
  for (const id of ['idempotent_write', 'plain']) {
    const refused = await invoke(`${id}?intent=query`, value, auth)
    assert.equal(refused.status, 403)
    // Scope must win over readOnly for an action outside allowActions.
    if (token && id === 'plain') assert.equal(refused.body.error.code, 'process_token_action_forbidden')
    else {
      assert.equal(refused.body.error.code, 'action_not_read_only')
      assert.equal(refused.body.error.details.pluginId, RO_PLUGIN_ID)
      assert.equal(refused.body.error.details.actionId, id)
    }
  }
  assert.deepEqual(executed, ['idempotent_write', 'pure_read'])
})
