/**
 * builtin:workflow 运行卡片、计时模型、恢复策略与懒加载 inspect 测试（真实 esbuild 编译产物）：
 * - 纯逻辑：buildWorkflowPhaseSections / extractWorkflowLogs / formatNodeStats /
 *   canResumeWorkflowRun / canResumeSubagentRun / canReplayWorkflowRun /
 *   listResumableFailedRuns（权威 run.resumable）/ parseResumeFailedResult（严格边界）/
 *   resolveRunElapsedMs / resolveNodeElapsedMs / summarizeWorkflowTiming /
 *   resolveSubagentElapsedMs / resolveLiveSnippet（含 ConversationLive.tools 命令与相对路径）；
 * - SSR & DOM：WorkflowToolView / WorkflowWorkbenchPanel 零 Emoji、无分屏按钮、
 *   同源有效状态不假完成、瘦身 run 折叠零 inspect 请求、展开结果按需 inspect 并缓存与失败重试。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { waitFor } from '@helmx/test-kit'
import type { ConversationSummary } from '@helmx/protocol'
import type { WorkflowNodeState, WorkflowRunSummary } from '../src/contracts.js'
import {
  React,
  act,
  createWorkflowHostHarness,
  importWorkflowModels,
  importWorkflowSurfaces,
  makeConvSummary,
  mountSharedPluginNamespaces,
} from './helpers/workflow-client-harness.js'

const e = React.createElement
mountSharedPluginNamespaces({ realHooks: true })
const m = await importWorkflowModels()
const mod = await importWorkflowSurfaces(['index.tsx', 'workbench.tsx'], undefined, { realHooks: true })
const WorkflowToolView = mod['WorkflowToolView'] as React.ComponentType<Record<string, unknown>>
const WorkflowWorkbenchPanel = mod['WorkflowWorkbenchPanel'] as React.ComponentType<Record<string, unknown>>

function node(partial: Partial<WorkflowNodeState> & { id: string }): WorkflowNodeState {
  return { kind: 'agent', status: 'done', ...partial }
}

function run(partial: Partial<WorkflowRunSummary> = {}): WorkflowRunSummary {
  return {
    id: 'wf_test',
    name: '测试工作流',
    conversationId: 1,
    status: 'running',
    createdAt: 1_000,
    updatedAt: 61_000,
    ...partial,
  }
}

function summary(id: number, status: ConversationSummary['status'], parent?: number): ConversationSummary {
  return makeConvSummary(id, { status, ...(parent !== undefined ? { parentConversationId: parent } : {}) })
}

// ---------------------------------------------------------------------------
// 1. 纯逻辑：Phase 分组 / 日志 / 统计 / 恢复与重放（信任后端 run.resumable）
// ---------------------------------------------------------------------------

test('buildWorkflowPhaseSections：保留全部节点、合并声明阶段、未匹配归默认阶段、诚实 aborted/pending', { timeout: 60_000 }, () => {
  const r = run({
    status: 'running',
    phases: [
      { title: '调研', detail: '收集资料' },
      { title: '实现', detail: '编码' },
      { title: '验收' },
    ],
    nodes: [
      node({ id: 'a', kind: 'agent', status: 'done', conversationId: 11, phaseTitle: '调研' }),
      node({ id: 'b', kind: 'action', status: 'done', label: '落盘', phaseTitle: '调研' }),
      node({ id: 'c', kind: 'agent', status: 'running', executionId: 'pane-9', phaseTitle: '实现' }),
      node({ id: 'd', kind: 'agent', status: 'pending' }),
    ],
  })
  const sections = m.buildWorkflowPhaseSections(r, 'en')
  assert.deepEqual(sections.map((s) => s.title), ['调研', '实现', '验收', 'Other Steps'])
  assert.equal(sections[0]!.status, 'done')
  assert.equal(sections[0]!.doneCount, 2)
  assert.equal(sections[1]!.status, 'working')
  assert.equal(sections[2]!.status, 'pending')
  assert.equal(sections[3]!.nodes.map((n) => n.id).join(','), 'd')

  // 无声明阶段时返回单默认分组（title=''）
  const bare = m.buildWorkflowPhaseSections(run({ status: 'aborted', nodes: [node({ id: 'a', status: 'aborted' })] }))
  assert.equal(bare.length, 1)
  assert.equal(bare[0]!.title, '')
  assert.equal(bare[0]!.status, 'aborted')

  // pending 节点不被 done 掩盖
  const pendingCheck = m.buildWorkflowPhaseSections(
    run({ status: 'completed', nodes: [node({ id: 'a', status: 'done' }), node({ id: 'b', status: 'pending' })] }),
  )
  assert.equal(pendingCheck[0]!.status, 'pending')
})

test('extractWorkflowLogs / formatNodeStats / resolveNodeModel / resolveRunModels', { timeout: 60_000 }, () => {
  const logs = m.extractWorkflowLogs(
    run({
      progress: [
        { at: 1, kind: 'phase', index: 0, title: '调研' },
        { at: 2, kind: 'log', message: '开始扫描' },
        { at: 3, kind: 'log', message: '发现 3 个文件' },
      ],
    }),
  )
  assert.deepEqual(logs.map((l) => [l.at, l.message]), [[2, '开始扫描'], [3, '发现 3 个文件']])
  assert.deepEqual(m.formatNodeStats(node({ id: 'a', model: 'openai/glm-5', tokens: 1500 })), ['1.5k tok'])
  assert.deepEqual(m.formatNodeStats(node({ id: 'b', model: 'glm-5', tokens: 500 })), ['500 tok'])
  assert.deepEqual(m.formatNodeStats(node({ id: 'c', tokens: 0 })), [])

  // resolveNodeModel: action 忽略模型；live summary 覆盖持久化与缺失；无 summary 时回退持久化 node.model
  assert.equal(m.resolveNodeModel(node({ id: 'act', kind: 'action', model: 'openai/gpt-5' }), makeConvSummary(1, { model: 'openai/gpt-5' })), undefined)
  assert.equal(m.resolveNodeModel(node({ id: 'ag1', kind: 'agent', model: 'tier/fast' }), makeConvSummary(11, { model: 'openai/gpt-5' })), 'openai/gpt-5')
  assert.equal(m.resolveNodeModel(node({ id: 'ag2', kind: 'agent' }), makeConvSummary(12, { model: 'anthropic/claude-sonnet-4-5' })), 'anthropic/claude-sonnet-4-5')
  assert.equal(m.resolveNodeModel(node({ id: 'ag3', kind: 'agent', model: 'openai/o3' }), undefined), 'openai/o3')
  assert.equal(m.resolveNodeModel(node({ id: 'ag4', kind: 'agent', model: '   ' }), makeConvSummary(13, { model: ' ' })), undefined)

  // resolveRunModels: 去重保序、空节点回退 phases.model、纯 action 返回空数组
  const convMap = new Map<number, ConversationSummary>([
    [11, makeConvSummary(11, { model: 'openai/gpt-5' })],
    [12, makeConvSummary(12, { model: 'anthropic/claude-sonnet-4-5' })],
  ])
  assert.deepEqual(
    m.resolveRunModels(
      run({
        nodes: [
          node({ id: 'act', kind: 'action', model: 'ignored/model' }),
          node({ id: 'a', kind: 'agent', conversationId: 11, model: 'tier/fast' }),
          node({ id: 'b', kind: 'agent', conversationId: 11, model: 'openai/gpt-5' }),
          node({ id: 'c', kind: 'agent', conversationId: 12 }),
          node({ id: 'd', kind: 'agent', model: 'google/gemini-2.5-pro' }),
        ],
      }),
      convMap,
    ),
    ['openai/gpt-5', 'anthropic/claude-sonnet-4-5', 'google/gemini-2.5-pro'],
  )
  assert.deepEqual(
    m.resolveRunModels(
      run({
        phases: [{ title: 'Plan', model: 'anthropic/claude-opus-4-5' }, { title: 'Exec', model: 'anthropic/claude-opus-4-5' }],
        nodes: [],
      }),
    ),
    ['anthropic/claude-opus-4-5'],
  )
  assert.deepEqual(
    m.resolveRunModels(run({ nodes: [node({ id: 'act', kind: 'action' })] })),
    [],
  )
})

test('canResumeWorkflowRun / canResumeSubagentRun / canReplayWorkflowRun / listResumableFailedRuns：权威消费 run.resumable', { timeout: 60_000 }, () => {
  assert.equal(m.canResumeWorkflowRun(run({ status: 'failed', resumable: true })), true)
  assert.equal(m.canResumeWorkflowRun(run({ status: 'failed', resumable: false })), false)
  assert.equal(m.canResumeWorkflowRun(run({ status: 'failed' })), false, '缺失 resumable=true 不猜测可恢复')
  assert.equal(m.canResumeWorkflowRun(run({ status: 'aborted', resumable: true })), true)
  assert.equal(m.canResumeWorkflowRun(run({ status: 'aborted', resumable: false })), false)
  assert.equal(m.canResumeWorkflowRun(run({ status: 'aborted' })), false, 'aborted 缺失 resumable=true 同样不猜测可恢复')
  assert.equal(m.canResumeWorkflowRun(run({ status: 'failed', resumable: true, resumedByRunId: 'wf_next' })), false)
  assert.equal(m.canResumeWorkflowRun(run({ status: 'aborted', resumable: true, resumedByRunId: 'wf_next' })), false)
  assert.equal(m.canResumeWorkflowRun(run({ status: 'failed', resumable: true, kind: 'subagent' })), false)
  assert.equal(m.canResumeWorkflowRun(run({ status: 'completed' })), false)

  assert.equal(m.canResumeSubagentRun(run({ kind: 'subagent', status: 'failed', resumable: true })), true)
  assert.equal(m.canResumeSubagentRun(run({ kind: 'subagent', status: 'failed', resumable: false })), false)
  assert.equal(m.canResumeSubagentRun(run({ kind: 'subagent', status: 'aborted', resumable: true })), true)
  assert.equal(m.canResumeSubagentRun(run({ kind: 'subagent', status: 'aborted', resumable: false })), false)
  assert.equal(
    m.canResumeSubagentRun(run({ kind: 'subagent', status: 'aborted', nodes: [node({ id: 's', conversationId: 11 })] })),
    false,
    'subagent aborted 同样只信权威 run.resumable，不再按 nodes 猜测',
  )
  assert.equal(m.canResumeSubagentRun(run({ kind: 'subagent', status: 'failed', resumable: true, resumedByRunId: 'wf_2' })), false)

  assert.equal(m.canReplayWorkflowRun(run({ status: 'completed', kind: 'workflow' })), true)
  assert.equal(m.canReplayWorkflowRun(run({ status: 'completed', kind: 'subagent' })), false)
  assert.equal(m.canReplayWorkflowRun(run({ status: 'failed' })), false)

  const list = m.listResumableFailedRuns(
    [
      run({ id: 'wf_1', conversationId: 1, status: 'failed', resumable: true }),
      run({ id: 'wf_2', conversationId: 1, kind: 'subagent', status: 'failed', resumable: true }),
      run({ id: 'wf_no', conversationId: 1, status: 'failed', resumable: false }),
      run({ id: 'wf_taken', conversationId: 1, status: 'failed', resumable: true, resumedByRunId: 'wf_next' }),
      run({ id: 'wf_other', conversationId: 2, status: 'failed', resumable: true }),
      run({ id: 'wf_aborted', conversationId: 1, status: 'aborted', resumable: true }),
    ],
    1,
  )
  assert.deepEqual(list.map((r) => r.id), ['wf_1', 'wf_2'])
})

test('parseResumeFailedResult：严格校验 resumed[].id 与 skipped[].{runId,reason}', { timeout: 60_000 }, () => {
  assert.deepEqual(
    m.parseResumeFailedResult({
      resumed: [{ id: 'wf_1' }, { id: 'wf_2' }],
      skipped: [{ runId: 'wf_3', reason: 'workflow_action_uncertain' }],
    }),
    { resumedCount: 2, skippedCount: 1 },
  )
  assert.deepEqual(m.parseResumeFailedResult({ resumed: [], skipped: [] }), { resumedCount: 0, skippedCount: 0 })
  assert.equal(m.parseResumeFailedResult(undefined), undefined)
  assert.equal(m.parseResumeFailedResult({ resumed: [] }), undefined)
  assert.equal(m.parseResumeFailedResult({ resumed: [{ name: 'no-id' }], skipped: [] }), undefined)
  assert.equal(m.parseResumeFailedResult({ resumed: [], skipped: [{ runId: 'wf_x' }] }), undefined)
})

// ---------------------------------------------------------------------------
// 2. 纯逻辑：统一计时器与实时摘要（含 ConversationLive.tools）
// ---------------------------------------------------------------------------

test('resolveRunElapsedMs / resolveNodeElapsedMs / summarizeWorkflowTiming / resolveSubagentElapsedMs', { timeout: 60_000 }, () => {
  const t0 = 1_700_000_000_000
  assert.equal(m.resolveRunElapsedMs(run({ status: 'running', createdAt: t0 }), t0 + 4_000), 4_000)
  assert.equal(m.resolveRunElapsedMs(run({ status: 'running', createdAt: t0 })), undefined)
  assert.equal(m.resolveRunElapsedMs(run({ status: 'completed', createdAt: 1_000, settledAt: 31_000, updatedAt: 99_000 }), t0), 30_000)

  assert.equal(m.resolveNodeElapsedMs(node({ id: 'a', status: 'running', startedAt: t0 }), t0 + 5_000), 5_000)
  assert.equal(m.resolveNodeElapsedMs(node({ id: 'b', status: 'done', durationMs: 800 })), 800)

  const timing = m.summarizeWorkflowTiming(
    run({
      status: 'completed',
      createdAt: t0,
      settledAt: t0 + 10_000,
      nodes: [
        node({ id: 'a', durationMs: 3_000 }),
        node({ id: 'b', durationMs: 4_000 }),
      ],
    }),
  )
  assert.equal(timing.wallElapsedMs, 10_000)
  assert.equal(timing.nodeTotalDurationMs, 7_000)
  assert.equal(timing.measuredNodeCount, 2)

  // 后台句柄不暴露父工具 34ms 派发确认耗时
  assert.equal(
    m.resolveSubagentElapsedMs({ status: 'done', durationMs: 34, isBackgroundHandle: true }),
    undefined,
  )
  assert.equal(
    m.resolveSubagentElapsedMs({ status: 'working', startedAt: t0, nowMs: t0 + 5_000 }),
    5_000,
  )
})

test('resolveLiveSnippet：优先级 loadError > pendingAsk > live.tools > live.text > live.thinking > doing > error/done', { timeout: 60_000 }, () => {
  const conv = makeConvSummary(11, { cwd: '/workspace/demo', doing: '兜底 doing' })
  assert.deepEqual(
    m.resolveLiveSnippet(
      {
        status: 'working',
        summary: conv,
        live: {
          conversationId: 11,
          text: '正文',
          thinking: '思考',
          tools: [{ callId: 'c1', toolName: 'read', input: { path: '/workspace/demo/src/app.ts' }, status: 'running' }],
          updatedAt: 1,
        },
      },
      'en',
    ),
    { tag: 'Tool', text: 'read: src/app.ts' },
  )
  assert.deepEqual(
    m.resolveLiveSnippet(
      {
        status: 'working',
        summary: conv,
        live: { conversationId: 11, text: '输出结论', thinking: '旧思考', tools: [], updatedAt: 1 },
      },
      'en',
    ),
    { tag: 'Output', text: '输出结论' },
  )
  assert.deepEqual(
    m.resolveLiveSnippet(
      {
        status: 'blocked',
        pendingAsk: { id: 'a1', conversationId: 11, title: '确认发布', fields: [], status: 'pending', createdAt: 1 },
      },
      'zh-CN',
    ),
    { tag: '审批', text: '确认发布' },
  )
  assert.deepEqual(
    m.resolveLiveSnippet({ status: 'aborted', runNode: node({ id: 'x', status: 'aborted' }) }, 'en'),
    { text: 'Aborted', isError: false },
  )
  assert.deepEqual(
    m.resolveLiveSnippet({ status: 'aborted', runNode: node({ id: 'x', status: 'aborted', error: 'Workflow aborted.' }) }, 'en'),
    { text: 'Workflow aborted.', isError: false },
  )
  assert.deepEqual(
    m.resolveLiveSnippet(
      {
        status: 'aborted',
        run: run({ status: 'failed', error: 'Sibling fatal' }),
        runNode: node({ id: 'x', status: 'aborted' }),
      },
      'en',
    ),
    { text: 'Aborted', isError: false },
  )
  assert.deepEqual(
    m.resolveLiveSnippet(
      {
        status: 'done',
        runNode: node({ id: 'slim-step', status: 'done', outputPreview: '## 结论\n\n步骤一已完成' }),
      },
      'en',
    ),
    { tag: 'Output', text: '步骤一已完成' },
  )
  assert.deepEqual(
    m.resolveLiveSnippet(
      {
        status: 'done',
        runNode: node({ id: 'slim-preview', status: 'done', outputPreview: '步骤二实质结果' }),
      },
      'zh-CN',
    ),
    { tag: '输出', text: '步骤二实质结果' },
  )
})

test('extractCleanPreviewLine：跳过前置标题与代码块围栏提取首条实质正文，纯标题/纯代码块回退可读文本', { timeout: 60_000 }, () => {
  assert.equal(
    m.extractCleanPreviewLine('## 总结报告\n\n- **通过**：核心逻辑已对齐 `outputPreview`'),
    '通过：核心逻辑已对齐 outputPreview',
  )
  assert.equal(
    m.extractCleanPreviewLine('```json\n{"ok":true}\n```\n\n最终验收通过'),
    '最终验收通过',
  )
  assert.equal(m.extractCleanPreviewLine('### 仅标题输出'), '仅标题输出')
  assert.equal(m.extractCleanPreviewLine('```ts\nconst ok = true\n```'), 'const ok = true')
  assert.equal(
    m.extractCleanPreviewLine('<structured_output_contract>schema</structured_output_contract>\n\n实质输出'),
    '实质输出',
  )
})

// ---------------------------------------------------------------------------
// 3. SSR & DOM：同源状态、零 Emoji、按需懒加载 inspect 完整结果
// ---------------------------------------------------------------------------

test('DOM：WorkflowToolView 与 WorkflowWorkbenchPanel 同源有效状态不假完成，零 Emoji 无分屏按钮', { timeout: 60_000 }, async () => {
  const conv11 = makeConvSummary(11, { status: 'working', parentConversationId: 1, doing: '后台补测试' })
  const wfRun = run({
    id: 'wf_straggler',
    kind: 'workflow',
    name: 'hello-orchestra',
    status: 'completed',
    parentToolCallId: 'call-x',
    phases: [{ title: '调研' }, { title: '实现' }],
    progress: [{ at: 2_000, kind: 'log', message: '开始调研' }],
    nodes: [
      node({
        id: 'a',
        kind: 'agent',
        status: 'done',
        conversationId: 11,
        label: '调研员',
        phaseTitle: '调研',
        cached: true,
        worktree: { path: '/wt/hello', branch: 'helmx/wf-hello' },
        tokens: 1200,
        output: '调研结论：可行',
      }),
      node({ id: 'b', kind: 'action', status: 'done', label: '落盘报告', phaseTitle: '实现', output: 'ok' }),
    ],
    result: { report: 'docs/report.md' },
  })
  const h = createWorkflowHostHarness({
    conversationId: 1,
    conversations: [summary(1, 'idle'), conv11],
    runsByConversation: { 1: [wfRun] },
    locale: 'en',
  })

  const toolUi = h.mountNode(e(WorkflowToolView, { callId: 'call-x', toolName: 'SubagentWorkflow', status: 'done', conversationId: 1 }))
  try {
    assert.match(toolUi.container.innerHTML, /helmx-status-light-working/, '子会话仍在执行时时间线行不得假完成')
  } finally {
    toolUi.unmount()
  }

  const wbUi = h.mountNode(e(WorkflowWorkbenchPanel, { conversation: summary(1, 'idle') }))
  try {
    // 工作台卡片无论子树是否仍在运行都默认收起，点开后才渲染详情正文
    await act(async () => {
      wbUi.container.querySelector<HTMLButtonElement>('.helmx-exec-card-main[aria-expanded]')!.click()
    })
    const wbHtml = wbUi.container.innerHTML
    assert.match(wbHtml, /Self: Completed; subtree aggregate: Running/, '自身终态与子树聚合状态如实呈现')
    assert.ok(wbHtml.includes('调研'))
    assert.ok(wbHtml.includes('开始调研'))
    assert.ok(wbHtml.includes('Cached'))
    assert.ok(wbHtml.includes('helmx/wf-hello'))
    assert.ok(!wbHtml.includes('>Action<'), '动作步骤不渲染冗余 [Action] 标签')
    assert.ok(wbHtml.includes('docs/report.md'))
    assert.ok(!wbHtml.includes('subagent-split-btn') && !wbHtml.includes('workbench-split-btn'))
    assert.equal(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(wbHtml), false, 'UI 严禁包含 Emoji')
  } finally {
    wbUi.unmount()
  }
})

test('DOM：瘦身 run 折叠零 inspect 请求；点击 Expand 按需拉取并缓存完整结果，失败显式报错可重试', { timeout: 60_000 }, async () => {
  const slimRun = run({
    id: 'wf_slim',
    kind: 'workflow',
    name: '瘦身工作流',
    status: 'completed',
    hasResult: true,
    resultPreview: '{"summary":"预览"}',
    nodes: [node({ id: 'a', status: 'done', label: '步 1' })],
  })
  let failOnce = true
  const h = createWorkflowHostHarness({
    conversationId: 1,
    conversations: [summary(1, 'idle')],
    runsByConversation: { 1: [slimRun] },
    locale: 'en',
    onAction: (_plugin, actionId) => {
      if (actionId === 'inspect') {
        if (failOnce) {
          failOnce = false
          throw new Error('inspect 暂时失败')
        }
        return { run: { ...slimRun, result: { summary: '完整结果数据', detail: [1, 2, 3] } } }
      }
      return undefined
    },
  })
  const ui = h.mountNode(e(WorkflowWorkbenchPanel, { conversation: summary(1, 'idle') }))
  try {
    assert.equal(ui.container.querySelector('.helmx-exec-card-main[aria-expanded]')?.getAttribute('aria-expanded'), 'false', '已完成 run 默认收起')
    assert.equal(h.log.actions.filter((a) => a.actionId === 'inspect').length, 0, '挂载卡片不得提前发起 inspect 请求')

    await act(async () => {
      ui.container.querySelector<HTMLButtonElement>('.helmx-exec-card-main[aria-expanded]')!.click()
    })
    assert.ok(ui.container.textContent!.includes('{"summary":"预览"}'), '展开卡片但结果未展开时展示 resultPreview')
    assert.equal(h.log.actions.filter((a) => a.actionId === 'inspect').length, 0, '仅展开卡片但结果保持预览态仍不得提前发起 inspect')

    const expandBtn = [...ui.container.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('Expand'))!
    await act(async () => { expandBtn.click() })
    await waitFor(() => ui.container.textContent!.includes('inspect 暂时失败'))
    assert.equal(h.log.actions.filter((a) => a.actionId === 'inspect').length, 1)

    const retryBtn = [...ui.container.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === 'Retry')!
    await act(async () => { retryBtn.click() })
    await waitFor(() => ui.container.textContent!.includes('完整结果数据'))
    assert.equal(h.log.actions.filter((a) => a.actionId === 'inspect').length, 2)

    // 收起再展开命中缓存，不重复请求 inspect
    const collapseBtn = [...ui.container.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('Collapse'))!
    await act(async () => { collapseBtn.click() })
    const expandAgain = [...ui.container.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('Expand'))!
    await act(async () => { expandAgain.click() })
    assert.ok(ui.container.textContent!.includes('完整结果数据'))
    assert.equal(h.log.actions.filter((a) => a.actionId === 'inspect').length, 2, '同一版本命中缓存零重复请求')
  } finally {
    ui.unmount()
  }
})

test('DOM：WorkflowRunCard 字符串结果通过 MarkdownView 渲染并携带 run.conversationId', { timeout: 60_000 }, async () => {
  const mdRun = run({
    id: 'wf_md',
    kind: 'workflow',
    name: 'Markdown 结果工作流',
    conversationId: 42,
    status: 'completed',
    hasResult: true,
    result: '结论见 [conversations.ts:137](/root/code/.helmx-worktrees/helm-bbcc88d1/packages/cli/src/commands/conversations.ts:137)',
    nodes: [node({ id: 'a', status: 'done', label: '核查' })],
  })
  const h = createWorkflowHostHarness({
    conversationId: 42,
    conversations: [summary(42, 'idle')],
    runsByConversation: { 42: [mdRun] },
    locale: 'en',
  })
  const ui = h.mountNode(e(WorkflowWorkbenchPanel, { conversation: summary(42, 'idle') }))
  try {
    await act(async () => {
      ui.container.querySelector<HTMLButtonElement>('.helmx-exec-card-main[aria-expanded]')!.click()
    })
    const expandBtn = [...ui.container.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('Expand'))!
    await act(async () => {
      expandBtn.click()
    })
    const mdEl = ui.container.querySelector<HTMLElement>('[data-testid="markdown-view"]')
    assert.ok(mdEl !== null, '字符串结果应通过 MarkdownView 渲染')
    assert.equal(mdEl.getAttribute('data-conversation-id'), '42', 'MarkdownView 应收到 run.conversationId')
    assert.ok(mdEl.classList.contains('wf-result-markdown'), '应合并 wf-result-markdown 类')
    assert.ok(mdEl.classList.contains('msg-ai-body'), '应合并 msg-ai-body 类')
  } finally {
    ui.unmount()
  }
})

test('DOM：ExecutionNodeRow 的 prompt 与字符串 output 走宿主 MarkdownView（优先传节点 conversationId）；gate 与 JSON output 保留 pre', { timeout: 60_000 }, async () => {
  const conv11 = makeConvSummary(11, { parentConversationId: 1, status: 'idle', title: '子代理节点' })
  const richRun = run({
    id: 'wf_node_md',
    kind: 'workflow',
    name: 'Markdown 校验流',
    status: 'completed',
    nodes: [
      node({
        id: 'agent-1',
        kind: 'agent',
        status: 'done',
        conversationId: 11,
        label: '审查员',
        prompt: '### 任务目标\n\n- **检查** `src/app.ts`',
        output: '## 节点输出\n\n- **通过** `ok`',
        gateCommand: 'pnpm test',
        gate: { ok: true, exitCode: 0, output: 'all passed' },
      }),
      node({
        id: 'action-1',
        kind: 'action',
        status: 'done',
        label: '结构化动作',
        output: { passed: 3, failed: 0 },
      }),
      node({
        id: 'action-2',
        kind: 'action',
        status: 'done',
        label: '远程 Shell 动作',
        output: { ok: true, exitCode: 0, output: 'magpie Pulling\nDone\n' },
      }),
    ],
    result: '## 工作流报告\n\n- **全部完成** `report.md`',
  })

  const h = createWorkflowHostHarness({
    conversationId: 1,
    conversations: [summary(1, 'idle'), conv11],
    runsByConversation: { 1: [richRun] },
    locale: 'en',
  })

  const ui = h.mountNode(e(WorkflowWorkbenchPanel, { conversation: summary(1, 'idle') }))
  try {
    // 0. 已完成卡片默认折叠，先展开主卡片
    await act(async () => {
      ui.container.querySelector<HTMLButtonElement>('.helmx-exec-card-main[aria-expanded]')!.click()
    })
    // 1. 展开 WorkflowRunCard 字符串 result -> 走 .wf-result-box [data-testid="markdown-view"].msg-ai-body.wf-result-markdown
    const expandBtn = [...ui.container.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('Expand'))!
    await act(async () => { expandBtn.click() })
    const resultMd = ui.container.querySelector('.wf-result-box [data-testid="markdown-view"].msg-ai-body.wf-result-markdown')
    assert.ok(resultMd !== null)
    assert.equal(resultMd.getAttribute('data-conversation-id'), '1')
    assert.equal(resultMd.querySelector('h2')?.textContent, '工作流报告')
    assert.equal(resultMd.querySelector('li strong')?.textContent, '全部完成')
    assert.equal(resultMd.querySelector('li code')?.textContent, 'report.md')

    // 2. 展开 ExecutionNodeRow (agent-1)：prompt & 字符串 output 走 .wf-node-md-box MarkdownView；gate 保留 pre
    const agentDetailToggle = ui.container.querySelector<HTMLButtonElement>('.wf-phase-nodes .helmx-exec-card-disclosure[aria-expanded]')
    assert.ok(agentDetailToggle !== null)
    await act(async () => { agentDetailToggle.click() })

    const agentCard = agentDetailToggle.closest('.helmx-exec-card')!
    const mdBoxes = [...agentCard.querySelectorAll('[data-testid="markdown-view"].msg-ai-body.wf-result-markdown.wf-node-md-box')]
    assert.equal(mdBoxes.length, 2, 'prompt 与字符串 output 均应走 MarkdownView')
    assert.equal(mdBoxes[0]!.getAttribute('data-conversation-id'), '11', '节点 prompt 应优先传入节点 conversationId')
    assert.equal(mdBoxes[1]!.getAttribute('data-conversation-id'), '11', '节点字符串 output 应优先传入节点 conversationId')
    assert.equal(mdBoxes[0]!.querySelector('h3')?.textContent, '任务目标')
    assert.equal(mdBoxes[0]!.querySelector('strong')?.textContent, '检查')
    assert.equal(mdBoxes[1]!.querySelector('h2')?.textContent, '节点输出')
    assert.equal(mdBoxes[1]!.querySelector('strong')?.textContent, '通过')
    assert.equal(mdBoxes[1]!.querySelector('code')?.textContent, 'ok')

    const gatePres = [...agentCard.querySelectorAll('pre.code-block-pre.wf-pre code')].map((el) => el.textContent)
    assert.deepEqual(gatePres, ['pnpm test', 'all passed'])

    // 3. 展开 ExecutionNodeRow (action-1)：对象 output 保留 pre.code-block-pre.wf-pre code
    const actionBtn = [...ui.container.querySelectorAll<HTMLButtonElement>('.wf-phase-nodes .helmx-exec-card-main[aria-expanded]')].find((b) =>
      (b.textContent ?? '').includes('结构化动作'),
    )
    assert.ok(actionBtn !== undefined)
    await act(async () => { actionBtn.click() })
    const actionCard = actionBtn.closest('.helmx-exec-card')!
    assert.equal(actionCard.querySelectorAll('.wf-node-md-box').length, 0)
    assert.match(actionCard.querySelector('pre.code-block-pre.wf-pre code')?.textContent ?? '', /"passed": 3/)

    // 4. 展开 ExecutionNodeRow (action-2)：Shell { ok, exitCode, output } 直接以可读文本展示而非转义 JSON
    const shellBtn = [...ui.container.querySelectorAll<HTMLButtonElement>('.wf-phase-nodes .helmx-exec-card-main[aria-expanded]')].find((b) =>
      (b.textContent ?? '').includes('远程 Shell 动作'),
    )
    assert.ok(shellBtn !== undefined)
    await act(async () => { shellBtn.click() })
    const shellCard = shellBtn.closest('.helmx-exec-card')!
    assert.equal(shellCard.querySelector('pre.code-block-pre.wf-pre code')?.textContent, 'magpie Pulling\nDone')
  } finally {
    ui.unmount()
  }
})

test('WorkflowWorkbenchPanel：切换 conversationId 时重置 openRunIds 与 resultOpenIds 折叠状态', { timeout: 60_000 }, async () => {
  const conv1 = summary(1, 'idle')
  const conv2 = summary(2, 'idle')
  const makeCompleted = (convId: number, runId: string, resultText: string): WorkflowRunSummary => ({
    id: runId,
    name: `flow-${convId}`,
    conversationId: convId,
    kind: 'workflow',
    status: 'completed',
    createdAt: 100,
    updatedAt: 200,
    settledAt: 200,
    hasResult: true,
    result: resultText,
    nodes: [node({ id: 'agent-1', kind: 'agent', status: 'done', label: 'worker' })],
  })
  const runsByConversation: Record<number, WorkflowRunSummary[]> = {
    1: [makeCompleted(1, 'wf_conv1_a', 'conv1-result-body'), makeCompleted(1, 'wf_conv1_b', 'conv1-second-body')],
    2: [makeCompleted(2, 'wf_conv2_a', 'conv2-result-body'), makeCompleted(2, 'wf_conv2_b', 'conv2-second-body')],
  }

  const h = createWorkflowHostHarness({
    conversationId: 1,
    conversations: [conv1, conv2],
    runsByConversation,
    locale: 'en',
  })

  const ui = h.mountNode(e(WorkflowWorkbenchPanel, { conversation: conv1 }))
  try {
    // 非运行中卡片全部默认收起；手动展开两张卡和其中一张的结果，切会话再切回时必须全部重置为默认收起
    const toggles1 = [...ui.container.querySelectorAll<HTMLButtonElement>('.helmx-exec-card-container > .helmx-exec-card-header > .helmx-exec-card-main[aria-expanded]')]
    assert.equal(toggles1.length, 2)
    assert.equal(toggles1[0]?.getAttribute('aria-expanded'), 'false')
    assert.equal(toggles1[1]?.getAttribute('aria-expanded'), 'false')
    await act(async () => {
      toggles1[0]!.click()
      toggles1[1]!.click()
    })
    const expandResultBtn = [...ui.container.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => (b.textContent ?? '').includes('Expand') && b.closest('[data-run-id="wf_conv1_a"]') !== null,
    )
    assert.ok(expandResultBtn !== undefined)
    await act(async () => {
      expandResultBtn.click()
    })
    assert.ok(ui.container.querySelector('[data-run-id="wf_conv1_a"] .wf-result-markdown') !== null)

    // Switch to conv2 and back to conv1: manual card open/resultOpen state must reset to defaults.
    ui.rerender(e(WorkflowWorkbenchPanel, { conversation: conv2 }))
    await act(async () => {
      await Promise.resolve()
    })
    assert.match(ui.container.textContent ?? '', /flow-2/)

    ui.rerender(e(WorkflowWorkbenchPanel, { conversation: conv1 }))
    await act(async () => {
      await Promise.resolve()
    })
    const resetToggles = [...ui.container.querySelectorAll<HTMLButtonElement>('.helmx-exec-card-container > .helmx-exec-card-header > .helmx-exec-card-main[aria-expanded]')]
    assert.equal(resetToggles[0]?.getAttribute('aria-expanded'), 'false', 'non-active first card resets to collapsed')
    assert.equal(resetToggles[1]?.getAttribute('aria-expanded'), 'false', 'second card manual expand must reset on conv switch')
    assert.ok(
      ui.container.querySelector('[data-run-id="wf_conv1_a"] .wf-result-markdown') === null,
      'resultOpenIds must reset on conv switch (back to collapsed preview)',
    )
  } finally {
    ui.unmount()
  }
})

test('DOM：WorkflowWorkbenchPanel 统一模型徽章展示（独立子代理、折叠/展开工作流卡、多模型去重溢出与纯 action 隐藏）', { timeout: 60_000 }, async () => {
  const rootConv = summary(1, 'idle')
  const convLiveSub = makeConvSummary(11, {
    parentConversationId: 1,
    parentToolCallId: 'call-sub-live',
    status: 'working',
    model: 'openai/gpt-5',
    thinkingLevel: 'high',
    title: '在线子代理',
  })
  const convWfAgent1 = makeConvSummary(21, {
    parentConversationId: 1,
    status: 'idle',
    model: 'openai/gpt-5',
    title: '步骤一',
  })

  const subLiveRun = run({
    id: 'wf_sub_live',
    kind: 'subagent',
    name: '在线子代理',
    status: 'running',
    createdAt: 100,
    updatedAt: 200,
    parentToolCallId: 'call-sub-live',
    nodes: [node({ id: 's1', kind: 'agent', status: 'running', conversationId: 11 })],
  })
  const subHistRun = run({
    id: 'wf_sub_hist',
    kind: 'subagent',
    name: '历史子代理',
    status: 'completed',
    createdAt: 90,
    updatedAt: 95,
    nodes: [node({ id: 's2', kind: 'agent', status: 'done', model: 'anthropic/claude-sonnet-4-5' })],
  })
  const singleModelWf = run({
    id: 'wf_single_model',
    kind: 'workflow',
    name: '单模型工作流',
    status: 'completed',
    createdAt: 80,
    updatedAt: 85,
    nodes: [
      node({ id: 'a1', kind: 'agent', status: 'done', label: '检索', conversationId: 21 }),
      node({ id: 'a2', kind: 'agent', status: 'done', label: '总结', model: 'openai/gpt-5' }),
      node({ id: 'act1', kind: 'action', status: 'done', label: '写文件', model: 'should-not-show/action' }),
    ],
  })
  const multiModelWf = run({
    id: 'wf_multi_model',
    kind: 'workflow',
    name: '多模型工作流',
    status: 'completed',
    createdAt: 70,
    updatedAt: 75,
    nodes: [
      node({ id: 'm1', kind: 'agent', status: 'done', label: 'S1', model: 'openai/gpt-5' }),
      node({ id: 'm2', kind: 'agent', status: 'done', label: 'S2', model: 'anthropic/claude-sonnet-4-5' }),
      node({ id: 'm3', kind: 'agent', status: 'done', label: 'S3', model: 'google/gemini-2.5-pro' }),
      node({ id: 'm4', kind: 'agent', status: 'done', label: 'S4', model: 'deepseek/deepseek-r1' }),
    ],
  })
  const actionOnlyWf = run({
    id: 'wf_action_only',
    kind: 'workflow',
    name: '纯动作工作流',
    status: 'completed',
    createdAt: 60,
    updatedAt: 65,
    nodes: [node({ id: 'act', kind: 'action', status: 'done', label: '只跑动作' })],
  })

  const h = createWorkflowHostHarness({
    conversationId: 1,
    conversations: [rootConv, convLiveSub, convWfAgent1],
    runsByConversation: { 1: [subLiveRun, subHistRun, singleModelWf, multiModelWf, actionOnlyWf] },
    locale: 'en',
  })

  const ui = h.mountNode(e(WorkflowWorkbenchPanel, { conversation: rootConv }))
  try {
    // 1. 独立子代理（有实时 conversation summary 但缺省 node.model，同时展示真实 thinkingLevel）
    const subLiveEl = ui.container.querySelector('[data-run-id="wf_sub_live"]')
    assert.ok(subLiveEl !== null)
    const subLiveBadge = subLiveEl.querySelector('.helmx-exec-card-meta .helmx-model-badge.badge.badge-neutral.mono')
    assert.ok(subLiveBadge !== null, '实时子代理即使 node.model 缺失也必须从 summary.model 渲染统一 ModelBadge')
    assert.equal(subLiveBadge.textContent, 'gpt-5·high')
    assert.equal(subLiveBadge.getAttribute('title'), 'openai/gpt-5 · thinking: high')

    // 2. 历史子代理（统一 ExecutionCard：Meta 层直接可见，详情体默认收起，展开后呈现详情区）
    const subHistEl = ui.container.querySelector('[data-run-id="wf_sub_hist"]')
    assert.ok(subHistEl !== null)
    const subHistToggle = subHistEl.querySelector<HTMLButtonElement>('.helmx-exec-card-main[aria-expanded]')!
    assert.equal(subHistToggle.getAttribute('aria-expanded'), 'false')
    const subHistBadge = subHistEl.querySelector('.helmx-exec-card-meta .helmx-model-badge.badge.badge-neutral.mono')
    assert.ok(subHistBadge !== null, '历史子代理收起态也通过统一 Meta 层展示持久化 node.model 徽章')
    assert.equal(subHistBadge.textContent, 'claude-sonnet-4-5')
    assert.equal(subHistBadge.getAttribute('title'), 'anthropic/claude-sonnet-4-5')
    await act(async () => { subHistToggle.click() })
    assert.equal(subHistToggle.getAttribute('aria-expanded'), 'true')

    // 3. 单模型工作流（折叠态与展开态均在 .helmx-exec-card-meta 展示去重后的 1 个模型徽章，KvGrid 展示 ModelBadge，action 步骤不显示模型徽章）
    const singleCard = ui.container.querySelector('[data-run-id="wf_single_model"]')
    assert.ok(singleCard !== null)
    const singleToggle = singleCard.querySelector<HTMLButtonElement>('.helmx-exec-card-main[aria-expanded]')!
    assert.equal(singleToggle.getAttribute('aria-expanded'), 'false', '单模型工作流默认折叠')
    const singleMetaBadges = [...singleCard.querySelectorAll('.helmx-exec-card-meta .helmx-model-badge.badge.badge-neutral.mono')]
    assert.equal(singleMetaBadges.length, 1, '折叠态去重后展示 1 个模型徽章')
    assert.equal(singleMetaBadges[0]!.textContent, 'gpt-5')
    assert.equal(singleMetaBadges[0]!.getAttribute('title'), 'openai/gpt-5')

    await act(async () => { singleToggle.click() })
    assert.equal(singleToggle.getAttribute('aria-expanded'), 'true')
    assert.equal(singleCard.querySelectorAll(':scope > .helmx-exec-card > .helmx-exec-card-body > .helmx-exec-card-meta .helmx-model-badge').length, 1, '展开后头部徽章仍在')
    assert.ok((singleCard.querySelector('.kv-grid .helmx-model-badge')?.getAttribute('title') ?? '').includes('openai/gpt-5'), 'KvGrid 展示完整模型 tooltip')

    const stepCards = [...singleCard.querySelectorAll('.wf-phase-nodes .helmx-exec-card')]
    assert.equal(stepCards.length, 3)
    assert.equal(stepCards[0]!.querySelector('.helmx-exec-card-meta .helmx-model-badge')?.textContent, 'gpt-5')
    assert.equal(stepCards[1]!.querySelector('.helmx-exec-card-meta .helmx-model-badge')?.textContent, 'gpt-5')
    assert.ok(stepCards[2]!.querySelector('.helmx-model-badge') === null, 'action 节点绝不渲染模型徽章')

    // 4. 多模型工作流（>3 个不同模型显示前 3 个 + +1 溢出徽章）
    const multiCard = ui.container.querySelector('[data-run-id="wf_multi_model"]')
    assert.ok(multiCard !== null)
    const multiRunMeta = multiCard.querySelector('.helmx-exec-card-meta')
    assert.ok(multiRunMeta !== null)
    const multiBadges = [...multiRunMeta.querySelectorAll('.badge')]
    assert.equal(multiBadges.length, 4)
    assert.deepEqual(
      multiBadges.slice(0, 3).map((el) => el.textContent),
      ['gpt-5', 'claude-sonnet-4-5', 'gemini-2.5-pro'],
    )
    assert.equal(multiBadges[3]!.textContent, '+1')
    assert.equal(multiBadges[3]!.getAttribute('title'), 'deepseek/deepseek-r1')

    // 5. 纯 action 工作流不含业务模型徽章
    const actionCard = ui.container.querySelector('[data-run-id="wf_action_only"]')
    assert.ok(actionCard !== null)
    assert.equal(actionCard.querySelectorAll('.helmx-model-badge').length, 0, '纯 action 工作流不渲染模型徽章')
  } finally {
    ui.unmount()
  }
})

test('DOM：ExecutionNodeRow 副行对齐 Swarm（零 corner-down-right、冒号分隔、消费 outputPreview）且瘦身步骤/独立子代理详情按需懒 inspect 回填', { timeout: 60_000 }, async () => {
  const rootConv = summary(1, 'idle')
  const conv11 = makeConvSummary(11, { parentConversationId: 1, status: 'done', title: '子代理节点' })
  const conv12 = makeConvSummary(12, { parentConversationId: 1, parentToolCallId: 'call-live', status: 'working', title: '运行中子代理' })

  const slimWfRun = run({
    id: 'wf_slim_steps',
    kind: 'workflow',
    name: '瘦身步骤工作流',
    conversationId: 1,
    status: 'completed',
    createdAt: 100,
    updatedAt: 200,
    hasResult: true,
    resultPreview: '总结论完成',
    nodes: [
      node({
        id: 'step-1',
        kind: 'agent',
        status: 'done',
        label: '分析节点',
        outputPreview: '步骤一完成摘要',
        prompt: '简短提示词',
      }),
      node({
        id: 'act-1',
        kind: 'action',
        status: 'done',
        label: '写报告',
        outputPreview: 'action done',
      }),
    ],
  })

  const slimSubRun = run({
    id: 'wf_slim_sub',
    kind: 'subagent',
    name: '瘦身独立子代理',
    conversationId: 1,
    status: 'completed',
    createdAt: 90,
    updatedAt: 180,
    hasResult: true,
    resultPreview: '独立子代理结论',
    nodes: [
      node({
        id: 'sub-1',
        kind: 'agent',
        status: 'done',
        conversationId: 11,
        outputPreview: '子代理输出摘要',
      }),
    ],
  })

  const liveSubRun = run({
    id: 'wf_live_sub',
    kind: 'subagent',
    name: '实时工具子代理',
    conversationId: 1,
    status: 'running',
    createdAt: 110,
    updatedAt: 210,
    parentToolCallId: 'call-live',
    nodes: [node({ id: 'live-1', kind: 'agent', status: 'running', conversationId: 12 })],
  })

  let failSubOnce = true
  const h = createWorkflowHostHarness({
    conversationId: 1,
    conversations: [rootConv, conv11, conv12],
    conversationLives: {
      12: {
        conversationId: 12,
        text: '',
        tools: [{ callId: 't1', toolName: 'read', input: { path: '/tmp/foo.ts' }, status: 'running' }],
        updatedAt: 210,
      },
    },
    runsByConversation: { 1: [slimWfRun, slimSubRun, liveSubRun] },
    locale: 'en',
    onAction: (_plugin, actionId, input) => {
      if (actionId !== 'inspect') return undefined
      const runId = (input as { runId?: string } | undefined)?.runId
      if (runId === 'wf_slim_steps') {
        return {
          run: {
            ...slimWfRun,
            result: '## 总结\n\n工作流最终结论',
            nodes: [
              node({
                id: 'step-1',
                kind: 'agent',
                status: 'done',
                label: '分析节点',
                prompt: '完整提示词正文',
                output: '### 节点结论\n\n- **通过** `step-1`',
              }),
              node({ id: 'act-1', kind: 'action', status: 'done', label: '写报告', output: 'action done' }),
            ],
          },
        }
      }
      if (runId === 'wf_slim_sub') {
        if (failSubOnce) {
          failSubOnce = false
          throw new Error('子代理 inspect 暂时失败')
        }
        return {
          run: {
            ...slimSubRun,
            result: '## 独立输出\n\n子代理完整正文',
            nodes: [
              node({
                id: 'sub-1',
                kind: 'agent',
                status: 'done',
                conversationId: 11,
                output: '## 独立输出\n\n子代理完整正文',
              }),
            ],
          },
        }
      }
      return undefined
    },
  })

  const ui = h.mountNode(e(WorkflowWorkbenchPanel, { conversation: rootConv }))
  try {
    // 1. 挂载阶段零 inspect 请求（settled 独立子代理的详情体默认收起，单行副行统一展示）；展开工作流主卡片仍保持零 inspect 请求；所有副行无 corner-down-right SVG 图标且标签带冒号
    assert.equal(h.log.actions.filter((a) => a.actionId === 'inspect').length, 0)
    const subCard = ui.container.querySelector('[data-run-id="wf_slim_sub"]')!
    assert.equal(subCard.querySelectorAll('.wf-node-details').length, 0, 'settled 独立子代理未展开时不渲染详情体')
    assert.equal(subCard.querySelector('.wf-node-subline-tag')?.textContent, 'Output: ')
    assert.match(subCard.querySelector('.helmx-exec-card-live')?.textContent ?? '', /子代理输出摘要/)

    const wfCard = ui.container.querySelector('[data-run-id="wf_slim_steps"]')!
    const wfRunToggle = wfCard.querySelector<HTMLButtonElement>('.helmx-exec-card-main[aria-expanded]')!
    await act(async () => {
      wfRunToggle.click()
    })
    assert.equal(h.log.actions.filter((a) => a.actionId === 'inspect').length, 0, '仅展开工作流主卡片不得提前发起 inspect')

    const sublines = [...ui.container.querySelectorAll('.helmx-exec-card-live')]
    assert.equal(sublines.length, 2, '已完成嵌套工作流步骤保持干净单行，仅独立子代理(1)与实时运行子代理(1)渲染副行')
    for (const subline of sublines) {
      assert.equal(subline.querySelectorAll('svg').length, 0, '副行不得再渲染回车/拐角 SVG 图标')
    }

    const wfStepCards = [...wfCard.querySelectorAll('.wf-phase-nodes .helmx-exec-card')]
    assert.ok(wfStepCards[0]!.querySelector('.helmx-exec-card-live') === null, '已完成的嵌套工作流步骤不堆砌 Output 原始摘要副行')

    const liveCard = ui.container.querySelector('[data-run-id="wf_live_sub"]')!
    assert.equal(liveCard.querySelector('.wf-node-subline-tag')?.textContent, 'Tool: ')
    assert.match(liveCard.querySelector('.helmx-exec-card-live')?.textContent ?? '', /read:/)

    // 2. 展开工作流瘦身步骤详情 -> 按需触发 1 次 inspect 并回填 MarkdownView；再展开总结果复用缓存不重发
    const stepToggle = wfStepCards[0]!.querySelector<HTMLButtonElement>('.helmx-exec-card-main[aria-expanded]')!
    await act(async () => {
      stepToggle.click()
    })
    await waitFor(() => wfStepCards[0]!.querySelector('.wf-node-md-box strong')?.textContent === '通过')
    assert.equal(h.log.actions.filter((a) => a.actionId === 'inspect').length, 1)
    assert.match(wfStepCards[0]!.textContent ?? '', /完整提示词正文/)

    const expandResultBtn = [...wfCard.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('Expand'))!
    await act(async () => {
      expandResultBtn.click()
    })
    await waitFor(() => wfCard.querySelector('.wf-result-box [data-testid="markdown-view"]') !== null)
    assert.equal(h.log.actions.filter((a) => a.actionId === 'inspect').length, 1, '已命中同一 run inspect 缓存不重复请求')

    // 3. 展开 settled 独立瘦身子代理卡片 -> 按需触发 inspect，失败可重试，收起彻底隐藏详情体、再展开命中缓存
    const subCollapseBtn = subCard.querySelector<HTMLButtonElement>('.helmx-exec-card-disclosure[aria-expanded]')!
    assert.equal(subCollapseBtn.getAttribute('aria-expanded'), 'false')
    await act(async () => {
      subCollapseBtn.click()
    })
    assert.equal(subCollapseBtn.getAttribute('aria-expanded'), 'true')
    await waitFor(() => (subCard.textContent ?? '').includes('子代理 inspect 暂时失败'))
    assert.equal(h.log.actions.filter((a) => a.actionId === 'inspect').length, 2)

    const retrySubBtn = [...subCard.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === 'Retry')!
    await act(async () => {
      retrySubBtn.click()
    })
    await waitFor(() => (subCard.querySelector('.wf-node-md-box')?.textContent ?? '').includes('子代理完整正文'))
    assert.equal(h.log.actions.filter((a) => a.actionId === 'inspect').length, 3)

    // 收起彻底隐藏详情体，再展开命中缓存不重发 inspect
    await act(async () => {
      subCollapseBtn.click()
    })
    assert.equal(subCollapseBtn.getAttribute('aria-expanded'), 'false')
    assert.equal(subCard.querySelectorAll('.wf-node-md-box').length, 0)

    await act(async () => {
      subCollapseBtn.click()
    })
    assert.ok((subCard.querySelector('.wf-node-md-box')?.textContent ?? '').includes('子代理完整正文'))
    assert.equal(h.log.actions.filter((a) => a.actionId === 'inspect').length, 3, '独立子代理命中缓存不重发 inspect')
  } finally {
    ui.unmount()
  }
})

test('WorkflowWorkbenchPanel：running/blocked 置顶但与已结束卡片一致默认收起；其余按时间倒序；用户展开态跨后台刷新与运行结束保持，手动收起绝不回弹（含时间线聚焦与独立子代理）', { timeout: 60_000 }, async () => {
  const rootConv = summary(1, 'idle')
  const convBlocked = makeConvSummary(11, {
    parentConversationId: 1,
    status: 'blocked',
    pendingAskCount: 1,
    title: '审批子会话',
    updatedAt: 50,
  })
  const convWorking = makeConvSummary(12, {
    parentConversationId: 1,
    status: 'working',
    title: '执行子会话',
    doing: 'bash: pnpm verify',
    updatedAt: 80,
  })
  const convSubFailed = makeConvSummary(13, {
    parentConversationId: 1,
    status: 'error',
    title: '历史失败子代理',
    updatedAt: 200,
  })
  const convGrandchild = makeConvSummary(23, {
    parentConversationId: 13,
    status: 'error',
    title: '嵌套失败孙子会话',
    updatedAt: 200,
  })

  const rBlocked = run({
    id: 'wf_blocked',
    kind: 'workflow',
    name: '等审批工作流',
    status: 'running',
    createdAt: 10,
    updatedAt: 50,
    nodes: [node({ id: 'b1', kind: 'agent', status: 'running', conversationId: 11 })],
  })
  const rWorking = run({
    id: 'wf_working',
    kind: 'workflow',
    name: '运行中工作流',
    status: 'running',
    createdAt: 20,
    updatedAt: 80,
    nodes: [node({ id: 'w1', kind: 'agent', status: 'running', conversationId: 12 })],
  })
  const rNewDone = run({
    id: 'wf_new_done',
    kind: 'workflow',
    name: '较新完成工作流',
    status: 'completed',
    createdAt: 400,
    updatedAt: 500,
    result: '### 完成报告\n\n一切正常',
    hasResult: true,
    nodes: [node({ id: 'd1', kind: 'action', status: 'done', label: 'ok' })],
  })
  const rOldFailed = run({
    id: 'wf_old_failed',
    kind: 'workflow',
    name: '更早失败工作流',
    status: 'failed',
    error: '上游报错',
    createdAt: 300,
    updatedAt: 400,
    nodes: [node({ id: 'f1', kind: 'action', status: 'failed', label: 'fail' })],
  })
  const rSubFailed = run({
    id: 'wf_sub_failed',
    kind: 'subagent',
    name: '更早失败子代理',
    status: 'failed',
    error: '子代理执行异常',
    createdAt: 150,
    updatedAt: 200,
    nodes: [{ id: 's1', kind: 'agent', status: 'failed', conversationId: 13 }],
  })
  const rGrandSub = run({
    id: 'wf_grand_sub',
    kind: 'subagent',
    conversationId: 13,
    name: '孙子任务',
    status: 'failed',
    createdAt: 160,
    updatedAt: 200,
    nodes: [{ id: 'g1', kind: 'agent', status: 'failed', conversationId: 23 }],
  })

  const h = createWorkflowHostHarness({
    conversationId: 1,
    conversations: [rootConv, convBlocked, convWorking, convSubFailed, convGrandchild],
    runsByConversation: { 1: [rOldFailed, rSubFailed, rWorking, rNewDone, rBlocked, rGrandSub] },
    locale: 'en',
  })

  // 1. 无聚焦参数进入：blocked & working 仍置顶，但与已结束卡片一样默认收起；done / failed 按时间倒序
  const ui1 = h.mountNode(e(WorkflowWorkbenchPanel, { conversation: rootConv }))
  try {
    const orderedIds = [...ui1.container.querySelectorAll('.wf-workbench-item')].map((el) =>
      el.getAttribute('data-run-id'),
    )
    assert.deepEqual(orderedIds, ['wf_blocked', 'wf_working', 'wf_new_done', 'wf_old_failed', 'wf_sub_failed'])

    const card = (runId: string): Element => ui1.container.querySelector(`[data-run-id="${runId}"]`)!
    const expandedOf = (runId: string): string | null | undefined =>
      card(runId).querySelector('.helmx-exec-card-main[aria-expanded]')?.getAttribute('aria-expanded')
    const clickRunToggle = async (runId: string): Promise<void> => {
      await act(async () => {
        card(runId).querySelector<HTMLButtonElement>('.helmx-exec-card-main[aria-expanded]')!.click()
      })
    }

    assert.equal(expandedOf('wf_blocked'), 'false', 'blocked 工作流与已结束卡片一致默认收起')
    assert.equal(expandedOf('wf_working'), 'false', 'running 工作流与已结束卡片一致默认收起')
    assert.equal(expandedOf('wf_new_done'), 'false')
    assert.equal(expandedOf('wf_old_failed'), 'false')
    assert.equal(
      card('wf_sub_failed').querySelector('.helmx-exec-card-disclosure')?.getAttribute('aria-expanded'),
      'false',
      'settled 失败独立子代理默认收起详情与子树',
    )
    assert.ok(card('wf_working').querySelector('.wf-run-body') === null, '未展开的 running 卡片不渲染详情体')
    assert.ok(card('wf_sub_failed').querySelector('.wf-node-children') === null, '未展开时子树隐藏')

    // 运行中工作流顶栏无中止按钮，中止落在展开详情底部并经 ConfirmDialog 二次确认
    assert.ok(
      card('wf_working').querySelector(':scope > .helmx-exec-card > .helmx-exec-card-header .btn-danger') === null,
      '工作流卡头部不渲染中止按钮',
    )
    await clickRunToggle('wf_working')
    assert.equal(expandedOf('wf_working'), 'true')
    assert.ok(
      card('wf_working').querySelector('.wf-detail-danger-footer .btn-danger') !== null,
      '展开后的工作流详情底部保留受保护的中止按钮',
    )

    // 待审批 Ask 横幅只存在于点开后的 blocked 详情里
    await clickRunToggle('wf_blocked')
    assert.match(card('wf_blocked').textContent ?? '', /Approval required in child agent/)

    // 展开 done 卡片后 Result 有 CopyButton
    await clickRunToggle('wf_new_done')
    assert.ok(card('wf_new_done').querySelector('.wf-result-actions button') !== null, '工作台结果区包含 CopyButton')

    // 后台刷新（updatedAt 推进）不改变任何展开态：点开的保持展开，未点开的保持收起
    await act(async () => {
      h.setRuns(1, [rOldFailed, rSubFailed, { ...rWorking, updatedAt: 85 }, rNewDone, rBlocked, rGrandSub])
    })
    assert.equal(expandedOf('wf_working'), 'true', '用户点开的 running 卡片在后台刷新后保持展开')
    assert.equal(expandedOf('wf_blocked'), 'true', '用户点开的 blocked 卡片在后台刷新后保持展开')
    assert.equal(expandedOf('wf_new_done'), 'true', '用户点开的 done 卡片在后台刷新后保持展开')
    assert.equal(expandedOf('wf_old_failed'), 'false', '未点开的卡片不因后台刷新自动展开')

    // 用户手动折叠 running 的 wf_working，随后 runs 再次更新（updatedAt 刷新），绝不自动回弹打开
    await clickRunToggle('wf_working')
    assert.equal(expandedOf('wf_working'), 'false')
    await act(async () => {
      h.setRuns(1, [rOldFailed, rSubFailed, { ...rWorking, updatedAt: 90 }, rNewDone, rBlocked, rGrandSub])
    })
    assert.equal(expandedOf('wf_working'), 'false', '用户手动收起的 running 卡片不得在后台刷新时回弹打开')

    // 用户点开过的 wf_blocked 在子审批与运行一并结束（settled failed）后仍保持展开（与已结束卡片一致）；未点开的仍收起
    await act(async () => {
      h.setConversations([
        rootConv,
        { ...convBlocked, status: 'error', pendingAskCount: 0, updatedAt: 95 },
        convWorking,
        convSubFailed,
        convGrandchild,
      ])
      h.setRuns(1, [
        rOldFailed,
        rSubFailed,
        { ...rWorking, updatedAt: 90 },
        rNewDone,
        { ...rBlocked, status: 'failed', error: '审批超时', updatedAt: 95, settledAt: 95, nodes: [node({ id: 'b1', status: 'failed', conversationId: 11 })] },
        rGrandSub,
      ])
    })
    assert.equal(expandedOf('wf_blocked'), 'true', '运行结束不改变用户点开的展开态')
    assert.equal(expandedOf('wf_old_failed'), 'false', '未点开的卡片在运行结束后仍保持收起')

    // 失败独立子代理可点开展示嵌套子树，再点必须能关闭
    const subCollapseBtn = ui1.container.querySelector<HTMLButtonElement>(
      '[data-run-id="wf_sub_failed"] .helmx-exec-card-disclosure',
    )!
    await act(async () => {
      subCollapseBtn.click()
    })
    assert.equal(subCollapseBtn.getAttribute('aria-expanded'), 'true')
    assert.ok(ui1.container.querySelector('[data-run-id="wf_sub_failed"] .wf-node-children') !== null)
    await act(async () => {
      subCollapseBtn.click()
    })
    assert.equal(subCollapseBtn.getAttribute('aria-expanded'), 'false')
    assert.equal(ui1.container.querySelectorAll('[data-run-id="wf_sub_failed"] .wf-node-children').length, 0)
  } finally {
    ui1.unmount()
  }

  // 2. 从时间线带 params.runId 聚焦进入：仅首次默认展开；点关闭后重渲染与 runs 刷新绝不弹回
  const focusParams = { runId: 'wf_old_failed' }
  const ui2 = h.mountNode(e(WorkflowWorkbenchPanel, { conversation: rootConv, params: focusParams }))
  try {
    const failedToggle = ui2.container.querySelector<HTMLButtonElement>('[data-run-id="wf_old_failed"] .helmx-exec-card-main[aria-expanded]')!
    assert.equal(failedToggle.getAttribute('aria-expanded'), 'true', '时间线跳转目标首次展开')
    await act(async () => {
      failedToggle.click()
    })
    assert.equal(failedToggle.getAttribute('aria-expanded'), 'false', '点击收起必须立刻关上')

    ui2.rerender(e(WorkflowWorkbenchPanel, { conversation: { ...rootConv, updatedAt: 999 }, params: focusParams }))
    await act(async () => {
      await Promise.resolve()
    })
    assert.equal(
      ui2.container.querySelector('[data-run-id="wf_old_failed"] .helmx-exec-card-main[aria-expanded]')?.getAttribute('aria-expanded'),
      'false',
      '带同 params 刷新后绝不回弹展开',
    )
  } finally {
    ui2.unmount()
  }
})

test('WorkflowWorkbenchPanel：working 子代理按创建锚点旧→新固定展示，后台 updatedAt 刷新不跳位；结束后按 updatedAt 回到已结束区', { timeout: 60_000 }, async () => {
  const rootConv = summary(1, 'idle')
  const convOld = makeConvSummary(11, { parentConversationId: 1, status: 'working', title: '先启动子代理', createdAt: 100, updatedAt: 100 })
  const convNew = makeConvSummary(12, { parentConversationId: 1, status: 'working', title: '后启动子代理', createdAt: 300, updatedAt: 300 })
  const rOld = run({
    id: 'wf_sub_old',
    kind: 'subagent',
    name: 'subagent',
    status: 'running',
    createdAt: 90,
    updatedAt: 100,
    nodes: [node({ id: 's1', kind: 'agent', status: 'running', conversationId: 11 })],
  })
  const rNew = run({
    id: 'wf_sub_new',
    kind: 'subagent',
    name: 'subagent',
    status: 'running',
    createdAt: 290,
    updatedAt: 300,
    nodes: [node({ id: 's1', kind: 'agent', status: 'running', conversationId: 12 })],
  })

  const h = createWorkflowHostHarness({
    conversationId: 1,
    conversations: [rootConv, convNew, convOld],
    runsByConversation: { 1: [rNew, rOld] },
    locale: 'en',
  })
  const ui = h.mountNode(e(WorkflowWorkbenchPanel, { conversation: rootConv }))
  try {
    const order = () =>
      [...ui.container.querySelectorAll('.wf-workbench-item')].map((el) => el.getAttribute('data-run-id'))
    assert.deepEqual(order(), ['wf_sub_old', 'wf_sub_new'], '同桶 working 子代理按创建锚点旧→新，与输入顺序无关')

    // 后启动的子代理持续推进 updatedAt（旧实现会跳到最前）
    await act(async () => {
      h.setRuns(1, [rOld, { ...rNew, updatedAt: 99_000 }])
    })
    assert.deepEqual(order(), ['wf_sub_old', 'wf_sub_new'], 'updatedAt 推进不得让后启动子代理跳位')
    assert.ok(ui.container.textContent!.includes('后启动子代理'))

    // 先启动子代理结束：离开活跃区，落在 working 之后（已结束区按 updatedAt 倒序）
    await act(async () => {
      h.setConversations([rootConv, convNew, { ...convOld, status: 'done' }])
      h.setRuns(1, [
        { ...rOld, status: 'completed', updatedAt: 99_000, nodes: [node({ id: 's1', kind: 'agent', status: 'done', conversationId: 11 })] },
        rNew,
      ])
    })
    assert.deepEqual(order(), ['wf_sub_new', 'wf_sub_old'], '已结束项回到已结束区且排在活跃项之后')
    assert.equal(
      ui.container.querySelector('[data-run-id="wf_sub_old"] .helmx-exec-card-disclosure')?.getAttribute('aria-expanded'),
      'false',
      '结束后的独立子代理卡片默认收起',
    )
  } finally {
    ui.unmount()
  }
})
