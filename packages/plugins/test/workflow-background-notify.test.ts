import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, renameSync, rmdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, it } from 'vitest'
import { HelmxError, type AgentExecutionInfo } from '@helmx/protocol'
import type { WorkflowRunSummary } from '../src/contracts.js'
import { createBackgroundReporter } from '../src/workflow/background.js'
import { createMemoryKvStore, WorkflowService, type RunHeader, type WorkflowKvStore, type WorkflowServiceHost } from '../src/workflow/runs/index.js'
import { createTempDir, deferred, makeConversationSummary } from './helpers/plugin-test-env.js'
import { makeWorkflowServiceHost, readRunDetail, runDetailPath } from './helpers/workflow-plugin-host-harness.js'

interface SettledCall {
  summary: WorkflowRunSummary
  parentConversationId: number
  agentType?: string
  execution?: AgentExecutionInfo
}
interface NotifyHost extends WorkflowServiceHost {
  settledCalls: SettledCall[]
  guardedAborts: number[]
  notifyFailTimes: number
}

function makeHost(): NotifyHost {
  const settledCalls: SettledCall[] = []
  const guardedAborts: number[] = []
  const host: NotifyHost = Object.assign(makeWorkflowServiceHost({
    spawnAgent: async () => '后台节点结果',
    invokeAction: async () => { throw new Error('此测试不调用动作') },
    getConversation: (id) => makeConversationSummary({ id, title: `conv-${id}`, cwd: '/tmp', model: 'x/y', createdAt: 0, updatedAt: 0 }),
    abortConversationGuarded: async (id) => { guardedAborts.push(id) },
    onBackgroundAgentSettled: async (summary, info) => {
      if (host.notifyFailTimes > 0) { host.notifyFailTimes--; throw new Error('simulated notify failure') }
      settledCalls.push({ summary, ...info })
    },
  }), { settledCalls, guardedAborts, notifyFailTimes: 0 })
  return host
}

const readHeader = (kv: WorkflowKvStore<RunHeader>, runId: string): RunHeader => {
  const hit = kv.get(runId)
  assert.ok(hit !== undefined, `missing RunHeader for ${runId}`)
  return hit
}

const AGENT_SCRIPT = 'export const meta = { name: "bg-notify", description: "t" }\nreturn await agent("后台任务")'

function seedTwoChildren(kv: WorkflowKvStore<RunHeader>, runId: string): void {
  const now = Date.now()
  kv.set(runId, {
    id: runId, kind: 'subagent', name: 'subagent:worker', conversationId: 1, status: 'running', phase: 'running',
    createdAt: now, updatedAt: now, notifyParentOnSettle: true, agentType: 'worker',
    execution: { nodeId: 'local', conversationId: 31 },
    nodes: [31, 32].map((cid, i) => ({ id: `subagent-${i}`, kind: 'agent', label: 'subagent:worker', status: 'running', startedAt: now, conversationId: cid })),
  })
}

