import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { ConversationEntry, ConversationLive, ExternalTurnTrace } from '@helmx/protocol'
import { buildSettledTimelinePrefix, buildTimelineItems, projectTimeline, type TimelineItem } from '../src/conversation/timeline-model.js'
import { entryAnchorId } from '../src/conversation/timeline-entries.js'
import { lastEditableHumanInput } from '../src/conversation/timeline-input.js'
import { newTimelineMessages } from '../src/conversation/timeline-unread-model.js'
import { presentAssistantTurn } from '../src/conversation/turn-presentation.js'
import { publishedReplyEntries, assistantEntry, collectToolTraces, entry, humanEntry, toolCall, toolRes } from './helpers/timeline-entries.js'

const text = (text: string) => ({ type: 'text' as const, text })
const thought = (thinking: string) => ({ type: 'thinking' as const, thinking })
const live = (extra: Partial<ConversationLive> = {}): ConversationLive => ({ conversationId: 1, updatedAt: 500, text: '', tools: [], ...extra })
const turns = (items: TimelineItem[]) => items.filter(item => item.kind === 'assistant')

test('重连后同名同 ID 的并发输出按调用顺序归位，落库回执仍从最近的未结算调用开始配对', () => {
  const entries = [assistantEntry(1, [toolCall('dup', 'read', { path: 'a' }), toolCall('dup', 'read', { path: 'b' })])]
  const prefix = buildSettledTimelinePrefix(entries)
  const tools = ['A', 'B'].map((result, i) => ({ callId: 'dup', toolName: 'read', result, status: 'running' as const, startedAt: 100 + i }))
  const frame = projectTimeline(prefix, { live: live({ tools }) })
  const settled = buildTimelineItems([...entries, toolRes(2, 'dup', 'read', { text: 'B' }), toolRes(3, 'dup', 'read', { text: 'A' })])
  const identities = (items: TimelineItem[]) => collectToolTraces(items).map(tool => [tool.key, tool.input, tool.resultText])
  assert.deepEqual(identities(frame), identities(settled))
  assert.deepEqual(collectToolTraces(frame).map(t => t.startedAt), [100, 101])
  assert.deepEqual(collectToolTraces(projectTimeline(prefix)).map(t => t.status), ['unknown', 'unknown'])
})

test('轨迹显式响应 ID 优先于前一条相近时间的消息，已撤回的插话和过期帧不回流', () => {
  const trace: ExternalTurnTrace = {
    turnId: 'final', taskId: 7, attempt: 1, assistantTimestamp: 125,
    steeredInputs: [{ entryId: 3, afterContentIndex: 1 }],
    toolSteps: [{ toolName: 'read', callId: 'read', status: 'done', afterContentIndex: 1 }],
  }
  const entries = [
    assistantEntry(1, [text('first')], 120), humanEntry(2, 'new'), humanEntry(3, 'withdrawn'),
    entry(4, 'helmx.rewind', { data: { fromEntryId: 3, throughEntryId: 3 } }),
    { ...entry(5, 'pi.assistant', { model: [{ role: 'assistant', content: [text('a'), text('b')], responseId: 'final', stopReason: 'stop', provider: 'p', model: 'final' }] }), taskId: 7 },
  ]
  const prefix = buildSettledTimelinePrefix(entries, { externalTraces: { settled: [trace] } })
  const committed = projectTimeline(prefix)
  assert.deepEqual(committed.map(item => item.kind === 'assistant' ? item.segments.map(s => s.kind) : item.key), [['text'], 'human:2', ['text', 'tool', 'text']])
  const frame = projectTimeline(prefix, { live: live({ generation: { taskId: 7, attempt: 1, model: { provider: 'p', model: 'stale' } }, text: 'stale' }), externalLive: trace })
  assert.deepEqual(turns(frame).map(t => t.segments), turns(committed).map(t => t.segments))
  assert.strictEqual(frame[0], committed[0])
})

