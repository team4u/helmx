/**
 * 工作流级联取消端到端集成验收（真实 KernelRuntime + faux provider）：
 * 主会话 abort 不连坐后台、显式 workflow.abort 级联取消、human 红线（后台与同步桥）、
 * 多级后台级联取消不复活及排队汇报保留与 continue 恢复。
 */
import { test, afterAll, beforeAll } from 'vitest'
import assert from 'node:assert/strict'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import type { AssistantMessage } from '@earendil-works/pi-ai'
import type { ConversationSummary } from '@helmx/protocol'
import type { KernelRuntime } from '@helmx/kernel'
import type { WorkflowRunSummary } from '../src/contracts.js'
import { createWorkflowPlugin } from '../src/workflow.js'
import { deferred, fauxToolMsg, makeFauxProvider, openMinimalRuntime, waitFor, type FauxProviderHandle } from './helpers/plugin-test-env.js'

interface Env {
  kernel: KernelRuntime
  faux: FauxProviderHandle
  settled: Array<{ conversationId: number; outcome: string }>
  parentQueue: AssistantMessage[]
  onEmpty: 'hang' | 'end'
  hangs: Array<() => void>
  close(): Promise<void>
}

let sharedEnv!: Env

const listRuns = (env: Env) =>
  env.kernel.plugins.invokeAction('builtin:workflow', 'runs', {}).then((r) => (r as { runs: WorkflowRunSummary[] }).runs)
const readShard = (env: Env, id: number) =>
  ((env.kernel.plugins.getPublicSessionDoc('builtin:workflow', 'runs', id).value as { runs?: WorkflowRunSummary[] }).runs ?? [])
const readBadges = (env: Env) =>
  ((env.kernel.plugins.getPublicDoc('builtin:workflow', 'run-badges').value as { byConversation?: Record<string, { count: number }> }).byConversation ?? {})
const childConvs = (env: Env, parent: number): ConversationSummary[] =>
  env.kernel.conversations.listConversations().filter((c) => c.parentConversationId === parent)
const until = (pred: () => Promise<boolean> | boolean, message: string) => waitFor(pred, { timeoutMs: 10_000, message })

function resetCase(env: Env, onEmpty: 'hang' | 'end'): void {
  for (const release of env.hangs.splice(0)) release()
  env.parentQueue.length = 0
  env.settled.length = 0
  env.onEmpty = onEmpty
  const router = (ctx: { messages: Array<{ role: string; content: unknown }> }, opts?: { signal?: AbortSignal }) => {
    const lastUser = ctx.messages.filter((m) => m.role === 'user').at(-1)
    const text = JSON.stringify(lastUser?.content ?? '')
    const hang = () => new Promise<AssistantMessage>((resolve, reject) => {
      const onAbort = () => reject(new Error('faux hang aborted by signal'))
      if (opts?.signal?.aborted) { onAbort(); return }
      opts?.signal?.addEventListener('abort', onAbort, { once: true })
      env.hangs.push(() => { opts?.signal?.removeEventListener('abort', onAbort); resolve(fauxAssistantMessage('hang-released')) })
    })
    if (text.includes('HANG-CHILD') && !text.includes('otherRunningTasks')) return hang()
    const next = env.parentQueue.shift()
    return next ?? (env.onEmpty === 'end' ? fauxAssistantMessage('end') : hang())
  }
  env.faux.setResponses(Array.from({ length: 200 }, () => router))
}

beforeAll(async () => {
  const faux = makeFauxProvider()
  const { kernel, close } = await openMinimalRuntime([createWorkflowPlugin()], { prefix: 'helmx-wf-cascade-e2e-', model: 'faux/faux-1', providers: [faux.provider] })
  const settled: Array<{ conversationId: number; outcome: string }> = []
  kernel.events.subscribe((frame) => {
    const ev = frame.event as { type?: string; payload?: { conversation?: { id: number }; outcome?: string } }
    if (ev.type === 'turn.settled' && ev.payload?.conversation) settled.push({ conversationId: ev.payload.conversation.id, outcome: ev.payload.outcome ?? '' })
  })
  const hangs: Array<() => void> = []
  sharedEnv = {
    kernel, faux, settled, parentQueue: [], onEmpty: 'hang', hangs,
    async close() { for (const r of hangs.splice(0)) r(); await new Promise((r) => setTimeout(r, 20)); await close() },
  }
})
afterAll(async () => { await sharedEnv?.close() })