describe('后台 workflow run 通知与恢复', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'wf-bgnotify-'))
  afterAll(() => rmSync(dataDir, { recursive: true, force: true }))

  it('notifyParentOnSettle：结算后恰一次通知（kind=workflow、无 agentType/execution），notifiedAt 持久，重开不补发', async () => {
    const host = makeHost()
    const kv = createMemoryKvStore<RunHeader>()
    const service = new WorkflowService({ dataDir, host, kv })
    const started = await service.run({ conversationId: 1, script: AGENT_SCRIPT }, { notifyParentOnSettle: true })
    assert.equal(started.status, 'running')
    assert.equal(await service.wait(started.id), '后台节点结果')
    assert.equal(host.settledCalls.length, 1)
    const call = host.settledCalls[0]!
    assert.deepEqual({ id: call.summary.id, kind: call.summary.kind, status: call.summary.status, parent: call.parentConversationId, agentType: call.agentType, execution: call.execution }, {
      id: started.id, kind: 'workflow', status: 'completed', parent: 1, agentType: undefined, execution: undefined,
    })
    const header = readHeader(kv, started.id)
    assert.equal(header.kind, 'workflow')
    assert.equal(header.notifyParentOnSettle, true)
    assert.equal(typeof header.notifiedAt, 'number')

    await service.close()
    const reopened = new WorkflowService({ dataDir, host, kv })
    await reopened.init()
    assert.equal(host.settledCalls.length, 1)
    await reopened.close()
  })

  it('父通知只确认已保存的检查点，inspect 保留完整节点形状', async (t) => {
    const kv = createMemoryKvStore<RunHeader>()
    const host = makeHost()
    const agentType = 'a'.repeat(600)
    host.spawnAgent = async (request) => {
      request.onResolved?.({ conversationId: 2 })
      return { text: 'full result' }
    }
    const service = new WorkflowService({ dataDir, host, kv })
    t.onTestFinished(() => service.close())
    const { run } = await service.startBackgroundAgent({ parentConversationId: 1, prompt: 'work', agentType })
    await service.wait(run.id)
    const detail = readRunDetail(dataDir, run.id)
    const header = readHeader(kv, run.id)
    assert.equal(header.snapshotSeq, detail.snapshotSeq)
    assert.equal(typeof header.notifiedAt, 'number')
    assert.equal(host.settledCalls.length, 1)
    const node = service.getRun(run.id).nodes?.[0]
    assert.deepEqual(node, detail.nodes?.[0])
    assert.deepEqual([node?.agentType, node?.output, node?.outputPreview], [agentType, { text: 'full result' }, undefined])
  })

  it('终态详情写入失败后，父通知与终态一同提交，重开不恢复已完成任务', async (t) => {
    const dataDir = createTempDir(t, 'wf-bgnotify-detail-io-')
    const kv = createMemoryKvStore<RunHeader>()
    const host = makeHost()
    const result = deferred<string>()
    let spawns = 0
    host.spawnAgent = async (request) => {
      spawns += 1
      request.onResolved?.({ conversationId: 42 })
      return result.promise
    }
    const service = new WorkflowService({ dataDir, host, kv })
    t.onTestFinished(async () => {
      result.resolve('finished')
      await service.close()
    })
    const { id } = await service.run({ conversationId: 1, script: AGENT_SCRIPT }, { notifyParentOnSettle: true })
    const detailPath = runDetailPath(dataDir, id)
    const previousPath = `${detailPath}.previous`
    renameSync(detailPath, previousPath)
    mkdirSync(detailPath)
    try {
      const waiting = service.wait(id)
      result.resolve('finished')
      await assert.rejects(waiting, (error) => error instanceof HelmxError && error.code === 'io_error')
    } finally {
      rmdirSync(detailPath)
      renameSync(previousPath, detailPath)
    }

    assert.deepEqual(host.settledCalls.map(({ summary }) => [summary.status, summary.result]), [['completed', 'finished']])
    const header = readHeader(kv, id)
    assert.deepEqual([header.status, header.phase, header.resultPreview, header.nodes?.[0]?.status], ['completed', 'settled', 'finished', 'done'])
    assert.equal(typeof header.notifiedAt, 'number')
    assert.ok((header.snapshotSeq ?? 0) > (readRunDetail(dataDir, id).snapshotSeq ?? 0))
    await service.close()

    const reopened = new WorkflowService({ dataDir, host, kv })
    t.onTestFinished(() => reopened.close())
    await reopened.init()
    const run = reopened.getRun(id)
    assert.deepEqual([run.status, run.result, run.nodes?.[0]?.status], ['completed', undefined, 'done'])
    assert.equal(host.settledCalls.length, 1)
    assert.equal(readHeader(kv, id).notifiedAt, header.notifiedAt)
    assert.deepEqual({ spawns, guardedAborts: host.guardedAborts }, { spawns: 1, guardedAborts: [] })
  })

  it('同步 run（无 notify）：不创建通知义务，onBackgroundAgentSettled 绝不触发', async () => {
    const host = makeHost()
    const kv = createMemoryKvStore<RunHeader>()
    const service = new WorkflowService({ dataDir, host, kv })
    const started = await service.run({ conversationId: 1, script: AGENT_SCRIPT })
    await service.wait(started.id)
    assert.equal(service.getRun(started.id).status, 'completed')
    assert.equal(host.settledCalls.length, 0)
    assert.equal(readHeader(kv, started.id).notifyParentOnSettle, undefined)
    await service.close()
    await new WorkflowService({ dataDir, host, kv }).init()
    assert.equal(host.settledCalls.length, 0)
  })

  it('通知失败不推翻终态：notifiedAt 不置位，重启 init 按 outbox 补发恰一次', async () => {
    const host = makeHost()
    host.notifyFailTimes = 1
    const kv = createMemoryKvStore<RunHeader>()
    const service = new WorkflowService({ dataDir, host, kv })
    const started = await service.run({ conversationId: 1, script: AGENT_SCRIPT }, { notifyParentOnSettle: true })
    await service.wait(started.id)
    assert.equal(service.getRun(started.id).status, 'completed')
    assert.equal(host.settledCalls.length, 0)
    assert.equal(readHeader(kv, started.id).notifiedAt, undefined)
    await service.close()

    const reopened = new WorkflowService({ dataDir, host, kv })
    await reopened.init()
    assert.equal(host.settledCalls.length, 1)
    assert.equal(host.settledCalls[0]!.summary.status, 'completed')
    assert.equal(typeof readHeader(kv, started.id).notifiedAt, 'number')
    await reopened.close()

    const again = new WorkflowService({ dataDir, host, kv })
    await again.init()
    assert.equal(host.settledCalls.length, 1)
    await again.close()
  })

  it.each([
    { label: '后台 workflow running：标记、守卫中止、保留 resume 提示并补发通知', runId: 'wf_bgdead000001', childId: 77, notify: true },
    { label: '同步 workflow running：同样守卫中止防孤儿，但绝不通知父会话', runId: 'wf_syncdead0001', childId: 88, notify: false },
  ])('重启恢复（$label）', async ({ runId, childId, notify }) => {
    const host = makeHost()
    const kv = createMemoryKvStore<RunHeader>()
    kv.set(runId, {
      id: runId, kind: 'workflow', name: notify ? 'bg-notify' : 'sync', conversationId: 1, status: 'running', phase: 'running',
      createdAt: 1, updatedAt: 1, ...(notify ? { notifyParentOnSettle: true } : {}),
      journalPath: join(dataDir, 'runs', `${runId}.jsonl`),
      nodes: [{ id: 'agent-0', kind: 'agent', label: '任务', status: 'running', startedAt: 1, conversationId: childId }],
    })
    const service = new WorkflowService({ dataDir, host, kv, autoRecoverOnRestart: false })
    await service.prepareRecovery()
    assert.deepEqual(host.guardedAborts, [childId])
    await service.init()
    const s = service.getRun(runId)
    assert.equal(s.status, 'failed')
    assert.ok(s.error?.includes('resumeFromRunId'))
    if (notify) assert.ok(s.error?.includes('interrupted by process restart'))
    assert.deepEqual(host.guardedAborts, [childId, childId])
    assert.ok(s.nodes?.every((n) => n.status === 'failed'))
    assert.equal(host.settledCalls.length, notify ? 1 : 0)
    if (notify) {
      assert.equal(host.settledCalls[0]!.summary.status, 'failed')
      assert.equal(host.settledCalls[0]!.parentConversationId, 1)
      assert.equal(typeof readHeader(kv, runId).notifiedAt, 'number')
    }
    await service.close()
  })

  it('真实启动崩溃恢复：onResolved 子会话即时持久，第二服务按权威 IDs 标记/守卫中止/补发通知', async () => {
    const host = makeHost()
    const kv = createMemoryKvStore<RunHeader>()
    const spawned = deferred<void>()
    host.spawnAgent = async (req) => { req.onResolved?.({ conversationId: 42 }); spawned.resolve(); await new Promise<never>((_, reject) => {
      req.signal?.addEventListener('abort', () => reject(new Error('spawn aborted')), { once: true })
    }) }
    const service = new WorkflowService({ dataDir, host, kv })
    const started = await service.run({ conversationId: 1, script: AGENT_SCRIPT }, { notifyParentOnSettle: true })
    assert.equal(started.status, 'running')
    await Promise.race([spawned.promise, new Promise<never>((_, rej) => setTimeout(() => rej(new Error('onResolved timeout')), 5_000).unref?.())])
    assert.deepEqual(readHeader(kv, started.id).childConversationIds, [42])

    const revived = new WorkflowService({ dataDir, host, kv, autoRecoverOnRestart: false })
    await revived.prepareRecovery()
    assert.deepEqual(host.guardedAborts, [42])
    await revived.init()
    assert.deepEqual(host.guardedAborts, [42, 42])
    const s = revived.getRun(started.id)
    assert.equal(s.status, 'failed')
    assert.ok(s.error?.includes('interrupted by process restart') && s.error?.includes('resumeFromRunId'))
    assert.equal(host.settledCalls.length, 1)
    assert.deepEqual({ id: host.settledCalls[0]!.summary.id, status: host.settledCalls[0]!.summary.status, parent: host.settledCalls[0]!.parentConversationId }, {
      id: started.id, status: 'failed', parent: 1,
    })
    assert.equal(typeof readHeader(kv, started.id).notifiedAt, 'number')
    await revived.close()
    await service.close()
  })
})

