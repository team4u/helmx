import assert from 'node:assert/strict'
import { test } from 'vitest'
import { withTimeout } from '@helmx/test-kit'
import type { CleanupRegistrar } from '@helmx/test-kit/node'
import { testRegistryOf } from '../src/testing.js'
import { isHelmx, startFabricHub, startRealDaemon, startTcpServer } from './helpers/envfabric-fixtures.js'

async function startTunnelHub(t: CleanupRegistrar, nodeId: string) {
  const hub = await startFabricHub({
    t,
    authenticate: (id, token) => id === nodeId && token === `${nodeId}:secret`,
    withTunnelGateway: true,
  })
  const daemon = await startRealDaemon(t, hub.baseUrl, nodeId)
  return { fabric: hub.fabric, daemon }
}

test('arbitrary TCP: host pass-through + 4 MiB binary payload round-trips byte-for-byte', async (t) => {
  const echo = await startTcpServer(t, (s) => s.on('data', (c) => s.write(c)))
  const { fabric } = await startTunnelHub(t, 'bin-node')
  const duplex = await fabric.execution.openTunnel('bin-node', { host: 'localhost', port: echo.port })
  const payload = Buffer.alloc(4 * 1024 * 1024)
  for (let i = 0; i < payload.length; i++) payload[i] = i % 251
  const chunks: Buffer[] = []
  let received = 0
  const done = new Promise<void>((resolve, reject) => {
    duplex.on('data', (c: Buffer) => {
      chunks.push(c)
      received += c.length
      if (received >= payload.length) resolve()
    })
    duplex.once('error', reject)
  })
  duplex.write(payload)
  await withTimeout(done, 15_000, '4 MiB echo did not finish')
  assert.equal(received, payload.length)
  assert.ok(Buffer.concat(chunks).equals(payload))
  duplex.on('error', () => undefined)
  duplex.destroy()
})

test('arbitrary TCP: request-response-shutdown flushes 2 MiB response without trailing loss', async (t) => {
  const response = Buffer.alloc(2 * 1024 * 1024, 0x52)
  const server = await startTcpServer(t, (s) => s.on('data', (c) => { if (c.toString().includes('req')) s.end(response) }))
  const { fabric } = await startTunnelHub(t, 'halfclose-node')
  const duplex = await fabric.execution.openTunnel('halfclose-node', { port: server.port })
  duplex.on('error', () => undefined)
  const chunks: Buffer[] = []
  const got = new Promise<Buffer>((resolve) => {
    duplex.on('data', (c: Buffer) => chunks.push(c))
    duplex.on('end', () => resolve(Buffer.concat(chunks)))
    duplex.on('close', () => resolve(Buffer.concat(chunks)))
  })
  duplex.write('req')
  const echoed = await withTimeout(got, 15_000, 'tunnel response did not finish')
  assert.equal(echoed.length, response.length)
  assert.ok(echoed.equals(response))
  duplex.destroy()
})

test('arbitrary TCP: abort & target validation reject cleanly; daemon disconnect destroys active duplex', async (t) => {
  const echo = await startTcpServer(t, (s) => s.on('data', (c) => s.write(c)))
  const { fabric, daemon } = await startTunnelHub(t, 'abort-disc-node')

  const controller = new AbortController()
  controller.abort()
  await assert.rejects(fabric.execution.openTunnel('abort-disc-node', { port: echo.port }, controller.signal), isHelmx('aborted'))
  for (const target of [{ port: 0 }, { host: 'bad host', port: 80 }]) {
    await assert.rejects(fabric.execution.openTunnel('abort-disc-node', target), isHelmx('validation_error'))
  }
  assert.deepEqual(testRegistryOf(fabric).debugTunnelCounts(), { pending: 0, active: 0 })

  const duplex = await fabric.execution.openTunnel('abort-disc-node', { port: echo.port })
  duplex.on('error', () => undefined)
  const closed = new Promise<void>((resolve) => duplex.once('close', resolve))
  await daemon.close()
  await withTimeout(closed, 10_000, 'tunnel did not close after daemon disconnect')
  assert.equal(duplex.destroyed, true)
})