test('主会话 abort 不取消后台子代理/工作流，显式 abort 级联中止受管子会话并投影', async () => {
  const env = sharedEnv
  resetCase(env, 'hang')
  const rootId = (await env.kernel.conversations.createConversation({ title: 'cascade-root-1' })).id
  env.parentQueue.push(fauxAssistantMessage([
    fauxToolCall('subagent', { prompt: 'HANG-CHILD 后台任务', label: 'bg-subagent', background: true }, { id: 'call-bg-subagent' }),
    fauxToolCall('SubagentWorkflow', { script: 'export const meta = { name: "bg-wf", description: "t" }\nreturn await agent("HANG-CHILD 节点", { label: "wf-node" })', background: true }, { id: 'call-bg-workflow' }),
  ], { stopReason: 'toolUse' }))
  await env.kernel.conversations.submitInput(rootId, '派后台子代理和工作流')

  let subId = ''
  let wfId = ''
  let childIds: number[] = []
  await until(async () => {
    const runs = await listRuns(env)
    subId = runs.find((r) => r.kind === 'subagent' && r.conversationId === rootId)?.id ?? ''
    wfId = runs.find((r) => r.kind === 'workflow' && r.conversationId === rootId)?.id ?? ''
    childIds = childConvs(env, rootId).map((c) => c.id)
    return subId !== '' && wfId !== '' && childIds.length >= 2
  }, '后台任务与受管子会话启动')

  await env.kernel.conversations.abortConversation(rootId)
  await env.kernel.conversations.waitForIdle(rootId).catch(() => {})
  await until(() => env.settled.some((s) => s.conversationId === rootId && s.outcome === 'aborted'), '主会话 aborted')
  await new Promise((r) => setTimeout(r, 80))

  const afterParent = await listRuns(env)
  assert.equal(afterParent.find((r) => r.id === subId)?.status, 'running')
  assert.equal(afterParent.find((r) => r.id === wfId)?.status, 'running')
  for (const cid of childIds) {
    assert.equal(env.kernel.conversations.getConversation(cid).status, 'working')
    assert.equal(env.settled.some((s) => s.conversationId === cid), false)
  }

  env.onEmpty = 'end'
  await env.kernel.plugins.invokeAction('builtin:workflow', 'abort', { runId: subId })
  await env.kernel.plugins.invokeAction('builtin:workflow', 'abort', { runId: wfId })
  await until(async () => {
    const runs = await listRuns(env)
    return runs.find((r) => r.id === subId)?.status === 'aborted' && runs.find((r) => r.id === wfId)?.status === 'aborted'
  }, '显式 abort 收敛')
  for (const cid of childIds) await until(() => env.settled.some((s) => s.conversationId === cid && s.outcome === 'aborted'), `子会话 #${cid} aborted`)
  await until(() => readShard(env, rootId).some((r) => r.id === subId && r.status === 'aborted') && readShard(env, rootId).some((r) => r.id === wfId && r.status === 'aborted'), '根分片收敛')
  await until(() => readBadges(env)[String(rootId)]?.count === 2, '角标聚合 2')
  await env.kernel.conversations.waitForIdle(rootId)
})

