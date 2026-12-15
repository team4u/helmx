/** 后台结算汇报（BackgroundReportCard）与父会话插话纠偏（SubagentSteerCard）解析与 DOM 测试。 */
import assert from 'node:assert/strict'
import { beforeAll, test } from 'vitest'
import type { ConversationEntry, TimelineRendererProps } from '@helmx/protocol'
import { React, act, actClick, createWorkflowHostHarness, importWorkflowClientModule, importWorkflowParsers, mountSharedPluginNamespaces } from './helpers/workflow-client-harness.js'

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

function makeReportEntry(o: ReportOverrides = {}, entryId = '51'): ConversationEntry {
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

const findToggle = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-disclosure') ?? host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')
const clickToggle = (host: HTMLElement): void => { const btn = findToggle(host); assert.ok(btn !== null); act(() => btn.click()) }
const expandedAttr = (host: HTMLElement) => host.querySelector('button.helmx-timeline-row-disclosure, button.helmx-timeline-row-body')?.getAttribute('aria-expanded')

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

test('parse & preview: 直读 meta.report、保留 falsy/JSON result、终态与损坏输入校验', () => {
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
  if (!failed.invalid) assert.deepEqual([failed.kind, failed.status, failed.error, failed.executionConversationId, failed.otherRunningTasks], ['workflow_report', 'failed', 'gate 校验未通过', undefined, [{ runId: 'wf_x', name: '并行任务', kind: 'workflow' }]])

  const aborted = parsers.parseBackgroundReportEntry(makeReportEntry({ report: { status: 'aborted', error: '被中止' } }))
  const withExec = parsers.parseBackgroundReportEntry(makeReportEntry({ report: { status: 'completed', execution: { conversationId: 7, executionId: 9 } } }))
  assert.ok(!aborted.invalid && aborted.status === 'aborted' && !withExec.invalid && withExec.executionConversationId === 7)

  for (const c of [{ report: { runId: 'wf_other' } }, { report: { status: 'running' } }, { report: { execution: { conversationId: 0 } } }, { report: { otherRunningTasks: [{ runId: 'wf_x' }] } }, { meta: { kind: 'other' } }] as ReportOverrides[]) {
    assert.equal(parsers.parseBackgroundReportEntry(makeReportEntry(c)).invalid, true)
  }
  const missing = parsers.parseBackgroundReportEntry(makeReportEntry({ omitReport: true }))
  const nonObj = parsers.parseBackgroundReportEntry(makeReportEntry({ meta: { report: 'not-an-object' }, text: '损坏汇报原文' }))
  assert.ok(missing.invalid && missing.rawText.includes('wf_abc123') && nonObj.invalid && nonObj.rawText === '损坏汇报原文')

  const done = parsers.parseBackgroundReportEntry(makeReportEntry({ report: { result: 'abcdefgh\nsecond' } }))
  const failPrev = parsers.parseBackgroundReportEntry(makeReportEntry({ report: { status: 'failed', error: 'boom' } }))
  assert.ok(!done.invalid && parsers.backgroundReportPreview(done, 120) === 'abcdefgh' && parsers.backgroundReportPreview(done, 5) === 'abcd…')
  assert.ok(!failPrev.invalid && parsers.backgroundReportPreview(failPrev, 120) === 'boom')
})

