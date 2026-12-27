/** builtin:workflow 运行卡片、计时模型、恢复策略、模型徽章与懒加载 inspect 测试。 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { waitFor } from '@helmx/test-kit'
import type { ConversationSummary } from '@helmx/protocol'
import {
  React, act, actClick, createWorkflowHostHarness, findButtonByText, findExactButton, flushAct,
  importWorkflowModels, loadWorkflowComponents, makeConvSummary, makeWorkflowNode as node,
  makeWorkflowRunSummary as run, mountSharedPluginNamespaces,
} from './helpers/workflow-client-harness.js'

const e = React.createElement
mountSharedPluginNamespaces({ realHooks: true })
const m = await importWorkflowModels()
const { WorkflowWorkbenchPanel } = await loadWorkflowComponents('workbench.tsx')
const summary = (id: number, status: ConversationSummary['status'], parent?: number): ConversationSummary =>
  makeConvSummary(id, { status, ...(parent !== undefined ? { parentConversationId: parent } : {}) })

test('纯逻辑：Phase 分组 / 日志 / 统计 / 模型聚合 / 恢复与重放策略 / 计时与实时摘要', () => {
  const sections = m.buildWorkflowPhaseSections(run({
    status: 'running', phases: [{ title: '调研', detail: '收集资料' }, { title: '实现', detail: '编码' }, { title: '验收' }],
    nodes: [node({ id: 'a', status: 'done', conversationId: 11, phaseTitle: '调研' }), node({ id: 'b', kind: 'action', status: 'done', label: '落盘', phaseTitle: '调研' }), node({ id: 'c', status: 'running', executionId: 'pane-9', phaseTitle: '实现' }), node({ id: 'd', status: 'pending' })],
  }), 'en')
  assert.deepEqual(sections.map((s) => [s.title, s.status]), [['调研', 'done'], ['实现', 'working'], ['验收', 'pending'], ['Other Steps', 'pending']])
  assert.deepEqual([sections[0]!.doneCount, sections[3]!.nodes.map((n) => n.id).join(',')], [2, 'd'])
  const bare = m.buildWorkflowPhaseSections(run({ status: 'aborted', nodes: [node({ id: 'a', status: 'aborted' })] }))
  assert.deepEqual([bare.length, bare[0]!.title, bare[0]!.status, m.buildWorkflowPhaseSections(run({ status: 'completed', nodes: [node({ id: 'a', status: 'done' }), node({ id: 'b', status: 'pending' })] }))[0]!.status], [1, '', 'aborted', 'pending'])

  assert.deepEqual(m.extractWorkflowLogs(run({ progress: [{ at: 1, kind: 'phase', index: 0, title: '调研' }, { at: 2, kind: 'log', message: '开始扫描' }, { at: 3, kind: 'log', message: '发现 3 个文件' }] })).map((l) => [l.at, l.message]), [[2, '开始扫描'], [3, '发现 3 个文件']])
  assert.deepEqual([m.formatNodeStats(node({ id: 'a', model: 'openai/glm-5', tokens: 1500 })), m.formatNodeStats(node({ id: 'b', model: 'glm-5', tokens: 500 })), m.formatNodeStats(node({ id: 'c', tokens: 0 }))], [['1.5k tok'], ['500 tok'], []])

  for (const [n, c, exp] of [
    [node({ id: 'act', kind: 'action', model: 'openai/gpt-5' }), makeConvSummary(1, { model: 'openai/gpt-5' }), undefined],
    [node({ id: 'ag1', model: 'tier/fast' }), makeConvSummary(11, { model: 'openai/gpt-5' }), 'openai/gpt-5'],
    [node({ id: 'ag2' }), makeConvSummary(12, { model: 'anthropic/claude-sonnet-4-5' }), 'anthropic/claude-sonnet-4-5'],
    [node({ id: 'ag3', model: 'openai/o3' }), undefined, 'openai/o3'],
    [node({ id: 'ag4', model: '   ' }), makeConvSummary(13, { model: ' ' }), undefined],
  ] as const) assert.equal(m.resolveNodeModel(n, c), exp)

  const convMap = new Map([[11, makeConvSummary(11, { model: 'openai/gpt-5' })], [12, makeConvSummary(12, { model: 'anthropic/claude-sonnet-4-5' })]])
  assert.deepEqual(m.resolveRunModels(run({ nodes: [node({ id: 'act', kind: 'action', model: 'ignored/model' }), node({ id: 'a', conversationId: 11, model: 'tier/fast' }), node({ id: 'b', conversationId: 11, model: 'openai/gpt-5' }), node({ id: 'c', conversationId: 12 }), node({ id: 'd', model: 'google/gemini-2.5-pro' })] }), convMap), ['openai/gpt-5', 'anthropic/claude-sonnet-4-5', 'google/gemini-2.5-pro'])
  assert.deepEqual([m.resolveRunModels(run({ phases: [{ title: 'Plan', model: 'anthropic/claude-opus-4-5' }, { title: 'Exec', model: 'anthropic/claude-opus-4-5' }], nodes: [] })), m.resolveRunModels(run({ nodes: [node({ id: 'act', kind: 'action' })] }))], [['anthropic/claude-opus-4-5'], []])

  for (const [r, exp] of [
    [run({ status: 'failed', resumable: true }), true], [run({ status: 'failed', resumable: false }), false], [run({ status: 'failed' }), false],
    [run({ status: 'aborted', resumable: true }), true], [run({ status: 'aborted', resumable: false }), false], [run({ status: 'aborted' }), false],
    [run({ status: 'failed', resumable: true, resumedByRunId: 'wf_next' }), false], [run({ status: 'aborted', resumable: true, resumedByRunId: 'wf_next' }), false],
    [run({ status: 'failed', resumable: true, kind: 'subagent' }), false], [run({ status: 'completed' }), false],
  ] as const) assert.equal(m.canResumeWorkflowRun(r), exp)
  for (const [r, exp] of [
    [run({ kind: 'subagent', status: 'failed', resumable: true }), true], [run({ kind: 'subagent', status: 'failed', resumable: false }), false],
    [run({ kind: 'subagent', status: 'aborted', resumable: true }), true], [run({ kind: 'subagent', status: 'aborted', resumable: false }), false],
    [run({ kind: 'subagent', status: 'aborted', nodes: [node({ id: 's', conversationId: 11 })] }), false],
    [run({ kind: 'subagent', status: 'failed', resumable: true, resumedByRunId: 'wf_2' }), false],
  ] as const) assert.equal(m.canResumeSubagentRun(r), exp)
  assert.deepEqual([m.canReplayWorkflowRun(run({ status: 'completed', kind: 'workflow' })), m.canReplayWorkflowRun(run({ status: 'completed', kind: 'subagent' })), m.canReplayWorkflowRun(run({ status: 'failed' }))], [true, false, false])

  const skipped = [{ runId: 'wf_3', reason: 'workflow_action_uncertain', kind: 'not_resumable' }, { runId: 'wf_4', reason: 'node offline', kind: 'failed' }]
  const resumed = [{ id: 'wf_1', notify: 'never' }, { id: 'wf_2' }]
  assert.deepEqual(m.parseResumeFailedResult({ resumed, skipped }), { resumed, skipped })
  assert.deepEqual(m.parseResumeFailedResult({ resumed: [], skipped: [] }), { resumed: [], skipped: [] })
  for (const bad of [undefined, { resumed: [] }, { resumed: [{ name: 'no-id' }], skipped: [] }, { resumed: [], skipped: [{ runId: 'wf_x' }] }, { resumed: [], skipped: [{ ...skipped[0], kind: 'unknown' }] }]) assert.equal(m.parseResumeFailedResult(bad), undefined)

  const t0 = 1_700_000_000_000
  const timing = m.summarizeWorkflowTiming(run({ status: 'completed', createdAt: t0, settledAt: t0 + 10_000, nodes: [node({ id: 'a', durationMs: 3_000 }), node({ id: 'b', durationMs: 4_000 })] }))
  assert.deepEqual([
    m.resolveRunElapsedMs(run({ status: 'running', createdAt: t0 }), t0 + 4_000), m.resolveRunElapsedMs(run({ status: 'running', createdAt: t0 })),
    m.resolveRunElapsedMs(run({ status: 'completed', createdAt: 1_000, settledAt: 31_000, updatedAt: 99_000 }), t0),
    m.resolveNodeElapsedMs(node({ id: 'a', status: 'running', startedAt: t0 }), t0 + 5_000), m.resolveNodeElapsedMs(node({ id: 'b', status: 'done', durationMs: 800 })),
    timing.wallElapsedMs, timing.nodeTotalDurationMs, timing.measuredNodeCount,
  ], [4_000, undefined, 30_000, 5_000, 800, 10_000, 7_000, 2])

  const snippetCases: Array<[Parameters<typeof m.resolveNodeStatusSnippet>[0], 'en' | 'zh-CN', unknown]> = [
    [{ status: 'working', runNode: node({ id: 'x', phaseTitle: '编译项目' }) }, 'en', { text: '编译项目' }],
    [{ status: 'aborted', runNode: node({ id: 'x', status: 'aborted' }) }, 'en', { text: 'Aborted', isError: false }],
    [{ status: 'aborted', runNode: node({ id: 'x', status: 'aborted', error: 'Workflow aborted.' }) }, 'en', { text: 'Workflow aborted.', isError: false }],
    [{ status: 'aborted', run: run({ status: 'failed', error: 'Sibling fatal' }), runNode: node({ id: 'x', status: 'aborted' }) }, 'en', { text: 'Aborted', isError: false }],
    [{ status: 'done', runNode: node({ id: 'slim-step', status: 'done', outputPreview: '## 结论\n\n步骤一已完成' }) }, 'en', { tag: 'Output', text: '步骤一已完成' }],
    [{ status: 'done', runNode: node({ id: 'slim-preview', status: 'done', outputPreview: '步骤二实质结果' }) }, 'zh-CN', { tag: '输出', text: '步骤二实质结果' }],
  ]
  for (const [input, locale, expected] of snippetCases) assert.deepEqual(m.resolveNodeStatusSnippet(input, locale), expected)
  for (const [raw, exp] of [
    ['## 总结报告\n\n- **通过**：核心逻辑已对齐 `outputPreview`', '通过：核心逻辑已对齐 outputPreview'],
    ['```json\n{"ok":true}\n```\n\n最终验收通过', '最终验收通过'], ['### 仅标题输出', '仅标题输出'],
    ['```ts\nconst ok = true\n```', 'const ok = true'], ['<structured_output_contract>schema</structured_output_contract>\n\n实质输出', '实质输出'],
  ] as const) assert.equal(m.extractCleanPreviewLine(raw), exp)
})

test('DOM：同源有效状态不假完成、零 Emoji 无分屏按钮；瘦身 run 折叠零 inspect 请求并按需缓存重试', async () => {
  const wfRun = run({
    id: 'wf_straggler', kind: 'workflow', name: 'hello-orchestra', status: 'completed', parentToolCallId: 'call-x',
    phases: [{ title: '调研' }, { title: '实现' }], progress: [{ at: 2_000, kind: 'log', message: '开始调研' }],
    nodes: [node({ id: 'a', status: 'done', conversationId: 11, label: '调研员', phaseTitle: '调研', cached: true, worktree: { path: '/wt/hello', branch: 'helmx/wf-hello' }, tokens: 1200, output: '调研结论：可行' }), node({ id: 'b', kind: 'action', status: 'done', label: '落盘报告', phaseTitle: '实现', output: 'ok' })],
    result: { report: 'docs/report.md' },
  })
  const h1 = createWorkflowHostHarness({ conversationId: 1, conversations: [summary(1, 'idle'), makeConvSummary(11, { status: 'working', parentConversationId: 1, doing: '后台补测试' })], runsByConversation: { 1: [wfRun] }, locale: 'en' })
  await h1.withMounted(e(WorkflowWorkbenchPanel, { conversation: summary(1, 'idle') }), async (ui) => {
    await actClick(ui.container.querySelector<HTMLButtonElement>('.helmx-exec-card-main[aria-expanded]')!)
    const html = ui.container.innerHTML
    assert.match(html, /Self: Completed; subtree aggregate: Running/)
    for (const token of ['调研', '开始调研', 'Cached', 'helmx/wf-hello', 'docs/report.md']) assert.ok(html.includes(token))
    assert.ok(!html.includes('>Action<') && !html.includes('subagent-split-btn') && !html.includes('workbench-split-btn') && !/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(html))
  })

  const slimRun = run({ id: 'wf_slim', kind: 'workflow', name: '瘦身工作流', status: 'completed', hasResult: true, resultPreview: '{"summary":"预览"}', nodes: [node({ id: 'a', label: '步 1' })] })
  let failOnce = true
  const h2 = createWorkflowHostHarness({
    conversationId: 1, conversations: [summary(1, 'idle')], runsByConversation: { 1: [slimRun] }, locale: 'en',
    onAction: (_p, id) => { if (id !== 'inspect') return undefined; if (failOnce) { failOnce = false; throw new Error('inspect 暂时失败') } return { run: { ...slimRun, result: { summary: '完整结果数据', detail: [1, 2, 3] } } } },
  })
  await h2.withMounted(e(WorkflowWorkbenchPanel, { conversation: summary(1, 'idle') }), async (ui) => {
    const inspectCount = () => h2.log.actions.filter((a) => a.actionId === 'inspect').length
    const runToggle = ui.container.querySelector<HTMLButtonElement>('.helmx-exec-card-main[aria-expanded]')!
    assert.deepEqual([runToggle.getAttribute('aria-expanded'), inspectCount()], ['false', 0])
    await actClick(runToggle)
    assert.ok(ui.container.textContent!.includes('{"summary":"预览"}') && inspectCount() === 0)
    await actClick(findButtonByText(ui.container.querySelector('.wf-result-box')!, 'Expand'))
    await waitFor(() => ui.container.textContent!.includes('inspect 暂时失败'))
    assert.equal(inspectCount(), 1)
    await actClick(findExactButton(ui.container, 'Retry'))
    await waitFor(() => ui.container.textContent!.includes('完整结果数据'))
    assert.equal(inspectCount(), 2)
    await actClick(findButtonByText(ui.container, 'Collapse'))
    await actClick(findButtonByText(ui.container.querySelector('.wf-result-box')!, 'Expand'))
    assert.ok(ui.container.textContent!.includes('完整结果数据') && inspectCount() === 2)
  })
})

test('工作台的静默续跑和断点重放保留执行请求，成功后不弹通知', async () => {
  const owner = summary(1, 'idle')
  const failed = run({ id: 'wf_silent_failed', kind: 'workflow', conversationId: owner.id, status: 'failed', resumable: true, notify: 'never' })
  const completed = run({ id: 'wf_silent_completed', kind: 'workflow', conversationId: owner.id, status: 'completed', notify: 'never' })
  const h = createWorkflowHostHarness({
    conversationId: owner.id, conversations: [owner], runsByConversation: { [owner.id]: [failed, completed] }, locale: 'en',
    onAction: (_plugin, action) => action === 'run' ? { run: { id: 'wf_silent_new', notify: 'never' } } : undefined,
  })
  await h.withMounted(e(WorkflowWorkbenchPanel, { conversation: owner }), async ({ container }) => {
    await actClick(container.querySelector<HTMLButtonElement>('[data-run-id="wf_silent_failed"] button[aria-label="Resume"]')!)
    await actClick(container.querySelector<HTMLButtonElement>('[data-run-id="wf_silent_completed"] button[aria-label="Checkpoint replay"]')!)
    await waitFor(() => document.querySelector('.wf-replay-popover') !== null)
    await actClick(findExactButton(document.querySelector('.wf-replay-popover')!, 'Start replay'))
    assert.deepEqual(h.log.actions.filter(({ actionId }) => actionId === 'run').map(({ input }) => input), [
      { resumeFromRunId: failed.id, conversationId: owner.id },
      { resumeFromRunId: completed.id, conversationId: owner.id },
    ])
    assert.deepEqual(h.log.notices, [])
  })
})

test('DOM：MarkdownView 渲染（run/prompt/string output）与 gate/JSON/Shell pre 展示；切换会话重置折叠态', async () => {
  const mdRun42 = run({ id: 'wf_md', kind: 'workflow', name: 'Markdown 结果工作流', conversationId: 42, status: 'completed', hasResult: true, result: '结论见 [conversations.ts:137](/root/code/.helmx-worktrees/helm-bbcc88d1/packages/cli/src/commands/conversations.ts:137)', nodes: [node({ id: 'a', label: '核查' })] })
  const hMd42 = createWorkflowHostHarness({ conversationId: 42, conversations: [summary(42, 'idle')], runsByConversation: { 42: [mdRun42] }, locale: 'en' })
  await hMd42.withMounted(e(WorkflowWorkbenchPanel, { conversation: summary(42, 'idle') }), async (ui) => {
    await actClick(ui.container.querySelector<HTMLButtonElement>('.helmx-exec-card-main[aria-expanded]')!)
    await actClick(findButtonByText(ui.container.querySelector('.wf-result-box')!, 'Expand'))
    const md = ui.container.querySelector<HTMLElement>('[data-testid="markdown-view"]')!
    assert.ok(md.classList.contains('wf-result-markdown') && md.classList.contains('msg-ai-body') && md.getAttribute('data-conversation-id') === '42')
  })

  const richRun = run({
    id: 'wf_node_md', kind: 'workflow', name: 'Markdown 校验流', status: 'completed', result: '## 工作流报告\n\n- **全部完成** `report.md`',
    nodes: [
      node({ id: 'agent-1', conversationId: 11, label: '审查员', prompt: '### 任务目标\n\n- **检查** `src/app.ts`', output: '## 节点输出\n\n- **通过** `ok`', gateCommand: 'pnpm test', gate: { ok: true, exitCode: 0, output: 'all passed' } }),
      node({ id: 'action-1', kind: 'action', label: '结构化动作', output: { passed: 3, failed: 0 } }),
      node({ id: 'action-2', kind: 'action', label: '远程 Shell 动作', output: { ok: true, exitCode: 0, output: 'magpie Pulling\nDone\n' } }),
    ],
  })
  const hRich = createWorkflowHostHarness({ conversationId: 1, conversations: [summary(1, 'idle'), makeConvSummary(11, { parentConversationId: 1, status: 'idle', title: '子代理节点' })], runsByConversation: { 1: [richRun] }, locale: 'en' })
  await hRich.withMounted(e(WorkflowWorkbenchPanel, { conversation: summary(1, 'idle') }), async (ui) => {
    await actClick(ui.container.querySelector<HTMLButtonElement>('.helmx-exec-card-main[aria-expanded]')!)
    await actClick(findButtonByText(ui.container.querySelector('.wf-result-box')!, 'Expand'))
    const resMd = ui.container.querySelector('.wf-result-box [data-testid="markdown-view"].msg-ai-body.wf-result-markdown')!
    assert.deepEqual([resMd.getAttribute('data-conversation-id'), resMd.querySelector('h2')?.textContent, resMd.querySelector('li strong')?.textContent, resMd.querySelector('li code')?.textContent], ['1', '工作流报告', '全部完成', 'report.md'])

    const agentToggle = ui.container.querySelector<HTMLButtonElement>('.wf-phase-nodes .helmx-exec-card-disclosure[aria-expanded]')!
    await actClick(agentToggle)
    const agentCard = agentToggle.closest('.helmx-exec-card')!
    const mdBoxes = [...agentCard.querySelectorAll('[data-testid="markdown-view"].msg-ai-body.wf-result-markdown.wf-node-md-box')]
    assert.deepEqual([mdBoxes.length, mdBoxes.map((el) => el.getAttribute('data-conversation-id'))], [2, ['11', '11']])
    assert.deepEqual([mdBoxes[0]!.querySelector('h3')?.textContent, mdBoxes[0]!.querySelector('strong')?.textContent, mdBoxes[1]!.querySelector('h2')?.textContent, mdBoxes[1]!.querySelector('strong')?.textContent, mdBoxes[1]!.querySelector('code')?.textContent], ['任务目标', '检查', '节点输出', '通过', 'ok'])
    assert.deepEqual([...agentCard.querySelectorAll('pre.code-block-pre.wf-pre code')].map((el) => el.textContent), ['pnpm test', 'all passed'])

    const actBtn = findButtonByText(ui.container.querySelector('.wf-phase-nodes')!, '结构化动作')
    await actClick(actBtn)
    const actCard = actBtn.closest('.helmx-exec-card')!
    assert.ok(actCard.querySelectorAll('.wf-node-md-box').length === 0 && /"passed": 3/.test(actCard.querySelector('pre.code-block-pre.wf-pre code')?.textContent ?? ''))
    const shBtn = findButtonByText(ui.container.querySelector('.wf-phase-nodes')!, '远程 Shell 动作')
    await actClick(shBtn)
    assert.equal(shBtn.closest('.helmx-exec-card')!.querySelector('pre.code-block-pre.wf-pre code')?.textContent, 'magpie Pulling\nDone')
  })

  const [conv1, conv2] = [summary(1, 'idle'), summary(2, 'idle')]
  const mkDone = (c: number, id: string, result: string) => run({ id, name: `flow-${c}`, conversationId: c, kind: 'workflow', status: 'completed', createdAt: 100, updatedAt: 200, settledAt: 200, hasResult: true, result, nodes: [node({ id: 'agent-1', label: 'worker' })] })
  const hSw = createWorkflowHostHarness({ conversationId: 1, conversations: [conv1, conv2], runsByConversation: { 1: [mkDone(1, 'wf_conv1_a', 'conv1-a'), mkDone(1, 'wf_conv1_b', 'conv1-b')], 2: [mkDone(2, 'wf_conv2_a', 'conv2-a'), mkDone(2, 'wf_conv2_b', 'conv2-b')] }, locale: 'en' })
  await hSw.withMounted(e(WorkflowWorkbenchPanel, { conversation: conv1 }), async (ui) => {
    const getToggles = () => [...ui.container.querySelectorAll<HTMLButtonElement>('.helmx-exec-card-container > .helmx-exec-card-header > .helmx-exec-card-main[aria-expanded]')]
    const t1 = getToggles()
    assert.deepEqual(t1.map((el) => el.getAttribute('aria-expanded')), ['false', 'false'])
    await act(async () => { t1[0]!.click(); t1[1]!.click() })
    await actClick(findButtonByText(ui.container.querySelector('[data-run-id="wf_conv1_a"]')!, 'Expand'))
    assert.ok(ui.container.querySelector('[data-run-id="wf_conv1_a"] .wf-result-markdown') !== null)
    ui.rerender(e(WorkflowWorkbenchPanel, { conversation: conv2 }))
    await flushAct()
    assert.match(ui.container.textContent ?? '', /flow-2/)
    ui.rerender(e(WorkflowWorkbenchPanel, { conversation: conv1 }))
    await flushAct()
    assert.deepEqual(getToggles().map((el) => el.getAttribute('aria-expanded')), ['false', 'false'])
    assert.ok(ui.container.querySelector('[data-run-id="wf_conv1_a"] .wf-result-markdown') === null)
  })
})

test('DOM：ModelBadge 展示、ExecutionNodeRow 副行对齐与瘦身步骤/独立子代理懒加载 inspect', async () => {
  const rootConv = summary(1, 'idle')
  const hModels = createWorkflowHostHarness({
    conversationId: 1, locale: 'en',
    conversations: [rootConv, makeConvSummary(11, { parentConversationId: 1, parentToolCallId: 'call-sub-live', status: 'working', model: 'openai/gpt-5', thinkingLevel: 'high', title: '在线子代理' }), makeConvSummary(21, { parentConversationId: 1, status: 'idle', model: 'openai/gpt-5', title: '步骤一' })],
    runsByConversation: {
      1: [
        run({ id: 'wf_sub_live', kind: 'subagent', name: '在线子代理', createdAt: 100, updatedAt: 200, parentToolCallId: 'call-sub-live', nodes: [node({ id: 's1', status: 'running', conversationId: 11 })] }),
        run({ id: 'wf_sub_hist', kind: 'subagent', name: '历史子代理', status: 'completed', createdAt: 90, updatedAt: 95, nodes: [node({ id: 's2', model: 'anthropic/claude-sonnet-4-5' })] }),
        run({ id: 'wf_single_model', kind: 'workflow', name: '单模型工作流', status: 'completed', createdAt: 80, updatedAt: 85, nodes: [node({ id: 'a1', label: '检索', conversationId: 21 }), node({ id: 'a2', label: '总结', model: 'openai/gpt-5' }), node({ id: 'act1', kind: 'action', label: '写文件', model: 'should-not-show/action' })] }),
        run({ id: 'wf_multi_model', kind: 'workflow', name: '多模型工作流', status: 'completed', createdAt: 70, updatedAt: 75, nodes: [node({ id: 'm1', model: 'openai/gpt-5' }), node({ id: 'm2', model: 'anthropic/claude-sonnet-4-5' }), node({ id: 'm3', model: 'google/gemini-2.5-pro' }), node({ id: 'm4', model: 'deepseek/deepseek-r1' })] }),
        run({ id: 'wf_action_only', kind: 'workflow', name: '纯动作工作流', status: 'completed', createdAt: 60, updatedAt: 65, nodes: [node({ id: 'act', kind: 'action', label: '只跑动作' })] }),
      ],
    },
  })
  await hModels.withMounted(e(WorkflowWorkbenchPanel, { conversation: rootConv }), async (ui) => {
    const liveBadge = ui.container.querySelector('[data-run-id="wf_sub_live"] .helmx-exec-card-meta .helmx-model-badge.badge.badge-neutral.mono')!
    assert.deepEqual([liveBadge.textContent, liveBadge.getAttribute('title')], ['gpt-5·high', 'openai/gpt-5 · thinking: high'])
    const histEl = ui.container.querySelector('[data-run-id="wf_sub_hist"]')!
    const histToggle = histEl.querySelector<HTMLButtonElement>('.helmx-exec-card-main[aria-expanded]')!
    const histBadge = histEl.querySelector('.helmx-exec-card-meta .helmx-model-badge.badge.badge-neutral.mono')!
    assert.deepEqual([histToggle.getAttribute('aria-expanded'), histBadge.textContent, histBadge.getAttribute('title')], ['false', 'claude-sonnet-4-5', 'anthropic/claude-sonnet-4-5'])
    await actClick(histToggle)
    assert.equal(histToggle.getAttribute('aria-expanded'), 'true')

    const single = ui.container.querySelector('[data-run-id="wf_single_model"]')!
    const singleToggle = single.querySelector<HTMLButtonElement>('.helmx-exec-card-main[aria-expanded]')!
    const singleBadges = [...single.querySelectorAll('.helmx-exec-card-meta .helmx-model-badge.badge.badge-neutral.mono')]
    assert.deepEqual([singleToggle.getAttribute('aria-expanded'), singleBadges.length, singleBadges[0]!.textContent, singleBadges[0]!.getAttribute('title')], ['false', 1, 'gpt-5', 'openai/gpt-5'])
    await actClick(singleToggle)
    assert.ok(single.querySelectorAll(':scope > .helmx-exec-card > .helmx-exec-card-body > .helmx-exec-card-meta .helmx-model-badge').length === 1 && (single.querySelector('.kv-grid .helmx-model-badge')?.getAttribute('title') ?? '').includes('openai/gpt-5'))
    assert.deepEqual([...single.querySelectorAll('.wf-phase-nodes .helmx-exec-card')].map((el) => el.querySelector('.helmx-model-badge')?.textContent ?? null), ['gpt-5', 'gpt-5', null])

    const multi = [...ui.container.querySelectorAll('[data-run-id="wf_multi_model"] .helmx-exec-card-meta .badge')]
    assert.deepEqual([multi.map((el) => el.textContent), multi[3]!.getAttribute('title'), ui.container.querySelectorAll('[data-run-id="wf_action_only"] .helmx-model-badge').length], [['gpt-5', 'claude-sonnet-4-5', 'gemini-2.5-pro', '+1'], 'deepseek/deepseek-r1', 0])
  })

  const slimWfRun = run({ id: 'wf_slim_steps', kind: 'workflow', name: '瘦身步骤工作流', status: 'completed', createdAt: 100, updatedAt: 200, hasResult: true, resultPreview: '总结论完成', nodes: [node({ id: 'step-1', label: '分析节点', outputPreview: '步骤一完成摘要', prompt: '简短提示词' }), node({ id: 'act-1', kind: 'action', label: '写报告', outputPreview: 'action done' })] })
  const slimSubRun = run({ id: 'wf_slim_sub', kind: 'subagent', name: '瘦身独立子代理', status: 'completed', createdAt: 90, updatedAt: 180, hasResult: true, resultPreview: '独立子代理结论', nodes: [node({ id: 'sub-1', conversationId: 11, outputPreview: '子代理输出摘要' })] })
  const liveSubRun = run({ id: 'wf_live_sub', kind: 'subagent', name: '实时工具子代理', createdAt: 110, updatedAt: 210, parentToolCallId: 'call-live', nodes: [node({ id: 'live-1', status: 'running', conversationId: 12 })] })
  let failSubOnce = true
  const hSlim = createWorkflowHostHarness({
    conversationId: 1, locale: 'en',
    conversations: [rootConv, makeConvSummary(11, { parentConversationId: 1, status: 'done', title: '子代理节点' }), makeConvSummary(12, { parentConversationId: 1, parentToolCallId: 'call-live', status: 'working', title: '运行中子代理' })],
    conversationLives: { 12: { conversationId: 12, text: '', tools: [{ callId: 't1', toolName: 'read', input: { path: '/tmp/foo.ts' }, status: 'running' }], updatedAt: 210 } },
    runsByConversation: { 1: [slimWfRun, slimSubRun, liveSubRun] },
    onAction: (_p, actionId, input) => {
      if (actionId !== 'inspect') return undefined
      const runId = (input as { runId?: string } | undefined)?.runId
      if (runId === 'wf_slim_steps') return { run: { ...slimWfRun, result: '## 总结\n\n工作流最终结论', nodes: [node({ id: 'step-1', label: '分析节点', prompt: '完整提示词正文', output: '### 节点结论\n\n- **通过** `step-1`' }), node({ id: 'act-1', kind: 'action', label: '写报告', output: 'action done' })] } }
      if (runId === 'wf_slim_sub') {
        if (failSubOnce) { failSubOnce = false; throw new Error('子代理 inspect 暂时失败') }
        return { run: { ...slimSubRun, result: '## 独立输出\n\n子代理完整正文', nodes: [node({ id: 'sub-1', conversationId: 11, output: '## 独立输出\n\n子代理完整正文' })] } }
      }
      return undefined
    },
  })
  await hSlim.withMounted(e(WorkflowWorkbenchPanel, { conversation: rootConv }), async (ui) => {
    const inspectCount = () => hSlim.log.actions.filter((a) => a.actionId === 'inspect').length
    const subCard = ui.container.querySelector('[data-run-id="wf_slim_sub"]')!
    assert.ok(inspectCount() === 0 && subCard.querySelectorAll('.wf-node-details').length === 0 && subCard.querySelector('.wf-node-subline-tag')?.textContent === 'Output: ' && /子代理输出摘要/.test(subCard.querySelector('.helmx-exec-card-live')?.textContent ?? ''))
    const wfCard = ui.container.querySelector('[data-run-id="wf_slim_steps"]')!
    await actClick(wfCard.querySelector<HTMLButtonElement>('.helmx-exec-card-main[aria-expanded]')!)
    const sublines = [...ui.container.querySelectorAll('.helmx-exec-card-live')]
    assert.ok(inspectCount() === 0 && sublines.length === 2 && sublines.every((s) => s.querySelectorAll('svg').length === 0))
    const wfSteps = [...wfCard.querySelectorAll('.wf-phase-nodes .helmx-exec-card')]
    const liveCard = ui.container.querySelector('[data-run-id="wf_live_sub"]')!
    assert.ok(wfSteps[0]!.querySelector('.helmx-exec-card-live') === null && liveCard.querySelector('.helmx-exec-card-live [data-activity-conversation-id][data-activity-status="working"]') !== null)

    await actClick(wfSteps[0]!.querySelector<HTMLButtonElement>('.helmx-exec-card-main[aria-expanded]')!)
    await waitFor(() => wfSteps[0]!.querySelector('.wf-node-md-box strong')?.textContent === '通过')
    assert.ok(inspectCount() === 1 && /完整提示词正文/.test(wfSteps[0]!.textContent ?? ''))
    await actClick(findButtonByText(wfCard, 'Expand'))
    await waitFor(() => wfCard.querySelector('.wf-result-box [data-testid="markdown-view"]') !== null)
    assert.equal(inspectCount(), 1)

    const subCollapse = subCard.querySelector<HTMLButtonElement>('.helmx-exec-card-disclosure[aria-expanded]')!
    assert.equal(subCollapse.getAttribute('aria-expanded'), 'false')
    await actClick(subCollapse)
    await waitFor(() => (subCard.textContent ?? '').includes('子代理 inspect 暂时失败'))
    assert.equal(inspectCount(), 2)
    await actClick(findExactButton(subCard, 'Retry'))
    await waitFor(() => (subCard.querySelector('.wf-node-md-box')?.textContent ?? '').includes('子代理完整正文'))
    assert.equal(inspectCount(), 3)
    await actClick(subCollapse)
    assert.equal(subCard.querySelectorAll('.wf-node-md-box').length, 0)
    await actClick(subCollapse)
    assert.ok((subCard.querySelector('.wf-node-md-box')?.textContent ?? '').includes('子代理完整正文') && inspectCount() === 3)
  })
})

test('WorkflowWorkbenchPanel：置顶排序、默认收起、展开态跨刷新保持与不回弹、working 子代理创建锚点固定', async () => {
  const rootConv = summary(1, 'idle')
  const convBlocked = makeConvSummary(11, { parentConversationId: 1, status: 'blocked', pendingAskCount: 1, title: '审批子会话', updatedAt: 50 })
  const convWorking = makeConvSummary(12, { parentConversationId: 1, status: 'working', title: '执行子会话', doing: 'bash: pnpm verify', updatedAt: 80 })
  const convSubFailed = makeConvSummary(13, { parentConversationId: 1, status: 'error', title: '历史失败子代理', updatedAt: 200 })
  const convGrand = makeConvSummary(23, { parentConversationId: 13, status: 'error', title: '嵌套失败孙子会话', updatedAt: 200 })
  const rBlocked = run({ id: 'wf_blocked', kind: 'workflow', name: '等审批工作流', createdAt: 10, updatedAt: 50, nodes: [node({ id: 'b1', status: 'running', conversationId: 11 })] })
  const rWorking = run({ id: 'wf_working', kind: 'workflow', name: '运行中工作流', createdAt: 20, updatedAt: 80, nodes: [node({ id: 'w1', status: 'running', conversationId: 12 })] })
  const rNewDone = run({ id: 'wf_new_done', kind: 'workflow', name: '较新完成工作流', status: 'completed', createdAt: 400, updatedAt: 500, result: '### 完成报告\n\n一切正常', hasResult: true, nodes: [node({ id: 'd1', kind: 'action', label: 'ok' })] })
  const rOldFailed = run({ id: 'wf_old_failed', kind: 'workflow', name: '更早失败工作流', status: 'failed', error: '上游报错', createdAt: 300, updatedAt: 400, nodes: [node({ id: 'f1', kind: 'action', status: 'failed', label: 'fail' })] })
  const rSubFailed = run({ id: 'wf_sub_failed', kind: 'subagent', name: '更早失败子代理', status: 'failed', error: '子代理执行异常', createdAt: 150, updatedAt: 200, nodes: [node({ id: 's1', status: 'failed', conversationId: 13 })] })
  const rGrandSub = run({ id: 'wf_grand_sub', kind: 'subagent', conversationId: 13, name: '孙子任务', status: 'failed', createdAt: 160, updatedAt: 200, nodes: [node({ id: 'g1', status: 'failed', conversationId: 23 })] })
  const h = createWorkflowHostHarness({ conversationId: 1, conversations: [rootConv, convBlocked, convWorking, convSubFailed, convGrand], runsByConversation: { 1: [rOldFailed, rSubFailed, rWorking, rNewDone, rBlocked, rGrandSub] }, locale: 'en' })

  await h.withMounted(e(WorkflowWorkbenchPanel, { conversation: rootConv }), async (ui) => {
    const order = () => [...ui.container.querySelectorAll('.wf-workbench-item')].map((el) => el.getAttribute('data-run-id'))
    const card = (id: string) => ui.container.querySelector(`[data-run-id="${id}"]`)!
    const expanded = (id: string) => card(id).querySelector('.helmx-exec-card-main[aria-expanded]')?.getAttribute('aria-expanded')
    const toggle = (id: string) => actClick(card(id).querySelector<HTMLButtonElement>('.helmx-exec-card-main[aria-expanded]')!)

    assert.deepEqual(order(), ['wf_blocked', 'wf_working', 'wf_new_done', 'wf_old_failed', 'wf_sub_failed'])
    assert.deepEqual(['wf_blocked', 'wf_working', 'wf_new_done', 'wf_old_failed'].map(expanded), ['false', 'false', 'false', 'false'])
    assert.ok(card('wf_sub_failed').querySelector('.helmx-exec-card-disclosure')?.getAttribute('aria-expanded') === 'false' && card('wf_working').querySelector('.wf-run-body') === null && card('wf_sub_failed').querySelector('.wf-node-children') === null && card('wf_working').querySelector(':scope > .helmx-exec-card > .helmx-exec-card-header .btn-danger') === null)
    // 面板名由右侧舞台标签承载：面板头只留真实数字与动作；折叠的失败 run 直接露出异常原因
    assert.ok(ui.container.querySelector('.wf-workbench-bar .wf-workbench-count')?.textContent === '5' && !(ui.container.textContent ?? '').includes('Workflows & Subagents'))
    assert.match(card('wf_old_failed').querySelector(':scope > .helmx-exec-card > .helmx-exec-card-body > .helmx-exec-card-live-error')?.textContent ?? '', /上游报错/)

    await toggle('wf_working')
    assert.ok(expanded('wf_working') === 'true' && card('wf_working').querySelector('.wf-detail-danger-footer .btn-danger') !== null)
    await toggle('wf_blocked')
    assert.match(card('wf_blocked').textContent ?? '', /Approval required in child agent/)
    // 运行自身「running」与子树有效状态「blocked」不同：卡头灯只画后者，详情保留可见的自身状态
    assert.match(card('wf_blocked').querySelector(':scope > .helmx-exec-card .kv-grid')?.textContent ?? '', /Status.*Running/s)
    await toggle('wf_new_done')
    assert.ok(card('wf_new_done').querySelector('.wf-result-actions button') !== null)
    // 展开失败 run：异常由详情 Callout 承接（卡头不再重复），详情 KV 不再重复一行「状态」
    await toggle('wf_old_failed')
    assert.ok(card('wf_old_failed').querySelector(':scope > .helmx-exec-card > .helmx-exec-card-body > .helmx-exec-card-live') === null && /上游报错/.test(card('wf_old_failed').querySelector(':scope > .helmx-exec-card > .helmx-exec-card-body > .helmx-exec-card-children .callout-error')?.textContent ?? ''))
    assert.doesNotMatch(card('wf_old_failed').querySelector(':scope > .helmx-exec-card .kv-grid')?.textContent ?? '', /Status/)
    assert.match(card('wf_old_failed').querySelector(':scope > .helmx-exec-card .kv-grid')?.textContent ?? '', /Run ID/)
    await toggle('wf_old_failed')

    await act(async () => { h.setRuns(1, [rOldFailed, rSubFailed, { ...rWorking, updatedAt: 85 }, rNewDone, rBlocked, rGrandSub]) })
    assert.deepEqual(['wf_working', 'wf_blocked', 'wf_new_done', 'wf_old_failed'].map(expanded), ['true', 'true', 'true', 'false'])
    await toggle('wf_working')
    await act(async () => { h.setRuns(1, [rOldFailed, rSubFailed, { ...rWorking, updatedAt: 90 }, rNewDone, rBlocked, rGrandSub]) })
    assert.equal(expanded('wf_working'), 'false')

    await act(async () => {
      h.setConversations([rootConv, { ...convBlocked, status: 'error', pendingAskCount: 0, updatedAt: 95 }, convWorking, convSubFailed, convGrand])
      h.setRuns(1, [rOldFailed, rSubFailed, { ...rWorking, updatedAt: 90 }, rNewDone, { ...rBlocked, status: 'failed', error: '审批超时', updatedAt: 95, settledAt: 95, nodes: [node({ id: 'b1', status: 'failed', conversationId: 11 })] }, rGrandSub])
    })
    assert.deepEqual([expanded('wf_blocked'), expanded('wf_old_failed')], ['true', 'false'])
    const subCollapse = card('wf_sub_failed').querySelector<HTMLButtonElement>('.helmx-exec-card-disclosure')!
    await actClick(subCollapse)
    assert.ok(subCollapse.getAttribute('aria-expanded') === 'true' && card('wf_sub_failed').querySelector('.wf-node-children') !== null)
    await actClick(subCollapse)
    assert.ok(subCollapse.getAttribute('aria-expanded') === 'false' && card('wf_sub_failed').querySelectorAll('.wf-node-children').length === 0)
  })

  const focusParams = { runId: 'wf_old_failed' }
  await h.withMounted(e(WorkflowWorkbenchPanel, { conversation: rootConv, params: focusParams }), async (ui) => {
    const failedToggle = ui.container.querySelector<HTMLButtonElement>('[data-run-id="wf_old_failed"] .helmx-exec-card-main[aria-expanded]')!
    assert.equal(failedToggle.getAttribute('aria-expanded'), 'true')
    await actClick(failedToggle)
    assert.equal(failedToggle.getAttribute('aria-expanded'), 'false')
    ui.rerender(e(WorkflowWorkbenchPanel, { conversation: { ...rootConv, updatedAt: 999 }, params: focusParams }))
    await flushAct()
    assert.equal(ui.container.querySelector('[data-run-id="wf_old_failed"] .helmx-exec-card-main[aria-expanded]')?.getAttribute('aria-expanded'), 'false')
    await act(async () => h.setRuns(1, [
      { ...rOldFailed, resumedByRunId: 'wf_resumed' },
      { ...rOldFailed, id: 'wf_resumed', status: 'running', replayedFrom: rOldFailed.id },
      rWorking, rNewDone,
    ]))
    const resumed = ui.container.querySelector('[data-run-id="wf_resumed"]')
    assert.ok(resumed?.classList.contains('wf-workbench-focused'))
    assert.equal(resumed?.querySelector('.helmx-exec-card-main[aria-expanded]')?.getAttribute('aria-expanded'), 'true')
  })

  const [convOld, convNew] = [makeConvSummary(11, { parentConversationId: 1, status: 'working', title: '先启动子代理', createdAt: 100, updatedAt: 100 }), makeConvSummary(12, { parentConversationId: 1, status: 'working', title: '后启动子代理', createdAt: 300, updatedAt: 300 })]
  const [rOld, rNew] = [run({ id: 'wf_sub_old', kind: 'subagent', name: 'subagent', createdAt: 90, updatedAt: 100, nodes: [node({ id: 's1', status: 'running', conversationId: 11 })] }), run({ id: 'wf_sub_new', kind: 'subagent', name: 'subagent', createdAt: 290, updatedAt: 300, nodes: [node({ id: 's1', status: 'running', conversationId: 12 })] })]
  const hOrder = createWorkflowHostHarness({ conversationId: 1, conversations: [rootConv, convNew, convOld], runsByConversation: { 1: [rNew, rOld] }, locale: 'en' })
  await hOrder.withMounted(e(WorkflowWorkbenchPanel, { conversation: rootConv }), async (ui) => {
    const order = () => [...ui.container.querySelectorAll('.wf-workbench-item')].map((el) => el.getAttribute('data-run-id'))
    assert.deepEqual(order(), ['wf_sub_new', 'wf_sub_old'])
    await act(async () => { hOrder.setRuns(1, [rOld, { ...rNew, updatedAt: 99_000 }]) })
    assert.ok(ui.container.textContent!.includes('后启动子代理'))
    assert.deepEqual(order(), ['wf_sub_new', 'wf_sub_old'])
    await act(async () => {
      hOrder.setConversations([rootConv, convNew, { ...convOld, status: 'done' }])
      hOrder.setRuns(1, [{ ...rOld, status: 'completed', updatedAt: 99_000, nodes: [node({ id: 's1', conversationId: 11 })] }, rNew])
    })
    assert.deepEqual([order(), ui.container.querySelector('[data-run-id="wf_sub_old"] .helmx-exec-card-disclosure')?.getAttribute('aria-expanded')], [['wf_sub_new', 'wf_sub_old'], 'false'])
  })
})
