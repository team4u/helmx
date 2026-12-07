/**
 * 后台结算汇报折叠展示测试（builtin:workflow 真实 client 编译产物 + @helmx/ui / @helmx/plugin-client）：
 * 1. 纯解析 parsers.ts：直读 meta.report（保留 string/JSON/null/false/0/空串、failed/aborted、
 *    execution.conversationId、otherRunningTasks）；缺失/损坏返回 invalid 且保留原文，绝不刮文本；
 * 2. BackgroundReportCard DOM：完成态默认收起，失败/中止/损坏默认展开；复制原文实写剪贴板、
 *    子会话导航不触发折叠、使用 KvGrid / Callout 宿主原语、损坏显式标注且不伪造成功。
 */
import assert from 'node:assert/strict'
import { before, test } from 'node:test'
import type { ConversationEntry, TimelineRendererProps } from '@helmx/protocol'
import {
  React,
  act,
  createWorkflowHostHarness,
  importWorkflowClientModule,
  importWorkflowParsers,
  mountSharedPluginNamespaces,
} from './helpers/workflow-client-harness.js'

const e = React.createElement
mountSharedPluginNamespaces({ realHooks: true })

let parsers: Awaited<ReturnType<typeof importWorkflowParsers>>
let BackgroundReportCard: (props: TimelineRendererProps) => React.ReactElement
let SubagentSteerCard: (props: TimelineRendererProps) => React.ReactElement

before(async () => {
  parsers = await importWorkflowParsers()
  const client = await importWorkflowClientModule('index.tsx', undefined, { realHooks: true })
  BackgroundReportCard = client['BackgroundReportCard'] as typeof BackgroundReportCard
  SubagentSteerCard = client['SubagentSteerCard'] as typeof SubagentSteerCard
}, { timeout: 60_000 })

interface ReportOverrides {
  kind?: 'subagent_report' | 'workflow_report'
  runId?: string
  report?: Record<string, unknown>
  omitReport?: boolean
  meta?: Record<string, unknown>
  text?: string
}

function makeReportEntry(overrides: ReportOverrides = {}, entryId = '51'): ConversationEntry {
  const runId = overrides.runId ?? 'wf_abc123'
  const kind = overrides.kind ?? 'subagent_report'
  const report = {
    runId,
    status: 'completed',
    otherRunningTasks: [],
    ...overrides.report,
  }
  return {
    id: entryId,
    kind: 'helmx.input',
    data: {
      id: `helmx:subagent-report:${runId}`,
      text:
        overrides.text ??
        `后台子代理任务已结算。以下为运行 ${runId} 的结果数据：\n${JSON.stringify(report)}`,
      origin: 'agent',
      createdAt: 100,
      meta: {
        backgroundRunId: runId,
        kind,
        renderer: 'workflow:background-report',
        ...(overrides.omitReport === true ? {} : { report }),
        ...overrides.meta,
      },
    },
  }
}

/** 折叠按钮：有导航目标时是独立 disclosure 兄弟按钮，否则由 body 按钮承接折叠。 */
function findToggle(host: HTMLElement): HTMLButtonElement | null {
  return host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-disclosure') ?? host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')
}

function clickToggle(host: HTMLElement): void {
  const btn = findToggle(host)
  assert.ok(btn !== null, '应存在公共行折叠按钮')
  act(() => btn.click())
}

async function withCapturedClipboard(run: (captured: string[]) => Promise<void>): Promise<void> {
  const captured: string[] = []
  const nav = globalThis.navigator as unknown as { clipboard?: unknown }
  const originalClipboard = Object.getOwnPropertyDescriptor(nav, 'clipboard')
  Object.defineProperty(nav, 'clipboard', {
    value: { writeText: async (text: string) => { captured.push(text) } },
    configurable: true,
    writable: true,
  })
  try {
    await run(captured)
  } finally {
    if (originalClipboard !== undefined) Object.defineProperty(nav, 'clipboard', originalClipboard)
    else delete nav.clipboard
  }
}

// ---------------------------------------------------------------------------
// 1. 纯解析：meta.report 直读、result 语义、终态与损坏输入
// ---------------------------------------------------------------------------

