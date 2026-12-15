import assert from 'node:assert/strict'
import { cpSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { afterAll, describe, test } from 'vitest'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { createModels } from '@earendil-works/pi-ai/models'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { Harness, createRegistry } from '@earendil-works/pi-durable'
import type { HelmxEventFrame, PluginDefinition } from '@helmx/protocol'
import type { KernelRuntime } from '@helmx/kernel'
import { openHelmxDatabase } from '@helmx/kernel/testing'
import { createWorkflowPlugin } from '../src/workflow.js'
import { createWorktreePlugin } from '../src/worktree.js'
import { createMemoryKvStore, WorkflowService, type RunHeader } from '../src/workflow/runs/index.js'
import { cleanupDir, createGitTemplate, createTempDir, deferred, makeTempDir, openMinimalRuntime, waitFor } from './helpers/plugin-test-env.js'
import { makeWorkflowServiceHost } from './helpers/workflow-plugin-host-harness.js'
import {
  ENVFABRIC_URL, KERNEL_URL, PI_AI_FAUX_URL, PLATFORM_URL, PLUGIN_BUILD_URL,
  WORKFLOW_URL, WORKTREE_URL, readPersistedHeader, spawnSigkillSeeder,
} from './helpers/workflow-recovery-harness.js'

const ROOT = 1 as const
const gitTemplate = createGitTemplate()
let sharedSeedDir: string | undefined
let sharedSeedPromise: Promise<{ dataDir: string; childId: number }> | undefined

afterAll(async () => {
  gitTemplate.cleanup()
  if (sharedSeedDir) await cleanupDir(sharedSeedDir)
})

const seederImports = (withPlugins = false) => `import { setTimeout as delay } from 'node:timers/promises'
import { fauxAssistantMessage, fauxProvider } from ${JSON.stringify(PI_AI_FAUX_URL)}
import { createEnvFabric } from ${JSON.stringify(ENVFABRIC_URL)}
import { KernelRuntime } from ${JSON.stringify(KERNEL_URL)}
import { createPlatform } from ${JSON.stringify(PLATFORM_URL)}
${withPlugins ? `import { createPluginBuildProvider } from ${JSON.stringify(PLUGIN_BUILD_URL)}
import { createWorkflowPlugin } from ${JSON.stringify(WORKFLOW_URL)}
import { createWorktreePlugin } from ${JSON.stringify(WORKTREE_URL)}` : ''}`

async function getSharedSigkillSeed(): Promise<{ dataDir: string; childId: number }> {
  return (sharedSeedPromise ??= (async () => {
    const templateDataDir = await makeTempDir('helmx-bg-seed-tpl-')
    sharedSeedDir = templateDataDir
    const scriptDir = await makeTempDir('helmx-bg-seed-')
    try {
      const src = `${seederImports()}
const dataDir = process.env.HELMX_SEED_DIR, faux = fauxProvider({ tokensPerSecond: 1, tokenSize: { min: 1, max: 1 } })
faux.setResponses([fauxAssistantMessage('这是一段被慢速流式输出的长文本用于确保 SIGKILL 时模型回合仍在流式中')])
const kernel = await KernelRuntime.open({ execution: createEnvFabric, platform: createPlatform, dataDir, cwd: dataDir, model: 'faux/faux-1', providers: [faux.provider], autoResume: false })
let childId = 0
void kernel.agentSpawn.spawnAgent({ parentConversationId: 1, prompt: '会被打断的长任务', onResolved: (i) => { if (i.conversationId) childId = i.conversationId }, signal: AbortSignal.timeout(120_000) }).catch(() => {})
for (let i = 0; i < 1000; i++) { await delay(2); if (childId && faux.state.callCount >= 1 && kernel.conversations.listConversations().some((c) => c.id === childId && c.status === 'working')) break }
if (!childId || faux.state.callCount < 1) process.exit(3)
const now = Date.now()
kernel.kvStore.put('builtin:workflow', 'runs', 'wf_seed_real', JSON.stringify({ id: 'wf_seed_real', kind: 'subagent', name: 'subagent', conversationId: 1, status: 'running', phase: 'running', createdAt: now, updatedAt: now, notifyParentOnSettle: true, execution: { nodeId: 'local', conversationId: childId }, nodes: [{ id: 'subagent-0', kind: 'agent', label: 'subagent', status: 'running', startedAt: now, conversationId: childId }] }), now)
await kernel.kvStore.flush()
await new Promise((r) => process.stdout.write('CHILD=' + childId + '\\n', r))
process.kill(process.pid, 'SIGKILL')`
      const out = await spawnSigkillSeeder(scriptDir, src, /CHILD=\d+/, { HELMX_SEED_DIR: templateDataDir, HELMX_DATA_DIR: templateDataDir })
      const childId = Number(/CHILD=(\d+)/.exec(out)?.[1] ?? 0)
      assert.ok(childId > 1)
      return { dataDir: templateDataDir, childId }
    } finally { await cleanupDir(scriptDir) }
  })())
}

async function readOnlyInspect(dataDir: string) {
  const db = await openHelmxDatabase(dataDir)
  try {
    const probe = await Harness.open(db.storage, { models: createModels(), registry: createRegistry(), readOnly: true }, BACKGROUND_CONTEXT)
    try {
      const ins = await probe.inspect(BACKGROUND_CONTEXT)
      return { scheduling: ins.scheduling, tasks: ins.tasks.map((t) => ({ kind: t.record.kind, conversationId: Number(t.record.conversationId), abortRequested: t.record.abortRequested, status: String(t.record.state.status) })) }
    } finally { await probe.close(BACKGROUND_CONTEXT).catch(() => {}) }
  } finally { await db.close().catch(() => {}) }
}

function subscribeRootInputs(kernel: KernelRuntime) {
  const inputs: Array<{ conversationId: number; origin?: string; kind?: string }> = []
  kernel.events.subscribe((frame: HelmxEventFrame) => {
    const e = frame.event as { type?: string; conversationId?: number; entry?: { kind?: string; data?: { origin?: string; meta?: { kind?: string } } } }
    if (e.type === 'conversation.entry' && e.conversationId === ROOT && e.entry?.kind === 'helmx.input') {
      inputs.push({ conversationId: e.conversationId, origin: e.entry.data?.origin, kind: e.entry.data?.meta?.kind })
    }
  })
  return inputs
}

function readWorktreeLeases(dataDir: string): Record<string, { phase: string; info: { conversationId?: number; executionId?: string } }> {
  const db = new DatabaseSync(join(dataDir, 'state.sqlite'), { readOnly: true })
  try {
    const rows = db.prepare("SELECT key, value_json FROM helmx_plugin_kv WHERE plugin_id = 'builtin:worktree' AND namespace = 'leases'").all() as Array<{ key: string; value_json: string }>
    return Object.fromEntries(rows.map((r) => [r.key, JSON.parse(r.value_json)]))
  } finally { db.close() }
}

test('恢复顺序: prepareRecovery 先收集子会话落标记，init 才 abortConversation 并标 failed/interrupted，通知恰一次', async (t) => {
  const calls: string[] = [], settled: string[] = [], kv = createMemoryKvStore<RunHeader>(), now = Date.now()
  kv.set('wf_seed_order', {
    id: 'wf_seed_order', kind: 'subagent', name: 'subagent:worker', conversationId: ROOT, status: 'running', phase: 'running',
    createdAt: now, updatedAt: now, notifyParentOnSettle: true, agentType: 'worker',
    execution: { nodeId: 'local', conversationId: 42, effectiveCwd: '/tmp' },
    nodes: [{ id: 'subagent-0', kind: 'agent', label: 'subagent:worker', status: 'running', startedAt: now, conversationId: 42 }],
  })
  const svc = new WorkflowService({
    dataDir: createTempDir(t, 'helmx-bg-order-'), kv, autoRecoverOnRestart: false,
    host: makeWorkflowServiceHost({ getConversation: () => { throw new Error('本用例不读会话') }, abortConversationGuarded: async (id) => { calls.push(`abort:${id}`) }, onBackgroundAgentSettled: async (s) => { settled.push(`${s.id}:${s.status}`) } }),
  })
  await svc.prepareRecovery(); assert.deepEqual(calls, ['abort:42'])
  calls.length = 0; await svc.init()
  assert.equal(calls.findIndex((c) => c.startsWith('abort:')), 0)
  const h = kv.get('wf_seed_order')!
  assert.ok(h.status === 'failed' && /interrupted/.test(h.error ?? '') && h.notifiedAt !== undefined)
  assert.deepEqual(settled, ['wf_seed_order:failed'])
})

describe('后台子代理与工作流 SIGKILL 恢复（并发隔离用例）', { concurrent: true }, () => {
  test('真实恢复: SIGKILL 遗留子会话仍 paused 时 prepareRecovery 只落 abort 标记零模型调用；init 终止后父收 interrupted 报告；resume 原子会话执行新输入', async (t) => {
    const seed = await getSharedSigkillSeed(), childId = seed.childId, dataDir = createTempDir(t, 'helmx-bg-restart-')
    cpSync(seed.dataDir, dataDir, { recursive: true })

    const { kernel, faux } = await openMinimalRuntime([], { t, dataDir, autoStart: false })
    const rootInputs = subscribeRootInputs(kernel)
    assert.equal(kernel.conversations.getConversation(childId).parentConversationId, ROOT)

    faux.setResponses([fauxAssistantMessage('收到后台中断报告')])
    const prepareGate = deferred<void>(), probeOrder: string[] = []
    await kernel.plugins.register(createWorkflowPlugin())
    await kernel.plugins.register(createWorktreePlugin())
    await kernel.plugins.setConfig('builtin:workflow', { autoRecoverOnRestart: false })
    await kernel.plugins.register({
      id: 'test:restart-probe', name: '重启恢复探针',
      definePlugin(ctx) {
        ctx.service({ id: 'barrier-probe', async prepare() { probeOrder.push('prepare'); await prepareGate.promise }, async start() { probeOrder.push('start') }, async stop() {} })
        ctx.hook.onTurnSettled(() => {})
      },
    } satisfies PluginDefinition)

    const startPromise = kernel.start()
    await waitFor(() => probeOrder.includes('prepare'), { timeoutMs: 5_000, intervalMs: 5 })
    const mid = await readOnlyInspect(dataDir)
    assert.deepEqual({ sched: mid.scheduling, abort: mid.tasks.find((tk) => tk.conversationId === childId && tk.kind.includes('generation'))?.abortRequested, calls: faux.state.callCount }, { sched: 'paused', abort: true, calls: 0 })
    prepareGate.resolve(); await startPromise; await kernel.conversations.waitForIdle(ROOT).catch(() => {})

    assert.equal(faux.state.callCount, 1)
    const run = ((await kernel.plugins.invokeAction('builtin:workflow', 'runs', {})) as { runs: Array<{ id: string; status: string; error?: string }> }).runs.find((r) => r.id === 'wf_seed_real')
    assert.ok(run?.status === 'failed' && /interrupted/.test(run.error ?? ''))
    assert.equal(kernel.conversations.getConversation(childId).status, 'idle')
    assert.equal(rootInputs.filter((i) => i.origin === 'agent' && i.kind === 'subagent_report').length, 1)
    assert.deepEqual(probeOrder, ['prepare', 'start'])

    await kernel.start(); await delay(150); assert.equal(faux.state.callCount, 1)
    await kernel.conversations.abortConversationGuarded(childId, {})

    faux.setResponses([fauxAssistantMessage('续接后的新回答')])
    let resumedConv = 0
    const answer = await kernel.agentSpawn.spawnAgent({ parentConversationId: ROOT, resume: String(childId), prompt: '重启后的新输入', onResolved: (i) => { if (i.conversationId) resumedConv = i.conversationId } })
    assert.deepEqual({ resumedConv, answer, calls: faux.state.callCount }, { resumedConv: childId, answer: '续接后的新回答', calls: 2 })
  })

  test('相位自适应 guarded 中止: paused 时逐会话落持久标记且不 resume；human 归属在恢复窗口同样拒绝；start 后同方法回落普通中止语义', async (t) => {
    const seed = await getSharedSigkillSeed(), childId = seed.childId, dataDir = createTempDir(t, 'helmx-bg-restart3-')
    cpSync(seed.dataDir, dataDir, { recursive: true })
    const { kernel, faux } = await openMinimalRuntime([], { t, dataDir, autoStart: false })

    kernel.ownership.markOwnership(childId, 'human')
    await assert.rejects(() => kernel.conversations.abortConversationGuarded(childId, {}), (err: { code?: string }) => err.code === 'ownership_conflict')
    let snap = await readOnlyInspect(dataDir)
    assert.deepEqual({ abort: snap.tasks.find((tk) => tk.conversationId === childId)?.abortRequested, sched: snap.scheduling }, { abort: false, sched: 'paused' })

    kernel.ownership.markOwnership(childId, 'helmx')
    await kernel.conversations.abortConversationGuarded(childId, {})
    snap = await readOnlyInspect(dataDir)
    assert.deepEqual({ abort: snap.tasks.find((tk) => tk.conversationId === childId)?.abortRequested, sched: snap.scheduling, calls: faux.state.callCount }, { abort: true, sched: 'paused', calls: 0 })

    await kernel.start(); await kernel.conversations.abortConversationGuarded(childId, {}); await kernel.conversations.waitForIdle(childId).catch(() => {})
    assert.deepEqual({ calls: faux.state.callCount, status: kernel.conversations.getConversation(childId).status }, { calls: 0, status: 'idle' })
  })

  test('同步工作流全覆盖收敛：SIGKILL 与 graceful close() 均回收遗留原生子会话、run phase 收敛为 settled 且绝不通知父会话', async (t) => {
    const runSigkillSync = async () => {
      const sigkillDir = createTempDir(t, 'helmx-sync-sigkill-'), seedDir = createTempDir(t, 'helmx-sync-seed-')
      const out = await spawnSigkillSeeder(seedDir, `${seederImports(true)}
const dataDir = process.env.HELMX_SEED_DIR, faux = fauxProvider({ tokensPerSecond: 1, tokenSize: { min: 1, max: 1 } })
faux.setResponses([fauxAssistantMessage('这是一段慢速同步工作流输出确保在进程被强杀前子会话仍处于工作状态')])
const kernel = await KernelRuntime.open({ execution: createEnvFabric, platform: createPlatform, buildProvider: createPluginBuildProvider(), dataDir, cwd: dataDir, model: 'faux/faux-1', providers: [faux.provider], autoResume: false })
await kernel.plugins.register(createWorkflowPlugin()); await kernel.plugins.register(createWorktreePlugin()); await kernel.start()
const { run } = await kernel.plugins.invokeAction('builtin:workflow', 'run', { conversationId: 1, script: 'export const meta = { name: "sync-sigkill", description: "test" }\\nreturn await agent("slow-sync-step")' })
let childId = 0
for (let i = 0; i < 1000; i++) { await delay(2); const w = kernel.conversations.listConversations().find((c) => c.parentConversationId === 1 && c.status === 'working'); if (w && faux.state.callCount >= 1) { childId = w.id; break } }
if (!childId) process.exit(4)
await kernel.documentStore.flush(); await kernel.kvStore.flush()
await new Promise((r) => process.stdout.write('CHILD=' + childId + ',RUN=' + run.id + '\\n', r))
process.kill(process.pid, 'SIGKILL')`, /CHILD=\d+,RUN=\S+/, { HELMX_SEED_DIR: sigkillDir, HELMX_DATA_DIR: sigkillDir })
      const [, cidRaw, runId] = /CHILD=(\d+),RUN=([^\s]+)/.exec(out) ?? [], childId = Number(cidRaw ?? 0)
      assert.ok(childId > 1 && runId)

      const { kernel, faux } = await openMinimalRuntime([], { t, dataDir: sigkillDir, autoStart: false })
      const rootInputs = subscribeRootInputs(kernel)
      await kernel.plugins.register(createWorkflowPlugin()); await kernel.plugins.register(createWorktreePlugin())
      await kernel.plugins.setConfig('builtin:workflow', { autoRecoverOnRestart: false }); await kernel.start()
      const settled = ((await kernel.plugins.invokeAction('builtin:workflow', 'runs', {})) as { runs: Array<{ id: string; status: string; error?: string }> }).runs.find((r) => r.id === runId)
      assert.deepEqual({ calls: faux.state.callCount, status: kernel.conversations.getConversation(childId).status, inputs: rootInputs.length, runStatus: settled?.status }, { calls: 0, status: 'idle', inputs: 0, runStatus: 'failed' })
      assert.match(settled?.error ?? '', /interrupted/)
    }

    const runGracefulSync = async () => {
      const closeDir = createTempDir(t, 'helmx-sync-close-')
      const { kernel: k1, faux: f1 } = await openMinimalRuntime([], { t, dataDir: closeDir, autoStart: false, fauxOptions: { tokensPerSecond: 1, tokenSize: { min: 1, max: 1 } } })
      f1.setResponses([fauxAssistantMessage('优雅关停期缓慢输出的同步子会话长回复内容确保仍在执行中')])
      await k1.plugins.register(createWorkflowPlugin()); await k1.plugins.setConfig('builtin:workflow', { autoRecoverOnRestart: false }); await k1.start()
      const { run: closeRun } = (await k1.plugins.invokeAction('builtin:workflow', 'run', { conversationId: ROOT, script: 'export const meta = { name: "sync-graceful", description: "test" }\nreturn await agent("slow-sync-close")' })) as { run: { id: string } }
      let closeChildId = 0
      await waitFor(() => { const w = k1.conversations.listConversations().find((c) => c.parentConversationId === ROOT && c.status === 'working'); if (w) { closeChildId = w.id; return true } return false }, { timeoutMs: 5_000, intervalMs: 2 })
      assert.ok(closeChildId > 1); await k1.close()
      assert.deepEqual({ s: readPersistedHeader(k1, closeRun.id).status, p: readPersistedHeader(k1, closeRun.id).phase }, { s: 'aborted', p: 'cleanup_pending' })

      const { kernel: k2, faux: f2 } = await openMinimalRuntime([], { t, dataDir: closeDir, autoStart: false })
      const rootInputs2 = subscribeRootInputs(k2)
      await k2.plugins.register(createWorkflowPlugin()); await k2.start()
      assert.deepEqual({ calls: f2.state.callCount, status: k2.conversations.getConversation(closeChildId).status, inputs: rootInputs2.length, phase: readPersistedHeader(k2, closeRun.id).phase }, { calls: 0, status: 'idle', inputs: 0, phase: 'settled' })
    }

    await Promise.all([runSigkillSync(), runGracefulSync()])
  })

  test('原生 isolation:worktree SIGKILL 崩溃租约与非活跃外部 executionId 孤儿租约在重启 runtime.started 后均自动回收并放行 cleanup_worktree', async (t) => {
    const baseDir = createTempDir(t, 'helmx-wt-sigkill-'), repoDir = gitTemplate.cloneTo(join(baseDir, 'repo')), dataDir = join(baseDir, 'data'), seedDir = join(baseDir, 'seed')
    mkdirSync(dataDir, { recursive: true }); mkdirSync(seedDir, { recursive: true })

    const out = await spawnSigkillSeeder(seedDir, `import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
${seederImports(true)}
const dataDir = process.env.HELMX_SEED_DIR, faux = fauxProvider({ tokensPerSecond: 1, tokenSize: { min: 1, max: 1 } })
faux.setResponses([fauxAssistantMessage('这是一段慢速工作树隔离子代理流式文本确保进程崩溃时原生租约仍在运行中')])
const kernel = await KernelRuntime.open({ execution: createEnvFabric, platform: createPlatform, buildProvider: createPluginBuildProvider(), dataDir, cwd: process.env.HELMX_REPO_DIR, model: 'faux/faux-1', providers: [faux.provider], autoResume: false })
await kernel.plugins.register(createWorkflowPlugin()); await kernel.plugins.register(createWorktreePlugin()); await kernel.start()
const { run } = await kernel.plugins.invokeAction('builtin:workflow', 'run', { conversationId: 1, script: 'export const meta = { name: "wt-sigkill", description: "test" }\\nreturn await agent("wt-slow", { isolation: "worktree" })' })
let childId = 0
for (let i = 0; i < 1000; i++) {
  await delay(2)
  const w = kernel.conversations.listConversations().find((c) => c.parentConversationId === 1 && c.status === 'working')
  if (!w || faux.state.callCount < 1) continue
  await kernel.documentStore.flush()
  const db = new DatabaseSync(join(dataDir, 'state.sqlite'), { readOnly: true })
  try { if (db.prepare("SELECT value_json FROM helmx_plugin_kv WHERE plugin_id = 'builtin:worktree' AND namespace = 'leases'").all().some((r) => JSON.parse(r.value_json)?.info?.conversationId === w.id)) { childId = w.id; break } } finally { db.close() }
}
if (!childId) process.exit(5)
await kernel.documentStore.flush(); await kernel.kvStore.flush()
await new Promise((r) => process.stdout.write('CHILD=' + childId + ',RUN=' + run.id + '\\n', r))
process.kill(process.pid, 'SIGKILL')`, /CHILD=\d+,RUN=\S+/, { HELMX_SEED_DIR: dataDir, HELMX_REPO_DIR: repoDir, HELMX_DATA_DIR: dataDir })
    const childId = Number(/CHILD=(\d+),RUN=([^\s]+)/.exec(out)?.[1] ?? 0)
    assert.ok(childId > 1)

    let nativeLeaseKeys: string[] = []
    const preDb = await openHelmxDatabase(dataDir)
    try {
      nativeLeaseKeys = Object.entries(readWorktreeLeases(dataDir)).filter(([, l]) => l.info.conversationId === childId && l.info.executionId === undefined).map(([k]) => k)
      assert.equal(nativeLeaseKeys.length, 1)
      await preDb.db.run(
        `INSERT INTO helmx_plugin_kv (plugin_id, namespace, key, value_json, updated_at) VALUES ('builtin:worktree', 'leases', 'ext-lease-seed', ?, ?)`,
        JSON.stringify({ phase: 'running', info: { conversationId: 9999, executionId: 'herdr:pane-keep' }, worktreeId: 'wt-ext-keep', createdAt: 1 }), Date.now(),
      )
    } finally { await preDb.close() }

    // 刻意逆序注册（worktree 先于 workflow），验证 reconcileAfter 拓扑序
    const { kernel, faux } = await openMinimalRuntime([], { t, dataDir, cwd: repoDir, autoStart: false })
    await kernel.plugins.register(createWorktreePlugin()); await kernel.plugins.register(createWorkflowPlugin())
    await kernel.plugins.setConfig('builtin:workflow', { autoRecoverOnRestart: false }); await kernel.start()
    assert.deepEqual({ calls: faux.state.callCount, status: kernel.conversations.getConversation(childId).status }, { calls: 0, status: 'idle' })
    await kernel.documentStore.flush(); await kernel.kvStore.flush()
    const postLeases = readWorktreeLeases(dataDir)
    assert.deepEqual({ native: postLeases[nativeLeaseKeys[0]!], ext: postLeases['ext-lease-seed'] }, { native: undefined, ext: undefined })

    try {
      assert.equal(((await kernel.plugins.invokeAction('builtin:worktree', 'cleanup_worktree', { conversationId: childId, deleteBranch: true })) as { removed: boolean }).removed, true)
    } catch (err) {
      const code = err instanceof Error && 'code' in err ? (err as { code?: string }).code : undefined
      assert.ok(code === 'worktree_process_check_failed' || code === 'worktree_usage_unverifiable', String(err))
    }
  })
})
