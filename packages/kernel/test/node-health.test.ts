import { test } from 'vitest'
import assert from 'node:assert/strict'
import http from 'node:http'
import os from 'node:os'
import { mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { WebSocket } from 'ws'
import { createBirpc } from 'birpc'
import { HelmxError, type NodeHealthSnapshot, type NodeHeartbeatInput, type NodeRegisterInput, type NodeRegisterResult } from '@helmx/protocol'
import { createEnvFabric, NodeRegistry, sanitizeNodeHealth, attachNodeWsGateway, tokenAuthenticator, type HubConnectionLocal } from '@helmx/envfabric'
import { createPlatform, NodeTokenService, type NodeTokenConfigPort } from '@helmx/platform'
import { NodeManager } from '../src/runtime/node-manager.js'
import { SecretStash } from '../src/services/index.js'
import { JsonConfigFile } from '@helmx/env-io'
import { startHub } from '@helmx/hub-http'
import { cleanupDir, deferred, sleep as delay, useTempDir } from './helpers.js'
import { openTestRuntime } from './helpers/runtime-fixture.js'
import { testRegistryOf } from '@helmx/envfabric/testing'

type WsLike = import('ws').WebSocket

class RegistrySocket {
  readonly #listeners = new Map<string, Set<() => void>>()
  OPEN = 1
  CLOSED = 3
  readyState = 1
  on(event: string, listener: () => void): void {
    let set = this.#listeners.get(event)
    if (!set) this.#listeners.set(event, (set = new Set()))
    set.add(listener)
  }
  once(event: string, listener: () => void): void {
    const wrapped = () => { this.#listeners.get(event)?.delete(wrapped); listener() }
    this.on(event, wrapped)
  }
  emit(event: string): void { for (const fn of [...(this.#listeners.get(event) ?? [])]) fn() }
  close(): void { this.readyState = 3; this.emit('close') }
}

const validHealth = (): NodeHealthSnapshot => ({
  collectedAt: Date.now(), uptimeSec: 1234, loadAvg: [0.5, 0.25, 0.125],
  memFreeBytes: 1024, memTotalBytes: 4096, diskFreeBytes: 2048, diskTotalBytes: 8192,
})

async function registerFake(registry: NodeRegistry, nodeId: string, health?: unknown) {
  const socket = new RegistrySocket()
  const result = await registry.register(
    socket as unknown as WsLike,
    { nodeId, token: `${nodeId}:secret`, hostname: 'probe', platform: 'test', ...(health !== undefined ? { health: health as NodeHealthSnapshot } : {}) },
    () => ({ $close() {} }) as never,
  )
  return { socket, accepted: result.accepted }
}

async function connectNode(url: string, nodeId: string, token = `${nodeId}:secret`) {
  const ws = new WebSocket(`${url}/ws/node?nodeId=${encodeURIComponent(nodeId)}`)
  await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject) })
  const rpc = createBirpc<
    { register(input: NodeRegisterInput): Promise<NodeRegisterResult>; heartbeat(nodeId: string, input?: NodeHeartbeatInput): Promise<boolean> },
    HubConnectionLocal
  >(
    { onEnvExecOutput: () => undefined },
    {
      post: (data) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data)) },
      on: (cb) => {
        ws.on('message', (raw) => {
          try { cb(JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw as ArrayBuffer).toString('utf8')) as never) } catch { /* ignore */ }
        })
      },
      serialize: (d) => d,
      deserialize: (d) => d as never,
      timeout: 10_000,
    },
  )
  return {
    ws,
    register: (health?: unknown) => rpc.register({
      nodeId, token, hostname: 'health-probe', platform: process.platform,
      ...(health !== undefined ? { health: health as NodeHealthSnapshot } : {}),
    }),
    heartbeat: (input?: NodeHeartbeatInput) => rpc.heartbeat(nodeId, input),
    close: () => { try { rpc.$close() } catch { /* noop */ } try { ws.close() } catch { /* noop */ } },
  }
}

