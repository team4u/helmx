/**
 * T1：原生后台单子代理（含 isolation: 'worktree' + schema + gate）在 close() 优雅挂起与真实子进程
 * SIGKILL 下的原位重挂恢复、单消息幂等、租约保留与释放、父会话汇报。
 *
 * 与 `workflow-recovery-dsl-sync`（T2 / T3）、`workflow-recovery-resume-failed`（T5 / 安全红线）同源于
 * 原 `workflow-seamless-recovery.integration.test.ts`；拆分后各文件独立调度并行，共享夹具见
 * `./helpers/workflow-recovery-harness.ts`，gitTemplate 等可变状态由本文件自建自清。
 */

import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, describe, test } from 'node:test'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import type { HelmxEventFrame } from '@helmx/protocol'
import { KernelRuntime } from '@helmx/kernel'
import { createPlatform } from '@helmx/platform'
import type { WorkflowRunSummary } from '../src/contracts.js'
import { createWorkflowPlugin } from '../src/workflow.js'
import { createWorktreePlugin } from '../src/worktree.js'
import {
  KERNEL_URL,
  PLATFORM_URL,
  ENVFABRIC_URL,
  PI_AI_FAUX_URL,
  PLUGIN_BUILD_URL,
  WORKFLOW_URL,
  WORKTREE_URL,
  readPersistedDetail,
  readPersistedHeader,
  spawnSigkillSeeder,
} from './helpers/workflow-recovery-harness.js'
import { createGitTemplate, deferred, makeFauxProvider, useTempDir, waitFor } from './helpers/plugin-test-env.js'
import { createEnvFabric } from '@helmx/envfabric'

const gitTemplate = createGitTemplate()
after(() => gitTemplate.cleanup(), { timeout: 60_000 })

