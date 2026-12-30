import assert from 'node:assert/strict'
import net from 'node:net'
import { join } from 'node:path'
import { atomicWriteFileSync } from '@helmx/env-io'
import { ResourceAccessService, type ResourceAccessPolicy } from '@helmx/platform'
import { PassThrough } from 'node:stream'
import { test } from 'vitest'
import { HELMX_SEARCH_CAPABILITY_ID, HelmxError, conversationResource, parseSkillFrontmatter, type PluginSearchProvider, type PluginSkillAsset } from '@helmx/protocol'
import { PluginHost } from '@helmx/kernel'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { createPluginHostBackendFixture } from '@helmx/kernel/testing'
import {
  PORT_FORWARD_ACTIVITY_DOC, PORT_FORWARD_PLUGIN_ID, PORT_FORWARD_RULES_DOC, PORT_FORWARD_RUNTIME_DOC,
  PORT_FORWARD_SKILL_ID, RESERVED_HUB_PORTS, createPortForwardPlugin, type PortForwardActivityDoc, type PortForwardViewItem, type PortForwardRuntimeDoc,
} from '../src/port-forward.js'
import { assertListenHostAllowed, assertNoListenConflict, listenEndpointsConflict, normalizeHost, normalizePort } from '../src/port-forward/validation.js'
import { parseRulesDoc } from '../src/port-forward/client/models.ts'
import { MemoryConfigStore, MemoryDocStore, assertNoUnhandledRejection, assertRejectsCode, cleanupDir, deferred, makeConversationSummary, makeTempDir, waitFor } from './helpers/plugin-test-env.js'

// 同时持有再一起关闭：内核会在监听套接字关闭后立刻复用同一临时端口，逐个预约可能拿到相同端口
const reserveFreePorts = async (count: number): Promise<number[]> => {
  const servers = Array.from({ length: count }, () => net.createServer())
  await Promise.all(servers.map((srv) => new Promise<void>((res, rej) => srv.once('error', rej).listen(0, '127.0.0.1', () => res()))))
  const ports = servers.map((srv) => (srv.address() as net.AddressInfo).port)
  await Promise.all(servers.map((srv) => new Promise<void>((res, rej) => srv.close((e) => (e ? rej(e) : res())))))
  return ports
}
const reserveFreePort = async (): Promise<number> => (await reserveFreePorts(1))[0]!

const startEchoServer = (): Promise<{ port: number; close: () => Promise<void> }> => new Promise((res, rej) => {
  const sockets = new Set<net.Socket>()
  const srv = net.createServer((s) => { sockets.add(s); s.once('close', () => sockets.delete(s)); s.pipe(s) }).once('error', rej)
  srv.listen(0, '127.0.0.1', () => res({
    port: (srv.address() as net.AddressInfo).port,
    close: () => new Promise<void>((done) => { for (const s of sockets) s.destroy(); srv.close(() => done()) }),
  }))
})

const tcpRoundTrip = (port: number, payload: string): Promise<string> => new Promise((res, rej) => {
  const c = net.connect(port, '127.0.0.1').once('error', rej)
  const chunks: Buffer[] = []
  c.once('connect', () => c.write(payload))
  c.on('data', (chunk) => {
    chunks.push(chunk)
    const s = Buffer.concat(chunks).toString('utf8')
    if (s.length >= payload.length) { c.end(); res(s) }
  })
})

const openTcpHold = (port: number): Promise<{ close: () => Promise<void>; waitClosed: Promise<void> }> => new Promise((res, rej) => {
  const c = net.connect(port, '127.0.0.1'), closed = deferred<void>()
  c.once('error', (e) => { closed.resolve(); rej(e) })
  c.once('close', () => closed.resolve())
  c.once('connect', () => res({
    waitClosed: closed.promise,
    close: () => new Promise<void>((done) => { if (c.destroyed) return done(); c.once('close', () => done()); c.destroy() }),
  }))
})

