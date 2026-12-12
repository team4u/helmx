/**
 * Unit tests for node pass-through tunnels (Hub/protocol side):
 * - registry.openTunnel: offline node 409 / unimplemented nodeTunnelOpen 501 / single-use pending
 *   tunnelId (duplicate accept rejected) / signal abort cleans up pending / target host pass-through
 *   (including host validation);
 * - Pending tunnels are rejected (409 node_offline) immediately on node disconnect/eviction rather than hanging;
 * - acceptTunnel rejects mismatched identity (nodeId / token / unknown tunnelId);
 * - fabric.nodeFetch port: rejects non-http(s) URLs, forwards arbitrary hosts to connection setup;
 *   local node delegates directly to globalThis.fetch; fabric.openTunnel connects directly for local;
 * - attachNodeTunnelGateway: non-JSON / non-hello first frame returns error frame and closes;
 *   valid hello with unknown tunnelId rejects immediately (registry reject path); a socket that
 *   closes while authentication is in flight rejects the pending tunnel explicitly (never `ok`,
 *   never a dead active stream).
 * Real daemon end-to-end byte pass-through is covered in env-fabric.test.ts / node-tunnel-binary.test.ts.
 */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { once } from 'node:events'
import { PassThrough } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocket } from 'ws'
import { createBirpc } from 'birpc'
import type { WebSocket as WsSocket } from 'ws'
import { HelmxError } from '@helmx/protocol'
import {
  attachNodeTunnelGateway,
  createEnvFabric,
  NodeRegistry,
  type HubConnectionLocal,
  type NodeRegistryOptions,
  type NodeSideFunctions,
} from '../src/index.js'
import { testRegistryOf } from '../src/testing.js'
import { normalizeTunnelHelloFrame } from '../src/ws-tunnel-gateway.js'
import { deferred } from '@helmx/test-kit'
import type { CleanupRegistrar } from '@helmx/test-kit/node'
import { createTestRegistry, FakeSocket, isHelmx, registerFakeNode as registerSharedFakeNode } from './helpers/envfabric-fixtures.js'

type TunnelOpenFn = (input: { tunnelId: string; host?: string; port: number }) =>
  Promise<{ ok: true; value: null } | { ok: false; error: { code: string; message: string } }>

const registerFakeNode = (registry: NodeRegistry, nodeId: string, nodeTunnelOpen?: TunnelOpenFn): Promise<FakeSocket> =>
  registerSharedFakeNode(registry, nodeId, nodeTunnelOpen !== undefined ? { rpc: { nodeTunnelOpen } } : {})

const tunnelOk: TunnelOpenFn = () => Promise.resolve({ ok: true, value: null })

