/** builtin:workflow 统一执行树（ExecutionNode / execution-model.ts）测试。 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { ConversationSummary } from '@helmx/protocol'
import type { WorkflowRunSummary } from '../src/contracts.js'
import { compareRunPagePositions, workflowRunPosition } from '../src/workflow/run-pages.js'
import { React, createWorkflowHostHarness, loadWorkflowComponents, importWorkflowModels, makeConvSummary, makeWorkflowNode as node, makeWorkflowRunSummary, mountSharedPluginNamespaces } from './helpers/workflow-client-harness.js'

const e = React.createElement
mountSharedPluginNamespaces({ realHooks: true })
const m = await importWorkflowModels()
const { WorkflowWorkbenchPanel } = await loadWorkflowComponents('workbench.tsx')

const summary = (id: number, status: ConversationSummary['status'], parent?: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeConvSummary(id, { status, ...(parent !== undefined ? { parentConversationId: parent } : {}), ...overrides })
const run = (p: Partial<WorkflowRunSummary> = {}): WorkflowRunSummary => makeWorkflowRunSummary({ id: 'wf_tree', name: '执行树工作流', updatedAt: 2_000, ...p })
const subRun = (id: string, parentId: number, childId: number, status: WorkflowRunSummary['status'] = 'completed', overrides: Partial<WorkflowRunSummary> = {}): WorkflowRunSummary =>
  run({ id, kind: 'subagent', name: 'subagent', conversationId: parentId, status, nodes: [node({ id: `n-${childId}`, status: status === 'running' ? 'running' : status === 'aborted' ? 'aborted' : status === 'failed' ? 'failed' : 'done', conversationId: childId })], ...overrides })
const keyOf = (n: { conversationId?: number; run?: { id: string } }): number | string => n.conversationId ?? n.run!.id

test('同一会话的新回合不覆盖历史节点模型、运行状态或审批，仍可看到实际在途的后代', () => {
  const step = node({ id: 'a', conversationId: 11, status: 'done', model: 'original/model', thinkingLevel: 'high', settledAt: 2_000 })
  const graph = run({ status: 'completed', settledAt: 2_100, nodes: [step] })
  const later = summary(11, 'blocked', 1, { model: 'other/model', runStartedAt: 3_000, pendingAskCount: 1, pendingAskSince: 3_050 })
  const byId = new Map([[11, later]])
  const tree = { rootConversationId: 1, conversations: [later], runs: [graph] }
  assert.equal(m.buildExecutionTree(tree)[0]?.aggregated.status, 'done')
  assert.equal(m.buildActiveTraySummary(tree).items.length, 0)
  assert.deepEqual(m.resolveRunModelSpecs(graph, byId), [{ model: 'original/model', thinkingLevel: 'high' }])
  assert.equal(m.resolveRunDisplayStatus({ ...graph, status: 'running' }, byId), 'working')
  const grandchild = summary(12, 'blocked', 11, { pendingAskCount: 1, runStartedAt: 2_200 })
  const nested = m.buildExecutionTree({ ...tree, conversations: [later, grandchild], runs: [graph, subRun('still-live', 11, 12, 'running')] })
  assert.equal(nested[0]?.aggregated.status, 'blocked')
  byId.set(12, grandchild)
  assert.deepEqual(m.collectPendingAskConversations(graph, byId, nested[0]?.children).map(c => c.id), [12])
})

test('同一工作流 resume 复用会话时，在途节点独占实时审批与后代，历史步骤仍按原顺序展示', () => {
  const first = node({ id: 'first', conversationId: 11, startedAt: 1_000, settledAt: 2_000, model: 'original/model' })
  const resumed = node({ id: 'resume', conversationId: 11, status: 'running', startedAt: 3_000 })
  const current = summary(11, 'blocked', 1, { model: 'resumed/model', runStartedAt: 3_000, pendingAskCount: 1, pendingAskSince: 3_050 })
  const descendant = summary(12, 'working', 11)
  for (const nodes of [[first, resumed], [resumed, first]]) {
    const graph = run({ nodes, updatedAt: 3_050 })
    const input = { rootConversationId: 1, conversations: [current, descendant], runs: [graph, subRun('live', 11, 12, 'running')] }
    const root = m.buildExecutionTree(input)[0]!
    assert.deepEqual(root.children.map(c => c.runNode?.id), nodes.map(n => n.id))
    assert.deepEqual(root.aggregated, { status: 'blocked', total: 3, done: 1, running: 1, blocked: 1, error: 0, aborted: 0 })
    const historical = root.children.find(c => c.runNode === first)!, active = root.children.find(c => c.runNode === resumed)!
    assert.deepEqual([historical.status, historical.summary, historical.children, historical.runNode?.model], ['done', undefined, [], 'original/model'])
    assert.deepEqual([active.status, active.summary, active.children.map(c => c.conversationId)], ['blocked', current, [12]])
    const tray = m.buildActiveTraySummary(input)
    assert.deepEqual([tray.blockedCount, tray.items[0]?.activityConversationId, tray.earliestPendingAskSince], [1, 11, 3_050])
  }
  const settled = run({ status: 'completed', settledAt: 3_500, nodes: [first, { ...resumed, status: 'done', settledAt: 3_400 }] })
  const [root] = m.buildExecutionTree({
    rootConversationId: 1, conversations: [summary(11, 'done', 1), descendant], runs: [settled, subRun('live', 11, 12, 'running')],
  })
  assert.deepEqual(root?.children.map(c => [c.runNode?.id, c.children.map(child => child.conversationId)]), [['first', []], ['resume', [12]]])
})

test('复用会话的后续回合失败结算并清空 runStartedAt 后，历史成功步骤仍保留终态并聚合在途后代', () => {
  const graph = run({ status: 'completed', settledAt: 2_100, nodes: [node({ id: 'first', conversationId: 11, settledAt: 2_000 })] })
  const failed = summary(11, 'error', 1, { updatedAt: 4_000, lastError: 'later failure' })
  const input = { rootConversationId: 1, conversations: [failed], runs: [graph] }
  const root = m.buildExecutionTree(input)[0]!
  assert.deepEqual([root.children[0]?.status, root.aggregated.status, root.aggregated.error], ['done', 'done', 0])
  const live = summary(12, 'blocked', 11, { pendingAskCount: 1, pendingAskSince: 4_050 })
  const nested = m.buildExecutionTree({ ...input, conversations: [failed, live], runs: [graph, subRun('live', 11, 12, 'running')] })[0]!
  assert.deepEqual([nested.children[0]?.status, nested.aggregated.status, nested.aggregated.error], ['done', 'blocked', 0])
})

test('状态聚合、StatusLight 映射与各来源状态推导（诚实保留 aborted）', () => {
  for (const [input, exp] of [[[], 'pending'], [['done', 'done'], 'done'], [['pending', 'done'], 'pending'], [['done', 'aborted'], 'aborted'], [['aborted', 'error'], 'error'], [['error', 'working'], 'working'], [['working', 'blocked'], 'blocked']] as const) {
    assert.equal(m.aggregateStatuses([...input]), exp)
  }
  for (const [st, light, active, bucket] of [['blocked', 'blocked', true, 0], ['working', 'running', true, 1], ['aborted', 'aborted', false, 2], ['error', 'failed', false, 2], ['done', 'completed', false, 2], ['pending', 'pending', false, 2]] as const) {
    assert.deepEqual([m.executionLightStatus(st), m.isActiveExecutionStatus(st), m.executionListSortBucket(st)], [light, active, bucket])
  }
  for (const [rs, exp] of [['running', 'working'], ['completed', 'done'], ['aborted', 'aborted'], ['failed', 'error']] as const) {
    assert.deepEqual([m.statusFromRun({ status: rs }), m.statusFromConversation(summary(11, 'working'), run({ status: rs }))], [exp, exp])
    assert.equal(m.statusFromConversation(summary(11, 'blocked', 1, { pendingAskCount: 1 }), run({ status: rs })), rs === 'running' ? 'blocked' : exp)
  }
  for (const [ns, exp] of [['pending', 'pending'], ['running', 'working'], ['done', 'done'], ['aborted', 'aborted'], ['failed', 'error']] as const) {
    assert.equal(m.statusFromRunNode({ status: ns }), exp)
  }
  assert.deepEqual([m.statusFromConversation(summary(11, 'blocked'), undefined), m.statusFromConversation(summary(11, 'working', undefined, { pendingAskCount: 1 }), undefined), m.statusFromConversation(undefined, undefined)], ['blocked', 'blocked', 'pending'])

  const empty = { status: 'pending' as const, total: 0, done: 0, running: 0, blocked: 0, error: 0, aborted: 0 }
  for (const [rs, agg, exp] of [
    ['completed', empty, 'done'], ['aborted', empty, 'aborted'],
    ['completed', { ...empty, running: 1, total: 1, status: 'working' as const }, 'working'],
    ['running', { ...empty, blocked: 1, total: 1, status: 'blocked' as const }, 'blocked'],
    ['aborted', { ...empty, error: 1, total: 1, status: 'error' as const }, 'error'],
  ] as const) assert.equal(m.effectiveRunStatus({ status: rs }, agg), exp)
})

test('buildExecutionTree：runs 唯一根源防泄漏、多层递归、DSL 认领、外部 agent 与成环保护', async () => {
  const baseConvs = [
    summary(1, 'idle', undefined, { ownedBy: 'human' }),
    summary(50, 'working', 1, { ownedBy: 'human', title: '人类分叉分支', doing: '人类对话' }),
    summary(60, 'working', 1, { ownedBy: 'helmx', tags: ['worker'], title: '孤儿 Worker' }),
    summary(11, 'working', 1, { ownedBy: 'helmx', title: '真子代理', doing: '跑测试' }),
  ]
  assert.deepEqual(m.buildExecutionTree({ rootConversationId: 1, conversations: baseConvs, runs: [] }), [])
  const realRuns = [subRun('wf_real_11', 1, 11, 'running')]
  assert.deepEqual(m.buildExecutionTree({ rootConversationId: 1, conversations: baseConvs, runs: realRuns }).map((n) => [n.conversationId, n.kind]), [[11, 'agent']])
  assert.deepEqual(m.buildActiveTraySummary({ rootConversationId: 1, conversations: baseConvs, runs: realRuns }).items.map((i) => i.conversationId), [11])

  const h = createWorkflowHostHarness({ conversationId: 1, conversations: baseConvs, runsByConversation: { 1: realRuns } })
  await h.withMounted(e(WorkflowWorkbenchPanel, { conversation: baseConvs[0] }), (ui) => {
    const t = ui.container.textContent!
    assert.ok(t.includes('真子代理') && !t.includes('人类分叉分支') && !t.includes('孤儿 Worker'))
  })

  const deepTree = m.buildExecutionTree({
    rootConversationId: 1,
    conversations: [summary(1, 'working'), summary(11, 'done', 1, { updatedAt: 40 }), summary(21, 'working', 11, { updatedAt: 30, doing: 'bash: pnpm test' }), summary(31, 'blocked', 21, { updatedAt: 20, title: '确认删除文件' }), summary(32, 'done', 21, { updatedAt: 25 })],
    runs: [subRun('wf_11', 1, 11, 'completed'), subRun('wf_21', 11, 21, 'running'), subRun('wf_31', 21, 31, 'running'), subRun('wf_32', 21, 32, 'completed')],
  })
  const child = deepTree[0]!
  assert.deepEqual([deepTree.length, child.kind, child.conversationId, child.status, child.aggregated.status, child.aggregated.total, child.aggregated.done, child.aggregated.running, child.aggregated.blocked], [1, 'agent', 11, 'done', 'blocked', 4, 2, 1, 1])
  assert.deepEqual(child.children[0]!.children.map((n) => n.conversationId), [31, 32])

  const dslTree = m.buildExecutionTree({
    rootConversationId: 1, conversations: [summary(1, 'idle'), summary(11, 'done', 1), summary(21, 'working', 11, { doing: '正在实现' })],
    runs: [
      run({ id: 'wf_dsl', kind: 'workflow', status: 'running', nodes: [node({ id: 'n1', kind: 'agent', status: 'running', conversationId: 11, label: '实现者' }), node({ id: 'n2', kind: 'action', status: 'done', label: '落盘' })] }),
      subRun('wf_21', 11, 21, 'running'),
      run({ id: 'wf_ext', kind: 'subagent', status: 'failed', nodes: [node({ id: 'ext', kind: 'agent', status: 'failed', executionId: 'pane-9' })] }),
      run({ id: 'wf_missing_conv', kind: 'subagent', status: 'running', nodes: [node({ id: 'm', kind: 'agent', status: 'running', conversationId: 77 })] }),
    ],
  })
  const wfNode = dslTree.find((n) => n.kind === 'workflow')!
  assert.deepEqual([wfNode.run?.id, wfNode.children.length, wfNode.children.find((c) => c.conversationId === 11)!.children.map((c) => c.conversationId), wfNode.children.find((c) => c.kind === 'action')!.runNode?.id], ['wf_dsl', 2, [21], 'n2'])
  const extNode = dslTree.find((n) => n.run?.id === 'wf_ext')!
  const missing = dslTree.find((n) => n.conversationId === 77)!
  assert.deepEqual([extNode.kind, extNode.conversationId, extNode.runNode?.executionId, extNode.status, missing.summary, missing.status], ['agent', undefined, 'pane-9', 'error', undefined, 'working'])

  const dup = subRun('wf_loop_11', 21, 11, 'completed')
  const conv21 = m.buildExecutionTree({
    rootConversationId: 1, conversations: [summary(1, 'idle'), summary(11, 'done', 21), summary(21, 'done', 11)],
    runs: [run({ id: 'wf_x', kind: 'workflow', status: 'completed', nodes: [node({ id: 'n1', kind: 'agent', status: 'done', conversationId: 21 })] }), dup, dup, subRun('wf_loop_21', 11, 21, 'completed')],
  })[0]!.children[0]!
  assert.deepEqual([conv21.conversationId, conv21.children.map((c) => c.conversationId), conv21.children[0]!.children.length], [21, [11], 0])
})

test('the workbench shows the latest checkpoint run and preserves unrelated failures', () => {
  const runs = [
    run({ id: 'wf_prior', kind: 'workflow', status: 'failed', resumedByRunId: 'wf_next' }),
    run({ id: 'wf_next', kind: 'workflow', status: 'completed', replayedFrom: 'wf_prior' }),
    run({ id: 'wf_ext_prior', kind: 'subagent', status: 'failed', resumedByRunId: 'wf_ext_next' }),
    run({ id: 'wf_ext_next', kind: 'subagent', status: 'completed', replayedFrom: 'wf_ext_prior' }),
    run({ id: 'wf_unrelated', kind: 'workflow', status: 'failed' }),
  ]
  const tree = m.buildExecutionTree({ rootConversationId: 1, conversations: [summary(1, 'idle')], runs })
  assert.deepEqual(tree.map((item) => [item.run?.id, item.status]).sort(), [
    ['wf_ext_next', 'done'], ['wf_next', 'done'], ['wf_unrelated', 'error'],
  ])
})

test('resolveNodeTitle 与 buildActiveTraySummary 进度/审批/稳定排序/兜底回退', () => {
  const titleCases: Array<[Parameters<typeof m.resolveNodeTitle>[0], 'en' | 'zh-CN' | undefined, { text: string; isFallback: boolean }]> = [
    [{ kind: 'agent', conversationId: 11, summary: summary(11, 'done', 1, { title: '修复登录超时' }) }, undefined, { text: '修复登录超时', isFallback: false }],
    [{ kind: 'agent', conversationId: 11, summary: summary(11, 'done', 1, { title: 'subagent #11' }), toolPrompt: '安装依赖\n<structured_output_contract>{"type":"object"}</structured_output_contract>' }, undefined, { text: '安装依赖', isFallback: false }],
    [{ kind: 'agent', conversationId: 11, summary: summary(11, 'done', 1, { title: '子会话 11' }) }, 'en', { text: 'Subagent #11', isFallback: true }],
    [{ kind: 'agent', conversationId: 11, summary: summary(11, 'done', 1, { title: '子会话 11' }) }, 'zh-CN', { text: '子代理 #11', isFallback: true }],
    [{ kind: 'agent', conversationId: 12, run: run({ id: 'wf_bg1', name: 'subagent:codex' }), runNode: node({ id: 'n1', label: '调研员' }) }, undefined, { text: '调研员', isFallback: false }],
  ]
  for (const [arg, locale, exp] of titleCases) assert.deepEqual(m.resolveNodeTitle(arg, locale), exp)

  assert.equal(m.buildActiveTraySummary({ rootConversationId: 1, conversations: [summary(1, 'working'), summary(11, 'working', 1), summary(21, 'working', 11)], runs: [subRun('wf_11', 1, 11, 'running'), subRun('wf_21', 11, 21, 'running')] }).items[0]!.progress, undefined)
  assert.deepEqual(m.buildActiveTraySummary({ rootConversationId: 1, conversations: [summary(1, 'working'), summary(11, 'working', 1), summary(21, 'done', 11), summary(22, 'working', 11), summary(31, 'working', 22)], runs: [subRun('wf_11', 1, 11, 'running'), subRun('wf_21', 11, 21, 'completed'), subRun('wf_22', 11, 22, 'running'), subRun('wf_31', 22, 31, 'running')] }).items[0]!.progress, { done: 1, total: 2 })

  const blocked = m.buildActiveTraySummary({ rootConversationId: 1, conversations: [summary(1, 'working'), summary(21, 'working', 1, { doing: 'pnpm build' }), summary(31, 'blocked', 21, { pendingAskCount: 1, pendingAskSince: 5_000 })], runs: [subRun('wf_21', 1, 21, 'running'), subRun('wf_31', 21, 31, 'running')] })
  assert.deepEqual([blocked.blockedCount, blocked.items[0]!.isBlocked, blocked.items[0]!.activityConversationId, blocked.earliestPendingAskSince], [1, true, 31, 5_000])
  const settled = m.buildActiveTraySummary({
    rootConversationId: 1,
    conversations: [summary(1, 'idle'), summary(11, 'blocked', 1, { pendingAskCount: 1, pendingAskSince: 1_000 }), summary(21, 'blocked', 11, { pendingAskCount: 1, pendingAskSince: 5_000 })],
    runs: [subRun('wf_11', 1, 11, 'completed'), subRun('wf_21', 11, 21, 'running')],
  })
  assert.deepEqual([settled.items[0]!.activityConversationId, settled.earliestPendingAskSince], [21, 5_000])

  const rootConv = summary(1, 'working')
  const [c11, c12, c13] = [summary(11, 'working', 1, { title: 'A', updatedAt: 1_000, createdAt: 100 }), summary(12, 'working', 1, { title: 'B', updatedAt: 9_000, createdAt: 200 }), summary(13, 'blocked', 1, { title: 'C', updatedAt: 5_000, createdAt: 300, pendingAskCount: 1, pendingAskSince: 4_000 })]
  const [r11, r12, r13] = [subRun('wf_zz11', 1, 11, 'running', { createdAt: 1_000, updatedAt: 1_000 }), subRun('wf_aa12', 1, 12, 'running', { createdAt: 2_000, updatedAt: 9_000 }), subRun('wf_mm13', 1, 13, 'running', { createdAt: 3_000, updatedAt: 5_000 })]
  assert.deepEqual(m.buildActiveTraySummary({ rootConversationId: 1, conversations: [rootConv, c13, c11, c12], runs: [r13, r12, r11] }).items.map((i) => i.conversationId), [11, 12, 13])
  assert.deepEqual(m.buildActiveTraySummary({ rootConversationId: 1, conversations: [rootConv, { ...c11, updatedAt: 99_000 }, { ...c12, status: 'blocked', pendingAskCount: 1, pendingAskSince: 6_000, updatedAt: 10_000 }, { ...c13, status: 'working', pendingAskCount: 0, pendingAskSince: undefined, updatedAt: 12_000 }], runs: [{ ...r13, updatedAt: 12_000 }, { ...r12, updatedAt: 10_000 }, { ...r11, updatedAt: 99_000 }] }).items.map((i) => i.conversationId), [11, 12, 13])

  const wfOlder = run({ id: 'wf_dsl_1', kind: 'workflow', name: '早启动', status: 'running', createdAt: 1_000, updatedAt: 1_000, nodes: [] })
  const subUnclaimed = run({ id: 'wf_sub_15', kind: 'subagent', name: '晚启动', status: 'running', createdAt: 5_000, updatedAt: 5_000, nodes: [{ id: 's0', kind: 'agent', status: 'running', startedAt: 5_000 }] })
  assert.deepEqual(m.buildActiveTraySummary({ rootConversationId: 1, conversations: [rootConv], runs: [subUnclaimed, wfOlder] }).items.map((i) => i.runId), ['wf_dsl_1', 'wf_sub_15'])
  assert.deepEqual(m.buildActiveTraySummary({ rootConversationId: 1, conversations: [rootConv, summary(15, 'working', 1, { title: '晚启动', createdAt: 5_000 })], runs: [subRun('wf_sub_15', 1, 15, 'running', { createdAt: 5_000, updatedAt: 8_000 }), wfOlder] }).items.map((i) => i.runId), ['wf_dsl_1', 'wf_sub_15'])

  const fbZh = m.buildActiveTraySummary({ rootConversationId: 1, conversations: [rootConv, summary(21, 'working', 1, { title: '子会话 21', createdAt: 12_000 })], runs: [run({ id: 'wf_zero_21', kind: 'subagent', name: 'subagent', status: 'running', createdAt: 0, updatedAt: 12_500, nodes: [node({ id: 's0', status: 'running', conversationId: 21, startedAt: 11_500 })] })] }, 'zh-CN')
  const fbEn = m.buildActiveTraySummary({ rootConversationId: 1, conversations: [rootConv, summary(22, 'working', 1, { title: 'subagent #22', runStartedAt: 13_000, createdAt: 12_800 })], runs: [run({ id: 'wf_zero_22', kind: 'subagent', name: 'subagent', status: 'running', createdAt: 0, updatedAt: 13_500, nodes: [node({ id: 's0', status: 'running', conversationId: 22 })] })] }, 'en')
  assert.deepEqual([fbZh.items[0]!.title, fbZh.items[0]!.startedAt, fbEn.items[0]!.title, fbEn.items[0]!.startedAt], ['子代理', 11_500, 'Subagent', 13_000])
})

test('排序契约：活跃置顶、创建锚点稳定全序、服务端运行记录顺序与 SP-6b 导出', async () => {
  const rootConv = summary(1, 'idle')
  const blockedChild = summary(11, 'blocked', 1, { pendingAskCount: 1, updatedAt: 50 })
  const workingChild = summary(12, 'working', 1, { updatedAt: 90 })
  const unifiedRuns = [
    run({ id: 'wf_failed_old', kind: 'workflow', status: 'failed', createdAt: 300, updatedAt: 400, nodes: [node({ id: 'n1', status: 'failed' })] }),
    run({ id: 'wf_aborted_oldest', kind: 'workflow', status: 'aborted', createdAt: 200, updatedAt: 300, nodes: [node({ id: 'n1', status: 'aborted' })] }),
    run({ id: 'wf_working', kind: 'workflow', createdAt: 20, updatedAt: 90, nodes: [node({ id: 'n1', status: 'running', conversationId: 12 })] }),
    run({ id: 'wf_done_new', kind: 'workflow', status: 'completed', createdAt: 400, updatedAt: 500, nodes: [node({ id: 'n1' })] }),
    run({ id: 'wf_blocked', kind: 'workflow', createdAt: 10, updatedAt: 50, nodes: [node({ id: 'n1', status: 'running', conversationId: 11 })] }),
  ]
  const sortRuns = (runs: WorkflowRunSummary[], conversations = new Map<number, ConversationSummary>()) =>
    runs.sort((a, b) => compareRunPagePositions(workflowRunPosition(a, conversations), workflowRunPosition(b, conversations)))
  const expUnified = ['wf_blocked', 'wf_working', 'wf_done_new', 'wf_failed_old', 'wf_aborted_oldest']
  assert.deepEqual(sortRuns(unifiedRuns, new Map([[1, rootConv], [11, blockedChild], [12, workingChild]])).map((r) => r.id), expUnified)
  assert.deepEqual(m.buildExecutionTree({ rootConversationId: 1, conversations: [rootConv, blockedChild, workingChild], runs: unifiedRuns }).map((n) => n.run?.id), expUnified)

  const wRoot = summary(1, 'working')
  const build = (runs: WorkflowRunSummary[], conversations: ConversationSummary[]) => m.buildExecutionTree({ rootConversationId: 1, conversations: [wRoot, ...conversations], runs }).map(keyOf)
  const [c11, c12, c13] = [summary(11, 'working', 1, { createdAt: 100, updatedAt: 1_000 }), summary(12, 'working', 1, { createdAt: 200, updatedAt: 900 }), summary(13, 'working', 1, { createdAt: 300, updatedAt: 800 })]
  const wfDsl = run({ id: 'wf_dsl', kind: 'workflow', status: 'running', createdAt: 250, updatedAt: 700, nodes: [node({ id: 'a1', kind: 'action', status: 'running' })] })
  const unclaimed = run({ id: 'wf_unclaimed', kind: 'subagent', status: 'running', createdAt: 150, updatedAt: 600, nodes: [node({ id: 'u1', status: 'running', startedAt: 150 })] })
  const [r11, r12, r13] = [subRun('wf_sub_11', 1, 11, 'running', { createdAt: 90, updatedAt: 1_000 }), subRun('wf_sub_12', 1, 12, 'running', { createdAt: 190, updatedAt: 900 }), subRun('wf_sub_13', 1, 13, 'running', { createdAt: 290, updatedAt: 800 })]
  assert.deepEqual(build([r13, wfDsl, r11, unclaimed, r12], [c13, c11, c12]), [13, 'wf_dsl', 12, 'wf_unclaimed', 11])
  assert.deepEqual(build([{ ...r11, updatedAt: 99_000 }, { ...r12, updatedAt: 88_000 }, r13, { ...unclaimed, updatedAt: 77_000 }, { ...wfDsl, updatedAt: 66_000 }], [{ ...c11, updatedAt: 99_000 }, { ...c12, updatedAt: 88_000 }, c13]), [13, 'wf_dsl', 12, 'wf_unclaimed', 11])
  assert.deepEqual(build([{ ...r11, updatedAt: 99_000 }, r12, r13, unclaimed, wfDsl], [{ ...c11, updatedAt: 99_000 }, { ...c12, status: 'blocked', pendingAskCount: 1, updatedAt: 88_000 }, c13]), [12, 13, 'wf_dsl', 'wf_unclaimed', 11])

  const [c14, c15] = [summary(14, 'done', 1, { createdAt: 1, updatedAt: 10 }), summary(15, 'done', 1, { createdAt: 2, updatedAt: 20 })]
  const [r14, r15] = [subRun('wf_sub_14', 1, 14, 'completed', { createdAt: 1, updatedAt: 10 }), subRun('wf_sub_15', 1, 15, 'completed', { createdAt: 2, updatedAt: 20 })]
  assert.deepEqual(build([r11, r14, r15], [c11, c14, c15]), [11, 15, 14])
  assert.deepEqual(build([r11, { ...r14, updatedAt: 50 }, r15], [c11, { ...c14, updatedAt: 50 }, c15]), [11, 14, 15])

  const [c16, c17] = [summary(16, 'working', 1, { createdAt: 500, updatedAt: 9_000 }), summary(17, 'working', 1, { createdAt: 500, updatedAt: 1 })]
  const [r16, r17] = [subRun('wf_sub_zz16', 1, 16, 'running', { createdAt: 500, updatedAt: 9_000 }), subRun('wf_sub_aa17', 1, 17, 'running', { createdAt: 500, updatedAt: 1 })]
  assert.deepEqual([build([r16, r17], [c17, c16]), build([r17, r16], [c16, c17])], [[16, 17], [16, 17]])

  const c18 = summary(18, 'working', 1, { createdAt: 700, updatedAt: 1 })
  const r18 = subRun('wf_sub_18', 1, 18, 'running', { createdAt: 700, updatedAt: 1 })
  const dslSame = run({ id: 'wf_dsl_same', kind: 'workflow', status: 'running', createdAt: 700, updatedAt: 10, nodes: [node({ id: 'a1', kind: 'action', status: 'running' })] })
  const uncSame = run({ id: 'wf_unclaimed_same', kind: 'subagent', status: 'running', createdAt: 700, updatedAt: 50_000, nodes: [node({ id: 'u1', status: 'running', startedAt: 700 })] })
  assert.deepEqual([build([uncSame, r18, dslSame], [c18]), build([dslSame, uncSame, r18], [c18])], [[18, 'wf_dsl_same', 'wf_unclaimed_same'], [18, 'wf_dsl_same', 'wf_unclaimed_same']])
  assert.deepEqual(build([subRun('wf_sub_20', 1, 20, 'completed', { createdAt: 500, updatedAt: 42 }), subRun('wf_sub_19', 1, 19, 'completed', { createdAt: 500, updatedAt: 42 })], [summary(20, 'done', 1, { createdAt: 500, updatedAt: 42 }), summary(19, 'done', 1, { createdAt: 500, updatedAt: 42 })]), [19, 20])

  const [rOld, rMid, rNew, rDone, rFail] = [
    run({ id: 'wf_active_old', status: 'running', createdAt: 100, updatedAt: 5_000 }),
    run({ id: 'wf_active_mid', status: 'running', createdAt: 200, updatedAt: 3_000 }),
    run({ id: 'wf_active_new', status: 'running', createdAt: 300, updatedAt: 400 }),
    run({ id: 'wf_done', status: 'completed', createdAt: 50, updatedAt: 6_000 }),
    run({ id: 'wf_failed', status: 'failed', createdAt: 40, updatedAt: 2_000 }),
  ]
  const expRuns = ['wf_active_new', 'wf_active_mid', 'wf_active_old', 'wf_done', 'wf_failed']
  assert.deepEqual(sortRuns([rOld, rDone, rNew, rFail, rMid]).map((r) => r.id), expRuns)
  assert.deepEqual(sortRuns([{ ...rOld, updatedAt: 99_000 }, rDone, rNew, rFail, { ...rMid, updatedAt: 98_000 }]).map((r) => r.id), expRuns)
  assert.deepEqual(sortRuns([rOld, rDone, rNew, { ...rFail, updatedAt: 9_000 }, rMid]).map((r) => r.id), ['wf_active_new', 'wf_active_mid', 'wf_active_old', 'wf_failed', 'wf_done'])
  const rBlk = run({ id: 'wf_blocked_oldest', status: 'running', createdAt: 10, updatedAt: 10, nodes: [node({ id: 'b1', status: 'running', conversationId: 11 })] })
  assert.deepEqual(sortRuns([rNew, rBlk, rMid], new Map([[11, blockedChild]])).map((r) => r.id), ['wf_blocked_oldest', 'wf_active_new', 'wf_active_mid'])

  const models = await import('../src/workflow/client/models.ts')
  for (const fn of ['resolveRunDisplayStatus', 'buildActiveTraySummary', 'resolveRunElapsedMs', 'buildWorkflowPhaseSections'] as const) assert.equal(typeof models[fn], 'function')
})