test('同 ID 同名外部步骤跨插话保留独立键、原始内容位置和并行计时，归档先到时与结算一致', () => {
  const entries = [humanEntry(1, 'start'), { ...humanEntry(2, 'switch', { createdAt: 10 }), createdAt: 200 }]
  const content = [text('a'), text(''), thought('plan'), text('b')]
  const trace: ExternalTurnTrace = {
    turnId: 't', taskId: 8, attempt: 1, steeredInputs: [{ entryId: 2, afterContentIndex: 2 }],
    toolSteps: [150, 200].map((startedAt, i) => ({
      callId: 'dup', toolName: 'read', input: { i }, resultText: String(i), startedAt, endedAt: startedAt + 100, status: 'done', afterContentIndex: 2,
    })),
  }
  const snapshot = live({ generation: { taskId: 8, attempt: 1, message: { content } } })
  const prefix = buildSettledTimelinePrefix(entries, { externalTraces: { settled: [trace] } })
  const frames = [projectTimeline(prefix, { live: snapshot, externalLive: trace }), projectTimeline(prefix, { live: snapshot })]
  const settled = buildTimelineItems([...entries, entry(3, 'pi.assistant', {
    model: [{ role: 'assistant', content, timestamp: 100, durationMs: 220, responseId: 't' }],
  })], { externalTraces: { settled: [trace] } })
  for (const items of [...frames, settled]) {
    assert.deepEqual(items.map(i => i.key), ['human:1', 'turn:human:1', 'human:2', 'turn:human:2'])
    assert.deepEqual(turns(items).map(t => t.segments.map(s => s.key)), [['text:0', 'tool:dup'], ['repeated-tool:1:dup', 'think:0', 'text:0']])
    assert.deepEqual(collectToolTraces(items).map(t => t.resultText), ['0', '1'])
  }
  assert.strictEqual(frames[0]![2], prefix.items[1])
  assert.deepEqual(turns(settled).map(t => [t.durationMs, t.toolDurationMs, t.toolWallDurationMs]), [[undefined, undefined, undefined], [220, 200, 150]])
  assert.deepEqual(projectTimeline(prefix), prefix.items)
})

test('同条消息内连续失败仅保留末次残文，重试复用序号与失败行且不会修改空闲投影', () => {
  const failed = (durationMs: number) => ({ role: 'assistant', provider: 'p', model: 'A', stopReason: 'error', errorMessage: 'timeout', durationMs,
    content: [thought('try'), text(`partial:${durationMs}`), toolCall('ghost', 'read', {})] })
  const entries = [entry(1, 'pi.assistant', { model: [failed(10), failed(20)] })]
  const prefix = buildSettledTimelinePrefix(entries)
  const [idle] = turns(projectTimeline(prefix))
  assert.ok(idle?.interrupted && idle.endedWithFailure)
  assert.deepEqual(idle.segments.map(s => s.kind === 'failure' ? s.attempts.length : s.kind === 'text' ? s.text : s.kind), ['thinking', 'partial:20', 2])
  assert.deepEqual([idle.modelDurationMs, idle.retryDurationMs, idle.durationMs], [20, 10, 30])
  const content = [thought('try'), text('success')]
  const model = { provider: 'p', model: 'B' }
  const [retry] = turns(projectTimeline(prefix, { live: live({ generation: { taskId: 3, attempt: 3, message: { content }, model } }) }))
  const [done] = turns(buildTimelineItems([...entries, entry(2, 'pi.assistant', { model: [{ role: 'assistant', content, ...model, durationMs: 5 }] })]))
  for (const turn of [retry, done]) {
    assert.ok(turn && !turn.interrupted && !turn.endedWithFailure)
    assert.deepEqual(turn.segments.map(s => s.key), ['failure:1:0', 'think:0', 'text:0'])
    assert.deepEqual([turn.model, turn.retryDurationMs], [model, 30])
  }
  assert.strictEqual(retry?.segments[0], idle.segments.at(-1))
  assert.deepEqual(projectTimeline(prefix), [idle])
})