test('parse: string 与 JSON result 均保留（null/false/0/空串不丢），直读 meta.report 不刮文本', { timeout: 60_000 }, () => {
  const cases: Array<{ result: unknown; expect: unknown }> = [
    { result: '纯文本结论', expect: '纯文本结论' },
    { result: { done: true, n: 2 }, expect: { done: true, n: 2 } },
    { result: null, expect: null },
    { result: false, expect: false },
    { result: 0, expect: 0 },
    { result: '', expect: '' },
  ]
  for (const c of cases) {
    const view = parsers.parseBackgroundReportEntry(
      makeReportEntry({ text: '纯人类可读说明，无任何 JSON 尾行', report: { result: c.result, status: 'completed' } }),
    )
    assert.equal(view.invalid, false, `result=${JSON.stringify(c.result)} 应从 meta.report 直接解析成功`)
    if (!view.invalid) {
      assert.equal(view.hasResult, true)
      assert.deepEqual(view.result, c.expect)
      assert.equal(view.rawText, '纯人类可读说明，无任何 JSON 尾行')
    }
  }
  const none = parsers.parseBackgroundReportEntry(makeReportEntry({ report: {} }))
  assert.equal(none.invalid, false)
  if (!none.invalid) assert.equal(none.hasResult, false)
})

test('parse: failed/aborted 终态、error、execution、otherRunningTasks、meta 一致性', { timeout: 60_000 }, () => {
  const failed = parsers.parseBackgroundReportEntry(
    makeReportEntry({
      kind: 'workflow_report',
      report: {
        status: 'failed',
        error: 'gate 校验未通过',
        otherRunningTasks: [{ runId: 'wf_x', name: '并行任务', kind: 'workflow' }],
      },
    }),
  )
  assert.equal(failed.invalid, false)
  if (!failed.invalid) {
    assert.equal(failed.kind, 'workflow_report')
    assert.equal(failed.status, 'failed')
    assert.equal(failed.error, 'gate 校验未通过')
    assert.equal(failed.executionConversationId, undefined)
    assert.deepEqual(failed.otherRunningTasks, [{ runId: 'wf_x', name: '并行任务', kind: 'workflow' }])
  }

  const aborted = parsers.parseBackgroundReportEntry(makeReportEntry({ report: { status: 'aborted', error: '被中止' } }))
  assert.equal(aborted.invalid, false)
  if (!aborted.invalid) assert.equal(aborted.status, 'aborted')

  const withExec = parsers.parseBackgroundReportEntry(
    makeReportEntry({ report: { status: 'completed', execution: { conversationId: 7, executionId: 9 } } }),
  )
  assert.equal(withExec.invalid, false)
  if (!withExec.invalid) assert.equal(withExec.executionConversationId, 7)

  assert.equal(parsers.parseBackgroundReportEntry(makeReportEntry({ report: { runId: 'wf_other' } })).invalid, true)
  assert.equal(parsers.parseBackgroundReportEntry(makeReportEntry({ report: { status: 'running' } })).invalid, true)
  assert.equal(
    parsers.parseBackgroundReportEntry(makeReportEntry({ report: { execution: { conversationId: 0 } } })).invalid,
    true,
  )
  assert.equal(
    parsers.parseBackgroundReportEntry(makeReportEntry({ report: { otherRunningTasks: [{ runId: 'wf_x' }] } })).invalid,
    true,
  )
})

test('parse: 缺失或损坏 meta.report / meta.kind 返回 invalid 且保留原文（不回退正文 JSON 刮取）', { timeout: 60_000 }, () => {
  const missingReport = parsers.parseBackgroundReportEntry(makeReportEntry({ omitReport: true }))
  assert.equal(missingReport.invalid, true)
  if (missingReport.invalid) assert.ok(missingReport.rawText.includes('wf_abc123'))

  const nonObjectReport = parsers.parseBackgroundReportEntry(
    makeReportEntry({ meta: { report: 'not-an-object' }, text: '损坏汇报原文' }),
  )
  assert.equal(nonObjectReport.invalid, true)
  if (nonObjectReport.invalid) assert.equal(nonObjectReport.rawText, '损坏汇报原文')

  assert.equal(parsers.parseBackgroundReportEntry(makeReportEntry({ meta: { kind: 'other' } })).invalid, true)
})