it('prepareRecovery 屏障：意外错误上抛可重试恢复；ownership_conflict 与 not_found 容忍跳过', async (t) => {
  const kv1 = createMemoryKvStore<RunHeader>()
  seedTwoChildren(kv1, 'wf_barrier_io')
  const host1 = makeHost()
  const realAbort = host1.abortConversationGuarded.bind(host1)
  let failFirst = true
  host1.abortConversationGuarded = async (id) => {
    if (failFirst && id === 31) throw new Error('simulated persistence IO failure')
    return realAbort(id)
  }
  const s1 = new WorkflowService({ dataDir: createTempDir(t, 'wf-barrier-io-'), kv: kv1, host: host1 })
  await assert.rejects(() => s1.prepareRecovery(), /simulated persistence IO failure/)
  failFirst = false
  host1.guardedAborts.length = 0
  await s1.prepareRecovery()
  assert.deepEqual(host1.guardedAborts, [31, 32])

  const kv2 = createMemoryKvStore<RunHeader>()
  seedTwoChildren(kv2, 'wf_barrier_human')
  const host2 = makeHost()
  host2.abortConversationGuarded = async (id) => {
    host2.guardedAborts.push(id)
    if (id === 31) throw new HelmxError('ownership_conflict', 'human 红线', 409, { conversationId: 31 })
    if (id === 32) throw new HelmxError('not_found', '会话不存在：32', 404, { conversationId: 32 })
  }
  await new WorkflowService({ dataDir: createTempDir(t, 'wf-barrier-human-'), kv: kv2, host: host2 }).prepareRecovery()
  assert.deepEqual(host2.guardedAborts, [31, 32])
})

