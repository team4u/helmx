/** builtin:workflow 三区零重复与无损信息客户端全链路验收测试。 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { ConversationLive } from '@helmx/protocol'
import type { WorkflowRunSummary } from '../src/contracts.js'
import { React, SDK, act, createWorkflowHostHarness, findButtonByText, flushAct, importWorkflowSurfaces, makeConvSummary, makeWorkflowRunSummary, mountSharedPluginNamespaces } from './helpers/workflow-client-harness.js'

const e = React.createElement
mountSharedPluginNamespaces({ realHooks: true })
const mod = await importWorkflowSurfaces(['index.tsx', 'workbench.tsx'], undefined, { realHooks: true })
const WorkflowActiveTray = mod['WorkflowActiveTray'] as React.ComponentType<Record<string, unknown>>
const WorkflowCommandBridge = mod['WorkflowCommandBridge'] as React.ComponentType<Record<string, unknown>>
const SubagentToolView = mod['SubagentToolView'] as React.ComponentType<Record<string, unknown>>
const WorkflowWorkbenchPanel = mod['WorkflowWorkbenchPanel'] as React.ComponentType<Record<string, unknown>>

const run = (p: Partial<WorkflowRunSummary>): WorkflowRunSummary => makeWorkflowRunSummary({ createdAt: 1_700_000_000_000, updatedAt: 1_700_000_002_000, ...p })
const subRun = (id: string, convId: number, childId: number, extra: Partial<WorkflowRunSummary> = {}): WorkflowRunSummary =>
  run({ id, kind: 'subagent', name: 'subagent', conversationId: convId, nodes: [{ id: `s${childId}`, kind: 'agent', status: 'running', conversationId: childId }], ...extra })
const liveBash = (conversationId: number, command: string): ConversationLive =>
  ({ conversationId, text: '', tools: [{ callId: `c${conversationId}`, toolName: 'bash', input: { command }, status: 'running' }], updatedAt: 1 })
const rootConv = makeConvSummary(1, { ownedBy: 'human' })

test('WorkflowCommandBridge：会话和 Standby 公共状态插槽都能打开可搜索工作流库', async () => {
  const h = createWorkflowHostHarness({ conversationId: 1, conversations: [rootConv], locale: 'en' })
  const registry = SDK.createComposerCommandRegistry()
  await h.withMounted(
    e(SDK.ComposerCommandContext.Provider, { value: registry }, e(WorkflowCommandBridge, { conversation: rootConv })),
    async () => {
      await flushAct()
      await act(async () => { registry.invoke('builtin:workflow', 'run-workflow') })
      assert.deepEqual(h.log.screens, ['screen:builtin:workflow/library?conversationId=1'])
    },
  )
})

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
    assert.equal(h.log.drawers.at(-1), 11)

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
    conversations: [rootConv, makeConvSummary(21, { parentConversationId: 1, status: 'working', title: '正在构建', doing: 'pnpm build' }), makeConvSummary(31, { parentConversationId: 21, status: 'blocked', title: '确认部署', pendingAskCount: 1 })],
    conversationLives: { 21: liveBash(21, 'pnpm build') },
    pendingAsks: [{ id: 'ask-nested', conversationId: 31, title: '确认部署到生产环境', fields: [], status: 'pending', createdAt: 1 }],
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
    pendingAsks: [{ id: 'ask-13', conversationId: 13, title: '确认发布生产环境', fields: [], status: 'pending', createdAt: NOW - 15_000 }],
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

test('SubagentToolView 后台句柄禁暴露 ~34ms、无导航目标行不可点；WorkflowWorkbenchPanel 聚焦 runId 高亮与零 Emoji', async () => {
  const h = createWorkflowHostHarness({
    conversationId: 1, conversations: [rootConv], locale: 'en',
    runsByConversation: { 1: [run({ id: 'wf_first', kind: 'workflow', name: '首个流', status: 'completed', createdAt: 10, updatedAt: 20, nodes: [] }), run({ id: 'wf_target', kind: 'workflow', name: '目标流', status: 'completed', createdAt: 5, updatedAt: 8, nodes: [] })] },
  })
  await h.withMounted(
    e(SubagentToolView, { callId: 'call_bg_handle', toolName: 'subagent', input: { prompt: '后台审计', background: true }, status: 'done', result: '已转入后台', durationMs: 34, conversationId: 1, presentationMeta: { ok: true, background: true, runId: 'wf_bg_handle', status: 'running' } }),
    (ui) => {
      assert.ok((ui.container.textContent ?? '').includes('Running in background') && !(ui.container.textContent ?? '').includes('34ms'))
      act(() => ui.container.querySelector<HTMLElement>('button.helmx-timeline-row-body')!.click())
      assert.equal(h.log.workbenchTabs.at(-1), 'plugin:builtin:workflow/tasks')
    },
  )
  await h.withMounted(e(SubagentToolView, { callId: 'call_err', toolName: 'subagent', input: { prompt: '非法参数' }, status: 'error', result: 'Invalid nodeId parameter', conversationId: 1 }), (ui) => {
    const rowBody = ui.container.querySelector<HTMLElement>('.helmx-timeline-row-body')!
    assert.ok(ui.container.querySelector('.helmx-timeline-row button') === null && rowBody.tagName === 'DIV')
    assert.deepEqual([rowBody.getAttribute('aria-expanded'), rowBody.getAttribute('aria-controls')], [null, null])
    act(() => rowBody.click())
    assert.ok(ui.container.querySelector('details') === null && h.log.workbenchTabs.length === 1 && ui.container.textContent?.includes('Invalid nodeId parameter'))
  })
  await h.withMounted(e(WorkflowWorkbenchPanel, { conversation: rootConv, params: { runId: 'wf_target' } }), (ui) => {
    assert.ok(ui.container.querySelector('[data-run-id="wf_target"]')?.classList.contains('wf-workbench-focused'))
    act(() => findButtonByText(ui.container, 'Library').click())
    assert.equal(h.log.screens.at(-1), 'screen:builtin:workflow/library')
    assert.equal(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(ui.container.innerHTML), false)
  })
})
