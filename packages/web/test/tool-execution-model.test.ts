import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { ConversationEntry, ConversationLive, ExternalTurnTrace } from '@helmx/protocol'
import { activityExcerpt, activityTarget, recentConversationActivity, selectConversationActivity } from '../src/conversation/conversation-activity-model.js'
import { buildTimelineItems, type AssistantSegment, type AssistantTurn, type FoldableStep, type QualifiedToolView, type ToolTrace } from '../src/conversation/timeline-model.js'
import {
  extractToolTargetLabel, groupTurnRenderSegments, presentAssistantTurn,
  summarizeToolCollection,
  summarizeTurnExecution, summarizeTurnTouchedFiles,
} from '../src/conversation/tool-execution-model.js'
import { computeCompactFileLabels, splitFilePathParts, type TurnTouchedFile } from '../src/conversation/turn-touched-files.js'

const trace = (overrides: Partial<ToolTrace> = {}): ToolTrace => ({ key: 't', toolName: 'read', status: 'done', isError: false, ...overrides })
const validEditMeta = (added: number, removed: number) => ({
  path: '/repo/src/a.ts', nodeId: 'local', replaced: true,
  diff: {
    rows: [
      ...Array.from({ length: added }, (_, i) => ({ kind: 'add', newLine: i + 1, text: `+${i}` })),
      ...Array.from({ length: removed }, (_, i) => ({ kind: 'remove', oldLine: i + 1, text: `-${i}` })),
    ],
    addedLines: added, removedLines: removed, firstChangedLine: 1, truncated: false,
  },
})

test('extractToolTargetLabel & summarizeToolCollection: target extraction, sensitive key omission, parallel detection, edit diff aggregation', () => {
  const longCmd = 'cd /root/code/helm && git rev-parse main && git merge-base main helmx/spawn-8f501a4e'
  for (const [t, exp] of [
    [trace({ toolName: 'read', input: { path: '/repo/packages/web/src/App.tsx' } }), '…/src/App.tsx'],
    [trace({ toolName: 'subagent', input: { agentType: 'code', prompt: 'Audit auth flow' }, presentationMeta: { name: 'Auth Audit' } }), 'Auth Audit'],
    [trace({ toolName: 'swarm_dispatch_worker', input: { memberName: 'reading' } }), '@reading'],
    [trace({ toolName: 'bash', input: {} }), ''],
    [trace({ toolName: 'bash', input: { command: `${longCmd}\necho second line` } }), longCmd],
    [trace({ toolName: 'http_call', input: { token: 'sk-live-secret', endpoint: '/v1/ping' } }), 'endpoint=/v1/ping'],
    [trace({ toolName: 'http_call', input: { apiKey: 'secret-key', password: 'pw' } }), ''],
  ] as const) assert.equal(extractToolTargetLabel(t), exp)

  const t0 = 1_700_000_000_000
  const parallel = summarizeToolCollection([
    trace({ key: '1', durationMs: 200, endedAt: t0 + 200 }),
    trace({ key: '2', durationMs: 200, endedAt: t0 + 250 }),
  ])
  assert.ok(parallel.isParallel && parallel.cumulativeDurationMs === 400 && parallel.wallDurationMs === 250 && parallel.doneCount === 2)

  const sequential = summarizeToolCollection([
    trace({ key: '1', startedAt: t0, durationMs: 200, endedAt: t0 + 200 }),
    trace({ key: '2', startedAt: t0 + 200, durationMs: 150, endedAt: t0 + 350 }),
  ])
  assert.ok(!sequential.isParallel && sequential.cumulativeDurationMs === 350 && sequential.wallDurationMs === 350)

  assert.equal(summarizeToolCollection([
    trace({ key: '1', startedAt: t0, input: { path: 'a.ts' } }),
    trace({ key: '2', startedAt: t0, durationMs: 0, endedAt: t0, input: { path: 'b.ts' } }),
  ]).isParallel, false)

  const running = summarizeToolCollection([
    trace({ key: '1', toolName: 'bash', status: 'running', input: { command: 'pnpm test' } }),
    trace({ key: '2', toolName: 'read', status: 'running', input: { path: 'src/a.ts' } }),
  ])
  assert.ok(running.isParallel && running.runningCount === 2 && running.wallDurationMs === undefined)

  const editStats = summarizeToolCollection([
    trace({ key: 'e1', toolName: 'edit', presentationMeta: validEditMeta(4, 1) }),
    trace({ key: 'e2', toolName: 'edit', status: 'error', isError: true, presentationMeta: validEditMeta(99, 99) }),
  ])
  assert.ok(editStats.diffAddedLines === 4 && editStats.diffRemovedLines === 1 && editStats.errorCount === 1)
})