async function listNodesViaApi(hubUrl: string, token: string): Promise<Array<Record<string, unknown>>> {
  const res = await fetch(`${hubUrl}/api/nodes`, { headers: { authorization: `Bearer ${token}` } })
  assert.equal(res.status, 200)
  return (await res.json()) as Array<Record<string, unknown>>
}

function assertCompleteHealth(health: unknown): void {
  assert.ok(health !== null && typeof health === 'object')
  const h = health as Record<string, unknown>
  assert.ok(Number.isFinite(h['collectedAt']))
  for (const key of ['uptimeSec', 'memFreeBytes', 'memTotalBytes', 'diskFreeBytes', 'diskTotalBytes']) {
    assert.ok(typeof h[key] === 'number' && Number.isFinite(h[key]) && (h[key] as number) >= 0, key)
  }
  assert.ok(Array.isArray(h['loadAvg']) && h['loadAvg'].length === 3 && h['loadAvg'].every((v) => typeof v === 'number' && Number.isFinite(v)))
}

function makeNodeManagerFixture(dir: string, opts: { authenticate?: Parameters<typeof createEnvFabric>[0]['authenticate']; heartbeatTimeoutMs?: number } = {}) {
  const configFile = new JsonConfigFile(join(dir, 'config.json'))
  const configPort: NodeTokenConfigPort = {
    get: () => configFile.get(),
    updateBy: (mutate, options) => configFile.updateBy(mutate, options),
  }
  const stash = new SecretStash()
  const nodeCredentials = new NodeTokenService(configPort, { addRedaction: (s) => stash.addRedaction(s) })
  const published: Array<{ type: string; payload: unknown }> = []
  const envFabric = createEnvFabric({
    authenticate: opts.authenticate ?? (() => true),
    ...(opts.heartbeatTimeoutMs !== undefined ? { heartbeatTimeoutMs: opts.heartbeatTimeoutMs } : {}),
  })
  const nodes = new NodeManager({
    dataDir: dir,
    envFabric: envFabric.execution,
    nodeControl: envFabric.control,
    nodeCredentials,
    toolDeps: { envFabric: envFabric.execution, dataDir: dir, defaultCwd: dir, hubUrl: 'http://127.0.0.1:3202', redact: (t) => stash.redact(t), artifacts: {} as never },
    events: { publish: (type, payload) => { published.push({ type, payload }) } },
    nodeUpgradeTimeoutMs: 10_000,
    convOf: () => ({ cwd: dir }),
  })
  nodes.bindEvents()
  return {
    configFile, configPort, stash, nodeCredentials, published, envFabric, nodes,
    dispose: async () => { await nodes.dispose(); await envFabric.dispose() },
  }
}

test('sanitizeNodeHealth: preserves valid fields, strips extras, drops invalid required, omits invalid optional disk', () => {
  const raw = { ...validHealth(), extraField: 'dirty' }
  const clean = sanitizeNodeHealth(raw)
  assert.deepEqual(clean, {
    collectedAt: raw.collectedAt, uptimeSec: 1234, loadAvg: [0.5, 0.25, 0.125],
    memFreeBytes: 1024, memTotalBytes: 4096, diskFreeBytes: 2048, diskTotalBytes: 8192,
  })
  assert.equal(clean !== undefined && 'extraField' in clean, false)

  const badPayloads: unknown[] = [
    undefined, null, 'string', 42, [], {},
    { ...validHealth(), collectedAt: -1 }, { ...validHealth(), collectedAt: Number.NaN },
    { ...validHealth(), collectedAt: Number.POSITIVE_INFINITY }, { ...validHealth(), collectedAt: '123' },
    { ...validHealth(), uptimeSec: -5 }, { ...validHealth(), uptimeSec: Number.NaN },
    { ...validHealth(), loadAvg: [0.1, 0.2] }, { ...validHealth(), loadAvg: [0.1, 0.2, 0.3, 0.4] },
    { ...validHealth(), loadAvg: [0.1, 'x', 0.3] }, { ...validHealth(), loadAvg: [0.1, Number.NaN, 0.3] },
    { ...validHealth(), loadAvg: 'not-array' },
    { ...validHealth(), memFreeBytes: -1 }, { ...validHealth(), memFreeBytes: Number.NaN },
    { ...validHealth(), memTotalBytes: -1 }, { ...validHealth(), memTotalBytes: Number.POSITIVE_INFINITY },
  ]
  for (const payload of badPayloads) assert.equal(sanitizeNodeHealth(payload), undefined)

  const noDisk = sanitizeNodeHealth({ ...validHealth(), diskFreeBytes: undefined })
  assert.ok(noDisk && !('diskFreeBytes' in noDisk) && noDisk.diskTotalBytes === 8192)
  const badDisk = sanitizeNodeHealth({ ...validHealth(), diskFreeBytes: -100, diskTotalBytes: 'lots' })
  assert.ok(badDisk && !('diskFreeBytes' in badDisk) && !('diskTotalBytes' in badDisk) && badDisk.memTotalBytes === 4096)
})

