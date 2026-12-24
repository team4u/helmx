import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { PassThrough } from 'node:stream'
import { readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'vitest'
import { WebSocket } from 'ws'
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import type { NodeRegisterInput, NodeRegisterResult } from '@helmx/protocol'
import { attachNodeTunnelGateway, attachNodeWsGateway, createEnvFabric, RemoteExecutionEnv, type HubConnectionLocal } from '@helmx/envfabric'
import { testRegistryOf, TunnelTable } from '@helmx/envfabric/testing'
import { createBirpc } from 'birpc'
import { startHub } from '@helmx/hub-http'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { createNodeDaemon, type NodeDaemon } from '@helmx/node'
import { withTimeout } from '@helmx/test-kit'
import { deferred, sleep as delay, useTempDir, waitFor, type CleanupRegistrar } from './helpers.js'
import { openTestRuntime, type TestRuntime } from './helpers/runtime-fixture.js'

const bg = BACKGROUND_CONTEXT

async function useFabricHub(
  t: CleanupRegistrar,
  authenticate?: (nodeId: string, token: string) => boolean | Promise<boolean>,
  registerTimeoutMs?: number,
) {
  const fabric = createEnvFabric({
    ...(authenticate !== undefined ? { authenticate } : {}),
    heartbeatIntervalMs: 60_000,
    heartbeatTimeoutMs: 60_000,
    envOptions: ({ conversationId }): Record<string, string> =>
      conversationId === undefined ? {} : { HELMX_CONVERSATION_ID: String(conversationId) },
  })
  const server = http.createServer((_req, res) => { res.writeHead(404); res.end() })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as net.AddressInfo).port
  const gateway = attachNodeWsGateway(server, {
    registry: testRegistryOf(fabric),
    ...(registerTimeoutMs !== undefined ? { registerTimeoutMs } : {}),
  })
  const tunnelGateway = attachNodeTunnelGateway(server, { registry: testRegistryOf(fabric) })
  t.onTestFinished(async () => {
    await tunnelGateway.close()
    await gateway.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await fabric.dispose()
  })
  return { baseUrl: `http://127.0.0.1:${port}`, fabric }
}

async function useNode(
  t: CleanupRegistrar,
  opts: { url: string; nodeId: string; token: string; dataDir: string; wait?: boolean },
): Promise<NodeDaemon> {
  const daemon = await createNodeDaemon({
    hubUrl: opts.url,
    identity: { nodeId: opts.nodeId, token: opts.token },
    dataDir: opts.dataDir,
    reconnectBaseDelayMs: 100,
    reconnectMaxDelayMs: 800,
    log: () => undefined,
  })
  t.onTestFinished(() => daemon.close().catch(() => undefined))
  if (opts.wait !== false) assert.ok(await daemon.waitUntilRegistered(), `node ${opts.nodeId} should register`)
  return daemon
}