test('resume 接管后，旧工作流仍可查历史节点，但取消不能跨入新运行的子树', async () => {
  const env = sharedEnv
  resetCase(env, 'end')
  const { conversations, plugins } = env.kernel
  const root = await conversations.createConversation({ title: 'cascade-takeover' })
  const start = async (conversationId: number, name: string, body: string) => {
    const script = `export const meta = { name: "${name}", description: "t" }\n${body}`
    const { run } = await plugins.invokeAction('builtin:workflow', 'run', { conversationId, script }) as { run: WorkflowRunSummary }
    return run.id
  }
  const old = await start(root.id, 'old-owner', 'await agent("first", { maxSubagentDepth: 2 }); await sleep(60000)')
  await until(async () => (await listRuns(env)).find(r => r.id === old)?.nodes?.[0]?.status === 'done', '旧运行首节点完成')
  const child = childConvs(env, root.id)[0]!
  const { runId: current } = await plugins.invokeAction('builtin:workflow', 'subagent', {
    conversationId: root.id, prompt: 'HANG-CHILD 接管', resume: String(child.id), background: true,
  }) as { runId: string }
  const nested = await start(child.id, 'nested-owner', 'return agent("HANG-CHILD 孙节点")')
  await until(() => childConvs(env, child.id).length === 1, '新运行孙节点启动')
  const grandchild = childConvs(env, child.id)[0]!
  await plugins.invokeAction('builtin:workflow', 'abort', { runId: old }, { conversationId: grandchild.id })
  const runs = await listRuns(env)
  assert.deepEqual([old, current, nested].map(id => runs.find(r => r.id === id)?.status), ['aborted', 'running', 'running'])
  assert.equal(runs.find(r => r.id === old)?.nodes?.[0]?.conversationId, child.id)
  assert.equal(conversations.getConversation(grandchild.id).status, 'working')
  await plugins.invokeAction('builtin:workflow', 'abort', { runId: current })
  assert.equal((await listRuns(env)).find(r => r.id === nested)?.status, 'aborted')
  await conversations.waitForIdle(root.id)
})

test('嵌套动作按上游运行级联，目标相同的独立运行继续执行', async () => {
  const env = sharedEnv
  resetCase(env, 'end')
  const { plugins } = env.kernel
  const start = async (script: string) => {
    const { run } = await plugins.invokeAction('builtin:workflow', 'run', { script, conversationId: 1 }) as { run: WorkflowRunSummary }
    return run.id
  }
  const script = 'export const meta = { name: "sleeper", description: "t" }\nawait sleep(60000)'
  const sibling = await start(script)
  const parent = await start(`export const meta = { name: "dispatch", description: "t" }
    await action('builtin:workflow.run', { script: ${JSON.stringify(script)} })
    await sleep(60000)`)
  let nested: WorkflowRunSummary | undefined
  await until(async () => {
    nested = (await listRuns(env)).find(r => r.source?.upstreamExecutionId === parent)
    return nested?.status === 'running'
  }, '同一目标的嵌套动作已启动')
  await plugins.invokeAction('builtin:workflow', 'abort', { runId: parent })
  const runs = await listRuns(env)
  assert.deepEqual([parent, nested!.id, sibling].map(id => runs.find(r => r.id === id)?.status), ['aborted', 'aborted', 'running'])
  await plugins.invokeAction('builtin:workflow', 'abort', { runId: sibling })
})

