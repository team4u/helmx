import { describe, it } from 'vitest'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai/providers/faux'
import type { PluginDefinition } from '@helmx/protocol'
import { createNodeDaemon } from '@helmx/node'
import { isForcedKillExit } from '@helmx/test-kit/node'
import { startHub } from '@helmx/hub-http'
import type { KernelDiagnosticEvent } from '../src/runtime/diagnostics.js'
import { waitForNodesOnline } from '../src/runtime/node-join-grace.js'
import { resolveNodeJoinGraceMs } from '../src/runtime/runtime-bootstrap.js'
import { assertRejectsCode, sleep, useTempDir, waitFor } from './helpers.js'
import { openTestRuntime } from './helpers/runtime-fixture.js'

const require = createRequire(import.meta.url)
const KERNEL_DIR = fileURLToPath(new URL('../', import.meta.url))
const REPO_ROOT = join(KERNEL_DIR, '..', '..')
const SEEDER_USE_DIST =
  existsSync(join(REPO_ROOT, 'packages/protocol/dist/index.js')) &&
  existsSync(join(REPO_ROOT, 'packages/env-io/dist/index.js')) &&
  existsSync(join(KERNEL_DIR, 'dist/index.js'))
const PI_AI_FAUX_URL = pathToFileURL(join(KERNEL_DIR, 'node_modules/@earendil-works/pi-ai/dist/providers/faux.js')).href
const KERNEL_SRC = pathToFileURL(join(KERNEL_DIR, SEEDER_USE_DIST ? 'dist/index.js' : 'src/runtime/index.ts')).href
const PLATFORM_SRC = pathToFileURL(join(KERNEL_DIR, '..', 'platform', SEEDER_USE_DIST ? 'dist/index.js' : 'src/index.ts')).href
const ENVFABRIC_SRC = pathToFileURL(join(KERNEL_DIR, '..', 'envfabric', SEEDER_USE_DIST ? 'dist/index.js' : 'src/index.ts')).href

let cachedTsxLoaderArgs: readonly string[] | undefined
const tsxDirectArgs = () =>
  (cachedTsxLoaderArgs ??= ['--require', require.resolve('tsx/preflight'), '--import', pathToFileURL(require.resolve('tsx')).href])

describe('waitForNodesOnline & resolveNodeJoinGraceMs (unit)', () => {
  it('handles empty pending, zero timeout, early reconnect, deadline expiry, and noise filtering', async () => {
    const events: string[] = []
    assert.deepEqual(
      await waitForNodesOnline({
        nodeIds: new Set(['lx']), timeoutMs: 5_000, isOnline: () => true,
        onNodeChanged: () => { events.push('sub'); return () => events.push('unsub') }, log: () => undefined,
      }),
      { waitedNodeIds: [], onlineNodeIds: [], stillOfflineNodeIds: [], elapsedMs: 0 },
    )
    assert.deepEqual(events, [])

    assert.deepEqual(
      await waitForNodesOnline({ nodeIds: new Set(['lx']), timeoutMs: 0, isOnline: () => false, onNodeChanged: () => () => undefined, log: () => undefined }),
      { waitedNodeIds: [], onlineNodeIds: [], stillOfflineNodeIds: [], elapsedMs: 0 },
    )

    // Early resolve with injectable clock
    let clock = 1_000
    const online = new Set(['a'])
    const listeners = new Set<(nodeId: string, online: boolean) => void>()
    const p1 = waitForNodesOnline({
      nodeIds: new Set(['a', 'b']), timeoutMs: 10_000, isOnline: (id) => online.has(id),
      onNodeChanged: (l) => { listeners.add(l); return () => listeners.delete(l) }, now: () => clock, log: () => undefined,
    })
    await sleep(20)
    clock = 1_250
    online.add('b')
    listeners.forEach((fn) => fn('b', true))
    const r1 = await p1
    assert.deepEqual(r1, { waitedNodeIds: ['b'], onlineNodeIds: ['b'], stillOfflineNodeIds: [], elapsedMs: 250 })

    // Deadline expiry
    const rExp = await waitForNodesOnline({
      nodeIds: new Set(['gone']), timeoutMs: 50, isOnline: () => false,
      onNodeChanged: () => () => undefined, now: () => 0, log: () => undefined,
    })
    assert.deepEqual(rExp.waitedNodeIds, ['gone'])
    assert.deepEqual(rExp.onlineNodeIds, [])
    assert.deepEqual(rExp.stillOfflineNodeIds, ['gone'])

    // Ignores offline / unknown node noise
    clock = 10_000
    const on2 = new Set<string>()
    const l2 = new Set<(nodeId: string, online: boolean) => void>()
    const p2 = waitForNodesOnline({
      nodeIds: new Set(['lx']), timeoutMs: 30_000, isOnline: (id) => on2.has(id),
      onNodeChanged: (l) => { l2.add(l); return () => l2.delete(l) }, now: () => clock, log: () => undefined,
    })
    await sleep(10)
    l2.forEach((fn) => { fn('lx', false); fn('other', true) })
    await sleep(10)
    clock = 10_100
    on2.add('lx')
    l2.forEach((fn) => fn('lx', true))
    const r2 = await p2
    assert.deepEqual(r2.onlineNodeIds, ['lx'])
    assert.equal(r2.elapsedMs, 100)
  })

  it('resolveNodeJoinGraceMs defaults to 10s, honors 0/explicit values, and rejects invalid values', () => {
    assert.equal(resolveNodeJoinGraceMs({}), 10_000)
    assert.equal(resolveNodeJoinGraceMs({ HELMX_NODE_JOIN_GRACE_MS: '' }), 10_000)
    assert.equal(resolveNodeJoinGraceMs({ HELMX_NODE_JOIN_GRACE_MS: '0' }), 0)
    assert.equal(resolveNodeJoinGraceMs({ HELMX_NODE_JOIN_GRACE_MS: '2500' }), 2_500)
    for (const bad of ['-1', 'abc', '1.5']) {
      assert.throws(() => resolveNodeJoinGraceMs({ HELMX_NODE_JOIN_GRACE_MS: bad }), /HELMX_NODE_JOIN_GRACE_MS/)
    }
  })
})