test('presentAssistantTurn separates process text and final answer while preserving failure and live guards', () => {
  const text = (key: string, value: string): AssistantSegment => ({ kind: 'text', key, text: value })
  const steps = (key: string, status: ToolTrace['status'] = 'done'): AssistantSegment => ({
    kind: 'step-group', key, stepCount: 1, steps: [{ kind: 'tool', tool: trace({ key: `${key}:tool`, status }) }],
  })
  const plain: AssistantTurn = { kind: 'assistant', key: 'turn:plain', entryIds: [1], live: false, segments: [text('answer', '答案')] }
  assert.deepEqual(presentAssistantTurn(plain).visibleBlocks, plain.segments)

  const mixed: AssistantTurn = {
    kind: 'assistant', key: 'turn:mixed', entryIds: [2], live: false,
    segments: [text('intro', '先检查'), steps('work'), text('answer', '完成结果')],
  }
  const mixedView = presentAssistantTurn(mixed)
  assert.deepEqual(mixedView.processBlocks.map((b) => b.kind), ['text', 'step-group'])
  assert.deepEqual(mixedView.visibleBlocks, [mixed.segments[2]])
  assert.equal(mixedView.answerState, 'complete')

  const failure: AssistantSegment = { kind: 'failure', key: 'failure:3', attempts: [{ key: 'attempt:3', message: 'Provider finish_reason: error' }] }
  const failed: AssistantTurn = {
    kind: 'assistant', key: 'turn:failed', entryIds: [3], live: false,
    segments: [text('partial', '半截输出'), failure],
  }
  const failedView = presentAssistantTurn(failed)
  assert.deepEqual(failedView.processBlocks.map((b) => b.kind), ['text', 'failure'])
  assert.deepEqual(failedView.visibleBlocks, [])

  const recovered: AssistantTurn = { ...mixed, segments: [failure, ...mixed.segments] }
  const recoveredView = presentAssistantTurn(recovered)
  assert.deepEqual(recoveredView.processBlocks.map((b) => b.kind), ['failure', 'text', 'step-group'])
  assert.deepEqual(recoveredView.visibleBlocks, [mixed.segments[2]])
  assert.equal(recoveredView.answerState, 'complete')
  assert.equal(presentAssistantTurn({ ...recovered, live: true }).answerState, 'provisional')

  const live = presentAssistantTurn({ ...mixed, live: true }, { backgroundActive: true })
  assert.equal(live.processState, 'running')
  assert.equal(live.copyText, '完成结果')
  assert.equal(presentAssistantTurn(mixed, { backgroundActive: true, blocked: true }).processState, 'blocked')
  assert.equal(presentAssistantTurn(mixed, { backgroundActive: true }).processState, 'waiting')
  assert.equal(presentAssistantTurn({ ...mixed, interrupted: true }).answerState, 'interrupted')
  assert.deepEqual(presentAssistantTurn({ ...mixed, isFinalChunk: false }).visibleBlocks, [])
  assert.deepEqual(presentAssistantTurn({ ...mixed, live: true, segments: [text('intro', '阶段'), steps('running', 'running'), text('live', '暂定')] }).visibleBlocks, [])
  assert.deepEqual(presentAssistantTurn(mixed, { blocked: true }).visibleBlocks, [])
})

const cardView = (name: string, placement: 'answer' | 'after-answer'): QualifiedToolView => ({
  pluginId: 'example', spec: { id: name, toolNames: [name], placement, replaceRow: true, client: { module: 'index.tsx', export: 'Card' } },
})
const chart = cardView('chart', 'answer')
const offer = cardView('offer', 'after-answer')
const card = (key: string, view = chart, overrides: Partial<ToolTrace> = {}): AssistantSegment => ({
  kind: 'tool', key, tool: trace({ key, toolName: view.spec.toolNames[0]!, toolView: view, ...overrides }),
})
const reply: AssistantTurn = { kind: 'assistant', key: 'reply', entryIds: [2], live: false, segments: [] }

