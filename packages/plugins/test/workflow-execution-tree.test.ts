/**
 * builtin:workflow 统一执行树（ExecutionNode / execution-model.ts）测试：
 * - 统一 3 种节点类型（workflow / agent / action；无 external 平行分支）与诚实 aborted 状态；
 * - 以 `runs` 为唯一根源：人类 fork 分支会话与无 WorkflowRun 的会话绝不混入执行树、工作台或托盘；
 * - 任意深度递归构树、循环防御、重复 run 去重、DSL 认领挂载与 Active-First 排序；
 * - resolveNodeTitle 单一来源（{ text, isFallback } 杜绝重复 #id 拼接）与占位名过滤；
 * - buildActiveTraySummary 一级进度口径、blocked 审批优先目标与 settled 父节点不泄漏旧 doing。
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { ConversationSummary } from '@helmx/protocol'
import type { WorkflowNodeState, WorkflowRunSummary } from '../src/contracts.js'
import {
  React,
  createWorkflowHostHarness,
  importWorkflowClientModule,
  importWorkflowModels,
  makeConvSummary,
  mountSharedPluginNamespaces,
} from './helpers/workflow-client-harness.js'

const e = React.createElement
mountSharedPluginNamespaces({ realHooks: true })
const m = await importWorkflowModels()
const clientMod = await importWorkflowClientModule('workbench.tsx', undefined, { realHooks: true })
const WorkflowWorkbenchPanel = clientMod['WorkflowWorkbenchPanel'] as React.ComponentType<Record<string, unknown>>

function summary(
  id: number,
  status: ConversationSummary['status'],
  parent?: number,
  overrides: Partial<ConversationSummary> = {},
): ConversationSummary {
  return makeConvSummary(id, {
    status,
    ...(parent !== undefined ? { parentConversationId: parent } : {}),
    ...overrides,
  })
}

function node(partial: Partial<WorkflowNodeState> & { id: string }): WorkflowNodeState {
  return { kind: 'agent', status: 'done', ...partial }
}

function run(partial: Partial<WorkflowRunSummary> = {}): WorkflowRunSummary {
  return {
    id: 'wf_tree',
    name: '执行树工作流',
    conversationId: 1,
    status: 'running',
    createdAt: 1_000,
    updatedAt: 2_000,
    ...partial,
  }
}

function subagentRun(
  id: string,
  parentConversationId: number,
  childConversationId: number,
  status: WorkflowRunSummary['status'] = 'completed',
  overrides: Partial<WorkflowRunSummary> = {},
): WorkflowRunSummary {
  return run({
    id,
    kind: 'subagent',
    name: 'subagent',
    conversationId: parentConversationId,
    status,
    nodes: [
      node({
        id: `n-${childConversationId}`,
        kind: 'agent',
        status: status === 'running' ? 'running' : status === 'aborted' ? 'aborted' : status === 'failed' ? 'failed' : 'done',
        conversationId: childConversationId,
      }),
    ],
    ...overrides,
  })
}

// ---------------------------------------------------------------------------
// 1. 统一状态模型（诚实 aborted 与 StatusLight 单一映射）
// ---------------------------------------------------------------------------

test('aggregateStatuses 与 executionLightStatus：blocked > working > error > aborted > pending > done', () => {
  assert.equal(m.aggregateStatuses([]), 'pending')
  assert.equal(m.aggregateStatuses(['done', 'done']), 'done')
  assert.equal(m.aggregateStatuses(['pending', 'done']), 'pending')
  assert.equal(m.aggregateStatuses(['done', 'aborted']), 'aborted')
  assert.equal(m.aggregateStatuses(['aborted', 'error']), 'error')
  assert.equal(m.aggregateStatuses(['error', 'working']), 'working')
  assert.equal(m.aggregateStatuses(['working', 'blocked']), 'blocked')

  assert.equal(m.executionLightStatus('blocked'), 'blocked')
  assert.equal(m.executionLightStatus('working'), 'running')
  assert.equal(m.executionLightStatus('aborted'), 'aborted')
  assert.equal(m.executionLightStatus('error'), 'failed')
  assert.equal(m.executionLightStatus('done'), 'completed')
  assert.equal(m.executionLightStatus('pending'), 'pending')
})

test('statusFromRun / statusFromRunNode / statusFromConversation / effectiveRunStatus 诚实保留 aborted', () => {
  assert.equal(m.statusFromRun({ status: 'running' }), 'working')
  assert.equal(m.statusFromRun({ status: 'completed' }), 'done')
  assert.equal(m.statusFromRun({ status: 'aborted' }), 'aborted')
  assert.equal(m.statusFromRun({ status: 'failed' }), 'error')

  assert.equal(m.statusFromRunNode({ status: 'pending' }), 'pending')
  assert.equal(m.statusFromRunNode({ status: 'running' }), 'working')
  assert.equal(m.statusFromRunNode({ status: 'done' }), 'done')
  assert.equal(m.statusFromRunNode({ status: 'aborted' }), 'aborted')
  assert.equal(m.statusFromRunNode({ status: 'failed' }), 'error')

  assert.equal(m.statusFromConversation(summary(11, 'blocked'), undefined), 'blocked')
  assert.equal(m.statusFromConversation(summary(11, 'working', undefined, { pendingAskCount: 1 }), undefined), 'blocked')
  assert.equal(m.statusFromConversation(summary(11, 'idle'), run({ status: 'running' })), 'working')
  assert.equal(m.statusFromConversation(summary(11, 'idle'), run({ status: 'aborted' })), 'aborted')
  assert.equal(m.statusFromConversation(summary(11, 'idle'), run({ status: 'failed' })), 'error')
  assert.equal(m.statusFromConversation(summary(11, 'idle'), run({ status: 'completed' })), 'done')
  assert.equal(m.statusFromConversation(undefined, undefined), 'pending')

  const emptyAgg = { status: 'pending' as const, total: 0, done: 0, running: 0, blocked: 0, error: 0, aborted: 0 }
  assert.equal(m.effectiveRunStatus({ status: 'completed' }, emptyAgg), 'done')
  assert.equal(m.effectiveRunStatus({ status: 'aborted' }, emptyAgg), 'aborted')
  assert.equal(m.effectiveRunStatus({ status: 'completed' }, { ...emptyAgg, running: 1, total: 1, status: 'working' }), 'working')
  assert.equal(m.effectiveRunStatus({ status: 'running' }, { ...emptyAgg, blocked: 1, total: 1, status: 'blocked' }), 'blocked')
  assert.equal(m.effectiveRunStatus({ status: 'aborted' }, { ...emptyAgg, error: 1, total: 1, status: 'error' }), 'error')
})

// ---------------------------------------------------------------------------
// 2. runs 唯一根源：人类 fork 与无 run 会话绝不泄漏
// ---------------------------------------------------------------------------

test('buildExecutionTree 回归：人类 fork 与无 WorkflowRun 会话绝不进入执行树、工作台或托盘', () => {
  const humanFork = summary(50, 'working', 1, { ownedBy: 'human', title: '人类分叉分支', doing: '人类对话' })
  const orphanWorker = summary(60, 'working', 1, { ownedBy: 'helmx', tags: ['worker'], title: '孤儿 Worker' })
  const realSub = summary(11, 'working', 1, { ownedBy: 'helmx', title: '真子代理', doing: '跑测试' })
  const conversations = [summary(1, 'idle', undefined, { ownedBy: 'human' }), humanFork, orphanWorker, realSub]

  assert.deepEqual(m.buildExecutionTree({ rootConversationId: 1, conversations, runs: [] }), [])

  const runs = [subagentRun('wf_real_11', 1, 11, 'running')]
  const tree = m.buildExecutionTree({ rootConversationId: 1, conversations, runs })
  assert.deepEqual(tree.map((n) => n.conversationId), [11])
  assert.equal(tree[0]!.kind, 'agent')

  const tray = m.buildActiveTraySummary({ rootConversationId: 1, conversations, runs })
  assert.deepEqual(tray.items.map((i) => i.conversationId), [11])

  const h = createWorkflowHostHarness({ conversationId: 1, conversations, runsByConversation: { 1: runs } })
  const ui = h.mountNode(e(WorkflowWorkbenchPanel, { conversation: conversations[0] }))
  try {
    assert.ok(ui.container.textContent!.includes('真子代理'))
    assert.equal(ui.container.textContent!.includes('人类分叉分支'), false)
    assert.equal(ui.container.textContent!.includes('孤儿 Worker'), false)
  } finally {
    ui.unmount()
  }
})

// ---------------------------------------------------------------------------
// 3. 多层递归构树、DSL 认领、外部 executionId（统一 kind=agent）、去重与环路保护
// ---------------------------------------------------------------------------

test('buildExecutionTree：任意深度递归 + 自底向上聚合 + Active-First 排序', () => {
  const conversations = [
    summary(1, 'working'),
    summary(11, 'done', 1, { updatedAt: 40 }),
    summary(21, 'working', 11, { updatedAt: 30, doing: 'bash: pnpm test' }),
    summary(31, 'blocked', 21, { updatedAt: 20, title: '确认删除文件' }),
    summary(32, 'done', 21, { updatedAt: 25 }),
  ]
  const runs = [
    subagentRun('wf_11', 1, 11, 'completed'),
    subagentRun('wf_21', 11, 21, 'running'),
    subagentRun('wf_31', 21, 31, 'running'),
    subagentRun('wf_32', 21, 32, 'completed'),
  ]
  const tree = m.buildExecutionTree({ rootConversationId: 1, conversations, runs })
  assert.equal(tree.length, 1)
  const child = tree[0]!
  assert.equal(child.kind, 'agent')
  assert.equal(child.conversationId, 11)
  assert.equal(child.status, 'done')
  assert.equal(child.aggregated.status, 'blocked')
  assert.equal(child.aggregated.total, 4)
  assert.equal(child.aggregated.done, 2)
  assert.equal(child.aggregated.running, 1)
  assert.equal(child.aggregated.blocked, 1)
  assert.deepEqual(child.children[0]!.children.map((n) => n.conversationId), [31, 32])
})

test('buildExecutionTree：DSL run 认领会话挂 run 下；外部 subagent 统一为 kind=agent 且不虚构 summary', () => {
  const conversations = [
    summary(1, 'idle'),
    summary(11, 'done', 1),
    summary(21, 'working', 11, { doing: '正在实现' }),
  ]
  const runs = [
    run({
      id: 'wf_dsl',
      kind: 'workflow',
      status: 'running',
      nodes: [
        node({ id: 'n1', kind: 'agent', status: 'running', conversationId: 11, label: '实现者' }),
        node({ id: 'n2', kind: 'action', status: 'done', label: '落盘' }),
      ],
    }),
    subagentRun('wf_21', 11, 21, 'running'),
    run({
      id: 'wf_ext',
      kind: 'subagent',
      status: 'failed',
      nodes: [node({ id: 'ext', kind: 'agent', status: 'failed', executionId: 'pane-9' })],
    }),
    run({
      id: 'wf_missing_conv',
      kind: 'subagent',
      status: 'running',
      nodes: [node({ id: 'm', kind: 'agent', status: 'running', conversationId: 77 })],
    }),
  ]
  const tree = m.buildExecutionTree({ rootConversationId: 1, conversations, runs })
  const wfNode = tree.find((n) => n.kind === 'workflow')!
  assert.equal(wfNode.run?.id, 'wf_dsl')
  assert.equal(wfNode.children.length, 2)
  const agentChild = wfNode.children.find((c) => c.conversationId === 11)!
  assert.equal(agentChild.kind, 'agent')
  assert.deepEqual(agentChild.children.map((c) => c.conversationId), [21])
  const actionChild = wfNode.children.find((c) => c.kind === 'action')!
  assert.equal(actionChild.runNode?.id, 'n2')

  const extNode = tree.find((n) => n.run?.id === 'wf_ext')!
  assert.equal(extNode.kind, 'agent', '外部 subagent 统一收口为 agent 类型')
  assert.equal(extNode.conversationId, undefined)
  assert.equal(extNode.runNode?.executionId, 'pane-9')
  assert.equal(extNode.status, 'error')

  const missingConv = tree.find((n) => n.conversationId === 77)!
  assert.equal(missingConv.summary, undefined, '绝不虚构 ConversationSummary')
  assert.equal(missingConv.status, 'working')
})

test('buildExecutionTree：重复 runId 去重与成环防御', () => {
  const conversations = [summary(1, 'idle'), summary(11, 'done', 21), summary(21, 'done', 11)]
  const dup = subagentRun('wf_loop_11', 21, 11, 'completed')
  const runs = [
    run({
      id: 'wf_x',
      kind: 'workflow',
      status: 'completed',
      nodes: [node({ id: 'n1', kind: 'agent', status: 'done', conversationId: 21 })],
    }),
    dup,
    dup,
    subagentRun('wf_loop_21', 11, 21, 'completed'),
  ]
  const tree = m.buildExecutionTree({ rootConversationId: 1, conversations, runs })
  const conv21 = tree[0]!.children[0]!
  assert.equal(conv21.conversationId, 21)
  assert.deepEqual(conv21.children.map((c) => c.conversationId), [11])
  assert.equal(conv21.children[0]!.children.length, 0, '祖先环截断')
})

// ---------------------------------------------------------------------------
// 4. resolveNodeTitle 单一来源与 buildActiveTraySummary 策略
// ---------------------------------------------------------------------------

test('resolveNodeTitle：自定义标题 > 非占位 run.name > toolLabel/node.label > prompt > 兜底（isFallback 标记防重复 #id）', () => {
  assert.deepEqual(
    m.resolveNodeTitle({ kind: 'agent', conversationId: 11, summary: summary(11, 'done', 1, { title: '修复登录超时' }) }),
    { text: '修复登录超时', isFallback: false },
  )
  // 占位标题被过滤，回退 prompt 并剥离 structured_output_contract
  assert.deepEqual(
    m.resolveNodeTitle({
      kind: 'agent',
      conversationId: 11,
      summary: summary(11, 'done', 1, { title: 'subagent #11' }),
      toolPrompt: '安装依赖\n<structured_output_contract>{"type":"object"}</structured_output_contract>',
    }),
    { text: '安装依赖', isFallback: false },
  )
  // 无任何可读名称时兜底 Subagent #11 且 isFallback=true（调用方据此省略次级 #11）
  assert.deepEqual(
    m.resolveNodeTitle({ kind: 'agent', conversationId: 11, summary: summary(11, 'done', 1, { title: '子会话 11' }) }, 'en'),
    { text: 'Subagent #11', isFallback: true },
  )
  assert.deepEqual(
    m.resolveNodeTitle({ kind: 'agent', conversationId: 11, summary: summary(11, 'done', 1, { title: '子会话 11' }) }, 'zh-CN'),
    { text: '子代理 #11', isFallback: true },
  )
  // 占位 run.name 被忽略
  assert.deepEqual(
    m.resolveNodeTitle({
      kind: 'agent',
      conversationId: 12,
      run: run({ id: 'wf_bg1', name: 'subagent:codex' }),
      runNode: node({ id: 'n1', label: '调研员' }),
    }),
    { text: '调研员', isFallback: false },
  )
})

test('buildActiveTraySummary：一级进度口径、blocked 优先定位审批子孙、settled 父不泄漏旧 doing', () => {
  // 根 → B(11) → C(21) 单链不显示 0/2
  const singleChain = m.buildActiveTraySummary({
    rootConversationId: 1,
    conversations: [summary(1, 'working'), summary(11, 'working', 1), summary(21, 'working', 11)],
    runs: [subagentRun('wf_11', 1, 11, 'running'), subagentRun('wf_21', 11, 21, 'running')],
  })
  assert.equal(singleChain.items[0]!.progress, undefined)

  // 并行 2 直接子显示 1/2，不计孙子
  const parallel = m.buildActiveTraySummary({
    rootConversationId: 1,
    conversations: [
      summary(1, 'working'),
      summary(11, 'working', 1),
      summary(21, 'done', 11),
      summary(22, 'working', 11),
      summary(31, 'working', 22),
    ],
    runs: [
      subagentRun('wf_11', 1, 11, 'running'),
      subagentRun('wf_21', 11, 21, 'completed'),
      subagentRun('wf_22', 11, 22, 'running'),
      subagentRun('wf_31', 22, 31, 'running'),
    ],
  })
  assert.deepEqual(parallel.items[0]!.progress, { done: 1, total: 2 })

  // working 父 + blocked 子：activityConversationId 指向 blocked 子
  const blockedNested = m.buildActiveTraySummary({
    rootConversationId: 1,
    conversations: [
      summary(1, 'working'),
      summary(21, 'working', 1, { doing: 'pnpm build' }),
      summary(31, 'blocked', 21, { pendingAskCount: 1, pendingAskSince: 5_000 }),
    ],
    runs: [subagentRun('wf_21', 1, 21, 'running'), subagentRun('wf_31', 21, 31, 'running')],
  })
  assert.equal(blockedNested.blockedCount, 1)
  assert.equal(blockedNested.items[0]!.isBlocked, true)
  assert.equal(blockedNested.items[0]!.activityConversationId, 31, '审批子孙优先成为活动目标')
  assert.equal(blockedNested.earliestPendingAskSince, 5_000)

  // settled 父 + running 子：不泄漏父旧 doing
  const settledParent = m.buildActiveTraySummary({
    rootConversationId: 1,
    conversations: [
      summary(1, 'idle'),
      summary(11, 'done', 1, { doing: '旧收尾文案' }),
      summary(21, 'working', 11, { doing: 'bash: pnpm build' }),
    ],
    runs: [subagentRun('wf_11', 1, 11, 'completed'), subagentRun('wf_21', 11, 21, 'running')],
  })
  assert.equal(settledParent.items[0]!.doing, undefined, '自身 settled 时不得泄漏旧 doing')
  assert.equal(settledParent.items[0]!.activityConversationId, 21)
})

test('buildActiveTraySummary：按固定 ID 升序排列不随状态/updatedAt 跳动、兜底标题去 #ID 与 startedAt 跳过 0 回退', () => {
  const rootConv = summary(1, 'working')
  const conv11 = summary(11, 'working', 1, { title: '子任务 A', updatedAt: 1_000, createdAt: 100 })
  const conv12 = summary(12, 'working', 1, { title: '子任务 B', updatedAt: 9_000, createdAt: 200 })
  const conv13 = summary(13, 'blocked', 1, { title: '子任务 C', updatedAt: 5_000, createdAt: 300, pendingAskCount: 1, pendingAskSince: 4_000 })

  const r11 = subagentRun('wf_zz11', 1, 11, 'running', { createdAt: 1_000, updatedAt: 1_000 })
  const r12 = subagentRun('wf_aa12', 1, 12, 'running', { createdAt: 2_000, updatedAt: 9_000 })
  const r13 = subagentRun('wf_mm13', 1, 13, 'running', { createdAt: 3_000, updatedAt: 5_000 })

  const ordered = m.buildActiveTraySummary({
    rootConversationId: 1,
    conversations: [rootConv, conv13, conv11, conv12],
    runs: [r13, r12, r11],
  })
  assert.deepEqual(ordered.items.map((i) => i.conversationId), [11, 12, 13], '应纯按 conversationId 升序，不因 blocked 或 updatedAt 跳动')

  // 后续 conv11 更新时间戳、conv12 转为 blocked，顺序依然固定为 [11, 12, 13]
  const afterFlip = m.buildActiveTraySummary({
    rootConversationId: 1,
    conversations: [
      rootConv,
      { ...conv11, updatedAt: 99_000 },
      { ...conv12, status: 'blocked', pendingAskCount: 1, pendingAskSince: 6_000, updatedAt: 10_000 },
      { ...conv13, status: 'working', pendingAskCount: 0, pendingAskSince: undefined, updatedAt: 12_000 },
    ],
    runs: [
      { ...r13, updatedAt: 12_000 },
      { ...r12, updatedAt: 10_000 },
      { ...r11, updatedAt: 99_000 },
    ],
  })
  assert.deepEqual(afterFlip.items.map((i) => i.conversationId), [11, 12, 13])

  // 混合工作流（createdAt: 1000）与较晚子代理（createdAt: 5000）：未认领会话前和认领 #15 后顺序不变
  const wfOlder = run({ id: 'wf_dsl_1', kind: 'workflow', name: '早启动工作流', conversationId: 1, status: 'running', createdAt: 1_000, updatedAt: 1_000, nodes: [] })
  const subUnclaimed = run({ id: 'wf_sub_15', kind: 'subagent', name: '晚启动子代理', conversationId: 1, status: 'running', createdAt: 5_000, updatedAt: 5_000, nodes: [{ id: 's0', kind: 'agent', status: 'running', startedAt: 5_000 }] })
  const beforeClaim = m.buildActiveTraySummary({
    rootConversationId: 1,
    conversations: [rootConv],
    runs: [subUnclaimed, wfOlder],
  })
  assert.deepEqual(beforeClaim.items.map((i) => i.runId), ['wf_dsl_1', 'wf_sub_15'])

  const conv15 = summary(15, 'working', 1, { title: '晚启动子代理', createdAt: 5_000 })
  const subClaimed = subagentRun('wf_sub_15', 1, 15, 'running', { createdAt: 5_000, updatedAt: 8_000 })
  const afterClaim = m.buildActiveTraySummary({
    rootConversationId: 1,
    conversations: [rootConv, conv15],
    runs: [subClaimed, wfOlder],
  })
  assert.deepEqual(afterClaim.items.map((i) => i.runId), ['wf_dsl_1', 'wf_sub_15'], '拿到 conversationId 后相对工作流不跳位')

  // 兜底标题不暴露 #ID，且 run.createdAt=0 跳过 0 正确回退到 node.startedAt / summary.runStartedAt / summary.createdAt
  const convNoTitle = summary(21, 'working', 1, { title: '子会话 21', createdAt: 12_000 })
  const zeroCreatedRun = run({
    id: 'wf_zero_21',
    kind: 'subagent',
    name: 'subagent',
    conversationId: 1,
    status: 'running',
    createdAt: 0,
    updatedAt: 12_500,
    nodes: [node({ id: 's0', kind: 'agent', status: 'running', conversationId: 21, startedAt: 11_500 })],
  })
  const fallbackZh = m.buildActiveTraySummary(
    { rootConversationId: 1, conversations: [rootConv, convNoTitle], runs: [zeroCreatedRun] },
    'zh-CN',
  )
  assert.equal(fallbackZh.items[0]!.title, '子代理', '兜底标题不得暴露 #21')
  assert.equal(fallbackZh.items[0]!.startedAt, 11_500, 'createdAt=0 时应跳过 0 并回退到 node.startedAt')

  const fallbackEn = m.buildActiveTraySummary(
    {
      rootConversationId: 1,
      conversations: [rootConv, summary(22, 'working', 1, { title: 'subagent #22', runStartedAt: 13_000, createdAt: 12_800 })],
      runs: [
        run({
          id: 'wf_zero_22',
          kind: 'subagent',
          name: 'subagent',
          conversationId: 1,
          status: 'running',
          createdAt: 0,
          updatedAt: 13_500,
          nodes: [node({ id: 's0', kind: 'agent', status: 'running', conversationId: 22 })],
        }),
      ],
    },
    'en',
  )
  assert.equal(fallbackEn.items[0]!.title, 'Subagent')
  assert.equal(fallbackEn.items[0]!.startedAt, 13_000, 'node.startedAt 缺失时应回退到 summary.runStartedAt')
})

test('统一列表排序规则：活跃置顶（blocked > working），其余已结束按时间倒序（failed 不插队于更新的 completed）', () => {
  assert.equal(m.isActiveExecutionStatus('blocked'), true)
  assert.equal(m.isActiveExecutionStatus('working'), true)
  assert.equal(m.isActiveExecutionStatus('error'), false)
  assert.equal(m.isActiveExecutionStatus('aborted'), false)
  assert.equal(m.isActiveExecutionStatus('pending'), false)
  assert.equal(m.isActiveExecutionStatus('done'), false)

  assert.equal(m.executionListSortBucket('blocked'), 0)
  assert.equal(m.executionListSortBucket('working'), 1)
  assert.equal(m.executionListSortBucket('error'), 2)
  assert.equal(m.executionListSortBucket('aborted'), 2)
  assert.equal(m.executionListSortBucket('pending'), 2)
  assert.equal(m.executionListSortBucket('done'), 2)

  const rootConv = summary(1, 'idle')
  const blockedChild = summary(11, 'blocked', 1, { pendingAskCount: 1, updatedAt: 50 })
  const workingChild = summary(12, 'working', 1, { updatedAt: 90 })
  const conversationsById = new Map([
    [1, rootConv],
    [11, blockedChild],
    [12, workingChild],
  ])

  const rBlocked = run({
    id: 'wf_blocked',
    kind: 'workflow',
    status: 'running',
    createdAt: 10,
    updatedAt: 50,
    nodes: [node({ id: 'n1', status: 'running', conversationId: 11 })],
  })
  const rWorking = run({
    id: 'wf_working',
    kind: 'workflow',
    status: 'running',
    createdAt: 20,
    updatedAt: 90,
    nodes: [node({ id: 'n1', status: 'running', conversationId: 12 })],
  })
  const rNewDone = run({
    id: 'wf_done_new',
    kind: 'workflow',
    status: 'completed',
    createdAt: 400,
    updatedAt: 500,
    nodes: [node({ id: 'n1', status: 'done' })],
  })
  const rOldFailed = run({
    id: 'wf_failed_old',
    kind: 'workflow',
    status: 'failed',
    createdAt: 300,
    updatedAt: 400,
    nodes: [node({ id: 'n1', status: 'failed' })],
  })
  const rOldestAborted = run({
    id: 'wf_aborted_oldest',
    kind: 'workflow',
    status: 'aborted',
    createdAt: 200,
    updatedAt: 300,
    nodes: [node({ id: 'n1', status: 'aborted' })],
  })

  const sortedRuns = m.sortWorkflowRunsForDisplay(
    [rOldFailed, rOldestAborted, rWorking, rNewDone, rBlocked],
    conversationsById,
  )
  assert.deepEqual(
    sortedRuns.map((r) => r.id),
    ['wf_blocked', 'wf_working', 'wf_done_new', 'wf_failed_old', 'wf_aborted_oldest'],
    '运行列表：blocked > working > 已结束纯按时间倒序（旧 failed 不得压过新 completed）',
  )

  const tree = m.buildExecutionTree({
    rootConversationId: 1,
    conversations: [rootConv, blockedChild, workingChild],
    runs: [rOldFailed, rOldestAborted, rWorking, rNewDone, rBlocked],
  })
  assert.deepEqual(
    tree.map((n) => n.run?.id),
    ['wf_blocked', 'wf_working', 'wf_done_new', 'wf_failed_old', 'wf_aborted_oldest'],
    'buildExecutionTree 顶层：blocked > working 分桶与已结束 updatedAt 倒序，与列表排序结果一致',
  )
})

// ---------------------------------------------------------------------------
// 5. 活跃项稳定排序：创建锚点取代 updatedAt（工作台处理中子代理不再跳动）
// ---------------------------------------------------------------------------

test('buildExecutionTree：working 同桶按创建锚点旧→新且 updatedAt 推进不改位；blocked > working；已结束仍按 updatedAt 倒序', () => {
  const rootConv = summary(1, 'working')
  // 三个 working 子会话：会话 createdAt 为锚点，旧→新应为 11 < 12 < 13
  const conv11 = summary(11, 'working', 1, { createdAt: 100, updatedAt: 1_000 })
  const conv12 = summary(12, 'working', 1, { createdAt: 200, updatedAt: 900 })
  const conv13 = summary(13, 'working', 1, { createdAt: 300, updatedAt: 800 })
  // 无 conversationId 的节点锚定 run.createdAt：未认领 subagent run（150）与 DSL run（250）按创建时间插入
  const wfDsl = run({
    id: 'wf_dsl',
    kind: 'workflow',
    name: '并行工作流',
    status: 'running',
    createdAt: 250,
    updatedAt: 700,
    nodes: [node({ id: 'a1', kind: 'action', status: 'running', label: '执行中动作' })],
  })
  const unclaimed = run({
    id: 'wf_unclaimed',
    kind: 'subagent',
    name: '未认领子代理',
    status: 'running',
    createdAt: 150,
    updatedAt: 600,
    nodes: [node({ id: 'u1', kind: 'agent', status: 'running', startedAt: 150 })],
  })
  const r11 = subagentRun('wf_sub_11', 1, 11, 'running', { createdAt: 90, updatedAt: 1_000 })
  const r12 = subagentRun('wf_sub_12', 1, 12, 'running', { createdAt: 190, updatedAt: 900 })
  const r13 = subagentRun('wf_sub_13', 1, 13, 'running', { createdAt: 290, updatedAt: 800 })
  const keyOf = (n: { conversationId?: number; run?: { id: string } }): number | string => n.conversationId ?? n.run!.id
  const expectedWorking = [11, 'wf_unclaimed', 12, 'wf_dsl', 13]

  const before = m.buildExecutionTree({
    rootConversationId: 1,
    conversations: [rootConv, conv13, conv11, conv12],
    runs: [r13, wfDsl, r11, unclaimed, r12],
  })
  assert.deepEqual(
    before.map(keyOf),
    expectedWorking,
    'working 同桶：按创建锚点旧→新，有会话节点取 summary.createdAt，无会话节点取 run.createdAt',
  )

  // 最老的 11 与中间的 12 持续推进 updatedAt（会话与 run 一并刷新），顺序不得变化
  const afterBump = m.buildExecutionTree({
    rootConversationId: 1,
    conversations: [
      rootConv,
      { ...conv11, updatedAt: 99_000 },
      { ...conv12, updatedAt: 88_000 },
      { ...conv13, updatedAt: 800 },
    ],
    runs: [
      { ...r11, updatedAt: 99_000 },
      { ...r12, updatedAt: 88_000 },
      r13,
      { ...unclaimed, updatedAt: 77_000 },
      { ...wfDsl, updatedAt: 66_000 },
    ],
  })
  assert.deepEqual(afterBump.map(keyOf), expectedWorking, 'updatedAt 推进不得让活跃项跳位')

  // 12 转 blocked：进入更高桶置顶，其余 working 相对顺序不变
  const afterBlocked = m.buildExecutionTree({
    rootConversationId: 1,
    conversations: [
      rootConv,
      { ...conv11, updatedAt: 99_000 },
      { ...conv12, status: 'blocked', pendingAskCount: 1, updatedAt: 88_000 },
      conv13,
    ],
    runs: [{ ...r11, updatedAt: 99_000 }, r12, r13, unclaimed, wfDsl],
  })
  assert.deepEqual(afterBlocked.map(keyOf), [12, 11, 'wf_unclaimed', 'wf_dsl', 13], 'blocked > working 分桶保留')

  // 已结束项仍按 updatedAt 倒序：14 更新后反超 15，且始终排在活跃项之后
  const conv14 = summary(14, 'done', 1, { createdAt: 1, updatedAt: 10 })
  const conv15 = summary(15, 'done', 1, { createdAt: 2, updatedAt: 20 })
  const r14 = subagentRun('wf_sub_14', 1, 14, 'completed', { createdAt: 1, updatedAt: 10 })
  const r15 = subagentRun('wf_sub_15', 1, 15, 'completed', { createdAt: 2, updatedAt: 20 })
  const settledBefore = m.buildExecutionTree({
    rootConversationId: 1,
    conversations: [rootConv, conv11, conv14, conv15],
    runs: [r11, r14, r15],
  })
  assert.deepEqual(settledBefore.map(keyOf), [11, 15, 14])
  const settledAfter = m.buildExecutionTree({
    rootConversationId: 1,
    conversations: [rootConv, conv11, { ...conv14, updatedAt: 50 }, conv15],
    runs: [r11, { ...r14, updatedAt: 50 }, r15],
  })
  assert.deepEqual(settledAfter.map(keyOf), [11, 14, 15], '已结束项继续按 updatedAt 倒序')
})

test('buildExecutionTree：相同创建锚点的 tie-break 为传递全序（conversation-backed 先于 run-only → conversationId 升序 → run.id 升序）', () => {
  const rootConv = summary(1, 'working')
  const keyOf = (n: { conversationId?: number; run?: { id: string } }): number | string => n.conversationId ?? n.run!.id
  const build = (runs: WorkflowRunSummary[], conversations: ConversationSummary[]) =>
    m.buildExecutionTree({ rootConversationId: 1, conversations: [rootConv, ...conversations], runs }).map(keyOf)

  // 同毫秒创建锚点 500：两个会话按 conversationId 数值升序，不随 updatedAt 大小翻转
  const conv16 = summary(16, 'working', 1, { createdAt: 500, updatedAt: 9_000 })
  const conv17 = summary(17, 'working', 1, { createdAt: 500, updatedAt: 1 })
  const r16 = subagentRun('wf_sub_zz16', 1, 16, 'running', { createdAt: 500, updatedAt: 9_000 })
  const r17 = subagentRun('wf_sub_aa17', 1, 17, 'running', { createdAt: 500, updatedAt: 1 })
  assert.deepEqual(build([r16, r17], [conv17, conv16]), [16, 17], '锚点相同时 conversationId 升序，不受 run.id / updatedAt 影响')
  assert.deepEqual(build([r17, r16], [conv16, conv17]), [16, 17], '输入顺序打乱后结果一致')

  // 混合类型同锚点 700：会话节点先于 run-only 节点，run-only 再按 run.id 升序（与更新时间无关）
  const conv18 = summary(18, 'working', 1, { createdAt: 700, updatedAt: 1 })
  const r18 = subagentRun('wf_sub_18', 1, 18, 'running', { createdAt: 700, updatedAt: 1 })
  const dslSame = run({
    id: 'wf_dsl_same',
    kind: 'workflow',
    name: '同刻工作流',
    status: 'running',
    createdAt: 700,
    updatedAt: 10,
    nodes: [node({ id: 'a1', kind: 'action', status: 'running', label: '执行中动作' })],
  })
  const unclaimedSame = run({
    id: 'wf_unclaimed_same',
    kind: 'subagent',
    name: '同刻未认领子代理',
    status: 'running',
    createdAt: 700,
    updatedAt: 50_000,
    nodes: [node({ id: 'u1', kind: 'agent', status: 'running', startedAt: 700 })],
  })
  assert.deepEqual(
    build([unclaimedSame, r18, dslSame], [conv18]),
    [18, 'wf_dsl_same', 'wf_unclaimed_same'],
    '同锚点：conversation-backed 先于 run-only，run-only 按 run.id 升序，updatedAt 再大也不插队',
  )
  assert.deepEqual(
    build([dslSame, unclaimedSame, r18], [conv18]),
    [18, 'wf_dsl_same', 'wf_unclaimed_same'],
    '任意输入排列结果一致（传递全序）',
  )

  // 已结束项 updatedAt 相同时复用同一套稳定 tie-break
  const conv19 = summary(19, 'done', 1, { createdAt: 500, updatedAt: 42 })
  const conv20 = summary(20, 'done', 1, { createdAt: 500, updatedAt: 42 })
  const r19 = subagentRun('wf_sub_19', 1, 19, 'completed', { createdAt: 500, updatedAt: 42 })
  const r20 = subagentRun('wf_sub_20', 1, 20, 'completed', { createdAt: 500, updatedAt: 42 })
  assert.deepEqual(build([r20, r19], [conv20, conv19]), [19, 20], '已结束同 updatedAt 时按 conversationId 升序兜底')
})

test('sortWorkflowRunsForDisplay：活跃 run 按 createdAt 倒序（新启动在前）且不受 updatedAt 影响；已结束按 updatedAt 倒序', () => {
  const rOlder = run({ id: 'wf_active_old', status: 'running', createdAt: 100, updatedAt: 5_000 })
  const rMiddle = run({ id: 'wf_active_mid', status: 'running', createdAt: 200, updatedAt: 3_000 })
  const rNewer = run({ id: 'wf_active_new', status: 'running', createdAt: 300, updatedAt: 400 })
  const rDone = run({ id: 'wf_done', status: 'completed', createdAt: 50, updatedAt: 6_000 })
  const rFailed = run({ id: 'wf_failed', status: 'failed', createdAt: 40, updatedAt: 2_000 })

  const sorted = m.sortWorkflowRunsForDisplay([rOlder, rDone, rNewer, rFailed, rMiddle])
  assert.deepEqual(
    sorted.map((r) => r.id),
    ['wf_active_new', 'wf_active_mid', 'wf_active_old', 'wf_done', 'wf_failed'],
    'Runs 列表：working 按 createdAt 倒序，新启动在前；已结束按 updatedAt 倒序',
  )

  // 最老活跃 run 的 updatedAt 推进到最大：顺序不变
  const bumped = m.sortWorkflowRunsForDisplay([
    { ...rOlder, updatedAt: 99_000 },
    rDone,
    rNewer,
    rFailed,
    { ...rMiddle, updatedAt: 98_000 },
  ])
  assert.deepEqual(
    bumped.map((r) => r.id),
    ['wf_active_new', 'wf_active_mid', 'wf_active_old', 'wf_done', 'wf_failed'],
    'updatedAt 推进不得改变活跃 run 顺序',
  )

  // 已结束项 updatedAt 推进后反超
  const settledBumped = m.sortWorkflowRunsForDisplay([rOlder, rDone, rNewer, { ...rFailed, updatedAt: 9_000 }, rMiddle])
  assert.deepEqual(settledBumped.map((r) => r.id), ['wf_active_new', 'wf_active_mid', 'wf_active_old', 'wf_failed', 'wf_done'], '已结束项继续按 updatedAt 倒序')

  // blocked（子会话待审批）压过所有 working，与 createdAt 新旧无关
  const convBlocked = summary(11, 'blocked', 1, { pendingAskCount: 1 })
  const rBlockedOldest = run({
    id: 'wf_blocked_oldest',
    status: 'running',
    createdAt: 10,
    updatedAt: 10,
    nodes: [node({ id: 'b1', status: 'running', conversationId: 11 })],
  })
  const withBlocked = m.sortWorkflowRunsForDisplay([rNewer, rBlockedOldest, rMiddle], new Map([[11, convBlocked]]))
  assert.deepEqual(withBlocked.map((r) => r.id), ['wf_blocked_oldest', 'wf_active_new', 'wf_active_mid'], 'blocked > working 分桶保留')
})

test('SP-6b: consolidated workflow/client/models.ts exposes unified status, phase, timing, and tray projections', async () => {
  const models = await import('../src/workflow/client/models.ts')
  assert.equal(typeof models.resolveRunDisplayStatus, 'function')
  assert.equal(typeof models.buildActiveTraySummary, 'function')
  assert.equal(typeof models.resolveRunElapsedMs, 'function')
  assert.equal(typeof models.buildWorkflowPhaseSections, 'function')
})
