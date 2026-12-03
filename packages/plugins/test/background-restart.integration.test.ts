/**
 * 后台子代理进程重启恢复真实集成测试（tsx --test；不修改实现，只验收行为）。
 *
 * 已修复的 P1 顺序问题：重启后若先 resume 全局调度器，遗留 running 的
 * kind:'subagent' 子会话会凭旧 checkpoint 继续跑模型回合；而只把 run 标
 * failed (interrupted) 并不会停掉 SDK 里的旧任务。修复契约：
 * 1. app 在注册任何插件之前调用 workflows.prepareRecovery()；
 * 2. prepareRecovery 经 host.abortConversationGuarded(id)（调度器 paused 相位：
 *    harness.inspect 只读 + harness.abortTask 只落 abort 标记，不 resume、
 *    不等结算）逐个持久标记遗留子任务，且 human 归属被内核守卫拒绝；
 * 3. 所有插件注册后 workflows.init() 再次 await host.abortConversationGuarded
 *    （调度器已恢复，等待真实终态）让已标记子任务真正终止，再把 run 标
 *    failed (interrupted)、向父会话投递一次报告，最后才 kernel.start()。
 *
 * 诚实性纪律：遗留任务由真实 tsx 子进程打开真 KernelRuntime + 真 SQLite
 * state.sqlite，用慢速 faux 流式中途 process.kill(SIGKILL) 制造（重启前确有
 * 未完成的真实模型生成任务，checkpoint 持久在 request 阶段）；恢复侧全部走
 * 真实 SDK 路径，绝不 mock 恢复，不用 callCount 假证明。
 *
 * 环境Constraints:子进程与主进程 cwd/HELMX_DATA_DIR 全部在 mkdtemp 临时目录；
 * 全程无 Hub、无端口监听；finally 杀干净子进程并删除临时目录。
 * 每用例 timeout: 60_000；运行命令带总超时（timeout 50s tsx --test 本文件）。
 */
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { after, describe, test } from 'node:test'
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'

import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { createModels } from '@earendil-works/pi-ai/models'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { Harness, createRegistry } from '@earendil-works/pi-durable'
import { type HelmxEventFrame, type PluginDefinition } from '@helmx/protocol'

import { KernelRuntime } from '@helmx/kernel'
import { isForcedKillExit, sanitizedHostEnv } from '@helmx/test-kit/node'
import { openHelmxDatabase } from '@helmx/kernel/testing'
import { createPlatform } from '@helmx/platform'
import { createEnvFabric } from '@helmx/envfabric'
import { createWorkflowPlugin } from '../src/workflow.js'
import { createWorktreePlugin } from '../src/worktree.js'
import { createMemoryKvStore, WorkflowService, type RunHeader, type WorkflowServiceHost } from '../src/workflow/runs/index.js'
import { createGitTemplate, makeFauxProvider } from './helpers/plugin-test-env.js'

const require = createRequire(import.meta.url)
// fileURLToPath (not URL.pathname): pathname keeps a leading '/' before the drive letter on Windows
// ('/D:/...'), which resolves to a non-existent cwd and makes spawn fail with ENOENT.
const PLUGINS_PKG_DIR = fileURLToPath(new URL('../', import.meta.url))
const REPO_ROOT = resolve(PLUGINS_PKG_DIR, '../..')
const TSX_TSCONFIG_PATH = join(REPO_ROOT, 'tsconfig.dev.json')
const PI_AI_FAUX_URL = import.meta.resolve('@earendil-works/pi-ai/providers/faux')

const DIST_DEPS = [
  join(REPO_ROOT, 'packages/protocol/dist/index.js'),
  join(REPO_ROOT, 'packages/env-io/dist/index.js'),
  join(REPO_ROOT, 'packages/kernel/dist/index.js'),
  join(REPO_ROOT, 'packages/plugin-build/dist/index.js'),
  join(REPO_ROOT, 'packages/plugins/dist/workflow.js'),
  join(REPO_ROOT, 'packages/plugins/dist/worktree.js'),
]
const SEEDER_USE_DIST = DIST_DEPS.every((p) => existsSync(p))
const KERNEL_URL = SEEDER_USE_DIST
  ? pathToFileURL(join(REPO_ROOT, 'packages/kernel/dist/index.js')).href
  : import.meta.resolve('@helmx/kernel')
const PLATFORM_URL = SEEDER_USE_DIST
  ? pathToFileURL(join(REPO_ROOT, 'packages/platform/dist/index.js')).href
  : import.meta.resolve('@helmx/platform')
const ENVFABRIC_URL = SEEDER_USE_DIST
  ? pathToFileURL(join(REPO_ROOT, 'packages/envfabric/dist/index.js')).href
  : import.meta.resolve('@helmx/envfabric')
const PLUGIN_BUILD_URL = SEEDER_USE_DIST
  ? pathToFileURL(join(REPO_ROOT, 'packages/plugin-build/dist/index.js')).href
  : import.meta.resolve('@helmx/plugin-build')
const WORKFLOW_URL = pathToFileURL(
  SEEDER_USE_DIST
    ? join(REPO_ROOT, 'packages/plugins/dist/workflow.js')
    : join(REPO_ROOT, 'packages/plugins/src/workflow.ts'),
).href
const WORKTREE_URL = pathToFileURL(
  SEEDER_USE_DIST
    ? join(REPO_ROOT, 'packages/plugins/dist/worktree.js')
    : join(REPO_ROOT, 'packages/plugins/src/worktree.ts'),
).href

let cachedTsxLoaderArgs: readonly string[] | undefined
function tsxDirectArgs(): readonly string[] {
  if (cachedTsxLoaderArgs === undefined) {
    const preflight = require.resolve('tsx/preflight')
    const loader = pathToFileURL(require.resolve('tsx')).href
    cachedTsxLoaderArgs = ['--require', preflight, '--import', loader]
  }
  return cachedTsxLoaderArgs
}