test('动态窗口按调用键滚动，步骤标题、并发和命令输出不能遮住当前命令', () => {
  const plugin = { pluginId: 'example', spec: { id: 'phase', foldable: true, progressField: 'stage', toolNames: ['sample'] } }
  const steps: FoldableStep[] = [
    { kind: 'thinking', thinking: { key: 'why', text: 'private reasoning' } },
    { kind: 'tool', tool: trace({ key: 'phase', toolName: 'sample', toolView: plugin, presentationMeta: { stage: '核对结果', other: 'internal' } }) },
  ]
  const segments: AssistantSegment[] = [
    { kind: 'text', key: 'progress', text: '## 最近进度\n其余内容', interim: true },
    { kind: 'step-group', key: 'work', steps, stepCount: 2 },
  ]
  const preview = () => recentConversationActivity(segments, 4)
  assert.equal(preview().phase, '核对结果')
  assert.deepEqual(preview().rows, [{ kind: 'note', key: 'progress', text: '最近进度' }])
  const run = (key: string, command: string, status: ToolTrace['status']) => {
    const tool = trace({ key, toolName: 'shell', input: { command: `cd /root/code/.helmx-worktrees/repo && ${command}` }, status })
    steps.push({ kind: 'tool', tool })
    return tool
  }
  run('1', 'git status', 'done'); run('2', 'git diff', 'done'); run('3', 'pnpm lint', 'done')
  const current = run('4', 'pnpm verify', 'running')
  assert.deepEqual(preview().rows.map(row => row.kind === 'tool' && activityTarget(row.tool, true)), ['git status', 'git diff', 'pnpm lint', 'pnpm verify'])
  assert.equal(preview().count, 5)
  current.resultText = 'initial\r20%\r40%\n\u001b[32mTests 125 passed\u001b[0m\n'
  assert.deepEqual(preview().rows.map(row => row.kind === 'tool' ? row.key : row.text), ['3', '4', '40%', 'Tests 125 passed'])
  const parallel = run('5', 'pnpm build', 'running')
  run('6', 'git status', 'done')
  const live = selectConversationActivity({ ...reply, segments, live: true }, undefined, 3)
  assert.ok(live.current.kind === 'tool' && live.current.tool === parallel)
  assert.deepEqual(live.rows.map(row => row.kind === 'tool' ? row.key : row.text), ['4', 'Tests 125 passed', '5'])
  parallel.resultText = 'Building 10%'
  const rows = () => preview().rows.map(row => row.kind === 'tool' ? row.key : row.text)
  assert.deepEqual(rows(), ['4', 'Tests 125 passed', '5', 'Building 10%'])
  current.resultText = 'Tests 134 passed\n'
  assert.deepEqual(rows(), ['4', 'Tests 134 passed', '5', 'Building 10%'])
  parallel.resultText = '\n'
  const survivingKey = preview().rows.find(row => row.kind === 'output')?.key
  current.resultText = 'Tests 134 passed\nTests 160 passed\n'
  assert.equal(preview().rows.find(row => row.kind === 'output')?.key, survivingKey)
  assert.deepEqual(rows(), ['4', 'Tests 134 passed', 'Tests 160 passed', '5'])
  current.resultText = `SESSION_ID=${'x'.repeat(4096)} 100%\nconst done = true\nexport function checking() {}\n`
  parallel.input = { path: 'config.ts' }
  parallel.resultText = '100% private file content'
  assert.ok(!preview().rows.some(row => row.kind === 'output'))
  steps.push({ kind: 'tool', tool: trace({ toolName: 'sample', toolView: plugin, presentationMeta: {} }) })
  assert.equal(preview().phase, '')
  assert.equal(activityExcerpt('Heading\n--authHeader private'), '[REDACTED]')
  assert.equal(activityExcerpt('Heading\n--apiKey private'), '[REDACTED]')
  assert.equal(activityTarget(trace({ input: { code: 'hidden', token: 'sensitive' } }), true), '')
  assert.equal(activityTarget(trace({ input: { command: `echo AKIA${'A'.repeat(16)}` } }), true), '[REDACTED]')
  assert.equal(activityTarget(trace({ input: { command: 'curl -u alice:example' } }), true), '[REDACTED]')
  assert.equal(activityTarget(trace({ input: { command: 'SESSION_ID=private pnpm build' } }), true), '[REDACTED]')
  assert.equal(activityTarget(trace({ input: { command: 'wc -c header.ts' } }), true), 'wc -c header.ts')
  assert.equal(activityTarget(trace({ input: { command: 'python -c "print(123)"' } }), true), 'python -c …')
  assert.equal(activityTarget(trace({ input: { command: 'curl -H "Authorization: Bearer private"' } }), true), '[REDACTED]')
})

