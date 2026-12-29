/** 后台结算汇报（BackgroundReportCard）与父会话插话纠偏（SubagentSteerCard）解析与 DOM 测试。 */
import assert from 'node:assert/strict'
import { beforeAll, test, vi } from 'vitest'
import type { ConversationEntry, TimelineRendererProps } from '@helmx/protocol'
import { React, act, actClick, createWorkflowHostHarness, findButtonByText, loadWorktreeSlots, makeConvSummary, importWorkflowClientModule, importWorkflowParsers, mountSharedPluginNamespaces } from './helpers/workflow-client-harness.js'

const e = React.createElement
mountSharedPluginNamespaces({ realHooks: true })

let parsers: Awaited<ReturnType<typeof importWorkflowParsers>>
let BackgroundReportCard: (props: TimelineRendererProps) => React.ReactElement
let SubagentSteerCard: (props: TimelineRendererProps) => React.ReactElement

beforeAll(async () => {
  parsers = await importWorkflowParsers()
  const client = await importWorkflowClientModule('index.tsx', undefined, { realHooks: true })
  BackgroundReportCard = client['BackgroundReportCard'] as typeof BackgroundReportCard
  SubagentSteerCard = client['SubagentSteerCard'] as typeof SubagentSteerCard
})

interface ReportOverrides { kind?: 'subagent_report' | 'workflow_report'; runId?: string; report?: Record<string, unknown>; omitReport?: boolean; meta?: Record<string, unknown>; text?: string }

function makeReportEntry(o: ReportOverrides = {}, entryId = 51): ConversationEntry {
  const runId = o.runId ?? 'wf_abc123'
  const report = { runId, status: 'completed', otherRunningTasks: [], ...o.report }
  return {
    id: entryId, kind: 'helmx.input',
    data: {
      id: `helmx:subagent-report:${runId}`, origin: 'agent', createdAt: 100,
      text: o.text ?? `后台子代理任务已结算。以下为运行 ${runId} 的结果数据：\n${JSON.stringify(report)}`,
      meta: { backgroundRunId: runId, kind: o.kind ?? 'subagent_report', renderer: 'workflow:background-report', ...(o.omitReport ? {} : { report }), ...o.meta },
    },
  }
}

const findTrigger = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body[aria-haspopup="dialog"]')!
const openDetails = (host: HTMLElement) => actClick(findTrigger(host))
const findDetail = () => document.querySelector<HTMLElement>('.helmx-timeline-detail[role="dialog"]')

async function withCapturedClipboard(run: (captured: string[]) => Promise<void>): Promise<void> {
  const captured: string[] = []
  const nav = globalThis.navigator as unknown as { clipboard?: unknown }
  const orig = Object.getOwnPropertyDescriptor(nav, 'clipboard')
  Object.defineProperty(nav, 'clipboard', { value: { writeText: async (t: string) => { captured.push(t) } }, configurable: true, writable: true })
  try { await run(captured) } finally {
    if (orig !== undefined) Object.defineProperty(nav, 'clipboard', orig)
    else delete nav.clipboard
  }
}