async function openTunnelGateway(
  t: CleanupRegistrar,
  opts?: { registry?: NodeRegistryOptions; helloTimeoutMs?: number },
) {
  const registry = createTestRegistry(t, opts?.registry)
  const server = http.createServer((_req, res) => { res.writeHead(404); res.end() })
  const gateway = attachNodeTunnelGateway(server, { registry, ...(opts?.helloTimeoutMs ? { helloTimeoutMs: opts.helloTimeoutMs } : {}) })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as net.AddressInfo
  t.onTestFinished(async () => {
    await gateway.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  return { registry, url: `ws://127.0.0.1:${address.port}/ws/node-tunnel` }
}

async function sendWsFrame(url: string, payload: string | ArrayBuffer | Buffer): Promise<string[]> {
  const ws = new WebSocket(url)
  const frames: string[] = []
  await new Promise<void>((resolve) => {
    ws.on('open', () => { ws.send(payload) })
    ws.on('message', (raw) => { frames.push(raw.toString()) })
    ws.on('close', () => resolve())
  })
  return frames
}

test('openTunnel: offline node 409, unimplemented nodeTunnelOpen 501', async (t) => {
  const registry = createTestRegistry(t)
  await assert.rejects(registry.openTunnel('ghost', { port: 8080 }), isHelmx('node_offline', 409))
  const socket = await registerFakeNode(registry, 'node-a')
  await assert.rejects(registry.openTunnel('node-a', { port: 8080 }), isHelmx('node_tunnel_not_supported', 501))
  socket.close()
})

test('openTunnel + acceptTunnel: single-use consumption and identity validation', async (t) => {
  const registry = createTestRegistry(t, { authenticate: (id, token) => token === `${id}:secret` })
  let tunnelId = ''
  let openedHost: string | undefined
  const socket = await registerFakeNode(registry, 'node-b', async (input) => {
    tunnelId = input.tunnelId
    openedHost = input.host
    return { ok: true, value: null }
  })
  const pending = registry.openTunnel('node-b', { port: 9000, host: 'db.internal' })
  await delay(20)
  assert.equal(tunnelId.length > 0, true)
  assert.equal(openedHost, 'db.internal', 'target host passes through verbatim to node (node resolves it)')
  assert.deepEqual(registry.debugTunnelCounts(), { pending: 1, active: 0 })
  // Wrong token / mismatched nodeId -> rejected, pending preserved.
  assert.equal(await registry.acceptTunnel('node-b', 'node-b:wrong', tunnelId), false)
  assert.equal(await registry.acceptTunnel('other', 'other:secret', tunnelId), false)
  // Valid consumption -> acceptTunnel true + grantTunnel delivers Duplex, registry moves to active.
  assert.equal(await registry.acceptTunnel('node-b', 'node-b:secret', tunnelId), true)
  const granted = new PassThrough()
  registry.grantTunnel(tunnelId, granted)
  const duplex = await pending
  assert.equal(duplex, granted)
  assert.deepEqual(registry.debugTunnelCounts(), { pending: 0, active: 1 })
  // Second consumption of same tunnelId -> rejected.
  assert.equal(await registry.acceptTunnel('node-b', 'node-b:secret', tunnelId), false)
  // Registry entry is removed once duplex closes.
  duplex.destroy()
  await delay(20)
  assert.deepEqual(registry.debugTunnelCounts(), { pending: 0, active: 0 })
  socket.close()
})

test('node disconnect cleans up pending tunnels (rejects 409 without hanging)', async (t) => {
  const registry = createTestRegistry(t)
  const socket = await registerFakeNode(registry, 'node-c', tunnelOk)
  const pending = registry.openTunnel('node-c', { port: 9100 })
  await delay(20)
  assert.deepEqual(registry.debugTunnelCounts(), { pending: 1, active: 0 })
  socket.close() // triggers eviction: pending must be rejected.
  await assert.rejects(pending, isHelmx('node_offline', 409))
  assert.deepEqual(registry.debugTunnelCounts(), { pending: 0, active: 0 })
})

test('openTunnel: signal abort cleans up pending tunnel (499 aborted)', async (t) => {
  const registry = createTestRegistry(t)
  const socket = await registerFakeNode(registry, 'node-d', tunnelOk)
  const controller = new AbortController()
  const pending = registry.openTunnel('node-d', { port: 9200 }, controller.signal)
  await delay(20)
  assert.deepEqual(registry.debugTunnelCounts(), { pending: 1, active: 0 })
  controller.abort()
  await assert.rejects(pending, isHelmx('aborted', 499))
  assert.deepEqual(registry.debugTunnelCounts(), { pending: 0, active: 0 })
  socket.close()
})

test('openTunnel: draining rejection maps to node_draining(503), distinct from aborted(499)/timeout(504)', async (t) => {
  const registry = createTestRegistry(t)
  const cases: Array<[string, number, string, string, string, number, RegExp?]> = [
    ['node-drain', 9300, 'node_draining', 'daemon is draining (upgrade in progress), rejecting new tunnels', 'node_draining', 503, /draining/],
    ['node-abort', 9301, 'aborted', 'tunnel aborted', 'aborted', 499],
    ['node-slow', 9302, 'timeout', 'tunnel open timed out', 'node_tunnel_timeout', 504],
  ]
  for (const [nodeId, port, rpcCode, message, expectedCode, expectedStatus, msgRe] of cases) {
    const socket = await registerFakeNode(registry, nodeId, async () => ({
      ok: false,
      error: { code: rpcCode, message },
    }))
    await assert.rejects(
      registry.openTunnel(nodeId, { port }),
      (err: unknown) => isHelmx(expectedCode, expectedStatus)(err) && (!msgRe || msgRe.test((err as Error).message)),
    )
    socket.close()
  }
})

test('openTunnel target validation and local direct TCP pass-through', async (t) => {
  const fabric = createEnvFabric({ authenticate: () => true })
  t.onTestFinished(() => fabric.dispose())
  for (const target of [{ port: 0 }, { port: 70000 }, { host: 'bad host\n', port: 80 }, { host: '', port: 80 }, { host: 'a'.repeat(256), port: 80 }]) {
    await assert.rejects(fabric.execution.openTunnel('node-e', target), isHelmx('validation_error', 400))
  }
  // Local openTunnel: connects directly in-process (echo server round-trips data).
  const echo = net.createServer((socket) => {
    socket.on('data', (chunk) => socket.write(chunk))
  })
  await new Promise<void>((resolve) => echo.listen(0, '127.0.0.1', resolve))
  const echoPort = (echo.address() as net.AddressInfo).port
  t.onTestFinished(() => new Promise<void>((resolve) => echo.close(() => resolve())))
  const duplex = await fabric.execution.openTunnel('local', { host: '127.0.0.1', port: echoPort })
  const echoed = await new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = []
    duplex.once('error', reject)
    duplex.write('ping-local')
    const timer = setTimeout(() => resolve(Buffer.concat(chunks).toString()), 5_000)
    duplex.on('data', (c: Buffer) => {
      chunks.push(c)
      const text = Buffer.concat(chunks).toString()
      if (text.includes('ping-local')) { clearTimeout(timer); resolve(text) }
    })
  })
  assert.ok(echoed.includes('ping-local'), 'local openTunnel round-trips bytes')
  duplex.destroy()
  await assert.rejects(fabric.execution.openTunnel('local', { port: 1 }), isHelmx('node_tunnel_connect_failed'))
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(fabric.execution.openTunnel('local', { port: echoPort }, controller.signal), isHelmx('aborted'))
})

