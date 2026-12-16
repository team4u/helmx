import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createWebTranslator } from '../src/i18n/catalog.js'
import type { AssistantSegment, AssistantTurn, FoldableStep, ToolTrace } from '../src/conversation/timeline-model.js'
import {
  buildStepGroupNodes, describeStepGroup, extractToolTargetLabel, groupTurnRenderSegments,
  resolveBatchableTaskKind, shouldFlattenSingleToolRun, summarizeToolCollection,
  summarizeTurnExecution, summarizeTurnTouchedFiles,
} from '../src/conversation/tool-execution-model.js'
import type { TurnTouchedFile } from '../src/conversation/turn-touched-files.js'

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

test('buildStepGroupNodes, groupTurnRenderSegments, describeStepGroup, touched files & turn execution summary', () => {
  const steps: FoldableStep[] = [
    { kind: 'thinking', thinking: { key: 'th1', text: 'Inspect files' } },
    { kind: 'tool', tool: trace({ key: 'r1', input: { path: 'src/a.ts' } }) },
    { kind: 'tool', tool: trace({ key: 'r2', input: { path: 'src/b.ts' } }) },
    { kind: 'tool', tool: trace({ key: 'r3', input: { path: 'src/c.ts' } }) },
    { kind: 'tool', tool: trace({ key: 'b1', toolName: 'bash', input: { command: 'pnpm test' } }) },
  ]
  const nodes = buildStepGroupNodes(steps)
  assert.ok(nodes.length === 3 && nodes[0]!.kind === 'thinking' && nodes[1]!.kind === 'tool-run' && nodes[2]!.kind === 'tool' && !shouldFlattenSingleToolRun(nodes))
  if (nodes[1]!.kind === 'tool-run') assert.ok(nodes[1]!.toolName === 'read' && nodes[1]!.tools.length === 3 && nodes[1]!.summary.targetsPreview === 'src/a.ts, src/b.ts, src/c.ts')

  const onlyReads = buildStepGroupNodes([{ kind: 'tool', tool: trace({ key: 'r1', input: { path: 'a.ts' } }) }, { kind: 'tool', tool: trace({ key: 'r2', input: { path: 'b.ts' } }) }])
  assert.ok(onlyReads.length === 1 && onlyReads[0]!.kind === 'tool-run' && shouldFlattenSingleToolRun(onlyReads))

  const cmd1 = 'cd /root/code/helm && git rev-parse main && git merge-base main helmx/spawn-8f501a4e'
  const cmd2 = 'cd /root/code/helm && git rev-parse HEAD && git log --oneline --stat ef9648eab..main'
  const bashNodes = buildStepGroupNodes([
    { kind: 'thinking', thinking: { key: 'th-bash', text: 'Check branches' } },
    { kind: 'tool', tool: trace({ key: 'b1', toolName: 'bash', input: { command: cmd1 } }) },
    { kind: 'tool', tool: trace({ key: 'b2', toolName: 'bash', input: { command: cmd2 } }) },
  ])
  assert.ok(bashNodes.length === 2 && bashNodes[1]!.kind === 'tool-run' && bashNodes[1]!.summary.targetsPreview === `${cmd1}, ${cmd2}`)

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

  const blocks = groupTurnRenderSegments(segments)
  assert.deepEqual(blocks.map((b) => b.kind), ['tool', 'tool', 'tool', 'tool-batch', 'tool-batch', 'tool', 'tool', 'text'])
  if (blocks[3]!.kind === 'tool-batch') assert.ok(blocks[3]!.batchKind === 'subagent' && blocks[3]!.tools.length === 2 && blocks[3]!.summary.targetsPreview === 'Worker A, Worker B')
  if (blocks[4]!.kind === 'tool-batch') assert.ok(blocks[4]!.batchKind === 'swarm-dispatch' && blocks[4]!.tools.length === 2 && blocks[4]!.summary.targetsPreview === '@reading, @bench')

  // describeStepGroup
  const t0 = 1_700_000_000_000
  const openEnded = describeStepGroup([{ kind: 'thinking', thinking: { key: 'th', text: 'Plan' } }, { kind: 'tool', tool: trace({ key: 't1', toolName: 'bash', status: 'running', input: { command: 'rg foo' } }) }], true, enT)
  assert.ok(!openEnded.toolSummary.isParallel && openEnded.summaryText === 'bash: rg foo')

  const fixedBatch = describeStepGroup([
    { kind: 'tool', tool: trace({ key: 't1', startedAt: t0, durationMs: 50, endedAt: t0 + 50, input: { path: 'a.ts' } }) },
    { kind: 'tool', tool: trace({ key: 't2', startedAt: t0, durationMs: 60, endedAt: t0 + 60, input: { path: 'b.ts' } }) },
    { kind: 'tool', tool: trace({ key: 't3', status: 'running', startedAt: t0, input: { path: 'c.ts' } }) },
  ], true, enT)
  assert.ok(fixedBatch.toolSummary.isParallel && fixedBatch.summaryText === 'read: c.ts')

  const multiRun = describeStepGroup([
    { kind: 'tool', tool: trace({ key: 't1', status: 'running', startedAt: t0, input: { path: 'a.ts' } }) },
    { kind: 'tool', tool: trace({ key: 't2', status: 'running', startedAt: t0, input: { path: 'b.ts' } }) },
    { kind: 'tool', tool: trace({ key: 't3', toolName: 'bash', status: 'running', startedAt: t0, input: { command: 'ls' } }) },
  ], true, enT)
  assert.ok(multiRun.toolSummary.isParallel && multiRun.summaryText === 'read ×2 · bash')

  const settledErr = describeStepGroup([
    { kind: 'tool', tool: trace({ key: 't1', durationMs: 10 }) },
    { kind: 'tool', tool: trace({ key: 't2', toolName: 'bash', status: 'error', isError: true, durationMs: 20 }) },
  ], false, enT)
  // 失败不向上传播：摘要只是中性工具清单，不点名失败工具、不带错误计数
  assert.equal(settledErr.summaryText, 'read · bash')
  const mixedTargets = summarizeToolCollection([
    trace({ key: 'm1', input: { path: 'src/a.ts' } }),
    trace({ key: 'm2', toolName: 'bash', status: 'error', isError: true, input: { command: 'pnpm test' } }),
    trace({ key: 'm3', input: { path: 'src/b.ts' } }),
    trace({ key: 'm4', input: { path: 'src/c.ts' }, status: 'running' }),
  ])
  assert.ok(mixedTargets.errorCount === 1 && mixedTargets.targetsPreview === 'src/c.ts, src/a.ts, pnpm test (+1)' && !('failedToolNames' in mixedTargets))
  const sameToolErr = describeStepGroup([
    { kind: 'tool', tool: trace({ key: 's1', input: { path: 'src/a.ts' } }) },
    { kind: 'tool', tool: trace({ key: 's2', status: 'error', isError: true, input: { path: 'src/b.ts' } }) },
  ], false, enT)
  assert.equal(sameToolErr.summaryText, 'read ×2 · src/a.ts, src/b.ts')

  // summarizeTurnTouchedFiles & summarizeTurnExecution
  const files: TurnTouchedFile[] = [
    { conversationId: 1, path: 'a.ts', displayPath: 'a.ts', outsideCwd: false, kind: 'edit', addedLines: 5, removedLines: 2 },
    { conversationId: 1, path: 'b.ts', displayPath: 'b.ts', outsideCwd: false, kind: 'write', lineCount: 20 },
  ]
  assert.deepEqual(summarizeTurnTouchedFiles(files), { fileCount: 2, editCount: 1, writeCount: 1, totalAddedLines: 5, totalRemovedLines: 2, hasDiffStats: true })
  const turn: AssistantTurn = {
    kind: 'assistant', key: 'turn:1', entryIds: ['10'], live: false,
    segments: [{ kind: 'step-group', key: 'g0', stepCount: 1, steps: [{ kind: 'tool', tool: trace({ key: 't1', status: 'error', isError: true }) }] }, { kind: 'text', key: 'x0', text: 'Final summary' }],
  }
  assert.deepEqual(summarizeTurnExecution(turn), { hasExecutionSteps: true, toolCount: 1, errorCount: 1, runningCount: 0, hasFinalText: true })
})
