import assert from 'node:assert/strict'
import { once } from 'node:events'
import { PassThrough } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'vitest'
import { createBirpc } from 'birpc'
import type { WebSocket as WsSocket } from 'ws'
import { NODE_RPC_OFFER, HelmxError } from '@helmx/protocol'
import { deferred } from '@helmx/test-kit'
import { NodeRegistry, type HubConnectionLocal, type NodeSideFunctions } from '../src/index.js'
import { testRegistryOf } from '../src/testing.js'
import { normalizeTunnelHelloFrame } from '../src/ws-stream-gateway.js'
import {
  createTestFabric, createTestRegistry, detailsOf, FakeSocket, openStreamGateway, openWs,
  registerFakeNode as registerSharedFakeNode, rejectsHelmx, sendWsFrame, startTcpServer,
} from './helpers/envfabric-fixtures.js'

type TunnelOpenFn = (input: { tunnelId: string; host?: string; port: number }) =>
  Promise<{ ok: true; value: null } | { ok: false; error: { code: string; message: string } }>

const registerNode = (registry: NodeRegistry, nodeId: string, nodeTunnelOpen?: TunnelOpenFn) =>
  registerSharedFakeNode(registry, nodeId, nodeTunnelOpen !== undefined ? { rpc: { nodeTunnelOpen } } : {})
const tunnelOk: TunnelOpenFn = () => Promise.resolve({ ok: true, value: null })

function wireBirpcPair(hubLocal: Record<string, unknown>, nodeLocal: Record<string, unknown>, json: boolean) {
  let toNode: (d: unknown) => void = () => undefined, toHub: (d: unknown) => void = () => undefined, frames = 0
  const post = (to: (d: unknown) => void) => (d: unknown) => { frames += 1; to(json ? JSON.stringify(d) : d) }
  const listen = (set: (fn: (d: unknown) => void) => void) => (cb: (d: unknown) => void) => { set((raw) => cb(json ? JSON.parse(String(raw)) : raw)) }
  const opts = (postFn: (d: unknown) => void, onFn: (cb: (d: unknown) => void) => void) =>
    ({ post: postFn, on: onFn, serialize: (d: unknown) => d, deserialize: (d: unknown) => d as never, timeout: 5_000 }) as never
  const hubRpc = createBirpc<NodeSideFunctions, HubConnectionLocal>(hubLocal as never, opts(post((d) => toNode(d)), listen((fn) => { toHub = fn })))
  createBirpc({ nodeProbeUpgrade: (probe: unknown) => probe, ...nodeLocal } as never, opts(post((d) => toHub(d)), listen((fn) => { toNode = fn })))
  return { hubRpc, sentFrames: () => frames }
}

test('openTunnel + acceptTunnel: offline 409, unimplemented 501, single-use consumption, disconnect/abort cleanup, error code mapping', async (t) => {
  const registry = createTestRegistry(t, { authenticate: (id, token) => token === `${id}:secret` })
  await rejectsHelmx(registry.openTunnel('ghost', { port: 8080 }), 'node_offline', 409)
  const sA = await registerNode(registry, 'node-a')
  await rejectsHelmx(registry.openTunnel('node-a', { port: 8080 }), 'node_tunnel_not_supported', 501)
  sA.close()

  let tunnelId = '', openedHost: string | undefined
  const sB = await registerNode(registry, 'node-b', async (input) => { tunnelId = input.tunnelId; openedHost = input.host; return { ok: true, value: null } })
  const pending = registry.openTunnel('node-b', { port: 9000, host: 'db.internal' })
  await delay(20)
  assert.ok(tunnelId.length > 0 && openedHost === 'db.internal')
  assert.deepEqual(registry.debugTunnelCounts(), { pending: 1, active: 0 })
  assert.equal(await registry.acceptTunnel('node-b', 'node-b:wrong', tunnelId), false)
  assert.equal(await registry.acceptTunnel('other', 'other:secret', tunnelId), false)
  assert.equal(await registry.acceptTunnel('node-b', 'node-b:secret', tunnelId), true)
  const granted = new PassThrough()
  registry.grantTunnel(tunnelId, granted)
  assert.equal(await pending, granted)
  assert.deepEqual(registry.debugTunnelCounts(), { pending: 0, active: 1 })
  assert.equal(await registry.acceptTunnel('node-b', 'node-b:secret', tunnelId), false)
  granted.destroy(); await delay(20)
  assert.deepEqual(registry.debugTunnelCounts(), { pending: 0, active: 0 })
  sB.close()

  const sC = await registerNode(registry, 'node-c', tunnelOk)
  const pC = registry.openTunnel('node-c', { port: 9100 })
  await delay(20); sC.close()
  await rejectsHelmx(pC, 'node_offline', 409)

  const sD = await registerNode(registry, 'node-d', tunnelOk)
  const ac = new AbortController()
  const pD = registry.openTunnel('node-d', { port: 9200 }, ac.signal)
  await delay(20); ac.abort()
  await rejectsHelmx(pD, 'aborted', 499)
  assert.deepEqual(registry.debugTunnelCounts(), { pending: 0, active: 0 })
  sD.close()

  for (const [nodeId, port, rpcCode, message, code, status, msgRe] of [
    ['node-drain', 9300, 'node_draining', 'daemon is draining (upgrade in progress), rejecting new tunnels', 'node_draining', 503, /draining/],
    ['node-abort', 9301, 'aborted', 'tunnel aborted', 'aborted', 499, undefined],
    ['node-slow', 9302, 'timeout', 'tunnel open timed out', 'node_tunnel_timeout', 504, undefined],
  ] as const) {
    const s = await registerNode(registry, nodeId, async () => ({ ok: false, error: { code: rpcCode, message } }))
    await rejectsHelmx(registry.openTunnel(nodeId, { port }), code, status, (e) => !msgRe || msgRe.test(e.message))
    s.close()
  }

  const syncFailure = await registerNode(registry, 'sync-failure', () => { throw new Error('cannot send') })
  await rejectsHelmx(registry.openTunnel('sync-failure', { port: 9303 }), 'node_tunnel_connect_failed', 502, (e) => /cannot send/.test(e.message))
  assert.deepEqual(registry.debugTunnelCounts(), { pending: 0, active: 0 })
  syncFailure.close()
})

