import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { ConversationEntry, ConversationLive, ExternalTurnTrace } from '@helmx/protocol'
import { buildSettledTimelinePrefix, buildTimelineItems, projectTimeline, type TimelineItem } from '../src/conversation/timeline-model.js'
import { assistantEntry, collectToolTraces, entry, humanEntry, toolCall, toolRes } from './helpers/timeline-entries.js'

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