describe('T1：原生后台单子代理（Worktree + Schema + Gate）close() 与 SIGKILL 无感恢复', { concurrency: 4, timeout: 60_000 }, () => {

test('T1-A: 原生后台单子代理（isolation:worktree + schema + gate）经 close() 优雅挂起后重启原位重挂完成且零重复消息/零重复树', { timeout: 60_000 }, async (t) => {
  const root = useTempDir(t, 'helmx-t1-graceful-')
  const repoDir = gitTemplate.cloneTo(join(root, 'repo'))
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })

  // 进程 1：阻塞工具卡住子会话回合（监听 context.signal 在 close 时立即随 Harness 中断退回 replay:safe）
  const f1 = makeFauxProvider()
  const enteredHold1 = deferred<void>()
  f1.setResponses([
    fauxAssistantMessage([fauxToolCall('hold_step', {}, { id: 'tc-hold-1' })], { stopReason: 'toolUse' }),
  ])

  let k1: KernelRuntime | undefined
  let k2: KernelRuntime | undefined
  try {
    k1 = await KernelRuntime.open({
      execution: createEnvFabric,
      platform: createPlatform,
      buildProvider: createPluginBuildProvider(),
      dataDir,
      cwd: repoDir,
      model: 'faux/faux-1',
      providers: [f1.provider],
      autoResume: false,
    })
    await k1.plugins.register(createWorkflowPlugin())
    await k1.plugins.register(createWorktreePlugin())
    await k1.plugins.register({
      id: 'test:t1-hold',
      name: 'T1 Hold Tool',
      definePlugin(ctx) {
        ctx.tool({
          name: 'hold_step',
          description: '阻塞测试工具',
          replay: 'safe',
          inputSchema: { type: 'object', properties: {} },
          execute: async (_input, toolCtx) => {
            enteredHold1.resolve()
            await new Promise<void>((_, reject) => {
              if (toolCtx.signal?.aborted) {
                reject(new Error('aborted'))
                return
              }
              toolCtx.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
            })
            return 'hold-ok'
          },
        })
      },
    })
    await k1.start()

    const toolOut = (await k1.plugins.executeTool(
      'subagent',
      {
        prompt: '在独立工作树输出结构化验收结果',
        isolation: 'worktree',
        schema: {
          type: 'object',
          properties: { ok: { type: 'boolean' }, tag: { type: 'string' } },
          required: ['ok', 'tag'],
          additionalProperties: false,
        },
        gate: 'git rev-parse --is-inside-work-tree',
      },
      { conversationId: 1, callId: 'call-t1-bg' },
    )) as { structuredOutput: { ok: boolean; background: boolean; runId: string; execution?: { conversationId?: number; worktree?: { path: string; branch: string } } } }

    assert.equal(toolOut.structuredOutput.ok, true)
    assert.equal(toolOut.structuredOutput.background, true)
    const runId = toolOut.structuredOutput.runId
    const childId = toolOut.structuredOutput.execution?.conversationId
    const worktreePath = toolOut.structuredOutput.execution?.worktree?.path
    assert.ok(childId && childId > 1)
    assert.ok(worktreePath)

    await enteredHold1.promise
    await k1.close()
    const suspendedHeader = readPersistedHeader(k1, runId)
    k1 = undefined

    // 验证优雅挂起后的磁盘快照与 Worktree 租约保留
    assert.equal(suspendedHeader.status, 'running', '优雅 close 必须保持 running')
    assert.equal(suspendedHeader.phase, 'suspended', '优雅 close 必须置位 phase=suspended')
    assert.equal(suspendedHeader.crashRecoveries, undefined, '优雅挂起不得累加 crashRecoveries')
    const suspendedDetail = readPersistedDetail(dataDir, 1, runId)
    const specOnDisk = suspendedDetail.subagentSpec as unknown as Record<string, unknown>
    assert.ok(specOnDisk && specOnDisk['requestId'] === `helmx:spawn:${runId}`)
    assert.equal('secretNames' in specOnDisk, false, 'subagentSpec 绝不得落盘 secretNames')

    // 进程 2：重开恢复，hold_step 重放通过，子会话调 register_structured_output 并通过 gate，向父会话汇报
    const f2 = makeFauxProvider()
    f2.setResponses([
      fauxAssistantMessage(
        [fauxToolCall('register_structured_output', { output: { ok: true, tag: 't1-recovered' } }, { id: 'tc-so-1' })],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage('已完成结构化输出'),
      fauxAssistantMessage('主会话已收到后台汇报'),
    ])

    k2 = await KernelRuntime.open({
      execution: createEnvFabric,
      platform: createPlatform,
      buildProvider: createPluginBuildProvider(),
      dataDir,
      cwd: repoDir,
      model: 'faux/faux-1',
      providers: [f2.provider],
      autoResume: false,
    })
    const parentReports: string[] = []
    k2.events.subscribe((frame: HelmxEventFrame) => {
      const ev = frame.event as { type?: string; conversationId?: number; entry?: { kind?: string; data?: { meta?: { kind?: string } } } }
      if (ev.type === 'conversation.entry' && ev.conversationId === 1 && ev.entry?.kind === 'helmx.input') {
        parentReports.push(String(ev.entry.data?.meta?.kind ?? ''))
      }
    })

    await k2.plugins.register(createWorkflowPlugin())
    await k2.plugins.register(createWorktreePlugin())
    await k2.plugins.register({
      id: 'test:t1-hold',
      name: 'T1 Hold Tool',
      definePlugin(ctx) {
        ctx.tool({
          name: 'hold_step',
          description: '阻塞测试工具',
          replay: 'safe',
          inputSchema: { type: 'object', properties: {} },
          execute: async () => 'hold-replayed-ok',
        })
      },
    })
    await k2.start()

    // `inspect` 对 active run 返回的是内存态摘要：结算管线先改内存头再异步落盘（saveDetail → saveHeader → flush），
    // 慢盘上该窗口可跨越多个轮询周期，若只等 inspect 翻到 completed 就读落盘头会读到旧值。恢复的正确性以落盘
    // RunHeader 为准，故直接等待持久化头收敛为 completed + settled。
    await waitFor(
      () => {
        const header = readPersistedHeader(k2!, runId)
        return header.status === 'completed' && header.phase === 'settled'
      },
      { timeoutMs: 20_000 },
    )

    const finalRun = ((await k2.plugins.invokeAction('builtin:workflow', 'inspect', { runId })) as { run: WorkflowRunSummary }).run
    assert.equal(finalRun.id, runId, '必须原 runId 收敛')
    assert.deepEqual(finalRun.result, { ok: true, tag: 't1-recovered' })

    const finalHeader = readPersistedHeader(k2, runId)
    assert.equal(finalHeader.status, 'completed')
    assert.equal(finalHeader.phase, 'settled', '恢复完成后 phase 必须收敛为 settled')
    assert.equal(finalHeader.crashRecoveries, undefined, '优雅恢复不计异常崩溃')

    const childDetail = await k2.conversations.getConversationDetail(childId, { limit: 100 })
    const childInputs = childDetail.entries.filter((e) => e.kind === 'helmx.input')
    assert.equal(childInputs.length, 1, 'requestId 幂等保证子会话绝无重复用户消息')

    const worktrees = (await k2.plugins.invokeAction('builtin:worktree', 'list_worktrees', {})) as { worktrees: Array<{ path: string }> }
    assert.equal(worktrees.worktrees.length, 1, '绝不重复分配第二个 Worktree')
    assert.equal(worktrees.worktrees[0]!.path, worktreePath)

    await k2.documentStore.flush()
    const leaseDb = new DatabaseSync(join(dataDir, 'state.sqlite'), { readOnly: true })
    try {
      const leaseRows = leaseDb
        .prepare("SELECT key FROM helmx_plugin_kv WHERE plugin_id = 'builtin:worktree' AND namespace = 'leases'")
        .all() as Array<{ key: string }>
      assert.deepEqual(leaseRows, [], '任务完成后 Worktree running 租约应正常释放')
    } finally {
      leaseDb.close()
    }

    await waitFor(() => parentReports.includes('subagent_report'), { timeoutMs: 10_000 })
  } finally {
    await k1?.close().catch(() => {})
    await k2?.close().catch(() => {})
  }
})

test('T1-B: 原生后台单子代理经真实子进程 SIGKILL 强杀后重启原位恢复完成（crashRecoveries=1）', { timeout: 60_000 }, async (t) => {
  const root = useTempDir(t, 'helmx-t1-sigkill-')
  const repoDir = gitTemplate.cloneTo(join(root, 'repo'))
  const dataDir = join(root, 'data')
  const seedDir = join(root, 'seed')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(seedDir, { recursive: true })

  const out = await spawnSigkillSeeder(
    seedDir,
    `import { setTimeout as delay } from 'node:timers/promises'
import { fauxAssistantMessage, fauxProvider } from ${JSON.stringify(PI_AI_FAUX_URL)}
import { KernelRuntime } from ${JSON.stringify(KERNEL_URL)}
import { createEnvFabric } from ${JSON.stringify(ENVFABRIC_URL)}
import { createPlatform } from ${JSON.stringify(PLATFORM_URL)}
import { createPluginBuildProvider } from ${JSON.stringify(PLUGIN_BUILD_URL)}
import { createWorkflowPlugin } from ${JSON.stringify(WORKFLOW_URL)}
import { createWorktreePlugin } from ${JSON.stringify(WORKTREE_URL)}

const dataDir = process.env.HELMX_DATA_DIR
const repoDir = process.env.HELMX_REPO_DIR
const faux = fauxProvider({ tokensPerSecond: 1, tokenSize: { min: 1, max: 1 } })
faux.setResponses([fauxAssistantMessage('这是一段极慢速流式回复用于在流式中途触发真实SIGKILL强杀现场验证后台子代理原位重挂恢复')])
const kernel = await KernelRuntime.open({ execution: createEnvFabric, platform: createPlatform, buildProvider: createPluginBuildProvider(), dataDir, cwd: repoDir, model: 'faux/faux-1', providers: [faux.provider], autoResume: false })
await kernel.plugins.register(createWorkflowPlugin())
await kernel.plugins.register(createWorktreePlugin())
await kernel.start()
const res = await kernel.plugins.executeTool('subagent', { prompt: '慢任务', isolation: 'worktree' }, { conversationId: 1, callId: 'call-sigkill-t1' })
const runId = res.structuredOutput.runId
const childId = res.structuredOutput.execution.conversationId
for (let i = 0; i < 1000; i++) {
  await delay(2)
  if (faux.state.callCount >= 1 && kernel.conversations.getConversation(childId).status === 'working') break
}
await kernel.documentStore.flush()
await kernel.kvStore.flush()
await new Promise((r) => process.stdout.write('RUN=' + runId + ',CHILD=' + childId + '\\n', r))
process.kill(process.pid, 'SIGKILL')
`,
    /^RUN=[^\s,]+,CHILD=\d+\r?$/m,
    { HELMX_DATA_DIR: dataDir, HELMX_REPO_DIR: repoDir },
  )

  const match = /RUN=([^\s,]+),CHILD=(\d+)/.exec(out)
  assert.ok(match, `seeder 输出异常: ${out}`)
  const [, runId, childIdRaw] = match
  const childId = Number(childIdRaw)

  const f2 = makeFauxProvider()
  f2.setResponses([
    fauxAssistantMessage('SIGKILL恢复后完成的最终子代理输出'),
    fauxAssistantMessage('主会话收到汇报'),
  ])
  const k2 = await KernelRuntime.open({
    execution: createEnvFabric,
    platform: createPlatform,
    buildProvider: createPluginBuildProvider(),
    dataDir,
    cwd: repoDir,
    model: 'faux/faux-1',
    providers: [f2.provider],
    autoResume: false,
  })
  try {
    // T1-B 的子代理带 isolation: 'worktree'：重启侧同样先注册 workflow 再注册
    // worktree（reattach 依赖 builtin:worktree 的 agent_spawn around 钩子）。
    await k2.plugins.register(createWorkflowPlugin())
    await k2.plugins.register(createWorktreePlugin())
    await k2.start()

    await waitFor(async () => {
      const inspected = (await k2.plugins.invokeAction('builtin:workflow', 'inspect', { runId })) as { run: WorkflowRunSummary }
      return inspected.run.status === 'completed'
    }, { timeoutMs: 20_000 })

    const finalRun = ((await k2.plugins.invokeAction('builtin:workflow', 'inspect', { runId })) as { run: WorkflowRunSummary }).run
    assert.equal(finalRun.result, 'SIGKILL恢复后完成的最终子代理输出')
    const header = readPersistedHeader(k2, runId!)
    assert.equal(header.crashRecoveries, 1, 'SIGKILL 非优雅恢复必须记录 crashRecoveries=1')
    const childDetail = await k2.conversations.getConversationDetail(childId, { limit: 100 })
    assert.equal(childDetail.entries.filter((e) => e.kind === 'helmx.input').length, 1, 'SIGKILL 重挂不重复追加用户消息')
    // 等待主会话处理完后台汇报（回合完成后 unread=true 置为 done），避免 close 时报 PluginHost 已 dispose
    await waitFor(
      () => {
        const rootConv = k2.conversations.getConversation(1)
        return rootConv.completionSeq >= 1 && rootConv.status !== 'working'
      },
      { timeoutMs: 10_000 },
    )
  } finally {
    await k2.close().catch(() => {})
  }
})
})