async function openPortForwardHost(opts: {
  hubPort?: number
  initialConfig?: Record<string, unknown>
  onlineNodes?: Set<string>
  onOpenTunnel?: (nodeId: string, target: { host?: string; port: number }, signal?: AbortSignal) => Promise<net.Socket | PassThrough>
} = {}) {
  const dataDir = await makeTempDir('helmx-pf-test-')
  const docs = new MemoryDocStore(), config = new MemoryConfigStore(opts.initialConfig)
  const onlineNodes = opts.onlineNodes ?? new Set(['local'])
  const base = createPluginHostBackendFixture()
  const ensuredSkills: PluginSkillAsset[] = [], emittedEvents: Array<{ type: string; payload: unknown }> = []
  const host = new PluginHost({
    buildProvider: createPluginBuildProvider(), dataDir, docs, config,
    host: {
      ...base, resourceAccess: new ResourceAccessService(dataDir),
      getConversation: id => makeConversationSummary({ id }),
      skills: { ...base.skills, ensureSkill: async (a) => { ensuredSkills.push(structuredClone(a)) } },
      emitEvent: (type: string, payload: unknown) => { emittedEvents.push({ type, payload }) },
      onEvent: () => () => {},
      redact: (t) => t.replace(/secret_token_123/g, '[REDACTED]'),
      nodeIpc: {
        isOnline: (n) => onlineNodes.has(n),
        listNodes: () => [{ id: 'local', kind: 'local', online: true, hubAccess: {
          listenHost: '127.0.0.1', listenPort: opts.hubPort ?? 3202, loopbackOnly: true, wildcard: false, endpoints: [],
        } }],
      },
      openTunnel: async (nodeId, target, signal) => {
        if (opts.onOpenTunnel) return opts.onOpenTunnel(nodeId, target, signal)
        if (!onlineNodes.has(nodeId)) throw new HelmxError('node_offline', `node ${nodeId} is offline`, 409, { nodeId })
        if (signal?.aborted) throw new HelmxError('aborted', 'tunnel aborted', 499)
        return new Promise<net.Socket>((res, rej) => {
          const sock = net.connect(target.port, target.host ?? '127.0.0.1')
          const onAbort = () => { sock.destroy(); rej(new HelmxError('aborted', 'tunnel aborted', 499)) }
          signal?.addEventListener('abort', onAbort, { once: true })
          sock.once('error', (e) => { signal?.removeEventListener('abort', onAbort); rej(new HelmxError('node_tunnel_connect_failed', e.message, 502)) })
          sock.once('connect', () => { signal?.removeEventListener('abort', onAbort); res(sock) })
        })
      },
    },
  })
  const invoke = <T = unknown>(action: string, input: Record<string, unknown> = {}) => host.invokeAction(PORT_FORWARD_PLUGIN_ID, action, input) as Promise<T>
  const runtimeById = () => host.withInvocation({ surface: 'http' }, undefined, () =>
    (host.getPublicDoc(PORT_FORWARD_PLUGIN_ID, PORT_FORWARD_RUNTIME_DOC).value as PortForwardRuntimeDoc).byId)
  const create = (input: Record<string, unknown>) => invoke<{ item: PortForwardViewItem }>('create', input)
  const list = () => invoke<{ items: PortForwardViewItem[]; allowPublicBind: boolean }>('list')
  const roundTrip = async (port: number, id: string, payload: string) => {
    assert.equal(await tcpRoundTrip(port, payload), payload)
    await waitFor(() => {
      const entry = runtimeById()[id]
      return entry?.activeConnections === 0 && entry.totalConnections >= 1
    }, { timeoutMs: 5_000 })
  }
  return {
    host, docs, ensuredSkills, emittedEvents, invoke, runtimeById, dataDir, create, list, roundTrip,
    async start() { await host.register(createPortForwardPlugin(), { enabled: true }); await host.start(); await host.reconcile() },
    async close() { await host.dispose().catch(() => {}); await cleanupDir(dataDir) },
  }
}