describe('startup node-join grace (restart integration)', () => {
  it('503 hub_starting gates API routes (auth/status exempt) while kernel is not started', async (t) => {
    const kernel = await openTestRuntime(t, { autoResume: false })
    const hub = await startHub({ kernel: kernel as never, port: 0 })
    t.onTestFinished(() => hub.close())

    const gated = await fetch(`${hub.url}/api/conversations`)
    assert.equal(gated.status, 503)
    assert.equal(((await gated.json()) as { error: { code: string } }).error.code, 'hub_starting')
    assert.equal((await fetch(`${hub.url}/api/auth/status`)).status, 200)

    await kernel.start()
    assert.equal((await fetch(`${hub.url}/api/conversations`)).status, 401)
  })

  it('kernel.start() holds recovery for offline node with interrupted live work until reconnect', async (t) => {
    const dataDir = useTempDir(t, 'helmx-grace-data-')
    const nodeDataDir = useTempDir(t, 'helmx-grace-node-')
    const workDir = useTempDir(t, 'helmx-grace-work-')
    const scriptDir = useTempDir(t, 'helmx-grace-seeder-')

    const out = await spawnSigkillSeeder(
      scriptDir,
      `import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { createEnvFabric } from ${JSON.stringify(ENVFABRIC_SRC)}
import { fauxAssistantMessage, fauxProvider } from ${JSON.stringify(PI_AI_FAUX_URL)}
import { KernelRuntime } from ${JSON.stringify(KERNEL_SRC)}
import { createPlatform } from ${JSON.stringify(PLATFORM_SRC)}
const dataDir = process.env.HELMX_DATA_DIR
const faux = fauxProvider({ tokensPerSecond: 1, tokenSize: { min: 1, max: 1 } })
faux.setResponses([fauxAssistantMessage('这是一段极慢速流式回复用于在流式中途触发真实SIGKILL强杀现场验证启动节点回连等待屏障')])
const kernel = await KernelRuntime.open({ execution: createEnvFabric, platform: createPlatform, dataDir, cwd: dataDir, model: 'faux/faux-1', providers: [faux.provider], autoResume: false })
const issued = await kernel.nodes.issueNodeToken('grace-node')
const conv = await kernel.conversations.createConversation({ nodeId: 'grace-node', cwd: process.env.HELMX_WORK_DIR, title: 'remote-bound' })
await kernel.start()
await kernel.conversations.submitInput(conv.id, '开始慢速任务')
for (let i = 0; i < 400; i++) { await delay(10); if (kernel.conversations.getConversation(conv.id).status === 'working') break }
assert.ok(kernel.conversations.getConversation(conv.id).status === 'working')
await kernel.documentStore.flush()
await new Promise((resolve) => process.stdout.write('NODE_TOKEN=' + issued.token + ',CONV=' + conv.id + '\\n', resolve))
process.kill(process.pid, 'SIGKILL')
`,
      { HELMX_DATA_DIR: dataDir, HELMX_WORK_DIR: workDir },
    )
    const match = /NODE_TOKEN=([^\s,]+),CONV=(\d+)/.exec(out)
    assert.ok(match, `seeder output: ${out.slice(-500)}`)
    const [, nodeToken, convIdStr] = match
    const convId = Number(convIdStr)

    const fauxFast = fauxProvider()
    fauxFast.setResponses([fauxAssistantMessage('GRACE_RECOVERED_OK')])
    const kernel = await openTestRuntime(t, {
      dir: dataDir, useFaux: false, model: 'faux/faux-1', providers: [fauxFast.provider], autoResume: false, nodeJoinGraceMs: 8_000,
    })
    const hub = await startHub({ kernel: kernel as never, port: 0 })
    t.onTestFinished(() => hub.close())

    assert.equal(kernel.started, false)
    assert.equal((await fetch(`${hub.url}/api/conversations`)).status, 503)

    const startedAt = Date.now()
    const startPromise = kernel.start()
    await delay(200)
    assert.equal(kernel.started, false)

    const daemon = await createNodeDaemon({
      hubUrl: hub.url, identity: { nodeId: 'grace-node', token: nodeToken! }, dataDir: nodeDataDir,
      reconnectBaseDelayMs: 100, reconnectMaxDelayMs: 400, log: () => undefined,
    })
    t.onTestFinished(() => daemon.close())
    assert.ok(await daemon.waitUntilRegistered())

    await startPromise
    assert.ok(Date.now() - startedAt >= 150)
    assert.equal(kernel.started, true)
    assert.equal(kernel.envFabric.isOnline('grace-node'), true)

    await waitFor(() => {
      const s = kernel.conversations.getConversation(convId).status
      return s !== 'working' && s !== 'blocked'
    }, { timeoutMs: 6_000, intervalMs: 20 })
    assert.ok((await kernel.conversations.getLastAssistantText(convId)).includes('GRACE_RECOVERED_OK'))
  })

  it('plugin recoveryNodeIds() holds kernel.start(), stays idempotent across stop/re-prepare, and isolates faults with redaction', async (t) => {
    const nodeDataDir = useTempDir(t, 'helmx-plugin-grace-node-')
    const kernel = await openTestRuntime(t, { autoResume: false, nodeJoinGraceMs: 8_000 })

    await assertRejectsCode(
      () => kernel.plugins.register({
        id: 'ext:invalid-recovery-spec',
        definePlugin: (ctx) => { ctx.service({ id: 'bad', start() {}, stop() {}, recoveryNodeIds: 'not-fn' as never }) },
      }),
      'invalid_service_spec',
      400,
    )

    const issued = await kernel.nodes.issueNodeToken('plugin-grace-node')
    const events: string[] = []
    let prepared = false
    let prepareCount = 0
    const probePlugin: PluginDefinition = {
      id: 'ext:recovery-grace-probe',
      definePlugin(ctx) {
        ctx.service({
          id: 'probe',
          prepare() { prepareCount += 1; prepared = true; events.push(`prepare:online=${ctx.host.nodeIpc.isOnline('plugin-grace-node')}`) },
          recoveryNodeIds() {
            events.push(`recoveryNodeIds:prepared=${prepared}:online=${ctx.host.nodeIpc.isOnline('plugin-grace-node')}`)
            return prepared ? ['plugin-grace-node'] : []
          },
          start() { events.push(`start:online=${ctx.host.nodeIpc.isOnline('plugin-grace-node')}`) },
          reconcile() { events.push(`reconcile:online=${ctx.host.nodeIpc.isOnline('plugin-grace-node')}`) },
          stop() { prepared = false; events.push('stop') },
        })
      },
    }
    await kernel.plugins.register(probePlugin)
    const hub = await startHub({ kernel: kernel as never, port: 0 })
    t.onTestFinished(() => hub.close())

    const startedAt = Date.now()
    const startPromise = kernel.start()
    await delay(200)
    assert.equal(kernel.started, false)
    assert.equal(prepareCount, 1)
    assert.deepEqual(events, ['prepare:online=false', 'recoveryNodeIds:prepared=true:online=false'])

    const daemon = await createNodeDaemon({
      hubUrl: hub.url, identity: { nodeId: 'plugin-grace-node', token: issued.token }, dataDir: nodeDataDir,
      reconnectBaseDelayMs: 100, reconnectMaxDelayMs: 400, log: () => undefined,
    })
    t.onTestFinished(() => daemon.close())
    assert.ok(await daemon.waitUntilRegistered())

    await startPromise
    assert.ok(Date.now() - startedAt >= 150)
    assert.equal(prepareCount, 1)
    assert.deepEqual(events, [
      'prepare:online=false', 'recoveryNodeIds:prepared=true:online=false', 'start:online=true', 'reconcile:online=true',
    ])

    await kernel.plugins.stop()
    let latePrepareCount = 0
    await kernel.plugins.register({
      id: 'ext:late-after-stop',
      definePlugin: (ctx) => { ctx.service({ id: 'late', prepare() { latePrepareCount += 1 }, start() {}, stop() {} }) },
    })
    await kernel.plugins.prepare()
    assert.equal(prepareCount, 1)
    assert.equal(latePrepareCount, 1)
    await kernel.plugins.start()
    assert.equal(latePrepareCount, 1)

    // Fault isolation & secret redaction
    const secretValue = 'SECRET_RECOVERY_PROBE_TOKEN_987654'
    const diagnostics: KernelDiagnosticEvent[] = []
    const k2 = await openTestRuntime(t, { autoResume: false, nodeJoinGraceMs: 5_000, onDiagnostic: (e) => diagnostics.push(e) })
    k2.stash.addRedaction(secretValue)
    for (const [id, svcId, recoveryNodeIds] of [
      ['ext:recovery-throws', 'thrower', () => { throw new Error(`recovery scan failed with ${secretValue}`) }],
      ['ext:recovery-invalid-string', 'str', () => 'remote-node' as never],
      ['ext:recovery-invalid-non-iterable', 'num', () => 42 as never],
      ['ext:recovery-invalid-element', 'elem', () => ['valid-ish', 99 as never]],
      ['ext:recovery-non-waiting-ids', 'non-wait', () => ['local', '', '   ', 'unregistered-ghost-node']],
    ] as Array<[string, string, () => Iterable<string>]>) {
      await k2.plugins.register({ id, definePlugin: (ctx) => { ctx.service({ id: svcId, start() {}, stop() {}, recoveryNodeIds }) } })
    }
    const t0 = Date.now()
    await k2.start()
    assert.equal(k2.started, true)
    assert.ok(Date.now() - t0 < 2_000)
    const recoveryDiags = diagnostics.filter((d) => d.source === 'plugins.recovery_nodes')
    assert.equal(recoveryDiags.length, 4)
    for (const diag of recoveryDiags) {
      assert.equal(diag.message.includes(secretValue), false)
      assert.equal(diag.error?.includes(secretValue) ?? false, false)
    }
    assert.ok(recoveryDiags.some((d) => d.message.includes('ext:recovery-throws') && d.message.includes('[REDACTED]')))
  })
})