test('NodeRegistry: register filtering, noteHeartbeat refresh/keep-alive/invalid-preserve, and forged heartbeat tamper guard', async () => {
  const registry = new NodeRegistry({ authenticate: () => true })
  try {
    const good = validHealth()
    assert.equal((await registerFake(registry, 'node-good', good)).accepted, true)
    assert.deepEqual(registry.get('node-good')?.health, good)
    assert.equal((await registerFake(registry, 'node-bad', { ...validHealth(), loadAvg: [1, 2], memTotalBytes: -1 })).accepted, true)
    assert.equal(registry.get('node-bad')?.health, undefined)
    assert.equal((await registerFake(registry, 'node-none')).accepted, true)
    assert.equal('health' in (registry.get('node-none') ?? {}), false)

    const first = validHealth()
    const { socket } = await registerFake(registry, 'hb-node', first)
    const connBefore = registry.get('hb-node')!
    await delay(5)
    assert.ok(registry.get('hb-node')!.lastSeenAt >= connBefore.lastSeenAt)

    const second = { ...validHealth(), uptimeSec: 999_999, collectedAt: Date.now() }
    assert.equal(registry.noteHeartbeat('hb-node', socket as unknown as WsLike, { health: second }), true)
    assert.equal(registry.get('hb-node')!.health!.uptimeSec, 999_999)
    assert.ok(registry.get('hb-node')!.health!.collectedAt >= first.collectedAt)

    const keep = registry.get('hb-node')!.health
    assert.equal(registry.noteHeartbeat('hb-node', socket as unknown as WsLike), true)
    assert.deepEqual(registry.get('hb-node')!.health, keep)
    assert.equal(registry.noteHeartbeat('hb-node', socket as unknown as WsLike, { health: { ...validHealth(), memFreeBytes: Number.NaN } as never }), true)
    assert.deepEqual(registry.get('hb-node')!.health, keep)

    // Forged heartbeats rejected
    const victim = validHealth()
    const a = await registerFake(registry, 'victim-node', victim)
    const b = await registerFake(registry, 'attacker-node')
    const stranger = new RegistrySocket()
    assert.equal(registry.noteHeartbeat('victim-node', b.socket as unknown as WsLike, { health: { ...validHealth(), uptimeSec: 666 } }), false)
    assert.equal(registry.noteHeartbeat('victim-node', stranger as unknown as WsLike, { health: validHealth() }), false)
    assert.equal(registry.noteHeartbeat('ghost', a.socket as unknown as WsLike, { health: validHealth() }), false)
    assert.deepEqual(registry.get('victim-node')?.health, victim)
  } finally {
    await registry.close()
  }
})