test.for(['local', 'offline'])('stream input validation precedes cancellation and disposal on %s', async (id, t) => {
  const fabric = createTestFabric(t)
  const { openTunnel, openPipeProcess } = fabric.execution
  const aborted = AbortSignal.abort()
  await rejectsHelmx(openTunnel(id, { port: 0 }, aborted), 'validation_error', 400)
  await rejectsHelmx(openPipeProcess(id, { cwd: '/', command: '' }, aborted), 'validation_error', 400)
  await fabric.dispose()
  for (const signal of [aborted, undefined]) {
    const failure = signal ? 'aborted' : 'node_offline'
    const status = signal ? 499 : 409
    await rejectsHelmx(openTunnel(id, { port: 0 }, signal), 'validation_error', 400)
    await rejectsHelmx(openPipeProcess(id, { cwd: '/', command: '' }, signal), 'validation_error', 400)
    await rejectsHelmx(openTunnel(id, { port: 80 }, signal), failure, status)
    await rejectsHelmx(openPipeProcess(id, { cwd: '/', command: 'cat' }, signal), failure, status)
  }
})

test('openTunnel target validation, local direct TCP pass-through, and dispose teardown', async (t) => {
  const fabric = createTestFabric(t, { authenticate: () => true })
  for (const target of [{ port: 0 }, { port: 70000 }, { host: 'bad host\n', port: 80 }, { host: '', port: 80 }, { host: 'a'.repeat(256), port: 80 }]) {
    await rejectsHelmx(fabric.execution.openTunnel('node-e', target), 'validation_error', 400)
  }
  const echo = await startTcpServer(t, (s) => s.on('data', (c) => s.write(c)))
  const duplex = await fabric.execution.openTunnel('local', { host: '127.0.0.1', port: echo.port })
  const echoed = await new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = []
    duplex.once('error', reject); duplex.write('ping-local')
    const timer = setTimeout(() => resolve(Buffer.concat(chunks).toString()), 5_000)
    duplex.on('data', (c: Buffer) => { chunks.push(c); const s = Buffer.concat(chunks).toString(); if (s.includes('ping-local')) { clearTimeout(timer); resolve(s) } })
  })
  assert.ok(echoed.includes('ping-local')); duplex.destroy()
  await rejectsHelmx(fabric.execution.openTunnel('local', { port: 1 }), 'node_tunnel_connect_failed')
  const ac = new AbortController(); ac.abort()
  await rejectsHelmx(fabric.execution.openTunnel('local', { port: echo.port }, ac.signal), 'aborted')

  const holdServer = await startTcpServer(t, () => {})
  const f1 = createTestFabric(t)
  const active = await f1.execution.openTunnel('local', { port: holdServer.port })
  const closed = once(active, 'close')
  await f1.dispose(); await closed
  assert.equal(active.destroyed, true)
  await rejectsHelmx(f1.execution.openTunnel('local', { port: holdServer.port }), 'node_offline')

  const f2 = createTestFabric(t)
  const opening = f2.execution.openTunnel('local', { port: holdServer.port })
  const rejected = rejectsHelmx(opening, 'aborted')
  await f2.dispose(); await rejected
})

