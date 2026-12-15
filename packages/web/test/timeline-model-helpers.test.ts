/**
 * timeline-model 视图纯函数单测：toolStatusIcon、buildToolViewProps、buildActiveEntryIndex、
 * resolveAssistantAnchorEntry 与 buildSettledTimelinePrefix + buildLiveTimelineTail 引用稳定性。
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { ConversationEntry, ConversationLive } from '@helmx/protocol'
import {
  buildActiveEntryIndex,
  buildLiveTimelineTail,
  buildSettledTimelinePrefix,
  buildTimelineItems,
  buildToolViewProps,
  resolveAssistantAnchorEntry,
  toolStatusIcon,
  type AssistantTurn,
  type ToolTrace,
} from '../src/conversation/timeline-model.js'

const trace = (overrides?: Partial<ToolTrace>): ToolTrace => ({ key: 'tool:1', toolName: 'bash', status: 'done', isError: false, ...overrides })
const entry = (id: string, kind: string, extra?: Partial<ConversationEntry>): ConversationEntry => ({ id, kind, ...extra })
const aEntry = (id: string, text?: string) => entry(id, 'pi.assistant', text !== undefined ? { model: [{ role: 'assistant', content: [{ type: 'text', text }] }] } : undefined)

test('toolStatusIcon 与 buildToolViewProps 映射及可选字段省略', () => {
  const iconCases: Array<[Partial<ToolTrace>, string]> = [
    [{ status: 'running' }, 'loader'],
    [{ status: 'done', isError: true }, 'x'],
    [{ status: 'done' }, 'check'],
    [{ status: 'unknown' }, 'circle'],
    [{ status: 'error', isError: false }, 'circle'],
  ]
  for (const [ov, icon] of iconCases) assert.equal(toolStatusIcon(trace(ov)), icon)

  const minimal = buildToolViewProps(trace(), 7)
  assert.deepEqual(minimal, { callId: '', toolName: 'bash', status: 'done', isError: false, conversationId: 7 })
  for (const k of ['input', 'result', 'durationMs', 'presentationMeta', 'structuredOutput', 'siblingCalls']) assert.ok(!(k in minimal))

  assert.deepEqual(
    [buildToolViewProps(trace({ status: 'running' }), 1).status, buildToolViewProps(trace({ status: 'error', isError: true }), 1).status, buildToolViewProps(trace({ status: 'unknown' }), 1).status],
    ['running', 'error', 'done'],
  )
  const full = buildToolViewProps(trace({
    callId: 'call_1', input: { cmd: 'ls' }, resultText: '预览', resultTruncation: { truncated: true, totalChars: 9000, totalLines: 300 },
    presentationMeta: { files: 2 }, startedAt: 123, durationMs: 456, artifactRef: 'art_x',
  }), 9)
  assert.deepEqual(full, {
    callId: 'call_1', toolName: 'bash', status: 'done', isError: false, conversationId: 9,
    input: { cmd: 'ls' }, result: '预览', resultTruncation: { truncated: true, totalChars: 9000, totalLines: 300 },
    presentationMeta: { files: 2 }, startedAt: 123, durationMs: 456, artifactRef: 'art_x',
  })
  assert.ok(!('structuredOutput' in full) && !('siblingCalls' in full))
})

test('buildActiveEntryIndex 与 resolveAssistantAnchorEntry', () => {
  const rewound = buildActiveEntryIndex([
    entry('1', 'helmx.input', { data: { text: 'a', origin: 'human' } }),
    entry('2', 'pi.assistant'), entry('3', 'pi.assistant'),
    entry('9', 'helmx.rewind', { data: { fromEntryId: 2, throughEntryId: 3 } }),
  ])
  assert.deepEqual([...rewound.keys()], ['1'])
  assert.deepEqual([...buildActiveEntryIndex([entry('1', 'pi.assistant'), entry('2', 'pi.tool-result')]).keys()], ['1', '2'])

  const a1 = aEntry('1', '第一段'), a2 = aEntry('2'), a3 = aEntry('3', '收尾'), tr = entry('4', 'pi.tool-result'), empty = aEntry('5', '')
  assert.equal(resolveAssistantAnchorEntry(['1', '2', '3'], new Map([['1', a1], ['2', a2], ['3', a3]])), a3)
  assert.equal(resolveAssistantAnchorEntry(['1', '2', '4'], new Map([['1', aEntry('1')], ['2', a2], ['4', tr]])), a2)
  assert.equal(resolveAssistantAnchorEntry(['5'], new Map([['5', empty]])), empty)
  assert.equal(resolveAssistantAnchorEntry(['4'], new Map([['4', tr]])), undefined)
  assert.equal(resolveAssistantAnchorEntry(['404'], new Map()), undefined)
})

test('buildSettledTimelinePrefix + buildLiveTimelineTail：历史项与 ToolTrace 保持 === 稳定且与 buildTimelineItems 严格等价', () => {
  const entries: ConversationEntry[] = [
    entry('1', 'helmx.input', { data: { id: 'in-1', text: '第一轮', origin: 'human', createdAt: 10 } }),
    entry('2', 'pi.assistant', { model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'call_hist', name: 'edit', arguments: { path: 'a.ts' } }] }] }),
    entry('3', 'pi.tool-result', { model: [{ role: 'toolResult', toolCallId: 'call_hist', toolName: 'edit', isError: false, content: [{ type: 'text', text: 'edited a.ts' }] }] }),
    aEntry('4', '第一轮完成'),
    entry('5', 'helmx.input', { data: { id: 'in-2', text: '第二轮', origin: 'human', createdAt: 20 } }),
    entry('6', 'pi.assistant', { model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'call_mid', name: 'bash', arguments: { command: 'ls' } }] }] }),
    entry('7', 'pi.tool-result', { model: [{ role: 'toolResult', toolCallId: 'call_mid', toolName: 'bash', isError: false, content: [{ type: 'text', text: 'src\npackage.json' }] }] }),
  ]
  const prefix = buildSettledTimelinePrefix(entries)
  assert.deepEqual([prefix.items.length, prefix.tailTurnEntries.length], [3, 2])
  const firstTool = (t: AssistantTurn) => t.segments.flatMap((s) => (s.kind === 'tool' ? [s.tool] : s.kind === 'step-group' ? s.steps.filter((x) => x.kind === 'tool').map((x) => x.tool) : []))[0]
  const settledToolRef = firstTool(prefix.items[1] as AssistantTurn)
  assert.ok(settledToolRef !== undefined)

  const live1: ConversationLive = {
    conversationId: 1, thinking: '思考 A', text: '部分回答 1',
    tools: [{ callId: 'call_live', toolName: 'read', status: 'running', input: { path: 'README.md' } }],
    updatedAt: 100,
    queuedInputs: [
      { id: 'in-2', submissionId: '50', text: '第二轮', mode: 'steer', origin: 'human', createdAt: 20 },
      { id: 'q-next', submissionId: '51', text: '后续追问', mode: 'followUp', origin: 'human', createdAt: 30 },
    ],
  }
  const live2: ConversationLive = { ...live1, text: '部分回答 1 + 增量 2', updatedAt: 101 }
  const c1 = [...prefix.items, ...buildLiveTimelineTail(prefix, { live: live1, working: true })]
  const c2 = [...prefix.items, ...buildLiveTimelineTail(prefix, { live: live2, working: true })]
  assert.ok(c1[0] === c2[0] && c1[1] === c2[1] && c1[2] === c2[2] && firstTool(c2[1] as AssistantTurn) === settledToolRef)
  assert.deepEqual(c1, buildTimelineItems(entries, { live: live1, working: true }))
  assert.deepEqual(c2, buildTimelineItems(entries, { live: live2, working: true }))
})
