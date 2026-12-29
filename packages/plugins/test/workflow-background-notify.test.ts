import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, renameSync, rmdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, it } from 'vitest'
import { HelmxError } from '@helmx/protocol'
import { createBackgroundReporter } from '../src/workflow/background.js'
import { createMemoryKvStore, WorkflowService, type RunHeader, type WorkflowKvStore } from '../src/workflow/runs/index.js'
import { createTempDir, deferred } from './helpers/plugin-test-env.js'
import { openTestService, checkOnRestart, makeNotificationHost as makeHost, readHeader, readRunDetail, runDetailPath } from './helpers/workflow-plugin-host-harness.js'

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

  it.each([
    { scenario: '后台结算恰一次', notify: true, fail: false },
    { scenario: '同步不通知', notify: false, fail: false },
    { scenario: '通知失败重启补发恰一次', notify: true, fail: true },
  ])('$scenario，终态和通知确认跨重启持久', async ({ notify, fail }) => {
    const host = makeHost(Number(fail))
    const kv = createMemoryKvStore<RunHeader>()
    const service = new WorkflowService({ dataDir, host, kv })
    const { id, status } = await service.run({ conversationId: 1, script: AGENT_SCRIPT }, notify ? { notifyParentOnSettle: true } : undefined)
    assert.equal(status, 'running')
    assert.equal(await service.wait(id), '后台节点结果')
    assert.equal(service.getRun(id).status, 'completed')
    const header = readHeader(kv, id)
    assert.equal(header.kind, 'workflow')
    assert.equal(header.notifyParentOnSettle, notify || undefined)
    const checkDelivery = (delivered: boolean) => {
      assert.equal(host.settledCalls.length, Number(delivered))
      assert.equal(typeof readHeader(kv, id).notifiedAt, delivered ? 'number' : 'undefined')
      if (!delivered) return
      const { summary, parentConversationId, agentType, execution, nodeCount } = host.settledCalls[0]!
      assert.equal(nodeCount, 1)
      assert.deepEqual([summary.id, summary.kind, summary.status, parentConversationId, agentType, execution],
        [id, 'workflow', 'completed', 1, undefined, undefined])
    }
    checkDelivery(notify && !fail)
    await service.close()
    await checkOnRestart({ dataDir, host, kv }, () => checkDelivery(notify), fail ? 2 : 1)
  })

  it('结算后崩溃补发先对账，按子会话提交顺序确认，排队、已撤回及无回执的输入均不能授权', async (t) => {
    const kv = createMemoryKvStore<RunHeader>()
    const host = makeHost()
    const id = 'wf_guidance_outbox'
    const requests = ['newer', 'older', 'queued', 'withdrawn', 'missing']
    kv.set(id, {
      id, kind: 'subagent', name: 'review', conversationId: 1, status: 'completed', phase: 'settled',
      createdAt: 1, updatedAt: 2, notifyParentOnSettle: true, execution: { conversationId: 42 },
      workId: 'b'.repeat(32), revision: 1,
      pendingGuidance: requests.map((requestId, i) => ({ childId: 42, requestId, inputId: `parent-${i}`, revision: i + 2 })),
    })
    const queried: string[] = []
    await checkOnRestart({
      dataDir: createTempDir(t, 'wf-guidance-outbox-'), host, kv,
      async getConversationSubmission(childId, requestId) {
        assert.equal(childId, 42)
        queried.push(requestId)
        switch (requestId) {
          case 'newer': return { requestId, id: 12, status: 'done' }
          case 'older': return { requestId, id: 11, status: 'placed' }
          case 'queued': return { requestId, id: 13, status: 'queued' }
          case 'withdrawn': return { requestId, id: 14, status: 'unanswered', unplaced: true }
        }
      },
    }, () => {
      assert.deepEqual(queried, requests)
      assert.deepEqual(host.settledCalls.map(c => c.summary.guidance), [{ inputId: 'parent-0', revision: 2 }])
      const header = readHeader(kv, id)
      assert.ok(header.kind === 'subagent' && header.notifiedAt)
      assert.equal(header.pendingGuidance, undefined)
      assert.equal(header.guidanceSubmissionId, 12)
    }, 2)
  })

  it('静默预设在会话中启动时仍向父会话汇报结果', async (t) => {
    const host = makeHost()
    const service = openTestService(t, { host })
    await service.save({ script: AGENT_SCRIPT })
    await service.savePreset({ id: 'quiet', name: 'Quiet', workflowName: 'bg-notify', notify: 'never' })
    const run = await service.run({ conversationId: 1, preset: 'quiet' }, { notifyParentOnSettle: true })
    await service.wait(run.id)
    assert.equal(run.notify, undefined)
    assert.deepEqual(host.settledCalls.map(call => [call.parentConversationId, call.summary.result]), [[1, '后台节点结果']])
  })

  it('补发时沿用结算模型，忽略后续空闲切模和子会话的新配置', async (t) => {
    const dataDir = createTempDir(t, 'wf-bgnotify-model-')
    const kv = createMemoryKvStore<RunHeader>()
    const host = makeHost(1)
    const lookup = host.getConversation
    let model = 'test/settled'
    host.getConversation = id => ({ ...lookup(id), model, thinkingLevel: 'high' })
    host.spawnAgent = async request => {
      request.onResolved?.({ conversationId: 2 })
      return 'done'
    }
    const service = new WorkflowService({ dataDir, host, kv })
    try {
      const { run } = await service.startBackgroundAgent({ parentConversationId: 1, prompt: 'task', model: 'tier/requested' })
      await service.wait(run.id)
      assert.equal(host.settledCalls.length, 0)
      model = 'test/next'
      await service.syncNodeModel(run.id, 'subagent-0', { model })
    } finally { await service.close() }
    await checkOnRestart({ dataDir, host, kv }, () => {
      assert.deepEqual(host.settledCalls.map(call => call.settledModel), [{ model: 'test/settled', thinkingLevel: 'high' }])
    })
  })

  it('父通知只确认已保存的检查点，inspect 保留完整节点形状', async (t) => {
    const kv = createMemoryKvStore<RunHeader>()
    const host = makeHost()
    const agentType = 'a'.repeat(600)
    host.spawnAgent = async (request) => {
      request.onResolved?.({ conversationId: 2 })
      return { text: 'full result' }
    }
    const service = openTestService(t, { dataDir, host, kv })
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

    const reopened = openTestService(t, { dataDir, host, kv })
    await reopened.init()
    const run = reopened.getRun(id)
    assert.deepEqual([run.status, run.result, run.nodes?.[0]?.status], ['completed', undefined, 'done'])
    assert.equal(host.settledCalls.length, 1)
    assert.equal(readHeader(kv, id).notifiedAt, header.notifiedAt)
    assert.deepEqual({ spawns, guardedAborts: host.guardedAborts }, { spawns: 1, guardedAborts: [] })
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

it('纠偏通知隔离父请求、工作及启动版本，无来源的纠偏也排队送达', async () => {
  const source = { conversationId: 1, requestId: 'original', inputId: 'first' }
  const guidance = { inputId: 'second', revision: 2 }
  const base = {
    name: 'peer', conversationId: 1, kind: 'subagent' as const, status: 'running' as const, createdAt: 1, updatedAt: 2,
    workId: 'a'.repeat(32), revision: 1, source, guidance,
  }
  const reporter = createBackgroundReporter({
    getConversation: () => ({ status: 'working' }), emitEvent: () => {}, isConversationCancelling: () => false,
    listActiveRuns: () => [
      { ...base, id: 'same' }, { ...base, id: 'different-work', workId: 'b'.repeat(32) },
      { ...base, id: 'different-launch', revision: 2 }, { ...base, id: 'different-correction', guidance: { inputId: 'third', revision: 2 } },
      { ...base, id: 'different-revision', guidance: { ...guidance, revision: 3 } },
      { ...base, id: 'different-source', source: { ...source, requestId: 'other' } },
      { ...base, id: 'no-source', source: undefined, workId: undefined, revision: undefined, guidance: { inputId: 'ordinary' } },
      { ...base, id: 'unknown', source: undefined, workId: undefined, revision: undefined, guidance: undefined },
    ],
    async deliverAgentReport(_id, text, opts) {
      const { runId, otherRunningTasks, revision, guidance: delivered } = JSON.parse(text.split('\n').slice(1).join('\n'))
      assert.deepEqual(otherRunningTasks.map((task: { runId: string }) => task.runId),
        runId === 'bound' ? ['same'] : runId === 'corrected' ? ['no-source'] : [])
      assert.equal(opts.whenBusy, runId === 'unknown-run' ? 'steer' : 'followUp')
      if (runId === 'bound') assert.deepEqual([revision, delivered], [1, guidance])
    },
  })
  await reporter.deliver({ ...base, status: 'completed', id: 'bound' }, { parentConversationId: 1 })
  const ordinary = { id: 'unknown-run', name: 'ordinary', status: 'completed' as const, conversationId: 1, createdAt: 1, updatedAt: 2 }
  await reporter.deliver({ ...ordinary, kind: 'subagent', id: 'corrected', guidance: { inputId: 'ordinary' } }, { parentConversationId: 1 })
  await reporter.deliver(ordinary, { parentConversationId: 1 })
})

it('createBackgroundReporter 契约矩阵与忙时策略：kind × 终态恒 steer；working+runtimeModelOverride 降级 followUp', async () => {
  const submits: Array<{ conversationId: number; text: string; opts: { whenBusy?: string; requestId: string; meta: Record<string, unknown> } }> = []
  const reporter = createBackgroundReporter({
    getConversation: () => ({ status: 'idle' }), emitEvent: () => {}, isConversationCancelling: () => false, listActiveRuns: () => [],
    deliverAgentReport: async (conversationId, text, opts) => { submits.push({ conversationId, text, opts }) },
  })
  const kinds = ['subagent', 'workflow'] as const
  const statuses = ['completed', 'failed', 'aborted'] as const
  for (const kind of kinds) {
    for (const status of statuses) {
      const runId = `wf_matrix_${kind}_${status}`
      const subagent = kind === 'subagent'
      const nodes = Array.from({ length: subagent ? 1 : 2 }, (_, i) => ({
        id: `n${i}`, kind: 'agent', status: 'done' as const, model: 'tier/requested', prompt: 'private prompt', output: 'private result', durationMs: 700,
      }))
      await reporter.deliver({
        id: runId, name: 'matrix', conversationId: 1, kind, status, createdAt: 1, settledAt: 1001, updatedAt: 9999, nodes,
        ...(status === 'completed' ? { result: { done: true } } : { error: status === 'failed' ? 'boom' : 'aborted by operator' }),
      }, { parentConversationId: 1, ...(subagent ? { agentType: 'worker', settledModel: { model: 'openai/gpt-5', thinkingLevel: 'high' } } : {}) })
      const call = submits.at(-1)!
      const report = JSON.parse(call.text.slice(call.text.indexOf('\n') + 1)) as { runId: string; name: string; status: string }
      assert.deepEqual({ runId: report.runId, name: report.name, status: report.status }, { runId, name: 'matrix', status })
      assert.deepEqual(call.opts.meta['report'], {
        ...report, ...(subagent ? { durationMs: 700, model: 'openai/gpt-5', thinkingLevel: 'high' } : { durationMs: 1000, nodeCount: 2 }),
      })
      assert.doesNotMatch(call.text, /model|thinkingLevel|durationMs|nodeCount|private|tier\//)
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

  const execution = { nodeId: 'remote', executionId: 'ext-1' }
  await reporter.deliver({
    id: 'wf_ext', name: 'external', kind: 'subagent', status: 'completed', createdAt: 1, updatedAt: 100,
    nodes: [{ id: 'n', kind: 'agent', status: 'done', ...execution, agentType: 'acp:worker', model: 'tier/requested', prompt: 'private prompt' }],
  }, { parentConversationId: 1, execution })
  assert.deepEqual(submits.at(-1)!.opts.meta['report'], {
    runId: 'wf_ext', name: 'external', status: 'completed', otherRunningTasks: [], execution, agentType: 'acp:worker',
  })
  assert.doesNotMatch(submits.at(-1)!.text, /acp:worker|tier\/requested|private prompt/)

  for (const [idx, c] of ([
    { parent: { id: 1, status: 'working', runtimeModelOverride: true }, expected: 'followUp' },
    { parent: { id: 1, status: 'working', runtimeModelOverride: false }, expected: 'steer' },
    { parent: { id: 1, status: 'working' }, expected: 'steer' },
    { parent: { id: 1, status: 'idle', runtimeModelOverride: true }, expected: 'steer' },
  ] as const).entries()) {
    const busySubmits: Array<{ whenBusy?: string }> = []
    const r = createBackgroundReporter({
      getConversation: () => c.parent, emitEvent: () => {}, isConversationCancelling: () => false, listActiveRuns: () => [],
      deliverAgentReport: async (_cid, _t, opts) => { busySubmits.push({ whenBusy: opts.whenBusy }) },
    })
    await r.deliver({ id: `wf_busy_${idx}`, name: 'busy', conversationId: 1, kind: 'subagent', status: 'completed', createdAt: 1, updatedAt: 2, result: { ok: true } }, { parentConversationId: 1, agentType: 'worker' })
    assert.deepEqual(busySubmits, [{ whenBusy: c.expected }])
  }
})
