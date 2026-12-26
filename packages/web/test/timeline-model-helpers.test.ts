/**
 * timeline-model 视图纯函数单测：toolLinePresentation、buildToolViewProps、buildActiveEntryIndex、
 * resolveAssistantAnchorEntry 与 buildSettledTimelinePrefix + projectTimeline 引用稳定性。
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { ConversationEntry, ConversationLive } from '@helmx/protocol'
import { buildActiveEntryIndex, resolveAssistantAnchorEntry } from '../src/conversation/timeline-entries.js'
import { projectTimeline, buildSettledTimelinePrefix, buildTimelineItems, type ToolTrace } from '../src/conversation/timeline-model.js'
import { buildToolViewProps, findToolView } from '../src/conversation/timeline-plugins.js'

import { toolLinePresentation } from '../src/conversation/tool-line.js'
import { presentAssistantTurn } from '../src/conversation/turn-presentation.js'
import { assistantEntry, collectToolTraces, entry, humanEntry, toolCall, toolRes } from './helpers/timeline-entries.js'

const trace = (overrides?: Partial<ToolTrace>): ToolTrace => ({ key: 'tool:1', toolName: 'bash', status: 'done', isError: false, ...overrides })
const aEntry = (id: number, text?: string) => entry(id, 'pi.assistant', text !== undefined ? { model: [{ role: 'assistant', content: [{ type: 'text', text }] }] } : undefined)

test('toolLinePresentation 与 buildToolViewProps 映射及可选字段省略', () => {
  const iconCases: Array<[Partial<ToolTrace>, string]> = [
    [{ status: 'running' }, 'loader'],
    [{ status: 'done', isError: true }, 'x'],
    [{ status: 'done' }, 'check'],
    [{ status: 'unknown' }, 'circle'],
    [{ status: 'error', isError: false }, 'x'],
  ]
  for (const [ov, icon] of iconCases) assert.equal(toolLinePresentation(trace(ov), 'en').icon, icon)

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

const actionView = { pluginId: 'builtin:demo', spec: { id: 'suggest', toolNames: ['demo_suggest'], actionId: 'suggest_discussion' } }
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
    assistantEntry(1, [toolCall('c', 'run_action', actionInput)]),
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
  assert.ok(turn?.kind === 'assistant')
  const step = turn.segments[0]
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

test('buildSettledTimelinePrefix + projectTimeline：历史项与 ToolTrace 保持 === 稳定且与 buildTimelineItems 严格等价', () => {
  const entries: ConversationEntry[] = [
    humanEntry(1, '第一轮', { id: 'in-1', createdAt: 10 }),
    assistantEntry(2, [toolCall('call_hist', 'edit', { path: 'a.ts' })]),
    toolRes(3, 'call_hist', 'edit', { text: 'edited a.ts' }),
    aEntry(4, '第一轮完成'),
    humanEntry(5, '第二轮', { id: 'in-2', createdAt: 20 }),
    assistantEntry(6, [toolCall('call_mid', 'bash', { command: 'ls' })]),
    toolRes(7, 'call_mid', 'bash', { text: 'src\npackage.json' }),
  ]
  const prefix = buildSettledTimelinePrefix(entries)
  assert.deepEqual([prefix.items.length, prefix.tail?.entryIds], [3, [6, 7]])
  const [settledToolRef] = collectToolTraces([prefix.items[1]!])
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
  const projections = states.map((live) => projectTimeline(prefix, { live, working: true }))
  const [first, second] = projections
  assert.ok(first!.slice(0, 3).every((item, index) => item === second![index]))
  assert.ok(collectToolTraces([second![1]!])[0] === settledToolRef)
  for (const [index, live] of states.entries()) {
    assert.deepEqual(projections[index], buildTimelineItems(entries, { live, working: true }))
  }
})

test('尾回合在实时失败、工具输入补齐及后续帧之间隔离，重复 callId 按工具名匹配', () => {
  const prefix = buildSettledTimelinePrefix([assistantEntry(1, [
    { type: 'toolCall', id: 'dup', name: 'run_action' }, toolCall('dup', 'bash', {}),
  ])], { toolViews: [actionView] })
  const read = (tools?: ConversationLive['tools']) => collectToolTraces(projectTimeline(prefix, {
    live: tools && { conversationId: 1, tools, text: '', updatedAt: 3 },
  }))
  const failed = read([{ callId: 'dup', toolName: 'run_action', status: 'error', input: actionInput, result: 'failed' }])
  const running = read([{ callId: 'dup', toolName: 'bash', status: 'running', result: 'live' }])
  assert.deepEqual(running.map(t => t.resultText), [undefined, 'live'])
  const fresh = read([])
  const idle = read()
  assert.deepEqual(failed.map(t => [t.status, t.isError, t.resultText, t.toolView]), [
    ['error', true, 'failed', actionView], ['running', false, undefined, undefined],
  ])
  for (const [tools, status] of [[fresh, 'running'], [idle, 'unknown']] as const) {
    assert.deepEqual(tools.map(t => t.status), [status, status])
    assert.equal(tools[1]!.resultText, undefined)
    assert.ok(!('input' in tools[0]!) && !('resultText' in tools[0]!) && !tools[0]!.toolView)
  }
})

test('同 ID 回执只结算最近的同名待执行调用，空结果也会占用配对位置', () => {
  const calls = assistantEntry(1, [
    toolCall('same', 'read', { path: 'first' }), toolCall('same', 'read', { path: 'second' }),
    toolCall('same', 'bash', { command: 'pwd' }),
  ])
  const prefix = buildSettledTimelinePrefix([
    calls, toolRes(2, 'same', 'read', { isError: true, durationMs: 2 }),
    toolRes(3, 'same', 'read', { text: 'first', durationMs: 5 }),
    toolRes(4, 'same', 'write', { text: 'unpaired' }),
  ])
  const history = collectToolTraces(projectTimeline(prefix))
  assert.deepEqual(history.map(t => [t.toolName, t.status, t.resultText, t.durationMs]), [
    ['read', 'done', 'first', 5], ['read', 'error', undefined, 2], ['bash', 'unknown', undefined, undefined], ['write', 'done', 'unpaired', undefined],
  ])
  const live = collectToolTraces(projectTimeline(prefix, { live: {
    conversationId: 1, updatedAt: 30, text: '', tools: [{ callId: 'same', toolName: 'bash', status: 'running', result: 'progress' }],
  } }))
  assert.equal(new Set(history.map(t => t.key)).size, 4)
  assert.deepEqual(live.map(t => t.key), history.map(t => t.key))
  assert.equal(live[2]?.resultText, 'progress')
  for (const i of [0, 1, 3]) assert.strictEqual(live[i], history[i])
  assert.deepEqual(collectToolTraces(projectTimeline(prefix)), history)
})

test('重试时复用正文和思考的序号，同一次重试的不同帧不会删除历史失败内容', () => {
  const partial = [{ type: 'thinking' as const, thinking: 'try' }, { type: 'text' as const, text: 'partial' }]
  const failed = entry(2, 'pi.assistant', { model: [{ role: 'assistant', stopReason: 'error', content: partial, durationMs: 12 }] })
  const entries = [assistantEntry(1, [{ type: 'text', text: 'first' }]), failed]
  const prefix = buildSettledTimelinePrefix(entries)
  const snapshot = projectTimeline(prefix)
  const content = [...partial, { type: 'text' as const, text: ' success' }]
  const retry = projectTimeline(prefix, { live: { conversationId: 1, updatedAt: 2, text: '', tools: [], generation: { taskId: 3, attempt: 2, message: { content } } } })
  const settled = buildSettledTimelinePrefix([...entries, assistantEntry(3, content)])
  const keys = (items: typeof retry) => items.flatMap(item => item.kind === 'assistant' ? item.segments.map(s => s.key) : [])
  assert.deepEqual(keys(retry), ['text:0', 'failure:2:0', 'think:0', 'text:1'])
  assert.deepEqual(keys(retry), keys(projectTimeline(settled)))
  assert.ok(retry[0]?.kind === 'assistant' && retry[0].retryDurationMs === 12 && !retry[0].interrupted)
  assert.ok(snapshot[0]?.kind === 'assistant' && snapshot[0].interrupted)
  assert.deepEqual(projectTimeline(prefix), snapshot)
})

test('回执重复标记同一工具时不误配给另一工具，已结算的最终回复仍可见、可复制', () => {
  const [turn] = buildTimelineItems([
    assistantEntry(1, [toolCall('dup', 'read', {}), toolCall('dup', 'bash', {})]),
    toolRes(2, 'dup', 'read', { text: 'one' }), toolRes(3, 'dup', 'read', { text: 'two' }),
    aEntry(4, 'answer'),
  ])
  assert.ok(turn?.kind === 'assistant')
  const view = presentAssistantTurn(turn)
  assert.deepEqual(collectToolTraces([turn]).map(t => [t.toolName, t.resultText]), [['read', 'one'], ['bash', undefined], ['read', 'two']])
  assert.deepEqual([view.copyText, view.answerState, view.busy], ['answer', 'complete', false])
})

test('quiet entries retain boundaries, skip plugin renderers, SDK echoes, tool results and queued wakes, and leave published replies intact', () => {
  const wake = { ...humanEntry(3, 'Internal wake', { origin: 'agent', id: 'wake' }), quiet: true as const }
  const hidden = { ...assistantEntry(5, [{ type: 'text', text: 'Internal review' }, toolCall('check', 'inspect', {})]), quiet: true as const }
  const entries = [humanEntry(1, 'Task'), aEntry(2, 'Previous answer'), wake,
    entry(4, 'pi.user', { model: [{ role: 'user', content: 'Internal wake' }] }), hidden, toolRes(6, 'check', 'inspect', { text: 'Internal evidence' }),
    aEntry(7, 'Public answer')]
  const items = buildTimelineItems(entries)
  assert.deepEqual(items.map(item => item.kind === 'assistant' ? [item.entryIds, presentAssistantTurn(item).copyText] : item.kind), [
    'human', [[2], 'Previous answer'], [[7], 'Public answer'],
  ])
  assert.deepEqual(buildTimelineItems([hidden]), [])
  assert.deepEqual(buildTimelineItems([wake, hidden], {
    timelineRenderers: [{ pluginId: 'test', spec: { id: 'echo', kinds: ['helmx.input', 'pi.assistant'] } }],
  }), [])
  assert.equal(buildTimelineItems([wake, entries[6]!])[0]?.kind, 'assistant')
  const queued = { id: 'queued', mode: 'steer' as const, submissionId: 12, text: 'Public steer', origin: 'human' as const, createdAt: 2 }
  const privateQueue = { ...queued, id: 'next', submissionId: 13, origin: 'agent' as const, quiet: true as const, text: 'Internal next' }
  const live = { conversationId: 1, updatedAt: 8, tools: [], text: 'Internal stream', queuedInputs: [privateQueue, queued] }
  const visible = buildTimelineItems([wake, hidden], { live, working: true, quiet: true })
  assert.deepEqual(visible.map(item => item.kind === 'human' ? item.text : item.kind), ['Public steer'])
  assert.doesNotMatch(JSON.stringify(buildTimelineItems([wake, hidden], { live: { ...live, text: 'Published stream' } })), /Internal/)
})
