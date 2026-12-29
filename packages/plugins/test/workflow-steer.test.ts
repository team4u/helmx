/**
 * builtin:workflow 后台子代理安全插话（steer）契约测试：
 * 纯逻辑授权链/状态守卫、isAncestorOrSelf、插件端到端与真实内核挂起纠偏。
 */
import { strict as assert } from 'node:assert'
import { describe, it, type TestContext } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { HelmxError, type AgentExecutionInfo, type AgentSpawnRequest, type ConversationSummary } from '@helmx/protocol'
import { createCollaborationPlugin } from '../src/collaboration.js'
import { workflowPluginFixture } from './helpers/workflow-plugin-fixture.js'
import type { PluginHostBackendFixtureBase } from '@helmx/kernel/testing'
import { WORKFLOW_PLUGIN_ID, type WorkflowRunSummary } from '../src/contracts.js'
import { WORKFLOW_STEER_TOOL_NAME } from '../src/workflow/actions.js'
import { isAncestorOrSelf } from '../src/workflow/lineage.js'
import { steerBackgroundSubagent } from '../src/workflow/steer.js'
import {
  assertRejectsCode, deferred, fauxToolMsg, makeConversationSummary, waitFor,
} from './helpers/plugin-test-env.js'
import { WorkflowPluginBackendStub, openWorkflowRuntime } from './helpers/workflow-plugin-host-harness.js'
import { inspectRun, readPersistedHeader } from './helpers/workflow-recovery-harness.js'

interface RecordedSteer {
  conversationId: number
  text: string
  opts: Record<string, unknown>
  guard: Record<string, unknown>
}

interface PurePorts {
  runs: Map<string, WorkflowRunSummary>
  conversations: Map<number, ConversationSummary>
  ownership: Map<number, 'helmx' | 'human'>
  cancelling: Set<number>
  submitted: RecordedSteer[]
  submitBehavior?: (call: RecordedSteer) => void
}

const conv = (id: number, parent: number | undefined, seq = 7): ConversationSummary =>
  makeConversationSummary({ id, ...(parent !== undefined ? { parentConversationId: parent } : {}), model: 'x/y', status: 'working', stateChangeSeq: seq, createdAt: 0, updatedAt: 0 })

const subagentRun = (over: Partial<WorkflowRunSummary> = {}): WorkflowRunSummary => ({
  id: 'wf_run0000000001', name: 'subagent:worker', conversationId: 1, kind: 'subagent', status: 'running',
  createdAt: 1, updatedAt: 1,
  nodes: [{ id: 'subagent-0', kind: 'agent', label: 'subagent:worker', status: 'running', conversationId: 42 }],
  ...over,
})

function makePurePorts(): PurePorts {
  return {
    runs: new Map([['wf_run0000000001', subagentRun()]]),
    conversations: new Map([[1, conv(1, undefined, 3)], [2, conv(2, undefined, 5)], [10, conv(10, 1, 4)], [42, conv(42, 1, 7)]]),
    ownership: new Map([[42, 'helmx']]),
    cancelling: new Set(),
    submitted: [],
  }
}

const portsOf = (p: PurePorts) => ({
  getRun(runId: string): WorkflowRunSummary {
    const run = p.runs.get(runId)
    if (!run) throw new HelmxError('not_found', `工作流运行不存在: ${runId}`, 404, { runId })
    return run
  },
  isConversationCancelling: (id: number) => p.cancelling.has(id),
  getConversation(id: number): ConversationSummary {
    const found = p.conversations.get(id)
    if (!found) throw new HelmxError('not_found', `会话不存在: ${id}`, 404, { conversationId: id })
    return found
  },
  getConversationOwnership: (id: number): 'helmx' | 'human' => p.ownership.get(id) ?? 'human',
  async submitInputGuarded(conversationId: number, text: string, opts: Record<string, unknown>, guard: Record<string, unknown>) {
    const call = { conversationId, text, opts, guard }
    p.submitBehavior?.(call)
    p.submitted.push(call)
    return { submissionId: 's-1' }
  },
})

