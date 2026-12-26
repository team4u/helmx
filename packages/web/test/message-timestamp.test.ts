import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import type { ConversationEntry } from '@helmx/protocol'
import { formatFullTimestamp, formatMessageTime, formatTokens } from '../src/lib/format.js'
import { createServerClock } from '../src/lib/server-clock.js'
import { buildTimelineItems, type AssistantTurn, type HumanInputItem } from '../src/conversation/timeline-model.js'
import { presentAssistantTurn } from '../src/conversation/tool-execution-model.js'
import { summarizeStepGroup } from '../src/conversation/tool-body-model.js'
import { makeConversation, makeTestStore as makeMockStore } from './helpers/fixtures.js'
import { HostStoreProviders } from './helpers/host-store.js'

const e = React.createElement
;(globalThis as Record<string, unknown>).React = React
const { TimelineFixture: ConversationTimeline } = await import('./helpers/timeline-fixture.js')

const processEntry = ({ id, stopReason = 'stop', ...message }: {
  id: number; content: unknown[]; durationMs?: number; timestamp?: number; stopReason?: string; errorMessage?: string; provider?: string; model?: string
}): ConversationEntry => ({ id, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason, ...message }] })

const resultEntry = (id: number, callId: string, { createdAt, toolName = 'bash', content = 'ok', ...timing }: {
  durationMs?: number; createdAt?: number; timestamp?: number; toolName?: string; content?: unknown
} = {}): ConversationEntry => ({
  id, kind: 'pi.tool-result', ...(createdAt !== undefined ? { createdAt } : {}),
  model: [{ role: 'toolResult', toolCallId: callId, toolName, content, isError: false, ...timing }],
})

const bash = (id = 'c1', args: Record<string, unknown> = {}) => ({ type: 'toolCall', id, name: 'bash', arguments: args })
const firstTurn = (entries: ConversationEntry[]) => {
  const turn = buildTimelineItems(entries)[0]
  assert.ok(turn?.kind === 'assistant')
  return turn
}

const makeSummary = (id: number, status: 'idle' | 'working') =>
  makeConversation(id, { title: '测试会话', profileId: 'default', cwd: '/root/test', model: '', thinkingLevel: '', status, createdAt: 1000, updatedAt: 2000 })