test('validation, reserved Hub ports, conflict matrix, and client model guards', () => {
  assert.equal(normalizePort(8080, 'listenPort'), 8080)
  assert.equal(normalizePort(3000, 'targetPort'), 3000)
  for (const bad of [0, 65536, 3201, 3202]) assert.throws(() => normalizePort(bad, 'listenPort'), (e: unknown) => e instanceof HelmxError && e.code === 'validation_error')
  assert.ok(RESERVED_HUB_PORTS.has(3201) && RESERVED_HUB_PORTS.has(3202))
  assert.deepEqual(parseRulesDoc({ items: [null, { id: '' }] }), [])

  assert.deepEqual([normalizeHost(' [::1] ', 'listenHost'), normalizeHost(undefined, 'listenHost')], ['::1', '127.0.0.1'])
  for (const bad of ['127.0.0.1:8080', '*']) assert.throws(() => normalizeHost(bad, 'listenHost'), (e: unknown) => e instanceof HelmxError && e.code === 'validation_error')
  for (const h of ['127.0.0.1', '::1', 'localhost']) assertListenHostAllowed(h, false)
  assert.throws(() => assertListenHostAllowed('0.0.0.0', false), (e: unknown) => e instanceof HelmxError && e.code === 'public_bind_disabled' && e.status === 403)
  assertListenHostAllowed('0.0.0.0', true); assertListenHostAllowed('::', true)

  for (const [a, b, exp] of [
    [{ listenHost: '0.0.0.0', listenPort: 9000 }, { listenHost: '127.0.0.1', listenPort: 9000 }, true],
    [{ listenHost: '::', listenPort: 9000 }, { listenHost: '127.0.0.1', listenPort: 9000 }, true],
    [{ listenHost: 'localhost', listenPort: 9000 }, { listenHost: '127.0.0.1', listenPort: 9000 }, true],
    [{ listenHost: '127.0.0.1', listenPort: 9000 }, { listenHost: '::1', listenPort: 9000 }, false],
    [{ listenHost: '127.0.0.1', listenPort: 9000 }, { listenHost: '127.0.0.1', listenPort: 9001 }, false],
  ] as const) assert.equal(listenEndpointsConflict(a, b), exp)

  assert.throws(
    () => assertNoListenConflict({ listenHost: '0.0.0.0', listenPort: 9100 }, [{ id: 'r1', name: 'existing', nodeId: 'local', listenHost: '127.0.0.1', listenPort: 9100, targetHost: '127.0.0.1', targetPort: 9200, enabled: true, createdAt: 1, updatedAt: 1 }]),
    (e: unknown) => e instanceof HelmxError && e.code === 'port_forward_conflict' && e.status === 409,
  )
})

test('forwarding, durable vs transient docs, allowPublicBind policy, and managed skill bootstrap', async () => {
  const echo = await startEchoServer(), ports = await reserveFreePorts(2), listenPort = ports[0]!, pubPort = ports[1]!
  const env = await openPortForwardHost()
  try {
    await env.start()
    const skill = env.ensuredSkills.find((s) => s.id === PORT_FORWARD_SKILL_ID)
    assert.ok(skill)
    const fm = parseSkillFrontmatter(skill.skillMd)
    assert.deepEqual([fm.name, fm.managedByPlugin, fm.description.length > 0], [PORT_FORWARD_SKILL_ID, PORT_FORWARD_PLUGIN_ID, true])
    for (const act of ['list', 'create', 'update', 'delete', 'start', 'stop', 'stop_all', 'pause_runtime']) {
      assert.ok(skill.skillMd.includes(`${PORT_FORWARD_PLUGIN_ID}.${act}`))
    }

    const created = await env.create({ name: 'echo-svc', nodeId: 'local', listenPort, targetPort: echo.port })
    assert.deepEqual([created.item.enabled, created.item.listenerState], [true, 'listening'])
    assert.ok(env.docs.flushCount >= 1)
    assert.deepEqual([env.docs.has(`${PORT_FORWARD_PLUGIN_ID}:bindings`), env.docs.has(`${PORT_FORWARD_PLUGIN_ID}:${PORT_FORWARD_RUNTIME_DOC}`)], [true, false])
    assert.equal(env.runtimeById()[created.item.id]?.listenerState, 'listening')

    await env.roundTrip(listenPort, created.item.id, 'hello-helmx-tunnel')
    const listed = await env.list()
    assert.deepEqual([listed.allowPublicBind, listed.items.length, listed.items[0]?.nodeOnline, (listed.items[0]?.totalConnections ?? 0) >= 1], [false, 1, true, true])

    await assertRejectsCode(() => env.invoke('create', { nodeId: 'local', listenHost: '0.0.0.0', listenPort: pubPort, targetPort: echo.port }), 'public_bind_disabled', 403)
    await env.host.setConfig(PORT_FORWARD_PLUGIN_ID, { allowPublicBind: true })
    const pub = await env.create({ nodeId: 'local', listenHost: '0.0.0.0', listenPort: pubPort, targetPort: echo.port })
    assert.deepEqual([pub.item.listenHost, pub.item.listenerState], ['0.0.0.0', 'listening'])
    await env.invoke('delete', { id: pub.item.id })
  } finally { await env.close(); await echo.close() }
})