test('card: 默认收起、焦点与唯一 ID、复制原文不触发折叠；JSON/失败/损坏/在途快照', async () => {
  const h = createWorkflowHostHarness({ conversationId: 1, locale: 'en' })
  const entry = makeReportEntry({ report: { result: '首行结论\n\n详细正文第二段' } })
  await h.withMounted(e(BackgroundReportCard, { entry, conversationId: 1 }), async (ui) => {
    const row = ui.container.querySelector('.helmx-timeline-row')!
    assert.ok(row.hasAttribute('data-stacked') && !row.hasAttribute('data-error') && !row.textContent?.includes('wf_abc123'))
    assert.deepEqual([row.querySelector('.helmx-timeline-row-title')?.textContent, row.querySelector('.helmx-timeline-row-summary')?.textContent], ['Subagent Report', '首行结论'])
    const toggle = findToggle(ui.container)!
    const bodyId = toggle.getAttribute('aria-controls')!
    assert.ok(toggle.classList.contains('helmx-timeline-row-body') && toggle.getAttribute('aria-expanded') === 'false' && document.getElementById(bodyId) !== null)
    await h.withMounted(e(BackgroundReportCard, { entry, conversationId: 1 }), (dup) => {
      assert.notEqual(dup.container.querySelector('button[aria-controls]')!.getAttribute('aria-controls'), bodyId)
    })
    await withCapturedClipboard(async (captured) => {
      await actClick(ui.container.querySelector<HTMLButtonElement>('button[aria-label="Copy"]')!)
      assert.deepEqual(captured, [(entry.data as { text: string }).text])
    })
    assert.ok(expandedAttr(ui.container) === 'false' && ui.container.querySelector('.wf-report-expanded') === null)
    await act(async () => { toggle.focus() })
    clickToggle(ui.container)
    const expanded = ui.container.querySelector('.wf-report-expanded')!
    assert.ok(toggle.getAttribute('aria-expanded') === 'true' && expanded.textContent?.includes('wf_abc123') && expanded.textContent?.includes('详细正文第二段') && document.activeElement === toggle)
    clickToggle(ui.container)
    assert.ok(toggle.getAttribute('aria-expanded') === 'false' && ui.container.querySelector('.wf-report-expanded') === null)
  })

  await h.withMounted(e(BackgroundReportCard, { entry: makeReportEntry({ kind: 'workflow_report', report: { result: { done: true } } }), conversationId: 1 }), (ui) => {
    assert.match(ui.container.textContent ?? '', /Workflow Report/)
    clickToggle(ui.container)
    assert.match(ui.container.querySelector('.wf-report-expanded pre code')?.textContent ?? '', /"done": true/)
  })
  for (const [ent, expectedBody, isInvalid] of [
    [makeReportEntry({ kind: 'workflow_report', report: { status: 'failed', error: '工具执行失败：退出码 1' } }), /工具执行失败：退出码 1/, false],
    [makeReportEntry({ text: '引导语\n{坏 JSON', omitReport: true, meta: { backgroundRunId: 'wf_bad', kind: 'subagent_report' } }), /\{坏 JSON/, true],
  ] as const) {
    await h.withMounted(e(BackgroundReportCard, { entry: ent, conversationId: 1 }), (ui) => {
      assert.ok(ui.container.querySelector('.helmx-timeline-row[data-error]') !== null && expandedAttr(ui.container) === 'true')
      assert.match(ui.container.querySelector('.wf-report-expanded')?.textContent ?? '', expectedBody)
      if (isInvalid) assert.ok(/Invalid Background Report/.test(ui.container.textContent ?? '') && !ui.container.textContent?.includes('Completed'))
      clickToggle(ui.container)
      assert.equal(expandedAttr(ui.container), 'false')
    })
  }
  await h.withMounted(e(BackgroundReportCard, { entry: makeReportEntry({ report: { status: 'completed', result: 'ok', otherRunningTasks: [{ runId: 'wf_x', name: '并行任务', kind: 'subagent' }] } }), conversationId: 1 }), (ui) => {
    clickToggle(ui.container)
    const chip = ui.container.querySelector('.wf-report-tasks .wf-report-task-item')?.textContent ?? ''
    assert.ok(chip.includes('并行任务') && chip.includes('wf_x'))
  })
})

test('card: 子会话导航、具名任务与 MarkdownView 渲染（subagent/workflow）', async () => {
  const h = createWorkflowHostHarness({ conversationId: 1, locale: 'en' })
  await h.withMounted(e(BackgroundReportCard, { entry: makeReportEntry({ report: { result: 'ok' } }), conversationId: 1 }), (ui) => {
    const plain = ui.container.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
    assert.ok(plain.getAttribute('aria-expanded') === 'false' && plain.querySelector('.lucide-external-link') === null)
  })
  await h.withMounted(e(BackgroundReportCard, { entry: makeReportEntry({ report: { result: 'ok', execution: { conversationId: 7 } } }), conversationId: 1 }), (ui) => {
    assert.equal(ui.container.querySelector('.helmx-timeline-row-title')?.textContent, 'Subagent Report #7')
    assert.ok(ui.container.querySelector('.helmx-timeline-row-secondary') === null)
    const nav = ui.container.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
    assert.ok(/Open subagent conversation #7/.test(nav.getAttribute('title') ?? '') && nav.querySelector('.lucide-external-link') !== null)
    act(() => nav.click())
    assert.deepEqual(h.log.drawers, [7])
    assert.equal(ui.container.querySelector('.helmx-timeline-row-disclosure')?.getAttribute('aria-expanded'), 'false')
    const actionBtns = ui.container.querySelectorAll('.helmx-timeline-row-actions button')
    assert.ok(actionBtns.length === 1 && actionBtns[0]?.closest('.helmx-timeline-row-action') !== null && ui.container.querySelector('.helmx-timeline-row-actions .lucide-external-link') === null)
  })
  await h.withMounted(e(BackgroundReportCard, { entry: makeReportEntry({ report: { name: '修复登录超时', result: 'ok', execution: { conversationId: 7 } } }), conversationId: 1 }), (ui) => {
    assert.deepEqual([ui.container.querySelector('.helmx-timeline-row-title')?.textContent, ui.container.querySelector('.helmx-timeline-row-secondary')?.textContent, ui.container.querySelector('.helmx-timeline-row-secondary .wf-trace-id')?.textContent], ['Subagent Report · 修复登录超时', '#7', '#7'])
    clickToggle(ui.container)
    act(() => ([...ui.container.querySelectorAll('.wf-report-expanded button')].find((b) => b.textContent?.includes('修复登录超时 (#7)')) as HTMLElement).click())
    assert.deepEqual(h.log.drawers, [7, 7])
  })

  await h.withMounted(e(BackgroundReportCard, { entry: makeReportEntry({ kind: 'subagent_report', report: { status: 'completed', result: '# 结论标题\n\n- **关键结论** 与 `inline`，详见 [conversations.ts:137](/wt/conversations.ts:137)', execution: { conversationId: 77 } } }), conversationId: 1 }), (ui) => {
    clickToggle(ui.container)
    const md = ui.container.querySelector<HTMLElement>('.wf-report-expanded [data-testid="markdown-view"].msg-ai-body')!
    assert.ok(md.classList.contains('wf-result-markdown') && ui.container.querySelector('.wf-report-expanded pre.code-block-pre') === null)
    assert.deepEqual([md.getAttribute('data-conversation-id'), md.querySelector('h1')?.textContent, md.querySelector('li strong')?.textContent, md.querySelector('li code')?.textContent], ['77', '结论标题', '关键结论', 'inline'])
  })
  await h.withMounted(e(BackgroundReportCard, { entry: makeReportEntry({ kind: 'workflow_report', report: { status: 'completed', result: '汇总见 [validate.ts:349](/wt/validate.ts:349)' } }), conversationId: 19 }), (ui) => {
    clickToggle(ui.container)
    const md = ui.container.querySelector<HTMLElement>('.wf-report-expanded [data-testid="markdown-view"].msg-ai-body')!
    assert.ok(md.classList.contains('wf-result-markdown') && md.getAttribute('data-conversation-id') === '19')
  })
})

test('SubagentSteerCard: 解析与渲染父会话插话纠偏（折叠/复制/跳转/Markdown 与损坏态）', async () => {
  const validEntry: ConversationEntry = {
    id: '91', kind: 'helmx.input',
    data: {
      id: 'steer-1', text: '父会话插话纠偏（后台运行 wf_steer_1）：\n先跑 `pnpm test:unit` 验证', origin: 'agent', createdAt: 1_700_000_000_000,
      meta: { kind: 'subagent_steer', runId: 'wf_steer_1', renderer: 'workflow:subagent-steer', steer: { runId: 'wf_steer_1', guidance: '先跑 `pnpm test:unit` 验证', parentConversationId: 12, callerConversationId: 12 } },
    },
  }
  const parsed = parsers.parseSubagentSteerEntry(validEntry)
  assert.ok(!parsed.invalid && parsed.runId === 'wf_steer_1' && parsed.guidance === '先跑 `pnpm test:unit` 验证' && parsed.parentConversationId === 12)

  const h = createWorkflowHostHarness({ conversationId: 42, locale: 'zh-CN' })
  await h.withMounted(e(SubagentSteerCard, { entry: validEntry, conversationId: 42 }), async (ui) => {
    const toggle = ui.container.querySelector<HTMLButtonElement>('button.helmx-timeline-row-disclosure')!
    const nav = ui.container.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
    assert.ok(ui.container.querySelector('.helmx-timeline-row')?.hasAttribute('data-stacked') && !toggle.contains(nav) && !nav.contains(toggle))
    assert.deepEqual([toggle.getAttribute('aria-expanded'), nav.getAttribute('aria-expanded'), ui.container.querySelector('.helmx-timeline-row-secondary .wf-trace-id')?.textContent], ['false', null, '#12'])
    assert.ok(ui.container.querySelector('.helmx-timeline-row-actions .helmx-timeline-row-action button') !== null)
    for (const re of [/父会话插话引导/, /#12/, /先跑 pnpm test:unit 验证/]) assert.match(ui.container.textContent ?? '', re)

    await withCapturedClipboard(async (copied) => {
      await actClick(ui.container.querySelector<HTMLButtonElement>('button[aria-label*="Copy"], button[title*="Copy"], button[aria-label*="复制"], button[title*="复制"]')!)
      assert.deepEqual(copied, ['先跑 `pnpm test:unit` 验证'])
    })
    assert.ok(/打开父会话 #12/.test(nav.getAttribute('title') ?? '') && nav.querySelector('.lucide-external-link') !== null)
    act(() => nav.click())
    assert.deepEqual([h.log.drawers, toggle.getAttribute('aria-expanded')], [[12], 'false'])

    clickToggle(ui.container)
    assert.ok(toggle.getAttribute('aria-expanded') === 'true' && /wf_steer_1/.test(ui.container.querySelector('.wf-report-expanded')?.textContent ?? '') && ui.container.querySelector('.wf-report-expanded [data-testid="markdown-view"].msg-ai-body') !== null)
  })

  const badEntry: ConversationEntry = { id: '92', kind: 'helmx.input', data: { id: 'steer-bad', text: 'raw steer fallback text', origin: 'agent', meta: { kind: 'subagent_steer', runId: 'wf_bad', renderer: 'workflow:subagent-steer' } } }
  await h.withMounted(e(SubagentSteerCard, { entry: badEntry, conversationId: 42 }), (ui) => {
    assert.ok(ui.container.querySelector('.helmx-timeline-row[data-error]') !== null && expandedAttr(ui.container) === 'true' && /raw steer fallback text/.test(ui.container.querySelector('.wf-report-expanded')?.textContent ?? ''))
  })
})
