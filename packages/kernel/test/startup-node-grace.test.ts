/**
 * Startup node-join grace tests (unit + restart integration).
 *
 * Covers:
 * - `waitForNodesOnline` pure mechanism: immediate return on empty set / zero timeout, early return
 *   when all nodes reconnect before the deadline, honest still-offline reporting on expiry;
 * - `resolveNodeJoinGraceMs` env parsing (default / explicit / 0 disables / invalid fails loudly);
 * - listen-before-start HTTP gate: real unstarted kernel answers `503 hub_starting` on API routes
 *   while `/api/auth/status` stays available;
 * - end-to-end restart: a conversation bound to a registered remote node with an interrupted live
 *   run makes `kernel.start()` hold recovery until the node daemon reconnects (the restart race the
 *   grace closes), after which the re-driven turn completes against the reconnected node's Hub.
 */

import { describe, it, beforeAll, afterAll } from 'vitest'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdtemp, mkdir } from 'node:fs/promises'
import { existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai/providers/faux'
import { HelmxError, type PluginDefinition } from '@helmx/protocol'
import {
  createNodeDaemon,
  type NodeDaemon,
} from '@helmx/node'
import { isForcedKillExit } from '@helmx/test-kit/node'
import { KernelRuntime } from '../src/runtime/index.js'
import type { KernelDiagnosticEvent } from '../src/runtime/diagnostics.js'
import { startHub } from '@helmx/hub-http'
import { createPlatform } from '@helmx/platform'
import { createEnvFabric } from '@helmx/envfabric'
import { waitForNodesOnline } from '../src/runtime/node-join-grace.js'
import { resolveNodeJoinGraceMs } from '../src/runtime/runtime-bootstrap.js'
import { cleanupDir, makeFauxModels, sleep } from './helpers.js'

const require = createRequire(import.meta.url)
const KERNEL_DIR = fileURLToPath(new URL('../', import.meta.url))
const REPO_ROOT = join(KERNEL_DIR, '..', '..')
const SEEDER_USE_DIST =
  existsSync(join(REPO_ROOT, 'packages/protocol/dist/index.js')) &&
  existsSync(join(REPO_ROOT, 'packages/env-io/dist/index.js')) &&
  existsSync(join(KERNEL_DIR, 'dist/index.js'))
const PI_AI_FAUX_URL = pathToFileURL(
  join(KERNEL_DIR, 'node_modules/@earendil-works/pi-ai/dist/providers/faux.js'),
).href
const KERNEL_SRC = pathToFileURL(join(KERNEL_DIR, SEEDER_USE_DIST ? 'dist/index.js' : 'src/runtime/index.ts')).href
const PLATFORM_SRC = pathToFileURL(join(KERNEL_DIR, '..', 'platform', SEEDER_USE_DIST ? 'dist/index.js' : 'src/index.ts')).href
const ENVFABRIC_SRC = pathToFileURL(join(KERNEL_DIR, '..', 'envfabric', SEEDER_USE_DIST ? 'dist/index.js' : 'src/index.ts')).href

let cachedTsxLoaderArgs: readonly string[] | undefined
function tsxDirectArgs(): readonly string[] {
  if (cachedTsxLoaderArgs === undefined) {
    cachedTsxLoaderArgs = ['--require', require.resolve('tsx/preflight'), '--import', pathToFileURL(require.resolve('tsx')).href]
  }
  return cachedTsxLoaderArgs
}

let rootDir: string

beforeAll(async () => {
  rootDir = await mkdtemp(join(tmpdir(), 'helmx-node-join-grace-'))
})

afterAll(async () => {
  await cleanupDir(rootDir)
})

// ---------------------------------------------------------------------------
// Unit: waitForNodesOnline (pure mechanism, injectable clock/events)
// ---------------------------------------------------------------------------

describe('waitForNodesOnline (unit)', () => {
  it('returns immediately with zero wait when the needed set is empty', async () => {
    const events: string[] = []
    const result = await waitForNodesOnline({
      nodeIds: new Set(['lx']),
      timeoutMs: 5_000,
      isOnline: () => true, // already online -> filtered out before waiting
      onNodeChanged: (listener) => {
        events.push('subscribed')
        return () => events.push('unsubscribed')
      },
      log: () => undefined,
    })
    assert.deepEqual(result, { waitedNodeIds: [], onlineNodeIds: [], stillOfflineNodeIds: [], elapsedMs: 0 })
    assert.deepEqual(events, [], 'no event subscription for an empty pending set')
  })

  it('returns immediately when timeoutMs is 0 even with offline nodes', async () => {
    const result = await waitForNodesOnline({
      nodeIds: new Set(['lx']),
      timeoutMs: 0,
      isOnline: () => false,
      onNodeChanged: () => () => undefined,
      log: () => undefined,
    })
    assert.deepEqual(result, { waitedNodeIds: [], onlineNodeIds: [], stillOfflineNodeIds: [], elapsedMs: 0 })
  })

  it('resolves early when all pending nodes reconnect before the deadline', async () => {
    let clock = 1_000
    const online = new Set(['a'])
    const listeners = new Set<(nodeId: string, online: boolean) => void>()
    const waitPromise = waitForNodesOnline({
      nodeIds: new Set(['a', 'b']),
      timeoutMs: 10_000,
      isOnline: (nodeId) => online.has(nodeId),
      onNodeChanged: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      now: () => clock,
      log: () => undefined,
    })
    await sleep(20)
    clock = 1_250
    online.add('b')
    listeners.forEach((notify) => notify('b', true))
    const result = await waitPromise
    assert.deepEqual(result.waitedNodeIds, ['b'], 'already-online nodes are not waited for')
    assert.deepEqual(result.onlineNodeIds, ['b'])
    assert.deepEqual(result.stillOfflineNodeIds, [])
    assert.equal(result.elapsedMs, 250)
  })

  it('reports still-offline nodes honestly when the grace expires', async () => {
    let clock = 0
    const result = await waitForNodesOnline({
      nodeIds: new Set(['gone']),
      timeoutMs: 50,
      isOnline: () => false,
      onNodeChanged: () => () => undefined,
      now: () => clock,
      log: () => undefined,
    })
    assert.deepEqual(result.waitedNodeIds, ['gone'])
    assert.deepEqual(result.onlineNodeIds, [])
    assert.deepEqual(result.stillOfflineNodeIds, ['gone'])
    assert.ok(result.elapsedMs >= 0 && result.elapsedMs < 5_000)
  })

  it('ignores offline events and unknown node ids; only pending-node online events count', async () => {
    let clock = 10_000
    const online = new Set<string>()
    const listeners = new Set<(nodeId: string, online: boolean) => void>()
    const waitPromise = waitForNodesOnline({
      nodeIds: new Set(['lx']),
      timeoutMs: 30_000,
      isOnline: (nodeId) => online.has(nodeId),
      onNodeChanged: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      now: () => clock,
      log: () => undefined,
    })
    await sleep(10)
    listeners.forEach((notify) => notify('lx', false))
    listeners.forEach((notify) => notify('other', true))
    await sleep(10)
    clock = 10_100
    online.add('lx')
    listeners.forEach((notify) => notify('lx', true))
    const result = await waitPromise
    assert.deepEqual(result.onlineNodeIds, ['lx'])
    assert.equal(result.elapsedMs, 100)
  })
})

// ---------------------------------------------------------------------------
// Unit: resolveNodeJoinGraceMs env parsing
// ---------------------------------------------------------------------------

describe('resolveNodeJoinGraceMs (unit)', () => {
  it('defaults to 10s and honors explicit values including 0', () => {
    assert.equal(resolveNodeJoinGraceMs({}), 10_000)
    assert.equal(resolveNodeJoinGraceMs({ HELMX_NODE_JOIN_GRACE_MS: '0' }), 0)
    assert.equal(resolveNodeJoinGraceMs({ HELMX_NODE_JOIN_GRACE_MS: '2500' }), 2_500)
  })

  it('fails loudly on invalid values instead of silently coercing', () => {
    assert.equal(resolveNodeJoinGraceMs({ HELMX_NODE_JOIN_GRACE_MS: '' }), 10_000, 'empty string counts as unset')
    for (const bad of ['-1', 'abc', '1.5']) {
      assert.throws(() => resolveNodeJoinGraceMs({ HELMX_NODE_JOIN_GRACE_MS: bad }), /HELMX_NODE_JOIN_GRACE_MS/)
    }
  })
})

// ---------------------------------------------------------------------------
// Integration: listen-before-start HTTP gate + restart node-join grace
// ---------------------------------------------------------------------------

describe('startup node-join grace (restart integration)', () => {
  it('503 hub_starting gates API routes (auth/status exempt) while the kernel is not started', async () => {
    const dataDir = join(rootDir, 'http-gate')
    const { models } = makeFauxModels()
    const kernel = await KernelRuntime.open({
      execution: createEnvFabric,
      platform: createPlatform,
      dataDir,
      cwd: dataDir,
      model: 'faux/faux-1',
      models: models as never,
      autoResume: false,
    })
    const hub = await startHub({ kernel: kernel as never, port: 0 })
    try {
      const gated = await fetch(`${hub.url}/api/conversations`)
      assert.equal(gated.status, 503)
      const body = (await gated.json()) as { error: { code: string } }
      assert.equal(body.error.code, 'hub_starting')

      const probe = await fetch(`${hub.url}/api/auth/status`)
      assert.equal(probe.status, 200)

      await kernel.start()
      const open = await fetch(`${hub.url}/api/conversations`)
      assert.notEqual(open.status, 503, 'gate lifts once the kernel is started')
      assert.equal(open.status, 401, 'normal auth boundary resumes after the gate')
    } finally {
      await hub.close()
      await kernel.close()
    }
  })

  it('kernel.start() holds recovery for a registered offline node with interrupted live work, then proceeds once it reconnects', async () => {
    const dataDir = join(rootDir, 'restart-race')
    await mkdir(dataDir, { recursive: true })
    const nodeDataDir = join(rootDir, 'restart-race-node')
    const workDir = join(rootDir, 'restart-race-work')
    await mkdir(nodeDataDir, { recursive: true })
    await mkdir(workDir, { recursive: true })

    // ---- Phase 1 (child process): register the node token, create a remote-bound conversation,
    // start a slow streaming turn, then SIGKILL mid-run (real crash artifact). ----
    const out = await spawnSigkillSeeder(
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
for (let i = 0; i < 400; i++) {
  await delay(10)
  if (kernel.conversations.getConversation(conv.id).status === 'working') break
}
assert.ok(kernel.conversations.getConversation(conv.id).status === 'working', '回合应在强杀前处于 working')
await kernel.documentStore.flush()
await new Promise((resolve) => process.stdout.write('NODE_TOKEN=' + issued.token + ',CONV=' + conv.id + '\\n', resolve))
process.kill(process.pid, 'SIGKILL')
`,
      { HELMX_DATA_DIR: dataDir, HELMX_WORK_DIR: workDir },
    )
    const match = /NODE_TOKEN=([^\s,]+),CONV=(\d+)/.exec(out)
    assert.ok(match, `seeder 输出异常: ${out.slice(-500)}`)
    const nodeToken = match[1]
    const convId = Number(match[2])

    // ---- Phase 2 (this process): reopen on the same dataDir, listen first, verify the gate,
    // then confirm kernel.start() holds recovery until the node daemon reconnects. ----
    const fauxFast = fauxProvider()
    fauxFast.setResponses([fauxAssistantMessage('GRACE_RECOVERED_OK')])
    const kernel = await KernelRuntime.open({
      execution: createEnvFabric,
      platform: createPlatform,
      dataDir,
      cwd: dataDir,
      model: 'faux/faux-1',
      providers: [fauxFast.provider],
      autoResume: false,
      nodeJoinGraceMs: 8_000,
    })
    const hub = await startHub({ kernel: kernel as never, port: 0 })
    let daemon: NodeDaemon | undefined
    try {
      assert.equal(kernel.started, false)
      const gated = await fetch(`${hub.url}/api/conversations`)
      assert.equal(gated.status, 503, 'API gated while pre-start even with recovery-dependent work pending')

      // Recovery holds: with the registered node offline and the interrupted conversation bound to
      // it, start() must not settle before the node reconnects (no plugins registered, so without
      // the grace this resolves near-instantly).
      const startedAt = Date.now()
      const startPromise = kernel.start()
      await delay(200)
      assert.equal(kernel.started, false, 'grace must hold recovery while the node is offline')

      daemon = await createNodeDaemon({
        hubUrl: hub.url,
        identity: { nodeId: 'grace-node', token: nodeToken! },
        dataDir: nodeDataDir,
        reconnectBaseDelayMs: 100,
        reconnectMaxDelayMs: 400,
        log: () => undefined,
      })
      assert.ok(await daemon.waitUntilRegistered(), 'daemon should reconnect promptly')

      await startPromise
      const elapsed = Date.now() - startedAt
      assert.ok(elapsed >= 150, `start() should have waited for the node (elapsed ${elapsed}ms)`)
      assert.equal(kernel.started, true)
      assert.equal(kernel.envFabric.isOnline('grace-node'), true)

      // The interrupted turn re-drove against the reconnected world and completed.
      for (let i = 0; i < 300; i++) {
        await delay(20)
        const status = kernel.conversations.getConversation(convId).status
        if (status !== 'working' && status !== 'blocked') break
      }
      const finalStatus = kernel.conversations.getConversation(convId).status
      assert.ok(finalStatus !== 'working' && finalStatus !== 'blocked', `re-driven turn should settle (status=${finalStatus})`)
      const lastText = await kernel.conversations.getLastAssistantText(convId)
      assert.ok(lastText.includes('GRACE_RECOVERED_OK'), `re-drive should complete with the fast response: ${lastText.slice(0, 120)}`)
    } finally {
      await daemon?.close()
      await hub.close()
      await kernel.close()
    }
  })

  it('plugin recoveryNodeIds() holds kernel.start() until registered offline node reconnects even when all conversations are idle', async () => {
    const dataDir = join(rootDir, 'plugin-grace-hold')
    const nodeDataDir = join(rootDir, 'plugin-grace-hold-node')
    await mkdir(dataDir, { recursive: true })
    await mkdir(nodeDataDir, { recursive: true })

    const { models } = makeFauxModels()
    const kernel = await KernelRuntime.open({
      execution: createEnvFabric,
      platform: createPlatform,
      dataDir,
      cwd: dataDir,
      model: 'faux/faux-1',
      models: models as never,
      autoResume: false,
      nodeJoinGraceMs: 8_000,
    })

    // Reject non-function recoveryNodeIds at registration boundary (400 invalid_service_spec).
    await assert.rejects(
      kernel.plugins.register({
        id: 'ext:invalid-recovery-spec',
        definePlugin(ctx) {
          ctx.service({
            id: 'bad',
            start() {},
            stop() {},
            recoveryNodeIds: 'not-a-function' as unknown as () => Iterable<string>,
          })
        },
      }),
      (err: unknown) => err instanceof HelmxError && err.code === 'invalid_service_spec' && err.status === 400,
    )

    const issued = await kernel.nodes.issueNodeToken('plugin-grace-node')
    const events: string[] = []
    let prepared = false
    let prepareCount = 0
    let startSawOnline = false
    let reconcileSawOnline = false

    const probePlugin: PluginDefinition = {
      id: 'ext:recovery-grace-probe',
      definePlugin(ctx) {
        ctx.service({
          id: 'probe',
          prepare() {
            prepareCount += 1
            prepared = true
            events.push(`prepare:online=${ctx.host.nodeIpc.isOnline('plugin-grace-node')}`)
          },
          recoveryNodeIds() {
            events.push(`recoveryNodeIds:prepared=${prepared}:online=${ctx.host.nodeIpc.isOnline('plugin-grace-node')}`)
            return prepared ? ['plugin-grace-node'] : []
          },
          start() {
            startSawOnline = ctx.host.nodeIpc.isOnline('plugin-grace-node')
            events.push(`start:online=${startSawOnline}`)
          },
          reconcile() {
            reconcileSawOnline = ctx.host.nodeIpc.isOnline('plugin-grace-node')
            events.push(`reconcile:online=${reconcileSawOnline}`)
          },
          stop() {
            prepared = false
            events.push('stop')
          },
        })
      },
    }

    await kernel.plugins.register(probePlugin)
    const hub = await startHub({ kernel: kernel as never, port: 0 })
    let daemon: NodeDaemon | undefined
    try {
      // All conversations are idle; only the plugin's recoveryNodeIds() declares the offline node.
      for (const conv of kernel.conversations.listConversations()) {
        assert.equal(conv.status, 'idle')
      }

      const startedAt = Date.now()
      const startPromise = kernel.start()
      await delay(200)
      assert.equal(kernel.started, false, 'plugin recoveryNodeIds() must hold kernel.start() while node is offline')
      assert.equal(prepareCount, 1, 'prepare() must run before node-join-grace')
      assert.deepEqual(events, [
        'prepare:online=false',
        'recoveryNodeIds:prepared=true:online=false',
      ])

      daemon = await createNodeDaemon({
        hubUrl: hub.url,
        identity: { nodeId: 'plugin-grace-node', token: issued.token },
        dataDir: nodeDataDir,
        reconnectBaseDelayMs: 100,
        reconnectMaxDelayMs: 400,
        log: () => undefined,
      })
      assert.ok(await daemon.waitUntilRegistered(), 'daemon should reconnect promptly')

      await startPromise
      const elapsed = Date.now() - startedAt
      assert.ok(elapsed >= 150, `start() should have waited for plugin-declared node (elapsed ${elapsed}ms)`)
      assert.equal(kernel.started, true)
      assert.equal(prepareCount, 1, 'start() must NOT re-run prepare() after PluginHost.prepare()')
      assert.equal(startSawOnline, true)
      assert.equal(reconcileSawOnline, true)
      assert.deepEqual(events, [
        'prepare:online=false',
        'recoveryNodeIds:prepared=true:online=false',
        'start:online=true',
        'reconcile:online=true',
      ])

      // Stopping PluginHost resets host-level servicesPrepared so a newly registered plugin
      // prepares cleanly on the next prepare(), while already-prepared services stay idempotent.
      await kernel.plugins.stop()
      let latePrepareCount = 0
      await kernel.plugins.register({
        id: 'ext:late-after-stop',
        definePlugin(ctx) {
          ctx.service({
            id: 'late',
            prepare() {
              latePrepareCount += 1
            },
            start() {},
            stop() {},
          })
        },
      })
      await kernel.plugins.prepare()
      assert.equal(prepareCount, 1, 'already-prepared service stays idempotent across stop/prepare')
      assert.equal(latePrepareCount, 1, 'newly registered service prepares cleanly after stop()')
      await kernel.plugins.start()
      assert.equal(latePrepareCount, 1, 'start() after re-prepare must stay idempotent')
    } finally {
      await daemon?.close()
      await hub.close()
      await kernel.close()
    }
  })

  it('isolates throwing/invalid/unregistered/local recoveryNodeIds() with redacted diagnostics and zero startup stall', async () => {
    const dataDir = join(rootDir, 'plugin-grace-fault-isolation')
    await mkdir(dataDir, { recursive: true })
    const secretValue = 'SECRET_RECOVERY_PROBE_TOKEN_987654'
    const diagnostics: KernelDiagnosticEvent[] = []
    const { models } = makeFauxModels()
    const kernel = await KernelRuntime.open({
      execution: createEnvFabric,
      platform: createPlatform,
      dataDir,
      cwd: dataDir,
      model: 'faux/faux-1',
      models: models as never,
      autoResume: false,
      nodeJoinGraceMs: 5_000,
      onDiagnostic: (event) => diagnostics.push(event),
    })
    kernel.stash.addRedaction(secretValue)
    try {
      await kernel.plugins.register({
        id: 'ext:recovery-throws',
        definePlugin(ctx) {
          ctx.service({
            id: 'thrower',
            start() {},
            stop() {},
            recoveryNodeIds() {
              throw new Error(`recovery scan failed with ${secretValue}`)
            },
          })
        },
      })
      await kernel.plugins.register({
        id: 'ext:recovery-invalid-string',
        definePlugin(ctx) {
          ctx.service({
            id: 'str-return',
            start() {},
            stop() {},
            // Bare string is technically Iterable<string> in JS and must be rejected as invalid.
            recoveryNodeIds: () => 'remote-node' as unknown as Iterable<string>,
          })
        },
      })
      await kernel.plugins.register({
        id: 'ext:recovery-invalid-non-iterable',
        definePlugin(ctx) {
          ctx.service({
            id: 'num-return',
            start() {},
            stop() {},
            recoveryNodeIds: () => 42 as unknown as Iterable<string>,
          })
        },
      })
      await kernel.plugins.register({
        id: 'ext:recovery-invalid-element',
        definePlugin(ctx) {
          ctx.service({
            id: 'bad-elem',
            start() {},
            stop() {},
            recoveryNodeIds: () => ['valid-ish', 99 as unknown as string],
          })
        },
      })
      await kernel.plugins.register({
        id: 'ext:recovery-non-waiting-ids',
        definePlugin(ctx) {
          ctx.service({
            id: 'non-wait',
            start() {},
            stop() {},
            recoveryNodeIds: () => ['local', '', '   ', 'unregistered-ghost-node'],
          })
        },
      })

      const startedAt = Date.now()
      await kernel.start()
      const elapsed = Date.now() - startedAt
      assert.equal(kernel.started, true)
      assert.ok(elapsed < 2_000, `unregistered/local/invalid recoveryNodeIds must not stall startup (elapsed ${elapsed}ms)`)

      const recoveryDiags = diagnostics.filter((d) => d.source === 'plugins.recovery_nodes')
      assert.equal(recoveryDiags.length, 4, `expected 4 isolated diagnostics, got ${JSON.stringify(recoveryDiags)}`)
      for (const diag of recoveryDiags) {
        assert.equal(diag.message.includes(secretValue), false, 'secret must be redacted from diagnostic message')
        assert.equal(diag.error?.includes(secretValue) ?? false, false, 'secret must be redacted from diagnostic error')
      }
      assert.ok(
        recoveryDiags.some((d) => d.message.includes('ext:recovery-throws') && d.message.includes('[REDACTED]')),
        'throwing plugin diagnostic should include redacted error detail',
      )
    } finally {
      await kernel.close()
    }
  })
})

/**
 * Spawn a child running `scriptBody` via built `dist/` (or tsx fallback); resolve stdout on a forced
 * kill, fail otherwise. The seeder prints its `NODE_TOKEN=...` ready line and then self-kills with
 * SIGKILL as its very last statement, so on Windows (TerminateProcess: code=1, signal=null) the
 * ready line is the evidence that the exit was the kill and not an earlier crash.
 */
function spawnSigkillSeeder(scriptBody: string, extraEnv: Record<string, string>): Promise<string> {
  const ext = SEEDER_USE_DIST ? 'mjs' : 'mts'
  const scriptPath = join(rootDir, `seeder-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`)
  writeFileSync(scriptPath, scriptBody, 'utf-8')
  const args = SEEDER_USE_DIST ? [scriptPath] : [...tsxDirectArgs(), scriptPath]
  const child: ChildProcess = spawn(process.execPath, args, {
    cwd: KERNEL_DIR,
    env: {
      ...process.env,
      HELMX_DATA_DIR: extraEnv.HELMX_DATA_DIR,
      HELMX_WORK_DIR: extraEnv.HELMX_WORK_DIR,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return new Promise<string>((resolve, reject) => {
    let out = ''
    let err = ''
    let readySeen = false
    child.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf-8')
      if (out.includes('NODE_TOKEN=')) readySeen = true
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      err += chunk.toString('utf-8')
    })
    child.on('exit', (code, signal) => {
      if (isForcedKillExit({ code, signal }, { readySeen })) resolve(out)
      else reject(new Error(`seeder 未以 SIGKILL 结束（code=${code} signal=${signal}）:\n${out}\n${err}`))
    })
    child.on('error', reject)
    setTimeout(
      () => {
        child.kill('SIGKILL')
        reject(new Error('SIGKILL seeder 45s 超时'))
      },
      45_000,
    ).unref()
  })
}
