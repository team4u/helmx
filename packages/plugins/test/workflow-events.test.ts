/**
 * WorkflowService 事件发布、重放缓存标记、节流窗口、重启恢复、meta 元数据透传与节点排序测试。
 */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test, vi, type TestContext } from 'vitest'
import type { WorkflowRunSummary } from '../src/contracts.js'
import { EventHub } from '@helmx/kernel/testing'
import { WorkflowService, type WorkflowServiceHost } from '../src/workflow/runs/index.js'
import { makeWorkflowServiceEnv, makeWorkflowServiceHost } from './helpers/workflow-plugin-host-harness.js'

function makeEnv(t: TestContext, spawnAgent: WorkflowServiceHost['spawnAgent'], overrides?: Partial<WorkflowServiceHost> & { concurrency?: number }) {
  const events = new EventHub({ initialSeq: 0, snapshot: () => ({ seq: 0, conversations: [], pendingAsks: [], plugins: [], ui: [], pluginDocs: [] }) })
  const updates: WorkflowRunSummary[] = []
  events.subscribe((frame) => {
    const ev = frame.event as { type: string; payload?: { run?: WorkflowRunSummary } }
    if (ev.type === 'workflow.updated' && ev.payload?.run) updates.push(ev.payload.run)
  })
  const { concurrency, ...hostOver } = overrides ?? {}
  const env = makeWorkflowServiceEnv(t, spawnAgent, { emitEvent: (type, payload) => events.publish(type, payload), ...hostOver }, undefined, 'helmx-workflow-events-')
  const service = concurrency !== undefined ? new WorkflowService({ dataDir: env.dataDir, kv: env.kv, host: env.host, concurrency }) : env.service
  t.onTestFinished(async () => { if (service !== env.service) await service.close(); events.close() })
  return { dataDir: env.dataDir, kv: env.kv, service, updates }
}

test('重放缓存标记透传到 getRun/listRuns/事件/重启摘要；节点更新跨 250ms 节流窗口不丢结果', async (t) => {
  let spawns = 0
  let now = 1_000
  const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now)
  t.onTestFinished(() => nowSpy.mockRestore())
  const env = makeEnv(t, async () => { spawns += 1; now += 300; return '同一结果' })
  const script = 'export const meta = { name: "cache-summary", description: "public cache metadata" }\nconst a = await agent("first", { label: "a" }); const b = await agent("second", { resume: "a" }); return { a, b }'

  const original = await env.service.run({ conversationId: 1, script })
  assert.deepEqual(await env.service.wait(original.id), { a: '同一结果', b: '同一结果' })
  assert.equal(spawns, 2)
  assert.ok(env.updates.some((u) => u.id === original.id && u.status === 'running' && u.nodes?.some((n) => n.kind === 'agent' && n.status === 'done')))
  assert.equal(env.updates.findLast((u) => u.id === original.id)?.status, 'completed')

  const replay = await env.service.run({ script, resumeFromRunId: original.id })
  assert.deepEqual(await env.service.wait(replay.id), { a: '同一结果', b: '同一结果' })
  assert.equal(spawns, 2)
  for (const s of [env.service.getRun(replay.id), env.service.listRuns().find((r) => r.id === replay.id)!, env.updates.findLast((r) => r.id === replay.id)!]) {
    assert.equal(s.nodes?.length, 2)
    assert.ok(s.nodes!.every((n) => n.status === 'done' && n.cached === true))
  }
  const revived = new WorkflowService({ dataDir: env.dataDir, kv: env.kv, host: makeWorkflowServiceHost() })
  try { assert.ok(revived.getRun(replay.id).nodes!.every((n) => n.cached === true)) } finally { await revived.close() }
})

