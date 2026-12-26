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
  findToolView,
  resolveAssistantAnchorEntry,
  toolStatusIcon,
  type AssistantTurn,
  type ToolTrace,
} from '../src/conversation/timeline-model.js'

const trace = (overrides?: Partial<ToolTrace>): ToolTrace => ({ key: 'tool:1', toolName: 'bash', status: 'done', isError: false, ...overrides })
const entry = (id: number, kind: string, extra?: Partial<ConversationEntry>): ConversationEntry => ({ id, kind, ...extra })
const aEntry = (id: number, text?: string) => entry(id, 'pi.assistant', text !== undefined ? { model: [{ role: 'assistant', content: [{ type: 'text', text }] }] } : undefined)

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

  for (const [input, status] of [
    [{ status: 'running' }, 'running'],
    [{ status: 'error', isError: true }, 'error'],
    [{ status: 'unknown' }, 'done'],
  ] as const) assert.equal(buildToolViewProps(trace(input), 1).status, status)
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

const actionView = { pluginId: 'builtin:demo', spec: { id: 'suggest', toolNames: ['demo_suggest'], actionId: 'suggest_discussion', replaceRow: true } }
const actionInput = { actionId: 'builtin:demo.suggest_discussion', input: { topic: 'test' } }

test('toolView 只匹配本插件的动作执行和显式启用的直接 MCP 工具，按优先级和声明顺序选择', () => {
  const other = { pluginId: 'other', spec: { ...actionView.spec, toolNames: ['other_suggest'], priority: 10 } }
  const plain = { pluginId: 'plain', spec: { id: 'plain', toolNames: ['read'] } }
  const views = [other, plain, actionView]
  for (const name of ['run_action', 'helmx_action', 'mcp__helmx__helmx_action']) {
    assert.equal(findToolView(name, views, actionInput), actionView)
    assert.equal(findToolView(name, views, { ...actionInput, describe: false, discover: false }), actionView)
    assert.equal(findToolView(name, views, { actionId: 'other.suggest_discussion' }), other)
    for (const input of [
      { ...actionInput, describe: true }, { ...actionInput, discover: true }, { actionId: 'suggest_discussion' },
      { actionId: 'unknown.suggest_discussion' }, { actionId: actionInput.actionId + ' ' }, { actionId: 'plain.read' },
      { actionId: 42 }, { input: actionInput }, JSON.stringify(actionInput), null,
    ]) assert.equal(findToolView(name, views, input), undefined)
  }
  for (const name of ['demo_suggest', 'mcp__helmx__demo_suggest']) assert.equal(findToolView(name, views), actionView)
  for (const name of ['mcp__other__demo_suggest', 'mcp__helmx__read', 'mcp__helmx__run_action', 'unrelated']) {
    assert.equal(findToolView(name, views, actionInput), undefined)
  }
  const generic = { pluginId: 'generic', spec: { id: 'generic', toolNames: ['run_action'] } }
  assert.equal(findToolView('run_action', [generic, actionView], actionInput), generic)
  assert.equal(findToolView('run_action', [actionView, generic], actionInput), actionView)
  assert.equal(findToolView('run_action', [generic, other], { actionId: 'other.suggest_discussion' }), other)
  assert.equal(findToolView('run_action', [actionView, generic], { ...actionInput, describe: true }), generic)
})

test('原生与外部追踪使用相同工具视图，保留原始调用、结果和详情数据', () => {
  const toolViews = [actionView]
  const result = 'raw output'
  const presentationMeta = { count: 2 }
  const native = buildTimelineItems([
    entry(1, 'pi.assistant', { model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'c', name: 'run_action', arguments: actionInput }] }] }),
    entry(2, 'pi.tool-result', { model: [{ role: 'toolResult', toolCallId: 'c', content: [{ type: 'text', text: result }], details: presentationMeta }] }),
  ], { toolViews })
  const toolName = 'mcp__helmx__helmx_action'
  const external = buildTimelineItems([entry(1, 'pi.assistant', { model: [{ role: 'assistant', responseId: 'turn', content: [] }] })], {
    toolViews, externalTraces: { settled: [{ turnId: 'turn', toolSteps: [{ callId: 'c', toolName, input: actionInput, resultText: result, presentationMeta, status: 'done' }] }] },
  })
  for (const [items, name] of [[native, 'run_action'], [external, toolName]] as const) {
    const turn = items[0]
    assert.ok(turn?.kind === 'assistant')
    const segment = turn.segments[0]
    assert.ok(segment?.kind === 'tool')
    assert.equal(segment.tool.toolView, actionView)
    assert.deepEqual(buildToolViewProps(segment.tool, 1), { ...(items === native && { inputEntryId: 1 }), conversationId: 1, callId: 'c', toolName: name, input: actionInput, result, presentationMeta, status: 'done', isError: false })
  }
})