test('合并卡片中的插话只移动指定输入，实时与落库按消费时间排序，取消帧后恢复合并引用', () => {
  const meta = { renderer: 'report' }
  const entries = [1, 2, 3].map(id => ({ ...humanEntry(id, `report ${id}`, { id: `r${id}`, meta }), createdAt: id * 100 }))
  const timelineRenderers = [{ pluginId: 'test', spec: { id: 'report', matchMeta: meta, coalesceAdjacent: true } }]
  const prefix = buildSettledTimelinePrefix(entries, { timelineRenderers })
  const content = [text('before'), text('after')]
  const trace: ExternalTurnTrace = {
    turnId: 't', steeredInputs: [{ entryId: 2, afterContentIndex: 1 }],
    toolSteps: [{ callId: 'late', toolName: 'read', afterContentIndex: 1, startedAt: 250, status: 'done' }],
  }
  const frame = projectTimeline(prefix, { live: live({ generation: { taskId: 1, attempt: 1, message: { content } } }), externalLive: trace })
  const settled = buildTimelineItems([...entries, entry(4, 'pi.assistant', { model: [{ role: 'assistant', content, responseId: 't' }] })], {
    timelineRenderers, externalTraces: { settled: [trace] },
  })
  for (const items of [frame, settled]) {
    assert.deepEqual(items.map(i => i.key), ['card:id:r1', 'turn:card:id:r1', 'card:id:r2', 'turn:card:id:r2'])
    assert.deepEqual(turns(items).map(t => t.segments.map(s => s.key)), [['text:0'], ['tool:late', 'text:0']])
    assert.ok(items[0]?.kind === 'plugin-card' && items[2]?.kind === 'plugin-card')
    assert.deepEqual(items[0].entries, [entries[0], entries[2]])
    assert.strictEqual(items[2].entry, entries[1])
  }
  const [restored] = projectTimeline(prefix)
  assert.strictEqual(restored, prefix.items[0])
  assert.ok(restored?.kind === 'plugin-card')
  assert.deepEqual(restored.entries, entries)
})

const read = { callId: 'x', toolName: 'read' }
const resultState = (items: TimelineItem[]) => collectToolTraces(items).map(t => [t.status, t.resultText])
const response = (id: number, taskId?: number, responseId?: string): ConversationEntry => ({
  id, kind: 'pi.assistant', taskId, model: [{ role: 'assistant', responseId, content: [] }],
})

test('部分工具帧先比对参数，已结算槽位也认领自己的快照', () => {
  const a = assistantEntry(1, [toolCall('x', 'read', { path: 'a' })])
  const b = assistantEntry(3, [toolCall('x', 'read', { path: 'b' })])
  const prefix = buildSettledTimelinePrefix([a, toolRes(2, 'x', 'read', { text: 'A' }), b])
  const first = collectToolTraces(projectTimeline(prefix))[0]
  const snapshot = projectTimeline(prefix, { live: live({ tools: [
    { ...read, input: { path: 'a' }, status: 'done', result: 'A' },
    { ...read, input: { path: 'b' }, status: 'running', result: 'B' },
  ] }) })
  assert.deepEqual(resultState(snapshot), [['done', 'A'], ['running', 'B']])
  assert.strictEqual(collectToolTraces(snapshot)[0], first)
  for (const second of [b, assistantEntry(3, [{ type: 'toolCall', id: 'x', name: 'read' }])]) {
    const partial = buildTimelineItems([a, second], { live: live({ tools: [
      { ...read, input: { path: 'b' }, status: 'error', result: 'B' },
    ] }) })
    assert.deepEqual(resultState(partial), [['running', undefined], ['error', 'B']])
    assert.deepEqual(collectToolTraces(partial).map(t => t.input), [{ path: 'a' }, { path: 'b' }])
  }
})

