import assert from 'node:assert/strict'
import { once } from 'node:events'
import http from 'node:http'
import { test } from 'vitest'
import { attachWsUpgradeRoute } from '../src/ws-upgrade-route.js'
import { FakeSocket, listenHttpServer, openWs } from './helpers/envfabric-fixtures.js'

function emitUpgrade(server: http.Server, url: string): FakeSocket {
  const socket = new FakeSocket()
  server.emit('upgrade', { url }, socket, Buffer.alloc(0))
  return socket
}

test('upgrade route dispatches by pathname, preserves query, and closes only its own clients', async () => {
  const { server, port, close } = await listenHttpServer()
  const queries: string[] = []
  const sibling = attachWsUpgradeRoute(server, {
    path: '/ws/node-tunnel', maxPayload: 1024,
    onConnection: (_ws, url) => queries.push(`tunnel:${url.search}`),
  })
  const route = attachWsUpgradeRoute(server, {
    path: '/ws/node', maxPayload: 1024,
    onConnection: (_ws, url) => queries.push(`node:${url.search}`),
  })
  try {
    const node = await openWs(`ws://127.0.0.1:${port}/ws/node?nodeId=n1`)
    const tunnel = await openWs(`ws://127.0.0.1:${port}/ws/node-tunnel`)
    assert.deepEqual(queries, ['node:?nodeId=n1', 'tunnel:'])
    await Promise.all([once(node, 'close'), route.close()])
    assert.equal(tunnel.readyState, tunnel.OPEN)
    assert.equal(server.listenerCount('upgrade'), 1)
    assert.equal(emitUpgrade(server, '/ws/node').destroyed, false)
  } finally {
    await route.close()
    await sibling.close()
    await close()
  }
})

test('upgrade route destroys malformed URLs before accepting a WebSocket', async () => {
  const server = new http.Server()
  const route = attachWsUpgradeRoute(server, {
    path: '/ws/node', maxPayload: 1024,
    onConnection: () => assert.fail('unexpected connection'),
  })
  try {
    assert.equal(emitUpgrade(server, '//%').destroyed, true)
  } finally {
    await route.close()
  }
  assert.equal(server.listenerCount('upgrade'), 0)
})

test('upgrade route rejects its own upgrades during close even when dispatch started before detaching', async () => {
  const server = new http.Server()
  let close: Promise<void> | undefined
  server.once('upgrade', () => { close = route.close() })
  const route = attachWsUpgradeRoute(server, {
    path: '/ws/node-tunnel', maxPayload: 1024,
    onConnection: () => assert.fail('unexpected connection'),
  })
  assert.equal(emitUpgrade(server, '/ws/node-tunnel').destroyed, true)
  assert.equal(emitUpgrade(server, '/ws/other').destroyed, false)
  assert.equal(close, route.close())
  await close
  assert.equal(server.listenerCount('upgrade'), 0)
})