test('缺失调用输入时不从结果文本推断动作', () => {
  const [turn] = buildTimelineItems([
    entry(1, 'pi.tool-result', { model: [{ role: 'toolResult', toolCallId: 'c', toolName: 'run_action', content: [{ type: 'text', text: JSON.stringify(actionInput) }] }] }),
  ], { toolViews: [actionView] })
  assert.ok(turn?.kind === 'assistant' && turn.segments[0]?.kind === 'step-group')
  const step = turn.segments[0].steps[0]
  assert.ok(step?.kind === 'tool')
  assert.equal(step.tool.toolView, undefined)
})

test('实时调用补齐输入后匹配动作，外部直接 MCP 工具保留原名', () => {
  const items = buildTimelineItems([
    entry(1, 'pi.assistant', { model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'c', name: 'run_action' }] }] }),
  ], {
    toolViews: [actionView],
    live: { conversationId: 1, text: '', updatedAt: 1, tools: [{ callId: 'c', toolName: 'run_action', input: actionInput, status: 'running' }] },
    externalTraces: { live: { turnId: 'live', toolSteps: [{ callId: 'd', toolName: 'mcp__helmx__demo_suggest', input: actionInput.input, status: 'running' }] } },
  })
  const turn = items[0]
  assert.ok(turn?.kind === 'assistant')
  assert.deepEqual(turn.segments.map((s) => s.kind === 'tool' && [s.tool.toolName, s.tool.input, s.tool.toolView]), [
    ['run_action', actionInput, actionView], ['mcp__helmx__demo_suggest', actionInput.input, actionView],
  ])
})

test('buildActiveEntryIndex 与 resolveAssistantAnchorEntry', () => {
  const rewound = buildActiveEntryIndex([
    entry(1, 'helmx.input', { data: { text: 'a', origin: 'human' } }),
    entry(2, 'pi.assistant'), entry(3, 'pi.assistant'),
    entry(9, 'helmx.rewind', { data: { fromEntryId: 2, throughEntryId: 3 } }),
  ])
  assert.deepEqual([...rewound.keys()], [1])
  assert.deepEqual([...buildActiveEntryIndex([entry(1, 'pi.assistant'), entry(2, 'pi.tool-result')]).keys()], [1, 2])

  const a2 = aEntry(2), a3 = aEntry(3, '收尾'), tool = entry(4, 'pi.tool-result'), empty = aEntry(5, '')
  for (const [ids, entries, expected] of [
    [[1, 2, 3], [aEntry(1, '第一段'), a2, a3], a3],
    [[1, 2, 4], [aEntry(1), a2, tool], a2],
    [[5], [empty], empty],
    [[4], [tool], undefined],
    [[404], [], undefined],
  ] as const) {
    assert.equal(resolveAssistantAnchorEntry(ids, new Map(entries.map((entry) => [entry.id, entry]))), expected)
  }
})

test('buildSettledTimelinePrefix + buildLiveTimelineTail：历史项与 ToolTrace 保持 === 稳定且与 buildTimelineItems 严格等价', () => {
  const entries: ConversationEntry[] = [
    entry(1, 'helmx.input', { data: { id: 'in-1', text: '第一轮', origin: 'human', createdAt: 10 } }),
    entry(2, 'pi.assistant', { model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'call_hist', name: 'edit', arguments: { path: 'a.ts' } }] }] }),
    entry(3, 'pi.tool-result', { model: [{ role: 'toolResult', toolCallId: 'call_hist', toolName: 'edit', isError: false, content: [{ type: 'text', text: 'edited a.ts' }] }] }),
    aEntry(4, '第一轮完成'),
    entry(5, 'helmx.input', { data: { id: 'in-2', text: '第二轮', origin: 'human', createdAt: 20 } }),
    entry(6, 'pi.assistant', { model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'call_mid', name: 'bash', arguments: { command: 'ls' } }] }] }),
    entry(7, 'pi.tool-result', { model: [{ role: 'toolResult', toolCallId: 'call_mid', toolName: 'bash', isError: false, content: [{ type: 'text', text: 'src\npackage.json' }] }] }),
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
      { id: 'in-2', submissionId: 50, text: '第二轮', mode: 'steer', origin: 'human', createdAt: 20 },
      { id: 'q-next', submissionId: 51, text: '后续追问', mode: 'followUp', origin: 'human', createdAt: 30 },
    ],
  }
  const live2: ConversationLive = { ...live1, text: '部分回答 1 + 增量 2', updatedAt: 101 }
  const states = [live1, live2]
  const projections = states.map((live) => [...prefix.items, ...buildLiveTimelineTail(prefix, { live, working: true })])
  const [first, second] = projections
  assert.ok(first!.slice(0, 3).every((item, index) => item === second![index]))
  assert.ok(firstTool(second![1] as AssistantTurn) === settledToolRef)
  for (const [index, live] of states.entries()) {
    assert.deepEqual(projections[index], buildTimelineItems(entries, { live, working: true }))
  }
})