test('合并文件以节点和真实路径计数，正在执行、失败、不同操作和命令分开显示', () => {
  const path = '/src/input.ts'
  const files = ['a', 'b', 'b'].map((nodeId, i) => trace({ key: `f${i}`, input: { path }, presentationMeta: { nodeId, path } }))
  const operations = [...files, trace({ key: 'failed', status: 'error', isError: true, input: { path } }),
    trace({ key: 'edit', toolName: 'edit', input: { path } }), trace({ key: 'active', input: { path }, status: 'running' })]
  const { rows } = recentConversationActivity(operations.map(tool => ({ kind: 'tool', key: tool.key, tool })), 4)
  assert.deepEqual(rows.map(row => row.kind === 'tool' && [row.key, row.fileCount]), [
    ['f0', 2], ['failed', undefined], ['edit', undefined], ['active', undefined],
  ])
})

test('图文按生成顺序混排，后续操作稳定置尾，复制取最后一段正文', () => {
  const segments: AssistantSegment[] = [
    { kind: 'text', key: 'progress', text: '准备中', interim: true }, card('suggest1', offer),
    { kind: 'text', key: 'first', text: '第一段' }, card('one'), card('suggest2', offer),
    { kind: 'text', key: 'last', text: '第二段' }, card('two'),
  ]
  const result = presentAssistantTurn({ ...reply, segments })
  assert.deepEqual(result.processBlocks.map(b => b.key), ['progress'])
  assert.deepEqual(result.visibleBlocks.map(b => b.key), ['first', 'one', 'last', 'two', 'suggest1', 'suggest2'])
  assert.equal(result.copyText, '第二段')
  assert.equal(result.answerState, 'complete')
  for (const view of [chart, offer]) {
    const only = presentAssistantTurn({ ...reply, segments: [card('only', view)] })
    assert.equal(only.answerState, 'complete')
    assert.equal(only.copyText, '')
    assert.deepEqual(only.visibleBlocks.map(b => b.key), ['only'])
    assert.ok(!only.processBlocks.length)
  }
})

test('成功图文后继续思考、步骤或失败重试不丢正文，后续建议不能把普通进度变成回答', () => {
  const segments: AssistantSegment[] = [
    { kind: 'text', key: 'intro', text: '开始检查' }, card('suggest', offer),
    { kind: 'step-group', key: 'work', stepCount: 1, steps: [{ kind: 'tool', tool: trace() }] },
    { kind: 'text', key: 'first', text: '第一段' }, card('one'),
    { kind: 'text', key: 'caption', text: '图注' },
    { kind: 'step-group', key: 'think', stepCount: 1, steps: [{ kind: 'thinking', thinking: { key: 't', text: '继续' } }] },
    card('failed', chart, { status: 'error' }), card('invalid', offer, { isError: true }),
    { kind: 'failure', key: 'failure', attempts: [{ key: 'attempt', message: 'retry' }] },
    { kind: 'text', key: 'last', text: '第二段' },
  ]
  const result = presentAssistantTurn({ ...reply, segments })
  assert.deepEqual(result.processBlocks.map(b => b.key), ['intro', 'work', 'think', 'failed', 'invalid', 'failure'])
  assert.deepEqual(result.visibleBlocks.map(b => b.key), ['first', 'one', 'caption', 'last', 'suggest'])
  assert.equal(result.copyText, '第二段')
  assert.equal(result.answerState, 'complete')
})

test('后续工具开始执行时保留此前图文，未确认的尾部文字仍留在过程', () => {
  const segments: AssistantSegment[] = [
    { kind: 'text', key: 'first', text: '前言' }, card('figure'), { kind: 'text', key: 'caption', text: '图注' },
    { kind: 'step-group', key: 'work', stepCount: 1, steps: [{ kind: 'tool', tool: trace({ status: 'running' }) }] },
    { kind: 'text', key: 'last', text: '等待' },
  ]
  const result = presentAssistantTurn({ ...reply, live: true, segments })
  assert.deepEqual(result.visibleBlocks.map(b => b.key), ['first', 'figure', 'caption'])
  assert.deepEqual(result.processBlocks.map(b => b.key), ['work', 'last'])
  assert.equal(result.copyText, '')
})

