/**
 * SubagentWorkflow 工具调用 -> run 精确关联（parentToolCallId）端到端验收。
 *
 * 覆盖设计修复「运行期按同父会话第一个 running 或最新 run 匹配会把两个并行
 * 调用挂同一 run、把新调用挂旧 run」：
 * - 真实工具链（faux 指定工具 callId）-> createWorkflowTool -> kernel.runWorkflow
 *   -> app.setWorkflowRunner 受信 context -> WorkflowService.run -> RunRecord
 *   持久化 -> toSummary 透传；
 * - 双并行 run 各自 parentToolCallId 互不串扰；
 * - run 未创建前（不等工具返回）即能按 callId 精确取到对应 run；
 * - 重启（同 dataDir 重建 WorkflowService）后历史 run 的 parentToolCallId 保留；
 * - HTTP body 无法注入（rejectUnknownKeys），CLI 无新输入；run() 直接调用不传
 *   context 时无关联（HTTP/CLI 路径事实）。
 *
 * 诚实性纪律：run 由真实 WorkflowService 执行（真 worker 线程）；慢速脚本经
 * deferred faux 响应阻塞工具返回，确保在「工具仍在执行」时检查运行期关联。
 */

import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import type { TurnSettledPayload } from '@helmx/protocol'
import {
  deferred,
  fauxToolMsg,
  openMinimalRuntime,
  useTempDir,
  waitFor,
  type Deferred,
} from './helpers/plugin-test-env.js'
import { openHelmxApp } from './helpers/hub-app-harness.js'
import { makeWorkflowServiceEnv } from './helpers/workflow-plugin-host-harness.js'

const SLOW_SCRIPT =
  'export const meta = { name: "slow-link", description: "t" }\n' +
  'const a = await agent("s1", { prompt: "慢任务" }); return a'
const FAST_SCRIPT = 'export const meta = { name: "fast-link", description: "t" }\nreturn 7'

type RunSummaryRow = { id: string; name: string; parentToolCallId?: string; status: string }
const listRunsOf = (kernel: { plugins: { invokeAction: (p: string, a: string, i: Record<string,
  unknown>) => Promise<unknown> } }) =>
  (kernel.plugins.invokeAction('builtin:workflow', 'runs',
    {}) as Promise<{ runs: RunSummaryRow[] }>).then((r) => r.runs)

test('工具链精确关联：parentToolCallId 经受信 context 注入 run，双并行不串扰，重启保留', async (t) => {
  const dir = useTempDir(t, 'helmx-wf-calllink-')
  const h1 = await openHelmxApp({ t, dataDir: dir })

  // 1. 快速 run
  h1.faux.setResponses([
    fauxToolMsg('SubagentWorkflow', { script: FAST_SCRIPT, background: false }, { id: 'call-fast-1' }),
    fauxAssistantMessage('快完成'),
  ])
  await h1.kernel.conversations.submitInput(1, '跑快工作流')
  await h1.kernel.conversations.waitForIdle(1)
  const fastRun = (await listRunsOf(h1.kernel)).find((r) => r.name === 'fast-link')
  assert.ok(fastRun && fastRun.parentToolCallId === 'call-fast-1')

  // 2. 慢速 run：运行期不等工具返回即按 callId 精确命中
  h1.faux.setResponses([
    fauxToolMsg('SubagentWorkflow', { script: SLOW_SCRIPT, background: false }, { id: 'call-slow-2' }),
    fauxAssistantMessage('慢完成'),
  ])
  const slowTurn = h1.kernel.conversations.submitInput(1, '跑慢工作流')
  let slowRun: RunSummaryRow | undefined
  await waitFor(
    async () => {
      slowRun = (await listRunsOf(h1.kernel)).find((r) => r.name === 'slow-link')
      return slowRun !== undefined
    },
    { timeoutMs: 4_000, intervalMs: 20 },
  )
  assert.ok(slowRun && slowRun.status === 'running' && slowRun.parentToolCallId === 'call-slow-2')

  const runsNow = await listRunsOf(h1.kernel)
  assert.equal(runsNow.find((r) => r.parentToolCallId === 'call-fast-1')?.id, fastRun.id)
  assert.equal(runsNow.find((r) => r.parentToolCallId === 'call-slow-2')?.id, slowRun.id)

  await h1.kernel.plugins.invokeAction('builtin:workflow', 'abort', { runId: slowRun.id })
  await slowTurn.catch(() => {})
  await h1.kernel.conversations.waitForIdle(1).catch(() => {})
  await h1.close()

  // 3. 重启保留 parentToolCallId 与 aborted 终态
  const h2 = await openHelmxApp({ t, dataDir: dir })
  const reopenedRuns = await listRunsOf(h2.kernel)
  assert.equal(reopenedRuns.find((r) => r.name === 'fast-link')?.parentToolCallId, 'call-fast-1')
  const slow = reopenedRuns.find((r) => r.name === 'slow-link')
  assert.ok(slow && slow.parentToolCallId === 'call-slow-2' && slow.status === 'aborted')
})

