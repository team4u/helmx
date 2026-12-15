import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, it } from 'vitest'
import { HelmxError, type AgentExecutionInfo } from '@helmx/protocol'
import { withWorkflowSpawnMeta, type WorkflowRunSummary } from '../src/contracts.js'
import { createMemoryKvStore, WorkflowService, type RunHeader, type WorkflowKvStore, type WorkflowServiceHost } from '../src/workflow/runs/index.js'
import { assertRejectsCode, deferred, makeConversationSummary, useTempDir, waitFor } from './helpers/plugin-test-env.js'
import { makeWorkflowServiceHost, readRunDetail, writeRunDetail } from './helpers/workflow-plugin-host-harness.js'

interface SettledCall { summary: WorkflowRunSummary; parentConversationId: number; agentType?: string; execution?: AgentExecutionInfo }
type SpawnBehavior =
  | { kind: 'hanging'; execution: AgentExecutionInfo; result?: unknown }
  | { kind: 'preResolveFail'; error: Error }
  | { kind: 'gateFail'; execution: AgentExecutionInfo }
  | { kind: 'noOnResolved'; result: unknown }
interface ProgrammableHost extends WorkflowServiceHost {
  settledCalls: SettledCall[]; abortedConversations: number[]; spawns: Array<Record<string, unknown>>
  behavior: SpawnBehavior; release(): void
}

const readHeader = (kv: WorkflowKvStore<RunHeader>, runId: string): RunHeader => {
  const hit = kv.get(runId); assert.ok(hit !== undefined, `missing RunHeader for ${runId}`); return hit
}

function makeHost(options: { notifyFailTimes?: number } = {}): ProgrammableHost {
  const settledCalls: SettledCall[] = [], abortedConversations: number[] = [], spawns: Array<Record<string, unknown>> = []
  let releaseSpawn: (() => void) | undefined, notifyFailures = options.notifyFailTimes ?? 0
  const host: ProgrammableHost = Object.assign(makeWorkflowServiceHost({
    async spawnAgent(req) {
      spawns.push(req as unknown as Record<string, unknown>)
      const b = host.behavior
      if (b.kind === 'preResolveFail') throw b.error
      if (b.kind === 'noOnResolved') return b.result
      req.onResolved?.(b.execution)
      const wait = new Promise<void>((r) => { releaseSpawn = r })
      const cancelled = new Promise<never>((_, rej) => {
        const fail = () => rej(new HelmxError('aborted', '子代理执行被取消', 409))
        if (req.signal?.aborted) fail(); else req.signal?.addEventListener('abort', fail, { once: true })
      })
      await Promise.race([wait, cancelled])
      if (b.kind === 'gateFail') throw new HelmxError('gate_failed', 'gate 验收失败：exit 1', 422)
      return b.result ?? 'done-result'
    },
    async invokeAction() { throw new HelmxError('unknown_action', '后台子代理测试不调用动作', 404) },
    getConversation(id) {
      if (id >= 900) throw new HelmxError('not_found', `会话 ${id} 不存在`, 404)
      return makeConversationSummary({ id, title: `conv-${id}`, cwd: '/tmp', model: 'x/y', createdAt: 0, updatedAt: 0 })
    },
    async abortConversationGuarded(id) { abortedConversations.push(id) },
    async onBackgroundAgentSettled(summary, info) {
      if (notifyFailures > 0) { notifyFailures--; throw new Error('simulated notify failure') }
      settledCalls.push({ summary, ...info })
    },
  }), { settledCalls, abortedConversations, spawns, behavior: { kind: 'hanging', execution: { conversationId: 42 } } as SpawnBehavior, release() { releaseSpawn?.() } })
  return host
}

function seedSubagent(
  dir: string,
  kv: WorkflowKvStore<RunHeader>,
  opts: { id: string; name: string; status: 'running' | 'failed'; phase: 'running' | 'settled'; prompt: string; nodeId?: string; cwd?: string; convId?: number; error?: string; resumable?: boolean },
) {
  const now = Date.now()
  const execution = opts.convId !== undefined ? { nodeId: opts.nodeId ?? 'local', conversationId: opts.convId, ...(opts.cwd ? { effectiveCwd: opts.cwd } : {}) } : undefined
  const nodes = [{ id: 'subagent-0', kind: 'agent' as const, label: opts.name, status: opts.status, startedAt: now, ...(opts.convId !== undefined ? { conversationId: opts.convId } : {}) }]
  kv.set(opts.id, {
    id: opts.id, name: opts.name, conversationId: 1, status: opts.status, phase: opts.phase, kind: 'subagent',
    notifyParentOnSettle: true, createdAt: now, updatedAt: now,
    ...(opts.error ? { error: opts.error } : {}), ...(opts.resumable !== undefined ? { resumable: opts.resumable } : {}),
    ...(execution ? { execution } : {}), nodes,
  })
  writeRunDetail(dir, opts.id, {
    id: opts.id, ...(execution ? { subagentMeta: { execution } } : {}),
    subagentSpec: { agentId: `${opts.id}:subagent-0`, requestId: `helmx:spawn:${opts.id}`, prompt: opts.prompt, ...(opts.nodeId ? { nodeId: opts.nodeId } : {}), ...(opts.cwd ? { cwd: opts.cwd } : {}) },
    nodes,
  })
}