test('human 红线（后台取消与同步信号桥）：归属翻转 human 的子会话不被中止，helmx 子会话照常中止', async () => {
  const env = sharedEnv
  // 1) 后台路径
  resetCase(env, 'end')
  const root1 = (await env.kernel.conversations.createConversation({ title: 'cascade-root-2' })).id
  env.parentQueue.push(fauxToolMsg('subagent', { prompt: 'HANG-CHILD 受保护任务', background: true }, { id: 'call-bg-human' }))
  await env.kernel.conversations.submitInput(root1, '派后台子代理')
  await env.kernel.conversations.waitForIdle(root1)
  let bgRunId = ''
  let bgChild = 0
  await until(async () => {
    bgRunId = (await listRuns(env)).find((r) => r.kind === 'subagent' && r.conversationId === root1)?.id ?? ''
    bgChild = childConvs(env, root1)[0]?.id ?? 0
    return bgRunId !== '' && bgChild > 0
  }, '后台 run 与子会话出现')
  env.kernel.ownership.markOwnership(bgChild, 'human')
  assert.equal(((await env.kernel.plugins.invokeAction('builtin:workflow', 'abort', { runId: bgRunId })) as { run: WorkflowRunSummary }).run.status, 'aborted')
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(env.kernel.conversations.getConversation(bgChild).status, 'working')
  assert.equal(env.settled.some((s) => s.conversationId === bgChild), false)
  await env.kernel.conversations.abortConversation(bgChild)
  await env.kernel.conversations.waitForIdle(bgChild).catch(() => {})

  // 2) 同步信号桥：human 保护 vs helmx 中止
  resetCase(env, 'hang')
  const root2 = (await env.kernel.conversations.createConversation({ title: 'cascade-root-3' })).id
  env.parentQueue.push(fauxToolMsg('subagent', { prompt: 'HANG-CHILD 同步一', background: false }, { id: 'call-sync-human' }))
  await env.kernel.conversations.submitInput(root2, '第一轮同步')
  let childA = 0
  await until(() => (childA = childConvs(env, root2)[0]?.id ?? 0) > 0, '同步子会话 A 出现')
  env.kernel.ownership.markOwnership(childA, 'human')
  await env.kernel.conversations.abortConversation(root2)
  await env.kernel.conversations.waitForIdle(root2).catch(() => {})
  await until(() => env.settled.some((s) => s.conversationId === root2 && s.outcome === 'aborted'), '父 aborted')
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(env.kernel.conversations.getConversation(childA).status, 'working')

  env.parentQueue.push(fauxToolMsg('subagent', { prompt: 'HANG-CHILD 同步二', background: false }, { id: 'call-sync-helmx' }))
  await env.kernel.conversations.submitInput(root2, '第二轮同步')
  let childB = 0
  await until(() => (childB = childConvs(env, root2).map((c) => c.id).find((id) => id !== childA) ?? 0) > 0, '同步子会话 B 出现')
  await env.kernel.conversations.abortConversation(root2)
  await until(() => env.settled.some((s) => s.conversationId === childB && s.outcome === 'aborted'), 'helmx 子会话中止')
  assert.notEqual(env.kernel.conversations.getConversation(childB).status, 'working')
  await env.kernel.conversations.abortConversation(childA)
  await env.kernel.conversations.waitForIdle(childA).catch(() => {})
})

test('多级后台：中段会话 abort 级联取消子树 run，深层 runs/badges 投影，下级父会话不复活', async () => {
  const env = sharedEnv
  resetCase(env, 'end')
  const rootId = (await env.kernel.conversations.createConversation({ title: 'cascade-root-4' })).id
  env.parentQueue.push(fauxToolMsg('subagent', { prompt: 'HANG-CHILD 一级后台', background: true, maxSubagentDepth: 2 }, { id: 'call-bg-l1' }))
  await env.kernel.conversations.submitInput(rootId, '派一级后台')
  let l1Id = ''
  let childD = 0
  await until(async () => {
    l1Id = (await listRuns(env)).find((r) => r.kind === 'subagent' && r.conversationId === rootId)?.id ?? ''
    childD = childConvs(env, rootId)[0]?.id ?? 0
    return l1Id !== '' && childD > 0
  }, '一级后台与 D 出现')
  await env.kernel.conversations.waitForIdle(rootId)

  const l2 = (await env.kernel.plugins.invokeAction('builtin:workflow', 'run', {
    conversationId: childD,
    script: 'export const meta = { name: "level2", description: "t" }\nreturn await agent("HANG-CHILD 二级", { label: "a" })',
  })) as { run: WorkflowRunSummary }
  let childD2 = 0
  await until(async () => {
    childD2 = childConvs(env, childD)[0]?.id ?? 0
    return childD2 > 0 && (await listRuns(env)).some((r) => r.id === l2.run.id && r.status === 'running')
  }, '二级 run 与孙会话 D2 出现')

  const shardBefore = readShard(env, rootId)
  assert.equal(shardBefore.some((r) => r.id === l1Id), true)
  assert.equal(shardBefore.find((r) => r.id === l2.run.id)?.conversationId, childD)
  assert.equal(readBadges(env)[String(rootId)]?.count, 1)
  assert.equal(readBadges(env)[String(childD)]?.count, 1)

  const inputsBefore = (await env.kernel.conversations.getConversationDetail(childD, { limit: 200 })).entries.filter((e) => e.kind === 'helmx.input').length
  await env.kernel.conversations.abortConversation(childD)
  await until(async () => {
    const runs = await listRuns(env)
    return runs.find((r) => r.id === l1Id)?.status === 'aborted' && runs.find((r) => r.id === l2.run.id)?.status === 'aborted'
  }, '两级 run 级联 aborted')
  await until(() => env.settled.some((s) => s.conversationId === childD2 && s.outcome === 'aborted'), '孙会话 D2 aborted')
  await new Promise((r) => setTimeout(r, 80))
  assert.equal((await env.kernel.conversations.getConversationDetail(childD, { limit: 200 })).entries.filter((e) => e.kind === 'helmx.input').length, inputsBefore)
  await until(() => readShard(env, rootId).find((r) => r.id === l2.run.id)?.status === 'aborted', '根分片收敛')
  await until(() => readShard(env, childD).some((r) => r.id === l2.run.id), 'D 分片含二级 run')
})

