/**
 * builtin:workflow 插件 client 交互测试（真实编译产物 + 共享宿主 SDK + DOM 事件）：
 * - SubagentToolView / WorkflowToolView 点击导航抽屉或工作台；无导航目标（引擎未建出 run）时行不可点，
 *   折叠入口由宿主行首 chevron 提供；
 * - WorkflowWorkbenchPanel 顶栏状态（loading / error / empty）与「恢复失败 (N)」批量续跑（防连点 + skipped + 非法返回报错）；
 * - ExecutionNodeRow 主体 button 打开抽屉、同级动作区 Abort / Resume / View changes 无嵌套交互不冒泡；
 *   节点 meta 行的托管 spawn 分支只显示短号（悬停提示 / 展开详情保留全名），手工分支保持全名；
 *   窄屏堆叠卡的会话号（.wf-trace-id）不单独占行；
 * - 单卡 Resume 防连点、传 { resumeFromRunId, conversationId } 且 resumedByRunId 接管后隐藏。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import type { WorkflowRunSummary } from '../src/contracts.js'
import {
  React,
  act,
  createWorkflowHostHarness,
  importChangesClientModule,
  importWorkflowClientModule,
  importWorkflowSurfaces,
  makeConvSummary,
  mountSharedPluginNamespaces,
  setWorkflowClientStub,
  type WorktreeSlotComponents,
} from './helpers/workflow-client-harness.js'

const e = React.createElement

mountSharedPluginNamespaces({ realHooks: true })
const mod = await importWorkflowSurfaces(['index.tsx', 'workbench.tsx'], undefined, { realHooks: true })
const SubagentToolView = mod['SubagentToolView'] as React.ComponentType<Record<string, unknown>>
const WorkflowToolView = mod['WorkflowToolView'] as React.ComponentType<Record<string, unknown>>
const WorkflowWorkbenchPanel = mod['WorkflowWorkbenchPanel'] as React.ComponentType<Record<string, unknown>>
const changesSlotsMod = await importChangesClientModule('slots.tsx', undefined, { realHooks: true, scope: 'interactions-chg' })
const worktreeSlots: WorktreeSlotComponents = {
  WorktreeInspectSlot: changesSlotsMod['WorkflowWorktreeInspectSlot'] as React.ComponentType<Record<string, unknown>>,
  WorktreeTraceInspectSlot: changesSlotsMod['WorktreeTraceInspectSlot'] as React.ComponentType<Record<string, unknown>>,
}

function buttonByText(scope: ParentNode, text: string): HTMLButtonElement {
  const buttons = [...scope.querySelectorAll('button')] as HTMLButtonElement[]
  const found = buttons.find(
    (b) => (b.textContent ?? '').includes(text) || (b.getAttribute('aria-label') ?? '').includes(text),
  )
  assert.ok(
    found !== undefined,
    `应存在含「${text}」的按钮（实得：${buttons.map((b) => b.textContent || b.getAttribute('aria-label') || '').join(' | ')}）`,
  )
  return found
}

test('时间线行与工作台节点主按钮点击触发 openConversationDrawer，动作按钮为同级 sibling 不冒泡', { timeout: 60_000 }, async () => {
  const parent = makeConvSummary(1)
  const child11 = makeConvSummary(11, { parentConversationId: 1, parentToolCallId: 'call-bg', status: 'working', doing: '正在跑测试' })
  const bgRun: WorkflowRunSummary = {
    id: 'wf_bg',
    name: '后台任务',
    conversationId: 1,
    kind: 'subagent',
    status: 'running',
    createdAt: 1,
    updatedAt: 2,
    parentToolCallId: 'call-bg',
    nodes: [{ id: 'n', kind: 'agent', status: 'running', conversationId: 11, worktree: { path: '/wt/x', branch: 'helmx/x' } }],
  }
  const h = createWorkflowHostHarness({
    conversationId: 1,
    conversations: [parent, child11],
    runsByConversation: { 1: [bgRun] },
    worktreeSlots,
    locale: 'en',
  })

  // 1. SubagentToolView 点击打开抽屉
  const toolUi = h.mountNode(
    e(SubagentToolView, {
      callId: 'call-bg',
      toolName: 'subagent',
      input: { prompt: '去修构建' },
      status: 'running',
      conversationId: 1,
    }),
  )
  try {
    const row = toolUi.container.querySelector('button.helmx-timeline-row-body') as HTMLButtonElement | null
    assert.ok(row !== null)
    act(() => row.click())
    assert.deepEqual(h.log.drawers, [11])
    assert.deepEqual(h.log.screens, [])
  } finally {
    toolUi.unmount()
  }

  // 2. WorkflowWorkbenchPanel 内 ExecutionNodeRow（统一 ExecutionCard）：主按钮打开抽屉、头部零误触 Abort、同级只读 file-diff 不触发抽屉
  h.log.drawers.length = 0
  const wbUi = h.mountNode(e(WorkflowWorkbenchPanel, { conversation: parent }))
  try {
    const mainBtn = wbUi.container.querySelector('button.helmx-exec-card-main') as HTMLButtonElement | null
    assert.ok(mainBtn !== null)
    assert.equal(mainBtn.querySelectorAll('button').length, 0, '主导航按钮内严禁嵌套交互元素')
    act(() => mainBtn.click())
    assert.deepEqual(h.log.drawers, [11])

    h.log.drawers.length = 0
    assert.ok(
      wbUi.container.querySelector('.helmx-exec-card-actions .btn-danger') === null,
      '原生运行中子代理头部绝不挂载中止按钮（防移动端误触，停止留在详情会话抽屉内）',
    )
    const inspectBtn = buttonByText(wbUi.container, 'View changes')
    assert.ok(inspectBtn.classList.contains('chg-compact-slot-btn'))
    await act(async () => { inspectBtn.click() })
    assert.deepEqual(h.log.workbenchTabs, ['plugin:builtin:changes/changes'])
    assert.deepEqual(h.log.workbenchParams, [{ wt: 'local:/wt/x' }])
    assert.deepEqual(h.log.splitScreens, [])
    assert.deepEqual(h.log.drawers, [], '动作按钮点击绝不触发打开抽屉')
  } finally {
    wbUi.unmount()
  }
})

test('WorkflowToolView 点击定位工作台 runId；外部子代理点击定位工作台不虚构原生子会话', { timeout: 60_000 }, () => {
  const parent = makeConvSummary(1)
  const wfRun: WorkflowRunSummary = {
    id: 'wf_nodes',
    name: '节点工作流',
    conversationId: 1,
    kind: 'workflow',
    status: 'completed',
    createdAt: 1,
    updatedAt: 2,
    parentToolCallId: 'wf_call',
    nodes: [{ id: 'n1', kind: 'action', status: 'done', label: '落盘报告', output: 'ok' }],
  }
  const extRun: WorkflowRunSummary = {
    id: 'wf_ext',
    name: '外部任务',
    conversationId: 1,
    kind: 'subagent',
    status: 'completed',
    createdAt: 1,
    updatedAt: 2,
    parentToolCallId: 'ext_call',
    nodes: [{ id: 'e1', kind: 'agent', status: 'done', executionId: 'pane-42' }],
  }
  const h = createWorkflowHostHarness({
    conversationId: 1,
    conversations: [parent],
    runsByConversation: { 1: [wfRun, extRun] },
    locale: 'en',
  })

  const wfUi = h.mountNode(e(WorkflowToolView, { callId: 'wf_call', toolName: 'SubagentWorkflow', input: { script: 'x' }, status: 'done', conversationId: 1 }))
  try {
    act(() => { (wfUi.container.querySelector('button.helmx-timeline-row-body') as HTMLElement).click() })
    assert.equal(h.log.workbenchTabs.at(-1), 'plugin:builtin:workflow/tasks')
    assert.deepEqual(h.log.workbenchParams.at(-1), { runId: 'wf_nodes' })
  } finally {
    wfUi.unmount()
  }

  // 引擎尚未建出关联 run：行主体是非交互 div，不在行内伪造 ToolCallDetails 展开块，点击不跳转
  const missingUi = h.mountNode(e(WorkflowToolView, { callId: 'wf_missing', toolName: 'SubagentWorkflow', input: { script: 'y' }, status: 'error', result: 'Invalid nodeId parameter', conversationId: 1 }))
  try {
    assert.ok(missingUi.container.querySelector('.helmx-timeline-row button') === null, '无 run 且未提供 disclosure 时整行不含可点按钮')
    const staticBody = missingUi.container.querySelector<HTMLElement>('.helmx-timeline-row-body')
    assert.ok(staticBody !== null && staticBody.tagName === 'DIV', '行主体为非交互 div')
    assert.equal(staticBody!.getAttribute('aria-expanded'), null)
    const tabsBefore = h.log.workbenchTabs.length
    act(() => staticBody!.click())
    assert.equal(h.log.workbenchTabs.length, tabsBefore, '点击静态行不打开工作台')
    assert.ok(missingUi.container.querySelector('details') === null, '不内嵌调用详情')
    assert.ok(missingUi.container.textContent?.includes('Invalid nodeId parameter'), '错误首行仍在摘要中如实展示')
  } finally {
    missingUi.unmount()
  }

  const extUi = h.mountNode(
    e(SubagentToolView, {
      callId: 'ext_call',
      toolName: 'subagent',
      input: { prompt: '外部任务' },
      status: 'done',
      presentationMeta: { ok: true, execution: { executionId: 'pane-42' } },
      conversationId: 1,
    }),
  )
  try {
    act(() => { (extUi.container.querySelector('button.helmx-timeline-row-body') as HTMLElement).click() })
    assert.deepEqual(h.log.drawers, [])
    assert.deepEqual(h.log.workbenchParams.at(-1), { runId: 'wf_ext' })
  } finally {
    extUi.unmount()
  }
})

test('单卡后台子代理 Resume：派发 run({ resumeFromRunId, conversationId })、防连点、resumedByRunId 接管后隐藏', { timeout: 60_000 }, async () => {
  const parent = makeConvSummary(1)
  const child11 = makeConvSummary(11, { parentConversationId: 1, status: 'error' })
  const failedSub: WorkflowRunSummary = {
    id: 'wf_sub_fail',
    name: '子代理任务',
    conversationId: 1,
    kind: 'subagent',
    status: 'failed',
    resumable: true,
    error: '上游网关超时',
    createdAt: 1,
    updatedAt: 2,
    nodes: [{ id: 's0', kind: 'agent', status: 'failed', conversationId: 11 }],
  }
  let resolveRun: ((val: unknown) => void) | undefined
  const h = createWorkflowHostHarness({
    conversationId: 1,
    conversations: [parent, child11],
    runsByConversation: { 1: [failedSub] },
    locale: 'en',
    onAction: (_plugin, actionId) => {
      if (actionId === 'run') {
        return new Promise((resolve) => { resolveRun = resolve })
      }
      return undefined
    },
  })
  const ui = h.mountNode(e(WorkflowWorkbenchPanel, { conversation: parent }))
  try {
    const resumeBtn = [...ui.container.querySelectorAll('.helmx-exec-card-actions button')].find((b) =>
      (b.getAttribute('aria-label') ?? b.textContent ?? '').includes('Resume'),
    ) as HTMLButtonElement | undefined
    assert.ok(resumeBtn !== undefined)
    await act(async () => {
      resumeBtn.click()
      resumeBtn.click()
    })
    assert.deepEqual(
      h.log.actions.map((a) => [a.actionId, a.input]),
      [['run', { resumeFromRunId: 'wf_sub_fail', conversationId: 1 }]],
    )
    assert.equal(resumeBtn.disabled, true)
    assert.ok(resumeBtn.querySelector('svg.spin-slow') !== null)
    assert.deepEqual(h.log.drawers, [])

    await act(async () => { resolveRun?.({ run: { id: 'wf_sub_resumed' } }) })
    assert.equal(resumeBtn.disabled, false)
    assert.ok(h.log.notices.some((n) => n.message.includes('Resume initiated')))

    h.setRuns(1, [{ ...failedSub, resumedByRunId: 'wf_sub_resumed' }])
    assert.equal(
      [...ui.container.querySelectorAll('.helmx-exec-card-actions button')].some((b) =>
        (b.getAttribute('aria-label') ?? b.textContent ?? '').includes('Resume'),
      ),
      false,
      'resumedByRunId 已接管后隐藏恢复按钮',
    )
  } finally {
    ui.unmount()
  }
})

test('工作台顶栏「Resume failed (N)」显隐、防连点、skipped 提示与非法响应体报错', { timeout: 60_000 }, async () => {
  const parent = makeConvSummary(1)
  const runs: WorkflowRunSummary[] = [
    { id: 'wf_f1', name: '流 1', conversationId: 1, kind: 'workflow', status: 'failed', resumable: true, createdAt: 1, updatedAt: 2, nodes: [{ id: 'a', kind: 'agent', status: 'failed' }] },
    { id: 'wf_f2', name: '子 2', conversationId: 1, kind: 'subagent', status: 'failed', resumable: true, createdAt: 3, updatedAt: 4, nodes: [{ id: 's', kind: 'agent', status: 'failed', conversationId: 11 }] },
    { id: 'wf_no', name: '不可恢复', conversationId: 1, kind: 'workflow', status: 'failed', resumable: false, createdAt: 5, updatedAt: 6, nodes: [] },
    { id: 'wf_other', name: '子会话失败', conversationId: 11, kind: 'workflow', status: 'failed', resumable: true, createdAt: 7, updatedAt: 8, nodes: [] },
  ]
  let resolveBatch: ((v: unknown) => void) | undefined
  const h = createWorkflowHostHarness({
    conversationId: 1,
    conversations: [parent, makeConvSummary(11, { parentConversationId: 1, status: 'error' })],
    runsByConversation: { 1: runs },
    locale: 'en',
    onAction: (_plugin, actionId) => {
      if (actionId === 'resume_failed') {
        return new Promise((resolve) => { resolveBatch = resolve })
      }
      return undefined
    },
  })
  const ui = h.mountNode(e(WorkflowWorkbenchPanel, { conversation: parent }))
  try {
    const batchBtn = buttonByText(ui.container, 'Resume failed (2)')
    await act(async () => {
      batchBtn.click()
      batchBtn.click()
    })
    assert.deepEqual(
      h.log.actions.map((a) => [a.actionId, a.input]),
      [['resume_failed', { conversationId: 1 }]],
    )
    assert.equal(batchBtn.disabled, true)

    await act(async () => {
      resolveBatch?.({
        resumed: [{ id: 'wf_r1' }, { id: 'wf_r2' }],
        skipped: [{ runId: 'wf_no', reason: 'workflow_action_uncertain' }],
      })
    })
    assert.ok(h.log.notices.some((n) => n.message.includes('Resumed 2') && n.message.includes('skipped 1')))

    // 非法返回结构触发 error 通知
    await act(async () => { batchBtn.click() })
    await act(async () => { resolveBatch?.({ unexpected: true }) })
    assert.equal(h.log.notices.at(-1)?.tone, 'error')

    // 全部接管后按钮隐藏
    h.setRuns(1, runs.map((r) => ({ ...r, resumedByRunId: 'wf_done' })))
    assert.equal(
      [...ui.container.querySelectorAll('button')].some((b) => (b.textContent ?? '').includes('Resume failed')),
      false,
    )
  } finally {
    ui.unmount()
  }
})

test('WorkflowWorkbenchPanel 呈现 runsStatus loading 与 error 状态（不伪装成无任务空态）', { timeout: 60_000 }, async () => {
  const stubMod = await importWorkflowClientModule('workbench.tsx', undefined, { realHooks: false, scope: 'status-states' })
  const StubPanel = stubMod['WorkflowWorkbenchPanel'] as React.ComponentType<Record<string, unknown>>
  const parent = makeConvSummary(1)

  setWorkflowClientStub({ docValue: undefined, docStatus: 'loading', conversations: [parent] })
  const hLoad = createWorkflowHostHarness({ conversationId: 1, conversations: [parent], locale: 'en' })
  const uiLoad = hLoad.mountNode(e(StubPanel, { conversation: parent }))
  try {
    assert.match(uiLoad.container.textContent!, /Loading/)
  } finally {
    uiLoad.unmount()
  }

  setWorkflowClientStub({ docValue: undefined, docStatus: 'error', conversations: [parent] })
  const hErr = createWorkflowHostHarness({ conversationId: 1, conversations: [parent], locale: 'en' })
  const uiErr = hErr.mountNode(e(StubPanel, { conversation: parent }))
  try {
    assert.match(uiErr.container.textContent!, /Failed to sync task state/)
    assert.ok(buttonByText(uiErr.container, 'Retry') !== undefined)
  } finally {
    uiErr.unmount()
  }
})

test('时间线与工作台防撑爆契约：helmx/spawn-* 收为紧凑图标徽章、无重复展开按钮、次要元信息独立分行为 .wf-node-meta', { timeout: 60_000 }, () => {
  const parent = makeConvSummary(1)
  const childManaged = makeConvSummary(502, {
    parentConversationId: 1,
    parentToolCallId: 'call-managed',
    profileId: 'code2',
    status: 'working',
    title: '大纲高亮精确到标题节',
  })
  const childCustom = makeConvSummary(503, {
    parentConversationId: 1,
    parentToolCallId: 'call-custom',
    profileId: 'reviewer',
    status: 'idle',
    title: '语义分支任务',
  })
  const managedRun: WorkflowRunSummary = {
    id: 'wf_managed',
    name: '大纲高亮精确到标题节',
    conversationId: 1,
    kind: 'subagent',
    status: 'running',
    createdAt: 1,
    updatedAt: 2,
    parentToolCallId: 'call-managed',
    nodes: [
      {
        id: 'n1',
        kind: 'agent',
        status: 'running',
        conversationId: 502,
        cached: true,
        attempt: 2,
        gateCommand: 'pnpm test',
        gate: { ok: true, exitCode: 0, output: '' },
        model: 'openai/glm-5',
        tokens: 2400,
        worktree: { path: '/repo/.helmx-worktrees/ef72f001', branch: 'helmx/spawn-ef72f001' },
      },
    ],
  }
  const customRun: WorkflowRunSummary = {
    id: 'wf_custom',
    name: '语义分支任务',
    conversationId: 1,
    kind: 'subagent',
    status: 'completed',
    createdAt: 3,
    updatedAt: 4,
    parentToolCallId: 'call-custom',
    nodes: [
      {
        id: 'n2',
        kind: 'agent',
        status: 'done',
        conversationId: 503,
        worktree: { path: '/repo/.helmx-worktrees/oauth', branch: 'feat/oauth-flow' },
      },
    ],
  }
  const wfRun: WorkflowRunSummary = {
    id: 'wf_multi',
    name: '并行验收流',
    conversationId: 1,
    kind: 'workflow',
    status: 'completed',
    createdAt: 5,
    updatedAt: 6,
    parentToolCallId: 'call-wf',
    nodes: [{ id: 's1', kind: 'action', status: 'done', label: 'build' }],
  }

  const h = createWorkflowHostHarness({
    conversationId: 1,
    conversations: [parent, childManaged, childCustom],
    runsByConversation: { 1: [managedRun, customRun, wfRun] },
    worktreeSlots,
    locale: 'en',
  })

  // 1. SubagentToolView（托管 helmx/spawn-* 分支）：行内不裸露哈希分支名、tooltip 保留完整信息、右侧无重复展开按钮
  const managedToolUi = h.mountNode(
    e(SubagentToolView, {
      callId: 'call-managed',
      toolName: 'subagent',
      input: { prompt: '大纲高亮精确到标题节' },
      status: 'running',
      conversationId: 1,
    }),
  )
  try {
    const wtBadge = managedToolUi.container.querySelector('.wf-wt-badge')
    assert.ok(wtBadge !== null && wtBadge.classList.contains('wf-wt-badge-compact'), 'helmx/spawn-* 应渲染紧凑图标徽章')
    assert.equal(wtBadge.textContent?.trim(), '', '托管生成分支名不得占据单行正文宽度')
    assert.match(wtBadge.getAttribute('title') ?? '', /helmx\/spawn-ef72f001/, '悬停提示须保留完整分支名')
    assert.match(wtBadge.getAttribute('title') ?? '', /\/repo\/\.helmx-worktrees\/ef72f001/, '悬停提示须保留路径')
    const injectedActions = managedToolUi.container.querySelectorAll('.helmx-timeline-row-actions button')
    assert.equal(injectedActions.length, 1, 'replaceRow=true 可导航行右侧只挂载注入的检视按钮，不重复挂载展开按钮')
    assert.ok(
      injectedActions[0]?.closest('.helmx-timeline-row-action') !== null,
      '注入的检视按钮必须落在公共 TimelineRowAction 容器内，统一尺寸与热区',
    )
    const bodyBtn = managedToolUi.container.querySelector('.helmx-timeline-row button.helmx-timeline-row-body')
    assert.ok(bodyBtn !== null, '标题所在的 body 是导航按钮')
    const disclosureBtn = managedToolUi.container.querySelector('.helmx-timeline-row button.helmx-timeline-row-disclosure')
    // 宿主未注入 disclosure 时只保留导航按钮；注入时二者必须是兄弟（禁止嵌套）
    assert.equal(disclosureBtn === null, true, '未注入 disclosure 时不渲染折叠按钮')
    assert.equal(
      [...managedToolUi.container.querySelectorAll('.helmx-timeline-row button')].some((btn) =>
        [...managedToolUi.container.querySelectorAll('.helmx-timeline-row button')].some((other) => other !== btn && btn.contains(other)),
      ),
      false,
      '行内任何按钮都不得嵌套另一个按钮',
    )
  } finally {
    managedToolUi.unmount()
  }

  // 2. SubagentToolView（自定义语义分支）：展示截断受控的 .wf-wt-branch 文本
  const customToolUi = h.mountNode(
    e(SubagentToolView, {
      callId: 'call-custom',
      toolName: 'subagent',
      input: { prompt: '语义分支任务' },
      status: 'done',
      conversationId: 1,
    }),
  )
  try {
    const wtBadge = customToolUi.container.querySelector('.wf-wt-badge')
    assert.ok(wtBadge !== null && !wtBadge.classList.contains('wf-wt-badge-compact'))
    assert.equal(wtBadge.querySelector('.wf-wt-branch')?.textContent, 'feat/oauth-flow')
    assert.ok(wtBadge.closest('.helmx-timeline-row-secondary') !== null, 'worktree 徽标位于行内 secondary 区')
    // 子代理卡是信息密集卡：显式传 stacked（行根 data-stacked），窄屏堆叠为多行而不是隐藏 secondary
    assert.ok(customToolUi.container.querySelector('.helmx-timeline-row')?.hasAttribute('data-stacked') === true, 'SubagentToolView 卡片应声明 data-stacked（窄屏堆叠）')
    const workflowCss = readFileSync(new URL('../src/workflow/client/styles.css', import.meta.url), 'utf8')
    // 公共 @helmx/ui 样式不得认识插件私有类名
    const uiRowCss = readFileSync(new URL('../../ui/src/primitives/TimelineRow.css', import.meta.url), 'utf8')
    assert.doesNotMatch(uiRowCss, /\.wf-/, '@helmx/ui TimelineRow 样式不含 workflow 私有类')
    // 工作台执行树与时间线单行共用紧凑截断契约（基础规则不变）
    assert.match(workflowCss, /\.wf-wt-badge \{[^}]*max-width: 108px;/, 'worktree 徽章保持紧凑单行封顶')
    assert.match(workflowCss, /\.wf-wt-branch \{[^}]*text-overflow: ellipsis;/, 'worktree 分支名保持单行省略号')
    // 窄屏堆叠卡（[data-stacked]）的元信息行才让出 108px 封顶与省略号，分支名完整换行显示
    const workflowCssNoComments = workflowCss.replace(/\/\*[\s\S]*?\*\//g, '')
    assert.match(workflowCssNoComments, /@container \(max-width: 450px\) \{\s*\.helmx-timeline-row\[data-stacked\] \.wf-wt-badge \{\s*max-width: 100%;\s*white-space: normal;\s*flex-wrap: wrap;\s*\}/, '窄屏堆叠卡解除 worktree 徽章 108px 封顶并允许换行')
    assert.match(workflowCssNoComments, /\.helmx-timeline-row\[data-stacked\] \.wf-wt-branch \{\s*overflow: visible;\s*text-overflow: clip;\s*white-space: normal;\s*overflow-wrap: anywhere;\s*\}/, '窄屏堆叠卡分支名不省略、超长 token 在任意位置断行完整显示')
  } finally {
    customToolUi.unmount()
  }

  // 3. WorkflowToolView 可导航行右侧同样无重复展开按钮
  const wfToolUi = h.mountNode(
    e(WorkflowToolView, {
      callId: 'call-wf',
      toolName: 'SubagentWorkflow',
      input: { script: 'return 1' },
      status: 'done',
      conversationId: 1,
    }),
  )
  try {
    assert.equal(wfToolUi.container.querySelectorAll('.helmx-timeline-row button.helmx-timeline-row-disclosure').length, 0, '宿主未提供 disclosure 时行内不出现第二个展开按钮')
  } finally {
    wfToolUi.unmount()
  }

  // 4. ExecutionNodeRow（统一 ExecutionCard）：顶栏不裸露长分支、单左 chevron 无重复展开钮、次要元数据落入 .helmx-exec-card-meta
  const wbUi = h.mountNode(e(WorkflowWorkbenchPanel, { conversation: parent }))
  try {
    const managedCard = wbUi.container.querySelector('[data-run-id="wf_managed"]')
    assert.ok(managedCard !== null)
    const header = managedCard.querySelector('.helmx-exec-card-header')
    const metaRow = managedCard.querySelector('.helmx-exec-card-meta')
    assert.ok(header !== null && metaRow !== null, '有次要元数据时应独立渲染 .helmx-exec-card-meta 行')
    assert.equal(header.textContent?.includes('helmx/spawn-ef72f001'), false, '工作台顶行不裸露 helmx/spawn-* 哈希分支')
    assert.equal(header.textContent?.includes('Cached'), false, 'Cached 徽章应下沉至 .helmx-exec-card-meta')
    assert.equal(header.textContent?.includes('Gate passed'), false, 'Gate 徽章应下沉至 .helmx-exec-card-meta')
    assert.equal(managedCard.querySelectorAll('button[aria-expanded]').length, 1, '全卡仅保留唯一左沿展开开关，绝无双 chevron')
    assert.match(metaRow.textContent ?? '', /Cached/)
    assert.match(metaRow.textContent ?? '', /Try #2/)
    assert.match(metaRow.textContent ?? '', /Gate passed/)
    const modelBadge = metaRow.querySelector('.helmx-model-badge.badge.badge-neutral.mono')
    assert.ok(modelBadge !== null, '工作台节点应渲染统一风格 ModelBadge')
    assert.equal(modelBadge.textContent, 'glm-5')
    assert.equal(modelBadge.getAttribute('title'), 'openai/glm-5')
    const statsEl = metaRow.querySelector('.wf-node-stats')
    assert.ok(statsEl !== null)
    assert.equal(statsEl.textContent?.includes('glm-5'), false, '统计文本不得与模型徽章重复')
    assert.match(statsEl.textContent ?? '', /2\.4k tok/)
    assert.ok(managedCard.querySelector('[aria-label="Clean up isolated worktree"]') === null, '不渲染前端 worktree-cleanup 按钮')
  } finally {
    wbUi.unmount()
  }
})

test('窄屏元信息契约：工作台节点 meta 的托管 spawn 分支只显示短号、手工分支保持全名；汇报 / 纠偏卡的会话号（.wf-trace-id）在窄屏不单独占行', { timeout: 60_000 }, () => {
  const parent = makeConvSummary(1)
  const childManaged = makeConvSummary(801, { parentConversationId: 1, parentToolCallId: 'call-short', profileId: 'code2', status: 'working', title: '托管短号' })
  const childCustom = makeConvSummary(802, { parentConversationId: 1, parentToolCallId: 'call-full', profileId: 'reviewer', status: 'idle', title: '手工分支' })
  const managedRun: WorkflowRunSummary = {
    id: 'wf_short',
    name: '托管短号',
    conversationId: 1,
    kind: 'subagent',
    status: 'running',
    createdAt: 1,
    updatedAt: 2,
    parentToolCallId: 'call-short',
    nodes: [{ id: 'n1', kind: 'agent', status: 'running', conversationId: 801, worktree: { path: '/repo/.helmx-worktrees/8e1cf6de', branch: 'helmx/spawn-8e1cf6de' } }],
  }
  const customRun: WorkflowRunSummary = {
    id: 'wf_full',
    name: '手工分支',
    conversationId: 1,
    kind: 'subagent',
    status: 'completed',
    createdAt: 3,
    updatedAt: 4,
    parentToolCallId: 'call-full',
    nodes: [{ id: 'n2', kind: 'agent', status: 'done', conversationId: 802, worktree: { path: '/repo/.helmx-worktrees/oauth', branch: 'feat/oauth-flow' } }],
  }
  const h = createWorkflowHostHarness({
    conversationId: 1,
    conversations: [parent, childManaged, childCustom],
    runsByConversation: { 1: [managedRun, customRun] },
    worktreeSlots,
    locale: 'en',
  })

  // 1. ExecutionNodeRow meta：托管 spawn 分支只显示短号，全名留在 title 悬停提示；手工分支（feat/*）保持全名
  const wbUi = h.mountNode(e(WorkflowWorkbenchPanel, { conversation: parent }))
  try {
    const managedWt = wbUi.container.querySelector('[data-run-id="wf_short"] .helmx-exec-card-meta .wf-node-worktree')
    assert.ok(managedWt !== null, '托管 worktree 在 meta 行渲染 .wf-node-worktree')
    assert.equal(managedWt.querySelector('.mono')?.textContent, '8e1cf6de', '托管 spawn 分支只显示短号')
    assert.match(managedWt.getAttribute('title') ?? '', /helmx\/spawn-8e1cf6de/, '悬停提示保留完整分支名')
    assert.match(managedWt.getAttribute('title') ?? '', /\/repo\/\.helmx-worktrees\/8e1cf6de/, '悬停提示保留路径')
    const customWt = wbUi.container.querySelector('[data-run-id="wf_full"] .helmx-exec-card-meta .wf-node-worktree')
    assert.ok(customWt !== null, '手工 worktree 在 meta 行渲染 .wf-node-worktree')
    assert.equal(customWt.querySelector('.mono')?.textContent, 'feat/oauth-flow', '手工分支保持全名')
    assert.match(customWt.getAttribute('title') ?? '', /feat\/oauth-flow/, '手工分支悬停提示照常')
  } finally {
    wbUi.unmount()
  }

  // 2. 窄屏堆叠卡：汇报 / 纠偏卡的 secondary 只有会话号，不为它单独占一行（桌面仍随标题行内显示）
  const workflowCss = readFileSync(new URL('../src/workflow/client/styles.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  const narrow = /@container \(max-width: 450px\) \{([\s\S]*?)\n\}/.exec(workflowCss)?.[1]
  assert.ok(narrow !== undefined, '存在 450px 容器查询堆叠块')
  assert.match(narrow, /\.helmx-timeline-row\[data-stacked\] \.helmx-timeline-row-secondary:has\(> \.wf-trace-id\) \{\s*display: none;\s*\}/, '窄屏堆叠卡隐藏只含会话号的 secondary')
})

test('已结束的同步 isolation:worktree subagent 行在时间线直接挂载只读分屏检视按钮且点击不打开抽屉', { timeout: 60_000 }, async () => {
  const parent = makeConvSummary(1)
  const abortedChild = makeConvSummary(601, {
    parentConversationId: 1,
    parentToolCallId: 'call-sync-aborted',
    status: 'idle',
  })
  const h = createWorkflowHostHarness({
    conversationId: 1,
    conversations: [parent, abortedChild],
    runsByConversation: { 1: [] },
    worktreeSlots,
    locale: 'en',
  })

  const ui = h.mountNode(
    e(SubagentToolView, {
      callId: 'call-sync-aborted',
      toolName: 'subagent',
      input: { prompt: '同步隔离任务', isolation: 'worktree', background: false },
      status: 'error',
      presentationMeta: {
        ok: false,
        status: 'aborted',
        execution: {
          nodeId: 'local',
          conversationId: 601,
          effectiveCwd: '/repo/.helmx-worktrees/sync-601',
          worktree: {
            id: 'local:/repo/.helmx-worktrees/sync-601',
            path: '/repo/.helmx-worktrees/sync-601',
            branch: 'helmx/spawn-sync601',
          },
        },
      },
      conversationId: 1,
    }),
  )
  try {
    const statusNode = ui.container.querySelector('.helmx-timeline-row-status .helmx-status-light')
    assert.ok(statusNode !== null)
    assert.match(statusNode.closest('.helmx-timeline-row-status')?.textContent ?? '', /Aborted/)
    assert.ok(ui.container.querySelector('.wf-wt-badge') !== null, '同步中止隔离行应展示 worktree 徽章')
    const inspectBtn = ui.container.querySelector('.helmx-timeline-row-actions [aria-label="View changes: helmx/spawn-sync601"]') as HTMLButtonElement | null
    assert.ok(inspectBtn !== null, '已结束同步隔离行应在右侧渲染只读检视图标按钮')
    assert.equal(inspectBtn.textContent?.trim(), '')
    await act(async () => {
      inspectBtn.click()
    })
    assert.deepEqual(h.log.workbenchTabs, ['plugin:builtin:changes/changes'])
    assert.deepEqual(h.log.workbenchParams, [{ wt: 'local:/repo/.helmx-worktrees/sync-601' }])
    assert.deepEqual(h.log.splitScreens, [])
    assert.deepEqual(h.log.drawers, [], '点击行内检视按钮绝不应触发打开子会话抽屉')
  } finally {
    ui.unmount()
  }
})

test('SubagentToolView：受管 worktree 仅凭 descriptor.id 元数据即渲染紧凑徽章，不依赖私有分支前缀', { timeout: 60_000 }, () => {
  const parent = makeConvSummary(1)
  const child = makeConvSummary(701, { parentConversationId: 1, parentToolCallId: 'call-meta-wt', status: 'idle' })
  const h = createWorkflowHostHarness({
    conversationId: 1,
    conversations: [parent, child],
    runsByConversation: { 1: [] },
    worktreeSlots,
    locale: 'en',
  })

  const ui = h.mountNode(
    e(SubagentToolView, {
      callId: 'call-meta-wt',
      toolName: 'subagent',
      input: { prompt: '元数据判定受管工作树', isolation: 'worktree' },
      status: 'done',
      presentationMeta: {
        ok: true,
        status: 'completed',
        execution: {
          nodeId: 'local',
          conversationId: 701,
          worktree: {
            id: 'local:/repo/.helmx-worktrees/meta-701',
            path: '/repo/.helmx-worktrees/meta-701',
            branch: 'worker/custom-managed-name',
          },
        },
      },
      conversationId: 1,
    }),
  )
  try {
    const wtBadge = ui.container.querySelector('.wf-wt-badge')
    assert.ok(wtBadge !== null && wtBadge.classList.contains('wf-wt-badge-compact'))
    assert.equal(wtBadge.textContent?.trim(), '')
  } finally {
    ui.unmount()
  }
})

test('aborted 卡片：resumable=false 隐藏续跑按钮并在 KvGrid 与 warn 色调节点框展示原因；resumable=true 正常续跑且报错标签为续跑失败', { timeout: 60_000 }, async () => {
  const parent = makeConvSummary(1)
  const nonResumableAborted: WorkflowRunSummary = {
    id: 'wf_abort_no',
    name: '不可续跑部署流',
    conversationId: 1,
    kind: 'workflow',
    status: 'aborted',
    resumable: false,
    nonResumableCode: 'workflow_action_uncertain',
    error: 'Workflow aborted.',
    createdAt: 10,
    updatedAt: 20,
    settledAt: 20,
    nodes: [
      {
        id: 'action-0',
        kind: 'action',
        status: 'aborted',
        label: 'docker-up',
        startedAt: 11,
        settledAt: 20,
        durationMs: 9,
        error: 'Workflow aborted.',
      },
    ],
  }
  const resumableAborted: WorkflowRunSummary = {
    id: 'wf_abort_ok',
    name: '可续跑调研流',
    conversationId: 1,
    kind: 'workflow',
    status: 'aborted',
    resumable: true,
    error: 'Workflow aborted.',
    createdAt: 30,
    updatedAt: 40,
    settledAt: 40,
    nodes: [
      {
        id: 'agent-0',
        kind: 'agent',
        status: 'aborted',
        label: 'research',
        startedAt: 31,
        settledAt: 40,
        durationMs: 9,
        error: 'Workflow aborted.',
      },
    ],
  }
  const nonResumableSubagent: WorkflowRunSummary = {
    id: 'wf_sub_no_handle',
    name: '未建连子代理',
    conversationId: 1,
    kind: 'subagent',
    status: 'aborted',
    resumable: false,
    nonResumableCode: 'missing_execution_handle',
    error: '后台子代理执行已取消',
    createdAt: 5,
    updatedAt: 6,
    settledAt: 6,
    nodes: [
      {
        id: 'subagent-0',
        kind: 'agent',
        status: 'aborted',
        label: '未建连子代理',
        startedAt: 5,
        settledAt: 6,
        durationMs: 1,
        error: '后台子代理执行已取消',
      },
    ],
  }

  let failResume = false
  const h = createWorkflowHostHarness({
    conversationId: 1,
    conversations: [parent],
    runsByConversation: { 1: [nonResumableAborted, resumableAborted, nonResumableSubagent] },
    locale: 'zh-CN',
    onAction: (_plugin, actionId) => {
      if (actionId === 'run' && failResume) {
        throw new Error('resume rejected')
      }
      if (actionId === 'run') {
        return { run: { id: 'wf_resumed_1' } }
      }
      return undefined
    },
  })

  const ui = h.mountNode(e(WorkflowWorkbenchPanel, { conversation: parent }))
  try {
    // 1) nonResumableAborted：顶栏不渲染「续跑」按钮；展开后 KvGrid 展示双语原因；展开节点错误框为 warn 色调
    const noCard = ui.container.querySelector('[data-run-id="wf_abort_no"]')!
    assert.ok(noCard !== null)
    const noCardButtons = [...noCard.querySelectorAll('.helmx-exec-card-actions button')]
    assert.equal(noCardButtons.some((b) => (b.getAttribute('aria-label') ?? b.textContent ?? '').includes('续跑')), false)
    const noToggle = noCard.querySelector('.helmx-exec-card-main[aria-expanded]') as HTMLButtonElement | null
    if (noToggle?.getAttribute('aria-expanded') !== 'true') {
      await act(async () => {
        noToggle?.click()
      })
    }
    assert.ok(noCard.textContent!.includes('不可续跑（含未确认完成或失败的非幂等步骤，可能已产生外部副作用）'))

    const nodeExpandBtn = noCard.querySelector('.helmx-exec-card-nested .helmx-exec-card-main[aria-expanded]') as HTMLButtonElement | null
    assert.ok(nodeExpandBtn !== null)
    await act(async () => {
      nodeExpandBtn.click()
    })
    assert.ok(noCard.querySelector('.wf-node-details .callout-warn') !== null, 'aborted 节点错误框应为 warn 色调')
    assert.ok(noCard.querySelector('.wf-node-details .callout-error') === null, 'aborted 节点错误框不得使用 err 红色')

    // 2) resumableAborted：渲染「续跑」按钮，点击触发 run({ resumeFromRunId })，报错使用「续跑失败」而非「重放失败」
    const okCard = ui.container.querySelector('[data-run-id="wf_abort_ok"]')!
    assert.ok(okCard !== null)
    const resumeBtn = buttonByText(okCard.querySelector('.helmx-exec-card-actions')!, '续跑')
    await act(async () => {
      resumeBtn.click()
    })
    assert.deepEqual(
      h.log.actions.map((a) => [a.actionId, a.input]),
      [['run', { resumeFromRunId: 'wf_abort_ok', conversationId: 1 }]],
    )
    failResume = true
    await act(async () => {
      resumeBtn.click()
    })
    const lastNotice = h.log.notices.at(-1)
    assert.equal(lastNotice?.tone, 'error')
    assert.ok(lastNotice?.message.includes('续跑失败'), `应提示续跑失败而非重放失败（实得：${lastNotice?.message}）`)

    // 3) 独立 aborted 子代理（missing_execution_handle）：无续跑按钮，展开显示双语不可续跑原因
    const subCard = ui.container.querySelector('[data-run-id="wf_sub_no_handle"]')!
    assert.ok(subCard !== null)
    assert.equal(subCard.querySelectorAll('.helmx-exec-card-actions button[aria-label="续跑"]').length, 0)
    const subExpandBtn = subCard.querySelector('.helmx-exec-card-main[aria-expanded]') as HTMLButtonElement | null
    assert.ok(subExpandBtn !== null)
    await act(async () => {
      subExpandBtn.click()
    })
    assert.ok(subCard.textContent!.includes('不可续跑（停止前尚未建立子会话，请直接重新发起）'))
    assert.ok(subCard.querySelector('.wf-node-details .callout-warn') !== null)
  } finally {
    ui.unmount()
  }
})