test('跨插话的同名调用以各自参数和开始时间接收整帧与部分回执', () => {
  const prefix = buildSettledTimelinePrefix([humanEntry(1, 'start'), { ...humanEntry(2, 'steer'), createdAt: 150 }])
  const a = { ...read, input: { path: 'a' }, startedAt: 100, status: 'done' as const, resultText: 'A' }
  const b = { ...read, input: { path: 'b' }, startedAt: 200, status: 'running' as const }
  const externalLive = { turnId: 't', toolSteps: [a, b].map(t => ({ ...t, afterContentIndex: 0 })), steeredInputs: [{ entryId: 2, afterContentIndex: 0 }] }
  for (const tools of [
    [{ ...a, result: 'A' }, { ...b, status: 'error' as const, result: 'B' }],
    [{ ...read, startedAt: 200, status: 'error' as const, result: 'B' }],
    [{ ...read, startedAt: 100, status: 'done' as const, result: 'A' }, { ...read, status: 'error' as const, result: 'B' }],
  ]) {
    const items = projectTimeline(prefix, { externalLive, live: live({ tools }) })
    assert.deepEqual(turns(items).map(t => resultState([t])), [[['done', 'A']], [['error', 'B']]])
    assert.strictEqual(items[2], prefix.items[1])
  }
})

test('同一外部响应 ID 按任务预留和去重，无响应 ID 的任务仍能匹配自己的轨迹', () => {
  const trace = (taskId: number): ExternalTurnTrace => ({ turnId: '1', taskId, toolSteps: [{ ...read, resultText: String(taskId), status: 'done' }] })
  for (const settled of [[trace(7), trace(8)], [trace(8), trace(7)]]) {
    for (const id of [undefined, '1']) {
      const items = buildTimelineItems([response(1, 7, id), humanEntry(2, 'next'), response(3, 8, '1')], { externalTraces: { settled } })
      assert.deepEqual(turns(items).map(t => collectToolTraces([t]).map(tool => tool.resultText)), [['7'], ['8']])
    }
  }
  const prefix = buildSettledTimelinePrefix([response(1, 7, '1')], { externalTraces: { settled: [trace(7)] } })
  const frame = projectTimeline(prefix, { live: live({ generation: { taskId: 8, attempt: 1 } }), externalLive: trace(8) })
  assert.deepEqual(collectToolTraces(frame).map(t => t.resultText), ['7', '8'])
  assert.deepEqual(collectToolTraces(frame).map(t => t.key), ['tool:x', 'repeated-tool:1:x'])
  assert.deepEqual(buildTimelineItems([response(1, 7, '1')], { externalTraces: { settled: [trace(8)] } }), [])
})

test('过期的 running 和仅含结果的终态都归入已落库的同一张卡片', () => {
  const prefix = buildSettledTimelinePrefix([assistantEntry(1, [toolCall('x', 'chart', { id: 1 })]), toolRes(2, 'x', 'chart', { text: 'saved' })])
  const [saved] = collectToolTraces(projectTimeline(prefix))
  const slot = { callId: 'x', toolName: 'chart', startedAt: 100 }
  const items = projectTimeline(prefix, { live: live({ tools: [
    { ...slot, status: 'running', input: { id: 1 } }, { ...slot, status: 'done', result: 'stale' },
  ] }) })
  assert.deepEqual(resultState(items), [['done', 'saved']])
  assert.strictEqual(collectToolTraces(items)[0], saved)
})

const errorMessage = (content: unknown[]) => ({ role: 'assistant', stopReason: 'error', errorMessage: 'timeout', content, durationMs: 10 })