test('error handling: EADDRINUSE rollback on create/update & offline remote node stays bound with redacted lastError', async () => {
  const occupied = await startEchoServer(), freePort = await reserveFreePort()
  const env = await openPortForwardHost({
    onlineNodes: new Set(['local']),
    onOpenTunnel: async (nodeId) => { throw new HelmxError('node_offline', `node ${nodeId} offline with secret_token_123`, 409) },
  })
  try {
    await env.start()
    await assertRejectsCode(() => env.invoke('create', { name: 'occ', nodeId: 'local', listenPort: occupied.port, targetPort: 9999 }), 'port_forward_listen_failed', 409)
    assert.equal((await env.list()).items.length, 0)
    assert.deepEqual(env.runtimeById(), {})

    const remote = await env.create({ name: 'remote-db', nodeId: 'gpu-offline', listenPort: freePort, targetPort: 5432 })
    assert.deepEqual([remote.item.listenerState, remote.item.nodeOnline], ['listening', false])
    await new Promise<void>((res) => { const c = net.connect(freePort, '127.0.0.1'); c.once('close', () => res()); c.once('error', () => res()) })
    await waitFor(() => env.runtimeById()[remote.item.id]?.lastError !== undefined, { timeoutMs: 5_000 })
    const lastErr = env.runtimeById()[remote.item.id]?.lastError ?? ''
    assert.ok(lastErr.includes('[REDACTED]') && !lastErr.includes('secret_token_123'))

    await assertRejectsCode(() => env.invoke('update', { id: remote.item.id, listenPort: occupied.port }), 'port_forward_listen_failed', 409)
    const afterUpd = await env.list()
    assert.deepEqual([afterUpd.items[0]?.listenPort, afterUpd.items[0]?.listenerState], [freePort, 'listening'])
  } finally { await env.close(); await occupied.close() }
})

test('同 ID 规则按各自 Hub 监听端口校验，关闭一个实例不影响另一个实例的 TCP 连接', async t => {
  const echo = await startEchoServer()
  t.onTestFinished(echo.close)
  const [portA, portB, hubA, hubB] = await reserveFreePorts(4) as [number, number, number, number]
  const open = async (hubPort: number, listenPort: number) => {
    const env = await openPortForwardHost({ hubPort })
    t.onTestFinished(env.close)
    const rule = {
      id: 'same', nodeId: 'local', listenHost: '127.0.0.1', listenPort, targetHost: '127.0.0.1', targetPort: echo.port,
      enabled: true, delegation: { subjects: ['user:owner'], query: false },
    }
    env.docs.set(`${PORT_FORWARD_PLUGIN_ID}:bindings`, { items: [rule, { ...rule, id: 'conflict', listenPort: hubPort }] })
    await env.start()
    assert.equal(env.runtimeById().conflict?.listenerState, 'error')
    await env.invoke('delete', { id: 'conflict' })
    return env
  }
  const a = await open(hubA, portA)
  const b = await open(hubB, portB)
  assert.notEqual(a.dataDir, b.dataDir)
  await a.roundTrip(portA, 'same', 'hub-a')
  const held = await openTcpHold(portB)
  await waitFor(() => b.runtimeById().same?.activeConnections === 1)
  await a.host.dispose()
  assert.equal(b.runtimeById().same?.activeConnections, 1)
  await held.close()
  await b.roundTrip(portB, 'same', 'hub-b')
  const rule = { nodeId: 'local', targetPort: echo.port, enabled: false }
  await b.create({ ...rule, listenPort: hubA })
  await assertRejectsCode(() => b.create({ ...rule, listenPort: hubB }), 'validation_error', 400)
})

