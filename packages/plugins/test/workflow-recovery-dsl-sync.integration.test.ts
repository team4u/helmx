/**
 * T2 / T3：DSL 工作流与同步子代理跨重启原位续跑与幂等重放。
 *
 * - T2：多阶段混合并发 DSL 工作流在 close() 与真实 SIGKILL 下的同 runId 原位续跑、非幂等 action
 *   零重复执行、原账本文件 seq 严格递增且零重复终态行、agent_started 截断尾行容错与悬挂
 *   action_started 阻断；
 * - T3：同步 subagent 与同步 SubagentWorkflow 工具（replay: 'safe'）在父回合 ToolTask 中途 close()
 *   重启后的 (conversationId, callId) 幂等重放，零重复派生。
 *
 * 与 `workflow-recovery-native-subagent`（T1）、`workflow-recovery-resume-failed`（T5 / 安全红线）同源于
 * 原 `workflow-seamless-recovery.integration.test.ts`；拆分后各文件独立调度并行，共享夹具见
 * `./helpers/workflow-recovery-harness.ts`。本组用例不依赖 Git 仓库，故不创建 gitTemplate。
 */

import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import type { PluginDefinition } from '@helmx/protocol'
import type { WorkflowRunSummary } from '../src/contracts.js'
import { readJournal } from '../src/workflow/dsl/index.js'
import { createMemoryKvStore, WorkflowService, type RunHeader } from '../src/workflow/runs/index.js'
import {
  KERNEL_URL,
  PLATFORM_URL,
  ENVFABRIC_URL,
  PI_AI_FAUX_URL,
  PLUGIN_BUILD_URL,
  WORKFLOW_URL,
  readPersistedHeader,
  spawnSigkillSeeder,
} from './helpers/workflow-recovery-harness.js'
import { deferred, fauxToolMsg, useTempDir, waitFor } from './helpers/plugin-test-env.js'
import { makeWorkflowServiceHost, openWorkflowRuntime } from './helpers/workflow-plugin-host-harness.js'