test('未成功卡片留在过程，等待和中止不把文字当作最终回答，成功卡片仍可访问', () => {
  for (const view of [chart, offer]) {
    for (const status of ['running', 'unknown', 'error'] as const) {
      const segments = [card('pending', view, { status })]
      const pending = presentAssistantTurn({ ...reply, segments })
      assert.equal(pending.hasOpenProcess, status !== 'error')
      assert.deepEqual(pending.processBlocks, segments)
      assert.deepEqual(pending.visibleBlocks, [])
      assert.equal(pending.answerState, 'empty')
    }
  }
  const turn: AssistantTurn = { ...reply, segments: [card('one'), { kind: 'text', key: 'progress', text: '等待' }] }
  for (const result of [
    presentAssistantTurn(turn, { blocked: true }), presentAssistantTurn(turn, { backgroundActive: true }),
    presentAssistantTurn({ ...turn, followedByReport: true }), presentAssistantTurn({ ...turn, endedWithFailure: true }),
  ]) {
    assert.deepEqual(result.visibleBlocks.map(b => b.key), ['one'])
    assert.deepEqual(result.processBlocks.map(b => b.key), ['progress'])
    assert.equal(result.copyText, '')
    assert.equal(result.answerState, 'empty')
  }
  const interrupted = presentAssistantTurn({ ...turn, interrupted: true })
  assert.equal(interrupted.answerState, 'interrupted')
  assert.deepEqual(interrupted.visibleBlocks.map(b => b.key), ['one'])
  assert.equal(interrupted.copyText, '')
})

test('原生调用从执行中到结果落库只展示一次，阶段文字保持在过程，成功卡片不被并入任务批次', () => {
  const toolViews = [cardView('subagent', 'answer')]
  const entry: ConversationEntry = { id: 1, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'toolUse', content: [
    { type: 'text', text: '检查中' },
    ...['one', 'two'].map(id => ({ type: 'toolCall', id, name: 'subagent', arguments: {} })),
  ] }] }
  const tools = ['one', 'two'].map(callId => ({ callId, toolName: 'subagent', status: 'done' as const }))
  const live = { conversationId: 1, text: '', tools, updatedAt: 1 }
  const results: ConversationEntry[] = tools.map(({ callId, toolName }, i) => ({
    id: i + 2, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolName, toolCallId: callId, content: 'ok' }],
  }))
  const running = buildTimelineItems([entry], { toolViews, working: true }).find(item => item.kind === 'assistant')!
  assert.equal(presentAssistantTurn(running).answerState, 'empty')
  for (const items of [
    buildTimelineItems([entry], { toolViews, live }),
    buildTimelineItems([entry, ...results], { toolViews, live }),
    buildTimelineItems([entry, ...results], { toolViews }),
  ]) {
    const result = presentAssistantTurn(items.find(item => item.kind === 'assistant')!)
    assert.deepEqual(result.processBlocks.map(b => b.key), ['text:0'])
    assert.deepEqual(result.visibleBlocks.map(b => b.key), ['tool:one', 'tool:two'])
    assert.equal(result.copyText, '')
  }
})

test('实时轨迹与落库图文按同一位置拼接，停用插件后仍保留全部工具和文本', () => {
  const content = [
    { type: 'text' as const, text: '开头' }, { type: 'thinking' as const, thinking: '继续核实' },
    { type: 'text' as const, text: '结论' },
  ]
  const trace: ExternalTurnTrace = { turnId: 'ext', taskId: 1, toolSteps: [
    { toolName: 'offer', callId: 'a', status: 'done', afterContentIndex: 0 },
    { toolName: 'chart', callId: 'b', status: 'done', afterContentIndex: 1 },
    { toolName: 'read', callId: 'c', status: 'done', afterContentIndex: 2 },
    { toolName: 'chart', callId: 'd', status: 'done', afterContentIndex: 3 },
  ] }
  const live: ConversationLive = { conversationId: 1, text: '开头结论', updatedAt: 1, tools: [], generation: { taskId: 1, attempt: 1, message: { content } } }
  const entries: ConversationEntry[] = [{ id: 2, kind: 'pi.assistant', model: [{ role: 'assistant', responseId: 'ext', content }] }]
  const toolViews = [chart, offer]
  const externalTraces = { settled: [trace] }
  for (const items of [
    buildTimelineItems([], { live, toolViews, externalTraces: { live: trace } }),
    buildTimelineItems(entries, { toolViews, externalTraces }),
  ]) {
    const turn = items.find(item => item.kind === 'assistant')!
    const result = presentAssistantTurn(turn)
    assert.deepEqual(result.visibleBlocks.map(b => b.kind === 'text' ? b.text : b.kind === 'tool' ? b.tool.callId : b.key), ['开头', 'b', '结论', 'd', 'a'])
    assert.deepEqual(result.processBlocks.map(b => b.kind), ['step-group'])
    assert.equal(result.copyText, '结论')
    assert.equal(result.answerState, turn.live ? 'provisional' : 'complete')
  }
  const disabled = presentAssistantTurn(buildTimelineItems(entries, { externalTraces }).find(item => item.kind === 'assistant')!)
  assert.deepEqual(disabled.processBlocks.flatMap(b => b.kind === 'step-group'
    ? b.steps.map(step => step.kind === 'tool' ? step.tool.callId : step.thinking.text) : [b.key]),
    ['a', 'text:0', 'b', '继续核实', 'c', 'text:1', 'd'])
  assert.deepEqual(disabled.visibleBlocks, [])
})

