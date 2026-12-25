import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { ConversationEntry } from '@helmx/protocol'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { buildTimelineItems, type AssistantSegment, type AssistantTurn, type FoldableStep, type ToolTrace } from '../src/conversation/timeline-model.js'
import {
  describeStepGroup, extractToolTargetLabel, groupTurnRenderSegments, presentAssistantTurn,
  resolveBatchableTaskKind, summarizeToolCollection,
  summarizeTurnExecution, summarizeTurnTouchedFiles,
} from '../src/conversation/tool-execution-model.js'
import { computeCompactFileLabels, splitFilePathParts, type TurnTouchedFile } from '../src/conversation/turn-touched-files.js'

const enT = createWebTranslator('en')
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
  assert.deepEqual(presentAssistantTurn(plain).answerBlocks.map((b) => b.text), ['答案'])

  const mixed: AssistantTurn = {
    kind: 'assistant', key: 'turn:mixed', entryIds: [2], live: false,
    segments: [text('intro', '先检查'), steps('work'), text('answer', '完成结果')],
  }
  const mixedView = presentAssistantTurn(mixed)
  assert.deepEqual(mixedView.processBlocks.map((b) => b.kind), ['text', 'step-group'])
  assert.deepEqual(mixedView.answerBlocks.map((b) => b.text), ['完成结果'])
  assert.equal(mixedView.answerState, 'complete')

  const failure: AssistantSegment = { kind: 'failure', key: 'failure:3', attempts: [{ key: 'attempt:3', message: 'Provider finish_reason: error' }] }
  const failed: AssistantTurn = {
    kind: 'assistant', key: 'turn:failed', entryIds: [3], live: false,
    segments: [text('partial', '半截输出'), failure],
  }
  const failedView = presentAssistantTurn(failed)
  assert.deepEqual(failedView.processBlocks.map((b) => b.kind), ['text', 'failure'])
  assert.deepEqual(failedView.answerBlocks, [])

  const recovered: AssistantTurn = { ...mixed, segments: [failure, ...mixed.segments] }
  const recoveredView = presentAssistantTurn(recovered)
  assert.deepEqual(recoveredView.processBlocks.map((b) => b.kind), ['failure', 'text', 'step-group'])
  assert.deepEqual(recoveredView.answerBlocks.map((b) => b.text), ['完成结果'])
  assert.equal(recoveredView.answerState, 'complete')
  assert.equal(presentAssistantTurn({ ...recovered, live: true }).answerState, 'provisional')

  assert.equal(presentAssistantTurn({ ...mixed, interrupted: true }).answerState, 'interrupted')
  assert.deepEqual(presentAssistantTurn({ ...mixed, isFinalChunk: false }).answerBlocks, [])
  assert.deepEqual(presentAssistantTurn({ ...mixed, live: true, segments: [text('intro', '阶段'), steps('running', 'running'), text('live', '暂定')] }).answerBlocks, [])
  assert.deepEqual(presentAssistantTurn(mixed, { blocked: true }).answerBlocks, [])
})

test('只有成功的回答卡片独立展示，保留正文顺序、阶段文字和未完成回合边界', () => {
  const view = { pluginId: 'example', spec: { id: 'offer', toolNames: ['offer'], placement: 'answer' as const, replaceRow: true, client: { module: 'index.tsx', export: 'Card' } } }
  const card = (key: string, overrides: Partial<ToolTrace> = {}): AssistantSegment => ({
    kind: 'tool', key, tool: trace({ key, toolName: 'offer', toolView: view, ...overrides }),
  })
  const turn: AssistantTurn = { kind: 'assistant', key: 'reply', entryIds: [2], live: false, segments: [
    { kind: 'text', key: 'progress', text: '准备中', interim: true },
    card('failed', { status: 'error' }), card('invalid', { isError: true }), card('plain', { toolView: undefined }),
    { kind: 'text', key: 'first', text: '第一段' }, card('one'), { kind: 'text', key: 'last', text: '第二段' }, card('two'),
  ] }
  const result = presentAssistantTurn(turn)
  assert.deepEqual(result.processBlocks.map(b => b.key), ['progress', 'failed', 'invalid', 'plain'])
  assert.deepEqual(result.answerBlocks.map(b => b.text), ['第一段', '第二段'])
  assert.deepEqual(result.attachments.map(b => b.key), ['one', 'two'])
  assert.equal(result.answerState, 'complete')
  const only = presentAssistantTurn({ ...turn, segments: [turn.segments[0]!, card('one')] })
  assert.equal(only.answerState, 'complete')
  assert.deepEqual(only.answerBlocks, [])
  assert.deepEqual(only.processBlocks.map(b => b.key), ['progress'])
  for (const status of ['running', 'unknown'] as const) {
    const pending = presentAssistantTurn({ ...turn, segments: [card('pending', { status })] })
    assert.ok(pending.hasOpenProcess && pending.hasProcess && !pending.attachments.length)
  }
  assert.equal(presentAssistantTurn(turn, { blocked: true }).answerState, 'empty')
  assert.equal(presentAssistantTurn({ ...turn, interrupted: true }).answerState, 'interrupted')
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
  assert.deepEqual(view().answerBlocks.map((block) => block.text), ['通过'])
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
  assert.deepEqual(view.answerBlocks, [])
  assert.deepEqual(view.processBlocks.map((b) => b.kind), ['failure', 'step-group', 'text'])
  assert.equal(turn.interrupted, undefined)
})