test('解析汇报： 直读 meta.report、保留 falsy/JSON result、终态与损坏输入校验', () => {
  for (const val of ['纯文本结论', { done: true, n: 2 }, null, false, 0, '']) {
    const view = parsers.parseBackgroundReportEntry(makeReportEntry({ text: '纯人类可读说明，无任何 JSON 尾行', report: { result: val, status: 'completed' } }))
    assert.equal(view.invalid, false)
    if (!view.invalid) { assert.deepEqual([view.hasResult, view.result, view.rawText], [true, val, '纯人类可读说明，无任何 JSON 尾行']) }
  }
  const none = parsers.parseBackgroundReportEntry(makeReportEntry({ report: {} }))
  assert.ok(!none.invalid && none.hasResult === false)

  const failed = parsers.parseBackgroundReportEntry(makeReportEntry({
    kind: 'workflow_report',
    report: { status: 'failed', error: 'gate 校验未通过', otherRunningTasks: [{ runId: 'wf_x', name: '并行任务', kind: 'workflow' }] },
  }))
  assert.equal(failed.invalid, false)
  if (!failed.invalid) assert.deepEqual([failed.kind, failed.status, failed.error, failed.execution?.conversationId, failed.otherRunningTasks], ['workflow_report', 'failed', 'gate 校验未通过', undefined, [{ runId: 'wf_x', name: '并行任务', kind: 'workflow' }]])

  const aborted = parsers.parseBackgroundReportEntry(makeReportEntry({ report: { status: 'aborted', error: '被中止' } }))
  const withExec = parsers.parseBackgroundReportEntry(makeReportEntry({ report: { status: 'completed', execution: { conversationId: 7, executionId: 'ext-9' } } }))
  assert.ok(!aborted.invalid && aborted.status === 'aborted' && !withExec.invalid && withExec.execution?.conversationId === 7)

  for (const c of [{ report: { runId: 'wf_other' } }, { report: { status: 'running' } }, { report: { execution: { conversationId: 0 } } }, { report: { otherRunningTasks: [{ runId: 'wf_x' }] } }, { meta: { kind: 'other' } }] as ReportOverrides[]) {
    assert.equal(parsers.parseBackgroundReportEntry(makeReportEntry(c)).invalid, true)
  }
  const missing = parsers.parseBackgroundReportEntry(makeReportEntry({ omitReport: true }))
  const nonObj = parsers.parseBackgroundReportEntry(makeReportEntry({ meta: { report: 'not-an-object' }, text: '损坏汇报原文' }))
  assert.ok(missing.invalid && missing.rawText.includes('wf_abc123') && nonObj.invalid && nonObj.rawText === '损坏汇报原文')

  for (const report of [{ durationMs: -1 }, { nodeCount: 2.5 }, { model: 'x'.repeat(201) }, { thinkingLevel: false }, { execution: { executionId: 9 } }]) {
    assert.ok(parsers.parseBackgroundReportEntry(makeReportEntry({ report })).invalid)
  }
})

function assertSingleRow(container: HTMLElement) {
  const row = container.querySelector<HTMLElement>('.helmx-timeline-row')!
  assert.ok(row && !row.hasAttribute('data-stacked') && !row.querySelector('.helmx-timeline-row-secondary, .helmx-status-light, .helmx-timeline-row-chevron'))
  assert.ok(row.querySelectorAll('button').length === 1 && findTrigger(container) && !findDetail())
  return row
}

test('子代理汇报只显示任务名和结算事实，详情可复制原文，关闭回焦', async () => {
  const h = createWorkflowHostHarness({ conversationId: 1, locale: 'en', conversations: [makeConvSummary(7, { model: 'provider/later', thinkingLevel: 'low' })] })
  const runSubscriptions = vi.spyOn(h.port, 'subscribeSessionDoc')
  const entry = makeReportEntry({ report: { name: '修复登录超时', execution: { conversationId: 7 }, model: 'openai/gpt-5', thinkingLevel: 'high', durationMs: 3810, result: '首行结论\n\n详细正文第二段' } })
  await h.withMounted(e(BackgroundReportCard, { entry, conversationId: 1 }), async (ui) => {
    const row = assertSingleRow(ui.container)
    assert.ok(row.querySelector('.lucide-check') && !row.hasAttribute('data-error'))
    assert.doesNotMatch(row.textContent ?? '', /wf_abc123|首行结论|later|low/)
    assert.deepEqual(['title', 'summary', 'badges', 'trailing'].map(key => row.querySelector(`.helmx-timeline-row-${key}`)?.textContent), ['Subagent Report', '修复登录超时', 'gpt-5·high', '3.8s'])
    const trigger = findTrigger(ui.container)
    await openDetails(ui.container)
    const detail = findDetail()!
    assert.match(detail.textContent ?? '', /Delivered/)
    assert.ok(detail.textContent?.includes('wf_abc123') && detail.textContent?.includes('详细正文第二段'))
    assert.ok(detail.contains(document.activeElement) && !ui.container.querySelector('.wf-report-expanded'))
    await withCapturedClipboard(async (captured) => {
      await actClick(findButtonByText(detail, 'Copy original'))
      assert.deepEqual(captured, [(entry.data as { text: string }).text])
    })
    await actClick(detail.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!)
    await act(async () => { await new Promise<void>((resolve) => setTimeout(resolve, 0)) })
    assert.ok(findDetail() === null && document.activeElement === trigger)
    assert.deepEqual([h.log.liveSubscriptions, h.log.loadDetailCalls, h.log.actions, runSubscriptions.mock.calls], [[], [], [], []])
  })
})

