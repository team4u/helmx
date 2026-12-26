/**
 * Contract tests for `helmx nodes forward`, `nodes forwards`, `nodes forward-inspect`, and `nodes forward-stop`.
 */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { openMockHubCli, type MockRouteHandler } from './helpers/cli-harness.js'

const SESSION = {
  forwardId: 'fwd-11111111-2222-3333-4444-555555555555',
  nodeId: 'node-a', listenHost: '127.0.0.1', listenPort: 18080,
  targetHost: 'db.internal', targetPort: 5432, activeConnections: 0, totalConnections: 0,
} as const

function createForward(nodeId: string, listenHost: string, listenPort: number, targetPort: number, targetHost?: string): MockRouteHandler {
  return body => {
    assert.deepEqual(body, { listenHost, listenPort, targetPort, ...(targetHost ? { targetHost } : {}) })
    return { status: 201, body: { ...SESSION, nodeId, listenHost, listenPort, targetHost: targetHost ?? '127.0.0.1', targetPort } }
  }
}

test('nodes forward: body mapping, IPv6/bare/numeric nodeId, stream drop vs stopped, cleanup 404/502, --current, and validation', async (t) => {
  let includeStopped = true
  let deleteMode: 'ok' | '404' | '502' = 'ok'
  const { hub, ok, humanError, rejectLocal } = await openMockHubCli(t, {
    'POST /api/nodes/node-a/forward': createForward('node-a', '127.0.0.1', 18080, 5432, 'db.internal'),
    'POST /api/nodes/node-b/forward': createForward('node-b', '::1', 19090, 8080),
    'POST /api/nodes/node-bare/forward': createForward('node-bare', '127.0.0.1', 18080, 8080),
    'POST /api/nodes/12345/forward': createForward('12345', '127.0.0.1', 18080, 8080),
    'POST /api/nodes/from-env/forward': () => ({ status: 201, body: { ...SESSION, nodeId: 'from-env' } }),
    'POST /api/nodes/node-c/forward': () => ({ status: 400, body: { error: { code: 'validation_error', message: 'listenPort must be a safe integer in 1..65535' } } }),
    [`GET /api/nodes/forward/${SESSION.forwardId}/events`]: () => ({
      headers: { 'content-type': 'application/x-ndjson; charset=utf-8' },
      body: [{ type: 'started', listenHost: '127.0.0.1', listenPort: 18080 }, ...(includeStopped ? [{ type: 'stopped' }] : [])]
        .map(frame => `${JSON.stringify(frame)}\n`).join(''),
    }),
    [`DELETE /api/nodes/forward/${SESSION.forwardId}`]: () =>
      deleteMode === '404' ? { status: 404, body: { error: { code: 'not_found', message: 'already stopped' } } }
        : deleteMode === '502' ? { status: 502, body: { error: { code: 'node_tunnel_connect_failed', message: 'node disconnected' } } }
          : { status: 200, body: { ok: true } },
    'GET /api/nodes/forward': () => ({ status: 200, body: [{ ...SESSION }] }),
    [`GET /api/nodes/forward/${SESSION.forwardId}`]: () => ({ status: 200, body: { ...SESSION } }),
  })

  // IPv6, bare listen/target ports, numeric 3-positional nodeId, --current
  assert.match((await ok(['nodes', 'forward', 'node-b', '[::1]:19090', '8080'])).out, /Hub host/)
  await ok(['nodes', 'forward', 'node-bare', '18080', '8080'])
  await ok(['nodes', 'forward', '12345', '18080', '8080'])
  await ok(['nodes', 'forward', '--current', '127.0.0.1:18080', 'db.internal:5432'], { extraEnv: { HELMX_NODE_ID: 'from-env' } })
  assert.ok(hub.hits.some((h) => h.method === 'POST' && h.path.includes('from-env')))

  // Stopped terminal event + 404 cleanup tolerance (human & --json)
  deleteMode = '404'
  await ok(['nodes', 'forward', 'node-a', '127.0.0.1:18080', 'db.internal:5432'])
  assert.match((await ok(['nodes', 'forward', 'node-a', '127.0.0.1:18080', 'db.internal:5432', '--json'])).out, /"type":"stopped"/)

  // Non-404 cleanup failure exits 1
  deleteMode = '502'
  await humanError(['nodes', 'forward', 'node-a', '127.0.0.1:18080', 'db.internal:5432'], /forward_cleanup_failed|cleanup failed/)

  // Unexpected stream drop without stopped exits 1 and still sends DELETE
  deleteMode = 'ok'
  includeStopped = false
  const hitsBeforeDrop = hub.hits.length
  await humanError(['nodes', 'forward', 'node-a', '127.0.0.1:18080', 'db.internal:5432'], /forwarding event stream ended/)
  assert.ok(hub.hits.slice(hitsBeforeDrop).some((h) => h.method === 'DELETE'))

  // Hub 400 validation error
  await humanError(['nodes', 'forward', 'node-c', '127.0.0.1:18080', '8080'], /validation_error|listenPort/)

  // Client-side validation rejects with zero Hub requests
  await rejectLocal([
    [['nodes', 'forward'], /missing node target|positional argument/],
    [['nodes', 'forward', '127.0.0.1:18080', '8080'], /missing node target|--current/],
    [['nodes', 'forward', '18080', '8080'], /missing node target|--current/],
    [['nodes', 'forward', 'node-a'], /missing.*listenHost/],
    [['nodes', 'forward', 'node-a', '127.0.0.1:18080'], /missing.*targetHost/],
    [['nodes', 'forward', 'node-a', '127.0.0.1:0', '8080'], /port must be in 1\.\.65535/],
    [['nodes', 'forward', 'node-a', '127.0.0.1:99999', '8080'], /port must be in 1\.\.65535/],
    [['nodes', 'forward', 'node-a', '127.0.0.1:18080', 'abc'], /port number|host:port/],
    [['nodes', 'forward', 'node-a', '--current', '127.0.0.1:18080', '5432'], /mutually exclusive/, { HELMX_NODE_ID: 'from-env' }],
    [['nodes', 'forward', '--current', '127.0.0.1:18080', '5432'], /HELMX_NODE_ID/],
    [['nodes', 'forward-stop', 'not-a-uuid'], /fwd-<uuid>/],
  ])

  // forwards list / inspect / stop
  assert.match((await ok(['nodes', 'forwards', '--json'])).out, /fwd-11111111/)
  assert.match((await ok(['nodes', 'forwards'])).out, /forwardId/)
  assert.match((await ok(['nodes', 'forward-inspect', SESSION.forwardId, '--json'])).out, /"forwardId"/)
  const inspHuman = await ok(['nodes', 'forward-inspect', SESSION.forwardId])
  assert.equal(inspHuman.err, '')
  assert.match(inspHuman.out, /db\.internal:5432/)
  await ok(['nodes', 'forward-stop', SESSION.forwardId])
})