test('groupTurnRenderSegments, describeStepGroup, touched files & turn execution summary', () => {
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
  const subView = mkView('builtin:workflow', 'subagent-card', ['subagent'], 'SubagentToolView')
  const swarmView = mkView('builtin:swarm', 'swarm-tool-trace', ['swarm_board_read', 'swarm_dispatch_worker'], 'SwarmToolView', 'conversation.tsx')
  const segments: AssistantSegment[] = [
    { kind: 'tool', key: 'tool:step1', tool: trace({ key: 'tool:step1', toolName: 'update_steps', toolView: mkView('builtin:steps', 'steps-tool-row', ['update_steps'], 'StepsToolRow') }) },
    { kind: 'tool', key: 'tool:plan1', tool: trace({ key: 'tool:plan1', toolName: 'plan_propose', toolView: mkView('builtin:plan', 'plan-tool-row', ['plan_propose'], 'PlanToolRow') }) },
    { kind: 'tool', key: 'tool:board1', tool: trace({ key: 'tool:board1', toolName: 'swarm_board_read', toolView: swarmView }) },
    { kind: 'tool', key: 'tool:s1', tool: trace({ key: 'tool:s1', toolName: 'subagent', toolView: subView, input: { name: 'Worker A' } }) },
    { kind: 'tool', key: 'tool:s2', tool: trace({ key: 'tool:s2', toolName: 'subagent', toolView: subView, input: { name: 'Worker B' } }) },
    { kind: 'tool', key: 'tool:sw1', tool: trace({ key: 'tool:sw1', toolName: 'swarm_dispatch_worker', toolView: swarmView, input: { name: 'reading' } }) },
    { kind: 'tool', key: 'tool:sw2', tool: trace({ key: 'tool:sw2', toolName: 'swarm_dispatch_worker', toolView: swarmView, input: { name: 'bench' } }) },
    { kind: 'tool', key: 'tool:ask', tool: trace({ key: 'tool:ask', toolName: 'ask_user', input: { title: 'Confirm?' } }) },
    { kind: 'tool', key: 'tool:s3', tool: trace({ key: 'tool:s3', toolName: 'subagent', toolView: subView, input: { name: 'Worker C' } }) },
    { kind: 'text', key: 'text:1', text: 'Done.' },
  ]
  assert.equal(resolveBatchableTaskKind((segments[0] as Extract<AssistantSegment, { kind: 'tool' }>).tool), undefined)
  assert.equal(resolveBatchableTaskKind((segments[2] as Extract<AssistantSegment, { kind: 'tool' }>).tool), undefined)
  assert.equal(resolveBatchableTaskKind((segments[3] as Extract<AssistantSegment, { kind: 'tool' }>).tool), 'subagent')
  assert.equal(resolveBatchableTaskKind((segments[5] as Extract<AssistantSegment, { kind: 'tool' }>).tool), 'swarm-dispatch')

  const { blocks } = groupTurnRenderSegments(segments)
  assert.deepEqual(blocks.map((b) => b.kind), ['tool', 'tool', 'tool', 'tool-batch', 'tool-batch', 'tool', 'tool', 'text'])
  if (blocks[3]!.kind === 'tool-batch') assert.ok(blocks[3]!.batchKind === 'subagent' && blocks[3]!.tools.length === 2 && blocks[3]!.summary.targetsPreview === 'Worker A, Worker B')
  if (blocks[4]!.kind === 'tool-batch') assert.ok(blocks[4]!.batchKind === 'swarm-dispatch' && blocks[4]!.tools.length === 2 && blocks[4]!.summary.targetsPreview === '@reading, @bench')

  const described = describeStepGroup(steps, enT)
  assert.equal(described.title, 'Thinking and steps · 5')
  assert.equal(described.stepSummary.stepCount, steps.length)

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