const rejectsWith = (fn: () => Promise<unknown>, code: string, status?: number) =>
  assertRejectsCode(fn, code, status) as Promise<HelmxError>

describe('steerBackgroundSubagent 纯逻辑（原生路径）', () => {
  it('成功插话（发起会话/无会话上下文/祖先会话）：参数、溯源 meta 与 CAS 守卫完整', async () => {
    const p = makePurePorts()
    const out = await steerBackgroundSubagent(portsOf(p), { runId: 'wf_run0000000001', text: '  请优先补测试  ' }, { conversationId: 1 })
    assert.deepEqual(out, {
      steered: true, runId: 'wf_run0000000001', targetKind: 'native',
      conversationId: 42, ownership: 'helmx', stateChangeSeq: 7, guardLevel: 'cas',
    })
    assert.equal(p.submitted.length, 1)
    const call = p.submitted[0]!
    assert.equal(call.conversationId, 42)
    assert.ok(call.text.includes('请优先补测试') && call.text.includes('wf_run0000000001'))
    assert.deepEqual(call.opts, {
      whenBusy: 'steer', whenIdle: 'reject',
      meta: {
        kind: 'subagent_steer', runId: 'wf_run0000000001', renderer: 'workflow:subagent-steer',
        steer: { runId: 'wf_run0000000001', guidance: '请优先补测试', parentConversationId: 1, callerConversationId: 1 },
      },
    })
    assert.deepEqual(call.guard, { expectedOwnership: 'helmx', expectedStateSeq: 7 })

    // 无会话上下文（人工 HTTP/CLI）及祖先会话均放行
    p.runs.set('wf_run0000000001', subagentRun({ conversationId: 10 }))
    p.conversations.set(42, conv(42, 10, 7))
    await steerBackgroundSubagent(portsOf(p), { runId: 'wf_run0000000001', text: 'ok' }, {})
    await steerBackgroundSubagent(portsOf(p), { runId: 'wf_run0000000001', text: 'ok' }, { conversationId: 1 })
    assert.equal(p.submitted.length, 3)
  })

  const rejectCases: Array<{
    label: string
    setup?: (p: PurePorts) => void
    input?: { runId: string; text: string }
    ctx?: { conversationId?: number }
    code: string
    status: number
  }> = [
    { label: 'DSL 工作流(kind 非 subagent)', setup: (p) => { p.runs.set('wf_run0000000001', subagentRun({ kind: undefined })) }, code: 'steer_unsupported_run', status: 400 },
    { label: '非 running 终态', setup: (p) => { p.runs.set('wf_run0000000001', subagentRun({ status: 'completed' })) }, code: 'steer_run_not_running', status: 409 },
    { label: '父会话级联取消窗口', setup: (p) => { p.cancelling.add(1) }, code: 'steer_run_cancelling', status: 409 },
    { label: '子会话自身取消窗口', setup: (p) => { p.cancelling.add(42) }, ctx: { conversationId: 1 }, code: 'steer_run_cancelling', status: 409 },
    { label: '无可控目标(外部执行未回传引用)', setup: (p) => { p.runs.set('wf_run0000000001', subagentRun({ nodes: [{ id: 'subagent-0', kind: 'agent', label: 'x', status: 'running', executionId: 'herdr:pane-7', nodeId: 'local' }] })) }, code: 'steer_no_steerable_target', status: 409 },
    { label: '节点非 running', setup: (p) => { p.runs.set('wf_run0000000001', subagentRun({ nodes: [{ id: 'subagent-0', kind: 'agent', label: 'x', status: 'done', conversationId: 42 }] })) }, code: 'steer_subagent_not_running', status: 409 },
    { label: '子会话已 idle', setup: (p) => { p.conversations.set(42, { ...conv(42, 1), status: 'idle' }) }, ctx: { conversationId: 1 }, code: 'steer_subagent_not_running', status: 409 },
    { label: '子会话已 done', setup: (p) => { p.conversations.set(42, { ...conv(42, 1), status: 'done' }) }, ctx: { conversationId: 1 }, code: 'steer_subagent_not_running', status: 409 },
    { label: '子会话已 error', setup: (p) => { p.conversations.set(42, { ...conv(42, 1), status: 'error' }) }, ctx: { conversationId: 1 }, code: 'steer_subagent_not_running', status: 409 },
    { label: '多在途子会话歧义', setup: (p) => { p.runs.set('wf_run0000000001', subagentRun({ nodes: [{ id: 'a', kind: 'agent', label: 'x', status: 'running', conversationId: 42 }, { id: 'b', kind: 'agent', label: 'y', status: 'running', conversationId: 10 }] })) }, code: 'steer_ambiguous_subagent', status: 409 },
    { label: '血统不可达 run 发起会话', setup: (p) => { p.conversations.set(42, conv(42, 2, 7)) }, code: 'steer_lineage_mismatch', status: 403 },
    { label: '显式 human 归属', setup: (p) => { p.ownership.set(42, 'human') }, code: 'steer_human_owned', status: 403 },
    { label: '未标记归属缺省按 human', setup: (p) => { p.ownership.delete(42) }, code: 'steer_human_owned', status: 403 },
    { label: '内核 CAS 冲突透传', setup: (p) => { p.submitBehavior = () => { throw new HelmxError('state_seq_conflict', '水位不一致', 409, { conversationId: 42, currentSeq: 8, expectedSeq: 7 }) } }, code: 'state_seq_conflict', status: 409 },
    { label: 'run 不存在', input: { runId: 'wf_missing', text: 'x' }, code: 'not_found', status: 404 },
    { label: '子会话已删除', setup: (p) => { p.conversations.delete(42) }, code: 'not_found', status: 404 },
    { label: '空白 text 入参', input: { runId: 'wf_run0000000001', text: '   ' }, code: 'validation_error', status: 400 },
    { label: '空 runId 入参', input: { runId: '', text: 'x' }, code: 'validation_error', status: 400 },
  ]

  it.each(rejectCases)('拒绝场景：$label → $code ($status)', async ({ setup, input, ctx, code, status }) => {
    const p = makePurePorts()
    setup?.(p)
    await rejectsWith(() => steerBackgroundSubagent(portsOf(p), input ?? { runId: 'wf_run0000000001', text: 'x' }, ctx ?? {}), code, status)
    assert.equal(p.submitted.length, 0)
  })

  it('父链读取的真实 IO 错误原样透传', async () => {
    const p = makePurePorts()
    const ports = portsOf(p)
    const failure = new Error('state store read failed')
    ports.getConversation = () => { throw failure }
    await assert.rejects(steerBackgroundSubagent(ports, { runId: 'wf_run0000000001', text: '调整方案' }, { conversationId: 2 }), (e: unknown) => e === failure)
    assert.equal(p.submitted.length, 0)
  })
})