it('createBackgroundReporter 契约矩阵与忙时策略：kind × 终态恒 steer；working+runtimeModelOverride 降级 followUp', async () => {
  const submits: Array<{ conversationId: number; text: string; opts: { whenBusy?: string; requestId: string; meta: Record<string, unknown> } }> = []
  const reporter = createBackgroundReporter({
    getConversation: () => ({ id: 1 }), emitEvent: () => {}, isConversationCancelling: () => false, listActiveRuns: () => [],
    deliverAgentReport: async (conversationId, text, opts) => { submits.push({ conversationId, text, opts }) },
  })
  const kinds = ['subagent', 'workflow'] as const
  const statuses = ['completed', 'failed', 'aborted'] as const
  for (const kind of kinds) {
    for (const status of statuses) {
      const runId = `wf_matrix_${kind}_${status}`
      await reporter.deliver({
        id: runId, name: 'matrix', conversationId: 1, kind, status, createdAt: 1, updatedAt: 2,
        ...(status === 'completed' ? { result: { done: true } } : { error: status === 'failed' ? 'boom' : 'aborted by operator' }),
      }, { parentConversationId: 1, ...(kind === 'subagent' ? { agentType: 'worker' } : {}) })
      const call = submits.at(-1)!
      const report = JSON.parse(call.text.slice(call.text.indexOf('\n') + 1)) as { runId: string; name: string; status: string }
      assert.deepEqual({ runId: report.runId, name: report.name, status: report.status }, { runId, name: 'matrix', status })
      assert.deepEqual(call.opts.meta['report'], report)
      assert.equal(call.conversationId, 1)
      assert.equal('origin' in call.opts, false)
      assert.equal(call.opts.whenBusy, 'steer')
      assert.equal(call.opts.requestId, `helmx:${kind}-report:${runId}`)
      assert.equal(call.opts.meta['kind'], `${kind}_report`)
      assert.equal(call.opts.meta['renderer'], 'workflow:background-report')
      assert.ok(call.text.includes(`"${runId}"`))
    }
  }
  assert.equal(submits.length, 6)

  for (const [idx, c] of [
    { parent: { id: 1, status: 'working', runtimeModelOverride: true }, expected: 'followUp' },
    { parent: { id: 1, status: 'working', runtimeModelOverride: false }, expected: 'steer' },
    { parent: { id: 1, status: 'working' }, expected: 'steer' },
    { parent: { id: 1, status: 'idle', runtimeModelOverride: true }, expected: 'steer' },
  ].entries()) {
    const busySubmits: Array<{ whenBusy?: string }> = []
    const r = createBackgroundReporter({
      getConversation: () => c.parent, emitEvent: () => {}, isConversationCancelling: () => false, listActiveRuns: () => [],
      deliverAgentReport: async (_cid, _t, opts) => { busySubmits.push({ whenBusy: opts.whenBusy }) },
    })
    await r.deliver({ id: `wf_busy_${idx}`, name: 'busy', conversationId: 1, kind: 'subagent', status: 'completed', createdAt: 1, updatedAt: 2, result: { ok: true } }, { parentConversationId: 1, agentType: 'worker' })
    assert.deepEqual(busySubmits, [{ whenBusy: c.expected }])
  }
})
