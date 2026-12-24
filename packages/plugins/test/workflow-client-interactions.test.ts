/** builtin:workflow 插件 client 交互测试（时间线导航、工作台操作、批量续跑、防撑爆与 aborted 语义）。 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { WorkflowRunSummary } from '../src/contracts.js'
import {
  React, act, actClick, createWorkflowHostHarness, findButtonByText as buttonByText,
  importChangesClientModule, importWorkflowClientModule, importWorkflowSurfaces,
  makeConvSummary, makeWorkflowNode, makeWorkflowRunSummary, mountSharedPluginNamespaces,
  setWorkflowClientStub, type WorktreeSlotComponents,
} from './helpers/workflow-client-harness.js'

const e = React.createElement
mountSharedPluginNamespaces({ realHooks: true })
const mod = await importWorkflowSurfaces(['index.tsx', 'workbench.tsx'], undefined, { realHooks: true })
const SubagentToolView = mod['SubagentToolView'] as React.ComponentType<Record<string, unknown>>
const WorkflowToolView = mod['WorkflowToolView'] as React.ComponentType<Record<string, unknown>>
const SubagentToolDetail = mod['SubagentToolDetail'] as React.ComponentType<Record<string, unknown>>
const WorkflowToolDetail = mod['WorkflowToolDetail'] as React.ComponentType<Record<string, unknown>>
const WorkflowSwitchModelToolDetail = mod['WorkflowSwitchModelToolDetail'] as React.ComponentType<Record<string, unknown>>
const WorkflowWorkbenchPanel = mod['WorkflowWorkbenchPanel'] as React.ComponentType<Record<string, unknown>>
const changesSlots = await importChangesClientModule('slots.tsx', undefined, { realHooks: true, scope: 'interactions-chg' })
const worktreeSlots: WorktreeSlotComponents = {
  WorktreeInspectSlot: changesSlots['WorkflowWorktreeInspectSlot'] as React.ComponentType<Record<string, unknown>>,
  WorktreeTraceInspectSlot: changesSlots['WorktreeTraceInspectSlot'] as React.ComponentType<Record<string, unknown>>,
}
const makeRun = (p: Partial<WorkflowRunSummary>) => makeWorkflowRunSummary({ createdAt: 1, updatedAt: 2, ...p })
const subProps = (callId: string, prompt: string, extra: Record<string, unknown> = {}) => ({ callId, toolName: 'subagent', input: { prompt }, status: 'running', conversationId: 1, ...extra })
const parent = makeConvSummary(1)

const detailValues = (root: HTMLElement) => Object.fromEntries([...root.querySelectorAll('.kv-key')].map((key) => [key.textContent, key.nextElementSibling?.textContent]))

test('子代理详情保留完整指令，并实时区分派工与实际运行', async () => {
  const prompt = '  第一行\n\n    - 保留缩进\n' + '长文'.repeat(2000) + '\n  最后一行  '
  const child = makeConvSummary(11, { parentConversationId: 1, parentToolCallId: 'detail-bg', title: '子会话后改标题' })
  const node = makeWorkflowNode({
    id: 'child', status: 'running', conversationId: 11, model: 'openai/gpt-5', thinkingLevel: 'high', startedAt: 2000,
    worktree: { path: '/repo/worktree', branch: 'helmx/spawn-detail' },
  })
  const run = makeRun({ id: 'wf_detail', kind: 'subagent', parentToolCallId: 'detail-bg', nodes: [node] })
  const h = createWorkflowHostHarness({ conversationId: 1, conversations: [parent, child], runsByConversation: { 1: [run] }, locale: 'en', serverNowMs: 20000 })
  let closed = 0
  const onClose = () => { closed++ }
  const props = subProps('detail-bg', prompt, {
    input: { label: '派工原标题', prompt }, status: 'done', durationMs: 34,
    presentationMeta: { ok: true, status: 'running', runId: run.id, background: true },
    result: '{"status":"completed","result":"RAW-RESULT"}', onClose,
  })

  await h.withMounted(e(SubagentToolDetail, props), async ({ container }) => {
    assert.ok([...container.querySelectorAll('*')].some((el) => el.childElementCount === 0 && el.textContent === prompt))
    assert.ok(container.textContent?.includes('派工原标题'))
    assert.ok(!container.textContent?.includes('RAW-RESULT'))
    assert.deepEqual(detailValues(container), {
      'Dispatch status': 'Dispatched', 'Dispatch duration': '34ms', 'Execution status': 'Running',
      'Execution duration': '18s', Model: 'gpt-5·high', 'Run ID': run.id,
      Branch: 'helmx/spawn-detail', Path: '/repo/worktree',
    })
    h.setRuns(1, [{ ...run, status: 'failed', nodes: [{ ...node, status: 'failed', durationMs: 3810 }] }])
    assert.deepEqual([detailValues(container)['Dispatch status'], detailValues(container)['Execution status'], detailValues(container)['Execution duration']], ['Dispatched', 'Failed', '3.8s'])
    await actClick(buttonByText(container, 'Open subagent conversation #11'))
    await actClick(buttonByText(container, 'Open run record'))
    assert.deepEqual([closed, h.log.drawers, h.log.workbenchParams], [2, [11], [{ runId: run.id }]])
  })
})

test('子代理历史详情不借用后续回合状态、累计耗时或模型输出', async () => {
  const child = makeConvSummary(11, { parentConversationId: 1, parentToolCallId: 'old-detail', status: 'working', runDurationMs: 321000, runStartedAt: 5000 })
  const h = createWorkflowHostHarness({ conversationId: 1, conversations: [parent, child], locale: 'en', serverNowMs: 25000 })
  await h.withMounted(e(SubagentToolDetail, subProps('old-detail', '旧任务', {
    status: 'done', durationMs: 44, result: '{"status":"completed","execution":{"conversationId":99}}', onClose() {},
  })), ({ container }) => {
    assert.deepEqual(detailValues(container), {
      'Tool call': 'Completed', 'Call duration': '44ms', 'Execution status': 'No record available',
      'Execution duration': 'No record available', Model: 'No record available',
    })
    assert.ok(container.textContent?.includes('#11') && !container.textContent.includes('#99'))
  })
  await h.withMounted(e(SubagentToolDetail, subProps('interrupted', '中断时没有回执', {
    input: { prompt: '中断时没有回执', isolation: 'worktree' }, status: 'unknown', onClose() {},
  })), ({ container }) => {
    const values = detailValues(container)
    assert.deepEqual([values['Tool call'], values['Execution status'], values['Requested isolation']], ['No record available', 'No record available', 'Worktree'])
  })
  await h.withMounted(e(SubagentToolDetail, subProps('old-detail', '同步执行', { startedAt: 2000, onClose() {} })), ({ container, rerender }) => {
    assert.deepEqual([detailValues(container)['Call duration'], detailValues(container)['Execution duration']], ['23s', '20s'])
    rerender(e(SubagentToolDetail, subProps('old-detail', '同步执行', { startedAt: 6000, onClose() {} })))
    assert.equal(detailValues(container)['Execution duration'], 'No record available')
  })
  await h.withMounted(e(SubagentToolDetail, subProps('old-bg', '已转后台', {
    status: 'done', durationMs: 57, presentationMeta: { ok: true, runId: 'wf_archived', background: true, status: 'running' }, onClose() {},
  })), async ({ container }) => {
    assert.deepEqual([detailValues(container)['Dispatch duration'], detailValues(container)['Execution status'], detailValues(container)['Execution duration']], ['57ms', 'No record available', 'No record available'])
    await actClick(buttonByText(container, 'Open run record'))
    assert.deepEqual(h.log.screens, ['screen:builtin:workflow/library?tab=runs&run=wf_archived'])
  })
})

test('工作流详情展示已记录节点的进度，并按运行记录是否已投影选择导航', async () => {
  const run = makeRun({ id: 'wf_graph', name: '图执行', kind: 'workflow', parentToolCallId: 'graph-detail', nodes: [
    makeWorkflowNode({ id: 'read', status: 'done' }), makeWorkflowNode({ id: 'build', status: 'running', label: '构建任务' }),
  ] })
  const h = createWorkflowHostHarness({ conversationId: 1, runsByConversation: { 1: [run] }, locale: 'en' })
  let closed = 0
  const props = { callId: 'graph-detail', toolName: 'SubagentWorkflow', status: 'done', conversationId: 1, onClose: () => { closed++ } }
  await h.withMounted(e(WorkflowToolDetail, props), async ({ container }) => {
    assert.ok(container.textContent?.includes('图执行'))
    assert.deepEqual(detailValues(container), { 'Execution status': 'Running', 'Recorded nodes': '1/2 completed', 'Run ID': run.id })
    assert.match(container.textContent ?? '', /readCompleted.*构建任务Running/s)
    h.setRuns(1, [{ ...run, status: 'aborted' }])
    assert.deepEqual(detailValues(container), { 'Execution status': 'Aborted', 'Recorded nodes': '1/2 completed', 'Run ID': run.id })
    await actClick(buttonByText(container, 'Open run record'))
    assert.deepEqual([closed, h.log.workbenchParams], [1, [{ runId: run.id }]])
  })
  await h.withMounted(e(WorkflowToolDetail, { ...props, callId: 'graph-old', presentationMeta: { ok: true, runId: 'wf_old', status: 'completed', label: '历史流程' } }), async ({ container }) => {
    assert.ok(container.textContent?.includes('历史流程'))
    assert.deepEqual(detailValues(container), { 'Execution status': 'Completed', 'Recorded nodes': 'No record available', 'Run ID': 'wf_old' })
    await actClick(buttonByText(container, 'Open run record'))
    assert.deepEqual([closed, h.log.screens], [2, ['screen:builtin:workflow/library?tab=runs&run=wf_old']])
  })
})

test('切换模型详情使用返回的有效模型和生效方式，缺少回执时只显示请求', async () => {
  const h = createWorkflowHostHarness({ conversationId: 1, locale: 'en' })
  let closed = 0
  const props = {
    callId: 'switch-detail', toolName: 'workflow_switch_model', conversationId: 1, status: 'done',
    input: { runId: 'wf_target', model: 'tier/senior', effort: 'high', restart: true }, onClose: () => { closed++ },
  }
  for (const [appliedMode, label] of [['live', 'Takes effect on the next model request'], ['restarted', 'Restarted in place'], ['idle', 'Saved for the next turn']] as const) {
    await h.withMounted(e(WorkflowSwitchModelToolDetail, { ...props, presentationMeta: {
      appliedMode, runId: 'wf_target', nodeId: 'agent-0', conversationId: 11, model: 'openai/gpt-5', ...(appliedMode === 'restarted' ? { attempt: 2 } : {}),
    } }), async ({ container }) => {
      assert.deepEqual(detailValues(container), {
        'Tool call': 'Completed', Model: 'gpt-5', 'How it takes effect': label,
        ...(appliedMode === 'restarted' ? { Attempt: '2' } : {}), 'Target conversation': '#11', 'Target node': 'agent-0', 'Run ID': 'wf_target',
      })
      if (appliedMode === 'restarted') await actClick(buttonByText(container, 'Open subagent conversation #11'))
    })
  }
  await h.withMounted(e(WorkflowSwitchModelToolDetail, { ...props, status: 'error', result: '{"appliedMode":"restarted","conversationId":99}' }), ({ container }) => {
    const values = detailValues(container)
    assert.deepEqual([values['Tool call'], values['How it takes effect'], values['Target conversation']], ['Failed', 'No record available', undefined])
    assert.match(values['Requested model'] ?? '', /senior.*high/)
    assert.deepEqual([closed, h.log.drawers], [1, [11]])
  })
})

test('时间线与工作台导航：主按钮开抽屉/工作台、无 run 静态不可点、外部子代理不虚构抽屉、动作按钮不冒泡', async () => {
  const child11 = makeConvSummary(11, { parentConversationId: 1, parentToolCallId: 'call-bg', status: 'working', doing: '正在跑测试' })
  const runs = [
    makeRun({ id: 'wf_bg', name: '后台任务', kind: 'subagent', parentToolCallId: 'call-bg', nodes: [makeWorkflowNode({ id: 'n', status: 'running', conversationId: 11, worktree: { path: '/wt/x', branch: 'helmx/x' } })] }),
    makeRun({ id: 'wf_nodes', name: '节点工作流', kind: 'workflow', status: 'completed', parentToolCallId: 'wf_call', nodes: [makeWorkflowNode({ id: 'n1', kind: 'action', label: '落盘报告', output: 'ok' })] }),
    makeRun({ id: 'wf_ext', name: '外部任务', kind: 'subagent', status: 'completed', parentToolCallId: 'ext_call', nodes: [makeWorkflowNode({ id: 'e1', executionId: 'pane-42' })] }),
  ]
  const h = createWorkflowHostHarness({ conversationId: 1, conversations: [parent, child11], runsByConversation: { 1: runs }, worktreeSlots, locale: 'en' })

  await h.withMounted(e(SubagentToolView, subProps('call-bg', '去修构建')), (ui) => {
    act(() => ui.container.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!.click())
    assert.deepEqual([h.log.drawers, h.log.screens], [[11], []])
  })

  h.log.drawers.length = 0
  await h.withMounted(e(WorkflowWorkbenchPanel, { conversation: parent }), async (ui) => {
    const mainBtn = ui.container.querySelector<HTMLButtonElement>('[data-run-id="wf_bg"] button.helmx-exec-card-main')!
    assert.equal(mainBtn.querySelectorAll('button').length, 0)
    act(() => mainBtn.click())
    assert.deepEqual(h.log.drawers, [11])
    h.log.drawers.length = 0
    assert.ok(ui.container.querySelector('[data-run-id="wf_bg"] .helmx-exec-card-actions .btn-danger') === null)
    const inspectBtn = buttonByText(ui.container.querySelector('[data-run-id="wf_bg"]')!, 'View changes')
    assert.ok(inspectBtn.classList.contains('chg-compact-slot-btn'))
    await actClick(inspectBtn)
    assert.deepEqual([h.log.workbenchTabs, h.log.workbenchParams, h.log.splitScreens, h.log.drawers], [['plugin:builtin:changes/changes'], [{ wt: 'local:/wt/x' }], [], []])
  })

  await h.withMounted(e(WorkflowToolView, { callId: 'wf_call', toolName: 'SubagentWorkflow', input: { script: 'x' }, status: 'done', conversationId: 1 }), (ui) => {
    act(() => ui.container.querySelector<HTMLElement>('button.helmx-timeline-row-body')!.click())
    assert.deepEqual([h.log.workbenchTabs.at(-1), h.log.workbenchParams.at(-1)], ['plugin:builtin:workflow/tasks', { runId: 'wf_nodes' }])
  })
  await h.withMounted(e(WorkflowToolView, { callId: 'wf_missing', toolName: 'SubagentWorkflow', input: { script: 'y' }, status: 'error', result: 'Invalid nodeId parameter', conversationId: 1 }), (ui) => {
    const body = ui.container.querySelector<HTMLElement>('.helmx-timeline-row-body')!
    // 调用自身失败且没有 run 可描述：只保留左侧红叉（含 Tooltip/读屏「Failed」），不出复述调用失败的红色状态灯
    const icon = ui.container.querySelector<HTMLElement>('.helmx-timeline-row[data-error] .helmx-timeline-row-icon')!
    assert.deepEqual([icon.getAttribute('title'), icon.getAttribute('aria-hidden'), icon.querySelector('.lucide-x') !== null, ui.container.querySelector('.helmx-status-light'), ui.container.querySelector('.lucide-workflow'), ui.container.querySelector('.helmx-timeline-row-summary')?.textContent], ['Failed', 'true', true, null, null, 'Invalid nodeId parameter'])
    assert.ok(ui.container.querySelector('.helmx-timeline-row button') === null && body.tagName === 'DIV' && body.getAttribute('aria-expanded') === null)
    const tabsBefore = h.log.workbenchTabs.length
    act(() => body.click())
    assert.ok(h.log.workbenchTabs.length === tabsBefore && ui.container.querySelector('details') === null && ui.container.textContent?.includes('Invalid nodeId parameter'))
  })
  await h.withMounted(e(SubagentToolView, subProps('ext_call', '外部任务', { status: 'done', presentationMeta: { ok: true, execution: { executionId: 'pane-42' } } })), (ui) => {
    act(() => ui.container.querySelector<HTMLElement>('button.helmx-timeline-row-body')!.click())
    assert.deepEqual([h.log.drawers, h.log.workbenchParams.at(-1)], [[], { runId: 'wf_ext' }])
  })
})

test('单卡后台子代理 Resume、工作台顶栏批量 Resume failed 与 runsStatus loading/error 状态', async () => {
  const child11 = makeConvSummary(11, { parentConversationId: 1, status: 'error' })
  const failedSub = makeRun({ id: 'wf_sub_fail', name: '子代理任务', kind: 'subagent', status: 'failed', resumable: true, error: '上游网关超时', nodes: [makeWorkflowNode({ id: 's0', status: 'failed', conversationId: 11 })] })
  let resolveRun: ((v: unknown) => void) | undefined
  const h1 = createWorkflowHostHarness({ conversationId: 1, conversations: [parent, child11], runsByConversation: { 1: [failedSub] }, locale: 'en', onAction: (_p, id) => (id === 'run' ? new Promise((r) => { resolveRun = r }) : undefined) })
  await h1.withMounted(e(WorkflowWorkbenchPanel, { conversation: parent }), async (ui) => {
    const findResume = () => [...ui.container.querySelectorAll<HTMLButtonElement>('.helmx-exec-card-actions button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent ?? '').includes('Resume'))
    const btn = findResume()!
    await act(async () => { btn.click(); btn.click() })
    assert.deepEqual(h1.log.actions.map((a) => [a.actionId, a.input]), [['run', { resumeFromRunId: 'wf_sub_fail', conversationId: 1 }]])
    assert.ok(btn.disabled && btn.querySelector('svg.spin-slow') !== null && h1.log.drawers.length === 0)
    await act(async () => { resolveRun?.({ run: { id: 'wf_sub_resumed' } }) })
    assert.ok(!btn.disabled && h1.log.notices.some((n) => n.message.includes('Resume initiated')))
    h1.setRuns(1, [{ ...failedSub, resumedByRunId: 'wf_sub_resumed' }])
    assert.equal(findResume(), undefined)
  })

  const batchRuns: WorkflowRunSummary[] = [
    makeRun({ id: 'wf_f1', name: '流 1', kind: 'workflow', status: 'failed', resumable: true, nodes: [makeWorkflowNode({ id: 'a', status: 'failed' })] }),
    makeRun({ id: 'wf_f2', name: '子 2', kind: 'subagent', status: 'failed', resumable: true, createdAt: 3, updatedAt: 4, nodes: [makeWorkflowNode({ id: 's', status: 'failed', conversationId: 11 })] }),
    makeRun({ id: 'wf_no', name: '不可恢复', kind: 'workflow', status: 'failed', resumable: false, createdAt: 5, updatedAt: 6, nodes: [] }),
    makeRun({ id: 'wf_other', name: '子会话失败', conversationId: 11, kind: 'workflow', status: 'failed', resumable: true, createdAt: 7, updatedAt: 8, nodes: [] }),
  ]
  let resolveBatch: ((v: unknown) => void) | undefined
  const h2 = createWorkflowHostHarness({ conversationId: 1, conversations: [parent, child11], runsByConversation: { 1: batchRuns }, locale: 'en', onAction: (_p, id) => (id === 'resume_failed' ? new Promise((r) => { resolveBatch = r }) : undefined) })
  await h2.withMounted(e(WorkflowWorkbenchPanel, { conversation: parent }), async (ui) => {
    const batchBtn = buttonByText(ui.container, 'Resume failed (2)')
    await act(async () => { batchBtn.click(); batchBtn.click() })
    assert.deepEqual(h2.log.actions.map((a) => [a.actionId, a.input]), [['resume_failed', { conversationId: 1 }]])
    assert.equal(batchBtn.disabled, true)
    const skipped = { runId: 'wf_no', reason: 'workflow_action_uncertain', kind: 'not_resumable' }
    const failed = { runId: 'wf_f2', reason: 'Target node is offline', kind: 'failed' }
    await act(async () => { resolveBatch?.({ resumed: [{ id: 'wf_r1' }], skipped: [skipped, failed] }) })
    assert.deepEqual(h2.log.notices.splice(0), [{
      tone: 'warning', message: 'Resume submitted for 1 run · Skipped 1 · Resume failed for 1 run',
      options: { body: 'Skipped wf_no: workflow_action_uncertain · Resume failed wf_f2: Target node is offline' },
    }])

    for (const [result, notice] of [
      [{ resumed: [], skipped: [skipped, failed] }, {
        tone: 'error', message: 'Skipped 1 · Resume failed for 1 run',
        options: { body: 'Skipped wf_no: workflow_action_uncertain · Resume failed wf_f2: Target node is offline' },
      }],
      [{ resumed: [], skipped: [skipped] }, { tone: 'warning', message: 'Skipped 1', options: { body: 'Skipped wf_no: workflow_action_uncertain' } }],
      [{ resumed: [], skipped: [] }, { tone: 'info', message: 'No failed runs to resume.' }],
      [{ resumed: [{ id: 'wf_r2' }], skipped: [] }, { tone: 'info', message: 'Resume submitted for 1 run' }],
      [{ unexpected: true }, { tone: 'error', message: 'Invalid resume_failed response payload' }],
    ]) {
      await actClick(batchBtn)
      await act(async () => { resolveBatch?.(result) })
      assert.deepEqual(h2.log.notices.splice(0), [notice])
    }
    h2.setRuns(1, batchRuns.map((r) => ({ ...r, resumedByRunId: 'wf_done' })))
    assert.equal([...ui.container.querySelectorAll('button')].some((b) => (b.textContent ?? '').includes('Resume failed')), false)
  })

  const StubPanel = (await importWorkflowClientModule('workbench.tsx', undefined, { realHooks: false, scope: 'status-states' }))['WorkflowWorkbenchPanel'] as React.ComponentType<Record<string, unknown>>
  for (const [docStatus, pattern, expectRetry] of [['loading', /Loading/, false], ['error', /Failed to sync task state/, true]] as const) {
    setWorkflowClientStub({ docValue: undefined, docStatus, conversations: [parent] })
    const hs = createWorkflowHostHarness({ conversationId: 1, conversations: [parent], locale: 'en' })
    await hs.withMounted(e(StubPanel, { conversation: parent }), (ui) => {
      assert.match(ui.container.textContent!, pattern)
      if (expectRetry) assert.ok(buttonByText(ui.container, 'Retry') !== undefined)
    })
  }
})

test('防撑爆与元信息契约：helmx/spawn-* 紧凑徽章与短号、手工分支全名、同步 worktree 与 descriptor.id 判定', async () => {
  const c502 = makeConvSummary(502, { parentConversationId: 1, parentToolCallId: 'call-managed', profileId: 'code2', status: 'working', title: '大纲高亮精确到标题节' })
  const c503 = makeConvSummary(503, { parentConversationId: 1, parentToolCallId: 'call-custom', profileId: 'reviewer', status: 'idle', title: '语义分支任务' })
  const c601 = makeConvSummary(601, { parentConversationId: 1, parentToolCallId: 'call-sync-aborted', status: 'idle' })
  const c701 = makeConvSummary(701, { parentConversationId: 1, parentToolCallId: 'call-meta-wt', status: 'idle' })
  const runs = [
    makeRun({ id: 'wf_managed', name: '大纲高亮精确到标题节', kind: 'subagent', parentToolCallId: 'call-managed', nodes: [makeWorkflowNode({ id: 'n1', status: 'running', conversationId: 502, cached: true, attempt: 2, gateCommand: 'pnpm test', gate: { ok: true, exitCode: 0, output: '' }, model: 'openai/glm-5', tokens: 2400, worktree: { path: '/repo/.helmx-worktrees/ef72f001', branch: 'helmx/spawn-ef72f001' } })] }),
    makeRun({ id: 'wf_custom', name: '语义分支任务', kind: 'subagent', status: 'completed', createdAt: 3, updatedAt: 4, parentToolCallId: 'call-custom', nodes: [makeWorkflowNode({ id: 'n2', conversationId: 503, worktree: { path: '/repo/.helmx-worktrees/oauth', branch: 'feat/oauth-flow' } })] }),
    makeRun({ id: 'wf_multi', name: '并行验收流', kind: 'workflow', status: 'completed', createdAt: 5, updatedAt: 6, parentToolCallId: 'call-wf', nodes: [makeWorkflowNode({ id: 's1', kind: 'action', label: 'build' })] }),
  ]
  const h = createWorkflowHostHarness({ conversationId: 1, conversations: [parent, c502, c503, c601, c701], runsByConversation: { 1: runs }, worktreeSlots, locale: 'en' })

  await h.withMounted(e(SubagentToolView, subProps('call-managed', '大纲高亮精确到标题节')), (ui) => {
    const wt = ui.container.querySelector('.wf-wt-badge')!
    assert.ok(wt.classList.contains('wf-wt-badge-compact') && wt.textContent?.trim() === '' && /helmx\/spawn-ef72f001/.test(wt.getAttribute('title') ?? '') && /\/repo\/\.helmx-worktrees\/ef72f001/.test(wt.getAttribute('title') ?? ''))
    const actions = ui.container.querySelectorAll('.helmx-timeline-row-actions button')
    assert.ok(actions.length === 1 && actions[0]?.closest('.helmx-timeline-row-action') !== null && ui.container.querySelector('.helmx-timeline-row button.helmx-timeline-row-body') !== null && ui.container.querySelector('.helmx-timeline-row button.helmx-timeline-row-disclosure') === null)
    const btns = [...ui.container.querySelectorAll('.helmx-timeline-row button')]
    assert.equal(btns.some((b) => btns.some((o) => o !== b && b.contains(o))), false)
  })
  await h.withMounted(e(SubagentToolView, subProps('call-custom', '语义分支任务', { status: 'done' })), (ui) => {
    const wt = ui.container.querySelector('.wf-wt-badge')!
    assert.ok(!wt.classList.contains('wf-wt-badge-compact') && wt.querySelector('.wf-wt-branch')?.textContent === 'feat/oauth-flow' && wt.closest('.helmx-timeline-row-secondary') !== null && ui.container.querySelector('.helmx-timeline-row')?.hasAttribute('data-stacked'))
  })
  await h.withMounted(e(WorkflowToolView, { callId: 'call-wf', toolName: 'SubagentWorkflow', input: { script: 'return 1' }, status: 'done', conversationId: 1 }), (ui) => {
    assert.equal(ui.container.querySelectorAll('.helmx-timeline-row button.helmx-timeline-row-disclosure').length, 0)
  })
  await h.withMounted(e(WorkflowWorkbenchPanel, { conversation: parent }), (ui) => {
    const card = ui.container.querySelector('[data-run-id="wf_managed"]')!
    const header = card.querySelector('.helmx-exec-card-header')!
    const meta = card.querySelector('.helmx-exec-card-meta')!
    for (const hidden of ['helmx/spawn-ef72f001', 'Cached', 'Gate passed']) assert.equal(header.textContent?.includes(hidden), false)
    assert.equal(card.querySelectorAll('button[aria-expanded]').length, 1)
    for (const re of [/Cached/, /Try #2/, /Gate passed/]) assert.match(meta.textContent ?? '', re)
    const modelBadge = meta.querySelector('.helmx-model-badge.badge.badge-neutral.mono')!
    assert.deepEqual([modelBadge.textContent, modelBadge.getAttribute('title')], ['glm-5', 'openai/glm-5'])
    const stats = meta.querySelector('.wf-node-stats')!
    assert.ok(!stats.textContent?.includes('glm-5') && /2\.4k tok/.test(stats.textContent ?? '') && card.querySelector('[aria-label="Clean up isolated worktree"]') === null)
    const mWt = card.querySelector('.helmx-exec-card-meta .wf-node-worktree')!
    const cWt = ui.container.querySelector('[data-run-id="wf_custom"] .helmx-exec-card-meta .wf-node-worktree')!
    assert.deepEqual([mWt.querySelector('.mono')?.textContent, cWt.querySelector('.mono')?.textContent], ['ef72f001', 'feat/oauth-flow'])
    assert.ok(/helmx\/spawn-ef72f001/.test(mWt.getAttribute('title') ?? '') && /\/repo\/\.helmx-worktrees\/ef72f001/.test(mWt.getAttribute('title') ?? '') && /feat\/oauth-flow/.test(cWt.getAttribute('title') ?? ''))
  })

  await h.withMounted(e(SubagentToolView, subProps('call-sync-aborted', '同步隔离任务', {
    input: { prompt: '同步隔离任务', isolation: 'worktree', background: false }, status: 'error',
    presentationMeta: { ok: false, status: 'aborted', execution: { nodeId: 'local', conversationId: 601, effectiveCwd: '/repo/.helmx-worktrees/sync-601', worktree: { id: 'local:/repo/.helmx-worktrees/sync-601', path: '/repo/.helmx-worktrees/sync-601', branch: 'helmx/spawn-sync601' } } },
  })), async (ui) => {
    const light = ui.container.querySelector('.helmx-timeline-row-light .helmx-status-light')!
    const inspectBtn = ui.container.querySelector<HTMLButtonElement>('.helmx-timeline-row-actions [aria-label="View changes: helmx/spawn-sync601"]')!
    assert.ok(/Aborted/.test(light.closest('.helmx-timeline-row-light')?.textContent ?? '') && ui.container.querySelector('.wf-wt-badge') !== null && inspectBtn.textContent?.trim() === '')
    await actClick(inspectBtn)
    assert.deepEqual([h.log.workbenchTabs, h.log.workbenchParams, h.log.splitScreens, h.log.drawers], [['plugin:builtin:changes/changes'], [{ wt: 'local:/repo/.helmx-worktrees/sync-601' }], [], []])
  })
  await h.withMounted(e(SubagentToolView, subProps('call-meta-wt', '元数据判定受管工作树', {
    input: { prompt: '元数据判定受管工作树', isolation: 'worktree' }, status: 'done',
    presentationMeta: { ok: true, status: 'completed', execution: { nodeId: 'local', conversationId: 701, worktree: { id: 'local:/repo/.helmx-worktrees/meta-701', path: '/repo/.helmx-worktrees/meta-701', branch: 'worker/custom-managed-name' } } },
  })), (ui) => {
    const wt = ui.container.querySelector('.wf-wt-badge')!
    assert.ok(wt.classList.contains('wf-wt-badge-compact') && wt.textContent?.trim() === '')
  })
})

test('aborted 卡片：resumable=false 隐藏续跑并展示双语原因与 warn 色调；resumable=true 续跑且报错标签为续跑失败', async () => {
  const runs = [
    makeRun({ id: 'wf_abort_no', name: '不可续跑部署流', kind: 'workflow', status: 'aborted', resumable: false, nonResumableCode: 'workflow_action_uncertain', error: 'Workflow aborted.', createdAt: 10, updatedAt: 20, settledAt: 20, nodes: [makeWorkflowNode({ id: 'action-0', kind: 'action', status: 'aborted', label: 'docker-up', startedAt: 11, settledAt: 20, durationMs: 9, error: 'Workflow aborted.' })] }),
    makeRun({ id: 'wf_abort_ok', name: '可续跑调研流', kind: 'workflow', status: 'aborted', resumable: true, error: 'Workflow aborted.', createdAt: 30, updatedAt: 40, settledAt: 40, nodes: [makeWorkflowNode({ id: 'agent-0', status: 'aborted', label: 'research', startedAt: 31, settledAt: 40, durationMs: 9, error: 'Workflow aborted.' })] }),
    makeRun({ id: 'wf_sub_no_handle', name: '未建连子代理', kind: 'subagent', status: 'aborted', resumable: false, nonResumableCode: 'missing_execution_handle', error: '后台子代理执行已取消', createdAt: 5, updatedAt: 6, settledAt: 6, nodes: [makeWorkflowNode({ id: 'subagent-0', status: 'aborted', label: '未建连子代理', startedAt: 5, settledAt: 6, durationMs: 1, error: '后台子代理执行已取消' })] }),
  ]
  let failResume = false
  const h = createWorkflowHostHarness({
    conversationId: 1, conversations: [parent], runsByConversation: { 1: runs }, locale: 'zh-CN',
    onAction: (_p, id) => { if (id === 'run' && failResume) throw new Error('resume rejected'); return id === 'run' ? { run: { id: 'wf_resumed_1' } } : undefined },
  })
  await h.withMounted(e(WorkflowWorkbenchPanel, { conversation: parent }), async (ui) => {
    const noCard = ui.container.querySelector('[data-run-id="wf_abort_no"]')!
    assert.equal([...noCard.querySelectorAll('.helmx-exec-card-actions button')].some((b) => (b.getAttribute('aria-label') ?? b.textContent ?? '').includes('续跑')), false)
    const noToggle = noCard.querySelector<HTMLButtonElement>('.helmx-exec-card-main[aria-expanded]')!
    if (noToggle.getAttribute('aria-expanded') !== 'true') await actClick(noToggle)
    assert.ok(noCard.textContent!.includes('不可续跑（含未确认完成或失败的非幂等步骤，可能已产生外部副作用）'))
    await actClick(noCard.querySelector<HTMLButtonElement>('.helmx-exec-card-nested .helmx-exec-card-main[aria-expanded]')!)
    assert.ok(noCard.querySelector('.wf-node-details .callout-warn') !== null && noCard.querySelector('.wf-node-details .callout-error') === null)

    const resumeBtn = buttonByText(ui.container.querySelector('[data-run-id="wf_abort_ok"] .helmx-exec-card-actions')!, '续跑')
    await actClick(resumeBtn)
    assert.deepEqual(h.log.actions.map((a) => [a.actionId, a.input]), [['run', { resumeFromRunId: 'wf_abort_ok', conversationId: 1 }]])
    failResume = true
    await actClick(resumeBtn)
    assert.ok(h.log.notices.at(-1)?.tone === 'error' && h.log.notices.at(-1)?.message.includes('续跑失败'))

    const subCard = ui.container.querySelector('[data-run-id="wf_sub_no_handle"]')!
    assert.equal(subCard.querySelectorAll('.helmx-exec-card-actions button[aria-label="续跑"]').length, 0)
    await actClick(subCard.querySelector<HTMLButtonElement>('.helmx-exec-card-main[aria-expanded]')!)
    assert.ok(subCard.textContent!.includes('不可续跑（停止前尚未建立子会话，请直接重新发起）') && subCard.querySelector('.wf-node-details .callout-warn') !== null)
  })
})

test('workflow activity preview follows inspected node progress and settlement from the run signal', async () => {
  const client = await importWorkflowClientModule('library.tsx', undefined, { realHooks: true })
  const Preview = client['WorkflowActivityPreview'] as React.ComponentType<Record<string, unknown>>
  const first = makeWorkflowNode({ id: 'first', label: 'Prepare workspace', status: 'done' })
  const second = makeWorkflowNode({ id: 'second', label: 'Verify changes', status: 'running' })
  let run = makeRun({ id: 'wf_preview', name: 'Regression checks', status: 'running', nodes: [first, second] })
  const signalKey = 'builtin:workflow/runs-signal'
  const h = createWorkflowHostHarness({
    conversationId: 1, locale: 'en', pluginDocs: { [signalKey]: { rev: 1 } },
    onAction: (_pluginId, id, input) => {
      assert.equal(id, 'inspect')
      assert.deepEqual(input, { runId: 'wf_preview' })
      return { run }
    },
  })
  await h.withMounted(e(Preview, { surface: 'screen', params: { run: run.id } }), async ({ container }) => {
    await act(async () => {})
    assert.match(container.textContent ?? '', /1\/2 completed/)
    assert.ok(container.querySelector('[aria-label="Running"]'))
    assert.match(container.textContent ?? '', /Verify changes/)
    assert.ok(container.querySelector('button') === null)
    run = { ...run, status: 'completed', updatedAt: 20, settledAt: 20, nodes: [first, { ...second, status: 'done' }] }
    await act(async () => h.setPluginDoc(signalKey, { rev: 2 }))
    assert.match(container.textContent ?? '', /2\/2 completed/)
    assert.ok(container.querySelector('[aria-label="Completed"]'))
    assert.equal(h.log.actions.length, 2)
  })
})