describe('startBackgroundAgent', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'wf-bgsub-'))
  afterAll(() => rmSync(dataDir, { recursive: true, force: true }))

  const openSvc = (opts: { dir?: string; behavior?: SpawnBehavior; notifyFailTimes?: number; autoRecoverOnRestart?: boolean | (() => boolean); redact?: (t: string) => string; kv?: WorkflowKvStore<RunHeader> } = {}) => {
    const host = makeHost({ ...(opts.notifyFailTimes !== undefined ? { notifyFailTimes: opts.notifyFailTimes } : {}) })
    if (opts.behavior) host.behavior = opts.behavior
    const kv = opts.kv ?? createMemoryKvStore<RunHeader>()
    const svc = new WorkflowService({
      dataDir: opts.dir ?? dataDir, host, kv,
      ...(opts.autoRecoverOnRestart !== undefined ? { autoRecoverOnRestart: opts.autoRecoverOnRestart } : {}),
      ...(opts.redact ? { redact: opts.redact } : {}),
    })
    return { host, kv, svc }
  }

  it('启动地平线：onResolved 后立即返回 running 与完整 execution；慢任务随后完成并恰一次通知；durable 先登记', async () => {
    const executionInfo: AgentExecutionInfo = { conversationId: 42, effectiveCwd: '/tmp/wt', meta: { 'builtin:worktree': { worktree: { path: '/tmp/wt', branch: 'helmx/spawn-1' } } } }
    const { host, kv, svc } = openSvc({ behavior: { kind: 'hanging', execution: executionInfo, result: 'slow-task-result' } })
    const t0 = Date.now()
    const { run, execution } = await svc.startBackgroundAgent({ parentConversationId: 1, prompt: '慢任务', agentType: 'researcher' })
    assert.ok(Date.now() - t0 < 5_000)
    assert.deepEqual({ status: run.status, name: run.name, title: host.spawns[0]!['title'], execution }, { status: 'running', name: '慢任务', title: '慢任务', execution: executionInfo })
    assert.equal(readHeader(kv, run.id).status, 'running')
    assert.ok(svc.listRuns().some((r) => r.id === run.id && r.status === 'running'))
    assert.deepEqual({ cid: svc.getRun(run.id).nodes?.[0]?.conversationId, branch: svc.getRun(run.id).nodes?.[0]?.worktree?.branch }, { cid: 42, branch: 'helmx/spawn-1' })

    host.release()
    assert.equal(await svc.wait(run.id), 'slow-task-result')
    assert.deepEqual({ status: svc.getRun(run.id).status, nodeStatus: svc.getRun(run.id).nodes?.[0]?.status }, { status: 'completed', nodeStatus: 'done' })
    assert.equal(host.settledCalls.length, 1)
    assert.deepEqual({ id: host.settledCalls[0]!.summary.id, status: host.settledCalls[0]!.summary.status, parent: host.settledCalls[0]!.parentConversationId, agentType: host.settledCalls[0]!.agentType, cid: host.settledCalls[0]!.execution?.conversationId }, {
      id: run.id, status: 'completed', parent: 1, agentType: 'researcher', cid: 42,
    })
    assert.equal(readHeader(kv, run.id).kind, 'subagent')
    assert.equal(typeof readHeader(kv, run.id).notifiedAt, 'number')
    assert.equal(existsSync(join(dataDir, 'runs', `${run.id}.jsonl`)), false)
    await svc.close()

    const reopened = new WorkflowService({ dataDir, host, kv })
    await reopened.init()
    assert.equal(host.settledCalls.length, 1)
    await reopened.close()
  })

  it('前置错误同步抛出：spawn 在 onResolved 前失败当场 reject，不留僵尸 running，重启不补发报告', async () => {
    const { host, kv, svc } = openSvc({ behavior: { kind: 'preResolveFail', error: new HelmxError('not_a_git_repo', '目标目录不是 Git 仓库', 400) } })
    await assertRejectsCode(() => svc.startBackgroundAgent({ parentConversationId: 1, prompt: '建 worktree' }), 'not_a_git_repo')
    const [item] = kv.list().items
    assert.ok(item && kv.list().items.length === 1)
    assert.equal(svc.getRun(item.key).status, 'failed')
    assert.ok(svc.getRun(item.key).error?.includes('not_a_git_repo'))
    assert.equal(readHeader(kv, item.key).notifyParentOnSettle, false)
    assert.equal(host.settledCalls.length, 0)
    await svc.close()
    const reopened = new WorkflowService({ dataDir, host, kv })
    await reopened.init()
    assert.equal(host.settledCalls.length, 0)
    await reopened.close()
  })

  it('父信号隔离与显式 abort：onResolved 后父 signal 不误杀；abort(runId) 中止子会话并通知；onResolved 前父 signal 取消传播', async () => {
    const { host, svc } = openSvc({ behavior: { kind: 'hanging', execution: { conversationId: 42 } } })
    const parentSignal = new AbortController()
    const { run } = await svc.startBackgroundAgent({ parentConversationId: 1, prompt: '后台任务', signal: parentSignal.signal })
    parentSignal.abort()
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(svc.getRun(run.id).status, 'running')
    assert.deepEqual(host.abortedConversations, [])

    const abortP = svc.abort(run.id); host.release(); await abortP
    assert.deepEqual(host.abortedConversations, [42])
    assert.equal(svc.getRun(run.id).status, 'aborted')
    assert.deepEqual(host.settledCalls.map((c) => c.summary.status), ['aborted'])
    await svc.close()

    const { host: h2, kv: kv2, svc: s2 } = openSvc()
    const entered = deferred<void>()
    let capturedSignal: AbortSignal | undefined
    h2.spawnAgent = async (req) => {
      capturedSignal = req.signal; entered.resolve()
      const cancelled = new Promise<never>((_, rej) => req.signal?.addEventListener('abort', () => rej(new HelmxError('aborted', '子代理执行被取消', 409)), { once: true }))
      await Promise.race([new Promise<void>((r) => setTimeout(r, 300)), cancelled])
      req.onResolved?.({ conversationId: 42 }); await cancelled; return 'unreachable'
    }
    const sig2 = new AbortController()
    const p = s2.startBackgroundAgent({ parentConversationId: 1, prompt: '启动期取消', signal: sig2.signal })
    await entered.promise
    assert.ok(capturedSignal && !capturedSignal.aborted)
    sig2.abort()
    await assertRejectsCode(() => p, 'aborted')
    const [item] = kv2.list().items
    assert.ok(item)
    assert.deepEqual({ s: s2.getRun(item.key).status, n: readHeader(kv2, item.key).notifyParentOnSettle, c: h2.settledCalls.length }, { s: 'aborted', n: false, c: 0 })
    await s2.close()
  })

  it('gate 失败传播、外部未回报 gate（gate_result_missing）、无 onResolved 快路径与 notifyParentOnSettle=false', async () => {
    const { host: h1, svc: s1 } = openSvc({ behavior: { kind: 'gateFail', execution: { executionId: 'herdr:pane-7', nodeId: 'local' } } })
    const r1 = await s1.startBackgroundAgent({ parentConversationId: 1, prompt: '带 gate', gate: 'pnpm test' })
    assert.deepEqual({ eid: r1.execution?.executionId, nid: r1.execution?.nodeId, nodeNid: s1.getRun(r1.run.id).nodes?.[0]?.nodeId }, { eid: 'herdr:pane-7', nid: 'local', nodeNid: 'local' })
    h1.release(); await s1.wait(r1.run.id)
    assert.ok(s1.getRun(r1.run.id).status === 'failed' && s1.getRun(r1.run.id).error?.includes('gate_failed') && s1.getRun(r1.run.id).nodes?.[0]?.status === 'failed')
    assert.ok(h1.settledCalls.length === 1 && h1.settledCalls[0]!.summary.status === 'failed' && h1.settledCalls[0]!.summary.error?.includes('gate_failed'))
    await s1.close()

    const { host: h2, svc: s2 } = openSvc({ behavior: { kind: 'hanging', execution: { executionId: 'herdr:pane-9' }, result: 'maybe-done' } })
    const r2 = await s2.startBackgroundAgent({ parentConversationId: 1, prompt: 'gate 任务', gate: 'pnpm build' })
    h2.release(); await s2.wait(r2.run.id)
    assert.ok(s2.getRun(r2.run.id).status === 'failed' && s2.getRun(r2.run.id).error?.includes('gate_result_missing') && h2.settledCalls[0]!.summary.status === 'failed')
    await s2.close()

    const { host: h3, svc: s3 } = openSvc({ behavior: { kind: 'noOnResolved', result: 'external-settled' } })
    const r3 = await s3.startBackgroundAgent({ parentConversationId: 1, prompt: '外部运行时' })
    assert.equal(r3.execution, undefined)
    assert.ok(r3.run.status === 'running' || r3.run.status === 'completed')
    assert.equal(await s3.wait(r3.run.id), 'external-settled')
    assert.deepEqual({ s: s3.getRun(r3.run.id).status, c: h3.settledCalls.length, e: h3.settledCalls[0]!.execution }, { s: 'completed', c: 1, e: undefined })
    await s3.close()

    const { host: h4, svc: s4 } = openSvc({ behavior: { kind: 'hanging', execution: { conversationId: 42 }, result: 'quiet' } })
    const r4 = await s4.startBackgroundAgent({ parentConversationId: 1, prompt: 'x' }, { notifyParentOnSettle: false })
    h4.release()
    assert.equal(await s4.wait(r4.run.id), 'quiet')
    assert.deepEqual({ s: s4.getRun(r4.run.id).status, c: h4.settledCalls.length }, { s: 'completed', c: 0 })
    await s4.close()
  })

  it.each([
    { label: '父会话不存在', code: 'not_found', setup: async () => ({ parentConversationId: 999 }) },
    { label: 'service 关闭后拒绝', code: 'service_closed', setup: async (s: WorkflowService) => { await s.close(); return { parentConversationId: 1 } } },
    { label: '创建前已取消 signal', code: 'aborted', setup: async () => { const ac = new AbortController(); ac.abort(); return { parentConversationId: 1, signal: ac.signal } } },
  ])('前置拒绝矩阵：$label -> $code', async ({ code, setup }) => {
    const { svc } = openSvc()
    const req = await setup(svc)
    await assertRejectsCode(() => svc.startBackgroundAgent({ prompt: 'x', ...req }), code)
    await svc.close()
  })

  it('通知失败不推翻终态（outbox 重启补发）与 close() 在途子代理延迟补发', async () => {
    const { host: h1, kv: kv1, svc: s1 } = openSvc({ notifyFailTimes: 1, behavior: { kind: 'hanging', execution: { conversationId: 42 }, result: 'ok' } })
    const { run } = await s1.startBackgroundAgent({ parentConversationId: 1, prompt: 'x' })
    h1.release(); await s1.wait(run.id)
    assert.deepEqual({ c: h1.settledCalls.length, s: readHeader(kv1, run.id).status, n: readHeader(kv1, run.id).notifiedAt }, { c: 0, s: 'completed', n: undefined })
    await s1.close()
    for (const _ of [1, 2]) {
      const r = new WorkflowService({ dataDir, host: h1, kv: kv1 })
      await r.init()
      assert.equal(h1.settledCalls.length, 1)
      assert.equal(typeof readHeader(kv1, run.id).notifiedAt, 'number')
      await r.close()
    }

    const { host: h2, kv: kv2, svc: s2 } = openSvc({ behavior: { kind: 'hanging', execution: { conversationId: 42 } } })
    const { run: run2 } = await s2.startBackgroundAgent({ parentConversationId: 1, prompt: 'x' })
    const closing = s2.close()
    await waitFor(() => h2.abortedConversations.length > 0, { timeoutMs: 3_000, intervalMs: 5 })
    h2.release(); await closing
    assert.deepEqual({ s: s2.getRun(run2.id).status, aborts: h2.abortedConversations, active: s2.listRuns().some((r) => r.id === run2.id && r.status === 'running'), calls: h2.settledCalls.length }, { s: 'aborted', aborts: [42], active: false, calls: 0 })
    const r2 = new WorkflowService({ dataDir, host: h2, kv: kv2 })
    await r2.init()
    assert.deepEqual(h2.settledCalls.map((c) => c.summary.status), ['aborted'])
    await r2.close()
  })

  it.each([
    { label: 'subagent 遗留 running 标 failed(interrupted) 并补发通知', header: { id: 'wf_restartdead0001', kind: 'subagent', name: 'subagent:researcher', conversationId: 1, status: 'running', phase: 'running', createdAt: 1, updatedAt: 1, notifyParentOnSettle: true, agentType: 'researcher', execution: { conversationId: 42 } } as RunHeader, errParts: ['subagent run interrupted by process restart', 'resume'], expectedCalls: 1 },
    { label: 'workflow 遗留 running 沿用账本恢复文案且不通知', header: { id: 'wf_wfdsldead00001', kind: 'workflow', name: 'old', conversationId: 1, status: 'running', phase: 'running', createdAt: 1, updatedAt: 1, journalPath: join(dataDir, 'runs', 'wf_wfdsldead00001.jsonl') } as RunHeader, errParts: ['resumeFromRunId'], expectedCalls: 0 },
  ])('进程重启恢复（autoRecoverOnRestart=false）：$label', async ({ header, errParts, expectedCalls }) => {
    const kv = createMemoryKvStore<RunHeader>(); kv.set(header.id, header)
    const { host, svc } = openSvc({ kv, autoRecoverOnRestart: false })
    await svc.init()
    const summary = svc.getRun(header.id)
    assert.equal(summary.status, 'failed')
    for (const part of errParts) assert.ok(summary.error?.includes(part), summary.error)
    assert.equal(host.settledCalls.length, expectedCalls)
    if (expectedCalls === 1) {
      assert.deepEqual({ status: host.settledCalls[0]!.summary.status, agentType: host.settledCalls[0]!.agentType, cid: host.settledCalls[0]!.execution?.conversationId }, { status: 'failed', agentType: 'researcher', cid: 42 })
      assert.equal(typeof readHeader(kv, header.id).notifiedAt, 'number')
    }
    await svc.close()
  })

  it('startBackgroundAgent：保留 request.meta 并合并 runId；名称推导、脱敏截断与 resume/reattach 不覆写 title', async () => {
    const { host, svc } = openSvc({ behavior: { kind: 'noOnResolved', result: 'ok' }, redact: (t) => t.replace(/SECRET_TOKEN/g, '[REDACTED]') })
    const r0 = await svc.startBackgroundAgent({ parentConversationId: 1, prompt: 'with-meta', meta: withWorkflowSpawnMeta({ customNs: { tag: 'keep-me' } }, { maxSubagentDepth: 4 }) })
    await svc.wait(r0.run.id)
    assert.deepEqual(host.spawns[0]!['meta'], { customNs: { tag: 'keep-me' }, 'builtin:workflow': { maxSubagentDepth: 4, runId: r0.run.id } })

    const r1 = await svc.startBackgroundAgent({ parentConversationId: 1, prompt: '<structured_output_contract>{"type":"object"}</structured_output_contract>\n\n---\n##   - *   Investigate   SECRET_TOKEN   build   failure   across   packages/plugins/workflow   right   now   please\nSecond line ignored' })
    await svc.wait(r1.run.id)
    assert.ok(r1.run.name.length <= 60 && r1.run.name.startsWith('Investigate [REDACTED] build failure'))
    assert.equal(r1.run.nodes?.[0]?.label, r1.run.name)
    assert.equal(host.spawns[1]!['title'], r1.run.name)

    const r2 = await svc.startBackgroundAgent({ parentConversationId: 1, prompt: '<structured_output_contract>{}</structured_output_contract>\n###\n   ', agentType: 'reviewer' })
    await svc.wait(r2.run.id)
    assert.deepEqual({ name: r2.run.name, title: host.spawns[2]!['title'] }, { name: 'subagent:reviewer', title: 'subagent:reviewer' })

    const r3 = await svc.startBackgroundAgent({ parentConversationId: 1, prompt: 'ignored', resume: '42' }, { label: '续接子代理' })
    await svc.wait(r3.run.id)
    assert.deepEqual({ name: r3.run.name, title: host.spawns[3]!['title'] }, { name: '续接子代理', title: undefined })

    const r4 = await svc.startBackgroundAgent({ parentConversationId: 1, prompt: 'ignored', reattach: { conversationId: 42 } }, { label: '重挂子代理' })
    await svc.wait(r4.run.id)
    assert.deepEqual({ name: r4.run.name, title: host.spawns[4]!['title'] }, { name: '重挂子代理', title: undefined })
    await svc.close()
  })

  it('isHostClosing=true 关停期间：后台子代理与同步工作流落 cleanup_pending/settled、重启收割、非法 phase 拒绝、账本不留悬空 action_started', async () => {
    const reopenAndReap = async (host: ProgrammableHost, kv: WorkflowKvStore<RunHeader>, cid: number, runId: string) => {
      const r = new WorkflowService({ dataDir, host, kv, autoRecoverOnRestart: false })
      await r.prepareRecovery(); assert.deepEqual(host.abortedConversations, [cid])
      await r.init(); await r.awaitPreparedChildrenSettled()
      assert.deepEqual(host.abortedConversations, [cid, cid])
      assert.equal(readHeader(kv, runId).phase, 'settled')
      await r.close()
    }

    let hostClosing = false
    const { host, kv, svc } = openSvc({ autoRecoverOnRestart: false })
    host.isHostClosing = () => hostClosing
    const shutdownRej = deferred<never>(), origSpawn = host.spawnAgent.bind(host)
    host.spawnAgent = async (req) => req.prompt === 'close-while-closing' ? (req.onResolved?.({ conversationId: 55 }), await shutdownRej.promise) : origSpawn(req)
    const { run } = await svc.startBackgroundAgent({ parentConversationId: 1, prompt: 'close-while-closing' })
    host.behavior = { kind: 'hanging', execution: { conversationId: 56 }, result: 'real-finished-result' }
    const { run: completedRun } = await svc.startBackgroundAgent({ parentConversationId: 1, prompt: 'finish-right-before-harness-close' })
    hostClosing = true; shutdownRej.reject(new Error('Session is closed')); host.release()
    await svc.wait(run.id); await svc.wait(completedRun.id)
    assert.deepEqual({ s: readHeader(kv, run.id).status, p: readHeader(kv, run.id).phase, cs: readHeader(kv, completedRun.id).status, cp: readHeader(kv, completedRun.id).phase, cr: readRunDetail(dataDir, completedRun.id).result, a: host.abortedConversations.length, c: host.settledCalls.length }, { s: 'aborted', p: 'cleanup_pending', cs: 'completed', cp: 'settled', cr: 'real-finished-result', a: 0, c: 0 })
    hostClosing = false
    await reopenAndReap(host, kv, 55, run.id)
    assert.equal(host.settledCalls.length, 2)
    assert.equal(host.settledCalls.find((c) => c.summary.id === run.id)?.summary.status, 'aborted')
    assert.equal(host.settledCalls.find((c) => c.summary.id === completedRun.id)?.summary.status, 'completed')

    let wfClosing = false
    const { host: h2, kv: kv2, svc: s2 } = openSvc({ autoRecoverOnRestart: false })
    h2.isHostClosing = () => wfClosing
    const wfEntered = deferred<void>(), wfRej = deferred<never>()
    h2.spawnAgent = async (req) => { req.onResolved?.({ conversationId: 77 }); wfEntered.resolve(); return await wfRej.promise }
    const wfRun = await s2.run({ conversationId: 1, script: 'export const meta = { name: "sync-close", description: "test" }\nreturn await agent("child")' })
    await wfEntered.promise; wfClosing = true; wfRej.reject(new Error('Session is closed')); await s2.wait(wfRun.id)
    assert.deepEqual({ s: readHeader(kv2, wfRun.id).status, p: readHeader(kv2, wfRun.id).phase, a: h2.abortedConversations.length, c: h2.settledCalls.length }, { s: 'aborted', p: 'cleanup_pending', a: 0, c: 0 })
    wfClosing = false
    await reopenAndReap(h2, kv2, 77, wfRun.id)
    assert.equal(h2.settledCalls.length, 0)

    const badKv = createMemoryKvStore<RunHeader>()
    badKv.set('wf_bad_phase_check01', { id: 'wf_bad_phase_check01', kind: 'workflow', name: 'bad', conversationId: 1, status: 'aborted', phase: 'bogus_phase' as unknown as RunHeader['phase'], createdAt: 1, updatedAt: 1, journalPath: join(dataDir, 'wf_bad_phase_check01.jsonl') } as RunHeader)
    const badSvc = new WorkflowService({ dataDir, host: h2, kv: badKv, autoRecoverOnRestart: false })
    assert.throws(() => badSvc.getRun('wf_bad_phase_check01'), (err: unknown) => err instanceof HelmxError && err.code === 'workflow_record_corrupt')
    await badSvc.close()

    let actClosing = false, step2Invoked = false
    const { host: h3, kv: kv3, svc: s3 } = openSvc({ autoRecoverOnRestart: false })
    h3.isHostClosing = () => actClosing
    h3.listActions = () => ['step1', 'step2'].map((id) => ({ pluginId: 'test', id, description: id, inputSchema: {}, outputSchema: {} }))
    h3.invokeAction = async (_p, id) => { if (id === 'step1') { actClosing = true; return { done: 1 } } step2Invoked = true; return { done: 2 } }
    const r3 = await s3.run({ conversationId: 1, script: 'export const meta = { name: "closing-action-journal", description: "test" }\nreturn [await action("test.step1", { x: 1 }), await action("test.step2", { x: 2 })]' })
    await s3.wait(r3.id)
    const saved3 = readHeader(kv3, r3.id)
    assert.equal(step2Invoked, false)
    assert.ok(saved3.status === 'aborted' && saved3.kind === 'workflow')
    const lines = readFileSync(saved3.journalPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { type: string; index: number; ok?: boolean })
    assert.deepEqual(lines.map((l) => ({ type: l.type, index: l.index, ...(l.ok !== undefined ? { ok: l.ok } : {}) })), [{ type: 'action_started', index: 0 }, { type: 'action', index: 0, ok: true }])
    await s3.close()
  })

  it('PersistedSubagentSpec.nodeId：持久保存、崩溃重挂前恢复、有句柄重挂与 resumeFromRunId 不携带、损坏拒绝', async (t) => {
    const localDir = useTempDir(t, 'wf-bgsub-node-')
    const { host, kv, svc } = openSvc({ dir: localDir, behavior: { kind: 'noOnResolved', result: 'remote-ok' } })
    const started = await svc.startBackgroundAgent({ parentConversationId: 1, prompt: 'remote task', nodeId: 'gpu-1', cwd: '/srv/work' })
    await svc.wait(started.run.id)
    assert.deepEqual({ n: host.spawns[0]!['nodeId'], c: host.spawns[0]!['cwd'], sn: readRunDetail(localDir, started.run.id).subagentSpec?.nodeId, sc: readRunDetail(localDir, started.run.id).subagentSpec?.cwd }, { n: 'gpu-1', c: '/srv/work', sn: 'gpu-1', sc: '/srv/work' })
    await svc.close()

    seedSubagent(localDir, kv, { id: 'wf_pre_node0001', name: 'remote-pre', status: 'running', phase: 'running', prompt: 'retry remote', nodeId: 'gpu-2', cwd: '/srv/retry' })
    seedSubagent(localDir, kv, { id: 'wf_post_node001', name: 'remote-post', status: 'running', phase: 'running', prompt: 'reattach remote', nodeId: 'gpu-2', cwd: '/srv/retry', convId: 88 })
    seedSubagent(localDir, kv, { id: 'wf_fail_node001', name: 'remote-failed', status: 'failed', phase: 'settled', prompt: 'resume remote', nodeId: 'gpu-2', cwd: '/srv/retry', convId: 91, error: 'interrupted', resumable: true })

    const { host: recHost, svc: recovered } = openSvc({ dir: localDir, kv, behavior: { kind: 'noOnResolved', result: 'recovered-ok' }, autoRecoverOnRestart: true })
    await recovered.init(); await recovered.wait('wf_pre_node0001'); await recovered.wait('wf_post_node001')
    const pre = recHost.spawns.find((s) => s['requestId'] === 'helmx:spawn:wf_pre_node0001')
    assert.deepEqual({ nodeId: pre?.['nodeId'], cwd: pre?.['cwd'], reattach: pre?.['reattach'] }, { nodeId: 'gpu-2', cwd: '/srv/retry', reattach: undefined })
    const post = recHost.spawns.find((s) => s['requestId'] === 'helmx:spawn:wf_post_node001')
    assert.deepEqual({ reattach: post?.['reattach'], nodeId: post?.['nodeId'], cwd: post?.['cwd'] }, { reattach: { conversationId: 88, effectiveCwd: '/srv/retry' }, nodeId: undefined, cwd: undefined })

    const resumedRun = await recovered.run({ resumeFromRunId: 'wf_fail_node001' })
    await recovered.wait(resumedRun.id)
    assert.ok(recHost.spawns.find((s) => s['resume'] === '91' && s['nodeId'] === undefined))
    await recovered.close()

    const badKv = createMemoryKvStore<RunHeader>()
    seedSubagent(localDir, badKv, { id: 'wf_bad_nodespec1', name: 'bad-node-spec', status: 'failed', phase: 'settled', prompt: 'bad', nodeId: '_bad/node!' })
    const corruptSvc = new WorkflowService({ dataDir: localDir, host: recHost, kv: badKv })
    assert.throws(() => corruptSvc.getRun('wf_bad_nodespec1'), (err: unknown) => err instanceof HelmxError && err.code === 'workflow_record_corrupt')
    await corruptSvc.close()
  })

  it('结算尾部竞态与未关停 abort；model 持久化；reattach/suspend/abort-race 边界', async () => {
    // 1. 结算尾部竞态 & 未关停显式 abort
    let disposed = false
    const readsWhileDisposed: boolean[] = []
    const { host: h1, svc: s1 } = openSvc({ behavior: { kind: 'hanging', execution: { conversationId: 42 }, result: 'done-result' }, autoRecoverOnRestart: () => { readsWhileDisposed.push(disposed); return true } })
    h1.isHostClosing = () => false
    await s1.init(); readsWhileDisposed.length = 0
    const { run } = await s1.startBackgroundAgent({ parentConversationId: 1, prompt: '结算尾部竞态' })
    h1.isHostClosing = () => { disposed = true; return true }
    h1.release()
    assert.equal(await s1.wait(run.id), 'done-result')
    assert.deepEqual({ s: s1.getRun(run.id).status, r: readsWhileDisposed, a: h1.abortedConversations }, { s: 'completed', r: [], a: [] })
    await s1.close()

    let configReads = 0
    const { host: h2, svc: s2 } = openSvc({ behavior: { kind: 'hanging', execution: { conversationId: 42 }, result: 'never' }, autoRecoverOnRestart: () => { configReads++; return true } })
    h2.isHostClosing = () => false
    await s2.init(); configReads = 0
    const { run: run2 } = await s2.startBackgroundAgent({ parentConversationId: 1, prompt: '显式中止' })
    await s2.abort(run2.id)
    assert.deepEqual({ s: s2.getRun(run2.id).status, a: h2.abortedConversations, r: configReads }, { s: 'aborted', a: [42], r: 0 })
    await s2.close()

    // 2. model 持久化（隐式解析 + 显式 preResolveFail 保留）
    const modelsByConv = new Map<number, string>([[42, 'openai/gpt-5-resolved']])
    const { host: hm, kv: kvm, svc: sm } = openSvc({ behavior: { kind: 'hanging', execution: { conversationId: 42 }, result: 'done-model' } })
    const baseGet = hm.getConversation.bind(hm)
    hm.getConversation = (id) => ({ ...baseGet(id), model: modelsByConv.get(id) ?? 'openai/default-model' })
    const implicit = await sm.startBackgroundAgent({ parentConversationId: 1, prompt: '未指定模型' })
    assert.equal(implicit.run.nodes?.[0]?.model, 'openai/gpt-5-resolved')
    modelsByConv.set(42, 'openai/gpt-5-final'); hm.release(); await sm.wait(implicit.run.id)
    assert.deepEqual([sm.getRun(implicit.run.id).nodes?.[0]?.model, readHeader(kvm, implicit.run.id).nodes?.[0]?.model, readRunDetail(dataDir, implicit.run.id).nodes?.[0]?.model], ['openai/gpt-5-final', 'openai/gpt-5-final', 'openai/gpt-5-final'])
    hm.behavior = { kind: 'preResolveFail', error: new HelmxError('spawn_err', 'pre-resolve fail', 400) }
    await assert.rejects(() => sm.startBackgroundAgent({ parentConversationId: 1, prompt: '显式模型前置失败', model: 'tier/fast' }), /pre-resolve fail/)
    assert.equal(sm.listRuns().find((r) => r.id !== implicit.run.id)?.nodes?.[0]?.model, 'tier/fast')
    await sm.close()

    // 3. reattach preResolveFail
    const kvR = createMemoryKvStore<RunHeader>()
    seedSubagent(dataDir, kvR, { id: 'wf_reattach_fail_1', name: 'reattach-task', status: 'running', phase: 'running', prompt: '重连任务' })
    const { host: hR, svc: sR } = openSvc({ kv: kvR, behavior: { kind: 'preResolveFail', error: new HelmxError('node_offline', '节点离线', 409) }, autoRecoverOnRestart: true })
    await sR.init(); await sR.wait('wf_reattach_fail_1')
    assert.deepEqual({ s: sR.getRun('wf_reattach_fail_1').status, n: readHeader(kvR, 'wf_reattach_fail_1').notifyParentOnSettle, c: hR.settledCalls.map((x) => x.summary.status) }, { s: 'failed', n: true, c: ['failed'] })
    await sR.close()

    // 4. suspend() before onResolved -> 重启恢复完成并上报
    const { host: hS, kv: kvS, svc: sS } = openSvc({ autoRecoverOnRestart: true })
    hS.isHostClosing = () => false
    const enteredS = deferred<void>()
    hS.spawnAgent = async (req) => {
      enteredS.resolve()
      if (!req.onResolved || req.signal?.aborted) throw new HelmxError('aborted', 'aborted', 409)
      await new Promise<void>((_, rej) => req.signal?.addEventListener('abort', () => rej(new HelmxError('aborted', 'suspended', 409)), { once: true }))
      return 'never'
    }
    const pS = sS.startBackgroundAgent({ parentConversationId: 1, prompt: '挂起前任务' })
    await enteredS.promise; hS.isHostClosing = () => true; await sS.suspend()
    await assertRejectsCode(() => pS, 'aborted')
    const [itemS] = kvS.list().items
    assert.ok(itemS)
    assert.deepEqual({ phase: readHeader(kvS, itemS.key).phase, status: readHeader(kvS, itemS.key).status, notify: readHeader(kvS, itemS.key).notifyParentOnSettle, calls: hS.settledCalls.length }, { phase: 'suspended', status: 'running', notify: true, calls: 0 })
    hS.isHostClosing = () => false
    hS.spawnAgent = async (req) => { req.onResolved?.({ conversationId: 42 }); return 'resumed-after-suspend' }
    const rS = new WorkflowService({ dataDir, host: hS, kv: kvS, autoRecoverOnRestart: true })
    await rS.init()
    assert.equal(await rS.wait(itemS.key), 'resumed-after-suspend')
    assert.deepEqual(hS.settledCalls.map((c) => c.summary.status), ['completed'])
    await rS.close()

    // 5. abort before onResolved while plugin resolves synchronously ignoring signal
    const { host: hA, kv: kvA, svc: sA } = openSvc()
    const enteredA = deferred<void>(), relA = deferred<void>()
    hA.spawnAgent = async () => { enteredA.resolve(); await relA.promise; return 'late-external-result' }
    const acA = new AbortController()
    const pA = sA.startBackgroundAgent({ parentConversationId: 1, prompt: '竞态取消', signal: acA.signal })
    await enteredA.promise; acA.abort(); relA.resolve()
    await assertRejectsCode(() => pA, 'aborted')
    const [itemA] = kvA.list().items
    assert.ok(itemA)
    assert.deepEqual({ status: readHeader(kvA, itemA.key).status, notify: readHeader(kvA, itemA.key).notifyParentOnSettle, calls: hA.settledCalls.length }, { status: 'aborted', notify: false, calls: 0 })
    await sA.close()
  })
})