function spawnSeederProcess(
  scriptDir: string,
  baseName: string,
  scriptBody: string,
  env: Record<string, string>,
): ReturnType<typeof spawn> {
  const scriptPath = join(scriptDir, `${baseName}.${SEEDER_USE_DIST ? 'mjs' : 'mts'}`)
  writeFileSync(scriptPath, scriptBody, 'utf8')
  const spawnArgs = SEEDER_USE_DIST ? [scriptPath] : [...tsxDirectArgs(), scriptPath]
  return spawn(process.execPath, spawnArgs, {
    cwd: PLUGINS_PKG_DIR,
    // sanitizedHostEnv (not a PATH-only env): Windows children need SystemRoot/etc. from the host
    // environment to start at all; only host-managed HELMX_* vars are stripped.
    env: sanitizedHostEnv({
      HOME: scriptDir,
      ...(SEEDER_USE_DIST ? {} : { TSX_TSCONFIG_PATH }),
      HELMX_WATCHDOG_INTERVAL_MS: '0',
      ...env,
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

const gitTemplate = createGitTemplate()
after(() => gitTemplate.cleanup(), { timeout: 60_000 })

/** 初始会话 id（SDK 保留 #1 承载；普通会话语义，无产品级特权）。 */
const ROOT_CONVERSATION_ID = 1 as const
const ROOT = ROOT_CONVERSATION_ID

// ---------------------------------------------------------------------------
// 用例 1（确定性单元）：prepareRecovery 先于 abortConversation / 通知
// ---------------------------------------------------------------------------

test('恢复顺序: prepareRecovery 先收集子会话落标记，init 才 abortConversation 并标 failed/interrupted，通知恰一次', { timeout: 60_000 }, async (t) => {
  const calls: string[] = []
  const kv = createMemoryKvStore<RunHeader>()
  const dataDir = mkdtempSync(join(tmpdir(), 'helmx-bg-order-'))
  t.after(() => {
    rmSync(dataDir, { recursive: true, force: true })
  }, { timeout: 60_000 })
  const CHILD = 42
  const now = Date.now()
  kv.set('wf_seed_order', {
    id: 'wf_seed_order',
    kind: 'subagent',
    name: 'subagent:worker',
    conversationId: ROOT,
    status: 'running',
    phase: 'running',
    createdAt: now,
    updatedAt: now,
    notifyParentOnSettle: true,
    agentType: 'worker',
    execution: { nodeId: 'local', conversationId: CHILD, effectiveCwd: '/tmp' },
    nodes: [{ id: 'subagent-0', kind: 'agent', label: 'subagent:worker', status: 'running', startedAt: now, conversationId: CHILD }],
  })
  const settled: string[] = []
  const host: WorkflowServiceHost = {
    spawnAgent: async () => {
      throw new Error('本用例不 spawn')
    },
    invokeAction: async () => {
      throw new Error('本用例不调用 action')
    },
    listActions: () => [],
    getConversation: () => {
      throw new Error('本用例不读会话')
    },
    abortConversationGuarded: async (id) => {
      calls.push(`abort:${id}`)
    },
    emitEvent: () => {},
    onBackgroundAgentSettled: async (summary) => {
      settled.push(`${summary.id}:${summary.status}`)
    },
  }
  const svc = new WorkflowService({ dataDir, kv, host, autoRecoverOnRestart: false })

  await svc.prepareRecovery()
  assert.deepEqual(calls, [`abort:${CHILD}`], 'prepareRecovery 必须先逐个守卫中止（paused 相位落持久 abort 标记）遗留子会话')

  calls.length = 0
  await svc.init()
  const firstAbort = calls.findIndex((c) => c.startsWith('abort:'))
  assert.ok(firstAbort === 0, `init 首个宿主调用必须是 abortConversation（实际：${calls.join(' | ')}）`)

  const header = kv.get('wf_seed_order')
  assert.ok(header !== undefined)
  assert.equal(header.status, 'failed', '遗留 running run 必须显式标 failed（不伪装 completed）')
  assert.match(header.error ?? '', /interrupted/, 'failed 原因必须是进程重启中断')
  assert.ok(header.notifiedAt !== undefined, '父会话通知必须落 notifiedAt（防重复投递）')
  assert.deepEqual(settled, ['wf_seed_order:failed'], 'onBackgroundAgentSettled 恰好补发一次 failed')
})

// ---------------------------------------------------------------------------
// 真实遗留制造：子进程真 KernelRuntime + 慢速 faux 流式中途 SIGKILL
// ---------------------------------------------------------------------------

/** 子进程 seeder 源码（真实 SDK 持久任务；dist 存在时写 .mjs 由 plain node 直跑，否则回落 tsx loader）。 */
function seederSource(kernelSrc: string, piAiFauxSrc: string, platformSrc: string, envfabricSrc: string): string {
  return `import { setTimeout as delay } from 'node:timers/promises'
import { fauxAssistantMessage, fauxProvider } from '${piAiFauxSrc}'
import { createEnvFabric } from '${envfabricSrc}'
import { KernelRuntime } from '${kernelSrc}'
import { createPlatform } from '${platformSrc}'

const dataDir = process.env.HELMX_SEED_DIR
const faux = fauxProvider({ tokensPerSecond: 1, tokenSize: { min: 1, max: 1 } })
faux.setResponses([fauxAssistantMessage('这是一段被慢速流式输出的长文本用于确保 SIGKILL 时模型回合仍在流式中')])
const kernel = await KernelRuntime.open({ execution: createEnvFabric, platform: createPlatform, dataDir, cwd: dataDir, model: 'faux/faux-1', providers: [faux.provider], autoResume: false })
// 真实原生 spawn：创建子会话并提交输入（submission 内部 resume 调度器，回合真实运行）
let childId = 0
void kernel.agentSpawn.spawnAgent({
  parentConversationId: 1,
  prompt: '执行一个会被进程重启打断的长任务',
  onResolved: (info) => { if (info.conversationId) childId = info.conversationId },
  signal: AbortSignal.timeout(120_000),
}).catch((e) => { process.stderr.write('seed spawn error: ' + e + '\\n') })
// 等子会话真正进入 working 且模型流式调用已发起（prepare/request 检查点已落盘）
for (let i = 0; i < 1000; i++) {
  await delay(2)
  if (childId && faux.state.callCount >= 1 && kernel.conversations.listConversations().some((c) => c.id === childId && c.status === 'working')) break
}
if (!childId || faux.state.callCount < 1) { process.stderr.write('seed: no child\\n'); process.exit(3) }
// 植入 startBackgroundAgent 的持久 RunHeader（新契约：写入 pluginKv 命名空间 runs）
const now = Date.now()
kernel.kvStore.put(
  'builtin:workflow',
  'runs',
  'wf_seed_real',
  JSON.stringify({
    id: 'wf_seed_real',
    kind: 'subagent',
    name: 'subagent',
    conversationId: 1,
    status: 'running',
    phase: 'running',
    createdAt: now,
    updatedAt: now,
    notifyParentOnSettle: true,
    execution: { nodeId: 'local', conversationId: childId },
    nodes: [{ id: 'subagent-0', kind: 'agent', label: 'subagent', status: 'running', startedAt: now, conversationId: childId }],
  }),
  now,
)
await kernel.kvStore.flush()
await new Promise((resolve) => process.stdout.write('CHILD=' + childId + '\\n', resolve))
process.kill(process.pid, 'SIGKILL')
`
}

let sharedSeedDir: string | undefined
let sharedSeedPromise: Promise<{ dataDir: string; childId: number }> | undefined

after(() => {
  if (sharedSeedDir) rmSync(sharedSeedDir, { recursive: true, force: true })
}, { timeout: 60_000 })

async function getSharedSigkillSeed(): Promise<{ dataDir: string; childId: number }> {
  if (sharedSeedPromise) return await sharedSeedPromise
  sharedSeedPromise = (async () => {
    const templateDataDir = mkdtempSync(join(tmpdir(), 'helmx-bg-seed-tpl-'))
    sharedSeedDir = templateDataDir
    const scriptDir = mkdtempSync(join(tmpdir(), 'helmx-bg-seed-'))
    let child: ReturnType<typeof spawn> | undefined
    try {
      child = spawnSeederProcess(scriptDir, 'seed', seederSource(KERNEL_URL, PI_AI_FAUX_URL, PLATFORM_URL, ENVFABRIC_URL), {
        HELMX_SEED_DIR: templateDataDir,
        HELMX_DATA_DIR: templateDataDir,
      })
      let childId = 0
      await Promise.race([
        new Promise<void>((resolve, reject) => {
          let out = ''
          let err = ''
          child!.stdout!.on('data', (d: Buffer) => {
            out += d.toString()
            const m = /CHILD=(\d+)/.exec(out)
            if (m) childId = Number(m[1])
          })
          child!.stderr!.on('data', (d: Buffer) => { err += d.toString() })
          child!.on('close', (code, signal) => {
            // 自杀式 process.kill(SIGKILL)：POSIX 报 code=137/signal=null；Windows 走 TerminateProcess（code=1），
            // 仅当已收到 CHILD= 就绪行（其后唯一语句就是自杀）才认定为强杀。
            if (!isForcedKillExit({ code, signal }, { readySeen: /CHILD=\d+/.test(out) })) {
              reject(new Error(`seeder 必须死于 SIGKILL（实际 code=${code} signal=${signal}）：${out}${err}`.slice(0, 2000)))
            } else resolve()
          })
          child!.on('error', reject)
        }),
        delay(30_000, undefined, { ref: false }).then(() => { throw new Error('seeder 30s 未退出') }),
      ])
      assert.ok(childId > 1, `必须拿到子会话 ID（收到 ${childId}）`)
      return { dataDir: templateDataDir, childId }
    } finally {
      if (child && child.exitCode === null && !child.killed) child.kill('SIGKILL')
      rmSync(scriptDir, { recursive: true, force: true })
    }
  })()
  return await sharedSeedPromise
}

/** 只读探针 Harness：验证 paused + abort 标记（不解锁调度器）。 */
async function readOnlyInspect(dataDir: string): Promise<{ scheduling: string; tasks: Array<{ kind: string; conversationId: number; abortRequested: boolean; status: string }> }> {
  const db = await openHelmxDatabase(dataDir)
  try {
    const probe = await Harness.open(db.storage, { models: createModels(), registry: createRegistry(), readOnly: true }, BACKGROUND_CONTEXT)
    try {
      const inspection = await probe.inspect(BACKGROUND_CONTEXT)
      return {
        scheduling: inspection.scheduling,
        tasks: inspection.tasks.map((t) => ({
          kind: t.record.kind,
          conversationId: Number(t.record.conversationId),
          abortRequested: t.record.abortRequested,
          status: String(t.record.state.status),
        })),
      }
    } finally {
      await probe.close(BACKGROUND_CONTEXT).catch(() => {})
    }
  } finally {
    await db.close().catch(() => {})
  }
}

describe('后台子代理与工作流 SIGKILL 恢复（并发隔离用例）', { concurrency: 3, timeout: 60_000 }, () => {
// ---------------------------------------------------------------------------
// 用例 2（真实端到端）：SIGKILL 遗留 -> prepareRecovery 只落标记 -> init 终止
// -> 父收 failed/interrupted -> resume 原子会话执行新输入
// ---------------------------------------------------------------------------

test('真实恢复: SIGKILL 遗留子会话仍 paused 时 prepareRecovery 只落 abort 标记零模型调用；init 终止后父收 interrupted 报告；resume 原子会话执行新输入', { timeout: 60_000 }, async (t) => {
  const seed = await getSharedSigkillSeed()
  const childId = seed.childId
  const dataDir = mkdtempSync(join(tmpdir(), 'helmx-bg-restart-'))
  cpSync(seed.dataDir, dataDir, { recursive: true })
  {
    // ---- 2) 重启进程：KernelRuntime(autoResume:false) + builtin:workflow 插件（app 同款顺序）----
    const faux = makeFauxProvider()
    const kernel = await KernelRuntime.open({ execution: createEnvFabric, platform: createPlatform, buildProvider: createPluginBuildProvider(), dataDir, cwd: dataDir, model: 'faux/faux-1', providers: [faux.provider], autoResume: false })
    t.after(async () => {
      await kernel.close().catch(() => {})
      rmSync(dataDir, { recursive: true, force: true })
    }, { timeout: 60_000 })
    const rootInputs: Array<{ conversationId: number; origin?: string; kind?: string }> = []
    kernel.events.subscribe((frame: HelmxEventFrame) => {
      const e = frame.event as { type?: string; conversationId?: number; entry?: { kind?: string; data?: { origin?: string; meta?: { kind?: string } } } }
      if (e.type === 'conversation.entry' && e.conversationId === ROOT && e.entry?.kind === 'helmx.input') {
        rootInputs.push({ conversationId: e.conversationId, origin: e.entry.data?.origin, kind: e.entry.data?.meta?.kind })
      }
    })
    assert.equal(kernel.conversations.getConversation(childId).parentConversationId, ROOT, '遗留子会话镜像与父关联必须在重启后恢复')

    // ---- 3+4) 注册 builtin:workflow 插件与探针插件（deferServices 启动屏障：
    // 注册期不启动任何服务；kernel.start() 先全局 prepare 再逐插件 start）。
    // 探针插件的 prepare 在 workflow prepareRecovery 完成后被调起并阻塞在
    // 人工闸门上：此刻断言调度器仍 paused、遗留子任务已落 abortRequested
    // 持久标记（prepare 阶段中间态，不是 init 后的最终状态）。
    faux.setResponses([fauxAssistantMessage('收到后台中断报告')])
    let releasePrepare!: () => void
    const prepareGate = new Promise<void>((resolve) => { releasePrepare = resolve })
    const probeOrder: string[] = []
    await kernel.plugins.register(createWorkflowPlugin())
    await kernel.plugins.register(createWorktreePlugin())
    await kernel.plugins.setConfig('builtin:workflow', { autoRecoverOnRestart: false })
    await kernel.plugins.register({
      id: 'test:restart-probe',
      name: '重启恢复探针',
      definePlugin(ctx) {
        ctx.service({
          id: 'barrier-probe',
          async prepare() {
            // 此刻全局屏障阶段 1 进行中：workflow 的 prepareRecovery 已完成
            //（注册顺序在前），其后的 start 尚未发生（阶段 2 未开始）。
            probeOrder.push('prepare')
            await prepareGate
          },
          async start() {
            probeOrder.push('start')
          },
          async stop() {},
        })
        ctx.hook.onTurnSettled(() => {
          // turn_settled 挂接验证插件注册路径可用；报告断言用事件订阅（下方）。
        })
      },
    } satisfies PluginDefinition)
    const startPromise = kernel.start()
    // 屏障中间：workflow prepareRecovery 已落 abort 标记，但没有任何服务 start，
    // 调度器仍 paused、零模型调用。用只读探针 Harness 验证持久中间态。
    for (let i = 0; i < 400 && !probeOrder.includes('prepare'); i++) await delay(5)
    assert.ok(probeOrder.includes('prepare'), '探针 prepare 阶段必须已进入屏障')
    const midPrepare = await readOnlyInspect(dataDir)
    assert.equal(midPrepare.scheduling, 'paused', `prepare 屏障期间调度器必须仍 paused（实际 ${midPrepare.scheduling}）`)
    const interruptedTask = midPrepare.tasks.find(
      (task) => task.conversationId === childId && task.kind.includes('generation'),
    )
    assert.ok(
      interruptedTask !== undefined && interruptedTask.abortRequested === true,
      `prepare 屏障期间遗留子任务必须已带持久 abortRequested 标记（实际 tasks=${JSON.stringify(midPrepare.tasks)}）`,
    )
    assert.equal(faux.state.callCount, 0, 'prepare 屏障期间零模型调用')
    releasePrepare()
    await startPromise
    await kernel.conversations.waitForIdle(ROOT).catch(() => {})
    assert.equal(faux.state.callCount, 1, `恢复期恰好一次模型调用（父会话报告回合；实际 ${faux.state.callCount}；旧子会话绝不能凭旧 checkpoint 复燃）`)
    const runs = (await kernel.plugins.invokeAction('builtin:workflow', 'runs', {})) as { runs: Array<{ id: string; status: string; error?: string }> }
    const run = runs.runs.find((r) => r.id === 'wf_seed_real')
    assert.ok(run, `遗留 run 应存在（实际 ${JSON.stringify(runs.runs.map((r) => r.id))}）`)
    assert.equal(run.status, 'failed', `遗留 run 必须标 failed（实际 ${run.status}）`)
    assert.match(run.error ?? '', /interrupted/, 'failed 原因必须是进程重启中断')
    assert.equal(kernel.conversations.getConversation(childId).status, 'idle', '旧子会话终态 idle（不再 working）')
    const reportInputs = rootInputs.filter((i) => i.origin === 'agent' && i.kind === 'subagent_report')
    assert.equal(reportInputs.length, 1, `父会话恰好收到一次 agent 来源中断报告（实际 ${JSON.stringify(rootInputs)}）`)
    assert.deepEqual(probeOrder, ['prepare', 'start'], `屏障顺序必须 prepare 全部完成后才 start（实际 ${JSON.stringify(probeOrder)}）`)

    // ---- 5) kernel.start() 恢复调度：旧子会话不再生成新回合 ----
    await kernel.start()
    await delay(150)
    assert.equal(faux.state.callCount, 1, 'kernel.start 后旧子会话仍不得再发起模型调用')

    // 相位自适应（专用恢复方法已删除）：调度器已 resume 后，同一
    // abortConversationGuarded 走普通中止语义（SDK abort + 等待空闲），
    // 对 idle 子会话是安全 no-op，绝不复燃旧回合，也不再需要专用 409。
    await kernel.conversations.abortConversationGuarded(childId, {})

    // ---- 6) 显式 resume 原子会话：执行新输入（新回合真实模型调用）----
    faux.setResponses([fauxAssistantMessage('续接后的新回答')])
    let resumedConv = 0
    const answer = await kernel.agentSpawn.spawnAgent({
      parentConversationId: ROOT,
      resume: String(childId),
      prompt: '重启后的新输入',
      onResolved: (info) => {
        if (info.conversationId) resumedConv = info.conversationId
      },
    })
    assert.equal(resumedConv, childId, 'resume 必须续接原子会话，绝不新建')
    assert.equal(answer, '续接后的新回答', 'resume 回合返回真实模型输出')
    assert.equal(faux.state.callCount, 2, `resume 恰好新增一次子会话模型调用（实际 ${faux.state.callCount}）`)
  }
})

// ---------------------------------------------------------------------------
// 用例 3（内核机制回归）：paused 相位 guarded 中止逐会话持久标记 + human
// 红线覆盖恢复窗口（专用 prepareInterruptedConversations 已删除，语义并入
// abortConversationGuarded 相位自适应）
// ---------------------------------------------------------------------------

test('相位自适应 guarded 中止: paused 时逐会话落持久标记且不 resume；human 归属在恢复窗口同样拒绝；start 后同方法回落普通中止语义', { timeout: 60_000 }, async (t) => {
  const seed = await getSharedSigkillSeed()
  const childId = seed.childId
  const dataDir = mkdtempSync(join(tmpdir(), 'helmx-bg-restart3-'))
  cpSync(seed.dataDir, dataDir, { recursive: true })
  {
    // 重启（不注册任何插件、autoResume:false：调度器保持 paused，恢复屏障窗口）。
    const faux = makeFauxProvider()
    const kernel = await KernelRuntime.open({ execution: createEnvFabric, platform: createPlatform, dataDir, cwd: dataDir, model: 'faux/faux-1', providers: [faux.provider], autoResume: false })
    t.after(async () => {
      await kernel.close().catch(() => {})
      rmSync(dataDir, { recursive: true, force: true })
    }, { timeout: 60_000 })

    // human 红线覆盖恢复窗口：paused 相位对 human 归属会话拒绝持久标记。
    kernel.ownership.markOwnership(childId, 'human')
    await assert.rejects(
      () => kernel.conversations.abortConversationGuarded(childId, {}),
      (err: { code?: string }) => err.code === 'ownership_conflict',
    )
    let snap = await readOnlyInspect(dataDir)
    let task = snap.tasks.find((tk) => tk.conversationId === childId)
    assert.ok(task !== undefined && task.abortRequested === false, 'human 拒绝路径绝不落 abort 标记')
    assert.equal(snap.scheduling, 'paused', 'human 拒绝路径不得唤醒调度器')

    // helmx 归属：paused 相位只落持久 abort 标记（不 resume、不等结算、零模型调用）。
    kernel.ownership.markOwnership(childId, 'helmx')
    await kernel.conversations.abortConversationGuarded(childId, {})
    snap = await readOnlyInspect(dataDir)
    task = snap.tasks.find((tk) => tk.conversationId === childId)
    assert.ok(task !== undefined && task.abortRequested === true, 'paused 相位必须落持久 abortRequested 标记')
    assert.equal(snap.scheduling, 'paused', 'paused 相位标记绝不 resume 调度器')
    assert.equal(faux.state.callCount, 0, 'paused 相位零模型调用')

    // start 后（调度器 running）：同一方法回落普通中止语义（idle 子会话为
    // 安全 no-op，绝不复燃旧回合）。
    await kernel.start()
    await kernel.conversations.abortConversationGuarded(childId, {})
    await kernel.conversations.waitForIdle(childId).catch(() => {})
    assert.equal(faux.state.callCount, 0, 'running 相位中止已标记的遗留任务仍零新增模型调用')
    assert.equal(kernel.conversations.getConversation(childId).status, 'idle', '遗留子会话终态 idle')
  }
})

// ---------------------------------------------------------------------------
// 用例 4：同步/CLI 工作流（notifyParentOnSettle 未设）在 SIGKILL 与 close() 后全覆盖收敛
// ---------------------------------------------------------------------------

test('同步工作流全覆盖收敛：SIGKILL 与 graceful close() 均回收遗留原生子会话、清 pendingChildCleanup 且绝不通知父会话', { timeout: 60_000 }, async (t) => {
  // ---- A) SIGKILL 中断同步工作流 ----
  const runSigkillSync = async (): Promise<void> => {
    const sigkillDir = mkdtempSync(join(tmpdir(), 'helmx-sync-sigkill-'))
    const seedDir = mkdtempSync(join(tmpdir(), 'helmx-sync-seed-'))
    const syncScript = `import { setTimeout as delay } from 'node:timers/promises'
import { fauxAssistantMessage, fauxProvider } from ${JSON.stringify(PI_AI_FAUX_URL)}
import { KernelRuntime } from ${JSON.stringify(KERNEL_URL)}
import { createEnvFabric } from ${JSON.stringify(ENVFABRIC_URL)}
import { createPlatform } from ${JSON.stringify(PLATFORM_URL)}
import { createPluginBuildProvider } from ${JSON.stringify(PLUGIN_BUILD_URL)}
import { createWorkflowPlugin } from ${JSON.stringify(WORKFLOW_URL)}
import { createWorktreePlugin } from ${JSON.stringify(WORKTREE_URL)}

const dataDir = process.env.HELMX_SEED_DIR
const faux = fauxProvider({ tokensPerSecond: 1, tokenSize: { min: 1, max: 1 } })
faux.setResponses([fauxAssistantMessage('这是一段慢速同步工作流输出确保在进程被强杀前子会话仍处于工作状态')])
const kernel = await KernelRuntime.open({ execution: createEnvFabric, platform: createPlatform, buildProvider: createPluginBuildProvider(), dataDir, cwd: dataDir, model: 'faux/faux-1', providers: [faux.provider], autoResume: false })
await kernel.plugins.register(createWorkflowPlugin())
await kernel.plugins.register(createWorktreePlugin())
await kernel.start()
const { run } = await kernel.plugins.invokeAction('builtin:workflow', 'run', {
  conversationId: 1,
  script: 'export const meta = { name: "sync-sigkill", description: "test" }\\nreturn await agent("slow-sync-step")',
})
let childId = 0
for (let i = 0; i < 1000; i++) {
  await delay(2)
  const working = kernel.conversations.listConversations().find((c) => c.parentConversationId === 1 && c.status === 'working')
  if (working && faux.state.callCount >= 1) {
    childId = working.id
    break
  }
}
if (!childId) process.exit(4)
await kernel.documentStore.flush()
await kernel.kvStore.flush()
await new Promise((resolve) => process.stdout.write('CHILD=' + childId + ',RUN=' + run.id + '\\n', resolve))
process.kill(process.pid, 'SIGKILL')
`
    let child: ReturnType<typeof spawn> | undefined
    let kernelAfterKill: KernelRuntime | undefined
    t.after(async () => {
      if (child && child.exitCode === null && !child.killed) child.kill('SIGKILL')
      await kernelAfterKill?.close().catch(() => {})
      rmSync(seedDir, { recursive: true, force: true })
      rmSync(sigkillDir, { recursive: true, force: true })
    }, { timeout: 60_000 })

    try {
      child = spawnSeederProcess(seedDir, 'sync-seed', syncScript, {
        HELMX_SEED_DIR: sigkillDir,
        HELMX_DATA_DIR: sigkillDir,
      })
      let childId = 0
      let runId = ''
      await Promise.race([
        new Promise<void>((resolve, reject) => {
          let out = ''
          let err = ''
          child!.stdout!.on('data', (d: Buffer) => {
            out += d.toString()
            const m = /CHILD=(\d+),RUN=([^\s]+)/.exec(out)
            if (m) {
              childId = Number(m[1])
              runId = m[2]!
            }
          })
          child!.stderr!.on('data', (d: Buffer) => { err += d.toString() })
          child!.on('close', (code, signal) => {
            if (isForcedKillExit({ code, signal }, { readySeen: /CHILD=\d+,RUN=\S+/.test(out) })) resolve()
            else reject(new Error(`sync seeder exit code=${code} signal=${signal}: ${out}${err}`.slice(0, 2000)))
          })
          child!.on('error', reject)
        }),
        delay(30_000, undefined, { ref: false }).then(() => {
          throw new Error('sync seeder 30s 未退出')
        }),
      ])
      assert.ok(childId > 1 && runId !== '')

      const faux = makeFauxProvider()
      const kernel = await KernelRuntime.open({
        execution: createEnvFabric,
        platform: createPlatform,
        buildProvider: createPluginBuildProvider(),
        dataDir: sigkillDir,
        cwd: sigkillDir,
        model: 'faux/faux-1',
        providers: [faux.provider],
        autoResume: false,
      })
      kernelAfterKill = kernel
      const rootInputs: unknown[] = []
      kernel.events.subscribe((frame: HelmxEventFrame) => {
        const e = frame.event as { type?: string; conversationId?: number; entry?: { kind?: string } }
        if (e.type === 'conversation.entry' && e.conversationId === ROOT && e.entry?.kind === 'helmx.input') {
          rootInputs.push(e.entry)
        }
      })
      await kernel.plugins.register(createWorkflowPlugin())
      await kernel.plugins.register(createWorktreePlugin())
      await kernel.plugins.setConfig('builtin:workflow', { autoRecoverOnRestart: false })
      await kernel.start()

      assert.equal(faux.state.callCount, 0, '同步工作流重启恢复不得新增模型调用（子会话与父会话均零调用）')
      assert.equal(kernel.conversations.getConversation(childId).status, 'idle', '同步工作流遗留子会话必须收敛为 idle')
      assert.equal(rootInputs.length, 0, '同步工作流恢复不得向父会话投递通知')
      const runs = (await kernel.plugins.invokeAction('builtin:workflow', 'runs', {})) as {
        runs: Array<{ id: string; status: string; error?: string }>
      }
      const settled = runs.runs.find((r) => r.id === runId)
      assert.equal(settled?.status, 'failed')
      assert.match(settled?.error ?? '', /interrupted/)
    } finally {
      if (child && child.exitCode === null && !child.killed) child.kill('SIGKILL')
    }
  }

  // ---- B) graceful kernel.close() 中断同步工作流 ----
  const runGracefulSync = async (): Promise<void> => {
    const closeDir = mkdtempSync(join(tmpdir(), 'helmx-sync-close-'))
    const fauxC1 = makeFauxProvider({ tokensPerSecond: 1, tokenSize: { min: 1, max: 1 } })
    fauxC1.setResponses([fauxAssistantMessage('优雅关停期缓慢输出的同步子会话长回复内容确保仍在执行中')])
    const k1 = await KernelRuntime.open({
      execution: createEnvFabric,
      platform: createPlatform,
      buildProvider: createPluginBuildProvider(),
      dataDir: closeDir,
      cwd: closeDir,
      model: 'faux/faux-1',
      providers: [fauxC1.provider],
      autoResume: false,
    })
    let k2: KernelRuntime | undefined
    t.after(async () => {
      await k1.close().catch(() => {})
      await k2?.close().catch(() => {})
      rmSync(closeDir, { recursive: true, force: true })
    }, { timeout: 60_000 })
    await k1.plugins.register(createWorkflowPlugin())
    await k1.plugins.setConfig('builtin:workflow', { autoRecoverOnRestart: false })
    await k1.start()

    const { run: closeRun } = (await k1.plugins.invokeAction('builtin:workflow', 'run', {
      conversationId: ROOT,
      script: 'export const meta = { name: "sync-graceful", description: "test" }\nreturn await agent("slow-sync-close")',
    })) as { run: { id: string } }
    let closeChildId = 0
    for (let i = 0; i < 1000; i++) {
      await delay(2)
      const working = k1.conversations.listConversations().find((c) => c.parentConversationId === ROOT && c.status === 'working')
      if (working) {
        closeChildId = working.id
        break
      }
    }
    assert.ok(closeChildId > 1, '同步子会话必须进入 working')
    await k1.close()

    const kvEntryAfterClose = k1.kvStore.get('builtin:workflow', 'runs', closeRun.id)
    assert.ok(kvEntryAfterClose !== undefined, 'close 后 runs KV 应含该 RunHeader')
    const headerAfterClose = JSON.parse(kvEntryAfterClose.valueJson) as { status?: string; phase?: string }
    assert.equal(headerAfterClose.status, 'aborted')
    assert.equal(headerAfterClose.phase, 'cleanup_pending', 'host closing 时存在子会话必须落 phase=cleanup_pending')

    const fauxC2 = makeFauxProvider()
    k2 = await KernelRuntime.open({
      execution: createEnvFabric,
      platform: createPlatform,
      buildProvider: createPluginBuildProvider(),
      dataDir: closeDir,
      cwd: closeDir,
      model: 'faux/faux-1',
      providers: [fauxC2.provider],
      autoResume: false,
    })
    const rootInputs2: unknown[] = []
    k2.events.subscribe((frame: HelmxEventFrame) => {
      const e = frame.event as { type?: string; conversationId?: number; entry?: { kind?: string } }
      if (e.type === 'conversation.entry' && e.conversationId === ROOT && e.entry?.kind === 'helmx.input') {
        rootInputs2.push(e.entry)
      }
    })
    await k2.plugins.register(createWorkflowPlugin())
    await k2.start()

    assert.equal(fauxC2.state.callCount, 0, '关停残留子会话重启不得继续执行或发父通知')
    assert.equal(k2.conversations.getConversation(closeChildId).status, 'idle')
    assert.equal(rootInputs2.length, 0)
    const kvEntryAfterRestart = k2.kvStore.get('builtin:workflow', 'runs', closeRun.id)
    assert.ok(kvEntryAfterRestart !== undefined)
    const headerAfterRestart = JSON.parse(kvEntryAfterRestart.valueJson) as { phase?: string }
    assert.equal(headerAfterRestart.phase, 'settled', 'init() 恢复后必须收敛 phase=settled')
  }

  await Promise.all([runSigkillSync(), runGracefulSync()])
})

// ---------------------------------------------------------------------------
// 用例 5：原生 isolation:'worktree' SIGKILL 崩溃租约在 runtime.started 后自动收敛
// ---------------------------------------------------------------------------

test('原生 isolation:worktree SIGKILL 崩溃租约在重启 runtime.started 后自动回收并放行 cleanup_worktree；外部 executionId 租约保持 fail-closed', { timeout: 60_000 }, async (t) => {
  const baseDir = mkdtempSync(join(tmpdir(), 'helmx-wt-sigkill-'))
  const repoDir = gitTemplate.cloneTo(join(baseDir, 'repo'))
  const dataDir = join(baseDir, 'data')
  const seedDir = join(baseDir, 'seed')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(seedDir, { recursive: true })

  const wtScript = `import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { fauxAssistantMessage, fauxProvider } from ${JSON.stringify(PI_AI_FAUX_URL)}
import { KernelRuntime } from ${JSON.stringify(KERNEL_URL)}
import { createEnvFabric } from ${JSON.stringify(ENVFABRIC_URL)}
import { createPlatform } from ${JSON.stringify(PLATFORM_URL)}
import { createPluginBuildProvider } from ${JSON.stringify(PLUGIN_BUILD_URL)}
import { createWorkflowPlugin } from ${JSON.stringify(WORKFLOW_URL)}
import { createWorktreePlugin } from ${JSON.stringify(WORKTREE_URL)}

const dataDir = process.env.HELMX_SEED_DIR
const repoDir = process.env.HELMX_REPO_DIR
const faux = fauxProvider({ tokensPerSecond: 1, tokenSize: { min: 1, max: 1 } })
faux.setResponses([fauxAssistantMessage('这是一段慢速工作树隔离子代理流式文本确保进程崩溃时原生租约仍在运行中')])
const kernel = await KernelRuntime.open({ execution: createEnvFabric, platform: createPlatform, buildProvider: createPluginBuildProvider(), dataDir, cwd: repoDir, model: 'faux/faux-1', providers: [faux.provider], autoResume: false })
await kernel.plugins.register(createWorkflowPlugin())
await kernel.plugins.register(createWorktreePlugin())
await kernel.start()
const { run } = await kernel.plugins.invokeAction('builtin:workflow', 'run', {
  conversationId: 1,
  script: 'export const meta = { name: "wt-sigkill", description: "test" }\\nreturn await agent("wt-slow", { isolation: "worktree" })',
})
let childId = 0
for (let i = 0; i < 1000; i++) {
  await delay(2)
  const working = kernel.conversations.listConversations().find((c) => c.parentConversationId === 1 && c.status === 'working')
  if (!working || faux.state.callCount < 1) continue
  await kernel.documentStore.flush()
  const db = new DatabaseSync(join(dataDir, 'state.sqlite'), { readOnly: true })
  let hasLease = false
  try {
    const rows = db.prepare("SELECT value_json FROM helmx_plugin_kv WHERE plugin_id = 'builtin:worktree' AND namespace = 'leases'").all()
    hasLease = rows.some((row) => {
      const lease = JSON.parse(row.value_json)
      return lease?.info?.conversationId === working.id
    })
  } finally {
    db.close()
  }
  if (hasLease) {
    childId = working.id
    break
  }
}
if (!childId) process.exit(5)
await kernel.documentStore.flush()
await kernel.kvStore.flush()
await new Promise((resolve) => process.stdout.write('CHILD=' + childId + ',RUN=' + run.id + '\\n', resolve))
process.kill(process.pid, 'SIGKILL')
`

  let child: ReturnType<typeof spawn> | undefined
  let recoveredKernel: KernelRuntime | undefined
  t.after(async () => {
    if (child && child.exitCode === null && !child.killed) child.kill('SIGKILL')
    await recoveredKernel?.close().catch(() => {})
    rmSync(baseDir, { recursive: true, force: true })
  }, { timeout: 60_000 })

  try {
    child = spawnSeederProcess(seedDir, 'wt-seed', wtScript, {
      HELMX_SEED_DIR: dataDir,
      HELMX_REPO_DIR: repoDir,
      HELMX_DATA_DIR: dataDir,
    })
    let childId = 0
    await Promise.race([
      new Promise<void>((resolve, reject) => {
        let out = ''
        let err = ''
        child!.stdout!.on('data', (d: Buffer) => {
          out += d.toString()
          const m = /CHILD=(\d+),RUN=([^\s]+)/.exec(out)
          if (m) childId = Number(m[1])
        })
        child!.stderr!.on('data', (d: Buffer) => { err += d.toString() })
        child!.on('close', (code, signal) => {
          if (isForcedKillExit({ code, signal }, { readySeen: /CHILD=\d+,RUN=\S+/.test(out) })) resolve()
          else reject(new Error(`wt seeder exit code=${code} signal=${signal}: ${out}${err}`.slice(0, 2000)))
        })
        child!.on('error', reject)
      }),
      delay(30_000, undefined, { ref: false }).then(() => {
        throw new Error('wt seeder 30s 未退出')
      }),
    ])
    assert.ok(childId > 1)

    // 在重启加载前校验真实崩溃现场已在 helmx_plugin_kv 落原生 running 租约，并同时种入 1 条外部 executionId 租约做对比。
    let nativeLeaseKeys: string[] = []
    const preDb = await openHelmxDatabase(dataDir)
    try {
      const preRows = await preDb.db.all<{ key: string; value_json: string }>(
        "SELECT key, value_json FROM helmx_plugin_kv WHERE plugin_id = 'builtin:worktree' AND namespace = 'leases'",
      )
      const preLeases = Object.fromEntries(
        preRows.map((row) => [
          row.key,
          JSON.parse(row.value_json) as { phase: string; info: { conversationId?: number; executionId?: string } },
        ]),
      )
      nativeLeaseKeys = Object.entries(preLeases)
        .filter(([, l]) => l.info.conversationId === childId && l.info.executionId === undefined)
        .map(([k]) => k)
      assert.equal(nativeLeaseKeys.length, 1, `SIGKILL 现场应有 1 条原生租约（实际：${JSON.stringify(preLeases)}）`)

      await preDb.db.run(
        `INSERT INTO helmx_plugin_kv (plugin_id, namespace, key, value_json, updated_at)
         VALUES ('builtin:worktree', 'leases', 'ext-lease-seed', ?, ?)`,
        JSON.stringify({
          phase: 'running',
          info: { conversationId: 9999, executionId: 'herdr:pane-keep' },
          worktreeId: 'wt-ext-keep',
          createdAt: 1,
        }),
        Date.now(),
      )
    } finally {
      await preDb.close()
    }

    const faux = makeFauxProvider()
    const kernel = await KernelRuntime.open({
      execution: createEnvFabric,
      platform: createPlatform,
      buildProvider: createPluginBuildProvider(),
      dataDir,
      cwd: repoDir,
      model: 'faux/faux-1',
      providers: [faux.provider],
      autoResume: false,
    })
    recoveredKernel = kernel

    // 刻意逆序注册（worktree 先于 workflow）：验证 reconcile 阶段按 reconcileAfter 拓扑序先收敛 workflow 遗留子会话，
    // 再回收原生工作树崩溃租约，不再依赖 Hub 注册顺序。
    await kernel.plugins.register(createWorktreePlugin())
    await kernel.plugins.register(createWorkflowPlugin())
    await kernel.plugins.setConfig('builtin:workflow', { autoRecoverOnRestart: false })
    await kernel.start()

    assert.equal(faux.state.callCount, 0, '工作树遗留子会话重启期零新增模型调用')
    assert.equal(kernel.conversations.getConversation(childId).status, 'idle', '子会话先于租约回收收敛 idle')

    await kernel.documentStore.flush()
    await kernel.kvStore.flush()
    const postDb = new DatabaseSync(join(dataDir, 'state.sqlite'), { readOnly: true })
    let postLeases: Record<string, unknown>
    try {
      const postRows = postDb
        .prepare("SELECT key, value_json FROM helmx_plugin_kv WHERE plugin_id = 'builtin:worktree' AND namespace = 'leases'")
        .all() as Array<{ key: string; value_json: string }>
      postLeases = Object.fromEntries(postRows.map((row) => [row.key, JSON.parse(row.value_json)]))
    } finally {
      postDb.close()
    }
    assert.equal(postLeases[nativeLeaseKeys[0]!], undefined, '已停止原生租约必须被 reconcile 自动回收')
    assert.ok(postLeases['ext-lease-seed'], '外部 executionId 租约必须继续保留 fail-closed')

    // 确认 cleanup_worktree 不再被 worktree_execution_unknown 阻塞
    try {
      const cleaned = (await kernel.plugins.invokeAction('builtin:worktree', 'cleanup_worktree', {
        conversationId: childId,
        deleteBranch: true,
      })) as { removed: boolean }
      assert.equal(cleaned.removed, true)
    } catch (error) {
      assert.ok(
        error instanceof Error &&
          'code' in error &&
          ((error as { code?: string }).code === 'worktree_process_check_failed' ||
            (error as { code?: string }).code === 'worktree_usage_unverifiable'),
        `原生租约回收后 cleanup_worktree 只允许环境 /proc 限制，实得：${String(error)}`,
      )
    }
  } finally {
    if (child && child.exitCode === null && !child.killed) child.kill('SIGKILL')
  }
})
})