test('插话和后续输入保持独立条目，卡片只在所属分片内排列', () => {
  const content = [{ type: 'text' as const, text: '插话前' }, { type: 'text' as const, text: '插话后' }]
  const entries: ConversationEntry[] = [
    { id: 1, kind: 'helmx.input', data: { text: '开始', origin: 'human' } },
    { id: 2, kind: 'helmx.input', data: { text: '汇报', origin: 'agent', meta: { renderer: 'report' } } },
  ]
  const trace: ExternalTurnTrace = { turnId: 'split', taskId: 2, steeredInputs: [{ entryId: 2, afterContentIndex: 1 }], toolSteps: [
    { toolName: 'offer', callId: 'before', status: 'done', afterContentIndex: 0 },
    { toolName: 'chart', callId: 'after', status: 'done', afterContentIndex: 2 },
  ] }
  const options = {
    toolViews: [chart, offer],
    timelineRenderers: [{ pluginId: 'demo', spec: { id: 'report', matchMeta: { renderer: 'report' } } }],
  }
  const live: ConversationLive = {
    conversationId: 1, text: '插话前插话后', tools: [], updatedAt: 1, generation: { taskId: 2, attempt: 1, message: { content } },
    queuedInputs: [{ id: 'next', submissionId: 3, text: '下个任务', mode: 'followUp', origin: 'human', createdAt: 1 }],
  }
  const streaming = buildTimelineItems(entries, { ...options, live, externalTraces: { live: trace } })
  const settled = buildTimelineItems([...entries,
    { id: 3, kind: 'pi.assistant', model: [{ role: 'assistant', responseId: 'split', content }] },
    { id: 4, kind: 'helmx.input', data: { id: 'next', text: '下个任务', origin: 'human' } },
  ], { ...options, externalTraces: { settled: [trace] } })
  for (const items of [streaming, settled]) {
    assert.deepEqual(items.map(item => item.kind), ['human', 'assistant', 'plugin-card', 'assistant', 'human'])
    const [before, after] = items.filter(item => item.kind === 'assistant').map(turn => presentAssistantTurn(turn))
    assert.deepEqual(before!.processBlocks.map(b => b.key), ['text:0'])
    assert.deepEqual(before!.visibleBlocks.map(b => b.key), ['tool:before'])
    assert.equal(before!.answerState, 'empty')
    assert.deepEqual(after!.visibleBlocks.map(b => b.key), ['text:0', 'tool:after'])
    assert.equal(after!.copyText, '插话后')
  }
})

test('工具调用后的同条进度和下一条最终回答各自保留，复制只取结论', () => {
  const entries: ConversationEntry[] = [
    { id: 1, kind: 'helmx.input', data: { text: '检查项目', origin: 'human' } },
    { id: 2, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'toolUse', content: [
      { type: 'toolCall', id: 'c', name: 'bash', arguments: {} }, { type: 'text', text: '正在检查' },
    ] }] },
    { id: 3, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'c', toolName: 'bash', content: 'ok' }] },
  ]
  const view = () => presentAssistantTurn(buildTimelineItems(entries).find((item) => item.kind === 'assistant')!)
  assert.equal(view().answerState, 'empty')
  const live = buildTimelineItems(entries.slice(0, 1), { live: {
    conversationId: 1, text: '正在检查', updatedAt: 1, tools: [],
    generation: { taskId: 1, attempt: 1, message: { content: [
      { type: 'toolCall', name: 'bash' }, { type: 'text', text: '正在检查' },
    ] } },
  } }).find((item) => item.kind === 'assistant')!
  assert.equal(presentAssistantTurn(live).answerState, 'empty')
  entries.push({ id: 4, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '通过' }] }] })
  assert.equal(view().copyText, '通过')
  assert.deepEqual(view().processBlocks.map((block) => block.kind === 'text' ? block.text : block.kind), ['step-group', '正在检查'])
})

