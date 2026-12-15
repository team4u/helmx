import { test, beforeAll, afterAll } from 'vitest'
import assert from 'node:assert/strict'
import net from 'node:net'
import http from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { waitFor, withTimeout } from '@helmx/test-kit'
import { attachNodeWsGateway, attachNodeTunnelGateway, createEnvFabric, NodeForwardService } from '@helmx/envfabric'
import { createNodeDaemon } from '@helmx/node'
import { testRegistryOf } from '@helmx/envfabric/testing'

let rootDir: string
let echoServer: { port: number; close(): Promise<void> }

beforeAll(async () => {
  rootDir = mkdtempSync(join(tmpdir(), 'helmx-forward-'))
  const server = net.createServer((socket) => {
    socket.on('error', () => undefined)
    socket.on('data', (chunk) => socket.write(chunk))
  })
  server.on('error', () => undefined)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  echoServer = {
    port: (server.address() as net.AddressInfo).port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
})

afterAll(async () => {
  await echoServer.close()
  rmSync(rootDir, { recursive: true, force: true })
})

async function startStack(leaseTimeoutMs?: number) {
  const fabric = createEnvFabric({
    authenticate: (id, token) => id === 'fwd-node' && token === 'fwd-node:secret',
    heartbeatIntervalMs: 60_000,
    heartbeatTimeoutMs: 60_000,
  })
  const forward = new NodeForwardService(fabric.execution, leaseTimeoutMs)
  const server = http.createServer((_req, res) => { res.writeHead(404); res.end() })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const hubPort = (server.address() as net.AddressInfo).port
  const gateway = attachNodeWsGateway(server, { registry: testRegistryOf(fabric) })
  const tunnelGateway = attachNodeTunnelGateway(server, { registry: testRegistryOf(fabric) })
  const nodeData = mkdtempSync(join(rootDir, 'node-'))
  const daemon = await createNodeDaemon({
    hubUrl: `http://127.0.0.1:${hubPort}`,
    identity: { nodeId: 'fwd-node', token: 'fwd-node:secret' },
    dataDir: nodeData,
    reconnectBaseDelayMs: 100,
    reconnectMaxDelayMs: 800,
    log: () => undefined,
  })
  assert.equal(await daemon.waitUntilRegistered(10_000), true)
  return {
    fabric,
    forward,
    close: async () => {
      await forward.close()
      await daemon.close()
      await tunnelGateway.close()
      await gateway.close()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await fabric.dispose()
      rmSync(nodeData, { recursive: true, force: true })
    },
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port
      s.close(() => resolve(port))
    })
  })
}

function tcRequest(port: number, payload: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port })
    socket.on('error', reject)
    const chunks: Buffer[] = []
    let received = 0
    socket.on('data', (c) => {
      chunks.push(c)
      received += c.length
      if (received >= payload.length) { socket.end(); resolve(Buffer.concat(chunks)) }
    })
    socket.write(payload)
  })
}