test('preview: 完成看结果首行；失败优先错误且截断', { timeout: 60_000 }, () => {
  const done = parsers.parseBackgroundReportEntry(makeReportEntry({ report: { result: 'abcdefgh\nsecond' } }))
  if (!done.invalid) {
    assert.equal(parsers.backgroundReportPreview(done, 120), 'abcdefgh')
    assert.equal(parsers.backgroundReportPreview(done, 5), 'abcd…')
  }
  const failed = parsers.parseBackgroundReportEntry(makeReportEntry({ report: { status: 'failed', error: 'boom' } }))
  if (!failed.invalid) assert.equal(parsers.backgroundReportPreview(failed, 120), 'boom')
})

// ---------------------------------------------------------------------------
// 2. BackgroundReportCard DOM：默认收起 / 展开 / 复制 / 导航 / 损坏
// ---------------------------------------------------------------------------

test('card: 默认收起单行回执，展开挂载 KvGrid 与正文并保持焦点与唯一 ID', { timeout: 60_000 }, async () => {
  const h = createWorkflowHostHarness({ conversationId: 1, locale: 'en' })
  const entry = makeReportEntry({ report: { result: '首行结论\n\n详细正文第二段' } })
  const ui = h.mountNode(e(BackgroundReportCard, { entry, conversationId: 1 }))
  try {
    const row = ui.container.querySelector('.helmx-timeline-row')
    assert.ok(row !== null, '渲染公共 TimelineRow 单行回执')
    assert.ok(row.hasAttribute('data-stacked') === true, '汇报卡是信息密集卡：声明 data-stacked，窄屏堆叠为多行')
    assert.equal(row.hasAttribute('data-error'), false)
    assert.equal(row.querySelector('.helmx-timeline-row-title')?.textContent, 'Subagent Report')
    assert.equal(row.querySelector('.helmx-timeline-row-summary')?.textContent, '首行结论')
    assert.equal(row.textContent?.includes('wf_abc123'), false, '收起态不常驻 runId')

    // 默认 fixture 无 execution 会话：无导航目标，body 按钮直接承接折叠（非 split 形态）
    const toggle = findToggle(ui.container)
    assert.ok(toggle !== null)
    assert.ok(toggle.classList.contains('helmx-timeline-row-body'), '无导航目标时折叠由 body 按钮承接')
    assert.equal(toggle.getAttribute('aria-expanded'), 'false')
    const bodyId = toggle.getAttribute('aria-controls')!
    assert.ok(document.getElementById(bodyId) !== null, '收起时 aria-controls 指向真实区域')

    const duplicate = h.mountNode(e(BackgroundReportCard, { entry, conversationId: 1 }))
    const dupId = duplicate.container.querySelector('button[aria-controls]')!.getAttribute('aria-controls')
    assert.notEqual(dupId, bodyId, '分屏同时渲染同一汇报时控件 ID 不重复')
    duplicate.unmount()

    assert.ok(ui.container.querySelector('.wf-report-expanded') === null)
    await act(async () => { toggle.focus() })
    clickToggle(ui.container)
    assert.equal(toggle.getAttribute('aria-expanded'), 'true')
    const expanded = ui.container.querySelector('.wf-report-expanded')
    assert.ok(expanded !== null)
    assert.ok(expanded.textContent?.includes('wf_abc123'))
    assert.ok(expanded.textContent?.includes('详细正文第二段'))
    assert.ok(document.activeElement === toggle, '展开保留焦点')

    clickToggle(ui.container)
    assert.equal(toggle.getAttribute('aria-expanded'), 'false')
    assert.ok(ui.container.querySelector('.wf-report-expanded') === null)
  } finally {
    ui.unmount()
  }
})