test('governance & lifecycle: inUse/liveTasks guards, pause_runtime preserves enabled for reconcile, and stop_all', () =>
  assertNoUnhandledRejection(async () => {
    const echo = await startEchoServer(), listenPort = await reserveFreePort()
    const env = await openPortForwardHost()
    try {
      await env.start()
      const created = await env.create({ name: 'persistent', nodeId: 'local', listenPort, targetPort: echo.port })
      await assertRejectsCode(() => env.host.disable(PORT_FORWARD_PLUGIN_ID), 'plugin_in_use', 409)

      const held = await openTcpHold(listenPort)
      await waitFor(() => (env.runtimeById()[created.item.id]?.activeConnections ?? 0) === 1, { timeoutMs: 5_000 })
      await assertRejectsCode(() => env.host.disable(PORT_FORWARD_PLUGIN_ID, { force: true }), 'plugin_has_live_tasks', 409)

      const paused = await env.invoke<{ stoppedListeners: number; closedConnections: number }>('pause_runtime')
      assert.deepEqual(paused, { stoppedListeners: 1, closedConnections: 1 })
      await held.waitClosed
      assert.equal(env.docs.peek<{ items: Array<{ enabled: boolean }> }>(`${PORT_FORWARD_PLUGIN_ID}:bindings`)?.items[0]?.enabled, true)

      await env.host.disable(PORT_FORWARD_PLUGIN_ID)
      assert.equal(env.host.get(PORT_FORWARD_PLUGIN_ID)?.enabled, false)
      await env.host.enable(PORT_FORWARD_PLUGIN_ID)
      await env.host.reconcile()
      assert.equal(await tcpRoundTrip(listenPort, 'resumed-after-reconcile'), 'resumed-after-reconcile')

      assert.deepEqual(await env.invoke('stop_all'), { stopped: 1 })
      await env.host.disable(PORT_FORWARD_PLUGIN_ID)
    } finally { await env.close(); await echo.close() }
  }))

test('activity doc: projects listenerState=error only, zero broadcasts on healthy tunnel churn, redacts & clears on stop', async () => {
  const occupied = await startEchoServer(), echo = await startEchoServer(), healthyPort = await reserveFreePort()
  const env = await openPortForwardHost()
  try {
    env.docs.set(`${PORT_FORWARD_PLUGIN_ID}:bindings`, {
      items: [{ id: 'err-rule-1', delegation: { subjects: ['user:owner'], query: false }, name: 'api with secret_token_123', nodeId: 'local', listenHost: '127.0.0.1', listenPort: occupied.port, targetHost: '127.0.0.1', targetPort: echo.port, enabled: true, createdAt: 1, updatedAt: 1 }],
    })
    await env.start()

    const ui = env.host.listUi()
    assert.deepEqual((ui.find((u) => u.pluginId === PORT_FORWARD_PLUGIN_ID && u.surface === 'screen')?.spec as { activity?: unknown })?.activity, { doc: PORT_FORWARD_ACTIVITY_DOC, itemsField: 'items', itemParam: 'edit', quietNotify: false })
    assert.deepEqual((ui.find((u) => u.pluginId === PORT_FORWARD_PLUGIN_ID && u.surface === 'sidebar.item')?.spec as { badge?: unknown })?.badge, { doc: PORT_FORWARD_ACTIVITY_DOC, countField: 'errorCount', toneField: 'tone' })
    assert.equal(env.docs.has(`${PORT_FORWARD_PLUGIN_ID}:${PORT_FORWARD_ACTIVITY_DOC}`), false)

    const errAct = env.host.getPublicDoc(PORT_FORWARD_PLUGIN_ID, PORT_FORWARD_ACTIVITY_DOC).value as PortForwardActivityDoc
    assert.deepEqual([errAct.errorCount, errAct.tone, errAct.items.length], [1, 'error', 1])
    assert.partialDeepStrictEqual(errAct.items[0], { id: 'err-rule-1', statusTone: 'failed', title: 'api with [REDACTED]' })
    assert.deepEqual(errAct.items[0]?.statusLabel, { en: 'Listen failed', 'zh-CN': '监听失败' })
    assert.ok(String(errAct.items[0]?.subtitle).includes(`127.0.0.1:${occupied.port}`) && !String(errAct.items[0]?.subtitle).includes('secret_token_123'))

    await env.invoke('stop', { id: 'err-rule-1' })
    assert.deepEqual(env.host.getPublicDoc(PORT_FORWARD_PLUGIN_ID, PORT_FORWARD_ACTIVITY_DOC).value, { errorCount: 0, tone: 'neutral', items: [] })

    const countBroadcasts = () => env.emittedEvents.filter((ev) => ev.type === 'plugin.doc.updated' && (ev.payload as { doc?: { pluginId?: string; name?: string } })?.doc?.pluginId === PORT_FORWARD_PLUGIN_ID && (ev.payload as { doc?: { name?: string } })?.doc?.name === PORT_FORWARD_ACTIVITY_DOC).length
    const created = await env.create({ name: 'healthy-svc', nodeId: 'local', listenPort: healthyPort, targetPort: echo.port })
    const before = countBroadcasts()
    await env.roundTrip(healthyPort, created.item.id, 'ping')
    assert.equal(countBroadcasts(), before)
    assert.deepEqual(env.host.getPublicDoc(PORT_FORWARD_PLUGIN_ID, PORT_FORWARD_ACTIVITY_DOC).value, { errorCount: 0, tone: 'neutral', items: [] })
  } finally { await env.close(); await echo.close(); await occupied.close() }
})