test('已失败的空闲尾部拒绝残留生成帧与过期插话位置，保留真实输入和历史残文', () => {
  const content = [thought('plan'), text('partial')]
  const prefix = buildSettledTimelinePrefix([humanEntry(1, 'start'), humanEntry(2, 'steer'), entry(3, 'pi.assistant', { model: [errorMessage(content)] })])
  const idle = projectTimeline(prefix)
  for (const externalLive of [undefined, { turnId: 'old', toolSteps: [], steeredInputs: [{ entryId: 2, afterContentIndex: 1 }] }]) {
    const items = projectTimeline(prefix, { working: false, externalLive, live: live({ generation: { taskId: 1, attempt: 1, message: { content } } }) })
    assert.deepEqual(items, idle)
    assert.deepEqual(turns(items)[0]?.segments.map(s => s.key), ['think:0', 'text:0', 'failure:3:0'])
  }
})

test('空回复处的插话隔开同文失败行，最后的残文和结算只归入插话后的分片', () => {
  const entries = [humanEntry(1, 'start'), humanEntry(2, 'steer'), entry(3, 'pi.assistant', { model: [
    errorMessage([]), { role: 'assistant', content: [], responseId: 'cut' }, errorMessage([text('partial')]),
  ] })]
  const trace = { turnId: 'cut', toolSteps: [], steeredInputs: [{ entryId: 2, afterContentIndex: 0 }] }
  const prefix = buildSettledTimelinePrefix(entries, { externalTraces: { settled: [trace] } })
  for (const items of [projectTimeline(prefix), projectTimeline(prefix, { working: false, live: live({ text: 'stale' }) })]) {
    assert.deepEqual(items.map(i => i.key), ['human:1', 'turn:human:1', 'human:2', 'turn:human:2'])
    assert.deepEqual(turns(items).map(t => t.segments.map(s => s.kind === 'failure' ? s.attempts.map(a => a.key) : s.key)), [
      [['failure:3:0']], ['text:0', ['failure:3:2']],
    ])
    assert.deepEqual(turns(items).map(t => [t.interrupted, t.retryDurationMs, t.modelDurationMs]), [[undefined, undefined, undefined], [true, 10, 10]])
  }
})

const traced = (toolSteps: ExternalTurnTrace['toolSteps']) => buildTimelineItems([response(1, 1, 't')], {
  externalTraces: { settled: [{ turnId: 't', taskId: 1, toolSteps }] },
})

test('外部工具同一次调用的状态推进只占一行，同参并发按开始时间区分', () => {
  const slot = { ...read, input: { path: 'a' }, startedAt: 100 }
  const items = traced([
    { ...slot, status: 'running' }, { ...slot, status: 'running', startedAt: 120 },
    { ...slot, input: { path: 'a' }, status: 'done', endedAt: 150, resultText: 'A' },
    { ...slot, status: 'error', startedAt: 120, endedAt: 160, resultText: 'B' },
  ])
  assert.deepEqual(resultState(items), [['done', 'A'], ['error', 'B']])
  assert.deepEqual(collectToolTraces(items).map(t => t.durationMs), [50, 40])
  const [turn] = turns(items)
  assert.deepEqual([turn?.toolDurationMs, turn?.toolWallDurationMs], [90, 60])
})

test('外部工具只按最后事实结算，终态可继承、覆盖或从时间戳推导耗时', () => {
  const [unanchored] = turns(traced([{ ...read, status: 'running', durationMs: 50 }, { ...read, status: 'done' }]))
  assert.deepEqual([unanchored?.toolDurationMs, unanchored?.durationMs, unanchored?.toolWallDurationMs], [50, 50, undefined])
  for (const [end, expected] of [[{}, 50], [{ durationMs: 30 }, 30], [{ endedAt: 180 }, 80]] as const) {
    const items = traced([{ ...read, status: 'running', startedAt: 100, durationMs: 50 }, { ...read, status: 'done', ...end }])
    const [turn] = turns(items)
    assert.deepEqual(collectToolTraces(items).map(t => [t.status, t.durationMs]), [['done', expected]])
    assert.deepEqual([turn?.durationMs, turn?.toolDurationMs, turn?.toolWallDurationMs, turn?.settledAt], [expected, expected, expected, 100 + expected])
  }
})