describe('isAncestorOrSelf', () => {
  const parents = new Map<number, number>([[3, 2], [2, 1]])
  const cyclic = new Map<number, number>([[5, 6], [6, 5]])
  it('自身/祖先/无关/倒置/断链/环/深度上限', () => {
    const parentOf = (id: number) => parents.get(id)
    assert.equal(isAncestorOrSelf(3, 3, parentOf), true)
    assert.equal(isAncestorOrSelf(3, 1, parentOf), true)
    assert.equal(isAncestorOrSelf(3, 9, parentOf), false)
    assert.equal(isAncestorOrSelf(1, 3, parentOf), false)
    assert.equal(isAncestorOrSelf(9, 1, parentOf), false)
    assert.equal(isAncestorOrSelf(5, 7, (id) => cyclic.get(id)), false)
    assert.equal(isAncestorOrSelf(5, 1, () => 2, 3), false)
  })
})

class SteerFakeBackend extends WorkflowPluginBackendStub {
  ownership = new Map<number, string>([[42, 'helmx']])
  submitted: RecordedSteer[] = []
  spawnRequests: AgentSpawnRequest[] = []
  onBeforeGuardedSubmit: (() => void) | undefined

  constructor() {
    super({ initialConversations: [] })
    this.conversations.set(1, conv(1, undefined, 3))
    this.conversations.set(2, conv(2, undefined, 5))
    this.conversations.set(42, conv(42, 1, 7))
  }