test('card: 复制原文实写剪贴板且不触发折叠开关', { timeout: 60_000 }, async () => {
  const h = createWorkflowHostHarness({ conversationId: 1, locale: 'en' })
  const entry = makeReportEntry({ report: { result: '首行结论\n\n详细正文第二段' } })
  const ui = h.mountNode(e(BackgroundReportCard, { entry, conversationId: 1 }))
  try {
    await withCapturedClipboard(async (captured) => {
      const btn = ui.container.querySelector<HTMLButtonElement>('button[aria-label="Copy"]')
      assert.ok(btn !== null)
      await act(async () => { btn.click() })
      assert.equal(captured.length, 1)
      assert.equal(captured[0], (entry.data as { text: string }).text)
    })
    assert.equal(ui.container.querySelector('button.helmx-timeline-row-disclosure, button.helmx-timeline-row-body')?.getAttribute('aria-expanded'), 'false')
  } finally {
    ui.unmount()
  }
})

test('card: JSON result 缩进代码块；失败/中止默认展开；工作流标题与在途快照', { timeout: 60_000 }, () => {
  const h = createWorkflowHostHarness({ conversationId: 1, locale: 'en' })
  const jsonUi = h.mountNode(e(BackgroundReportCard, { entry: makeReportEntry({ kind: 'workflow_report', report: { result: { done: true } } }), conversationId: 1 }))
  try {
    assert.match(jsonUi.container.textContent ?? '', /Workflow Report/)
    clickToggle(jsonUi.container)
    const code = jsonUi.container.querySelector('.wf-report-expanded pre code')
    assert.ok(code !== null)
    assert.match(code.textContent ?? '', /"done": true/)
  } finally {
    jsonUi.unmount()
  }

  const failUi = h.mountNode(
    e(BackgroundReportCard, {
      entry: makeReportEntry({ kind: 'workflow_report', report: { status: 'failed', error: '工具执行失败：退出码 1' } }),
      conversationId: 1,
    }),
  )
  try {
    assert.ok(failUi.container.querySelector('.helmx-timeline-row[data-error]') !== null)
    assert.equal(failUi.container.querySelector('button.helmx-timeline-row-disclosure, button.helmx-timeline-row-body')?.getAttribute('aria-expanded'), 'true')
    assert.match(failUi.container.querySelector('.wf-report-expanded')?.textContent ?? '', /工具执行失败：退出码 1/)
    clickToggle(failUi.container)
    assert.equal(failUi.container.querySelector('button.helmx-timeline-row-disclosure, button.helmx-timeline-row-body')?.getAttribute('aria-expanded'), 'false')
  } finally {
    failUi.unmount()
  }

  const snapUi = h.mountNode(
    e(BackgroundReportCard, {
      entry: makeReportEntry({
        report: { status: 'completed', result: 'ok', otherRunningTasks: [{ runId: 'wf_x', name: '并行任务', kind: 'subagent' }] },
      }),
      conversationId: 1,
    }),
  )
  try {
    clickToggle(snapUi.container)
    const chip = snapUi.container.querySelector('.wf-report-tasks .wf-report-task-item')
    assert.ok(chip !== null)
    assert.match(chip.textContent ?? '', /并行任务/)
    assert.match(chip.textContent ?? '', /wf_x/)
  } finally {
    snapUi.unmount()
  }
})