test('formatMessageTime / formatFullTimestamp / formatTokens 格式化边界', () => {
  const now = new Date(2026, 10, 10, 16, 30, 0).getTime()
  const sameDayMs = new Date(2026, 10, 10, 14, 28, 5).getTime()
  const prevDayMs = new Date(2026, 10, 9, 14, 28, 0).getTime()
  assert.deepEqual([
    formatMessageTime(sameDayMs, now),
    formatMessageTime(new Date(2026, 10, 10, 9, 5, 0).getTime(), now),
    formatMessageTime(prevDayMs, now),
    formatMessageTime(new Date(2026, 4, 4, 8, 6, 0).getTime(), now),
    formatMessageTime(sameDayMs, { now }),
    formatMessageTime(prevDayMs, { now }),
  ], ['14:28', '09:05', '11-09 14:28', '05-04 08:06', '14:28', '11-09 14:28'])
  for (const bad of [undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) assert.equal(formatMessageTime(bad), '')

  assert.equal(formatFullTimestamp(new Date(2026, 10, 10, 14, 28, 32).getTime()), '2026-11-10 14:28:32')
  for (const bad of [undefined, 0, -100, Number.NaN]) assert.equal(formatFullTimestamp(bad), '')

  for (const [n, exp] of [
    [0, '0'], [999, '999'], [1_000, '1.0k'], [1_234, '1.2k'], [9_999, '10.0k'], [10_000, '10k'],
    [12_400, '12k'], [123_456, '123k'], [999_999, '1000k'], [1_000_000, '1.0M'], [1_500_000, '1.5M'], [10_000_000, '10M'], [12_345_678, '12M'],
  ] as const) {
    assert.equal(formatTokens(n), exp)
  }
})

test('timeline-model：时间、工具锚点、端到端跨度与 appendToolResultEntry 推进/遗留回退', () => {
  const [t1, t2, tQ] = [1731234500000, 1731234600000, 1731234700000]
  const hItems = buildTimelineItems([
    { id: 1, kind: 'helmx.input', data: { text: '带数据 createdAt 的输入', origin: 'human', createdAt: t1 } },
    { id: 2, kind: 'pi.user', model: [{ role: 'user', content: [{ type: 'text', text: '裸 pi.user 输入' }] }], createdAt: t2 },
  ]) as HumanInputItem[]
  assert.deepEqual(hItems.map((i) => [i.kind, i.createdAt]), [['human', t1], ['human', t2]])

  const qItems = buildTimelineItems([], {
    live: { conversationId: 1, text: '', tools: [], updatedAt: 100, queuedInputs: [{ id: 'q-1', submissionId: 1, text: '排队中的输入', mode: 'followUp', origin: 'human', createdAt: tQ }] },
  }) as HumanInputItem[]
  assert.deepEqual([qItems.length, qItems[0]!.kind, qItems[0]!.createdAt], [1, 'human', tQ])

  const startMs = 1731234510000
  const single = firstTurn([processEntry({ id: 1, timestamp: startMs, durationMs: 3200, content: [{ type: 'text', text: '你好！' }] })])
  assert.deepEqual([single.startedAt, single.settledAt, single.durationMs], [startMs, startMs + 3200, 3200])

  // toolCall startedAt anchor = timestamp + durationMs; unanchored when durationMs missing
  const firstToolOf = (turn: AssistantTurn) => {
    for (const seg of turn.segments) {
      if (seg.kind === 'tool') return seg.tool
    }
    return undefined
  }
  const tc = [bash('call-1', { command: 'sleep 30' })]
  assert.equal(firstToolOf(firstTurn([processEntry({ id: 5, timestamp: startMs, durationMs: 2800, stopReason: 'toolCall', content: tc })]))?.startedAt, startMs + 2800)
  assert.equal(firstToolOf(firstTurn([processEntry({ id: 5, timestamp: startMs, stopReason: 'toolCall', content: tc })]))?.startedAt, undefined)

  // Multi-step end-to-end span + breakdown
  const multi = firstTurn([
    processEntry({ id: 1, timestamp: startMs, durationMs: 1200, content: [bash('c1', { command: 'echo 1' })] }),
    resultEntry(2, 'c1', { durationMs: 400 }),
    processEntry({ id: 3, timestamp: startMs + 5000, durationMs: 2000, content: [{ type: 'text', text: '执行完毕' }] }),
  ])
  assert.deepEqual([multi.startedAt, multi.settledAt, multi.durationMs, multi.modelDurationMs, multi.toolDurationMs], [startMs, startMs + 7000, 7000, 3200, 400])

  // appendToolResultEntry settledAt progression & legacy fallback
  for (const [timing, result, elapsed, settledAt] of [
    [{ timestamp: startMs, durationMs: 1000 }, { createdAt: startMs + 5000, durationMs: 3200 }, 5000, startMs + 5000],
    [{ timestamp: startMs, durationMs: 1000 }, { durationMs: 2500 }, 3500, startMs + 3500],
    [{ durationMs: 1200 }, { durationMs: 800 }, 2000, undefined],
  ] as const) {
    const turn = firstTurn([processEntry({ id: 1, content: [bash()], ...timing }), resultEntry(2, 'c1', result)])
    assert.deepEqual([turn.startedAt, turn.settledAt, turn.durationMs, turn.modelDurationMs, turn.toolDurationMs],
      ['timestamp' in timing ? timing.timestamp : undefined, settledAt, elapsed, timing.durationMs, result.durationMs])
  }

  const spanOnly = firstTurn([
    processEntry({ id: 1, timestamp: startMs, content: [bash()] }),
    processEntry({ id: 2, timestamp: startMs + 5000, content: [{ type: 'text', text: '完成' }] }),
  ])
  assert.deepEqual([spanOnly.startedAt, spanOnly.settledAt, spanOnly.durationMs], [startMs, startMs + 5000, 5000])
})

test('执行过程耗时归属、跨阶段去重、toolView 拆分、非法/负值过滤与并/顺序累计', () => {
  const t0 = 1731234510000
  // Visible text only contributes to the footer. Multiple thinking blocks share one model duration.
  for (const { thinking, model, tool, visible, durations, args } of [
    { thinking: ['先看文件'], args: { command: 'ls' }, model: 3200, tool: 500, visible: false, durations: [3200] },
    { thinking: ['想想'], model: 3200, tool: 500, visible: true, durations: [undefined] },
    { thinking: ['第一段', '第二段'], model: 2000, tool: 100, visible: false, durations: [2000, undefined] },
  ]) {
    const content = [
      ...thinking.map(thinking => ({ type: 'thinking', thinking })), bash('c1', args),
      ...(visible ? [{ type: 'text', text: '回答正文' }] : []),
    ]
    const turn = firstTurn([processEntry({ id: 1, timestamp: t0, durationMs: model, content }), resultEntry(2, 'c1', { durationMs: tool })])
    const { steps } = presentAssistantTurn(turn)
    assert.deepEqual(steps.map(step => step.kind === 'thinking' ? step.thinking.responseDurationMs : step.tool.durationMs), [...durations, tool])
    const summary = summarizeStepGroup(steps)
    assert.equal('modelDurationMs' in summary, !visible)
    assert.deepEqual([summary.modelDurationMs, summary.toolDurationMs], [durations[0], tool])
    assert.deepEqual([turn.durationMs, turn.modelDurationMs, turn.toolDurationMs], [model + tool, model, tool])
  }

  // Intermediate prose does not reset or inflate the process counters.
  const splitTurn = firstTurn([
    processEntry({ id: 1, timestamp: t0, durationMs: 1000, content: [{ type: 'thinking', thinking: '第一轮' }, bash()] }),
    resultEntry(2, 'c1', { durationMs: 500 }),
    processEntry({ id: 3, timestamp: t0 + 1500, durationMs: 800, content: [{ type: 'text', text: '中间说明' }] }),
    processEntry({ id: 4, timestamp: t0 + 2300, durationMs: 2000, content: [{ type: 'thinking', thinking: '第二轮' }, bash('c2')] }),
    resultEntry(5, 'c2', { durationMs: 700 }),
  ])
  const { steps, processBlocks, copyText } = presentAssistantTurn(splitTurn)
  assert.equal(copyText, '中间说明')
  assert.deepEqual(processBlocks.map(block => block.kind), ['thinking', 'tool', 'thinking', 'tool'])
  const s1 = summarizeStepGroup(steps.slice(0, 2)), s2 = summarizeStepGroup(steps.slice(2))
  assert.deepEqual([steps.length, s1.modelDurationMs, s1.toolDurationMs, s2.modelDurationMs, s2.toolDurationMs, splitTurn.modelDurationMs, splitTurn.toolDurationMs, splitTurn.durationMs],
    [4, 1000, 500, 2000, 700, 3800, 1200, 5000])

  // toolView splits tool out, thinking retains attribution once
  const tvTurn = buildTimelineItems([
    processEntry({ id: 1, timestamp: t0, durationMs: 1500, content: [{ type: 'thinking', thinking: '派发' }, { type: 'toolCall', id: 'c1', name: 'special', arguments: {} }] }),
    resultEntry(2, 'c1', { toolName: 'special', durationMs: 300 }),
  ], { toolViews: [{ pluginId: 'builtin:test', spec: { id: 'special-view', toolNames: ['special'], placement: 'answer', client: { module: 'index.tsx', export: 'Card' } } }] })[0] as AssistantTurn
  const { steps: tvSteps, visibleBlocks } = presentAssistantTurn(tvTurn)
  assert.ok(tvSteps.length === 1 && tvSteps[0]?.kind === 'thinking' && tvSteps[0].thinking.responseDurationMs === 1500)
  assert.ok(visibleBlocks.length === 1 && visibleBlocks[0]?.kind === 'tool' && visibleBlocks[0].tool.durationMs === 300)

  // Invalid / missing / negative durations
  for (const bad of [Number.NaN, -5, 0, Number.POSITIVE_INFINITY, undefined]) {
    const g = presentAssistantTurn(buildTimelineItems([
      processEntry({ id: 1, timestamp: t0, durationMs: bad, content: [{ type: 'thinking', thinking: '思考' }, bash()] }),
      resultEntry(2, 'c1', { durationMs: 100 }),
    ])[0] as AssistantTurn)
    assert.equal((g.steps[0] as { thinking: { responseDurationMs?: number } }).thinking.responseDurationMs, undefined)
    assert.equal(summarizeStepGroup(g.steps).toolDurationMs, 100)
  }
  const negG = presentAssistantTurn(firstTurn([
    processEntry({ id: 1, timestamp: t0, durationMs: 900, content: [{ type: 'thinking', thinking: '思考' }, bash()] }),
    resultEntry(2, 'c1', { durationMs: -50 }),
  ]))
  assert.deepEqual([(negG.steps[1] as { tool: { durationMs?: number } }).tool.durationMs, 'toolDurationMs' in summarizeStepGroup(negG.steps)], [undefined, false])

  // Parallel & sequential cumulative sums
  const parSum = summarizeStepGroup(presentAssistantTurn(firstTurn([
    processEntry({ id: 1, timestamp: t0, durationMs: 800, content: [{ type: 'thinking', thinking: '并行' }, bash(), bash('c2')] }),
    resultEntry(2, 'c1', { durationMs: 5000 }), resultEntry(3, 'c2', { durationMs: 5000 }),
  ])).steps)
  assert.deepEqual([parSum.modelDurationMs, parSum.toolDurationMs], [800, 10000])

  const seqSum = summarizeStepGroup(presentAssistantTurn(firstTurn([
    processEntry({ id: 1, timestamp: t0, durationMs: 800, content: [{ type: 'thinking', thinking: '顺序' }, bash()] }),
    resultEntry(2, 'c1'),
    processEntry({ id: 3, timestamp: t0 + 1000, durationMs: 400, content: [{ type: 'thinking', thinking: '继续' }, bash('c2')] }),
    resultEntry(4, 'c2', { durationMs: 1200 }),
  ])).steps)
  assert.deepEqual([seqSum.modelDurationMs, seqSum.toolDurationMs], [1200, 1200])
})

test('ConversationTimeline SSR：完成态/工具拆解/重试与并行墙钟并集/busy 隐藏，以及 server-clock 偏差估计', () => {
  const conv = makeSummary(1, 'idle')
  const render = (entries: ConversationEntry[], opts: { locale?: 'en' | 'zh-CN'; conv?: ReturnType<typeof makeSummary>; live?: Parameters<typeof ConversationTimeline>[0]['live'] } = {}) => {
    const c = opts.conv ?? conv
    return renderToString(e(HostStoreProviders, { value: makeMockStore({ conversations: [c], locale: opts.locale ?? 'en' }) },
      e(ConversationTimeline, { conversation: c, detailEntries: entries, live: opts.live, onRequestEdit: () => {} })))
  }

  // Completed turn: human timestamp, assistant duration, zero emoji
  const startMs = new Date(2026, 10, 10, 14, 28, 32).getTime()
  const html1 = render([
    { id: 1, kind: 'helmx.input', data: { text: '查询状态', origin: 'human', createdAt: startMs - 5000 } },
    processEntry({ id: 2, timestamp: startMs, durationMs: 3200, content: [{ type: 'text', text: '全部服务正常运行。' }] }),
  ])
  for (const pat of [/class="msg-human-footer"/, /class="msg-time-meta"/, /Sent at\s+2026-11-10\s+14:28:27/, /class="msg-ai-footer"/, /Took 3\.2s/, /Completed at\s+2026-11-10\s+14:28:35\s+·\s+took 3\.2s/]) {
    assert.match(html1, pat)
  }
  assert.doesNotMatch(html1, /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u)

  // Tool turn en & zh-CN tooltip breakdown
  const tTool = new Date(2026, 10, 10, 14, 28, 0).getTime()
  const toolEntries: ConversationEntry[] = [
    { id: 1, kind: 'helmx.input', data: { text: '执行构建', origin: 'human', createdAt: tTool - 2000 } },
    processEntry({ id: 2, timestamp: tTool, durationMs: 2000, content: [bash('c1', { command: 'pnpm build' })] }),
    resultEntry(3, 'c1', { createdAt: tTool + 32_000, durationMs: 28_000, content: [{ type: 'text', text: 'ok' }] }),
    processEntry({ id: 4, timestamp: tTool + 32_000, durationMs: 3000, content: [{ type: 'text', text: '构建成功。' }] }),
  ]
  const htmlToolEn = render(toolEntries, { locale: 'en' })
  for (const pat of [/Took 35\.0s/, /Completed at 2026-11-10 14:28:35 · took 35\.0s/, /Model 5\.0s · Tools 28\.0s/]) assert.match(htmlToolEn, pat)
  const htmlToolZh = render(toolEntries, { locale: 'zh-CN' })
  for (const pat of [/耗时 35\.0s/, /完成于 2026-11-10 14:28:35 · 耗时 35\.0s/, /模型 5\.0s · 工具 28\.0s/]) assert.match(htmlToolZh, pat)

  // Retries + parallel tool wall-union vs cumulative
  const t0 = new Date(2026, 10, 10, 14, 30, 0).getTime()
  const retryEntries: ConversationEntry[] = [
    { id: 1, kind: 'helmx.input', data: { text: '并发排查', origin: 'human', createdAt: t0 - 1000 } },
    processEntry({ id: 2, provider: 'anthropic', model: 'claude-sonnet-4-6', timestamp: t0, durationMs: 8_000, stopReason: 'error', errorMessage: 'HTTP 429 rate limited', content: [{ type: 'text', text: 'partial 1' }] }),
    processEntry({ id: 3, provider: 'anthropic', model: 'claude-sonnet-4-6', timestamp: t0 + 8_000, durationMs: 12_000, stopReason: 'error', errorMessage: 'request timeout', content: [{ type: 'text', text: 'partial 2' }] }),
    processEntry({
      id: 4, provider: 'anthropic', model: 'claude-sonnet-4-6', timestamp: t0 + 20_000, durationMs: 1_500, stopReason: 'toolUse',
      content: [{ type: 'thinking', thinking: '同时跑 4 个命令' }, ...['c1', 'c2', 'c3', 'c4'].map((id, i) => ({ type: 'toolCall', id, name: 'bash', arguments: { command: `ls ${i + 1}` } }))],
    }),
    ...['c1', 'c2', 'c3', 'c4'].map((cid, i) => resultEntry(5 + i, cid, { createdAt: t0 + 31_500, timestamp: t0 + 31_500, durationMs: 10_000, content: [{ type: 'text', text: 'ok' }] })),
    processEntry({ id: 9, provider: 'anthropic', model: 'claude-sonnet-4-6', timestamp: t0 + 31_500, durationMs: 500, content: [{ type: 'text', text: '完成并发检查。' }] }),
  ]
  const retryTurn = buildTimelineItems(retryEntries).find((i): i is AssistantTurn => i.kind === 'assistant')!
  assert.deepEqual([retryTurn.modelDurationMs, retryTurn.retryDurationMs, retryTurn.toolDurationMs, retryTurn.toolWallDurationMs],
    [2_000, 20_000, 40_000, 10_000])
  const retryZh = render(retryEntries, { locale: 'zh-CN' })
  for (const pat of [/class="helmx-timeline-row-trailing tabular-nums"[^>]*>11\.5s<\/span>/, /HTTP 429 rate limited/, /request timeout/, /模型 2\.0s · 重试 20\.0s · 工具 10\.0s（累计 40\.0s）/]) assert.match(retryZh, pat)
  const retryEn = render(retryEntries, { locale: 'en' })
  for (const pat of [/HTTP 429 rate limited/, /request timeout/, /Model 2\.0s · Retries 20\.0s · Tools 10\.0s \(cumulative 40\.0s\)/]) assert.match(retryEn, pat)

  // Single abort not mislabeled as retry; double fail attributes first to retry; legacy parallel falls back to Tools cumulative
  const aborted = buildTimelineItems([{ id: 1, kind: 'helmx.input', data: { text: '中止', origin: 'human' } }, processEntry({ id: 2, timestamp: t0, durationMs: 3_000, stopReason: 'aborted', content: [{ type: 'text', text: '半截' }] })]).find((i): i is AssistantTurn => i.kind === 'assistant')!
  assert.deepEqual([aborted.retryDurationMs, aborted.modelDurationMs], [undefined, 3_000])
  const dblFail = buildTimelineItems([
    { id: 1, kind: 'helmx.input', data: { text: '连败', origin: 'human' } },
    processEntry({ id: 2, durationMs: 4_000, stopReason: 'deferred', content: [{ type: 'text', text: 'd1' }] }),
    processEntry({ id: 3, durationMs: 6_000, stopReason: 'error', content: [{ type: 'text', text: 'e2' }] }),
  ]).find((i): i is AssistantTurn => i.kind === 'assistant')!
  assert.deepEqual([dblFail.retryDurationMs, dblFail.modelDurationMs], [4_000, 6_000])

  const legacyPar: ConversationEntry[] = [
    { id: 1, kind: 'helmx.input', data: { text: '旧工具', origin: 'human' } },
    processEntry({ id: 2, durationMs: 1_000, content: [bash('l1'), bash('l2')] }),
    resultEntry(3, 'l1', { durationMs: 5_000 }), resultEntry(4, 'l2', { durationMs: 5_000 }),
    processEntry({ id: 5, durationMs: 500, content: [{ type: 'text', text: 'done' }] }),
  ]
  const legacyTurn = buildTimelineItems(legacyPar).find((i): i is AssistantTurn => i.kind === 'assistant')!
  assert.deepEqual([legacyTurn.toolWallDurationMs, legacyTurn.toolDurationMs], [undefined, 10_000])
  assert.match(render(legacyPar, { locale: 'en' }), /Tools cumulative 10\.0s/)

  // Busy turn hides footer & duration
  const busyHtml = render(
    [{ id: 1, kind: 'helmx.input', data: { text: '长任务', origin: 'human' } }, processEntry({ id: 2, timestamp: startMs, durationMs: 3200, content: [{ type: 'text', text: '进行中…' }] })],
    { conv: makeSummary(1, 'working'), live: { conversationId: 1, text: '进行中…', tools: [], updatedAt: startMs + 1000 } },
  )
  assert.doesNotMatch(busyHtml, /class="msg-ai-footer"|Took 3\.2s/)

  // server-clock: min-window convergence, NTP jump self-healing, invalid epoch ignore
  let local = 10_000
  const clock = createServerClock(() => local)
  for (const epoch of [8000 - 50, 8000 - 120, 8000 - 30]) clock.observeServerEpoch(epoch)
  assert.deepEqual([clock.offsetMs(), clock.now()], [2030, 10000 - 2030])
  clock.observeServerEpoch(7999)
  assert.deepEqual([clock.offsetMs(), clock.now()], [2001, 10000 - 2001])
  clock.observeServerEpoch(7000)
  assert.equal(clock.offsetMs(), 2001)

  const clock2 = createServerClock(() => local)
  for (let i = 0; i < 32; i++) { local = 10_000 + i; clock2.observeServerEpoch(9000 + i) }
  assert.equal(clock2.offsetMs(), 1000)
  for (let i = 0; i < 32; i++) { local = 5000 + i; clock2.observeServerEpoch(9000 + i) }
  assert.deepEqual([clock2.offsetMs(), clock2.now()], [-4000, 5031 - -4000])

  local = 10_000
  const clock3 = createServerClock(() => local)
  for (const bad of [Number.NaN, 0, Number.POSITIVE_INFINITY, -5]) clock3.observeServerEpoch(bad)
  assert.deepEqual([clock3.offsetMs(), clock3.now()], [0, 10_000])
})