test('pause aborts an opening tunnel, drains its late result and retains the enabled rule', async () => {
  const opened = deferred<AbortSignal>(), late = deferred<PassThrough>()
  const env = await openPortForwardHost({ onOpenTunnel: async (_node, _target, signal) => {
    opened.resolve(signal!)
    return late.promise
  } })
  const tunnel = new PassThrough()
  const listenPort = await reserveFreePort()
  try {
    await env.start()
    await env.invoke('create', { nodeId: 'local', listenPort, targetPort: 5432 })
    const client = await openTcpHold(listenPort)
    const signal = await opened.promise
    const pause = env.invoke('pause_runtime')
    await waitFor(() => signal.aborted)
    late.resolve(tunnel)
    assert.deepEqual(await pause, { stoppedListeners: 1, closedConnections: 0 })
    await client.waitClosed
    assert.ok(tunnel.destroyed)
    const { items } = await env.list()
    assert.deepEqual(items.map(r => [r.enabled, r.listenerState]), [[true, 'stopped']])
  } finally { late.resolve(tunnel); await env.close() }
})

test('restored listener retains the agent delegation and rejects a tunnel revoked during opening', async () => {
  const opened = deferred<void>(), gate = deferred<PassThrough>()
  const env = await openPortForwardHost({ onOpenTunnel: async () => { opened.resolve(); return gate.promise } })
  const listenPort = await reserveFreePort()
  const tunnel = new PassThrough()
  try {
    await env.start()
    const result = await env.host.invokeAction(PORT_FORWARD_PLUGIN_ID, 'create', {
      nodeId: 'local', listenPort, targetPort: 8080,
    }, { conversationId: 1 }, { surface: 'run_action' }) as { item: PortForwardViewItem }
    await env.invoke('pause_runtime')
    await env.host.disable(PORT_FORWARD_PLUGIN_ID)
    await env.host.enable(PORT_FORWARD_PLUGIN_ID)
    await env.host.reconcile()
    const socket = await openTcpHold(listenPort)
    await opened.promise
    atomicWriteFileSync(join(env.dataDir, 'resource-access', 'policy.json'), JSON.stringify({
      version: 1, groups: [], subjects: [{ id: 'agent:1', groups: [], grants: [
        { scope: { provider: 'core:hub', kind: 'hub', id: 'local' }, role: 'Admin' },
        { scope: conversationResource(1), role: 'Viewer' },
      ] }],
    } satisfies ResourceAccessPolicy))
    gate.resolve(tunnel)
    await socket.waitClosed
    assert.ok(tunnel.destroyed)
    assert.match(env.runtimeById()[result.item.id]!.lastError!, /Resource operation denied/)
  } finally { gate.resolve(tunnel); await env.close() }
})

