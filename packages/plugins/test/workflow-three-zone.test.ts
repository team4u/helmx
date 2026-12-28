/** builtin:workflow 三区零重复与无损信息客户端全链路验收测试。 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { deferred } from '@helmx/test-kit'
import type { ConversationLive } from '@helmx/protocol'
import { indexWorkflowTasks, workflowTaskPage } from '../src/workflow/run-pages.js'
import type { WorkflowRunSummary } from '../src/contracts.js'
import { React, act, createWorkflowHostHarness, findButtonByText, loadWorkflowComponents, makeConvSummary, makeWorkflowRunSummary, mountSharedPluginNamespaces } from './helpers/workflow-client-harness.js'

const e = React.createElement
mountSharedPluginNamespaces({ realHooks: true })
const { WorkflowActiveTray, WorkflowWorkbenchPanel, WorkflowToolDetail } = await loadWorkflowComponents('index.tsx', 'workbench.tsx')

const run = (p: Partial<WorkflowRunSummary>): WorkflowRunSummary => makeWorkflowRunSummary({ createdAt: 1_700_000_000_000, updatedAt: 1_700_000_002_000, ...p })
const subRun = (id: string, convId: number, childId: number, extra: Partial<WorkflowRunSummary> = {}): WorkflowRunSummary =>
  run({ id, kind: 'subagent', name: 'subagent', conversationId: convId, nodes: [{ id: `s${childId}`, kind: 'agent', status: 'running', conversationId: childId }], ...extra })
const liveBash = (conversationId: number, command: string): ConversationLive =>
  ({ conversationId, text: '', tools: [{ callId: `c${conversationId}`, toolName: 'bash', input: { command }, status: 'running' }], updatedAt: 1 })
const rootConv = makeConvSummary(1, { ownedBy: 'human' })

test('WorkflowActiveTray：无在途归零 0px，在途展示 DockTray、导航与收敛消失（行内零中止按钮）', async () => {
  const runningSub = subRun('wf_tray_sub_11', 1, 11)
  const runningWf = run({
    id: 'wf_tray_1', kind: 'workflow', name: '构建与测试流水线', updatedAt: 1_700_000_005_000,
    nodes: [{ id: 'build', label: '编译构建', kind: 'action', status: 'done' }, { id: 'test', label: '运行测试', kind: 'agent', status: 'running', conversationId: 11 }],
  })
  const child11 = makeConvSummary(11, { parentConversationId: 1, status: 'working', title: '执行测试子会话' })
  const humanFork = makeConvSummary(99, { parentConversationId: 1, ownedBy: 'human', status: 'working', title: '人类分叉分支' })
  const h = createWorkflowHostHarness({ conversationId: 1, conversations: [rootConv, child11, humanFork], runsByConversation: { 1: [runningSub] }, locale: 'en' })

  await h.withMounted(e(WorkflowActiveTray, { conversation: rootConv }), (ui) => {
    act(() => ui.container.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click())
    assert.equal(ui.container.textContent?.includes('人类分叉分支'), false)
    act(() => [...ui.container.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('执行测试子会话') && b.getAttribute('aria-expanded') === null)!.click())
    assert.equal(h.log.previews.at(-1), 11)

    h.setConversations([rootConv, { ...child11, status: 'idle' }, humanFork])
    h.setRuns(1, [])
    assert.equal(ui.container.innerHTML, '')

    h.setConversations([rootConv, child11, humanFork])
    h.setRuns(1, [runningWf])
    assert.ok(ui.container.textContent?.includes('1/2'))
    act(() => ui.container.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click())
    assert.equal([...ui.container.querySelectorAll('button')].some((b) => `${b.textContent ?? ''}${b.getAttribute('aria-label') ?? ''}`.includes('Abort')), false)
    const tasksBtn = findButtonByText(ui.container, 'Tasks')
    assert.ok(tasksBtn.classList.contains('btn-secondary'))
    act(() => tasksBtn.click())
    assert.equal(h.log.workbenchTabs.at(-1), 'plugin:builtin:workflow/tasks')

    h.setConversations([rootConv, { ...child11, status: 'idle' }, humanFork])
    h.setRuns(1, [{ ...runningWf, status: 'completed', nodes: runningWf.nodes?.map((n) => ({ ...n, status: 'done' as const })) }])
    assert.equal(ui.container.innerHTML, '')
  })
})

test('WorkflowActiveTray：展开时绑定子会话，原任务行继续更新', async () => {
  const starting = run({ id: 'wf_starting', kind: 'subagent', name: '检查构建', nodes: [{ id: 's11', kind: 'agent', status: 'running' }] })
  const child = makeConvSummary(11, { parentConversationId: 1, status: 'working', title: '检查构建' })
  const h = createWorkflowHostHarness({ conversationId: 1, conversations: [rootConv], runsByConversation: { 1: [starting] } })

  await h.withMounted(e(WorkflowActiveTray, { conversation: rootConv }), ({ container }) => {
    const tray = container.querySelector<HTMLElement>('.dock-tray')!
    act(() => tray.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click())
    const row = tray.querySelector<HTMLElement>('.dock-tray-row')!
    act(() => row.querySelector('button')!.focus())
    assert.equal(tray.dataset.frozen, 'true')

    h.setConversations([rootConv, child])
    h.setRuns(1, [subRun(starting.id, 1, child.id, { name: starting.name })])
    assert.equal(tray.querySelectorAll('.dock-tray-row').length, 1)
    assert.ok(tray.querySelector('.dock-tray-row') === row)
    act(() => row.querySelector('button')!.click())
    assert.equal(h.log.previews.at(-1), child.id)
  })
})

test('WorkflowActiveTray：任务结算即移除横条，无需等待子会话摘要更新', async () => {
  const running = subRun('wf_settling', 1, 11)
  const child = makeConvSummary(11, { parentConversationId: 1, status: 'working', title: '已结束的任务' })
  const h = createWorkflowHostHarness({ conversationId: 1, conversations: [rootConv, child], runsByConversation: { 1: [running] } })

  await h.withMounted(e(WorkflowActiveTray, { conversation: rootConv }), ({ container }) => {
    assert.ok(container.querySelector('.dock-tray'))
    h.setRuns(1, [{ ...running, status: 'completed', nodes: running.nodes?.map(node => ({ ...node, status: 'done' })) }])
    assert.ok(container.querySelector('.dock-tray') === null)
  })
})

test('WorkflowActiveTray：将子树中的运行会话和审批会话交给宿主动态行', async () => {
  const deepWf = run({ id: 'wf_tray_deep', kind: 'workflow', name: '深水流水线', nodes: [{ id: 'build', label: '编译', kind: 'action', status: 'done' }, { id: 'deploy', label: '部署', kind: 'agent', status: 'running', conversationId: 11 }] })
  const h1 = createWorkflowHostHarness({
    conversationId: 1, conversations: [rootConv, makeConvSummary(11, { parentConversationId: 1, status: 'working', title: '部署子会话' })],
    conversationLives: { 11: liveBash(11, 'pnpm --filter @helmx/plugins test') }, runsByConversation: { 1: [deepWf] }, locale: 'en',
  })
  await h1.withMounted(e(WorkflowActiveTray, { conversation: rootConv }), (ui) => {
    assert.ok(ui.container.querySelector('.dock-tray-frontline[data-activity-conversation-id="11"]'))
    assert.deepEqual(h1.log.loadDetailCalls, [])
    act(() => ui.container.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click())
    act(() => [...ui.container.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('深水流水线') && b.getAttribute('aria-expanded') === null)!.click())
    assert.deepEqual([h1.log.workbenchTabs.at(-1), h1.log.drawers], ['plugin:builtin:workflow/tasks', []])
  })

  const hBlocked = createWorkflowHostHarness({
    conversationId: 1,
    conversations: [], coldSummaries: [makeConvSummary(21, { parentConversationId: 1, status: 'working', title: '正在构建', doing: 'pnpm build' }), makeConvSummary(31, { parentConversationId: 21, status: 'blocked', title: '确认部署', pendingAskCount: 1 })],
    conversationLives: { 21: liveBash(21, 'pnpm build') },
    pendingAsks: [{ id: 'ask-nested', conversationId: 31, title: '确认部署到生产环境', kind: 'approval', inputSchema: { type: 'object' }, initialValues: {}, status: 'pending', createdAt: 1 }],
    runsByConversation: { 1: [subRun('wf_p', 1, 21, { name: '运行子代理' }), subRun('wf_c', 21, 31, { name: '待审批' })] }, locale: 'en',
  })
  await hBlocked.withMounted(e(WorkflowActiveTray, { conversation: rootConv }), (ui) => {
    assert.ok(ui.container.querySelector('.dock-tray-frontline[data-activity-conversation-id="31"][data-activity-status="blocked"]'))
  })

  const hSettled = createWorkflowHostHarness({
    conversationId: 1,
    conversations: [rootConv, makeConvSummary(11, { parentConversationId: 1, status: 'done', title: '调度子代理', doing: '旧收尾文案' }), makeConvSummary(21, { parentConversationId: 11, status: 'working', title: '实际干活' })],
    conversationLives: { 21: liveBash(21, 'pnpm --filter web build') },
    runsByConversation: { 1: [subRun('wf_s', 1, 11, { status: 'completed', name: '调度子代理', nodes: [{ id: 's', kind: 'agent', status: 'done', conversationId: 11 }] }), subRun('wf_d', 11, 21, { name: '子任务' })] }, locale: 'en',
  })
  await hSettled.withMounted(e(WorkflowActiveTray, { conversation: rootConv }), (ui) => {
    assert.ok(ui.container.querySelector('.dock-tray-frontline[data-activity-conversation-id="21"]'))
  })
})

test('WorkflowActiveTray：无 #ID 噪音、常显耗时与 warn 提示、并发顺序按 ID 固定不跳动', async () => {
  const T0 = 1_700_000_000_000
  const NOW = T0 + 45_000
  const c11 = makeConvSummary(11, { parentConversationId: 1, status: 'working', title: '子会话 11', updatedAt: T0 + 1_000 })
  const c12 = makeConvSummary(12, { parentConversationId: 1, status: 'working', title: '核查日志', updatedAt: T0 + 30_000 })
  const c13 = makeConvSummary(13, { parentConversationId: 1, status: 'blocked', title: '部署确认', pendingAskCount: 1, pendingAskSince: NOW - 15_000, updatedAt: T0 + 10_000 })
  const h = createWorkflowHostHarness({
    conversationId: 1, conversations: [rootConv, c13, c12, c11], locale: 'zh-CN', serverNowMs: NOW,
    runsByConversation: { 1: [subRun('wf_13', 1, 13, { name: '部署确认', createdAt: T0 + 25_000, updatedAt: T0 + 25_000 }), subRun('wf_12', 1, 12, { name: '核查日志', createdAt: T0 + 15_000, updatedAt: T0 + 30_000 }), subRun('wf_11', 1, 11, { name: 'subagent', createdAt: T0 + 5_000, updatedAt: T0 + 5_000 })] },
    pendingAsks: [{ id: 'ask-13', conversationId: 13, title: '确认发布生产环境', kind: 'approval', inputSchema: { type: 'object' }, initialValues: {}, status: 'pending', createdAt: NOW - 15_000 }],
  })
  await h.withMounted(e(WorkflowActiveTray, { conversation: rootConv }), (ui) => {
    assert.ok(ui.container.querySelector('.dock-tray-frontline[data-activity-conversation-id="13"][data-activity-status="blocked"]') && (ui.container.querySelector('.dock-tray-bar-toggle .dock-tray-elapsed')?.textContent ?? '').includes('15s'))
    act(() => ui.container.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click())
    const rows = [...ui.container.querySelectorAll('.dock-tray-row')]
    assert.deepEqual([rows.length, ui.container.querySelectorAll('.dock-tray-row-id').length], [3, 0])
    assert.deepEqual(rows.map((r) => r.querySelector('.dock-tray-row-title')?.textContent ?? ''), ['子代理', '核查日志', '部署确认'])
    const elapseds = rows.map((r) => r.querySelector('.dock-tray-elapsed'))
    assert.deepEqual(elapseds.map((el) => el?.textContent), ['40s', '30s', '等待 15s'])
    assert.equal(elapseds[2]!.classList.contains('dock-tray-elapsed-warn'), true)
    h.setConversations([rootConv, { ...c11, updatedAt: NOW + 10_000 }, { ...c12, status: 'blocked', pendingAskCount: 1, pendingAskSince: NOW - 5_000, updatedAt: NOW + 20_000 }, { ...c13, status: 'working', pendingAskCount: 0, pendingAskSince: undefined, updatedAt: NOW + 5_000 }])
    assert.deepEqual([...ui.container.querySelectorAll('.dock-tray-row-title')].map((el) => el.textContent ?? ''), ['子代理', '核查日志', '部署确认'])
  })
})

test('工作台保留全部活跃任务，按结束时间续页，深链打开首屏之外的任务', async () => {
  const settled = Array.from({ length: 103 }, (_, i) => run({
    id: `wf_history_${i}`, kind: 'workflow', name: `History ${i}`, conversationId: 1,
    status: i % 2 === 0 ? 'completed' : 'failed', createdAt: 200 - i,
    updatedAt: i === 0 ? 10_000 : 300 + i, settledAt: 300 + i, nodes: [],
  }))
  const waitingConv = makeConvSummary(11, { parentConversationId: 1, status: 'blocked', pendingAskCount: 1 })
  const firstActive = subRun('wf_waiting', 1, 11)
  const active = run({ id: 'wf_active', kind: 'workflow', conversationId: 1, status: 'running', createdAt: 90, updatedAt: 100, nodes: [] })
  const h = createWorkflowHostHarness({
    conversationId: 1, conversations: [rootConv, waitingConv], locale: 'en',
    runsByConversation: { 1: [active, ...settled, firstActive] },
  })
  await h.withMounted(e(WorkflowWorkbenchPanel, { conversation: rootConv }), async (ui) => {
    const order = () => [...ui.container.querySelectorAll('.wf-workbench-item')].map(card => card.getAttribute('data-run-id'))
    const more = () => findButtonByText(ui.container, 'Load more')
    assert.deepEqual(order(), ['wf_waiting', 'wf_active', ...settled.slice(-20).reverse().map(r => r.id)])
    assert.equal(ui.container.querySelector('.wf-workbench-count')?.textContent, '105')
    assert.match(more().textContent!, /83 remaining/)
    const lastFirstPageCard = ui.container.querySelector('[data-run-id="wf_history_83"]')
    await act(async () => { more().click(); more().click() })
    assert.equal(order().length, 42)
    assert.equal(order().at(-1), 'wf_history_63')
    assert.ok(lastFirstPageCard === ui.container.querySelector('[data-run-id="wf_history_83"]'))
    assert.equal(h.log.actions.filter(a => a.actionId === 'task_page').length, 2)

    await act(async () => h.setRuns(1, [firstActive, ...settled, { ...active, status: 'completed', settledAt: 500, updatedAt: 500 }]))
    assert.deepEqual(order(), ['wf_waiting', 'wf_active', ...settled.slice(-39).reverse().map(r => r.id)])
    assert.ok(lastFirstPageCard === ui.container.querySelector('[data-run-id="wf_history_83"]'))
    for (let page = 0; page < 4; page++) await act(async () => more().click())
    assert.doesNotMatch(ui.container.textContent ?? '', /Load more/)
    assert.deepEqual(order(), ['wf_waiting', 'wf_active', ...[...settled].reverse().map(r => r.id)])
  })

  await h.withMounted(e(WorkflowWorkbenchPanel, { conversation: rootConv, params: { runId: 'wf_history_0' } }), (ui) => {
    const card = ui.container.querySelector('[data-run-id="wf_history_0"]')
    assert.ok(card)
    assert.ok(card.classList.contains('wf-workbench-focused'))
    assert.equal(card.querySelector('button[aria-expanded]')?.getAttribute('aria-expanded'), 'true')
    act(() => findButtonByText(ui.container, 'Library').click())
    assert.equal(h.log.screens.at(-1), 'screen:builtin:workflow/library')
    assert.equal(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(ui.container.innerHTML), false)
  })
})

test('跨页任务变为在途时重新读取一致窗口，折叠父卡显示子树审批状态', async () => {
  const child = makeConvSummary(11, { parentConversationId: 1, status: 'done' })
  const grandchild = makeConvSummary(12, { parentConversationId: 11, status: 'blocked', pendingAskCount: 1 })
  const parentRun = subRun('wf_parent', 1, 11, { status: 'completed', nodes: [{ id: 'parent', kind: 'agent', conversationId: 11, status: 'done' }] })
  const childRun = subRun('wf_child', 11, 12)
  const history = Array.from({ length: 21 }, (_, i) => run({ id: `wf_history_${i}`, kind: 'workflow', status: 'completed', createdAt: i, updatedAt: 100 + i, nodes: [] }))
  const moving = history[0]!
  let runs = [parentRun, childRun, ...history], moved = false
  const conversations = [rootConv, child, grandchild]
  const h = createWorkflowHostHarness({
    conversationId: 1, conversations, locale: 'en',
    onAction(_plugin, action, input) {
      if (action !== 'task_page') return undefined
      const { before } = input as { before?: string }
      if (before !== undefined && !moved) {
        moved = true
        runs = [parentRun, childRun, { ...moving, status: 'running' }, ...history.slice(1)]
      }
      return { ...workflowTaskPage(indexWorkflowTasks({ rootConversationId: 1, conversations, runs }), 20, before), resumableCount: 0, scope: { epoch: 'test-epoch', tasks: 0, links: 0 } }
    },
  })
  await h.withMounted(e(WorkflowWorkbenchPanel, { conversation: rootConv }), async ({ container }) => {
    assert.match(container.querySelector('[data-run-id="wf_parent"]')?.textContent ?? '', /Awaiting approval/)
    assert.ok(container.querySelector('[data-run-id="wf_history_0"]') === null)
    await act(async () => findButtonByText(container, 'Load more').click())
    assert.equal(container.querySelectorAll('.wf-workbench-item').length, 22)
    assert.equal(container.querySelectorAll('[data-run-id="wf_history_0"]').length, 1)
    assert.deepEqual(h.log.actions.map(entry => 'before' in (entry.input as object) && (entry.input as { before?: string }).before !== undefined), [false, true, false])
  })
})

test('工具详情和托盘通过树内精确关联跟进未绑定子任务和后代审批', async () => {
  const parent = makeConvSummary(11, { parentConversationId: 1, status: 'working' })
  const pending = makeConvSummary(12, { parentConversationId: 11, parentToolCallId: 'spawn', status: 'blocked', pendingAskCount: 1 })
  const graph = run({ id: 'wf_graph', kind: 'workflow', parentToolCallId: 'graph', nodes: [{ id: 'top', kind: 'agent', status: 'running', conversationId: 11 }] })
  const nested = run({ id: 'wf_native', kind: 'subagent', conversationId: 11, parentToolCallId: 'spawn', nodes: [{ id: 'native', kind: 'agent', status: 'running' }] })
  const h = createWorkflowHostHarness({
    conversationId: 1, conversations: [rootConv], coldSummaries: [parent], forbidCatalog: true,
    runsByConversation: { 1: [graph, nested] }, locale: 'en',
  })
  const tool = e(WorkflowToolDetail, { callId: 'graph', toolName: 'SubagentWorkflow', status: 'running', conversationId: 1, onClose() {} })
  await h.withMounted(e(React.Fragment, null, e(WorkflowActiveTray, { conversation: rootConv }), tool), async ({ container }) => {
    assert.match(container.textContent!, /Execution statusRunning/)
    const update = async (children: typeof pending[]) => await act(async () => {
      h.setColdSummaries([parent, ...children])
      const scope = h.getTaskScope(1)
      h.setTaskScope(1, { ...scope, links: scope.links + 1 })
    })
    await update([pending])
    assert.match(container.textContent!, /Execution statusAwaiting approval/)
    assert.ok(container.querySelector('.dock-tray-frontline[data-activity-conversation-id="12"][data-activity-status="blocked"]'))
    await update([pending, { ...pending, id: 13 }])
    assert.match(container.textContent!, /Execution statusRunning/)
    assert.ok(container.querySelector('.dock-tray-frontline[data-activity-conversation-id="11"]'))
    assert.deepEqual(h.log.actions[0]?.input, { conversationId: 1, pairs: [{ parentConversationId: 11, parentToolCallId: 'spawn' }] })
    assert.deepEqual(h.log.loadDetailCalls, [])
  })
})

test('任务页只响应当前根的投影，丢弃后代变化前和根删除前的迟到页', async () => {
  const parent = makeConvSummary(11, { parentConversationId: 1, status: 'working' })
  const pending = makeConvSummary(12, { parentConversationId: 11, status: 'blocked', pendingAskCount: 1 })
  const foreign = makeConvSummary(2)
  const parentRun = subRun('wf_parent', 1, 11), childRun = subRun('wf_child', 11, 12)
  const runs = [parentRun, childRun]
  const initialPage = deferred<unknown>(), deletedPage = deferred<unknown>()
  let attempts = 0, holdNext = false
  const h = createWorkflowHostHarness({
    conversationId: 1, conversations: [rootConv, foreign], coldSummaries: [parent], forbidCatalog: true,
    locale: 'en', runsByConversation: { 1: runs },
    onAction(_plugin, action) {
      if (action !== 'task_page') return undefined
      attempts++
      return attempts === 1 ? initialPage.promise : holdNext ? deletedPage.promise : undefined
    },
  })
  await h.withMounted(e(WorkflowWorkbenchPanel, { conversation: rootConv }), async ({ container }) => {
    const scope = h.getTaskScope(1)
    const old = { ...workflowTaskPage(indexWorkflowTasks({ rootConversationId: 1, conversations: [rootConv, parent], runs }), 20), resumableCount: 0 }
    await act(async () => {
      h.setConversations([rootConv, { ...foreign, status: 'working' }])
      h.setRuns(2, [run({ id: 'wf_foreign', conversationId: 2 })])
    })
    assert.equal(attempts, 1)
    await act(async () => {
      h.setColdSummaries([parent, pending])
      h.setTaskScope(1, { ...scope, tasks: 1 })
      initialPage.resolve({ ...old, scope })
    })
    assert.match(container.querySelector('[data-run-id="wf_parent"]')?.textContent ?? '', /Awaiting approval/)
    assert.ok(attempts >= 2)
    const beforeDelete = attempts
    holdNext = true
    await act(async () => h.setTaskScope(1, { ...scope, tasks: 2 }))
    assert.ok(attempts > beforeDelete)
    await act(async () => h.setTaskScope(1, { ...scope, tasks: 2 }, { deleted: true }))
    await act(async () => deletedPage.resolve({ ...old, scope: { ...scope, tasks: 2 } }))
    assert.match(container.textContent!, /This conversation was deleted/)
    assert.ok(container.querySelector('[data-run-id="wf_parent"]') === null)
  })
})