describe('EnvFabric node connectivity and remote execution', () => {
  it('auth approval/rejection, fail-closed without auth, 4001 timeout, malformed upgrade, and orphan tunnel cleanup', async (t) => {
    const dir = useTempDir(t, 'helmx-ef-auth-')
    const TOKEN = 'node-a:secret-a1'
    const hub = await useFabricHub(t, (id, tok) => id === 'node-a' && tok === TOKEN)

    const good = await useNode(t, { url: hub.baseUrl, nodeId: 'node-a', token: TOKEN, dataDir: dir })
    assert.equal(hub.fabric.execution.isOnline('node-a'), true)
    await good.close()

    const bad = await useNode(t, { url: hub.baseUrl, nodeId: 'node-a', token: 'node-a:WRONG', dataDir: dir, wait: false })
    assert.equal(await bad.waitUntilRegistered(500), false)
    assert.equal(hub.fabric.control.get('node-a'), undefined)
    await bad.close()

    const hub2 = await useFabricHub(t)
    const noAuth = await useNode(t, { url: hub2.baseUrl, nodeId: 'x', token: 'x:t', dataDir: useTempDir(t, 'helmx-ef-noauth-'), wait: false })
    assert.equal(await noAuth.waitUntilRegistered(500), false)
    assert.equal(hub2.fabric.control.get('x'), undefined)

    // 4001 register timeout
    const hub3 = await useFabricHub(t, () => true, 80)
    const ws = new WebSocket(`${hub3.baseUrl.replace(/^http/, 'ws')}/ws/node`)
    const closeCode = new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)))
    await new Promise<void>((resolve) => ws.once('open', () => resolve()))
    assert.equal(await withTimeout(closeCode, 5_000, '4001 timeout'), 4001)

    // Malformed WS upgrade URL + TunnelTable orphan duplex cleanup
    const port = Number(new URL(hub2.baseUrl).port)
    await new Promise<void>((resolve) => {
      const sock = net.connect(port, '127.0.0.1', () => {
        sock.write('GET http://[invalid/ws/node HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n')
      })
      sock.on('error', () => resolve())
      sock.on('close', () => resolve())
    })
    const orphan = new PassThrough()
    new TunnelTable().grant('missing-tunnel-id', orphan)
    assert.equal(orphan.destroyed, true)
  })

  it('remote file I/O, flush, streaming exec, abort propagation, ScopedExecutionEnv isolation, and disconnect unknown', async (t) => {
    const nodeData = useTempDir(t, 'helmx-ef-rw-node-')
    const workDir = useTempDir(t, 'helmx-ef-rw-work-')
    const TOKEN = 'node-rw:secret'
    const hub = await useFabricHub(t, (id, tok) => id === 'node-rw' && tok === TOKEN)
    const daemon = await useNode(t, { url: hub.baseUrl, nodeId: 'node-rw', token: TOKEN, dataDir: nodeData })

    const env = hub.fabric.execution.envFor('node-rw', workDir)
    assert.ok(env instanceof RemoteExecutionEnv)
    assert.ok((await env.writeFile('hello.txt', '你好 helmx', bg)).ok)
    assert.ok((await env.flushFile('hello.txt', bg)).ok)
    assert.ok((await env.flushDir(workDir, bg)).ok)
    const r = await env.readTextFile('hello.txt', bg)
    assert.ok(r.ok && r.value === '你好 helmx')

    const chunks: string[] = []
    const exec = await env.exec("printf 'a\\nb\\nc'", { onOutput: (c) => chunks.push(c) }, bg)
    assert.ok(exec.ok && exec.value.exitCode === 0 && chunks.join('') === 'a\nb\nc')

    // Abort propagation kills process tree
    const sentinel = join(workDir, 'cancel-sentinel.txt')
    const ac = new AbortController()
    const started = deferred<void>()
    const running = env.exec(
      `echo STARTED && sleep 30 && touch ${sentinel}`,
      { onOutput: (c) => { if (c.includes('STARTED')) started.resolve() } },
      withAbortSignal(ac.signal, bg),
    )
    await withTimeout(started.promise, 5_000, 'STARTED')
    ac.abort()
    const aborted = await running
    assert.ok(!aborted.ok && aborted.error.code === 'aborted')
    await delay(150)
    assert.ok(!existsSync(sentinel))
    assert.ok((await env.exec('echo alive', undefined, bg)).ok)

    // ScopedExecutionEnv isolation
    const s1 = hub.fabric.execution.envForTarget({ conversationId: 101, nodeId: 'node-rw', cwd: workDir })
    const s2 = hub.fabric.execution.envForTarget({ conversationId: 202, nodeId: 'node-rw', cwd: workDir })
    await s1.exec('echo "$HELMX_CONVERSATION_ID" > who.txt', undefined, bg)
    assert.equal((await readFile(join(workDir, 'who.txt'), 'utf8')).trim(), '101')
    await s2.exec('echo "$HELMX_CONVERSATION_ID" > who.txt', undefined, bg)
    assert.equal((await readFile(join(workDir, 'who.txt'), 'utf8')).trim(), '202')
    await s1.exec('echo "$HELMX_CONVERSATION_ID" > who.txt', { env: { HELMX_CONVERSATION_ID: '999' } }, bg)
    assert.equal((await readFile(join(workDir, 'who.txt'), 'utf8')).trim(), '101')

    // Disconnect mid-exec reports unknown without auto-retry
    const started2 = deferred<void>()
    const longRun = env.exec('echo STARTED && sleep 5; echo done', { onOutput: (c) => { if (c.includes('STARTED')) started2.resolve() } }, bg)
    await withTimeout(started2.promise, 5_000, 'STARTED')
    await daemon.close()
    const disc = await longRun
    assert.ok(!disc.ok && disc.error.code === 'unknown' && /not auto-retried/.test(disc.error.message))
  })

  it('revocation barrier, cross-generation reader guard, and replacement-generation output sink routing', async (t) => {
    const TOKEN = 'node-rev:secret'
    const authEntered = deferred<void>()
    const allowAuth = deferred<boolean>()
    let gateAuth = true
    t.onTestFinished(() => allowAuth.resolve(false))
    const hub = await useFabricHub(t, async (id, tok) => {
      if (id !== 'node-rev' || tok !== TOKEN) return false
      if (!gateAuth) return true
      authEntered.resolve()
      return await allowAuth.promise
    })

    const ws = new WebSocket(`${hub.baseUrl.replace(/^http/, 'ws')}/ws/node?nodeId=node-rev`)
    await new Promise<void>((resolve) => ws.once('open', () => resolve()))
    const hubRpc = createBirpc<{ register(i: NodeRegisterInput): Promise<NodeRegisterResult> }, HubConnectionLocal>(
      { onEnvExecOutput: () => undefined, onEnvWatchEvent: () => undefined },
      {
        post: (d) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(d)) },
        on: (cb) => { ws.on('message', (raw) => { try { cb(JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw as ArrayBuffer).toString('utf8')) as never) } catch { /* noop */ } }) },
        serialize: (d) => d, deserialize: (d) => d as never, timeout: 10_000,
      },
    )
    t.onTestFinished(() => { try { hubRpc.$close() } catch { /* noop */ } try { ws.close() } catch { /* noop */ } })

    const regP = hubRpc.register({ nodeId: 'node-rev', token: TOKEN, hostname: 'revoke-probe', platform: process.platform })
    await withTimeout(authEntered.promise, 5_000, 'auth started')
    hub.fabric.control.disconnect('node-rev')
    allowAuth.resolve(true)
    const outcome = await regP
    assert.equal(outcome.ok, false)
    assert.match(outcome.reason ?? '', /superseded/)
    assert.equal(hub.fabric.execution.isOnline('node-rev'), false)

    // Reconnect and test cross-generation reader guard + output sink routing
    gateAuth = false
    const nodeData = useTempDir(t, 'helmx-ef-gen-node-')
    const workDir = useTempDir(t, 'helmx-ef-gen-work-')
    await writeFile(join(workDir, 'a.txt'), 'A1\nA2\n')
    await writeFile(join(workDir, 'b.txt'), 'B1\nB2\n')
    const d1 = await useNode(t, { url: hub.baseUrl, nodeId: 'node-rev', token: TOKEN, dataDir: nodeData })

    const received: Array<{ execId: string; text: string }> = []
    testRegistryOf(hub.fabric).addOutputSink('node-rev', (ev) => received.push({ execId: ev.execId, text: ev.text }))
    const env = hub.fabric.execution.envFor('node-rev', workDir)
    const opened = await env.openTextLineReader('a.txt', bg)
    assert.ok(opened.ok)
    const line1 = await opened.value.readLine(bg)
    assert.ok(line1.ok && line1.value?.text === 'A1')
    assert.ok((await env.exec('echo old-gen', undefined, bg)).ok)
    await waitFor(() => received.some((e) => e.text.includes('old-gen')), 5_000, 10)

    await d1.close()
    await waitFor(() => !hub.fabric.execution.isOnline('node-rev'), 5_000, 10)
    await useNode(t, { url: hub.baseUrl, nodeId: 'node-rev', token: TOKEN, dataDir: nodeData })

    assert.ok((await hub.fabric.execution.envFor('node-rev', workDir).openTextLineReader('b.txt', bg)).ok)
    const stale = await opened.value.readLine(bg)
    if (stale.ok) assert.notEqual(stale.value?.text, 'B1')
    else assert.ok(['unknown', 'invalid', 'not_found', 'aborted'].includes(stale.error.code))

    assert.ok((await env.exec('echo new-gen', undefined, bg)).ok)
    await waitFor(() => received.some((e) => e.text.includes('new-gen')), 5_000, 10)
  })
})