test('tunnel gateway: hello validation, binary frame normalization, silent timeout 4001, and close-during-auth race', async (t) => {
  const hello = JSON.stringify({ tunnelId: 't-1', nodeId: 'node-x', token: 'node-x:secret' })
  const buf = Buffer.from(hello, 'utf8')
  const arrayBuf = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
  assert.deepEqual(normalizeTunnelHelloFrame([buf.subarray(0, 12), buf.subarray(12)]), { ok: true, text: hello })
  assert.deepEqual(normalizeTunnelHelloFrame(arrayBuf), { ok: true, text: hello })
  assert.deepEqual(normalizeTunnelHelloFrame(new Uint8Array(buf)), { ok: true, text: hello })
  assert.equal(normalizeTunnelHelloFrame([buf.subarray(0, 12), 'bad']).ok, false)
  assert.equal(normalizeTunnelHelloFrame(Buffer.alloc(65 * 1024)).ok, false)

  const { url } = await openStreamGateway(t, 'tunnel', { helloTimeoutMs: 150 })
  for (const [payload, expectedCode, msgMatch] of [
    ['not-json', 'invalid', undefined], [JSON.stringify({ type: 'other' }), 'invalid', undefined],
    [JSON.stringify({ tunnelId: 'missing', nodeId: 'node-x', token: 'node-x:secret' }), 'permission_denied', undefined],
    [arrayBuf, 'permission_denied', undefined], [Buffer.alloc(65 * 1024, 0x61), 'invalid', /exceeds/i],
  ] as const) {
    const parsed = JSON.parse((await sendWsFrame(url, payload)).frames[0] ?? '{}') as { type?: string; code?: string; message?: string }
    assert.equal(parsed.type, 'error'); assert.equal(parsed.code, expectedCode)
    if (msgMatch) assert.match(parsed.message ?? '', msgMatch)
  }

  const silent = await openWs(url)
  const startedAt = Date.now()
  assert.equal(await new Promise<number>((r) => silent.once('close', r)), 4001)
  const elapsed = Date.now() - startedAt
  assert.ok(elapsed >= 140 && elapsed < 5_000)

  const authGate = deferred<void>()
  let holdAuth = false, tunnelId = ''
  const authGw = await openStreamGateway(t, 'tunnel', { registry: { authenticate: async () => { if (holdAuth) await authGate.promise; return true } } })
  const sock = await registerNode(authGw.registry, 'node-d', async (i) => { tunnelId = i.tunnelId; return { ok: true, value: null } })
  const pending = authGw.registry.openTunnel('node-d', { port: 9200 })
  await delay(20); holdAuth = true
  const ws = await openWs(authGw.url)
  const frames: string[] = []
  ws.on('message', (raw) => frames.push(raw.toString()))
  ws.send(JSON.stringify({ tunnelId, nodeId: 'node-d', token: 'node-d:secret' }))
  ws.terminate(); await delay(20); authGate.resolve()
  await rejectsHelmx(pending, 'node_tunnel_connect_failed', 502)
  assert.deepEqual(frames, [])
  assert.deepEqual(authGw.registry.debugTunnelCounts(), { pending: 0, active: 0 })
  sock.close()
})

