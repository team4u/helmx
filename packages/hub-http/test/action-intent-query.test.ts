/**
 * `POST /api/actions/:pluginId/:actionId?intent=query` — real read-only refresh gate over real HTTP:
 * strict intent parsing, server-side `readOnly` re-check with real user / process-token identities,
 * and proof that a refused call never reaches a write handler. Plan Mode is not involved.
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { type PluginDefinition } from '@helmx/protocol'
import { createPluginHostHarness, type PluginHostHttpHarness } from './helpers/mock-kernel.js'

const ECHO_INPUT = { type: 'object', properties: { value: { type: 'number' } }, required: ['value'], additionalProperties: false }
const ECHO_OUTPUT = { type: 'object', properties: { value: { type: 'number' }, by: { type: 'string' } }, required: ['value', 'by'] }

const RO_PLUGIN_ID = 'test:ro-gate'
const roPlugin: PluginDefinition = {
  id: RO_PLUGIN_ID,
  definePlugin(ctx) {
    ctx.action({
      id: 'pure_read', description: 'Read only', idempotent: true, readOnly: true, inputSchema: ECHO_INPUT, outputSchema: ECHO_OUTPUT,
      handler: (input: { value: number }) => { executed.push('pure_read'); return { value: input.value, by: 'plugin' } },
    })
    ctx.action({
      id: 'idempotent_write', description: 'Idempotent write', idempotent: true, inputSchema: ECHO_INPUT, outputSchema: ECHO_OUTPUT,
      handler: (input: { value: number }) => { executed.push('idempotent_write'); return { value: input.value, by: 'plugin' } },
    })
    ctx.action({
      id: 'plain', description: 'Plain', inputSchema: ECHO_INPUT, outputSchema: ECHO_OUTPUT,
      handler: (input: { value: number }) => { executed.push('plain'); return { value: input.value, by: 'plugin' } },
    })
  },
}
let executed: string[] = []

const roBase = `/api/actions/${encodeURIComponent(RO_PLUGIN_ID)}`

/** POST a JSON action-invoke body (the harness only injects Authorization). */
async function invoke(env: PluginHostHttpHarness, path: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  const res = await env.req(path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
  return { status: res.status, body: await res.json() }
}

test('intent=query over real HTTP: only readOnly actions run, writes are refused 403 before any handler, bad intent is rejected 400', async (t) => {
  executed = []
  const env = await createPluginHostHarness(t, [roPlugin], { prefix: 'helmx-intent-query-' })

  // 1. Default (no intent): zero behaviour change — the write action still runs for a normal user call
  assert.deepEqual(await invoke(env, `${roBase}/idempotent_write`, { input: { value: 1 } }), { status: 200, body: { value: 1, by: 'plugin' } })
  assert.deepEqual(executed, ['idempotent_write'])
  executed = []

  // 2. Catalog publishes `readOnly` next to `idempotent` (UI can display truthfully; it still cannot self-certify)
  const catalog = (await (await env.req('/api/actions')).json()) as Array<{ pluginId: string; id: string; readOnly?: boolean; idempotent?: boolean }>
  const ro = catalog.find((a) => a.pluginId === RO_PLUGIN_ID && a.id === 'pure_read')!
  assert.equal(ro.readOnly, true)
  assert.equal(ro.idempotent, true)
  assert.equal(catalog.find((a) => a.pluginId === RO_PLUGIN_ID && a.id === 'idempotent_write')?.readOnly, undefined)

  // 3. intent=query: readOnly action runs; idempotent write and undeclared action are refused 403 and the handler is NOT executed
  assert.deepEqual(await invoke(env, `${roBase}/pure_read?intent=query`, { input: { value: 2 } }), { status: 200, body: { value: 2, by: 'plugin' } })
  for (const id of ['idempotent_write', 'plain']) {
    const refused = await invoke(env, `${roBase}/${id}?intent=query`, { input: { value: 2 } })
    assert.equal(refused.status, 403)
    assert.equal(refused.body.error.code, 'action_not_read_only')
    assert.equal(refused.body.error.details.pluginId, RO_PLUGIN_ID)
    assert.equal(refused.body.error.details.actionId, id)
  }
  assert.deepEqual(executed, ['pure_read'])
  executed = []

  // 4. intent=query never relaxes schema validation: a bad input is a 400, not a 403, and nothing runs
  const bad = await invoke(env, `${roBase}/pure_read?intent=query`, { input: { value: 'x' } })
  assert.equal(bad.status, 400)
  assert.equal(bad.body.error.code, 'validation_error')
  const badWrite = await invoke(env, `${roBase}/idempotent_write?intent=query`, { input: { value: 'x' } })
  assert.equal(badWrite.status, 400)
  assert.equal(badWrite.body.error.code, 'validation_error')
  assert.deepEqual(executed, [])

  // 5. Strict: any intent other than `query` is rejected 400 before dispatch (a typo can never downgrade to an unrestricted call)
  for (const raw of ['Query', 'QUERY', 'mutation', '1', 'query ', ' query']) {
    const res = await invoke(env, `${roBase}/idempotent_write?intent=${encodeURIComponent(raw)}`, { input: { value: 3 } })
    assert.equal(res.status, 400, `intent=${JSON.stringify(raw)}`)
    assert.equal(res.body.error.code, 'validation_error')
    assert.match(res.body.error.message, /intent/)
  }

  // 5b. Absent vs explicitly empty must be told apart (AGENTS §3: no silent downgrade). Every malformed form below
  //     targets the WRITE action: a 200 here would mean the gate silently relaxed into an unrestricted invocation.
  for (const query of ['?intent=', '?intent', '?intent=query&intent=', '?intent=&intent=query', '?intent=query&intent=query', '?intent=query&intent=mutation']) {
    const res = await invoke(env, `${roBase}/idempotent_write${query}`, { input: { value: 3 } })
    assert.equal(res.status, 400, query)
    assert.equal(res.body.error.code, 'validation_error', query)
    assert.match(res.body.error.message, /intent/)
  }
  // The same malformed forms are refused on a readOnly action too — strictness is about the parameter, not the target
  for (const query of ['?intent=', '?intent=query&intent=']) {
    const res = await invoke(env, `${roBase}/pure_read${query}`, { input: { value: 3 } })
    assert.equal(res.status, 400, query)
    assert.equal(res.body.error.code, 'validation_error', query)
  }
  assert.deepEqual(executed, [])

  // Only a true absence is the default path: the write action runs exactly as before intent existed
  assert.deepEqual(await invoke(env, `${roBase}/idempotent_write`, { input: { value: 3 } }), { status: 200, body: { value: 3, by: 'plugin' } })
  assert.deepEqual(await invoke(env, `${roBase}/idempotent_write?other=1`, { input: { value: 3 } }), { status: 200, body: { value: 3, by: 'plugin' } })
  assert.deepEqual(executed, ['idempotent_write', 'idempotent_write'])
  executed = []

  // 6. `intent` is a transport control parameter, never part of the action input: in the body it is rejected by the strict schema
  const inBody = await invoke(env, `${roBase}/pure_read`, { input: { value: 4 }, intent: 'query' })
  assert.equal(inBody.status, 400)
  assert.deepEqual(executed, [])

  // 7. Unknown action with intent=query is still a 404 (not masked as not-read-only)
  const missing = await invoke(env, `${roBase}/nope?intent=query`, { input: { value: 1 } })
  assert.equal(missing.status, 404)
  assert.equal(missing.body.error.code, 'unknown_action')
})

test('intent=query with a real scoped process token: scope / public-visibility checks still apply and the readOnly gate still refuses writes', async (t) => {
  executed = []
  const env = await createPluginHostHarness(t, [roPlugin], { prefix: 'helmx-intent-query-token-' })

  // Token allowed to call `idempotent_write` (an idempotent WRITE) and `pure_read`: scope permission is not read-only permission.
  const handle = env.processTokens.createScopedProcessToken({
    nodeId: 'local', principal: 'refresher', allowActions: [`${RO_PLUGIN_ID}.idempotent_write`, `${RO_PLUGIN_ID}.pure_read`],
  })
  const auth = { authorization: `Bearer ${handle.token}` }
  try {
    // Without intent the scoped token runs the write as before (existing contract unchanged)
    assert.deepEqual(await invoke(env, `${roBase}/idempotent_write`, { input: { value: 1 } }, auth), { status: 200, body: { value: 1, by: 'plugin' } })

    // With intent=query the same token is refused on the write and allowed on the read; the refused write never runs
    const refused = await invoke(env, `${roBase}/idempotent_write?intent=query`, { input: { value: 1 } }, auth)
    assert.equal(refused.status, 403)
    assert.equal(refused.body.error.code, 'action_not_read_only')
    assert.deepEqual(await invoke(env, `${roBase}/pure_read?intent=query`, { input: { value: 1 } }, auth), { status: 200, body: { value: 1, by: 'plugin' } })
    assert.deepEqual(executed, ['idempotent_write', 'pure_read'])

    // `query` never widens the token's action scope: an action outside `allowActions` is still forbidden by scope first
    const outOfScope = await invoke(env, `${roBase}/plain?intent=query`, { input: { value: 1 } }, auth)
    assert.equal(outOfScope.status, 403)
    assert.equal(outOfScope.body.error.code, 'process_token_action_forbidden')
  } finally {
    handle.dispose()
  }

  // Unauthenticated: still 401 — intent changes nothing about auth
  const anon = await invoke(env, `${roBase}/pure_read?intent=query`, { input: { value: 1 } }, { authorization: '' })
  assert.equal(anon.status, 401)
})