describe('node management and env/exec HTTP routes', () => {
  interface TestApp { kernel: TestRuntime; hub: Awaited<ReturnType<typeof startHub>>; token: string }

  async function openApp(t: CleanupRegistrar): Promise<TestApp> {
    const kernel = await openTestRuntime(t, { prefix: 'helmx-ef-app-' })
    const hub = await startHub({ kernel: kernel as never, port: 0 })
    t.onTestFinished(() => hub.close().catch(() => undefined))
    const { token } = (await (await fetch(`${hub.url}/api/auth/setup`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'envfabric-test-pass' }),
    })).json()) as { token: string }
    return { kernel, hub, token }
  }

  async function call(app: TestApp, method: string, path: string, body?: unknown) {
    const res = await fetch(`${app.hub.url}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${app.token}` },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    const text = await res.text()
    let json: any
    try { json = text.length > 0 ? JSON.parse(text) : null } catch { json = text }
    return { status: res.status, json, text }
  }

  it('GET /api/nodes + issue + re-issue + remove (local protection) + node.changed events', async (t) => {
    const app = await openApp(t)
    const initial = await call(app, 'GET', '/api/nodes')
    assert.equal(initial.status, 200)
    assert.ok(initial.json[0].id === 'local' && initial.json[0].online === true && initial.json[0].kind === 'local')

    const issue = await call(app, 'POST', '/api/nodes/issue', { nodeId: 'http-node' })
    assert.equal(issue.status, 201)
    assert.ok(issue.json.token.startsWith('http-node:'))
    assert.equal((await call(app, 'GET', '/api/nodes')).json[1].online, false)

    const daemon = await useNode(t, { url: app.hub.url, nodeId: 'http-node', token: issue.json.token, dataDir: app.kernel.dataDir })
    const onlineList = await call(app, 'GET', '/api/nodes')
    assert.equal(onlineList.json[1].online, true)
    assert.ok(onlineList.json[1].hostname.length > 0)

    const nodeEvents: Array<{ node: { id: string; online?: boolean; hostname?: string }; removed?: boolean; payload?: unknown }> = []
    const off = app.kernel.events.subscribe((f) => {
      const ev = f.event as { type: string; node?: unknown; removed?: unknown; payload?: unknown }
      if (ev.type === 'node.changed') {
        assert.ok('node' in ev)
        nodeEvents.push(ev as never)
      }
    })
    const removed = await call(app, 'DELETE', '/api/nodes/http-node')
    assert.equal(removed.status, 200)
    assert.deepEqual(removed.json, { ok: true })
    await waitFor(() => !daemon.isConnected(), 5_000, 10)
    await delay(30)
    assert.equal(nodeEvents.filter((e) => e.removed === true && e.node.id === 'http-node').length, 1)
    assert.equal(nodeEvents.filter((e) => e.node.id === 'http-node' && e.removed !== true).length, 0)
    assert.equal((await call(app, 'GET', '/api/nodes')).json.length, 1)

    const localRemove = await call(app, 'DELETE', '/api/nodes/local')
    assert.equal(localRemove.status, 400)
    assert.equal(localRemove.json.error.code, 'cannot_remove_local_node')

    // Re-issue revokes old conn, emits offline, brings replacement online
    nodeEvents.length = 0
    const i1 = await call(app, 'POST', '/api/nodes/issue', { nodeId: 'reissue-node' })
    const d1 = await useNode(t, { url: app.hub.url, nodeId: 'reissue-node', token: i1.json.token, dataDir: useTempDir(t, 'helmx-ef-n1-') })
    nodeEvents.length = 0
    const i2 = await call(app, 'POST', '/api/nodes/issue', { nodeId: 'reissue-node' })
    assert.notEqual(i2.json.token, i1.json.token)
    await waitFor(() => !d1.isConnected(), 5_000, 10)
    await d1.close()
    assert.equal(nodeEvents.length, 1)
    assert.equal(nodeEvents[0]?.node.online, false)

    await useNode(t, { url: app.hub.url, nodeId: 'reissue-node', token: i2.json.token, dataDir: useTempDir(t, 'helmx-ef-n2-') })
    off()
    assert.equal(nodeEvents.length, 2)
    assert.equal(nodeEvents[1]?.node.online, true)
    assert.ok((nodeEvents[1]?.node.hostname?.length ?? 0) > 0)
  })

  it('POST /api/env/exec (local, offline 409, remote NDJSON streaming, conv inheritance) and remote-bound live turn', async (t) => {
    const app = await openApp(t)
    const local = await call(app, 'POST', '/api/env/exec', { command: 'echo hello-env-exec' })
    assert.ok(local.status === 200 && local.json.ok && local.json.exitCode === 0 && local.json.output.includes('hello-env-exec'))

    await call(app, 'POST', '/api/nodes/issue', { nodeId: 'offline-node' })
    const offline = await call(app, 'POST', '/api/env/exec', { command: 'echo x', nodeId: 'offline-node', cwd: '/tmp' })
    assert.equal(offline.status, 409)
    assert.equal(offline.json.error.code, 'node_offline')

    const workDir = useTempDir(t, 'helmx-ef-exec-work-')
    const issue = await call(app, 'POST', '/api/nodes/issue', { nodeId: 'work-node' })
    await useNode(t, { url: app.hub.url, nodeId: 'work-node', token: issue.json.token, dataDir: useTempDir(t, 'helmx-ef-exec-node-') })

    const res = await fetch(`${app.hub.url}/api/env/exec`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${app.token}` },
      body: JSON.stringify({ command: "printf 'line1\\nline2\\n'", nodeId: 'work-node', cwd: workDir, stream: true }),
    })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('content-type'), 'application/x-ndjson; charset=utf-8')
    const frames = (await res.text()).split('\n').filter(Boolean).map((l) => JSON.parse(l))
    assert.ok(frames.every((f) => ['output', 'exit', 'error'].includes(f.type)))
    const exits = frames.filter((f) => f.type === 'exit')
    assert.equal(exits.length, 1)
    assert.ok(exits[0].ok && exits[0].exitCode === 0)
    const joined = frames.filter((f) => f.type === 'output').map((f) => f.text).join('')
    assert.ok(joined.includes('line1') && joined.includes('line2'))

    const conv = (await call(app, 'POST', '/api/conversations', { nodeId: 'work-node', cwd: workDir, title: 'remote conversation' })).json as { id: number; nodeId: string }
    assert.equal(conv.nodeId, 'work-node')
    await writeFile(join(workDir, 'remote-only.txt'), 'REMOTE-ONLY\n')
    const inherited = await call(app, 'POST', '/api/env/exec', { command: 'cat remote-only.txt', conversationId: conv.id })
    assert.ok(inherited.status === 200 && inherited.json.ok && inherited.json.output.includes('REMOTE-ONLY'))

    // Full live turn running bash/write/edit/read remotely
    app.kernel.__faux.setResponses([
      fauxAssistantMessage([fauxToolCall('bash', { command: 'cat remote-only.txt && echo NODE=$HELMX_NODE_ID && pwd' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage([fauxToolCall('write', { path: 'written.txt', content: 'written-by-write-tool' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage([fauxToolCall('edit', { path: 'written.txt', oldText: 'write-tool', newText: 'edit-tool-ok' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage([fauxToolCall('read', { path: 'written.txt' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('all done'),
    ])
    await app.kernel.conversations.submitInput(conv.id, 'run remote tools suite')
    await app.kernel.conversations.waitForIdle(conv.id)
    assert.equal(await readFile(join(workDir, 'written.txt'), 'utf8'), 'written-by-edit-tool-ok')
    assert.equal(await app.kernel.conversations.getLastAssistantText(conv.id), 'all done')
  })
})