const makeHoldToolPlugin = (id: string, toolName: string, onEnter?: () => void): PluginDefinition => ({
  id,
  name: id,
  definePlugin(ctx) {
    ctx.tool({
      name: toolName,
      description: '阻塞测试工具',
      replay: 'safe',
      inputSchema: { type: 'object', properties: {} },
      execute: async (_input, toolCtx) => {
        if (onEnter === undefined) return `${toolName}-replayed`
        onEnter()
        await new Promise<void>((_, reject) => {
          if (toolCtx.signal?.aborted) { reject(new Error('aborted')); return }
          toolCtx.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
        return `${toolName}-ok`
      },
    })
  },
})

describe('T2 / T3：DSL 工作流与同步子代理跨重启原位续跑与幂等重放', { concurrent: true }, () => {

test('T2-A: DSL 多阶段混合并发工作流经 close() 后按原 runId 原位续跑（已完成 agent/action 零重跑且账本零重复行）', async (t) => {
  const dataDir = useTempDir(t, 'helmx-t2-graceful-')
  let sideEffectCount = 0
  const enteredHoldB = deferred<void>()

  const routePrompt = (ctx: { messages: unknown[] }) => {
    const text = JSON.stringify(ctx.messages)
    if (text.includes('parallel-a')) return fauxAssistantMessage('PA_DONE')
    if (text.includes('parallel-b')) return fauxToolMsg('hold_b', {}, { id: 'tc-b' })
    return fauxAssistantMessage('S1_DONE')
  }

  const makeT2Plugin = (replayPhase: boolean): PluginDefinition => ({
    id: 'test:t2-helper',
    name: 'T2 Helper',
    definePlugin(ctx) {
      ctx.action({
        id: 'side_effect',
        description: '非幂等外部副作用动作',
        inputSchema: { type: 'object', properties: { tag: { type: 'string' } }, additionalProperties: false },
        outputSchema: { type: 'object', properties: { count: { type: 'number' } }, required: ['count'],
          additionalProperties: false },
        handler: async () => ({ count: ++sideEffectCount }),
      })
      makeHoldToolPlugin('test:t2-hold', 'hold_b',
        replayPhase ? undefined : () => enteredHoldB.resolve()).definePlugin(ctx)
    },
  })

  const r1 = await openWorkflowRuntime({ t, dataDir, cwd: dataDir, autoResume: false, autoStart: true,
    extraPlugins: [makeT2Plugin(false)] })
  r1.faux.setResponses([routePrompt, routePrompt, routePrompt])

  const script = `
export const meta = { name: "t2-mixed", description: "多阶段混合并发恢复验证" }
const s1 = await agent("stage-1")
const act = await action("test:t2-helper.side_effect", { tag: s1 })
const [pa, pb] = await parallel([
  () => agent("parallel-a"),
  () => agent("parallel-b"),
])
const s3 = await agent("stage-3:" + s1 + ":" + act.count + ":" + pa + ":" + pb)
return { s1, count: act.count, pa, pb, s3 }
`
  const { run } = (await r1.kernel.plugins.invokeAction('builtin:workflow', 'run', { conversationId: 1, script })) as {
    run: WorkflowRunSummary
  }

  await enteredHoldB.promise
  const headerBeforeClose = readPersistedHeader(r1.kernel, run.id)
  assert.equal(headerBeforeClose.kind, 'workflow')
  const journalPath = headerBeforeClose.journalPath
  await waitFor(() => {
    const j = readJournal(journalPath)
    return j.entries.filter((e) => e.type === 'agent' && e.ok).length === 2 &&
      j.entries.filter((e) => e.type === 'agent_started').length === 3
  }, { timeoutMs: 10_000 })

  assert.equal(sideEffectCount, 1, '关停前非幂等 action 恰执行 1 次')
  await r1.close()

  // 进程 2：重开，parallel-b 重挂完成 -> stage-3 执行完成 -> 同一 run.id completed
  const r2 = await openWorkflowRuntime({ t, dataDir, cwd: dataDir, autoResume: false, autoStart: false,
    extraPlugins: [makeT2Plugin(true)] })
  r2.faux.setResponses([fauxAssistantMessage('PB_RECOVERED'), fauxAssistantMessage('S3_FINAL')])
  await r2.kernel.start()

  await waitFor(async () => {
    const inspected = (await r2.kernel.plugins.invokeAction('builtin:workflow', 'inspect',
      { runId: run.id })) as { run: WorkflowRunSummary }
    return inspected.run.status === 'completed'
  }, { timeoutMs: 20_000 })

  const finalRun = ((await r2.kernel.plugins.invokeAction('builtin:workflow', 'inspect',
    { runId: run.id })) as { run: WorkflowRunSummary }).run
  assert.equal(sideEffectCount, 1, '重放期间非幂等 action 严禁二次执行')
  assert.equal(r2.faux.state.callCount, 2, '恢复后仅对未完的 parallel-b 与后续 stage-3 发起模型调用（stage-1 与 parallel-a 零 Token 重放）')
  assert.deepEqual(finalRun.result, { s1: 'S1_DONE', count: 1, pa: 'PA_DONE', pb: 'PB_RECOVERED', s3: 'S3_FINAL' })

  const rawLines = readFileSync(journalPath, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { seq: number; type: string })
  for (let i = 0; i < rawLines.length; i++) {
    assert.equal(rawLines[i]!.seq, i, `原位续跑账本 seq 必须连续无冲突（第 ${i} 行实得 ${rawLines[i]!.seq}）`)
  }
  assert.equal(rawLines.filter((l) => l.type === 'action').length, 1, '已命中缓存的 action 终态行不得重复追加到原账本')
  assert.equal(rawLines.filter((l) => l.type === 'agent').length, 4, '4 个 agent 节点恰各写 1 条终态行（无重复追加）')
})

test('T2-B: DSL 工作流经真实 SIGKILL 强杀恢复 + 截断 agent_started 尾行容错 + 悬挂非幂等 action_started 诚实阻断', async (t) => {
  const root = useTempDir(t, 'helmx-t2-sigkill-')
  const dataDir = join(root, 'data')
  const seedDir = join(root, 'seed')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(seedDir, { recursive: true })

  const out = await spawnSigkillSeeder(
    seedDir,
    `import { setTimeout as delay } from 'node:timers/promises'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fauxAssistantMessage, fauxProvider } from ${JSON.stringify(PI_AI_FAUX_URL)}
import { KernelRuntime } from ${JSON.stringify(KERNEL_URL)}
import { createEnvFabric } from ${JSON.stringify(ENVFABRIC_URL)}
import { createPlatform } from ${JSON.stringify(PLATFORM_URL)}
import { createPluginBuildProvider } from ${JSON.stringify(PLUGIN_BUILD_URL)}
import { createWorkflowPlugin } from ${JSON.stringify(WORKFLOW_URL)}

const dataDir = process.env.HELMX_DATA_DIR
const faux = fauxProvider({ tokensPerSecond: 2, tokenSize: { min: 2, max: 2 } })
let callIdx = 0
faux.setResponses([
  fauxAssistantMessage('FAST_STAGE_1'),
  async () => {
    callIdx++
    await delay(60_000)
    return fauxAssistantMessage('NEVER')
  },
])
const kernel = await KernelRuntime.open({ execution: createEnvFabric, platform: createPlatform, buildProvider: createPluginBuildProvider(), dataDir, cwd: dataDir, model: 'faux/faux-1', providers: [faux.provider], autoResume: false })
await kernel.plugins.register(createWorkflowPlugin())
await kernel.start()
const script = 'export const meta = { name: "t2-kill", description: "sigkill" }\\nconst a = await agent("s1")\\nconst b = await agent("s2:" + a)\\nreturn a + "|" + b'
const { run } = await kernel.plugins.invokeAction('builtin:workflow', 'run', { conversationId: 1, script })
const jPath = join(dataDir, 'plugins', 'builtin%3Aworkflow', 'runs', run.id + '.jsonl')
for (let i = 0; i < 1500; i++) {
  await delay(2)
  if (callIdx >= 1) {
    try {
      const jContent = readFileSync(jPath, 'utf8')
      if (jContent.split('\\n').filter(Boolean).length >= 3) break
    } catch {}
  }
}
await kernel.documentStore.flush()
await kernel.kvStore.flush()
await new Promise((r) => process.stdout.write('RUN=' + run.id + '\\n', r))
process.kill(process.pid, 'SIGKILL')
`,
    /^RUN=[^\s]+\r?$/m,
    { HELMX_DATA_DIR: dataDir },
  )

  const runId = /RUN=([^\s]+)/.exec(out)?.[1]
  assert.ok(runId, `未拿到 runId: ${out}`)

  // 模拟进程强杀导致尾行额外残留半截 agent_started 行：应计 ioError 而不触发 actionUncertain
  const journalPath = join(dataDir, 'plugins', 'builtin%3Aworkflow', 'runs', `${runId}.jsonl`)
  appendFileSync(journalPath, '{"type":"agent_started","scopePath":"root","trunc', 'utf8')
  const checkTruncated = readJournal(journalPath)
  assert.equal(checkTruncated.actionUncertain, false, '截断的 agent_started 尾行不得误判为 actionUncertain')
  assert.equal(checkTruncated.ioErrors, 1, '截断尾行须如实计入 ioErrors')

  const r2 = await openWorkflowRuntime({ t, dataDir, cwd: dataDir, autoResume: false, autoStart: false })
  r2.faux.setResponses([fauxAssistantMessage('RECOVERED_STAGE_2')])
  await r2.kernel.start()

  await waitFor(async () => {
    const inspected = (await r2.kernel.plugins.invokeAction('builtin:workflow', 'inspect',
      { runId })) as { run: WorkflowRunSummary }
    return inspected.run.status !== 'running'
  }, { timeoutMs: 20_000 })

  const settled = ((await r2.kernel.plugins.invokeAction('builtin:workflow', 'inspect',
    { runId })) as { run: WorkflowRunSummary }).run
  assert.equal(settled.status, 'completed', `T2-B 恢复后应 completed，实得 error=${settled.error}`)
  assert.equal(settled.result, 'FAST_STAGE_1|RECOVERED_STAGE_2')
  assert.ok(settled.journalIoErrors && settled.journalIoErrors.length >= 1, '存量截断尾行诊断须保留在 journalIoErrors')

  // 悬挂非幂等 action_started 阻断验证：启动恢复必须守卫中止关联子会话并标 failed([workflow_action_uncertain])
  const uncertainDir = useTempDir(t, 'helmx-t2-uncertain-')
  const abortedChildren: number[] = []
  const memKv = createMemoryKvStore<RunHeader>()
  const uJournalPath = join(uncertainDir, 'runs', 'wf_uncertain01.jsonl')
  mkdirSync(join(uncertainDir, 'runs'), { recursive: true })
  writeFileSync(uJournalPath,
    `${JSON.stringify({ type: 'action_started', scopePath: 'root', scopeCallIndex: 0, index: 0, key: 'k1', v: 1,
      seq: 0 })}\n`, 'utf8')
  writeFileSync(join(uncertainDir, 'runs', 'wf_uncertain01.detail.json'),
    JSON.stringify({ id: 'wf_uncertain01', script: 'export const meta = { name: "u", description: "u" }\nreturn 1' }),
      'utf8')
  memKv.set('wf_uncertain01',
    { id: 'wf_uncertain01', kind: 'workflow', name: 'uncertain-wf', conversationId: 1, status: 'running',
      phase: 'running', createdAt: 1, updatedAt: 1, journalPath: uJournalPath, childConversationIds: [91] })
  const uSvc = new WorkflowService({
    dataDir: uncertainDir,
    kv: memKv,
    host: makeWorkflowServiceHost({ cwd: uncertainDir,
      abortConversationGuarded: async (id) => { abortedChildren.push(id) } }),
  })
  await uSvc.init()
  const uSummary = uSvc.getRun('wf_uncertain01')
  assert.equal(uSummary.status, 'failed')
  assert.match(uSummary.error ?? '', /workflow_action_uncertain/)
  assert.ok(abortedChildren.includes(91), 'actionUncertain 拒绝恢复时必须守卫中止遗留子会话')
  await uSvc.close()
})

// ---------------------------------------------------------------------------
// T3：同步 subagent 与同步 SubagentWorkflow 工具跨重启幂等重放（replay: 'safe'）
// ---------------------------------------------------------------------------

test('T3: 同步 subagent 与同步 SubagentWorkflow 在父回合 ToolTask 执行中遇 close() 重启后按 (conversationId, callId) 幂等重放，零重复派生', async (t) => {
  await Promise.all((['subagent', 'SubagentWorkflow'] as const).map(async (mode) => {
    const dataDir = useTempDir(t, `helmx-t3-${mode}-`)
    const enteredChildHold = deferred<void>()

    const r1 = await openWorkflowRuntime({
      t,
      dataDir,
      cwd: dataDir,
      autoResume: false,
      autoStart: true,
      extraPlugins: [makeHoldToolPlugin('test:t3-hold', 'hold_t3', () => enteredChildHold.resolve())],
    })
    r1.faux.setResponses(
      mode === 'subagent'
        ? [fauxToolMsg('subagent', { prompt: '执行同步子任务' }, { id: 'call-sync-sub-1' }),
          fauxToolMsg('hold_t3', {}, { id: 'tc-child-hold' })]
        : [
            fauxToolMsg('SubagentWorkflow',
              { script: 'export const meta = { name: "t3-sync-wf", description: "t3" }\nreturn await agent("同步编排步骤")' },
                { id: 'call-sync-wf-1' }),
            fauxToolMsg('hold_t3', {}, { id: 'tc-wf-child-hold' }),
          ],
    )

    const parentConv = await r1.kernel.conversations.createConversation({ title: `t3-${mode}` })
    r1.kernel.ownership.markOwnership(parentConv.id, 'helmx')
    await r1.kernel.conversations.submitInput(parentConv.id, `请执行 ${mode}`, { origin: 'agent' })

    await enteredChildHold.promise
    const runsBeforeClose = ((await r1.kernel.plugins.invokeAction('builtin:workflow', 'runs',
      {})) as { runs: WorkflowRunSummary[] }).runs
    if (mode === 'subagent') {
      assert.equal(runsBeforeClose.length, 0, '同步 subagent 直走 spawnAgent，不创建 WorkflowRun 账本')
    } else {
      assert.equal(runsBeforeClose.length, 1)
    }
    const originalRunId = runsBeforeClose[0]?.id
    const convCountBeforeClose = r1.kernel.conversations.listConversations().length
    await r1.close()

    const r2 = await openWorkflowRuntime({
      t,
      dataDir,
      cwd: dataDir,
      autoResume: false,
      autoStart: false,
      extraPlugins: [makeHoldToolPlugin('test:t3-hold', 'hold_t3')],
    })
    r2.faux.setResponses([fauxAssistantMessage(`CHILD_DONE_${mode}`), fauxAssistantMessage(`PARENT_FINAL_${mode}`)])
    await r2.kernel.start()

    await waitFor(
      () => {
        const conv = r2.kernel.conversations.getConversation(parentConv.id)
        return conv.completionSeq >= 1 && conv.status !== 'working'
      },
      { timeoutMs: 20_000 },
    )
    assert.equal(r2.kernel.conversations.getConversation(parentConv.id).status, 'done')

    const runsAfter = ((await r2.kernel.plugins.invokeAction('builtin:workflow', 'runs',
      {})) as { runs: WorkflowRunSummary[] }).runs
    if (mode === 'subagent') {
      assert.equal(runsAfter.length, 0, '同步 subagent 跨重启重放仍不创建 WorkflowRun')
    } else {
      assert.equal(runsAfter.length, 1, `${mode} 同步重放绝不得新建第二个 Run`)
      assert.equal(runsAfter[0]!.id, originalRunId)
      assert.equal(runsAfter[0]!.status, 'completed')
    }
    assert.equal(r2.kernel.conversations.listConversations().length, convCountBeforeClose, `${mode} 同步重放绝不得派生第二个子会话`)
    assert.equal(await r2.kernel.conversations.getLastAssistantText(parentConv.id),
      `PARENT_FINAL_${mode}`, '父回合应在原 Run 收敛后拿到结果并完成总结')
  }))
})
})