  override async spawnAgent(request: AgentSpawnRequest): Promise<unknown> {
    this.spawnRequests.push(request)
    request.onResolved?.({ conversationId: 42, executionId: 'exec-42', effectiveCwd: '/tmp' } satisfies AgentExecutionInfo)
    return new Promise((_resolve, reject) => {
      const abort = () => reject(new HelmxError('aborted', '子代理执行被取消', 409))
      if (request.signal?.aborted) abort()
      else request.signal?.addEventListener('abort', abort, { once: true })
    })
  }
  override getConversationOwnership(id: number): 'helmx' | 'human' { return (this.ownership.get(id) ?? 'human') as 'helmx' | 'human' }
  override submitInputGuarded = (...args: Parameters<PluginHostBackendFixtureBase['submitInputGuarded']>): ReturnType<PluginHostBackendFixtureBase['submitInputGuarded']> => {
    const [conversationId, text, opts, guard] = args
    this.onBeforeGuardedSubmit?.()
    const current = this.conversations.get(conversationId)
    if (!current) return Promise.reject(new HelmxError('not_found', `会话不存在：${conversationId}`, 404, { conversationId }))
    const ownedBy = this.getConversationOwnership(conversationId)
    if (ownedBy === 'human' || guard?.expectedOwnership !== ownedBy) {
      return Promise.reject(new HelmxError('ownership_conflict', `会话 ${conversationId} 归属冲突`, 409, { conversationId, currentOwnership: ownedBy }))
    }
    if (guard?.expectedStateSeq !== current.stateChangeSeq) {
      return Promise.reject(new HelmxError('state_seq_conflict', `会话 ${conversationId} 水位冲突`, 409, { conversationId, currentSeq: current.stateChangeSeq, expectedSeq: guard?.expectedStateSeq }))
    }
    this.submitted.push({ conversationId, text, opts: opts as Record<string, unknown>, guard: guard as Record<string, unknown> })
    return Promise.resolve()
  }
  override abortConversationGuarded(): Promise<void> { return Promise.resolve() }
}