test('静默回合的公开结果独占原文锚点和计时，翻页、重复投递和连续回报不会改变身份或重复计未读', () => {
  const entries = publishedReplyEntries()
  const result = entries.at(-1)!
  const previous = entries.slice(0, -1)
  const items = buildTimelineItems(entries)
  const [answer, report] = turns(items)
  assert.ok(answer && report)
  assert.deepEqual(items.map(item => item.kind), ['human', 'assistant', 'assistant'])
  assert.deepEqual(turns(items).map(turn => [turn.entryIds, turn.durationMs, turn.modelDurationMs, presentAssistantTurn(turn).copyText]), [
    [[305711, 305741], 39874, 10948, '已检查。'], [[306023], 13631, 13631, '验收通过。\n## 验收记录\n构建成功。'],
  ])
  assert.deepEqual([answer.replySource, report.replySource], [undefined, result.replySource])
  assert.deepEqual([305716, 305741, 306023].map(id => entryAnchorId(items, id)), ['305711', '305711', '306023'])
  assert.deepEqual(newTimelineMessages(buildTimelineItems(previous), items, previous, entries), [report])
  assert.deepEqual(newTimelineMessages(buildTimelineItems([result]), items, [result], entries), [])
  assert.deepEqual(buildTimelineItems([result]), [report])
  const detail = { renderer: 'test:reply', ids: ['published'] }
  const linked = { ...result, replySource: { ...result.replySource!, detail } }
  const renderer = { pluginId: 'test', spec: { id: 'reply', kinds: ['pi.assistant'], matchMeta: { renderer: detail.renderer } } }
  const [clickable] = buildTimelineItems([linked], { timelineRenderers: [renderer] })
  assert.deepEqual(clickable, { ...report, replySource: linked.replySource, replyRenderer: renderer })
  assert.deepEqual(buildTimelineItems([linked]), [{ ...report, replySource: linked.replySource }])
  const more = [...entries, { ...result, id: 306024, readingTurnId: 306024 }, assistantEntry(306025, [text('next')])]
  assert.deepEqual(turns(buildTimelineItems(more)).map(turn => turn.entryIds), [[305711, 305741], [306023], [306024], [306025]])
  assert.equal(lastEditableHumanInput(more), undefined)
  assert.equal(lastEditableHumanInput([...more, humanEntry(306026, 'again')])?.entryId, 306026)
})

test('公开结果不认领插话，不回放静默轨迹、生成帧或渲染卡片，下一次生成另起一轮', () => {
  const report = publishedReplyEntries().at(-1)!
  const entries = [humanEntry(1, 'first'), humanEntry(2, 'steer'), report]
  const trace: ExternalTurnTrace = { turnId: 'private', taskId: 8, attempt: 1, steeredInputs: [{ entryId: 2, afterContentIndex: 1 }],
    toolSteps: [{ ...read, resultText: 'private', status: 'done' }] }
  const prefix = buildSettledTimelinePrefix(entries, {
    externalTraces: { settled: [trace] }, timelineRenderers: [{ pluginId: 'demo', spec: { id: 'echo', kinds: ['pi.assistant'] } }],
  })
  const idle = projectTimeline(prefix)
  assert.deepEqual(idle.map(item => item.kind), ['human', 'human', 'assistant'])
  assert.deepEqual(collectToolTraces(idle), [])
  const stale = live({ text: 'private', generation: { taskId: 8, attempt: 1 } })
  assert.deepEqual(projectTimeline(prefix, { live: stale, externalLive: trace }), idle)
  assert.deepEqual(projectTimeline(prefix, { working: false, live: live({ text: 'private' }) }), idle)
  const next = projectTimeline(prefix, { live: live({ text: 'next', generation: { taskId: 9, attempt: 1 } }) })
  assert.deepEqual(turns(next).map(turn => [turn.entryIds, turn.live, turn.replySource]), [[[306023], false, report.replySource], [[], true, undefined]])
})
