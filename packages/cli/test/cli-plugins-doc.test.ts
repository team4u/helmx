/**
 * CLI plugin document command tests: `plugins doc --conversation/--current/--watch`.
 * Simulates Hub HTTP contract (real fetch boundary + real SSE stream) to verify:
 * - route and query parameter construction with --json parity;
 * - --conversation and --current mutual exclusion;
 * - --current reading HELMX_CONVERSATION_ID;
 * - --watch consuming dedicated session doc SSE (snapshot + delta frames);
 * - 404 structured error passthrough.
 */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { openMockHubCli, parseCliError } from './helpers/cli-harness.js'

test('plugins doc --conversation: appends conversationId query param and prints raw JSON with --json', async (t) => {
  const docBody = { pluginId: 'p:sd', name: 'metrics', conversationId: 7, value: { n: 3 } }
  const { hub, run } = await openMockHubCli(t, {
      'GET /api/plugins/p%3Asd/docs/metrics?conversationId=7': () => ({ body: docBody }),
    })
  const r = await run(['plugins', 'doc', 'p:sd', 'metrics', '--conversation', '7', '--json'])
  assert.equal(r.code, 0, r.err)
  assert.deepEqual(JSON.parse(r.out), docBody)
  assert.equal(hub.hits.length, 1)
  assert.equal(hub.hits[0]!.path, '/api/plugins/p%3Asd/docs/metrics?conversationId=7')
  assert.equal(hub.hits[0]!.authorization, 'Bearer t-test')
})

test('plugins doc --current: reads HELMX_CONVERSATION_ID; rejects when combined with --conversation', async (t) => {
  const docBody = { pluginId: 'p:sd', name: 'metrics', conversationId: 42, value: 'text-value' }
  const { hub, run } = await openMockHubCli(t, {
      'GET /api/plugins/p%3Asd/docs/metrics?conversationId=42': () => ({ body: docBody }),
    }, { env: { HELMX_CONVERSATION_ID: '42' } })
  const res = await run(['plugins', 'doc', 'p:sd', 'metrics', '--current', '--json'])
  assert.equal(res.code, 0, res.err)
  assert.deepEqual(JSON.parse(res.out), docBody)
  assert.equal(hub.hits[0]!.path, '/api/plugins/p%3Asd/docs/metrics?conversationId=42')

  // Mutual exclusion: explicit non-zero exit code
  const conflict = await run(['plugins', 'doc', 'p:sd', 'metrics', '--conversation', '7', '--current', '--json'])
  assert.notEqual(conflict.code, 0)
  assert.equal(parseCliError(conflict).code, 'conflicting_flags')
  assert.equal(hub.hits.length, 1, 'mutual exclusion failure sends no extra request')
})

test('plugins doc --watch: subscribes to dedicated SSE and prints snapshot + delta frames (NDJSON)', async (t) => {
  const snapshot = { seq: 1, doc: { pluginId: 'p:sd', name: 'metrics', conversationId: 1, value: { n: 1 } } }
  const delta = { seq: 2, event: { type: 'plugin.session_doc.updated', doc: { pluginId: 'p:sd', name: 'metrics', conversationId: 1, value: { n: 2 } } } }
  const { hub, run } = await openMockHubCli(t, {
      'GET /api/plugins/p%3Asd/docs/metrics/events?conversationId=1': () => ({
        headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
        body: `event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\nevent: plugin.session_doc.updated\ndata: ${JSON.stringify(delta)}\n\n`,
      }),
    }, { env: { HELMX_CONVERSATION_ID: '1' } })
  const r = await run(['plugins', 'doc', 'p:sd', 'metrics', '--current', '--watch', '--json'])
  assert.equal(r.code, 0, r.err)
  assert.equal(hub.hits.length, 1)
  assert.equal(hub.hits[0]!.path, '/api/plugins/p%3Asd/docs/metrics/events?conversationId=1')
  assert.match(r.out, /"event":"snapshot"|"seq":1/)
  assert.match(r.out, /plugin\.session_doc\.updated/)
  assert.match(r.out, /"n":2/)
})

test('plugins doc --watch without conversation target: errors explicitly without connecting', async (t) => {
  const { hub, run } = await openMockHubCli(t, {})
  const r = await run(['plugins', 'doc', 'p:sd', 'metrics', '--watch', '--json'])
  assert.notEqual(r.code, 0)
  assert.equal(parseCliError(r).code, 'missing_conversation_target')
  assert.equal(hub.hits.length, 0)
})

test('plugins doc 404 structured error passthrough (plugin disabled / conversation deleted: signals CLI to stop)', async (t) => {
  const { hub, run } = await openMockHubCli(t, {
      'GET /api/plugins/p%3Asd/docs/metrics?conversationId=9': () => ({
        status: 404,
        body: { error: { code: 'plugin_doc_not_found', message: 'plugin p:sd has no public session document metrics' } },
      }),
    })
  const r = await run(['plugins', 'doc', 'p:sd', 'metrics', '--conversation', '9', '--json'])
  assert.notEqual(r.code, 0)
  assert.equal(parseCliError(r).code, 'plugin_doc_not_found')
  assert.equal(hub.hits.length, 1)
})