test('tunnel gateway: non-JSON / non-hello first frame returns error frame; unknown tunnelId rejects immediately', async (t) => {
  const { url } = await openTunnelGateway(t)
  for (const frame of ['not-json', JSON.stringify({ type: 'other' })]) {
    const parsed = JSON.parse((await sendWsFrame(url, frame))[0] ?? '{}') as { type?: string; code?: string }
    assert.equal(parsed.type, 'error')
    assert.equal(parsed.code, 'invalid')
  }
  const frames = await sendWsFrame(url, JSON.stringify({ tunnelId: 'missing', nodeId: 'node-x', token: 'node-x:secret' }))
  assert.equal(frames.length, 1)
  const rejected = JSON.parse(frames[0] ?? '{}') as { type?: string; code?: string }
  assert.equal(rejected.type, 'error')
  assert.equal(rejected.code, 'permission_denied')
})

test('tunnel gateway: silent connection without hello closes after first-frame timeout (code 4001, no accumulation)', async (t) => {
  const { url } = await openTunnelGateway(t, { helloTimeoutMs: 150 })
  const ws = new WebSocket(url)
  let closeCode = -1
  const closedAt = new Promise<void>((resolve) => {
    ws.on('close', (code: number) => { closeCode = code; resolve() })
  })
  await new Promise<void>((resolve) => ws.once('open', () => resolve()))
  const startedAt = Date.now()
  await closedAt
  const elapsed = Date.now() - startedAt
  assert.equal(closeCode, 4001, `silent connection should be closed by timeout (close code ${closeCode})`)
  assert.ok(elapsed >= 140 && elapsed < 5_000, `timeout should fire near threshold (actual ${elapsed}ms)`)
})

test('tunnel gateway: socket closed during async auth rejects the pending tunnel explicitly (no ok frame, no dead active stream)', async (t) => {
  const authGate = deferred<void>()
  let holdAuth = false
  let tunnelId = ''
  const { registry, url } = await openTunnelGateway(t, {
    registry: {
      authenticate: async () => {
        if (holdAuth) await authGate.promise
        return true
      },
    },
  })
  const socket = await registerFakeNode(registry, 'node-d', async (input) => {
    tunnelId = input.tunnelId
    return { ok: true, value: null }
  })
  const pending = registry.openTunnel('node-d', { port: 9200 })
  await delay(20)
  assert.equal(tunnelId.length > 0, true)

  holdAuth = true
  const ws = new WebSocket(url)
  const frames: string[] = []
  ws.on('message', (raw) => { frames.push(raw.toString()) })
  await new Promise<void>((resolve) => ws.once('open', () => resolve()))
  ws.send(JSON.stringify({ tunnelId, nodeId: 'node-d', token: 'node-d:secret' }))
  ws.terminate()
  await delay(20)
  authGate.resolve()

  await assert.rejects(pending, isHelmx('node_tunnel_connect_failed', 502))
  assert.deepEqual(frames, [], 'ok frame must never be sent over a socket that closed during auth')
  assert.deepEqual(registry.debugTunnelCounts(), { pending: 0, active: 0 }, 'no dead stream may be registered as an active tunnel')
  socket.close()
})