test('启动恢复中断 run 发布 workflow.updated；run 摘要携带 meta 元数据与 subagent kind 区分', async (t) => {
  const env = makeEnv(t, async () => 'ok')
  const id = 'wf_interrupted'
  env.kv.set(id, { id, kind: 'workflow', name: 'interrupted', conversationId: 1, status: 'running', phase: 'running', createdAt: 1, updatedAt: 1, journalPath: join(env.dataDir, 'unused.workflow.jsonl') })
  await env.service.init()
  assert.equal(env.service.getRun(id).status, 'failed')
  assert.deepEqual([env.updates.length, env.updates[0]?.id, env.updates[0]?.status], [1, id, 'failed'])

  const script = `export const meta = { name: "meta-carry", description: "验证元数据透传", phases: [{ title: "准备", detail: "环境检查", model: "glm-4.7" }, { title: "执行" }] }\nphase("准备"); await agent("先检查"); return "完成"`
  const run = await env.service.run({ conversationId: 1, script })
  assert.deepEqual([run.kind, run.description, JSON.parse(JSON.stringify(run.phases))], ['workflow', '验证元数据透传', [{ title: '准备', detail: '环境检查', model: 'glm-4.7' }, { title: '执行' }]])
  await env.service.wait(run.id)
  for (const s of [env.service.getRun(run.id), env.service.listRuns().find((r) => r.id === run.id)!, env.updates.findLast((u) => u.id === run.id && u.status === 'completed')!]) {
    assert.deepEqual([s.kind, s.description], ['workflow', '验证元数据透传'])
  }

  const bg = await env.service.startBackgroundAgent({ parentConversationId: 1, prompt: '后台任务', agentType: 'researcher' }, { notifyParentOnSettle: false })
  assert.equal(bg.run.kind, 'subagent')
  await env.service.wait(bg.run.id)
  assert.equal(env.service.getRun(bg.run.id).kind, 'subagent')
})

test('phase/log 与 onResolved 0ms 立即推送；混合节点按 index 全序输出且排队节点展示 pending', async (t) => {
  const env1 = makeEnv(t, async (req) => {
    req.onResolved?.({ conversationId: 4242, meta: { 'builtin:worktree': { worktree: { path: '/tmp/wt-iso', branch: 'helmx/wf-1' } } } })
    req.onGateResult?.({ ok: true, output: '' })
    return '完成结果'
  }, { async runGate() { return { ok: true, output: '' } } })
  const run1 = await env1.service.run({
    conversationId: 1,
    script: `export const meta = { name: "immediate-push", description: "立即推送" }\nphase("阶段甲"); log("开始执行"); return await agent("干活", { gate: "pnpm test" })`,
  })
  assert.equal(await env1.service.wait(run1.id), '完成结果')
  const runningEvents = env1.updates.filter((u) => u.id === run1.id && u.status === 'running')
  assert.ok(runningEvents.some((u) => u.progress?.some((p) => p.kind === 'phase' && p.title === '阶段甲')))
  assert.ok(runningEvents.some((u) => u.progress?.some((p) => p.kind === 'log' && p.message === '开始执行')))
  assert.ok(runningEvents.some((u) => u.nodes?.some((n) => n.kind === 'agent' && n.conversationId === 4242 && n.worktree?.path === '/tmp/wt-iso' && n.gateCommand === 'pnpm test')))
  assert.ok(env1.updates.findLast((u) => u.id === run1.id && u.status === 'completed')?.progress?.some((p) => p.kind === 'phase'))

  const env2 = makeEnv(t, async (req) => {
    if (req.prompt === '首个慢任务') { await new Promise((r) => setTimeout(r, 300)); return '慢完成' }
    return '快完成'
  }, {
    concurrency: 1,
    async invokeAction(_p, actionId) { assert.equal(actionId, 'io.flush'); return { flushed: true } },
    listActions: () => [{ pluginId: 'builtin:test', id: 'io.flush', description: '测试动作', inputSchema: { type: 'object' }, outputSchema: { type: 'object' } }],
  })
  const run2 = await env2.service.run({
    conversationId: 1,
    script: `export const meta = { name: "mixed-order", description: "混合排序" }\nphase("阶段一"); const slow = agent("首个慢任务", { label: "slow" }); const flush = action("io.flush"); const quick = agent("第二个任务", { label: "quick" }); const results = await Promise.all([slow, quick]); await flush; return results`,
  })
  assert.deepEqual(await env2.service.wait(run2.id), ['慢完成', '快完成'])
  const final = env2.service.getRun(run2.id)
  assert.deepEqual(final.nodes?.map((n) => n.id), ['agent-0', 'action-1', 'agent-2'])
  assert.deepEqual([final.nodes?.[1]?.label, final.nodes?.[1]?.phaseTitle, final.nodes?.[1]?.phaseIndex], ['io.flush', '阶段一', 0])
  assert.ok(final.nodes?.every((n) => n.status === 'done'))
  assert.ok(env2.updates.some((u) => u.id === run2.id && u.nodes?.some((n) => n.kind === 'agent' && n.label === 'quick' && n.status === 'pending')))
  assert.ok(env2.updates.some((u) => u.id === run2.id && u.nodes?.some((n) => n.kind === 'action' && n.status === 'pending')))
})