test('并行子代理各自插话，父会话在消费前中止仍保留两条汇报并可继续恢复', async () => {
  const env = sharedEnv
  resetCase(env, 'hang')
  const rootId = (await env.kernel.conversations.createConversation({ title: 'keep-report-on-abort' })).id
  const childGate = deferred<void>()
  const parentSecondRound = deferred<void>()
  const parentSecondGate = deferred<void>()
  let afterAbortMode = false

  env.faux.setResponses(Array.from({ length: 20 }, () => async (ctx: { messages: Array<{ role: string; content: unknown }> }, opts?: { signal?: AbortSignal }) => {
    const last = ctx.messages.at(-1)
    if (afterAbortMode) return fauxAssistantMessage('parent acknowledged kept subagent report')
    if (last?.role === 'user' && JSON.stringify(last.content ?? '').includes('KEEP-CHILD')) {
      await childGate.promise; return fauxAssistantMessage('subagent kept report body')
    }
    if (last?.role === 'toolResult') {
      parentSecondRound.resolve()
      return await new Promise<AssistantMessage>((resolve, reject) => {
        const onAbort = () => reject(new Error('parent aborted while report queued'))
        if (opts?.signal?.aborted) { onAbort(); return }
        opts?.signal?.addEventListener('abort', onAbort, { once: true })
        void parentSecondGate.promise.then(() => { opts?.signal?.removeEventListener('abort', onAbort); resolve(fauxAssistantMessage('released')) })
      })
    }
    return fauxAssistantMessage(['A', 'B'].map(label =>
      fauxToolCall('subagent', { prompt: `KEEP-CHILD ${label}`, label }, { id: `call-bg-keep-${label}` }),
    ), { stopReason: 'toolUse' })
  }))

  try {
    await env.kernel.conversations.submitInput(rootId, '派后台子代理', { requestId: 'parallel-children' })
    await parentSecondRound.promise
    childGate.resolve()
    const liveOf = () => (env.kernel.events.currentSnapshot().conversationLives ?? []).find((l) => l.conversationId === rootId)
    await until(() => liveOf()?.queuedInputs?.length === 2, '两条子代理汇报入队')
    assert.deepEqual(liveOf()?.queuedInputs?.map(q => q.mode), ['steer', 'steer'])

    await env.kernel.conversations.abortConversation(rootId)
    await env.kernel.conversations.waitForIdle(rootId).catch(() => {})
    assert.equal(env.kernel.conversations.getConversation(rootId).status, 'idle')
    assert.ok(liveOf()?.queuedInputs?.find((q) => q.origin === 'agent')?.text.includes('subagent kept report body'))

    afterAbortMode = true
    await env.kernel.conversations.continueConversation(rootId)
    await env.kernel.conversations.waitForIdle(rootId)
    const reports = (await env.kernel.conversations.getConversationDetail(rootId, { limit: 50 })).entries.flatMap(e => {
      if (e.kind !== 'helmx.input') return []
      const { origin, meta } = e.data as { origin: string; meta?: { renderer?: string; source?: { requestId: string }; backgroundRunId?: string } }
      return origin === 'agent' ? [meta] : []
    })
    assert.equal(reports.length, 2)
    for (const report of reports) {
      assert.equal(report?.renderer, 'workflow:background-report')
      assert.equal(report.source?.requestId, 'parallel-children')
      assert.ok(report.backgroundRunId)
    }
    assert.notEqual(reports[0]?.backgroundRunId, reports[1]?.backgroundRunId)
  } finally {
    childGate.resolve(); parentSecondGate.resolve()
  }
})