test('工作流汇报保留节点数和总耗时，失败、中止、损坏和在途快照进入详情', async () => {
  const h = createWorkflowHostHarness({ conversationId: 1, locale: 'en' })
  await h.withMounted(e(BackgroundReportCard, { entry: makeReportEntry({ kind: 'workflow_report', report: { name: 'Review', result: { done: true }, nodeCount: 3, model: 'not/a-workflow-model', durationMs: 0 } }), conversationId: 1 }), async (ui) => {
    const row = assertSingleRow(ui.container)
    assert.deepEqual(['title', 'summary', 'badges', 'trailing'].map(key => row.querySelector(`.helmx-timeline-row-${key}`)?.textContent), ['Workflow Report', 'Review', '3 nodes', '0ms'])
    assert.ok(row.querySelector('.lucide-check') && !row.querySelector('.helmx-model-badge'))
    await openDetails(ui.container)
    assert.match(findDetail()?.querySelector('.wf-report-expanded pre code')?.textContent ?? '', /"done": true/)
  })
  await h.withMounted(e(BackgroundReportCard, { entry: makeReportEntry({ report: { status: 'aborted', error: 'operator stopped' } }), conversationId: 1 }), async (ui) => {
    const row = assertSingleRow(ui.container)
    assert.ok(row.querySelector('.lucide-circle-slash') && !row.hasAttribute('data-error'))
    assert.match(row.textContent ?? '', /Aborted/)
    assert.doesNotMatch(row.textContent ?? '', /operator stopped/)
    await openDetails(ui.container)
    assert.match(findDetail()?.textContent ?? '', /operator stopped/)
  })
  for (const [ent, expectedBody, isInvalid] of [
    [makeReportEntry({ kind: 'workflow_report', report: { status: 'failed', error: '工具执行失败：退出码 1' } }), /工具执行失败：退出码 1/, false],
    [makeReportEntry({ text: '引导语\n{坏 JSON', omitReport: true, meta: { backgroundRunId: 'wf_bad', kind: 'subagent_report' } }), /\{坏 JSON/, true],
  ] as const) {
    await h.withMounted(e(BackgroundReportCard, { entry: ent, conversationId: 1 }), async (ui) => {
      const row = assertSingleRow(ui.container)
      assert.ok(row.hasAttribute('data-error') && row.querySelector('.lucide-x') && row.querySelector('.helmx-timeline-row-icon[title]'))
      assert.doesNotMatch(row.textContent ?? '', expectedBody)
      if (isInvalid) assert.ok(/Invalid Background Report/.test(ui.container.textContent ?? '') && !ui.container.textContent?.includes('Completed'))
      await openDetails(ui.container)
      assert.match(findDetail()?.textContent ?? '', expectedBody)
    })
  }
  await h.withMounted(e(BackgroundReportCard, { entry: makeReportEntry({ report: { status: 'completed', result: 'ok', otherRunningTasks: [{ runId: 'wf_x', name: '并行任务', kind: 'subagent' }] } }), conversationId: 1 }), async (ui) => {
    await openDetails(ui.container)
    const chip = findDetail()?.querySelector('.wf-report-tasks .wf-report-task-item')?.textContent ?? ''
    assert.ok(chip.includes('并行任务') && chip.includes('wf_x'))
  })
})

test('card: 子会话导航、具名任务与 MarkdownView 渲染（subagent/workflow）', async () => {
  const h = createWorkflowHostHarness({ conversationId: 1, locale: 'en' })
  await h.withMounted(e(BackgroundReportCard, { entry: makeReportEntry({ report: { result: 'ok' } }), conversationId: 1 }), async (ui) => {
    const row = assertSingleRow(ui.container)
    assert.equal(row.querySelector('.helmx-timeline-row-summary')?.textContent, 'wf_abc123')
    await openDetails(ui.container)
    await actClick(findButtonByText(findDetail()!, 'Open run record'))
    assert.deepEqual([h.log.workbenchTabs, h.log.workbenchParams], [['plugin:builtin:workflow/tasks'], [{ runId: 'wf_abc123' }]])
    assert.ok(!findDetail())
  })
  await h.withMounted(e(BackgroundReportCard, { entry: makeReportEntry({ report: { result: 'ok', execution: { conversationId: 7 } } }), conversationId: 1 }), async (ui) => {
    const row = assertSingleRow(ui.container)
    assert.equal(row.querySelector('.helmx-timeline-row-summary')?.textContent, '#7')
    assert.ok(!row.querySelector('.helmx-model-badge, .helmx-timeline-row-trailing'))
    await openDetails(ui.container)
    await actClick(findButtonByText(findDetail()!, 'Preview subagent conversation #7'))
    assert.deepEqual([h.log.previews, h.log.drawers], [[7], []])
    assert.ok(findDetail() === null)
  })

  await h.withMounted(e(BackgroundReportCard, { entry: makeReportEntry({ kind: 'subagent_report', report: { status: 'completed', result: '# 结论标题\n\n- **关键结论** 与 `inline`，详见 [conversations.ts:137](/wt/conversations.ts:137)', execution: { conversationId: 77 } } }), conversationId: 1 }), async (ui) => {
    await openDetails(ui.container)
    const md = findDetail()?.querySelector<HTMLElement>('.wf-report-expanded [data-testid="markdown-view"].msg-ai-body')!
    assert.ok(md.classList.contains('wf-result-markdown') && findDetail()?.querySelector('.wf-report-expanded pre.code-block-pre') === null)
    assert.deepEqual([md.getAttribute('data-conversation-id'), md.querySelector('h1')?.textContent, md.querySelector('li strong')?.textContent, md.querySelector('li code')?.textContent], ['77', '结论标题', '关键结论', 'inline'])
  })
  await h.withMounted(e(BackgroundReportCard, { entry: makeReportEntry({ kind: 'workflow_report', report: { status: 'completed', result: '汇总见 [validate.ts:349](/wt/validate.ts:349)' } }), conversationId: 19 }), async (ui) => {
    await openDetails(ui.container)
    const md = findDetail()?.querySelector<HTMLElement>('.wf-report-expanded [data-testid="markdown-view"].msg-ai-body')!
    assert.ok(md.classList.contains('wf-result-markdown') && md.getAttribute('data-conversation-id') === '19')
  })
})

test('从汇报快照打开工作树和外部执行，无需查询当前运行', async () => {
  const events: string[] = []
  const h = createWorkflowHostHarness({
    conversationId: 1, locale: 'en', worktreeSlots: await loadWorktreeSlots('report-chg'),
    externalExecutionSlot: ({ executionId, nodeId, agentType, status, onNavigate }) => e('button', {
      onClick: () => { assert.ok(typeof onNavigate === 'function'); onNavigate(); events.push(`${agentType}/${nodeId}/${executionId}/${status}`) },
    }, 'Inspect execution'),
  })
  const entry = makeReportEntry({ report: { agentType: 'acp:runner', execution: {
    executionId: 'ext-21', nodeId: 'remote', worktree: { id: 'remote:/repo/wt', path: '/repo/wt', branch: 'helmx/spawn-report' },
  } } })
  await h.withMounted(e(BackgroundReportCard, { entry, conversationId: 1 }), async ({ container }) => {
    const row = assertSingleRow(container)
    assert.doesNotMatch(row.textContent ?? '', /ext-21|remote|spawn-report/)
    await openDetails(container)
    await actClick(findButtonByText(findDetail()!, 'Inspect execution'))
    assert.deepEqual(events, ['acp:runner/remote/ext-21/completed'])
    assert.ok(!findDetail())
    await openDetails(container)
    await actClick(findButtonByText(findDetail()!, 'helmx/spawn-report'))
    assert.deepEqual([h.log.workbenchTabs, h.log.workbenchParams], [['plugin:builtin:changes/changes'], [{ wt: 'remote:/repo/wt' }]])
    assert.ok(!findDetail())
  })
})

test('子代理收到纠偏后只显示来源，详情保留原文、跳转、Markdown 与损坏诊断', async () => {
  const validEntry: ConversationEntry = {
    id: 91, kind: 'helmx.input',
    data: {
      id: 'steer-1', text: '父会话插话纠偏（后台运行 wf_steer_1）：\n先跑 `pnpm test:unit` 验证', origin: 'agent', createdAt: 1_700_000_000_000,
      meta: { kind: 'subagent_steer', runId: 'wf_steer_1', renderer: 'workflow:subagent-steer', steer: { runId: 'wf_steer_1', guidance: '先跑 `pnpm test:unit` 验证', parentConversationId: 12, callerConversationId: 12 } },
    },
  }
  const parsed = parsers.parseSubagentSteerEntry(validEntry)
  assert.ok(!parsed.invalid && parsed.runId === 'wf_steer_1' && parsed.guidance === '先跑 `pnpm test:unit` 验证' && parsed.parentConversationId === 12)

  const h = createWorkflowHostHarness({ conversationId: 42, locale: 'zh-CN' })
  await h.withMounted(e(SubagentSteerCard, { entry: validEntry, conversationId: 42 }), async (ui) => {
    const row = assertSingleRow(ui.container)
    assert.equal(row.querySelector('.helmx-timeline-row-title')?.textContent, '纠偏')
    assert.equal(row.querySelector('.helmx-timeline-row-summary')?.textContent, '来自 #12')
    assert.doesNotMatch(row.textContent ?? '', /先跑|wf_steer_1/)
    await openDetails(ui.container)
    const detail = findDetail()!
    assert.match(detail.textContent ?? '', /发送时间/)
    assert.match(detail.textContent ?? '', /wf_steer_1/)
    assert.equal(detail.querySelector('[data-testid="markdown-view"] code')?.textContent, 'pnpm test:unit')
    await withCapturedClipboard(async (copied) => {
      await actClick(findButtonByText(detail, '复制纠偏内容'))
      assert.deepEqual(copied, ['先跑 `pnpm test:unit` 验证'])
    })
    await actClick(findButtonByText(detail, '预览父会话 #12'))
    assert.deepEqual(h.log.previews, [12])
    assert.ok(!findDetail())
  })

  const ancestorEntry = structuredClone(validEntry)
  const { meta } = ancestorEntry.data as { meta: { steer: { callerConversationId: number } } }
  meta.steer.callerConversationId = 9
  await h.withMounted(e(SubagentSteerCard, { entry: ancestorEntry, conversationId: 42 }), async ({ container }) => {
    assert.match(assertSingleRow(container).textContent ?? '', /来自 #9/)
    await openDetails(container)
    assert.ok(findButtonByText(findDetail()!, '预览父会话 #12'))
    await actClick(findButtonByText(findDetail()!, '预览来源会话 #9'))
    assert.deepEqual([h.log.previews, h.log.drawers], [[12, 9], []])
    assert.ok(!findDetail())
  })

  const badEntry: ConversationEntry = { id: 92, kind: 'helmx.input', data: { id: 'steer-bad', text: 'raw steer fallback text', origin: 'agent', meta: { kind: 'subagent_steer', runId: 'wf_bad', renderer: 'workflow:subagent-steer' } } }
  await h.withMounted(e(SubagentSteerCard, { entry: badEntry, conversationId: 42 }), async (ui) => {
    assert.ok(ui.container.querySelector('.helmx-timeline-row[data-error] .lucide-x') && !findDetail())
    await openDetails(ui.container)
    assert.match(findDetail()?.textContent ?? '', /元数据缺失或损坏/)
    assert.match(findDetail()?.textContent ?? '', /raw steer fallback text/)
    await withCapturedClipboard(async (copied) => {
      await actClick(findButtonByText(findDetail()!, '复制原文'))
      assert.deepEqual(copied, ['raw steer fallback text'])
    })
  })
})