test('tunnel gateway: normalizes Buffer[], ArrayBuffer, and binary hello frames before size limit & JSON parse', async (t) => {
  const hello = JSON.stringify({ tunnelId: 't-1', nodeId: 'node-x', token: 'node-x:secret' })
  const buf = Buffer.from(hello, 'utf8')
  const part1 = buf.subarray(0, 12)
  const part2 = buf.subarray(12)
  const arrayBuf = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)

  assert.deepEqual(normalizeTunnelHelloFrame([part1, part2]), { ok: true, text: hello })
  assert.deepEqual(normalizeTunnelHelloFrame(arrayBuf), { ok: true, text: hello })
  assert.deepEqual(normalizeTunnelHelloFrame(new Uint8Array(buf)), { ok: true, text: hello })
  assert.equal(normalizeTunnelHelloFrame([part1, 'bad']).ok, false)
  assert.equal(normalizeTunnelHelloFrame(Buffer.alloc(65 * 1024)).ok, false)

  const { url } = await openTunnelGateway(t)
  const rejected = JSON.parse((await sendWsFrame(url, arrayBuf))[0] ?? '{}') as { type?: string; code?: string }
  assert.equal(rejected.type, 'error')
  assert.equal(rejected.code, 'permission_denied')

  const tooLarge = JSON.parse((await sendWsFrame(url, Buffer.alloc(65 * 1024, 0x61)))[0] ?? '{}') as { type?: string; code?: string; message?: string }
  assert.equal(tooLarge.type, 'error')
  assert.equal(tooLarge.code, 'invalid')
  assert.match(tooLarge.message ?? '', /exceeds/i)
})

/**
 * Real birpc pair (the same `createBirpc` the gateway and the daemon use). `json` mirrors the production wire
 * (identity serialize + JSON round trip, which drops Error text); otherwise raw objects pass through in-process so
 * birpc's exact "method not found" error reaches the caller.
 */
function wireBirpcPair(
  hubLocal: Record<string, unknown>,
  nodeLocal: Record<string, unknown>,
  json: boolean,
): { hubRpc: ReturnType<typeof createBirpc<NodeSideFunctions, HubConnectionLocal>>; sentFrames: () => number } {
  let toNode: (data: unknown) => void = () => undefined
  let toHub: (data: unknown) => void = () => undefined
  let frames = 0
  const post = (to: (data: unknown) => void) => (data: unknown) => {
    frames += 1
    to(json ? JSON.parse(JSON.stringify(data)) : data)
  }
  const listen = (set: (fn: (data: unknown) => void) => void) => (cb: (data: unknown) => void) => {
    set((raw) => cb(json ? JSON.parse(String(raw)) : raw))
  }
  const options = (postFn: (data: unknown) => void, onFn: (cb: (data: unknown) => void) => void) =>
    ({ post: postFn, on: onFn, serialize: (d: unknown) => d, deserialize: (d: unknown) => d as never, timeout: 5_000 }) as never
  // Hub end: the proxy the registry stores (its remote is the node's method table). Node end: the daemon side.
  const hubEnd = createBirpc<NodeSideFunctions, HubConnectionLocal>(hubLocal as never, options(post((d) => toNode(d)), listen((fn) => { toHub = fn })))
  createBirpc(nodeLocal as never, options(post((d) => toHub(d)), listen((fn) => { toNode = fn })))
  return { hubRpc: hubEnd, sentFrames: () => frames }
}