describe('workflow 插件 steer 动作（端到端）', () => {
  async function setup(t: TestContext, spawnBg = true) {
    const backend = new SteerFakeBackend()
    const host = await workflowPluginFixture(t, 'wf-steer-e2e-', backend).open()
    const spawn = backend.spawnAgent.bind(backend)
    backend.spawnAgent = request => host.runHookAround('agent_spawn', request, spawn)
    let runId = ''
    if (spawnBg) {
      const res = (await host.executeTool('subagent', { prompt: '后台慢任务', background: true }, { conversationId: 1, callId: 'call-1' })) as { structuredOutput?: { runId?: string } }
      runId = res.structuredOutput?.runId ?? ''
      assert.ok(runId !== '')
    }
    return { host, backend, runId }
  }

  it('manifest 冒烟 + invokeAction / 双路径 exposeAsTool 插话成功', async (t) => {
    const { host, backend, runId } = await setup(t)
    const manifest = host.listActions().find((m) => m.pluginId === WORKFLOW_PLUGIN_ID && m.id === 'steer')
    assert.ok(manifest && manifest.exposeAsTool === true)
    assert.deepEqual(manifest.cli?.command, ['workflows', 'steer'])
    assert.deepEqual(manifest.cli?.positional, [{ field: 'runId', required: true }])
    assert.ok((manifest.outputSchema as { properties?: Record<string, unknown> }).properties?.['targetKind'] !== undefined)

    const out = (await host.invokeAction(WORKFLOW_PLUGIN_ID, 'steer', { runId, text: '优先修复失败的测试' }, { conversationId: 1 })) as Record<string, unknown>
    assert.deepEqual(out, { steered: true, runId, targetKind: 'native', conversationId: 42, ownership: 'helmx', stateChangeSeq: 7, guardLevel: 'cas' })
    const call = backend.submitted[0]!
    assert.ok(call.conversationId === 42 && call.text.includes('优先修复失败的测试') && call.text.includes(runId))
    assert.deepEqual(call.opts, {
      whenBusy: 'steer', whenIdle: 'reject',
      meta: {
        kind: 'subagent_steer', runId, renderer: 'workflow:subagent-steer',
        steer: { runId, guidance: '优先修复失败的测试', parentConversationId: 1, callerConversationId: 1 },
      },
    })
    assert.deepEqual(call.guard, { expectedOwnership: 'helmx', expectedStateSeq: 7 })

    for (const name of ['builtin:workflow.steer', WORKFLOW_STEER_TOOL_NAME]) {
      const toolOut = (await host.executeTool(name, { runId, text: '换个思路' }, { conversationId: 1, callId: 'c2' })) as Record<string, unknown>
      assert.deepEqual([toolOut['steered'], toolOut['conversationId'], toolOut['targetKind']], [true, 42, 'native'])
    }
    assert.equal(backend.submitted.length, 3)
  })

  it('跨树插话记录真实来源，受限主体不能越界，子会话不能中止承载自己的运行', async (t) => {
    const { host, backend, runId } = await setup(t)
    const caller = { conversationId: 2 }
    await rejectsWith(() => host.invokeAction(WORKFLOW_PLUGIN_ID, 'steer', { runId, text: 'x' }, caller,
      { surface: 'http', authKind: 'process', callerPrincipal: 'scoped' }), 'conversation_scope_violation', 403)
    await rejectsWith(() => host.invokeAction(WORKFLOW_PLUGIN_ID, 'abort', { runId }, { conversationId: 42 }, { surface: 'run_action' }), 'self_mutation_forbidden', 409)
    await host.invokeAction(WORKFLOW_PLUGIN_ID, 'steer', { runId, text: 'x' }, caller, { surface: 'run_action' })
    assert.equal(backend.submitted.length, 1)
    assert.match(backend.submitted[0]!.text, /会话 #2/)
    assert.deepEqual((backend.submitted[0]!.opts['meta'] as { steer: unknown }).steer,
      { runId, guidance: 'x', parentConversationId: 1, callerConversationId: 2 })
    await host.invokeAction(WORKFLOW_PLUGIN_ID, 'abort', { runId }, caller)
  })

  it('human 归属红线与恢复、水位冲突透传及 abort 终态拒绝', async (t) => {
    const { host, backend, runId } = await setup(t)

    backend.ownership.set(42, 'human')
    await rejectsWith(() => host.invokeAction(WORKFLOW_PLUGIN_ID, 'steer', { runId, text: 'x' }, { conversationId: 1 }), 'steer_human_owned', 403)
    assert.equal(backend.submitted.length, 0)
    backend.ownership.set(42, 'helmx')
    assert.equal(((await host.invokeAction(WORKFLOW_PLUGIN_ID, 'steer', { runId, text: '继续' }, { conversationId: 1 })) as Record<string, unknown>)['steered'], true)

    // 探针与提交之间水位推进 -> state_seq_conflict
    backend.onBeforeGuardedSubmit = () => { backend.conversations.set(42, { ...backend.conversations.get(42)!, stateChangeSeq: 9 }) }
    await rejectsWith(() => host.invokeAction(WORKFLOW_PLUGIN_ID, 'steer', { runId, text: 'x' }, { conversationId: 1 }), 'state_seq_conflict', 409)
    backend.onBeforeGuardedSubmit = undefined
    assert.equal(backend.submitted.length, 1)

    await host.invokeAction(WORKFLOW_PLUGIN_ID, 'abort', { runId })
    assert.equal(((await host.invokeAction(WORKFLOW_PLUGIN_ID, 'inspect', { runId })) as { run: { status: string } }).run.status, 'aborted')
    await rejectsWith(() => host.invokeAction(WORKFLOW_PLUGIN_ID, 'steer', { runId, text: 'x' }, { conversationId: 1 }), 'steer_run_not_running', 409)
  })

  it('before_turn 静态稳定性：顶层 human 会话始终保留 steer 工具，helmx 自动化会话静态剥离', async (t) => {
    const { host, backend } = await setup(t, false)
    const baseTools = ['subagent', WORKFLOW_STEER_TOOL_NAME].map((name) => ({ name, description: name, inputSchema: { type: 'object' }, execute: () => ({}) }))
    const runBeforeTurn = async (conversationId: number) => {
      const outcome = await host.runHook('before_turn', { conversation: backend.getConversation(conversationId), inputs: [], tools: baseTools, sections: [], messages: [] })
      return (outcome.action === 'transform' ? (outcome.value as { tools: Array<{ name: string }> }).tools : baseTools).map((x) => x.name)
    }
    assert.deepEqual(await runBeforeTurn(1), ['subagent', WORKFLOW_STEER_TOOL_NAME])
    const { structuredOutput } = (await host.executeTool('subagent', { prompt: '后台任务', background: true }, { conversationId: 1, callId: 'gate-1' })) as { structuredOutput: { runId: string } }
    assert.deepEqual(await runBeforeTurn(1), ['subagent', WORKFLOW_STEER_TOOL_NAME])
    assert.deepEqual(await runBeforeTurn(2), ['subagent', WORKFLOW_STEER_TOOL_NAME])
    await host.invokeAction(WORKFLOW_PLUGIN_ID, 'abort', { runId: structuredOutput.runId })
    assert.deepEqual(await runBeforeTurn(1), ['subagent', WORKFLOW_STEER_TOOL_NAME])

    backend.conversations.set(99, { ...backend.getConversation(2), id: 99, ownedBy: 'helmx' })
    backend.ownership.set(99, 'helmx')
    assert.deepEqual(await runBeforeTurn(99), ['subagent'])
  })
})

it.for(['current', 'late', 'unbound'] as const)('真实内核：挂起工具期间纠偏，只有对应当前要求的输入可唤醒父会话（%s）', async (mode, t) => {
  const app = await openWorkflowRuntime({ t, autoStart: true, prefix: 'wf-steer-native-', extraPlugins: [createCollaborationPlugin()] })
  const work = (action: string, input: object) => app.kernel.plugins.invokeAction('builtin:collaboration', action, input, { conversationId: 1 })
  const workId = mode === 'unbound' ? undefined : (await work('work_create', { title: '调整方案', text: '执行原方案', requestId: 'initial' }) as { workId: string }).workId
  const parentEntered = deferred<void>(), parentRelease = deferred<void>()
  const { faux } = app
  let releaseTool!: () => void
  const toolGate = new Promise<void>((resolve) => { releaseTool = resolve })
  try {
    await app.kernel.plugins.register({
      id: 'test:steer-barrier', name: 'steer barrier',
      definePlugin(ctx) {
        ctx.tool({
          name: 'hold_for_steer', description: '等待放行', inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          async execute() { await toolGate; return { output: [{ type: 'text', text: '工具已放行' }] } },
        })
      },
    })
    let sawSteer = false
    faux.setResponses([
      fauxToolMsg('hold_for_steer', {}),
      async () => {
        parentEntered.resolve()
        await parentRelease.promise
        return mode === 'current' ? fauxToolMsg('workflow_steer', { runId, text: '改用方案B' }) : fauxAssistantMessage('已通知')
      },
      fauxAssistantMessage('已通知'),
    ])
    const { structuredOutput: { runId, execution: { conversationId: childId } } } = (await app.kernel.plugins.executeTool(
      'subagent', { prompt: '执行原方案', ...(workId && { workId }) }, { conversationId: 1, callId: 'native-steer' },
    )) as { structuredOutput: { runId: string; execution: { conversationId: number } } }
    const { conversations, plugins } = app.kernel
    await waitFor(() => conversations.getConversation(childId).doing?.startsWith('hold_for_steer:') === true)
    const amend = (revision: number, text: string) => work('work_update', {
      workId, operation: 'amend', text, requestId: `amend-${revision}`, expectedRevision: revision - 1, expectedOwnerVersion: 0,
    })
    if (workId) await amend(2, '改用方案B')
    else await conversations.submitInput(1, '改用方案B', { requestId: 'ordinary' })
    await parentEntered.promise
    const correction = (await conversations.getConversationDetail(1)).entries.findLast(e => e.kind === 'helmx.input')!.data as { id: string }
    // r3 is admitted while the model is still acting on the r2 notification.
    if (mode === 'late') {
      faux.setResponses([fauxAssistantMessage('收到方案C'), fauxAssistantMessage('确认方案C')])
      await amend(3, '改用方案C')
      const staleLaunch = await plugins.executeTool('subagent', { prompt: '过期派生', workId }, { conversationId: 1, callId: 'stale-launch' })
      assert.match(JSON.stringify(staleLaunch), /当前输入对应旧要求/)
    }
    const steer = () => plugins.executeTool('workflow_steer', { runId, text: '改用方案B' }, { conversationId: 1, callId: 'steer-B' })
    if (mode !== 'current') await steer()
    if (mode === 'unbound') {
      await steer()
      const header = readPersistedHeader(app.kernel, runId)
      assert.ok(header.kind === 'subagent')
      assert.equal(header.pendingGuidance?.length, 1)
    }
    parentRelease.resolve()
    await conversations.waitForIdle(1)
    const parentSeq = conversations.getConversation(1).completionSeq
    faux.setResponses([
      (ctx) => {
        sawSteer = ctx.messages.some((m) => m.role === 'user' && JSON.stringify(m.content).includes('改用方案B'))
        return fauxAssistantMessage('已按方案B完成')
      },
      fauxAssistantMessage('主会话收到最终结果'),
    ])
    releaseTool()
    await app.kernel.conversations.waitForIdle(childId)
    assert.equal(sawSteer, true)
    // The live summary can report completion before the result is persisted and delivered.
    await waitFor(() => !!readPersistedHeader(app.kernel, runId).notifiedAt)
    await conversations.waitForIdle(1)
    const run = await inspectRun(app.kernel, runId)
    assert.equal(run.status, 'completed')
    assert.equal(run.workId, workId)
    assert.equal(run.revision, workId ? 1 : undefined)
    assert.deepEqual(run.guidance, { inputId: correction.id, ...(workId && { revision: 2 }) })
    assert.equal(conversations.getConversation(1).completionSeq, parentSeq + Number(mode !== 'late'))
    assert.equal(run.result, '已按方案B完成')
    const detail = await conversations.getConversationDetail(childId)
    assert.equal(detail.entries.filter(e => e.kind === 'helmx.input' && (e.data as { meta?: { runId?: string } })?.meta?.runId === runId).length, 1)
    if (!workId) assert.equal((await work('work', {}) as { total: number }).total, 0)
  } finally {
    parentRelease.resolve()
    releaseTool()
  }
})
