/**
 * CLI plugin document command tests: `plugins doc --conversation/--current/--watch` and 404 passthrough.
 */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { assertMatches, openMockHubCli } from './helpers/cli-harness.js'

test('plugins group-memberships binds current or explicit IDs before validation', async t => {
  const items = [{ conversationId: 42, status: 'known', groupId: 'alpha' }]
  const { hub, json, fail, lastHit } = await openMockHubCli(t, {
    'POST /api/plugins/group-memberships': () => ({ body: { items } }),
  })
  const command = ['plugins', 'group-memberships', 'p:sd', 'directory']
  const expected = { pluginId: 'p:sd', name: 'directory', conversationIds: [42] }
  assert.deepEqual(await json([...command, '--current'], { extraEnv: { HELMX_CONVERSATION_ID: '42' } }), { items })
  assert.deepEqual(lastHit()?.body, expected)
  assert.deepEqual(await json([...command, '--conversation-ids', '[42]']), { items })
  assert.deepEqual(lastHit()?.body, expected)
  const calls = hub.hits.length
  await fail([...command, '--current', '--conversation-ids', '[42]'], 'conflicting_flags')
  await fail(command, 'invalid_flag_value')
  assert.equal(hub.hits.length, calls)
})

test('plugins doc: --conversation, --current, --watch SSE, mutual exclusion, missing target, and 404 error', async (t) => {
  const doc7 = { pluginId: 'p:sd', name: 'metrics', conversationId: 7, value: { n: 3 } }
  const doc42 = { pluginId: 'p:sd', name: 'metrics', conversationId: 42, value: 'text-value' }
  const snapshot = { seq: 1, doc: { pluginId: 'p:sd', name: 'metrics', conversationId: 1, value: { n: 1 } } }
  const delta = { seq: 2, event: { type: 'plugin.session_doc.updated', doc: { pluginId: 'p:sd', name: 'metrics', conversationId: 1, value: { n: 2 } } } }

  const { hub, ok, json, fail, lastHit } = await openMockHubCli(t, {
    'GET /api/plugins/p%3Asd/docs/metrics?conversationId=7': () => ({ body: doc7 }),
    'GET /api/plugins/p%3Asd/docs/metrics?conversationId=42': () => ({ body: doc42 }),
    'GET /api/plugins/p%3Asd/docs/metrics/events?conversationId=1': () => ({
      headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
      body: `event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\nevent: plugin.session_doc.updated\ndata: ${JSON.stringify(delta)}\n\n`,
    }),
    'GET /api/plugins/p%3Asd/docs/metrics?conversationId=9': () => ({ status: 404, body: { error: { code: 'plugin_doc_not_found', message: 'plugin p:sd has no public session document metrics' } } }),
  })

  assert.deepEqual(await json(['plugins', 'doc', 'p:sd', 'metrics', '--conversation', '7']), doc7)
  assert.equal(lastHit()?.path, '/api/plugins/p%3Asd/docs/metrics?conversationId=7')
  assert.equal(lastHit()?.authorization, 'Bearer t-test')

  assert.deepEqual(await json(['plugins', 'doc', 'p:sd', 'metrics', '--current'], { extraEnv: { HELMX_CONVERSATION_ID: '42' } }), doc42)
  assert.equal(lastHit()?.path, '/api/plugins/p%3Asd/docs/metrics?conversationId=42')

  const hitsBeforeBad = hub.hits.length
  await fail(['plugins', 'doc', 'p:sd', 'metrics', '--conversation', '7', '--current'], 'conflicting_flags', { extraEnv: { HELMX_CONVERSATION_ID: '42' } })
  await fail(['plugins', 'doc', 'p:sd', 'metrics', '--watch'], 'missing_conversation_target')
  assert.equal(hub.hits.length, hitsBeforeBad)

  const watched = await ok(['plugins', 'doc', 'p:sd', 'metrics', '--current', '--watch', '--json'], { extraEnv: { HELMX_CONVERSATION_ID: '1' } })
  assert.equal(lastHit()?.path, '/api/plugins/p%3Asd/docs/metrics/events?conversationId=1')
  assertMatches(watched.out, [/"event":"snapshot"|"seq":1/, /plugin\.session_doc\.updated/, /"n":2/])

  await fail(['plugins', 'doc', 'p:sd', 'metrics', '--conversation', '9'], 'plugin_doc_not_found')
})
