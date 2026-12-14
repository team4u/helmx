/**
 * Pure execution organization & summary model tests (`tool-execution-model.ts`).
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createWebTranslator } from '../src/i18n/catalog.js'
import type { AssistantSegment, AssistantTurn, FoldableStep, ToolTrace } from '../src/conversation/timeline-model.js'
import {
  buildStepGroupNodes,
  describeStepGroup,
  extractToolTargetLabel,
  groupTurnRenderSegments,
  resolveBatchableTaskKind,
  shouldFlattenSingleToolRun,
  summarizeToolCollection,
  summarizeTurnExecution,
  summarizeTurnTouchedFiles,
} from '../src/conversation/tool-execution-model.js'
import type { TurnTouchedFile } from '../src/conversation/turn-touched-files.js'

const enT = createWebTranslator('en')

function trace(overrides: Partial<ToolTrace> = {}): ToolTrace {
  return { key: 't', toolName: 'read', status: 'done', isError: false, ...overrides }
}

function validEditMeta(added: number, removed: number): Record<string, unknown> {
  const rows = [
    ...Array.from({ length: added }, (_, i) => ({ kind: 'add', newLine: i + 1, text: `+${i}` })),
    ...Array.from({ length: removed }, (_, i) => ({ kind: 'remove', oldLine: i + 1, text: `-${i}` })),
  ]
  return {
    path: '/repo/src/a.ts',
    nodeId: 'local',
    replaced: true,
    diff: { rows, addedLines: added, removedLines: removed, firstChangedLine: 1, truncated: false },
  }
}

test('extractToolTargetLabel：按真实工具语义提取目标，缺省不编造', () => {
  assert.equal(
    extractToolTargetLabel(trace({ toolName: 'read', input: { path: '/repo/packages/web/src/App.tsx' } })),
    '…/src/App.tsx',
  )
  assert.equal(
    extractToolTargetLabel(
      trace({
        toolName: 'subagent',
        input: { agentType: 'code', prompt: 'Audit auth flow' },
        presentationMeta: { name: 'Auth Audit' },
      }),
    ),
    'Auth Audit',
  )
  assert.equal(
    extractToolTargetLabel(trace({ toolName: 'swarm_dispatch_worker', input: { memberName: 'reading' } })),
    '@reading',
  )
  assert.equal(extractToolTargetLabel(trace({ toolName: 'bash', input: {} })), '')
  // 长命令不在模型层硬截断（留给 TimelineRow 单行 CSS 省略按实际可用宽度铺满），多行仅取首行
  const longCmd = 'cd /root/code/helm && git rev-parse main && git merge-base main helmx/spawn-8f501a4e'
  assert.equal(
    extractToolTargetLabel(trace({ toolName: 'bash', input: { command: `${longCmd}\necho second line` } })),
    longCmd,
  )
})

test('summarizeToolCollection：仅依真实并发/重叠事实标并行，顺序调用不误标并行', () => {
  // 1. Overlapping wall-clock intervals => genuinely parallel
  const t0 = 1_700_000_000_000
  const parallel = summarizeToolCollection([
    trace({ key: '1', toolName: 'read', durationMs: 200, endedAt: t0 + 200 }),
    trace({ key: '2', toolName: 'read', durationMs: 200, endedAt: t0 + 250 }),
  ])
  assert.equal(parallel.isParallel, true)
  assert.equal(parallel.cumulativeDurationMs, 400)
  assert.equal(parallel.wallDurationMs, 250)
  assert.equal(parallel.doneCount, 2)

  // 2. Strictly sequential intervals => NOT parallel
  const sequential = summarizeToolCollection([
    trace({ key: '1', toolName: 'read', startedAt: t0, durationMs: 200, endedAt: t0 + 200 }),
    trace({ key: '2', toolName: 'read', startedAt: t0 + 200, durationMs: 150, endedAt: t0 + 350 }),
  ])
  assert.equal(sequential.isParallel, false)
  assert.equal(sequential.cumulativeDurationMs, 350)
  assert.equal(sequential.wallDurationMs, 350)

  // 2b. Sequential tools sharing startedAt in one assistant message with missing or 0ms duration => NOT parallel
  const sameStartNoDuration = summarizeToolCollection([
    trace({ key: '1', toolName: 'read', startedAt: t0, input: { path: 'a.ts' } }),
    trace({ key: '2', toolName: 'read', startedAt: t0, durationMs: 0, endedAt: t0, input: { path: 'b.ts' } }),
  ])
  assert.equal(sameStartNoDuration.isParallel, false)

  // 2c. Non-empty sensitive keys are omitted from folded summary labels
  assert.equal(
    extractToolTargetLabel(trace({ toolName: 'http_call', input: { token: 'sk-live-secret', endpoint: '/v1/ping' } })),
    'endpoint=/v1/ping',
  )
  assert.equal(
    extractToolTargetLabel(trace({ toolName: 'http_call', input: { apiKey: 'secret-key', password: 'pw' } })),
    '',
  )

  // 3. 2+ running tools concurrently => parallel
  const concurrentRunning = summarizeToolCollection([
    trace({ key: '1', toolName: 'bash', status: 'running', input: { command: 'pnpm test' } }),
    trace({ key: '2', toolName: 'read', status: 'running', input: { path: 'src/a.ts' } }),
  ])
  assert.equal(concurrentRunning.isParallel, true)
  assert.equal(concurrentRunning.runningCount, 2)
  assert.equal(concurrentRunning.wallDurationMs, undefined)

  // 4. Verified edit diff stats aggregation
  const editStats = summarizeToolCollection([
    trace({ key: 'e1', toolName: 'edit', presentationMeta: validEditMeta(4, 1) }),
    trace({ key: 'e2', toolName: 'edit', status: 'error', isError: true, presentationMeta: validEditMeta(99, 99) }),
  ])
  assert.equal(editStats.diffAddedLines, 4)
  assert.equal(editStats.diffRemovedLines, 1)
  assert.equal(editStats.errorCount, 1)
})

test('buildStepGroupNodes：连续同名工具折叠为 tool-run，思考与异名工具保持顺序，单组防双层嵌套', () => {
  const steps: FoldableStep[] = [
    { kind: 'thinking', thinking: { key: 'th1', text: 'Inspect files' } },
    { kind: 'tool', tool: trace({ key: 'r1', toolName: 'read', input: { path: 'src/a.ts' } }) },
    { kind: 'tool', tool: trace({ key: 'r2', toolName: 'read', input: { path: 'src/b.ts' } }) },
    { kind: 'tool', tool: trace({ key: 'r3', toolName: 'read', input: { path: 'src/c.ts' } }) },
    { kind: 'tool', tool: trace({ key: 'b1', toolName: 'bash', input: { command: 'pnpm test' } }) },
  ]
  const nodes = buildStepGroupNodes(steps)
  assert.equal(nodes.length, 3)
  assert.equal(nodes[0]!.kind, 'thinking')
  assert.equal(nodes[1]!.kind, 'tool-run')
  if (nodes[1]!.kind === 'tool-run') {
    assert.equal(nodes[1]!.toolName, 'read')
    assert.equal(nodes[1]!.tools.length, 3)
    assert.equal(nodes[1]!.summary.targetsPreview, 'src/a.ts, src/b.ts, src/c.ts')
  }
  assert.equal(nodes[2]!.kind, 'tool')
  assert.equal(shouldFlattenSingleToolRun(nodes), false)

  // Single repeated run without thinking flattens cleanly
  const onlyReads = buildStepGroupNodes([
    { kind: 'tool', tool: trace({ key: 'r1', toolName: 'read', input: { path: 'a.ts' } }) },
    { kind: 'tool', tool: trace({ key: 'r2', toolName: 'read', input: { path: 'b.ts' } }) },
  ])
  assert.equal(onlyReads.length, 1)
  assert.equal(onlyReads[0]!.kind, 'tool-run')
  assert.equal(shouldFlattenSingleToolRun(onlyReads), true)

  // Consecutive long bash commands sharing a common prefix keep full single-line text without 32-char clipping or false dedup
  const cmd1 = 'cd /root/code/helm && git rev-parse main && git merge-base main helmx/spawn-8f501a4e'
  const cmd2 = 'cd /root/code/helm && git rev-parse HEAD && git log --oneline --stat ef9648eab..main'
  const bashNodes = buildStepGroupNodes([
    { kind: 'thinking', thinking: { key: 'th-bash', text: 'Check branches' } },
    { kind: 'tool', tool: trace({ key: 'b1', toolName: 'bash', input: { command: cmd1 } }) },
    { kind: 'tool', tool: trace({ key: 'b2', toolName: 'bash', input: { command: cmd2 } }) },
  ])
  assert.equal(bashNodes.length, 2)
  assert.equal(bashNodes[1]!.kind, 'tool-run')
  if (bashNodes[1]!.kind === 'tool-run') {
    assert.equal(bashNodes[1]!.summary.targetsPreview, `${cmd1}, ${cmd2}`)
  }
})

test('groupTurnRenderSegments：仅真实子任务/协作派发成批且异类不混批，非派发 toolView 卡保持独立', () => {
  const subView = {
    pluginId: 'builtin:workflow',
    spec: { id: 'subagent-card', toolNames: ['subagent'], replaceRow: true, client: { module: 'index.tsx', export: 'SubagentToolView' } },
  }
  const stepsView = {
    pluginId: 'builtin:steps',
    spec: { id: 'steps-tool-row', toolNames: ['update_steps'], replaceRow: true, client: { module: 'index.tsx', export: 'StepsToolRow' } },
  }
  const planView = {
    pluginId: 'builtin:plan',
    spec: { id: 'plan-tool-row', toolNames: ['plan_propose'], replaceRow: true, client: { module: 'index.tsx', export: 'PlanToolRow' } },
  }
  const swarmBoardView = {
    pluginId: 'builtin:swarm',
    spec: { id: 'swarm-tool-trace', toolNames: ['swarm_board_read', 'swarm_dispatch_worker'], replaceRow: true, client: { module: 'conversation.tsx', export: 'SwarmToolView' } },
  }
  const segments: AssistantSegment[] = [
    { kind: 'tool', key: 'tool:step1', tool: trace({ key: 'tool:step1', toolName: 'update_steps', toolView: stepsView }) },
    { kind: 'tool', key: 'tool:plan1', tool: trace({ key: 'tool:plan1', toolName: 'plan_propose', toolView: planView }) },
    { kind: 'tool', key: 'tool:board1', tool: trace({ key: 'tool:board1', toolName: 'swarm_board_read', toolView: swarmBoardView }) },
    { kind: 'tool', key: 'tool:s1', tool: trace({ key: 'tool:s1', toolName: 'subagent', toolView: subView, input: { name: 'Worker A' } }) },
    { kind: 'tool', key: 'tool:s2', tool: trace({ key: 'tool:s2', toolName: 'subagent', toolView: subView, input: { name: 'Worker B' } }) },
    { kind: 'tool', key: 'tool:sw1', tool: trace({ key: 'tool:sw1', toolName: 'swarm_dispatch_worker', toolView: swarmBoardView, input: { name: 'reading' } }) },
    { kind: 'tool', key: 'tool:sw2', tool: trace({ key: 'tool:sw2', toolName: 'swarm_dispatch_worker', toolView: swarmBoardView, input: { name: 'bench' } }) },
    { kind: 'tool', key: 'tool:ask', tool: trace({ key: 'tool:ask', toolName: 'ask_user', input: { title: 'Confirm?' } }) },
    { kind: 'tool', key: 'tool:s3', tool: trace({ key: 'tool:s3', toolName: 'subagent', toolView: subView, input: { name: 'Worker C' } }) },
    { kind: 'text', key: 'text:1', text: 'Done.' },
  ]
  assert.equal(resolveBatchableTaskKind(segments[0]!.kind === 'tool' ? segments[0]!.tool : trace()), undefined)
  assert.equal(resolveBatchableTaskKind(segments[2]!.kind === 'tool' ? segments[2]!.tool : trace()), undefined)
  assert.equal(resolveBatchableTaskKind(segments[3]!.kind === 'tool' ? segments[3]!.tool : trace()), 'subagent')
  assert.equal(resolveBatchableTaskKind(segments[5]!.kind === 'tool' ? segments[5]!.tool : trace()), 'swarm-dispatch')

  const blocks = groupTurnRenderSegments(segments)
  assert.equal(blocks.length, 8)
  // update_steps / plan_propose / swarm_board_read stay standalone
  assert.equal(blocks[0]!.kind, 'tool')
  assert.equal(blocks[1]!.kind, 'tool')
  assert.equal(blocks[2]!.kind, 'tool')
  // 2 subagents batch together; 2 swarm_dispatch_worker batch separately without mixing
  assert.equal(blocks[3]!.kind, 'tool-batch')
  if (blocks[3]!.kind === 'tool-batch') {
    assert.equal(blocks[3]!.batchKind, 'subagent')
    assert.equal(blocks[3]!.tools.length, 2)
    assert.equal(blocks[3]!.summary.targetsPreview, 'Worker A, Worker B')
  }
  assert.equal(blocks[4]!.kind, 'tool-batch')
  if (blocks[4]!.kind === 'tool-batch') {
    assert.equal(blocks[4]!.batchKind, 'swarm-dispatch')
    assert.equal(blocks[4]!.tools.length, 2)
    assert.equal(blocks[4]!.summary.targetsPreview, '@reading, @bench')
  }
  assert.equal(blocks[5]!.kind, 'tool')
  assert.equal(blocks[6]!.kind, 'tool')
  assert.equal(blocks[7]!.kind, 'text')
})

test('describeStepGroup：开放多轮、固定并行批次与失败摘要的 summaryText 与 isParallel 判定', () => {
  // Open-ended turn with thinking + 1 running tool => summaryText reports active tool
  const openEnded = describeStepGroup(
    [
      { kind: 'thinking', thinking: { key: 'th', text: 'Plan' } },
      { kind: 'tool', tool: trace({ key: 't1', toolName: 'bash', status: 'running', input: { command: 'rg foo' } }) },
    ],
    true,
    enT,
  )
  assert.equal(openEnded.toolSummary.isParallel, false)
  assert.equal(openEnded.summaryText, 'bash: rg foo')

  // Fixed parallel batch (no thinking, evidenced overlapping/concurrent tools) => isParallel true
  const t0 = 1_700_000_000_000
  const fixedBatch = describeStepGroup(
    [
      { kind: 'tool', tool: trace({ key: 't1', toolName: 'read', status: 'done', startedAt: t0, durationMs: 50, endedAt: t0 + 50, input: { path: 'a.ts' } }) },
      { kind: 'tool', tool: trace({ key: 't2', toolName: 'read', status: 'done', startedAt: t0, durationMs: 60, endedAt: t0 + 60, input: { path: 'b.ts' } }) },
      { kind: 'tool', tool: trace({ key: 't3', toolName: 'read', status: 'running', startedAt: t0, input: { path: 'c.ts' } }) },
    ],
    true,
    enT,
  )
  assert.equal(fixedBatch.toolSummary.isParallel, true)
  assert.equal(fixedBatch.summaryText, 'read: c.ts')

  // Multiple concurrently running tools: summary lists the running breakdown without any parallel prefix
  const multiRunning = describeStepGroup(
    [
      { kind: 'tool', tool: trace({ key: 't1', toolName: 'read', status: 'running', startedAt: t0, input: { path: 'a.ts' } }) },
      { kind: 'tool', tool: trace({ key: 't2', toolName: 'read', status: 'running', startedAt: t0, input: { path: 'b.ts' } }) },
      { kind: 'tool', tool: trace({ key: 't3', toolName: 'bash', status: 'running', startedAt: t0, input: { command: 'ls' } }) },
    ],
    true,
    enT,
  )
  assert.equal(multiRunning.toolSummary.isParallel, true)
  assert.equal(multiRunning.summaryText, 'read ×2 · bash')

  // Settled failure highlights failed tool name in summary
  const settledErr = describeStepGroup(
    [
      { kind: 'tool', tool: trace({ key: 't1', toolName: 'read', status: 'done', durationMs: 10 }) },
      { kind: 'tool', tool: trace({ key: 't2', toolName: 'bash', status: 'error', isError: true, durationMs: 20 }) },
    ],
    false,
    enT,
  )
  assert.equal(settledErr.summaryText, 'bash failed · read · bash')
})

test('summarizeTurnTouchedFiles & summarizeTurnExecution', () => {
  const files: TurnTouchedFile[] = [
    { conversationId: 1, path: 'a.ts', displayPath: 'a.ts', outsideCwd: false, kind: 'edit', addedLines: 5, removedLines: 2 },
    { conversationId: 1, path: 'b.ts', displayPath: 'b.ts', outsideCwd: false, kind: 'write', lineCount: 20 },
  ]
  const agg = summarizeTurnTouchedFiles(files)
  assert.deepEqual(agg, {
    fileCount: 2,
    editCount: 1,
    writeCount: 1,
    totalAddedLines: 5,
    totalRemovedLines: 2,
    hasDiffStats: true,
  })

  const turn: AssistantTurn = {
    kind: 'assistant',
    key: 'turn:1',
    entryIds: ['10'],
    live: false,
    segments: [
      { kind: 'step-group', key: 'g0', stepCount: 1, steps: [{ kind: 'tool', tool: trace({ key: 't1', status: 'error', isError: true }) }] },
      { kind: 'text', key: 'x0', text: 'Final summary' },
    ],
  }
  assert.deepEqual(summarizeTurnExecution(turn), {
    hasExecutionSteps: true,
    toolCount: 1,
    errorCount: 1,
    runningCount: 0,
    hasFinalText: true,
  })
})