function spawnSigkillSeeder(scriptDir: string, scriptBody: string, extraEnv: Record<string, string>): Promise<string> {
  const ext = SEEDER_USE_DIST ? 'mjs' : 'mts'
  const scriptPath = join(scriptDir, `seeder-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`)
  writeFileSync(scriptPath, scriptBody, 'utf-8')
  const child: ChildProcess = spawn(process.execPath, SEEDER_USE_DIST ? [scriptPath] : [...tsxDirectArgs(), scriptPath], {
    cwd: KERNEL_DIR,
    env: { ...process.env, HELMX_DATA_DIR: extraEnv.HELMX_DATA_DIR, HELMX_WORK_DIR: extraEnv.HELMX_WORK_DIR },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return new Promise<string>((resolve, reject) => {
    let out = ''
    let err = ''
    let readySeen = false
    child.stdout?.on('data', (c: Buffer) => { out += c.toString('utf-8'); if (out.includes('NODE_TOKEN=')) readySeen = true })
    child.stderr?.on('data', (c: Buffer) => { err += c.toString('utf-8') })
    child.on('exit', (code, signal) => {
      if (isForcedKillExit({ code, signal }, { readySeen })) resolve(out)
      else reject(new Error(`seeder exit code=${code} signal=${signal}:\n${out}\n${err}`))
    })
    child.on('error', reject)
    setTimeout(() => { child.kill('SIGKILL'); reject(new Error('SIGKILL seeder timeout')) }, 45_000).unref()
  })
}