test('/ws/node gateway & GET /api/nodes: register/heartbeat health pipeline, host OS metrics, BYOM live refresh, and offline clearing', async (t) => {
  // 1. Standalone /ws/node gateway pipeline
  const registry = new NodeRegistry({ authenticate: () => true })
  const server = http.createServer((_req, res) => { res.writeHead(404); res.end() })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  const gateway = attachNodeWsGateway(server, { registry })
  try {
    const node = await connectNode(`ws://127.0.0.1:${port}`, 'ws-health-node')
    assert.equal((await node.register({ ...validHealth(), uptimeSec: 100 })).ok, true)
    assert.equal(registry.get('ws-health-node')?.health?.uptimeSec, 100)
    assertCompleteHealth(registry.get('ws-health-node')?.health)
    assert.equal(await node.heartbeat({ health: { ...validHealth(), uptimeSec: 200 } }), true)
    assert.equal(registry.get('ws-health-node')?.health?.uptimeSec, 200)
    assert.equal(await node.heartbeat(), true)
    assert.equal(registry.get('ws-health-node')?.health?.uptimeSec, 200)
    assert.equal(await node.heartbeat({ health: { ...validHealth(), loadAvg: [9] } as never }), true)
    assert.equal(registry.get('ws-health-node')?.health?.uptimeSec, 200)
    node.close()
  } finally {
    await gateway.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  // 2. Full Hub GET /api/nodes
  const kernel = await openTestRuntime(t, { prefix: 'helmx-node-health-', platform: createPlatform })
  const hub = await startHub({ kernel: kernel as never, port: 0 })
  t.onTestFinished(() => hub.close().catch(() => undefined))
  const { token } = (await (await fetch(`${hub.url}/api/auth/setup`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'node-health-test-pass' }),
  })).json()) as { token: string }

  const loadBefore = os.loadavg()
  const initial = await listNodesViaApi(hub.url, token)
  const loadAfter = os.loadavg()
  assert.equal(initial.length, 1)
  assert.equal(initial[0]!['id'], 'local')
  const localHealth = initial[0]!['health'] as Record<string, unknown>
  assertCompleteHealth(localHealth)
  assert.ok(Math.abs((localHealth['uptimeSec'] as number) - os.uptime()) < 60)
  assert.ok(Math.abs((localHealth['memTotalBytes'] as number) - os.totalmem()) < 1024 * 1024)
  const localLoad = localHealth['loadAvg'] as number[]
  assert.ok(localLoad.every((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0))
  assert.ok(
    localLoad.every((v, i) => v === loadBefore[i]) ||
    localLoad.every((v, i) => v === loadAfter[i]) ||
    localLoad.every((v, i) => Math.min(Math.abs(v - loadBefore[i]!), Math.abs(v - loadAfter[i]!)) <= Math.max(2, Math.max(loadBefore[i]!, loadAfter[i]!) * 0.5)),
  )

  const issue = await fetch(`${hub.url}/api/nodes/issue`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ nodeId: 'health-byom' }),
  })
  assert.equal(issue.status, 201)
  const { token: nodeToken } = (await issue.json()) as { token: string }
  const byomNode = await connectNode(hub.url.replace(/^http/, 'ws'), 'health-byom', nodeToken)
  assert.equal((await byomNode.register(validHealth())).ok, true)

  const byom = (await listNodesViaApi(hub.url, token)).find((n) => n['id'] === 'health-byom')!
  assert.equal(byom['online'], true)
  assertCompleteHealth(byom['health'])
  assert.equal((byom['health'] as { uptimeSec: number }).uptimeSec, 1234)

  assert.equal(await byomNode.heartbeat({ health: { ...validHealth(), uptimeSec: 4321 } }), true)
  const refreshed = (await listNodesViaApi(hub.url, token)).find((n) => n['id'] === 'health-byom')!
  assert.equal((refreshed['health'] as { uptimeSec: number }).uptimeSec, 4321)

  byomNode.close()
  await delay(300)
  const offline = (await listNodesViaApi(hub.url, token)).find((n) => n['id'] === 'health-byom')!
  assert.equal(offline['online'], false)
  assert.equal(offline['health'], undefined)
})