test('presentAssistantTurn keeps tool-stage text in the process when retry is aborted before any new content', () => {
  const turns = buildTimelineItems([
    { id: 1, kind: 'helmx.input', data: { text: '检查文件', origin: 'human' } },
    { id: 2, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'error', errorMessage: 'Provider finish_reason: error', content: [] }] },
    { id: 3, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'toolUse', content: [
      { type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'a.ts' } },
      { type: 'text', text: '正在检查文件' },
    ] }] },
    { id: 4, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: 'ok' }] },
    { id: 5, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'aborted', content: [] }] },
  ]).filter((item) => item.kind === 'assistant')
  assert.equal(turns.length, 1)
  const turn = turns[0]!
  const view = presentAssistantTurn(turn)
  assert.deepEqual(view.visibleBlocks, [])
  assert.deepEqual(view.processBlocks.map((b) => b.kind), ['failure', 'step-group', 'text'])
  assert.equal(turn.interrupted, undefined)
})

test('groupTurnRenderSegments, touched files & turn execution summary', () => {
  const steps: FoldableStep[] = [
    { kind: 'thinking', thinking: { key: 'th1', text: 'Inspect files' } },
    { kind: 'tool', tool: trace({ key: 'r1', input: { path: 'src/a.ts' } }) },
    { kind: 'tool', tool: trace({ key: 'r2', input: { path: 'src/b.ts' } }) },
    { kind: 'tool', tool: trace({ key: 'r3', input: { path: 'src/c.ts' } }) },
    { kind: 'tool', tool: trace({ key: 'b1', toolName: 'bash', input: { command: 'pnpm test' } }) },
  ]
  // groupTurnRenderSegments
  const mkView = (pluginId: string, id: string, toolNames: string[], exp: string, module = 'index.tsx') =>
    ({ pluginId, spec: { id, toolNames, replaceRow: true, client: { module, export: exp } } })
  const subView: QualifiedToolView = mkView('builtin:workflow', 'subagent-card', ['subagent'], 'SubagentToolView')
  subView.spec.batch = { id: 'tasks', title: 'Subtasks', icon: 'bot' }
  const boardView = mkView('builtin:swarm', 'board', ['swarm_board_read'], 'SwarmToolView', 'conversation.tsx')
  const swarmView: QualifiedToolView = mkView('builtin:swarm', 'dispatch', ['swarm_dispatch_worker'], 'SwarmToolView', 'conversation.tsx')
  swarmView.spec.batch = { id: 'tasks', title: 'Swarm tasks', icon: 'network' }
  const segments: AssistantSegment[] = [
    { kind: 'tool', key: 'tool:step1', tool: trace({ key: 'tool:step1', toolName: 'update_steps', toolView: mkView('builtin:steps', 'steps-tool-row', ['update_steps'], 'StepsToolRow') }) },
    { kind: 'tool', key: 'tool:plan1', tool: trace({ key: 'tool:plan1', toolName: 'plan_propose', toolView: mkView('builtin:plan', 'plan-tool-row', ['plan_propose'], 'PlanToolRow') }) },
    { kind: 'tool', key: 'tool:board1', tool: trace({ key: 'tool:board1', toolName: 'swarm_board_read', toolView: boardView }) },
    { kind: 'tool', key: 'tool:s1', tool: trace({ key: 'tool:s1', toolName: 'subagent', toolView: subView, input: { name: 'Worker A' } }) },
    { kind: 'tool', key: 'tool:s2', tool: trace({ key: 'tool:s2', toolName: 'subagent', toolView: subView, input: { name: 'Worker B' } }) },
    { kind: 'tool', key: 'tool:sw1', tool: trace({ key: 'tool:sw1', toolName: 'swarm_dispatch_worker', toolView: swarmView, input: { memberName: 'reading' } }) },
    { kind: 'tool', key: 'tool:sw2', tool: trace({ key: 'tool:sw2', toolName: 'swarm_dispatch_worker', toolView: swarmView, input: { memberName: 'bench' } }) },
    { kind: 'tool', key: 'tool:ask', tool: trace({ key: 'tool:ask', toolName: 'ask_user', input: { title: 'Confirm?' } }) },
    { kind: 'tool', key: 'tool:s3', tool: trace({ key: 'tool:s3', toolName: 'subagent', toolView: subView, input: { name: 'Worker C' } }) },
    { kind: 'text', key: 'text:1', text: 'Done.' },
  ]

  const blocks = groupTurnRenderSegments(segments)
  assert.deepEqual(blocks.map((b) => b.kind), ['tool', 'tool', 'tool', 'tool-batch', 'tool-batch', 'tool', 'tool', 'text'])
  if (blocks[3]!.kind === 'tool-batch') assert.ok(blocks[3]!.batch.title === 'Subtasks' && blocks[3]!.tools.length === 2 && blocks[3]!.summary.targetsPreview === 'Worker A, Worker B')
  if (blocks[4]!.kind === 'tool-batch') assert.ok(blocks[4]!.batch.title === 'Swarm tasks' && blocks[4]!.tools.length === 2 && blocks[4]!.summary.targetsPreview === '@reading, @bench')

  const activity = recentConversationActivity([{ kind: 'step-group', key: 'g', steps, stepCount: steps.length }], 4)
  assert.equal(activity.count, 4)
  assert.deepEqual(activity.rows.map(row => row.kind === 'tool' && [row.tool.key, row.fileCount]), [['r1', 3], ['b1', undefined]])

  const mixedTargets = summarizeToolCollection([
    trace({ key: 'm1', input: { path: 'src/a.ts' } }),
    trace({ key: 'm2', toolName: 'bash', status: 'error', isError: true, input: { command: 'pnpm test' } }),
    trace({ key: 'm3', input: { path: 'src/b.ts' } }),
    trace({ key: 'm4', input: { path: 'src/c.ts' }, status: 'running' }),
  ])
  assert.ok(mixedTargets.errorCount === 1 && mixedTargets.targetsPreview === 'src/c.ts, src/a.ts, pnpm test (+1)' && !('failedToolNames' in mixedTargets))

  // summarizeTurnTouchedFiles & summarizeTurnExecution
  const files: TurnTouchedFile[] = [
    { conversationId: 1, path: 'a.ts', displayPath: 'a.ts', outsideCwd: false, kind: 'edit', addedLines: 5, removedLines: 2 },
    { conversationId: 1, path: 'b.ts', displayPath: 'b.ts', outsideCwd: false, kind: 'write', lineCount: 20 },
  ]
  assert.deepEqual(summarizeTurnTouchedFiles(files), { fileCount: 2, editCount: 1, writeCount: 1, totalAddedLines: 5, totalRemovedLines: 2, hasDiffStats: true })
  const turn: AssistantTurn = {
    kind: 'assistant', key: 'turn:1', entryIds: [10], live: false,
    segments: [{ kind: 'step-group', key: 'g0', stepCount: 1, steps: [{ kind: 'tool', tool: trace({ key: 't1', status: 'error', isError: true }) }] }, { kind: 'text', key: 'x0', text: 'Final summary' }],
  }
  assert.deepEqual(summarizeTurnExecution(turn), { hasExecutionSteps: true, toolCount: 1, errorCount: 1, runningCount: 0, hasFinalText: true })

  // computeCompactFileLabels & splitFilePathParts
  assert.deepEqual(computeCompactFileLabels([
    'packages/ui/src/primitives/roving-nav.ts',
    'packages/ui/src/index.ts',
    'packages/web/src/index.ts',
    'README.md',
  ]), [
    'roving-nav.ts',
    'ui/src/index.ts',
    'web/src/index.ts',
    'README.md',
  ])
  assert.deepEqual(computeCompactFileLabels([
    'src\\ui\\button.tsx',
    'src\\web\\button.tsx',
  ]), [
    'ui/button.tsx',
    'web/button.tsx',
  ])
  assert.deepEqual(computeCompactFileLabels(['a/same.ts', 'a/same.ts']), ['a/same.ts', 'a/same.ts'])
  assert.deepEqual(splitFilePathParts('packages/ui/src/index.ts'), { fileName: 'index.ts', dirPath: 'packages/ui/src' })
  assert.deepEqual(splitFilePathParts('/root.conf'), { fileName: 'root.conf', dirPath: '/' })
  assert.deepEqual(splitFilePathParts('README.md'), { fileName: 'README.md', dirPath: '' })
})
