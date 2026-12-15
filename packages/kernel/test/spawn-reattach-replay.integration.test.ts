/**
 * Cross-restart recovery integration tests for `PluginToolSpec.replay` and `spawnAgent(requestId + reattach.conversationId)`:
 * 1. Strong reattach boundary validation & concurrent lock (`409 subagent_in_use`, `activeSpawnExecutions` cleanup);
 * 2. `PluginToolSpec.replay: 'safe'` auto-replays across `runtime.close()` and SIGKILL while `'unsafe'` never replays;
 * 3. `spawnAgent(requestId + reattach.conversationId)` resumes in-place across `runtime.close()` (schema+gate,
 *    pre-crash structured backfill, `:schema-heal` dedup, settled plain text + title preservation) and SIGKILL
 *    with zero duplicate user entries.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from 'vitest'
import type { TranscriptContext } from '@earendil-works/pi-ai'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import type { AgentExecutionInfo, AgentGateResult } from '@helmx/protocol'
import { isForcedKillExit, registerClosableTempDir, sanitizedHostEnv } from '@helmx/test-kit/node'
import type { KernelRuntime } from '../src/runtime/index.js'
import { deferred } from './helpers.js'
import { rejectsCode } from './helpers/plugin-fixture.js'
import { openRuntime } from './helpers/runtime-fixture.js'
import { collectToolResultTexts } from './helpers/spawn-fixture.js'

const require = createRequire(import.meta.url)
const KERNEL_DIR = fileURLToPath(new URL('../', import.meta.url))
const REPO_ROOT = join(KERNEL_DIR, '..', '..')
const SEEDER_USE_DIST =
  existsSync(join(REPO_ROOT, 'packages/protocol/dist/index.js')) &&
  existsSync(join(REPO_ROOT, 'packages/env-io/dist/index.js')) &&
  existsSync(join(KERNEL_DIR, 'dist/index.js'))
const PI_AI_DIR = join(KERNEL_DIR, 'node_modules/@earendil-works/pi-ai')
const KERNEL_RUNTIME_SRC = pathToFileURL(join(KERNEL_DIR, SEEDER_USE_DIST ? 'dist/index.js' : 'src/runtime/index.ts')).href
const PLATFORM_SRC = pathToFileURL(join(KERNEL_DIR, '..', 'platform', SEEDER_USE_DIST ? 'dist/index.js' : 'src/index.ts')).href
const ENVFABRIC_SRC = pathToFileURL(join(KERNEL_DIR, '..', 'envfabric', SEEDER_USE_DIST ? 'dist/index.js' : 'src/index.ts')).href
const PI_AI_MODELS_URL = pathToFileURL(join(PI_AI_DIR, 'dist/models.js')).href
const PI_AI_FAUX_URL = pathToFileURL(join(PI_AI_DIR, 'dist/providers/faux.js')).href

let cachedTsxArgs: readonly string[] | undefined
const tsxDirectArgs = () =>
  (cachedTsxArgs ??= ['--require', require.resolve('tsx/preflight'), '--import', pathToFileURL(require.resolve('tsx')).href])

async function countUserEntries(runtime: KernelRuntime, conversationId: number): Promise<number> {
  const { entries } = await runtime.conversations.getConversationDetail(conversationId, { limit: 200 })
  assert.equal(entries.filter((e) => e.kind === 'pi.user').length, 0)
  return entries.filter((e) => e.kind === 'helmx.input').length
}

async function registerTool(
  runtime: KernelRuntime,
  pluginId: string,
  tools: Array<{ name: string; replay?: 'safe' | 'unsafe'; schema?: Record<string, unknown>; execute: (input: never) => Promise<unknown> | unknown }>,
) {
  await runtime.plugins.register({
    id: pluginId,
    name: pluginId,
    definePlugin(ctx) {
      for (const tool of tools) {
        ctx.tool({
          name: tool.name,
          description: tool.name,
          inputSchema: tool.schema ?? { type: 'object', properties: {} },
          ...(tool.replay !== undefined ? { replay: tool.replay } : {}),
          execute: tool.execute as never,
        })
      }
    },
  })
}

async function runSeederUntilSigkill(
  seedDir: string,
  dataDir: string,
  body: string,
  readyToken: string,
): Promise<void> {
  const script = `
import { appendFileSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createEnvFabric } from ${JSON.stringify(ENVFABRIC_SRC)}
import { KernelRuntime } from ${JSON.stringify(KERNEL_RUNTIME_SRC)}
import { createPlatform } from ${JSON.stringify(PLATFORM_SRC)}
import { createModels } from ${JSON.stringify(PI_AI_MODELS_URL)}
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from ${JSON.stringify(PI_AI_FAUX_URL)}
const dataDir = process.env.HELMX_DATA_DIR
const faux = fauxProvider()
const models = createModels()
models.setProvider(faux.provider)
${body}
`
  const seederPath = join(seedDir, SEEDER_USE_DIST ? 'seeder.mjs' : 'seeder.mts')
  writeFileSync(seederPath, script, 'utf8')
  const child = spawn(process.execPath, SEEDER_USE_DIST ? [seederPath] : [...tsxDirectArgs(), seederPath], {
    cwd: KERNEL_DIR,
    env: sanitizedHostEnv({ HOME: seedDir, HELMX_DATA_DIR: dataDir }),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  try {
    let stdout = '', stderr = '', killedByParent = false
    const exited = new Promise<void>((resolve, reject) => {
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString()
        if (!killedByParent && stdout.includes(readyToken)) {
          killedByParent = true
          child.kill('SIGKILL')
        }
      })
      child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
      child.on('close', (code, signal) => {
        if (killedByParent && isForcedKillExit({ code, signal }, { killedByParent: true })) resolve()
        else reject(new Error(`seeder exited unexpectedly (code=${code}, signal=${signal}, killed=${killedByParent}): ${stdout}${stderr}`.slice(0, 2000)))
      })
      child.on('error', reject)
    })
    await Promise.race([
      exited,
      delay(25_000, undefined, { ref: false }).then(() => {
        throw new Error(`seeder timed out before ${readyToken}: ${stdout}${stderr}`.slice(0, 2000))
      }),
    ])
  } finally {
    if (child.pid !== undefined) { try { child.kill('SIGKILL') } catch {} }
    child.stdout?.destroy()
    child.stderr?.destroy()
  }
}

test('spawnAgent reattach strong boundary validation: mutual exclusion, invalid ID, wrong parent, and concurrent lock', async (t) => {
  const runtimes: KernelRuntime[] = []
  const dir = await registerClosableTempDir(t, 'helmx-reattach-boundary-', async () => {
    for (const r of runtimes) await r.close().catch(() => {})
  })
  const runtime = await openRuntime(dir)
  runtimes.push(runtime)

  runtime.__faux.setResponses([fauxAssistantMessage('initial child done')])
  let childId = 0
  await runtime.agentSpawn.spawnAgent({
    parentConversationId: 1, prompt: 'initial spawn', requestId: 'req-init',
    onResolved: (info) => { childId = info.conversationId ?? 0 },
  })
  assert.ok(childId > 1)
  const convCountBefore = runtime.conversations.listConversations().length
  const callsBefore = runtime.__faux.state.callCount

  const badValidation: Array<Record<string, unknown>> = [
    { parentConversationId: 1, prompt: 'c1', requestId: 'r', resume: String(childId), reattach: { conversationId: childId } },
    { parentConversationId: 1, prompt: 'c2', requestId: 'r', fork: true, reattach: { conversationId: childId } },
    ...[0, -5, 1.5, Number.MAX_SAFE_INTEGER + 1].map((conversationId) => ({ parentConversationId: 1, prompt: 'bad', requestId: 'r', reattach: { conversationId } })),
    { parentConversationId: 1, prompt: 'empty', requestId: 'r', reattach: {} },
    { parentConversationId: 1, prompt: 'rel', requestId: 'r', reattach: { conversationId: childId, effectiveCwd: 'relative/path' } },
    { parentConversationId: 1, prompt: 'no-reqid', reattach: { conversationId: childId } },
    { parentConversationId: 1, prompt: 'exec-only', requestId: 'r', reattach: { executionId: 'pane-1' } },
  ]
  for (const req of badValidation) {
    await rejectsCode(() => runtime.agentSpawn.spawnAgent(req as never), 'validation_error', 400)
  }
  for (const [parentConversationId, conversationId] of [[1, 999999], [1, 1], [999, childId]] as const) {
    await rejectsCode(
      () => runtime.agentSpawn.spawnAgent({ parentConversationId, prompt: 'unauth', requestId: 'r', reattach: { conversationId } }),
      'not_found', 404,
    )
  }
  assert.equal(runtime.conversations.listConversations().length, convCountBefore)
  assert.equal(runtime.__faux.state.callCount, callsBefore)

  // Concurrent reattach lock: 409 subagent_in_use + activeSpawnExecutions cleanup.
  const childWorkDir = join(dir, 'slow-child')
  mkdirSync(childWorkDir, { recursive: true })
  const entered = deferred<void>()
  const gate = deferred<void>()
  await registerTool(runtime, 'test:reattach-lock', [{
    name: 'hold_tool',
    execute: async () => { entered.resolve(); await gate.promise; return 'released' },
  }])
  runtime.__faux.setResponses([
    fauxAssistantMessage([fauxToolCall('hold_tool', {}, { id: 'hold-1' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage('slow child done'),
  ])
  let slowChildId = 0
  const firstRun = runtime.agentSpawn.spawnAgent({
    parentConversationId: 1, prompt: 'run blocking', requestId: 'req-concurrent', cwd: childWorkDir,
    onResolved: (info) => { slowChildId = info.conversationId ?? 0 },
  })
  await entered.promise
  assert.ok(runtime.agentSpawn.listActiveSpawnExecutions().some((info) => info.conversationId === slowChildId))
  await rejectsCode(
    () => runtime.agentSpawn.spawnAgent({ parentConversationId: 1, prompt: 'concurrent', requestId: 'req-concurrent', reattach: { conversationId: slowChildId } }),
    'subagent_in_use', 409,
  )
  gate.resolve()
  assert.equal(await firstRun, 'slow child done')
  assert.equal(runtime.agentSpawn.listActiveSpawnExecutions().some((info) => info.conversationId === slowChildId), false)
})

test('PluginToolSpec.replay: safe replays across runtime.close() and SIGKILL; unsafe never replays', async (t) => {
  const runtimes: KernelRuntime[] = []
  const closeDir = await registerClosableTempDir(t, 'helmx-plugin-replay-close-', async () => {
    for (const r of runtimes) await r.close().catch(() => {})
  })

  // A) Graceful runtime.close() replays replay:'safe' tool.
  let firstCalls = 0, replayCalls = 0
  const enteredSafe = deferred<void>()
  const gateFirst = deferred<void>()
  const r1 = await openRuntime(closeDir, { autoResume: false })
  const keySchema = { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] }
  await registerTool(r1, 'test:replay-close', [{
    name: 'safe_lookup', replay: 'safe', schema: keySchema,
    execute: async (input: { key: string }) => { firstCalls += 1; enteredSafe.resolve(); await gateFirst.promise; return `never:${input.key}` },
  }])
  await r1.start()
  r1.__faux.setResponses([fauxAssistantMessage([fauxToolCall('safe_lookup', { key: 'alpha' }, { id: 'plugin-call-1' })], { stopReason: 'toolUse' })])
  void r1.conversations.submitInput(1, 'invoke safe plugin tool').catch(() => {})
  await enteredSafe.promise
  const closing = r1.close()
  await delay(60)
  gateFirst.resolve()
  await closing
  assert.equal(firstCalls, 1)

  let capturedCtx: TranscriptContext | undefined
  const r2 = await openRuntime(closeDir, { autoResume: false })
  runtimes.push(r2)
  r2.__faux.setResponses([(ctx) => { capturedCtx = ctx; return fauxAssistantMessage('safe plugin tool replayed cleanly') }])
  await registerTool(r2, 'test:replay-close', [{
    name: 'safe_lookup', replay: 'safe', schema: keySchema,
    execute: async (input: { key: string }) => { replayCalls += 1; return `SAFE_REPLAYED:${input.key}` },
  }])
  await r2.start()
  await r2.conversations.waitForIdle(1)
  assert.equal(replayCalls, 1)
  assert.equal(await r2.conversations.getLastAssistantText(1), 'safe plugin tool replayed cleanly')
  assert.ok(collectToolResultTexts(capturedCtx).some((tr) => !tr.isError && tr.text.includes('SAFE_REPLAYED:alpha')))

  // B) Real SIGKILL crash: safe replays once, unsafe never replays.
  const killDir = mkdtempSync(join(tmpdir(), 'helmx-plugin-replay-sigkill-'))
  const seedDir = mkdtempSync(join(tmpdir(), 'helmx-plugin-replay-seed-'))
  t.onTestFinished(() => { rmSync(seedDir, { recursive: true, force: true }); rmSync(killDir, { recursive: true, force: true }) })
  const safeMarker = join(killDir, 'safe_runs.txt')
  const unsafeMarker = join(killDir, 'unsafe_runs.txt')

  await runSeederUntilSigkill(
    seedDir, killDir,
    `
faux.setResponses([fauxAssistantMessage([
  fauxToolCall('plugin_safe', { item: 'k1' }, { id: 'sigkill-safe-1' }),
  fauxToolCall('plugin_unsafe', { item: 'u1' }, { id: 'sigkill-unsafe-1' }),
], { stopReason: 'toolUse' })])
const runtime = await KernelRuntime.open({ execution: createEnvFabric, platform: createPlatform, dataDir, cwd: dataDir, model: 'faux/faux-1', models, autoResume: false })
const itemSchema = { type: 'object', properties: { item: { type: 'string' } }, required: ['item'] }
await runtime.plugins.register({
  id: 'test:replay-sigkill', name: 'SIGKILL check',
  definePlugin(ctx) {
    ctx.tool({ name: 'plugin_safe', description: 'safe', inputSchema: itemSchema, replay: 'safe', execute: async (i) => { appendFileSync(join(dataDir, 'safe_runs.txt'), 's'); await new Promise(() => {}); return i.item } })
    ctx.tool({ name: 'plugin_unsafe', description: 'unsafe', inputSchema: itemSchema, replay: 'unsafe', execute: async (i) => { appendFileSync(join(dataDir, 'unsafe_runs.txt'), 'u'); await new Promise(() => {}); return i.item } })
  },
})
await runtime.start()
void runtime.conversations.submitInput(1, 'run safe and unsafe in parallel').catch(() => {})
const deadline = Date.now() + 15000
while ((!existsSync(join(dataDir, 'safe_runs.txt')) || !existsSync(join(dataDir, 'unsafe_runs.txt'))) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 40))
process.stdout.write('READY_PLUGIN_TOOLS\\n')
await new Promise(() => {})
`,
    'READY_PLUGIN_TOOLS',
  )
  assert.deepEqual([readFileSync(safeMarker, 'utf8'), readFileSync(unsafeMarker, 'utf8')], ['s', 'u'])

  let sigkillCtx: TranscriptContext | undefined
  const recovered = await openRuntime(killDir, { autoResume: false })
  try {
    recovered.__faux.setResponses([(ctx) => { sigkillCtx = ctx; return fauxAssistantMessage('SIGKILL replay verified') }])
    const itemSchema = { type: 'object', properties: { item: { type: 'string' } }, required: ['item'] }
    await registerTool(recovered, 'test:replay-sigkill', [
      { name: 'plugin_safe', replay: 'safe', schema: itemSchema, execute: (i: { item: string }) => { appendFileSync(safeMarker, 's'); return `SIGKILL_SAFE_OK:${i.item}` } },
      { name: 'plugin_unsafe', replay: 'unsafe', schema: itemSchema, execute: (i: { item: string }) => { appendFileSync(unsafeMarker, 'u'); return `SHOULD_NOT_RUN:${i.item}` } },
    ])
    await recovered.start()
    await recovered.conversations.waitForIdle(1)
    assert.deepEqual([readFileSync(safeMarker, 'utf8'), readFileSync(unsafeMarker, 'utf8')], ['ss', 'u'])
    assert.equal(await recovered.conversations.getLastAssistantText(1), 'SIGKILL replay verified')
    const results = collectToolResultTexts(sigkillCtx)
    assert.ok(results.some((tr) => !tr.isError && tr.text.includes('SIGKILL_SAFE_OK:k1')))
    assert.ok(results.some((tr) => tr.isError && /interrupted/i.test(tr.text)))
  } finally {
    await recovered.close()
  }
})

test('spawnAgent(requestId + reattach.conversationId) resumes in-place across runtime.close() (schema+gate / pre-crash backfill / heal / plain)', async (t) => {
  const schema = {
    type: 'object',
    properties: { status: { type: 'string' }, count: { type: 'integer' } },
    required: ['status', 'count'],
    additionalProperties: false,
  } as Record<string, unknown>

  const runtimes: KernelRuntime[] = []
  const closeAll = async () => { for (const r of runtimes) await r.close().catch(() => {}) }

  async function runCloseAndReattachScenario(opts: {
    prefix: string
    pluginId: string
    toolName: string
    firstResponses: Parameters<KernelRuntime['__faux' & never]> extends never ? unknown[] : never
    secondResponses: unknown[]
    spawnReq: Record<string, unknown>
    reattachBeforeStart?: boolean
    setupDir?: (dir: string) => Record<string, unknown>
  }) {
    const dir = await registerClosableTempDir(t, opts.prefix, closeAll)
    const extraReq = opts.setupDir?.(dir) ?? {}
    const entered = deferred<void>()
    const gate = deferred<void>()

    const r1 = await openRuntime(dir, { autoResume: false })
    runtimes.push(r1)
    await registerTool(r1, opts.pluginId, [{
      name: opts.toolName, replay: 'safe',
      execute: async () => { entered.resolve(); await gate.promise; return 'paused' },
    }])
    await r1.start()
    r1.__faux.setResponses(opts.firstResponses as never)
    let childId = 0
    const spawn1 = r1.agentSpawn.spawnAgent({
      parentConversationId: 1,
      ...opts.spawnReq,
      ...extraReq,
      onResolved: (info: AgentExecutionInfo) => { childId = info.conversationId ?? 0 },
    } as never).catch(() => undefined)
    await entered.promise
    assert.ok(childId > 1)
    const closing = r1.close()
    await delay(60)
    gate.resolve()
    await closing
    await spawn1

    const r2 = await openRuntime(dir, { autoResume: false })
    runtimes.push(r2)
    r2.__faux.setResponses(opts.secondResponses as never)
    await registerTool(r2, opts.pluginId, [{ name: opts.toolName, replay: 'safe', execute: () => 'resumed_ok' }])
    let resolved: AgentExecutionInfo | undefined
    let gateRes: AgentGateResult | undefined
    const doReattach = () =>
      r2.agentSpawn.spawnAgent({
        parentConversationId: 1,
        ...opts.spawnReq,
        reattach: { conversationId: childId },
        onResolved: (info: AgentExecutionInfo) => { resolved = info },
        onGateResult: (g: AgentGateResult) => { gateRes = g },
      } as never)
    let result: unknown
    if (opts.reattachBeforeStart) {
      const p = doReattach()
      await r2.start()
      result = await p
    } else {
      await r2.start()
      result = await doReattach()
    }
    return { dir, r2, childId, result, resolved, gateRes }
  }

  // Scenario 1: schema + gate, reattach attached before start().
  const s1 = await runCloseAndReattachScenario({
    prefix: 'helmx-reattach-close-schema-',
    pluginId: 'test:pause-helper',
    toolName: 'safe_pause',
    firstResponses: [fauxAssistantMessage([fauxToolCall('safe_pause', {}, { id: 'p1' })], { stopReason: 'toolUse' })],
    secondResponses: [
      fauxAssistantMessage([fauxToolCall('register_structured_output', { output: { status: 'resumed', count: 7 } })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('structured submission completed'),
    ],
    spawnReq: { prompt: 'produce structured status', requestId: 'req-close-schema-1', schema, gate: 'test -f gate-ok.txt' },
    reattachBeforeStart: true,
    setupDir: (dir) => {
      const work = join(dir, 'work-1')
      mkdirSync(work, { recursive: true })
      writeFileSync(join(work, 'gate-ok.txt'), 'ok\n', 'utf8')
      return { cwd: work }
    },
  })
  assert.deepEqual(s1.result, { status: 'resumed', count: 7 })
  assert.equal(s1.resolved?.conversationId, s1.childId)
  assert.equal(s1.resolved?.effectiveCwd, join(s1.dir, 'work-1'))
  assert.equal(s1.gateRes?.ok, true)
  assert.equal(await countUserEntries(s1.r2, s1.childId), 1)
  assert.equal(s1.r2.conversations.listConversations().length, 2)

  // Scenario 2: pre-crash register_structured_output backfill skips second :schema-heal turn.
  const s2 = await runCloseAndReattachScenario({
    prefix: 'helmx-reattach-close-prefilled-',
    pluginId: 'test:prefill-pause',
    toolName: 'after_structured_pause',
    firstResponses: [
      fauxAssistantMessage([fauxToolCall('register_structured_output', { output: { status: 'pre-crash', count: 9 } })], { stopReason: 'toolUse' }),
      fauxAssistantMessage([fauxToolCall('after_structured_pause', {}, { id: 'p2' })], { stopReason: 'toolUse' }),
    ],
    secondResponses: [fauxAssistantMessage('closing plain text without re-calling')],
    spawnReq: { prompt: 'submit structured output first', requestId: 'req-prefilled-1', schema },
  })
  assert.deepEqual(s2.result, { status: 'pre-crash', count: 9 })
  assert.equal(s2.r2.__faux.state.callCount, 1)
  assert.equal(await countUserEntries(s2.r2, s2.childId), 1)

  // Scenario 3: interrupted during :schema-heal follow-up turn; idempotent dedup (exactly 2 user entries).
  const s3 = await runCloseAndReattachScenario({
    prefix: 'helmx-reattach-close-heal-',
    pluginId: 'test:heal-pause',
    toolName: 'heal_pause',
    firstResponses: [
      fauxAssistantMessage('forgot structured tool on first turn'),
      fauxAssistantMessage([fauxToolCall('heal_pause', {}, { id: 'hp1' })], { stopReason: 'toolUse' }),
    ],
    secondResponses: [
      fauxAssistantMessage([fauxToolCall('register_structured_output', { output: { status: 'healed', count: 2 } })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('done after heal'),
    ],
    spawnReq: { prompt: 'output structured JSON', requestId: 'req-heal-close', schema },
  })
  assert.deepEqual(s3.result, { status: 'healed', count: 2 })
  assert.equal(await countUserEntries(s3.r2, s3.childId), 2)

  // Scenario 4: already-settled plain text turn before close() reads persisted text, preserves title, runs gate with 0 model calls.
  const dir4 = await registerClosableTempDir(t, 'helmx-reattach-close-plain-', closeAll)
  writeFileSync(join(dir4, 'plain-gate.txt'), 'pass\n', 'utf8')
  const r4a = await openRuntime(dir4, { autoResume: true })
  runtimes.push(r4a)
  r4a.__faux.setResponses([fauxAssistantMessage('PRE_RESTART_PLAIN_TEXT')])
  let childId4 = 0
  assert.equal(
    await r4a.agentSpawn.spawnAgent({
      parentConversationId: 1, prompt: 'plain text task', title: 'Original plain task', requestId: 'req-plain-done', cwd: dir4,
      onResolved: (info) => { childId4 = info.conversationId ?? 0 },
    }),
    'PRE_RESTART_PLAIN_TEXT',
  )
  assert.equal(r4a.conversations.getConversation(childId4).title, 'Original plain task')
  await r4a.close()

  const r4b = await openRuntime(dir4, { autoResume: true })
  runtimes.push(r4b)
  let plainGate: AgentGateResult | undefined
  assert.equal(
    await r4b.agentSpawn.spawnAgent({
      parentConversationId: 1, prompt: 'plain text task', title: 'Overwrite attempt', requestId: 'req-plain-done',
      gate: 'test -f plain-gate.txt', reattach: { conversationId: childId4 },
      onGateResult: (g) => { plainGate = g },
    }),
    'PRE_RESTART_PLAIN_TEXT',
  )
  assert.equal(r4b.conversations.getConversation(childId4).title, 'Original plain task')
  assert.equal(plainGate?.ok, true)
  assert.equal(r4b.__faux.state.callCount, 0)
  assert.equal(await countUserEntries(r4b, childId4), 1)
})

test('spawnAgent(requestId + reattach.conversationId) recovers in-place across SIGKILL (before-tool & after-tool backfill + gate)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'helmx-reattach-sigkill-'))
  const seedDir = mkdtempSync(join(tmpdir(), 'helmx-reattach-sigkill-seed-'))
  t.onTestFinished(() => { rmSync(seedDir, { recursive: true, force: true }); rmSync(dir, { recursive: true, force: true }) })
  const childWorkDir = join(dir, 'child-workspace')
  const childWorkPost = join(dir, 'work-post')
  mkdirSync(childWorkDir, { recursive: true })
  mkdirSync(childWorkPost, { recursive: true })
  writeFileSync(join(childWorkPost, 'post-gate.txt'), 'ok\n', 'utf8')
  const schema = {
    type: 'object',
    properties: { ok: { type: 'boolean' }, stage: { type: 'string' } },
    required: ['ok', 'stage'],
    additionalProperties: false,
  } as Record<string, unknown>

  await runSeederUntilSigkill(
    seedDir, dir,
    `
const childBeforeDir = join(dataDir, 'child-workspace')
const childPostDir = join(dataDir, 'work-post')
faux.setResponses(Array.from({ length: 16 }, () => (ctx) => {
  const promptText = JSON.stringify(ctx.messages.find((m) => m.role === 'user')?.content ?? '')
  const trCount = ctx.messages.filter((m) => m.role === 'toolResult').length
  if (promptText.includes('submit structured result')) {
    return trCount === 0
      ? fauxAssistantMessage([fauxToolCall('register_structured_output', { output: { ok: true, stage: 'before-sigkill' } })], { stopReason: 'toolUse' })
      : fauxAssistantMessage([fauxToolCall('bash', { command: 'touch gate_ready.txt; printf x >> bash_runs.txt; sleep 10' })], { stopReason: 'toolUse' })
  }
  return fauxAssistantMessage([fauxToolCall('bash', { command: 'printf y >> step.txt; sleep 10' })], { stopReason: 'toolUse' })
}))
const runtime = await KernelRuntime.open({ execution: createEnvFabric, platform: createPlatform, dataDir, cwd: dataDir, model: 'faux/faux-1', models, autoResume: true })
await runtime.start()
void runtime.agentSpawn.spawnAgent({
  parentConversationId: 1, prompt: 'submit structured result then run command', requestId: 'req-sigkill-reattach',
  cwd: childBeforeDir, schema: ${JSON.stringify(schema)}, gate: 'test -f gate_ready.txt',
  onResolved: (i) => writeFileSync(join(dataDir, 'child_before_id.txt'), String(i.conversationId ?? ''), 'utf8'),
}).catch(() => {})
void runtime.agentSpawn.spawnAgent({
  parentConversationId: 1, prompt: 'inspect environment then submit structured output', requestId: 'req-sigkill-post-tool',
  cwd: childPostDir, schema: ${JSON.stringify(schema)}, gate: 'test -f post-gate.txt',
  onResolved: (i) => writeFileSync(join(dataDir, 'child_post_id.txt'), String(i.conversationId ?? ''), 'utf8'),
}).catch(() => {})
const deadline = Date.now() + 15000
while ((!existsSync(join(dataDir, 'child_before_id.txt')) || !existsSync(join(dataDir, 'child_post_id.txt')) || !existsSync(join(childBeforeDir, 'bash_runs.txt')) || !existsSync(join(childPostDir, 'step.txt'))) && Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 25))
}
if (!existsSync(join(childBeforeDir, 'bash_runs.txt')) || !existsSync(join(childPostDir, 'step.txt'))) throw new Error('seeder timed out')
process.stdout.write('READY_SPAWN_KILL\\n')
await new Promise(() => {})
`,
    'READY_SPAWN_KILL',
  )

  const childId = Number(readFileSync(join(dir, 'child_before_id.txt'), 'utf8').trim())
  const postChildId = Number(readFileSync(join(dir, 'child_post_id.txt'), 'utf8').trim())
  assert.ok(Number.isSafeInteger(childId) && childId > 1 && Number.isSafeInteger(postChildId) && postChildId > 1 && postChildId !== childId)
  assert.deepEqual([readFileSync(join(childWorkDir, 'bash_runs.txt'), 'utf8'), readFileSync(join(childWorkPost, 'step.txt'), 'utf8')], ['x', 'y'])

  let seenInterruptedBash = false, f2BeforeCallCount = 0
  const recovered = await openRuntime(dir, { autoResume: false })
  try {
    recovered.__faux.setResponses(Array.from({ length: 16 }, () => (ctx) => {
      const promptText = JSON.stringify(ctx.messages.find((m) => m.role === 'user')?.content ?? '')
      if (promptText.includes('submit structured result')) {
        f2BeforeCallCount += 1
        seenInterruptedBash = collectToolResultTexts(ctx).some((r) => r.isError && /interrupted/i.test(r.text))
        return fauxAssistantMessage('finished wrapping up after SIGKILL')
      }
      const alreadyReg = ctx.messages.some((m) => m.role === 'assistant' && JSON.stringify(m.content).includes('after-sigkill'))
      return alreadyReg
        ? fauxAssistantMessage('completed after SIGKILL')
        : fauxAssistantMessage([fauxToolCall('register_structured_output', { output: { ok: true, stage: 'after-sigkill' } })], { stopReason: 'toolUse' })
    }))

    let reattachedInfo: AgentExecutionInfo | undefined
    let gateInfo: AgentGateResult | undefined
    let postGate: AgentGateResult | undefined
    const p1 = recovered.agentSpawn.spawnAgent({
      parentConversationId: 1, prompt: 'submit structured result then run command', requestId: 'req-sigkill-reattach',
      schema, gate: 'test -f gate_ready.txt', reattach: { conversationId: childId },
      onResolved: (i) => { reattachedInfo = i }, onGateResult: (g) => { gateInfo = g },
    })
    const p2 = recovered.agentSpawn.spawnAgent({
      parentConversationId: 1, prompt: 'inspect environment then submit structured output', requestId: 'req-sigkill-post-tool',
      schema, gate: 'test -f post-gate.txt', reattach: { conversationId: postChildId },
      onGateResult: (g) => { postGate = g },
    })
    await recovered.start()
    const [outcome, postOutcome] = await Promise.all([p1, p2])
    assert.deepEqual(outcome, { ok: true, stage: 'before-sigkill' })
    assert.equal(seenInterruptedBash, true)
    assert.equal(readFileSync(join(childWorkDir, 'bash_runs.txt'), 'utf8'), 'x')
    assert.equal(reattachedInfo?.conversationId, childId)
    assert.equal(reattachedInfo?.effectiveCwd, childWorkDir)
    assert.equal(gateInfo?.ok, true)
    assert.equal(f2BeforeCallCount, 1)
    assert.equal(await countUserEntries(recovered, childId), 1)

    assert.deepEqual(postOutcome, { ok: true, stage: 'after-sigkill' })
    assert.equal(postGate?.ok, true)
    assert.equal(await countUserEntries(recovered, postChildId), 1)
    assert.equal(recovered.conversations.listConversations().length, 3)
  } finally {
    await recovered.close()
  }
})
