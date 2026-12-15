import assert from 'node:assert/strict'
import http, { type IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { test } from 'vitest'
import type { WebSocket, WebSocketServer } from 'ws'
import { attachWsUpgradeRoute } from '../src/ws-upgrade-route.js'
import { FakeSocket } from './helpers/envfabric-fixtures.js'

const fakeWs = { readyState: 1 } as unknown as WebSocket

function setupRoute(path: string, isClosing: () => boolean, onConnection: (ws: WebSocket, url: URL) => void = () => {}) {
  const server = new http.Server()
  let handled = 0
  const wss = {
    handleUpgrade(_req: IncomingMessage, _sock: Duplex, _head: Buffer, cb: (ws: WebSocket) => void) {
      handled += 1
      cb(fakeWs)
    },
  } as unknown as WebSocketServer
  const detach = attachWsUpgradeRoute(server, { wss, path, isClosing, onConnection })
  const emit = (url: string) => {
    const socket = new FakeSocket()
    server.emit('upgrade', { url } as unknown as IncomingMessage, socket as unknown as Duplex, Buffer.alloc(0))
    return socket
  }
  return { server, emit, detach, get handled() { return handled } }
}

test('upgrade route: demuxes by pathname, preserves query string, leaves siblings untouched, and detaches cleanly', () => {
  const connections: Array<{ ws: WebSocket; url: URL }> = []
  const route = setupRoute('/ws/node', () => false, (ws, url) => connections.push({ ws, url }))
  try {
    const siblingSeen: string[] = []
    route.server.on('upgrade', (req: IncomingMessage) => siblingSeen.push(req.url ?? ''))

    const matching = route.emit('/ws/node?nodeId=n1')
    assert.ok(matching.destroyed === false)
    assert.equal(route.handled, 1)
    assert.equal(connections.length, 1)
    assert.equal(connections[0]!.url.pathname, '/ws/node')
    assert.equal(connections[0]!.url.searchParams.get('nodeId'), 'n1')
    assert.deepEqual(siblingSeen, ['/ws/node?nodeId=n1'])

    const other = route.emit('/ws/node-tunnel')
    assert.ok(other.destroyed === false)
    assert.equal(route.handled, 1)
    assert.equal(connections.length, 1)
    assert.deepEqual(siblingSeen, ['/ws/node?nodeId=n1', '/ws/node-tunnel'])
  } finally {
    route.detach()
  }
  assert.equal(route.server.listenerCount('upgrade'), 1) // only sibling remains
  route.emit('/ws/node')
  assert.equal(route.handled, 1)
})

test.each([
  { name: 'malformed URL destroys socket without touching gateway', path: '/ws/node', closing: false, url: '//%', destroy: true, otherUrl: null },
  { name: 'closing gateway destroys matching upgrades while leaving unrelated paths untouched', path: '/ws/node-tunnel', closing: true, url: '/ws/node-tunnel', destroy: true, otherUrl: '/ws/other' },
])('upgrade route: $name', ({ path, closing, url, destroy, otherUrl }) => {
  const route = setupRoute(path, () => closing)
  try {
    const sock = route.emit(url)
    assert.ok(sock.destroyed === destroy)
    assert.equal(route.handled, 0)
    if (otherUrl) assert.ok(route.emit(otherUrl).destroyed === false)
  } finally {
    route.detach()
  }
  assert.equal(route.server.listenerCount('upgrade'), 0)
})
