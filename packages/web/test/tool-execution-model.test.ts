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
  resolveWorkbenchTabIdBySpecId,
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
})

test('groupTurnRenderSegments：连续 ≥2 个独立 toolView 成批，单个 toolView 与 ask_user 保持独立', () => {
  const subView = {
    pluginId: 'builtin:workflow',
    spec: { id: 'subagent-card', toolNames: ['subagent'], replaceRow: true, client: { module: 'index.tsx', export: 'SubagentToolView' } },
  }
  const segments: AssistantSegment[] = [
    { kind: 'tool', key: 'tool:s1', tool: trace({ key: 'tool:s1', toolName: 'subagent', toolView: subView, input: { name: 'Worker A' } }) },
    { kind: 'tool', key: 'tool:s2', tool: trace({ key: 'tool:s2', toolName: 'subagent', toolView: subView, input: { name: 'Worker B' } }) },
    { kind: 'tool', key: 'tool:ask', tool: trace({ key: 'tool:ask', toolName: 'ask_user', input: { title: 'Confirm?' } }) },
    { kind: 'tool', key: 'tool:s3', tool: trace({ key: 'tool:s3', toolName: 'subagent', toolView: subView, input: { name: 'Worker C' } }) },
    { kind: 'text', key: 'text:1', text: 'Done.' },
  ]
  const blocks = groupTurnRenderSegments(segments)
  assert.equal(blocks.length, 4)
  assert.equal(blocks[0]!.kind, 'tool-batch')
  if (blocks[0]!.kind === 'tool-batch') {
    assert.equal(blocks[0]!.tools.length, 2)
    assert.equal(blocks[0]!.summary.targetsPreview, 'Worker A, Worker B')
  }
  assert.equal(blocks[1]!.kind, 'tool')
  assert.equal(blocks[2]!.kind, 'tool')
  assert.equal(blocks[3]!.kind, 'text')
})

test('describeStepGroup：仅在固定并行派发批次设 hasKnownBatchTotal，开放多轮不伪造总进度', () => {
  // Open-ended turn with thinking + 1 running tool => no fake total denominator
  const openEnded = describeStepGroup(
    [
      { kind: 'thinking', thinking: { key: 'th', text: 'Plan' } },
      { kind: 'tool', tool: trace({ key: 't1', toolName: 'bash', status: 'running', input: { command: 'rg foo' } }) },
    ],
    true,
    enT,
  )
  assert.equal(openEnded.hasKnownBatchTotal, false)
  assert.equal(openEnded.summaryText, 'bash: rg foo')

  // Fixed parallel batch (no thinking, 2 concurrent tools) => honest known denominator
  const t0 = 1_700_000_000_000
  const fixedBatch = describeStepGroup(
    [
      { kind: 'tool', tool: trace({ key: 't1', toolName: 'read', status: 'done', startedAt: t0, durationMs: 50, endedAt: t0 + 50, input: { path: 'a.ts' } }) },
      { kind: 'tool', tool: trace({ key: 't2', toolName: 'read', status: 'running', startedAt: t0, input: { path: 'b.ts' } }) },
    ],
    true,
    enT,
  )
  assert.equal(fixedBatch.hasKnownBatchTotal, true)
  assert.equal(fixedBatch.toolSummary.isParallel, true)
  assert.equal(fixedBatch.summaryText, 'read: b.ts')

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

test('summarizeTurnTouchedFiles & summarizeTurnExecution & resolveWorkbenchTabIdBySpecId', () => {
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

  assert.equal(
    resolveWorkbenchTabIdBySpecId(
      { workbenchPanels: [{ pluginId: 'builtin:changes', spec: { id: 'changes' } }] },
      'changes',
    ),
    'plugin:builtin:changes/changes',
  )
  assert.equal(resolveWorkbenchTabIdBySpecId({ workbenchPanels: [] }, 'changes'), undefined)
})