test('rule and node policy filters reads, rejects partial batch changes and rechecks the saved caller on restart and dial', async () => {
  let dials = 0
  const env = await openPortForwardHost({ onOpenTunnel: async () => { dials++; return new PassThrough() } })
  const [listenPort, second] = await reserveFreePorts(2)
  const rules = { provider: PORT_FORWARD_PLUGIN_ID, kind: 'rules', id: 'all' }
  const node = { provider: 'core:nodes', kind: 'node', id: 'local' }
  type Grant = ResourceAccessPolicy['subjects'][number]['grants'][number]
  const set = (...grants: Grant[]) => atomicWriteFileSync(join(env.dataDir, 'resource-access', 'policy.json'), JSON.stringify({
    version: 1, groups: [], subjects: [{ id: 'user:owner', groups: [], grants }],
  } satisfies ResourceAccessPolicy))
  const admin = (scope: Grant['scope']): Grant => ({ scope, role: 'Admin' })
  const denied = { code: 'resource_forbidden', status: 403 }
  const fields = { nodeId: 'local', listenPort, targetPort: 8080, name: 'hidden-endpoint' }
  try {
    await env.start()
    set(admin(rules))
    await assert.rejects(env.create(fields), denied)
    set(admin(rules), admin(node))
    const { item } = await env.create(fields)
    assert.ok(!('delegation' in item))
    const rule = { provider: PORT_FORWARD_PLUGIN_ID, kind: 'rule', id: item.id }
    const other = await env.create({ ...fields, listenPort: second, enabled: false, name: 'other' })
    await assert.rejects(env.invoke('update', { id: item.id, nodeId: 'remote' }), denied)
    set(admin(rules), admin(node), { scope: rule, role: 'None' })
    assert.deepEqual((await env.list()).items.map(r => r.id), [other.item.id])
    for (const op of ['stop', 'start', 'update', 'delete', 'pause_runtime', 'stop_all']) {
      await assert.rejects(env.invoke(op, ['stop_all', 'pause_runtime'].includes(op) ? {} : { id: item.id }), denied)
    }
    assert.doesNotMatch(JSON.stringify([env.host.listPublicDocs(), env.emittedEvents]), /delegation|user:owner/)
    await env.host.withInvocation({ surface: 'http' }, undefined, async () => {
      for (const doc of [PORT_FORWARD_RULES_DOC, PORT_FORWARD_RUNTIME_DOC, PORT_FORWARD_ACTIVITY_DOC]) {
        const value = JSON.stringify(env.host.getPublicDoc(PORT_FORWARD_PLUGIN_ID, doc).value)
        assert.ok(!value.includes(item.id) && !value.includes(item.name))
      }
      const search = env.host.consumeCapability<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID)[0]!.impl
      const signal = new AbortController().signal
      assert.deepEqual(await search.search({ query: item.name, limit: 5 }, signal), [])
      const suggestions = await search.suggest!({ limit: 5, surface: { kind: 'nodes' } }, signal)
      assert.deepEqual(suggestions.map(hit => hit.id), [`rule:${other.item.id}`])
    })
    await (await openTcpHold(listenPort!)).waitClosed
    assert.equal(dials, 0)
    set(admin(rule), admin(node))
    await env.roundTrip(listenPort!, item.id, 'allowed')
    assert.equal(dials, 1)
    set(admin(rules), admin(node))
    await env.invoke('pause_runtime')
    await env.host.disable(PORT_FORWARD_PLUGIN_ID)
    set(admin(rules), { scope: node, role: 'Viewer' })
    await env.host.enable(PORT_FORWARD_PLUGIN_ID)
    await env.host.reconcile()
    assert.equal(env.runtimeById()[item.id]?.listenerState, 'error')
    await assert.rejects(env.invoke('start', { id: item.id }), denied)
    set(admin(rules), admin(node))
    await env.invoke('start', { id: item.id })
    await env.roundTrip(listenPort!, item.id, 'recovered')
    set(admin(rules))
    assert.deepEqual((await env.list()).items, [])
    await (await openTcpHold(listenPort!)).waitClosed
    assert.equal(dials, 2)
  } finally { await env.close() }
})