test('card: execution.conversationId 才给子会话入口（不触发折叠）；支持具名任务', { timeout: 60_000 }, () => {
  const h = createWorkflowHostHarness({ conversationId: 1, locale: 'en' })
  const plainUi = h.mountNode(e(BackgroundReportCard, { entry: makeReportEntry({ report: { result: 'ok' } }), conversationId: 1 }))
  try {
    const plainToggle = plainUi.container.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')
    assert.ok(plainToggle !== null, '无 execution 会话时 body 按钮承接折叠')
    assert.equal(plainToggle.getAttribute('aria-expanded'), 'false', '折叠语义在 body 上')
    assert.ok(plainToggle.querySelector('.lucide-external-link') === null, '无跳转目标时不显示 external-link')
  } finally {
    plainUi.unmount()
  }

  const convUi = h.mountNode(
    e(BackgroundReportCard, {
      entry: makeReportEntry({ report: { result: 'ok', execution: { conversationId: 7 } } }),
      conversationId: 1,
    }),
  )
  try {
    assert.equal(convUi.container.querySelector('.helmx-timeline-row-title')?.textContent, 'Subagent Report #7')
    assert.ok(convUi.container.querySelector('.helmx-timeline-row-secondary') === null, '无具名任务时 #id 已并入标题，不重复展示')
    const nav = convUi.container.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')
    assert.ok(nav !== null, '导航进入公共 navigation 语言：标题所在 body 即跳转按钮')
    assert.match(nav.getAttribute('title') ?? '', /Open subagent conversation #7/, '悬停提示说明跳转目标')
    assert.ok(nav.querySelector('.lucide-external-link') !== null, 'external-link 固定提示由公共行提供')
    act(() => nav.click())
    assert.deepEqual(h.log.drawers, [7], '点击导航按钮打开子会话抽屉')
    assert.equal(convUi.container.querySelector('.helmx-timeline-row-disclosure')?.getAttribute('aria-expanded'), 'false', '导航不触发折叠')
    const actionButtons = convUi.container.querySelectorAll('.helmx-timeline-row-actions button')
    assert.equal(actionButtons.length, 1, '动作区只保留复制原文按钮')
    assert.ok(actionButtons[0]?.closest('.helmx-timeline-row-action') !== null, '复制按钮落在公共 TimelineRowAction 容器内')
    assert.ok(convUi.container.querySelector('.helmx-timeline-row-actions .lucide-external-link') === null, '跳转不再以裸 external-link 按钮塞进动作区')
  } finally {
    convUi.unmount()
  }

  const namedUi = h.mountNode(
    e(BackgroundReportCard, {
      entry: makeReportEntry({ report: { name: '修复登录超时', result: 'ok', execution: { conversationId: 7 } } }),
      conversationId: 1,
    }),
  )
  try {
    assert.equal(namedUi.container.querySelector('.helmx-timeline-row-title')?.textContent, 'Subagent Report · 修复登录超时')
    assert.equal(namedUi.container.querySelector('.helmx-timeline-row-secondary')?.textContent, '#7')
    assert.equal(namedUi.container.querySelector('.helmx-timeline-row-secondary .wf-trace-id')?.textContent, '#7', '会话号被 .wf-trace-id 包裹（窄屏堆叠卡据此不为它单独占行）')
    assert.equal(namedUi.container.querySelector('.helmx-timeline-row-title')?.textContent, 'Subagent Report · 修复登录超时')
    clickToggle(namedUi.container)
    const expanded = namedUi.container.querySelector('.wf-report-expanded')!
    const subBtn = [...expanded.querySelectorAll('button')].find((b) => b.textContent?.includes('修复登录超时 (#7)'))
    assert.ok(subBtn !== undefined)
    act(() => subBtn.click())
    assert.deepEqual(h.log.drawers, [7, 7])
  } finally {
    namedUi.unmount()
  }
})

test('card: 损坏数据显式标注并默认展开保留原文，不伪造完成态', { timeout: 60_000 }, () => {
  const h = createWorkflowHostHarness({ conversationId: 1, locale: 'en' })
  const ui = h.mountNode(
    e(BackgroundReportCard, {
      entry: makeReportEntry({
        text: '引导语\n{坏 JSON',
        omitReport: true,
        meta: { backgroundRunId: 'wf_bad', kind: 'subagent_report' },
      }),
      conversationId: 1,
    }),
  )
  try {
    assert.ok(ui.container.querySelector('.helmx-timeline-row[data-error]') !== null)
    assert.match(ui.container.textContent ?? '', /Invalid Background Report/)
    assert.equal(ui.container.textContent?.includes('Completed'), false)
    assert.equal(ui.container.querySelector('button.helmx-timeline-row-disclosure, button.helmx-timeline-row-body')?.getAttribute('aria-expanded'), 'true')
    assert.match(ui.container.querySelector('.wf-report-expanded')?.textContent ?? '', /\{坏 JSON/)
    clickToggle(ui.container)
    assert.equal(ui.container.querySelector('button.helmx-timeline-row-disclosure, button.helmx-timeline-row-body')?.getAttribute('aria-expanded'), 'false')
  } finally {
    ui.unmount()
  }
})

test('card: 字符串汇报通过 MarkdownView 渲染（含块级 Markdown 语义），subagent_report 优先传 executionConversationId，workflow_report 回退宿主 conversationId', { timeout: 60_000 }, () => {
  const h = createWorkflowHostHarness({ conversationId: 1, locale: 'en' })
  const subUi = h.mountNode(
    e(BackgroundReportCard, {
      entry: makeReportEntry({
        kind: 'subagent_report',
        report: {
          status: 'completed',
          result: '# 结论标题\n\n- **关键结论** 与 `inline`，详见 [conversations.ts:137](/wt/conversations.ts:137)',
          execution: { conversationId: 77 },
        },
      }),
      conversationId: 1,
    }),
  )
  try {
    clickToggle(subUi.container)
    const mdEl = subUi.container.querySelector<HTMLElement>('.wf-report-expanded [data-testid="markdown-view"].msg-ai-body')
    assert.ok(mdEl !== null, 'subagent_report 应通过宿主 MarkdownView (.msg-ai-body) 渲染')
    assert.equal(mdEl.getAttribute('data-conversation-id'), '77', 'subagent_report 应传入 execution.conversationId')
    assert.ok(mdEl.classList.contains('wf-result-markdown'))
    assert.equal(mdEl.querySelector('h1')?.textContent, '结论标题')
    assert.equal(mdEl.querySelector('li strong')?.textContent, '关键结论')
    assert.equal(mdEl.querySelector('li code')?.textContent, 'inline')
    assert.ok(subUi.container.querySelector('.wf-report-expanded pre.code-block-pre') === null)
  } finally {
    subUi.unmount()
  }

  const wfUi = h.mountNode(
    e(BackgroundReportCard, {
      entry: makeReportEntry({
        kind: 'workflow_report',
        report: {
          status: 'completed',
          result: '汇总见 [validate.ts:349](/wt/validate.ts:349)',
        },
      }),
      conversationId: 19,
    }),
  )
  try {
    clickToggle(wfUi.container)
    const mdEl = wfUi.container.querySelector<HTMLElement>('.wf-report-expanded [data-testid="markdown-view"].msg-ai-body')
    assert.ok(mdEl !== null, 'workflow_report 应通过 MarkdownView 渲染')
    assert.equal(mdEl.getAttribute('data-conversation-id'), '19', 'workflow_report 无子会话时应回退卡片所属 conversationId')
    assert.ok(mdEl.classList.contains('wf-result-markdown'))
  } finally {
    wfUi.unmount()
  }
})

// ---------------------------------------------------------------------------
// 3. SubagentSteerCard（父会话插话纠偏）解析与 DOM 渲染
// ---------------------------------------------------------------------------

test('SubagentSteerCard: 解析与渲染父会话插话纠偏（默认收起、展开显示来源/Markdown、复制纠偏正文、跳转父会话；损坏态默认展开）', { timeout: 60_000 }, async () => {
  const validEntry: ConversationEntry = {
    id: '91',
    kind: 'helmx.input',
    data: {
      id: 'steer-1',
      text: '父会话插话纠偏（后台运行 wf_steer_1）：\n先跑 `pnpm test:unit` 验证',
      origin: 'agent',
      createdAt: 1_700_000_000_000,
      meta: {
        kind: 'subagent_steer',
        runId: 'wf_steer_1',
        renderer: 'workflow:subagent-steer',
        steer: {
          runId: 'wf_steer_1',
          guidance: '先跑 `pnpm test:unit` 验证',
          parentConversationId: 12,
          callerConversationId: 12,
        },
      },
    },
  }
  const parsed = parsers.parseSubagentSteerEntry(validEntry)
  assert.equal(parsed.invalid, false)
  if (!parsed.invalid) {
    assert.equal(parsed.runId, 'wf_steer_1')
    assert.equal(parsed.guidance, '先跑 `pnpm test:unit` 验证')
    assert.equal(parsed.parentConversationId, 12)
  }

  const h = createWorkflowHostHarness({ conversationId: 42, locale: 'zh-CN' })
  const ui = h.mountNode(e(SubagentSteerCard, { entry: validEntry, conversationId: 42 }))
  try {
    const toggle = ui.container.querySelector<HTMLButtonElement>('button.helmx-timeline-row-disclosure')
    assert.ok(toggle !== null, '有效 steer 卡片带父会话导航：折叠为独立 disclosure 兄弟按钮')
    assert.ok(ui.container.querySelector('.helmx-timeline-row')?.hasAttribute('data-stacked') === true, '纠偏卡是信息密集卡：声明 data-stacked，窄屏堆叠为多行')
    assert.equal(toggle.getAttribute('aria-expanded'), 'false', '有效 steer 卡片默认收起')
    const steerNav = ui.container.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')
    assert.ok(steerNav !== null && steerNav.getAttribute('aria-expanded') === null, '导航按钮不声明折叠语义')
    assert.equal(toggle.contains(steerNav) || steerNav.contains(toggle), false, '禁止嵌套按钮')
    assert.ok(ui.container.querySelector('.helmx-timeline-row-actions .helmx-timeline-row-action button'), '复制动作落在公共 TimelineRowAction 容器内')
    assert.equal(ui.container.querySelector('.helmx-timeline-row-secondary .wf-trace-id')?.textContent, '#12', '父会话号被 .wf-trace-id 包裹（窄屏堆叠卡据此不为它单独占行）')
    assert.match(ui.container.textContent ?? '', /父会话插话引导/)
    assert.match(ui.container.textContent ?? '', /#12/)
    assert.match(ui.container.textContent ?? '', /先跑 pnpm test:unit 验证/)

    await withCapturedClipboard(async (copied) => {
      const copyBtn = ui.container.querySelector<HTMLButtonElement>('button[aria-label*="Copy"], button[title*="Copy"], button[aria-label*="复制"], button[title*="复制"]')
      assert.ok(copyBtn !== null, '应存在复制按钮')
      await act(async () => {
        copyBtn.click()
      })
      assert.deepEqual(copied, ['先跑 `pnpm test:unit` 验证'])
    })

    const openParentBtn = steerNav
    assert.match(openParentBtn.getAttribute('title') ?? '', /打开父会话 #12/, '导航按钮悬停提示说明跳转目标')
    assert.ok(openParentBtn.querySelector('.lucide-external-link') !== null, '跳转由公共 external-link 提示，而非裸图标按钮')
    act(() => openParentBtn.click())
    assert.deepEqual(h.log.drawers, [12], '点击导航按钮打开父会话抽屉')
    assert.equal(toggle.getAttribute('aria-expanded'), 'false', '导航不触发折叠')

    clickToggle(ui.container)
    assert.equal(toggle.getAttribute('aria-expanded'), 'true')
    assert.match(ui.container.querySelector('.wf-report-expanded')?.textContent ?? '', /wf_steer_1/)
    assert.ok(ui.container.querySelector('.wf-report-expanded [data-testid="markdown-view"].msg-ai-body') !== null)
  } finally {
    ui.unmount()
  }

  const invalidEntry: ConversationEntry = {
    id: '92',
    kind: 'helmx.input',
    data: {
      id: 'steer-bad',
      text: 'raw steer fallback text',
      origin: 'agent',
      meta: { kind: 'subagent_steer', runId: 'wf_bad', renderer: 'workflow:subagent-steer' },
    },
  }
  const badUi = h.mountNode(e(SubagentSteerCard, { entry: invalidEntry, conversationId: 42 }))
  try {
    assert.ok(badUi.container.querySelector('.helmx-timeline-row[data-error]') !== null)
    assert.equal(badUi.container.querySelector('button.helmx-timeline-row-disclosure, button.helmx-timeline-row-body')?.getAttribute('aria-expanded'), 'true')
    assert.match(badUi.container.querySelector('.wf-report-expanded')?.textContent ?? '', /raw steer fallback text/)
  } finally {
    badUi.unmount()
  }
})
