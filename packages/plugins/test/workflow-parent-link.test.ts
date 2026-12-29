/**
 * SubagentWorkflow parentToolCallId 精确关联、HTTP 注入防护与内核异步 turn_settled/close 结算屏障测试。
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import type { TurnSettledPayload } from '@helmx/protocol'
import { deferred, fauxToolMsg, openMinimalRuntime, useTempDir, waitFor, type Deferred } from './helpers/plugin-test-env.js'
import { makeWorkflowServiceEnv, openWorkflowRuntime } from './helpers/workflow-plugin-host-harness.js'

const SLOW_SCRIPT = 'export const meta = { name: "slow-link", description: "t" }\nreturn await agent("s1", { prompt: "慢任务" })'
const FAST_SCRIPT = 'export const meta = { name: "fast-link", description: "t" }\nreturn 7'
const nextLoop = () => new Promise<void>((r) => setImmediate(r))

type RunRow = { id: string; name: string; parentToolCallId?: string; status: string }
const listRunsOf = (kernel: { plugins: { invokeAction: (p: string, a: string, i: Record<string, unknown>) => Promise<unknown> } }) =>
  (kernel.plugins.invokeAction('builtin:workflow', 'runs', {}) as Promise<{ runs: RunRow[] }>).then((r) => r.runs)

test('parentToolCallId 经受信 context 注入 run（运行期精准命中、双并行不串扰、重启保留）且 HTTP/CLI 不允许伪造', async (t) => {
  const dir = useTempDir(t, 'helmx-wf-calllink-')
  const h1 = await openWorkflowRuntime({ t, autoStart: true, dataDir: dir })

  // 1) schema 拒绝外部注入 parentToolCallId
  const manifest = h1.kernel.plugins.listActions().find((m) => m.pluginId === 'builtin:workflow' && m.id === 'run')!
  assert.equal(manifest.inputSchema.additionalProperties, false)
  assert.equal(Object.prototype.hasOwnProperty.call(manifest.inputSchema.properties ?? {}, 'parentToolCallId'), false)
  await assert.rejects(
    () => h1.kernel.plugins.invokeAction('builtin:workflow', 'run', { script: FAST_SCRIPT, parentToolCallId: 'call-forged' } as never),
    /must not have additional properties/i,
  )

  // 2) 快速与慢速并行调用精确关联
  h1.faux.setResponses([fauxToolMsg('SubagentWorkflow', { script: FAST_SCRIPT, background: false }, { id: 'call-fast-1' }), fauxAssistantMessage('快完成')])
  await h1.kernel.conversations.submitInput(1, '跑快工作流')
  await h1.kernel.conversations.waitForIdle(1)
  const fastRun = (await listRunsOf(h1.kernel)).find((r) => r.name === 'fast-link')
  assert.equal(fastRun?.parentToolCallId, 'call-fast-1')

  h1.faux.setResponses([fauxToolMsg('SubagentWorkflow', { script: SLOW_SCRIPT, background: false }, { id: 'call-slow-2' }), fauxAssistantMessage('慢完成')])
  const slowTurn = h1.kernel.conversations.submitInput(1, '跑慢工作流')
  let slowRun: RunRow | undefined
  await waitFor(async () => (slowRun = (await listRunsOf(h1.kernel)).find((r) => r.name === 'slow-link')) !== undefined, { timeoutMs: 4_000, intervalMs: 20 })
  assert.deepEqual([slowRun?.status, slowRun?.parentToolCallId], ['running', 'call-slow-2'])
  const runsNow = await listRunsOf(h1.kernel)
  assert.equal(runsNow.find((r) => r.parentToolCallId === 'call-fast-1')?.id, fastRun!.id)
  assert.equal(runsNow.find((r) => r.parentToolCallId === 'call-slow-2')?.id, slowRun!.id)

  await h1.kernel.plugins.invokeAction('builtin:workflow', 'abort', { runId: slowRun!.id })
  await slowTurn.catch(() => {})
  await h1.kernel.conversations.waitForIdle(1).catch(() => {})
  await h1.close()

  // 3) 重启保留
  const h2 = await openWorkflowRuntime({ t, autoStart: true, dataDir: dir })
  const reopened = await listRunsOf(h2.kernel)
  assert.equal(reopened.find((r) => r.name === 'fast-link')?.parentToolCallId, 'call-fast-1')
  const slow = reopened.find((r) => r.name === 'slow-link')
  assert.deepEqual([slow?.parentToolCallId, slow?.status], ['call-slow-2', 'aborted'])

  // 4) service.run 无受信 context 时无 parentToolCallId，传 context 时记录
  const { service } = makeWorkflowServiceEnv(t, undefined, undefined, { prefix: 'helmx-wf-nolink-' })
  assert.equal((await service.run({ conversationId: 1, script: FAST_SCRIPT })).parentToolCallId, undefined)
  const linked = await service.run({ conversationId: 1, script: FAST_SCRIPT, label: 'Parallel probe' }, { parentToolCallId: 'call-internal-9' })
  assert.equal(linked.parentToolCallId, 'call-internal-9')
  await service.wait(linked.id)
})

test('内核异步结算屏障：waitForIdle 等异步 turn_settled、关停期间拒绝入队、close 等全部并发会话结算', async (t) => {
  // 1) waitForIdle 等异步 turn_settled
  const env1 = await openMinimalRuntime([], { t, prefix: 'helmx-settlement-1-' })
  const started = deferred()
  const release = deferred()
  t.onTestFinished(() => release.resolve())
  let settled = false
  let settlement: TurnSettledPayload | undefined
  await env1.kernel.plugins.register({
    id: 'test:async-settlement',
    definePlugin(ctx) { ctx.hook.onTurnSettled(async (turn) => { settlement = turn; started.resolve(); await release.promise; settled = true }) },
  })
  env1.faux.setResponses([fauxAssistantMessage('完成')])
  await env1.kernel.conversations.submitInput(1, '执行任务')
  await started.promise
  const c1 = env1.kernel.conversations.getConversation(1)
  assert.deepEqual([settlement!.conversation.completionSeq, settlement!.conversation.stateChangeSeq, settlement!.conversation.status], [c1.completionSeq, c1.stateChangeSeq, 'done'])
  let idleReturned = false
  const waiting = env1.kernel.conversations.waitForIdle(1).then(() => { idleReturned = true })
  await nextLoop()
  assert.equal(idleReturned, false)
  release.resolve()
  await waiting
  assert.equal(settled, true)

  // 2) 输入 Hook 挂起期间 close 拒绝后续写入
  const env2 = await openMinimalRuntime([], { t, prefix: 'helmx-settlement-2-' })
  const entered = deferred()
  const relIn = deferred()
  t.onTestFinished(() => relIn.resolve())
  await env2.kernel.plugins.register({
    id: 'test:closing-input',
    definePlugin(ctx) { ctx.hook.onInput(async () => { entered.resolve(); await relIn.promise }) },
  })
  env2.faux.setResponses([fauxAssistantMessage('不应启动')])
  const sub = env2.kernel.conversations.submitInput(1, '待入队').catch((e: unknown) => e)
  await entered.promise
  await env2.close()
  relIn.resolve()
  assert.equal(((await sub) as { code?: string }).code, 'runtime_closed')
  assert.equal(env2.faux.getPendingResponseCount(), 1)

  // 3) close 等所有并发会话结算
  const env3 = await openMinimalRuntime([], { t, prefix: 'helmx-settlement-3-' })
  const bothStarted = deferred()
  const order: number[] = []
  const releases = new Map<number, Deferred<void>>([[1, deferred()]])
  const second = await env3.kernel.conversations.createConversation({})
  releases.set(second.id, deferred())
  t.onTestFinished(() => { for (const g of releases.values()) g.resolve() })
  await env3.kernel.plugins.register({
    id: 'test:concurrent-settlement',
    definePlugin(ctx) { ctx.hook.onTurnSettled(async (turn) => { order.push(turn.conversation.id); if (order.length === 2) bothStarted.resolve(); await releases.get(turn.conversation.id)!.promise }) },
  })
  env3.faux.setResponses([fauxAssistantMessage('甲完成'), fauxAssistantMessage('乙完成')])
  await Promise.all([env3.kernel.conversations.submitInput(1, '甲'), env3.kernel.conversations.submitInput(second.id, '乙')])
  await bothStarted.promise
  let closed = false
  const closing = env3.close().then(() => { closed = true })
  releases.get(order[1]!)!.resolve()
  await nextLoop(); await nextLoop()
  assert.equal(closed, false)
  releases.get(order[0]!)!.resolve()
  await closing
})