test('NodeControlPort: capability comes from registration declaration, never birpc proxy; metadata frozen without rpc/socket', async (t) => {
  const fabric = createTestFabric(t, { authenticate: () => true })
  const registry = testRegistryOf(fabric)
  const health = { collectedAt: Date.now(), uptimeSec: 10, loadAvg: [0.1, 0.2, 0.3] as [number, number, number], memFreeBytes: 1, memTotalBytes: 2 }

  const upgradeCalls: unknown[] = []
  const capable = wireBirpcPair({}, {
    nodeCheckUpgrade: async (input: unknown) => { upgradeCalls.push(['check', input]); return { ok: true, value: { currentVersion: '1.2.3', latestVersion: '1.3.0', updateAvailable: true } } },
    nodeUpgrade: async (input: unknown) => { upgradeCalls.push(['upgrade', input]); return { ok: true, value: { ok: true, previousVersion: '1.2.3', targetVersion: '1.3.0', upgraded: false } } },
  }, false)
  const capableSocket = new FakeSocket()
  assert.equal((await registry.register(capableSocket as unknown as WsSocket, { ...NODE_RPC_OFFER, nodeId: 'meta-node', token: 'meta-node:secret', hostname: 'meta-host', platform: 'linux', version: '1.2.3', installMode: 'release', health }, () => capable.hubRpc as never)).accepted, true)

  const legacy = wireBirpcPair({}, {}, false)
  await registry.register(new FakeSocket() as unknown as WsSocket, { ...NODE_RPC_OFFER, nodeId: 'legacy-node', token: 'legacy-node:secret', upgradeRange: null, hostname: 'legacy-host', platform: 'linux' }, () => legacy.hubRpc as never)
  assert.equal(legacy.hubRpc.nodeUpgrade !== undefined, true)

  const declaredMissing = wireBirpcPair({}, {}, false)
  await registry.register(new FakeSocket() as unknown as WsSocket, { ...NODE_RPC_OFFER, nodeId: 'declared-missing', token: 'declared-missing:secret', hostname: 'h', platform: 'linux' }, () => declaredMissing.hubRpc as never)
  const declaredMissingJson = wireBirpcPair({}, {}, true)
  await registry.register(new FakeSocket() as unknown as WsSocket, { ...NODE_RPC_OFFER, nodeId: 'declared-missing-json', token: 'declared-missing-json:secret', hostname: 'h', platform: 'linux' }, () => declaredMissingJson.hubRpc as never)

  const badCap = await registry.register(new FakeSocket() as unknown as WsSocket, { ...NODE_RPC_OFFER, nodeId: 'bad-cap', token: 'bad-cap:secret', hostname: 'h', platform: 'linux', capabilities: { upgrades: 'yes' } as never }, () => ({ $close() {} }) as never)
  assert.equal(badCap.accepted, false); assert.match(badCap.reason!, /invalid capabilities/)

  const meta = fabric.control.get('meta-node')!
  assert.ok(meta && !('rpc' in meta) && !('socket' in meta) && Object.isFrozen(meta) && Object.isFrozen(meta.health) && Object.isFrozen(meta.health?.loadAvg) && Object.isFrozen(meta.protocol) && Object.isFrozen(meta.protocol.capabilities))
  assert.equal(meta.protocol.upgradeVersion, 1)
  assert.equal(meta.version, '1.2.3'); assert.equal(meta.installMode, 'release')
  assert.equal(fabric.control.get('legacy-node')?.protocol.upgradeVersion, null)
  assert.deepEqual(fabric.control.list().map((m) => m.nodeId).sort(), ['declared-missing', 'declared-missing-json', 'legacy-node', 'meta-node'])
  for (const m of fabric.control.list()) assert.ok(Object.isFrozen(m) && !('rpc' in m) && !('socket' in m))

  assert.deepEqual(await fabric.control.checkUpgrade('meta-node', { registryUrl: 'https://registry.npmjs.org' }), { ok: true, value: { currentVersion: '1.2.3', latestVersion: '1.3.0', updateAvailable: true } })
  assert.deepEqual(await fabric.control.requestUpgrade('meta-node', { targetVersion: '1.3.0', attemptId: 'att-1' }), { kind: 'reply', value: { ok: true, value: { ok: true, previousVersion: '1.2.3', targetVersion: '1.3.0', upgraded: false } } })
  assert.deepEqual(upgradeCalls, [['check', { registryUrl: 'https://registry.npmjs.org' }], ['upgrade', { targetVersion: '1.3.0', attemptId: 'att-1' }]])

  const framesBefore = legacy.sentFrames()
  await rejectsHelmx(() => fabric.control.checkUpgrade('legacy-node', {}), 'node_upgrade_not_supported', 501)
  await rejectsHelmx(() => fabric.control.requestUpgrade('legacy-node', { targetVersion: '1.3.0', attemptId: 'att-2' }), 'node_upgrade_not_supported', 501)
  assert.equal(legacy.sentFrames(), framesBefore)

  await rejectsHelmx(() => fabric.control.requestUpgrade('declared-missing', { targetVersion: '1.3.0', attemptId: 'att-3' }), 'node_upgrade_not_supported', 501, (e) => String(detailsOf(e)['cause']).includes('[birpc] function "nodeUpgrade" not found'))
  await assert.rejects(() => fabric.control.checkUpgrade('declared-missing-json', {}), (e: unknown) => !(e instanceof HelmxError))

  capableSocket.close(); await delay(20)
  assert.equal(fabric.control.get('meta-node'), undefined); assert.equal(fabric.control.get('ghost'), undefined)
  await rejectsHelmx(() => fabric.control.checkUpgrade('meta-node', {}), 'node_offline', 409)
})