test('port forwarding: lifecycle, byte echo, listen conflict, mid-handshake drop, concurrent counters, idempotent stop, and close()', async () => {
  const stack = await startStack()
  try {
    // 1. Start/list/get/event + echo + listen conflict + stop teardown + terminal stopped frame
    const port1 = await freePort()
    const s1 = await stack.forward.start('fwd-node', { listenHost: '127.0.0.1', listenPort: port1, targetPort: echoServer.port })
    const events: string[] = []
    let notifyStopped: (() => void) | undefined
    const stoppedP = new Promise<void>((r) => { notifyStopped = r })
    const off = stack.forward.onEvent(s1.forwardId, (e) => events.push(e.type))
    const offStopped = stack.forward.onStopped(s1.forwardId, () => notifyStopped?.())
    assert.equal(stack.forward.get(s1.forwardId)?.forwardId, s1.forwardId)
    assert.deepEqual(stack.forward.list().map((s) => s.forwardId), [s1.forwardId])

    await assert.rejects(
      stack.forward.start('fwd-node', { listenHost: '127.0.0.1', listenPort: port1, targetPort: echoServer.port }),
      (e: unknown) => e instanceof Error && (e as { code?: string }).code === 'node_forward_listen_failed',
    )
    await assert.rejects(
      stack.forward.stop('fwd-does-not-exist'),
      (e: unknown) => e instanceof Error && (e as { code?: string }).code === 'not_found',
    )

    const payload = Buffer.from('forward-payload-hello')
    assert.ok((await tcRequest(s1.listenPort, payload)).equals(payload))
    await waitFor(() => events.includes('connection') && stack.forward.get(s1.forwardId)?.activeConnections === 0, { timeoutMs: 5_000, intervalMs: 10 })

    // Concurrent idempotent stop awaits same teardown & emits exactly one terminal stopped frame
    await Promise.all([stack.forward.stop(s1.forwardId), stack.forward.stop(s1.forwardId), stack.forward.stop(s1.forwardId)])
    await withTimeout(stoppedP, 5_000, 'onStopped')
    assert.deepEqual(events.filter((t) => t === 'stopped'), ['stopped'])
    assert.equal(stack.forward.get(s1.forwardId), undefined)
    off(); offStopped()

    await withTimeout(new Promise<void>((r) => stack.forward.onStopped(s1.forwardId, r)), 1_000, 'onStopped after stop')
    await assert.rejects(new Promise(() => stack.forward.onEvent(s1.forwardId, () => undefined)), (e: unknown) => e instanceof Error && (e as { code?: string }).code === 'not_found')
    await assert.rejects(stack.forward.stop(s1.forwardId), (e: unknown) => e instanceof Error && (e as { code?: string }).code === 'not_found')
    await assert.rejects(tcRequest(s1.listenPort, payload))

    // 2. Mid-handshake client disconnect leaks zero tunnels + concurrent & sequential counters stay exact
    const s2 = await stack.forward.start('fwd-node', { listenHost: '127.0.0.1', listenPort: await freePort(), targetPort: echoServer.port })
    const earlySock = net.connect({ host: '127.0.0.1', port: s2.listenPort })
    await new Promise<void>((r) => earlySock.once('connect', r))
    earlySock.destroy()
    await waitFor(() => {
      const c = testRegistryOf(stack.fabric).debugTunnelCounts()
      return (stack.forward.get(s2.forwardId)?.totalConnections ?? 0) >= 1 && c.pending === 0 && c.active === 0
    }, { timeoutMs: 5_000, intervalMs: 10 })
    await delay(30)
    assert.equal(stack.forward.get(s2.forwardId)?.activeConnections, 0)

    const p3 = ['one', 'two', 'three'].map((w) => Buffer.from(w.repeat(5000)))
    const echoed3 = await Promise.all(p3.map((p) => tcRequest(s2.listenPort, p)))
    p3.forEach((p, i) => assert.ok(echoed3[i]!.equals(p)))
    await waitFor(() => stack.forward.get(s2.forwardId)?.activeConnections === 0, { timeoutMs: 5_000, intervalMs: 10 })
    assert.equal(stack.forward.get(s2.forwardId)?.totalConnections, 4)

    await Promise.all([Buffer.from('a'.repeat(3000)), Buffer.from('b'.repeat(3000))].map((p) => tcRequest(s2.listenPort, p)))
    await waitFor(() => stack.forward.get(s2.forwardId)?.activeConnections === 0, { timeoutMs: 5_000, intervalMs: 10 })

    // 3. close() destroys all sessions and rejects new starts
    await stack.forward.close()
    assert.deepEqual(stack.forward.list(), [])
    await assert.rejects(stack.forward.start('fwd-node', { listenHost: '127.0.0.1', listenPort: await freePort(), targetPort: echoServer.port }))
  } finally {
    await stack.close()
  }
})

test('port forwarding: foreground lease expires if unattached and holds open until final lease releases', async () => {
  const stack = await startStack(80)
  try {
    const orphan = await stack.forward.start('fwd-node', { listenHost: '127.0.0.1', listenPort: await freePort(), targetPort: echoServer.port })
    await waitFor(() => stack.forward.get(orphan.forwardId) === undefined, { timeoutMs: 5_000, intervalMs: 10 })
    await assert.rejects(tcRequest(orphan.listenPort, Buffer.from('x')))

    const session = await stack.forward.start('fwd-node', { listenHost: '127.0.0.1', listenPort: await freePort(), targetPort: echoServer.port })
    const release1 = stack.forward.acquireLease(session.forwardId)
    await delay(130)
    assert.ok(stack.forward.get(session.forwardId) !== undefined)
    const payload = Buffer.from('lease-alive')
    assert.ok((await tcRequest(session.listenPort, payload)).equals(payload))
    const release2 = stack.forward.acquireLease(session.forwardId)
    release1()
    await delay(30)
    assert.ok(stack.forward.get(session.forwardId) !== undefined)
    release2()
    await waitFor(() => stack.forward.get(session.forwardId) === undefined, { timeoutMs: 5_000, intervalMs: 10 })
    await assert.rejects(stack.forward.stop(session.forwardId), (e: unknown) => e instanceof Error && (e as { code?: string }).code === 'not_found')
  } finally {
    await stack.close()
  }
})