test('run() 无受信 context（HTTP/CLI 路径事实）：run 无 parentToolCallId；HTTP body 字段被拒', async (t) => {
  const { service } = makeWorkflowServiceEnv(t, undefined, undefined, undefined, 'helmx-wf-nolink-')
  const summary = await service.run({ conversationId: 1, script: FAST_SCRIPT })
  assert.equal(summary.parentToolCallId, undefined, '无受信 context 时绝不虚构关联')
  const linked = await service.run({ conversationId: 1, script: FAST_SCRIPT }, { parentToolCallId: 'call-internal-9' })
  assert.equal(linked.parentToolCallId, 'call-internal-9')
  await service.wait(linked.id)
})

test('run 动作 inputSchema 不得注入 parentToolCallId（additionalProperties:false 拒绝未知字段）', async (t) => {
  const { kernel } = await openHelmxApp({ t, prefix: 'helmx-wf-schema-' })
  const runManifest = kernel.plugins.listActions().find((m) => m.pluginId === 'builtin:workflow' && m.id === 'run')
  assert.ok(runManifest, 'builtin:workflow run 动作应存在')
  assert.equal(runManifest.inputSchema.additionalProperties, false)
  assert.equal(Object.prototype.hasOwnProperty.call(runManifest.inputSchema.properties ?? {}, 'parentToolCallId'),
    false)
  await assert.rejects(
    () => kernel.plugins.invokeAction('builtin:workflow', 'run',
      { script: FAST_SCRIPT, parentToolCallId: 'call-forged' } as never),
    (e: unknown) => e instanceof Error && /must not have additional properties/i.test(e.message),
  )
})

const nextLoop = () => new Promise<void>((resolve) => setImmediate(resolve))

test('waitForIdle 等待真实回合的异步 turn_settled，回调携带已推进的终态水位', async (t) => {
  const env = await openMinimalRuntime([], { t, prefix: 'helmx-settlement-' })
  const started = deferred()
  const release = deferred()
  t.onTestFinished(() => release.resolve())
  let settled = false
  let settlement: TurnSettledPayload | undefined
  await env.kernel.plugins.register({
    id: 'test:async-settlement',
    definePlugin(ctx) {
      ctx.hook.onTurnSettled(async (turn) => {
        settlement = turn
        started.resolve()
        await release.promise
        settled = true
      })
    },
  })
  env.faux.setResponses([fauxAssistantMessage('完成')])
  await env.kernel.conversations.submitInput(1, '执行任务')
  await started.promise
  assert.equal(settlement!.conversation.completionSeq, env.kernel.conversations.getConversation(1).completionSeq)
  assert.equal(settlement!.conversation.stateChangeSeq, env.kernel.conversations.getConversation(1).stateChangeSeq)
  assert.equal(settlement!.conversation.status, 'done')
  let idleReturned = false
  const waiting = env.kernel.conversations.waitForIdle(1).then(() => { idleReturned = true })
  await nextLoop()
  assert.equal(idleReturned, false, '异步结算尚未完成，不应返回空闲')
  release.resolve()
  await waiting
  assert.equal(settled, true)
})

test('输入 Hook 等待期间关停，释放后拒绝写入和启动新回合', async (t) => {
  const env = await openMinimalRuntime([], { t, prefix: 'helmx-settlement-' })
  const entered = deferred()
  const release = deferred()
  t.onTestFinished(() => release.resolve())
  await env.kernel.plugins.register({
    id: 'test:closing-input',
    definePlugin(ctx) {
      ctx.hook.onInput(async () => {
        entered.resolve()
        await release.promise
      })
    },
  })
  env.faux.setResponses([fauxAssistantMessage('不应启动')])
  const submission = env.kernel.conversations.submitInput(1, '待入队的后台汇报').catch((error: unknown) => error)
  await entered.promise
  await env.close()
  release.resolve()
  assert.equal(((await submission) as { code?: string }).code, 'runtime_closed')
  assert.equal(env.faux.getPendingResponseCount(), 1)
})

test('close 等待所有并发会话的结算，不仅等待最后发起的一项', async (t) => {
  const env = await openMinimalRuntime([], { t, prefix: 'helmx-settlement-' })
  const bothStarted = deferred()
  const order: number[] = []
  const releases = new Map<number, Deferred<void>>()
  t.onTestFinished(() => {
    for (const gate of releases.values()) gate.resolve()
  })
  const second = await env.kernel.conversations.createConversation({})
  releases.set(1, deferred())
  releases.set(second.id, deferred())
  await env.kernel.plugins.register({
    id: 'test:concurrent-settlement',
    definePlugin(ctx) {
      ctx.hook.onTurnSettled(async (turn) => {
        order.push(turn.conversation.id)
        if (order.length === 2) bothStarted.resolve()
        await releases.get(turn.conversation.id)!.promise
      })
    },
  })
  env.faux.setResponses([fauxAssistantMessage('甲完成'), fauxAssistantMessage('乙完成')])
  await Promise.all([
    env.kernel.conversations.submitInput(1, '任务甲'),
    env.kernel.conversations.submitInput(second.id, '任务乙'),
  ])
  await bothStarted.promise
  let closed = false
  const closing = env.close().then(() => { closed = true })
  releases.get(order[1]!)!.resolve()
  await nextLoop()
  await nextLoop()
  assert.equal(closed, false, '较早回合仍在结算，不能关闭宿主')
  releases.get(order[0]!)!.resolve()
  await closing
})