test('NodeControlPort: capability comes from the registration declaration, never from the birpc proxy; metadata never leaks rpc/socket', async () => {
  const fabric = createEnvFabric({ authenticate: () => true })
  try {
    const registry = testRegistryOf(fabric)
    const health = { collectedAt: Date.now(), uptimeSec: 10, loadAvg: [0.1, 0.2, 0.3] as [number, number, number], memFreeBytes: 1, memTotalBytes: 2 }

    // 1) Upgrade-capable daemon: declares the capability and really mounts both RPCs (real birpc pair).
    const upgradeCalls: unknown[] = []
    const capable = wireBirpcPair(
      {},
      {
        nodeCheckUpgrade: async (input: unknown) => {
          upgradeCalls.push(['check', input])
          return { ok: true, value: { currentVersion: '1.2.3', latestVersion: '1.3.0', updateAvailable: true } }
        },
        nodeUpgrade: async (input: unknown) => {
          upgradeCalls.push(['upgrade', input])
          return { ok: true, value: { ok: true, previousVersion: '1.2.3', targetVersion: '1.3.0', upgraded: false } }
        },
      },
      false,
    )
    const capableSocket = new FakeSocket()
    const capableOutcome = await registry.register(
      capableSocket as unknown as WsSocket,
      { nodeId: 'meta-node', token: 'meta-node:secret', hostname: 'meta-host', platform: 'linux', version: '1.2.3', installMode: 'release', health, capabilities: { upgrades: true } },
      () => capable.hubRpc as never,
    )
    assert.equal(capableOutcome.accepted, true)

    // 2) Legacy daemon: real birpc proxy with an EMPTY remote method table and no capability declaration.
    const legacy = wireBirpcPair({}, {}, false)
    const legacySocket = new FakeSocket()
    await registry.register(
      legacySocket as unknown as WsSocket,
      { nodeId: 'legacy-node', token: 'legacy-node:secret', hostname: 'legacy-host', platform: 'linux' },
      () => legacy.hubRpc as never,
    )
    assert.equal(legacy.hubRpc.nodeUpgrade !== undefined, true, 'birpc proxy answers every property with a callable (presence is never a capability signal)')

    // 3) Declared capable but the remote lacks the methods: in-process birpc surfaces the exact not-found error.
    const declaredMissing = wireBirpcPair({}, {}, false)
    const declaredMissingSocket = new FakeSocket()
    await registry.register(
      declaredMissingSocket as unknown as WsSocket,
      { nodeId: 'declared-missing', token: 'declared-missing:secret', hostname: 'h', platform: 'linux', capabilities: { upgrades: true } },
      () => declaredMissing.hubRpc as never,
    )
    // 4) Same contradiction over the production wire shape (JSON drops the Error text).
    const declaredMissingJson = wireBirpcPair({}, {}, true)
    await registry.register(
      new FakeSocket() as unknown as WsSocket,
      { nodeId: 'declared-missing-json', token: 'declared-missing-json:secret', hostname: 'h', platform: 'linux', capabilities: { upgrades: true } },
      () => declaredMissingJson.hubRpc as never,
    )
    // 5) Malformed capability declaration is rejected explicitly (never coerced / ignored).
    const badCapability = await registry.register(
      new FakeSocket() as unknown as WsSocket,
      { nodeId: 'bad-cap', token: 'bad-cap:secret', hostname: 'h', platform: 'linux', capabilities: { upgrades: 'yes' } as never },
      () => ({ $close() {} }) as never,
    )
    assert.equal(badCapability.accepted, false)
    assert.equal(badCapability.reason, 'invalid capabilities')

    // Metadata: frozen projections without transport handles, capability derived from the declaration only.
    const meta = fabric.control.get('meta-node')
    assert.ok(meta !== undefined)
    const keys = Object.keys(meta).sort()
    assert.equal(keys.includes('rpc'), false, `metadata must not carry rpc (keys: ${keys.join(',')})`)
    assert.equal(keys.includes('socket'), false, `metadata must not carry socket (keys: ${keys.join(',')})`)
    assert.equal((meta as unknown as { rpc?: unknown }).rpc, undefined)
    assert.equal((meta as unknown as { socket?: unknown }).socket, undefined)
    assert.ok(Object.isFrozen(meta) && Object.isFrozen(meta.health) && Object.isFrozen(meta.health?.loadAvg) && Object.isFrozen(meta.upgradeSupport))
    assert.deepEqual(meta.upgradeSupport, { check: true, upgrade: true })
    assert.equal(meta.version, '1.2.3')
    assert.equal(meta.installMode, 'release')
    const legacyMeta = fabric.control.get('legacy-node')
    assert.ok(legacyMeta !== undefined)
    assert.deepEqual(legacyMeta.upgradeSupport, { check: false, upgrade: false }, 'undeclared capability = unsupported (never probed from the proxy)')
    assert.deepEqual(fabric.control.list().map((m) => m.nodeId).sort(), ['declared-missing', 'declared-missing-json', 'legacy-node', 'meta-node'])
    for (const m of fabric.control.list()) {
      assert.equal(Object.isFrozen(m), true)
      assert.equal('rpc' in m || 'socket' in m, false)
    }

    // Only the two explicit upgrade operations are callable; inputs are forwarded verbatim.
    const check = await fabric.control.checkUpgrade('meta-node', { registryUrl: 'https://registry.npmjs.org' })
    assert.deepEqual(check, { ok: true, value: { currentVersion: '1.2.3', latestVersion: '1.3.0', updateAvailable: true } })
    const upgrade = await fabric.control.requestUpgrade('meta-node', { targetVersion: '1.3.0', attemptId: 'att-1' })
    assert.deepEqual(upgrade, { kind: 'reply', value: { ok: true, value: { ok: true, previousVersion: '1.2.3', targetVersion: '1.3.0', upgraded: false } } })
    assert.deepEqual(upgradeCalls, [
      ['check', { registryUrl: 'https://registry.npmjs.org' }],
      ['upgrade', { targetVersion: '1.3.0', attemptId: 'att-1' }],
    ])

    // Legacy daemon: stable 501 without a single frame sent (no RPC ever leaves the Hub).
    const framesBefore = legacy.sentFrames()
    await assert.rejects(
      () => fabric.control.checkUpgrade('legacy-node', {}),
      (error: unknown) => error instanceof HelmxError && error.code === 'node_upgrade_not_supported' && error.status === 501,
    )
    await assert.rejects(
      () => fabric.control.requestUpgrade('legacy-node', { targetVersion: '1.3.0', attemptId: 'att-2' }),
      (error: unknown) => error instanceof HelmxError && error.code === 'node_upgrade_not_supported' && error.status === 501,
    )
    assert.equal(legacy.sentFrames(), framesBefore, 'undeclared capability must be rejected before any RPC frame is sent')

    // Declared but missing (in-process): birpc's explicit not-found error is classified as 501 with the cause attached.
    await assert.rejects(
      () => fabric.control.requestUpgrade('declared-missing', { targetVersion: '1.3.0', attemptId: 'att-3' }),
      (error: unknown) =>
        error instanceof HelmxError &&
        error.code === 'node_upgrade_not_supported' &&
        error.status === 501 &&
        String((error.details as { cause?: string }).cause).includes('[birpc] function "nodeUpgrade" not found'),
    )
    // Declared but missing over the JSON wire: the error text is lost, so it is NOT reclassified as 501 — it surfaces
    // as an unknown rejection for the kernel to map (honest failure, never a silent capability downgrade).
    await assert.rejects(
      () => fabric.control.checkUpgrade('declared-missing-json', {}),
      (error: unknown) => !(error instanceof HelmxError),
    )

    // Online node that disconnects: offline 409 / undefined, never a stale rpc.
    capableSocket.close()
    await delay(20)
    assert.equal(fabric.control.get('meta-node'), undefined, 'closed socket evicts the node')
    await assert.rejects(
      () => fabric.control.checkUpgrade('meta-node', {}),
      (error: unknown) => error instanceof HelmxError && error.code === 'node_offline' && error.status === 409,
    )
    assert.equal(fabric.control.get('ghost'), undefined)
  } finally {
    await fabric.dispose()
  }
})

test('local tunnel: dispose closes active and in-flight connections and rejects new tunnels once closed', async (t) => {
  const sockets = new Set<net.Socket>()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('error', () => undefined)
    socket.once('close', () => sockets.delete(socket))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = (server.address() as net.AddressInfo).port
  t.onTestFinished(async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  const fabric = createEnvFabric({})
  const duplex = await fabric.execution.openTunnel('local', { port })
  const closed = once(duplex, 'close')
  await fabric.dispose()
  await closed
  assert.equal(duplex.destroyed, true)
  await assert.rejects(fabric.execution.openTunnel('local', { port }), { code: 'node_offline' })

  const openingFabric = createEnvFabric({})
  const opening = openingFabric.execution.openTunnel('local', { port })
  const rejected = assert.rejects(opening, { code: 'aborted' })
  await openingFabric.dispose()
  await rejected
})