test('NodeManager: token persistence atomicity, concurrent serialization, fail-closed auth/rotation/redaction, and health events/TTL', async (t) => {
  const rootDir = await useTempDir(t, 'helmx-node-health-nm-')

  // 1. Persistence atomicity & concurrent serialization
  const d1 = await mkdtemp(join(rootDir, 'atomic-'))
  const f1 = makeNodeManagerFixture(d1)
  const removedIds: string[] = []
  const connTransitions: Array<{ nodeId: string; online: boolean }> = []
  f1.nodes.onNodeRemoved((id) => removedIds.push(id))
  f1.nodes.onNodeConnectionChanged((nodeId, online) => connTransitions.push({ nodeId, online }))
  const origUpdate = f1.configPort.updateBy
  let failNextUpdate: Error | undefined
  f1.configPort.updateBy = async (mutate, options) => {
    if (failNextUpdate) { const err = failNextUpdate; failNextUpdate = undefined; throw err }
    return origUpdate(mutate, options)
  }
  try {
    failNextUpdate = new Error('disk full on new issue')
    await assert.rejects(() => f1.nodes.issueNodeToken('fail-new'), /disk full on new issue/)
    assert.equal(f1.nodes.hasNode('fail-new'), false)
    assert.equal(f1.nodes.nodeDigestOf('fail-new'), undefined)
    assert.equal(f1.published.length, 0)

    const issued = await f1.nodes.issueNodeToken('rotate-target')
    const originalDigest = f1.nodes.nodeDigestOf('rotate-target')
    assert.ok(originalDigest)
    assert.equal((await registerFake(testRegistryOf(f1.envFabric), 'rotate-target', validHealth())).accepted, true)
    f1.published.length = 0
    connTransitions.length = 0

    failNextUpdate = new Error('disk full on rotate')
    await assert.rejects(() => f1.nodes.issueNodeToken('rotate-target'), /disk full on rotate/)
    assert.equal(f1.nodes.nodeDigestOf('rotate-target'), originalDigest)
    assert.equal(f1.stash.redact(`leak ${issued.token}`), 'leak [REDACTED]')
    assert.equal(f1.envFabric.execution.isOnline('rotate-target'), true)
    assert.equal(f1.published.length, 0)
    assert.equal(connTransitions.length, 0)

    failNextUpdate = new Error('disk full on remove')
    await assert.rejects(() => f1.nodes.removeNode('rotate-target'), /disk full on remove/)
    assert.equal(f1.nodes.hasNode('rotate-target'), true)
    assert.equal(removedIds.length, 0)
    assert.equal(f1.envFabric.execution.isOnline('rotate-target'), true)
    assert.equal(f1.published.length, 0)

    await f1.nodes.removeNode('rotate-target')
    assert.equal(f1.nodes.hasNode('rotate-target'), false)
    assert.deepEqual(removedIds, ['rotate-target'])
    assert.equal(f1.envFabric.execution.isOnline('rotate-target'), false)
    assert.equal((f1.published[0]!.payload as { removed?: boolean }).removed, true)
    assert.equal('rotate-target' in ((await f1.configFile.get())['nodes'] as Record<string, string>), false)
    await assert.rejects(() => f1.nodes.removeNode('rotate-target'), (e: unknown) => e instanceof HelmxError && e.code === 'not_found' && e.status === 404)

    const entered = deferred<void>()
    const release = deferred<void>()
    let writeCount = 0
    f1.configPort.updateBy = async (mutate, options) => {
      if (++writeCount === 1) { entered.resolve(); await release.promise }
      return origUpdate(mutate, options)
    }
    const pA = f1.nodes.issueNodeToken('conc-a')
    await entered.promise
    const pB = f1.nodes.issueNodeToken('conc-b')
    assert.equal(writeCount, 1)
    release.resolve()
    await Promise.all([pA, pB])
    const persisted = (await f1.configFile.get())['nodes'] as Record<string, string>
    assert.equal(persisted['conc-a'], f1.nodes.nodeDigestOf('conc-a'))
    assert.equal(persisted['conc-b'], f1.nodes.nodeDigestOf('conc-b'))
  } finally {
    f1.configPort.updateBy = origUpdate
    await f1.dispose()
    await cleanupDir(d1).catch(() => undefined)
  }

  // 2. Fail-closed registry auth, rotation revocation, plaintext redaction release
  const d2 = await mkdtemp(join(rootDir, 'auth-'))
  const stash2 = new SecretStash()
  const creds2 = new NodeTokenService(new JsonConfigFile(join(d2, 'config.json')), { addRedaction: (s) => stash2.addRedaction(s) })
  const fabric2 = createEnvFabric({ authenticate: tokenAuthenticator((id) => creds2.digestOf(id)), heartbeatTimeoutMs: 60_000 })
  const nodes2 = new NodeManager({
    dataDir: d2, envFabric: fabric2.execution, nodeControl: fabric2.control, nodeCredentials: creds2,
    toolDeps: {} as never, events: { publish() {} }, nodeUpgradeTimeoutMs: 10_000, convOf: () => ({ cwd: d2 }),
  })
  nodes2.bindEvents()
  const regWith = (token: string) => testRegistryOf(fabric2).register(
    new RegistrySocket() as unknown as WsLike, { nodeId: 'gpu-box', token, hostname: 'probe', platform: 'test' }, () => ({ $close() {} }) as never,
  )
  try {
    assert.deepEqual(await regWith('gpu-box:secret'), { accepted: false, reason: 'invalid token' })
    const issued = await nodes2.issueNodeToken('gpu-box')
    assert.deepEqual(await regWith('gpu-box:' + 'x'.repeat(32)), { accepted: false, reason: 'invalid token' })
    assert.equal((await regWith(issued.token)).accepted, true)
    assert.equal(fabric2.execution.isOnline('gpu-box'), true)

    const rotated = await nodes2.issueNodeToken('gpu-box')
    assert.equal(fabric2.execution.isOnline('gpu-box'), false)
    assert.deepEqual(await regWith(issued.token), { accepted: false, reason: 'invalid token' })
    assert.equal((await regWith(rotated.token)).accepted, true)
    assert.equal(stash2.redact(`leak ${rotated.token}`), 'leak [REDACTED]')
    assert.equal(stash2.redact(`leak ${rotated.token.slice('gpu-box:'.length)}`), 'leak [REDACTED]')
    assert.equal(stash2.redact(`leak ${issued.token}`), `leak ${issued.token}`)

    await nodes2.removeNode('gpu-box')
    assert.deepEqual(await regWith(rotated.token), { accepted: false, reason: 'invalid token' })
    assert.equal(stash2.redact(`leak ${rotated.token}`), `leak ${rotated.token}`)
  } finally {
    await nodes2.dispose()
    await fabric2.dispose()
    await cleanupDir(d2).catch(() => undefined)
  }

  // 3. Health change event & stale health TTL expiry
  const d3 = await mkdtemp(join(rootDir, 'ttl-'))
  const f3 = makeNodeManagerFixture(d3, { heartbeatTimeoutMs: 300 })
  const t3: Array<{ nodeId: string; online: boolean }> = []
  f3.nodes.onNodeConnectionChanged((nodeId, online) => t3.push({ nodeId, online }))
  try {
    await f3.nodes.issueNodeToken('health-ev')
    const initH: NodeHealthSnapshot = { ...validHealth(), uptimeSec: 100 }
    const reg = await registerFake(testRegistryOf(f3.envFabric), 'health-ev', initH)
    assert.equal(reg.accepted, true)
    f3.published.length = 0
    t3.length = 0

    testRegistryOf(f3.envFabric).noteHeartbeat('health-ev', reg.socket as unknown as WsLike, { health: initH })
    assert.equal(f3.published.length, 0)
    assert.equal(t3.length, 0)

    testRegistryOf(f3.envFabric).noteHeartbeat('health-ev', reg.socket as unknown as WsLike, { health: { ...initH, uptimeSec: 250 } })
    assert.equal(t3.length, 0)
    assert.equal((f3.published[0]!.payload as { node?: { health?: { uptimeSec?: number } } }).node?.health?.uptimeSec, 250)

    await delay(180)
    assert.equal(testRegistryOf(f3.envFabric).noteHeartbeat('health-ev', reg.socket as unknown as WsLike), true)
    await delay(180)
    assert.equal(testRegistryOf(f3.envFabric).noteHeartbeat('health-ev', reg.socket as unknown as WsLike), true)
    assert.equal(t3.length, 0)
    assert.ok(f3.envFabric.control.get('health-ev'))
    assert.equal(f3.envFabric.control.get('health-ev')!.health, undefined)
  } finally {
    await f3.dispose()
    await cleanupDir(d3).catch(() => undefined)
  }
})
