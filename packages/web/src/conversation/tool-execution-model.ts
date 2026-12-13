/**
 * Pure execution organization & summary model (plain .ts, zero React/DOM deps).
 *
 * Transforms raw `FoldableStep[]` and `AssistantSegment[]` into structured
 * Default-Summary -> Steps & Navigation -> Raw-Details structures strictly from
 * observed execution facts (never fabricating durations, totals, or statuses).
 */
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { checkEditToolResult } from './edit-diff-model.js'
import { isStringRecord, toolSummaryText, unionDurationMs } from './timeline-helpers.js'
import type { AssistantSegment, AssistantTurn, FoldableStep, ThinkingTrace, ToolTrace } from './timeline-types.js'
import { summarizeStepGroup, type StepGroupSummary } from './tool-body-model.js'
import { formatCompactFilePath, type TurnTouchedFile } from './turn-touched-files.js'

const MAX_ITEM_TARGET_CHARS = 32
const MAX_TARGETS_PREVIEW_ITEMS = 3

function nonEmptyTrimmed(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed !== '' ? trimmed : undefined
}

function clampSingleLine(text: string, maxChars = MAX_ITEM_TARGET_CHARS): string {
  const line = text.split(/\r?\n/, 1)[0]?.trim() ?? ''
  if (line.length <= maxChars) return line
  return `${line.slice(0, maxChars - 1)}…`
}

/** Extract a factual, concise target label for one tool trace (path, subtask name, member, or command summary). */
export function extractToolTargetLabel(tool: ToolTrace): string {
  const input = isStringRecord(tool.input) ? tool.input : undefined
  const meta = isStringRecord(tool.presentationMeta) ? tool.presentationMeta : undefined

  if (tool.toolName === 'read' || tool.toolName === 'edit' || tool.toolName === 'write') {
    const rawPath = nonEmptyTrimmed(meta?.['path']) ?? nonEmptyTrimmed(input?.['path']) ?? nonEmptyTrimmed(input?.['file_path'])
    if (rawPath !== undefined) return formatCompactFilePath(rawPath)
  }

  if (tool.toolName === 'subagent') {
    const name =
      nonEmptyTrimmed(meta?.['label']) ??
      nonEmptyTrimmed(meta?.['name']) ??
      nonEmptyTrimmed(input?.['name']) ??
      nonEmptyTrimmed(input?.['label']) ??
      nonEmptyTrimmed(input?.['agentType'])
    if (name !== undefined) return clampSingleLine(name)
  }

  if (tool.toolName === 'SubagentWorkflow') {
    const name = nonEmptyTrimmed(meta?.['name']) ?? nonEmptyTrimmed(input?.['name']) ?? nonEmptyTrimmed(input?.['workflow'])
    if (name !== undefined) return clampSingleLine(name)
  }

  if (tool.toolName.startsWith('swarm_')) {
    const member = nonEmptyTrimmed(meta?.['memberName']) ?? nonEmptyTrimmed(input?.['memberName']) ?? nonEmptyTrimmed(input?.['name'])
    if (member !== undefined) return `@${clampSingleLine(member)}`
    const title = nonEmptyTrimmed(meta?.['title']) ?? nonEmptyTrimmed(input?.['title'])
    if (title !== undefined) return clampSingleLine(title)
  }

  const raw = toolSummaryText(tool.toolName, tool.input)
  return raw !== '' ? clampSingleLine(raw) : ''
}

export interface ToolBreakdownEntry {
  readonly toolName: string
  readonly count: number
  readonly errorCount: number
  readonly runningCount: number
}

export interface ToolCollectionSummary {
  readonly totalCount: number
  readonly doneCount: number
  readonly errorCount: number
  readonly runningCount: number
  readonly unknownCount: number
  readonly isParallel: boolean
  readonly cumulativeDurationMs?: number
  readonly wallDurationMs?: number
  readonly diffAddedLines?: number
  readonly diffRemovedLines?: number
  readonly toolBreakdown: ReadonlyArray<ToolBreakdownEntry>
  readonly targetsPreview: string
  readonly failedToolNames: ReadonlyArray<string>
  readonly runningToolLabels: ReadonlyArray<string>
}

function isToolFailed(tool: ToolTrace): boolean {
  return tool.isError || tool.status === 'error'
}

/**
 * Summarize a collection of tool traces (shared across `RepeatedToolRunRow`, `SubtaskBatchGroup`, and `StepGroup`).
 * Only aggregates verified facts: never fabricates unknown durations or edit diffs.
 */
export function summarizeToolCollection(tools: ReadonlyArray<ToolTrace>): ToolCollectionSummary {
  let doneCount = 0
  let errorCount = 0
  let runningCount = 0
  let unknownCount = 0
  let cumulativeDurationMs = 0
  const intervals: Array<readonly [number, number]> = []
  let hasUnanchoredDuration = false
  let diffAdded = 0
  let diffRemoved = 0
  let hasDiffStats = false

  const breakdownMap = new Map<string, { count: number; errorCount: number; runningCount: number }>()
  const runningTargets: string[] = []
  const failedTargets: string[] = []
  const otherTargets: string[] = []
  const seenTargets = new Set<string>()
  const failedToolNames: string[] = []
  const seenFailedToolNames = new Set<string>()
  const runningToolLabels: string[] = []

  for (const tool of tools) {
    const failed = isToolFailed(tool)
    const running = tool.status === 'running'
    if (running) runningCount += 1
    else if (failed) errorCount += 1
    else if (tool.status === 'done') doneCount += 1
    else unknownCount += 1

    const entry = breakdownMap.get(tool.toolName) ?? { count: 0, errorCount: 0, runningCount: 0 }
    entry.count += 1
    if (failed) entry.errorCount += 1
    if (running) entry.runningCount += 1
    breakdownMap.set(tool.toolName, entry)

    if (failed && !seenFailedToolNames.has(tool.toolName)) {
      seenFailedToolNames.add(tool.toolName)
      failedToolNames.push(tool.toolName)
    }

    const d = tool.durationMs
    if (typeof d === 'number' && Number.isFinite(d) && d > 0) {
      cumulativeDurationMs += d
      if (typeof tool.endedAt === 'number' && Number.isFinite(tool.endedAt) && tool.endedAt > 0) {
        intervals.push([tool.endedAt - d, tool.endedAt])
      } else {
        hasUnanchoredDuration = true
      }
    }

    if (tool.toolName === 'edit' && tool.status === 'done' && !tool.isError) {
      const checked = checkEditToolResult(tool.presentationMeta)
      if (checked.ok) {
        hasDiffStats = true
        diffAdded += checked.value.diff.addedLines
        diffRemoved += checked.value.diff.removedLines
      }
    }

    const target = extractToolTargetLabel(tool)
    if (running) {
      runningToolLabels.push(target !== '' ? `${tool.toolName}: ${target}` : tool.toolName)
    }
    if (target !== '' && !seenTargets.has(target)) {
      seenTargets.add(target)
      if (running) runningTargets.push(target)
      else if (failed) failedTargets.push(target)
      else otherTargets.push(target)
    }
  }

  const wallDurationMs = !hasUnanchoredDuration ? unionDurationMs(intervals) : undefined
  // Only mark parallel when concurrent live execution or genuine interval overlap is evidenced.
  const isParallel =
    runningCount >= 2 ||
    (wallDurationMs !== undefined && cumulativeDurationMs > wallDurationMs)

  // Prioritize running, then failed, then remaining targets so active/abnormal targets surface first.
  const orderedTargets = [...runningTargets, ...failedTargets, ...otherTargets]
  const shownTargets = orderedTargets.slice(0, MAX_TARGETS_PREVIEW_ITEMS)
  const hiddenTargetCount = orderedTargets.length - shownTargets.length
  const targetsPreview =
    shownTargets.length > 0
      ? hiddenTargetCount > 0
        ? `${shownTargets.join(', ')} (+${hiddenTargetCount})`
        : shownTargets.join(', ')
      : ''

  const toolBreakdown: ToolBreakdownEntry[] = Array.from(breakdownMap.entries(), ([toolName, counts]) => ({
    toolName,
    count: counts.count,
    errorCount: counts.errorCount,
    runningCount: counts.runningCount,
  }))

  return {
    totalCount: tools.length,
    doneCount,
    errorCount,
    runningCount,
    unknownCount,
    isParallel,
    ...(cumulativeDurationMs > 0 ? { cumulativeDurationMs } : {}),
    ...(wallDurationMs !== undefined ? { wallDurationMs } : {}),
    ...(hasDiffStats ? { diffAddedLines: diffAdded, diffRemovedLines: diffRemoved } : {}),
    toolBreakdown,
    targetsPreview,
    failedToolNames,
    runningToolLabels,
  }
}

// ---------------------------------------------------------------------------
// 1. Consecutive / repeated tool grouping within a StepGroup
// ---------------------------------------------------------------------------

export type StepGroupNode =
  | { readonly kind: 'thinking'; readonly key: string; readonly thinking: ThinkingTrace }
  | { readonly kind: 'tool'; readonly key: string; readonly tool: ToolTrace }
  | {
      readonly kind: 'tool-run'
      readonly key: string
      readonly toolName: string
      readonly tools: ReadonlyArray<ToolTrace>
      readonly summary: ToolCollectionSummary
    }

/**
 * Fold >= 2 consecutive tool steps of the same `toolName` inside a `StepGroup` into a
 * collapsible `tool-run` node while preserving chronological order across thinking and distinct tools.
 */
export function buildStepGroupNodes(steps: ReadonlyArray<FoldableStep>): StepGroupNode[] {
  const nodes: StepGroupNode[] = []
  let runTools: ToolTrace[] = []

  const flushRun = (): void => {
    if (runTools.length === 0) return
    if (runTools.length === 1) {
      const only = runTools[0]!
      nodes.push({ kind: 'tool', key: only.key, tool: only })
    } else {
      nodes.push({
        kind: 'tool-run',
        key: `run:${runTools[0]!.key}`,
        toolName: runTools[0]!.toolName,
        tools: runTools,
        summary: summarizeToolCollection(runTools),
      })
    }
    runTools = []
  }

  for (const step of steps) {
    if (step.kind === 'thinking') {
      flushRun()
      nodes.push({ kind: 'thinking', key: step.thinking.key, thinking: step.thinking })
      continue
    }
    if (runTools.length > 0 && runTools[0]!.toolName === step.tool.toolName) {
      runTools.push(step.tool)
    } else {
      flushRun()
      runTools.push(step.tool)
    }
  }
  flushRun()
  return nodes
}

/** Avoid redundant double-nesting when a StepGroup holds only one repeated-tool run. */
export function shouldFlattenSingleToolRun(nodes: ReadonlyArray<StepGroupNode>): boolean {
  return nodes.length === 1 && nodes[0]!.kind === 'tool-run'
}

// ---------------------------------------------------------------------------
// 2. Parallel subtask / worker-dispatch batching within an AssistantTurn
// ---------------------------------------------------------------------------

export type StandaloneTaskBatchKind = 'subagent' | 'swarm-dispatch'

export type TurnRenderBlock =
  | { readonly kind: 'text'; readonly key: string; readonly text: string; readonly segmentIndex: number }
  | { readonly kind: 'step-group'; readonly key: string; readonly segment: Extract<AssistantSegment, { kind: 'step-group' }> }
  | { readonly kind: 'tool'; readonly key: string; readonly tool: ToolTrace }
  | {
      readonly kind: 'tool-batch'
      readonly key: string
      readonly batchKind: StandaloneTaskBatchKind
      readonly tools: ReadonlyArray<ToolTrace>
      readonly summary: ToolCollectionSummary
    }

const SUBAGENT_TASK_TOOL_NAMES = new Set(['subagent', 'SubagentWorkflow'])
const SWARM_DISPATCH_TOOL_NAMES = new Set(['swarm_dispatch_worker'])

/**
 * Identify genuine standalone task/worker dispatch tools by explicit tool semantics (never
 * grouping milestone/state cards like `update_steps`, `plan_*`, `switch_model`, or `swarm_board_*`
 * just because they register a `toolView`, and never branching on `pluginId`).
 */
export function resolveBatchableTaskKind(tool: ToolTrace): StandaloneTaskBatchKind | undefined {
  if (tool.toolView === undefined) return undefined
  if (SUBAGENT_TASK_TOOL_NAMES.has(tool.toolName)) return 'subagent'
  if (SWARM_DISPATCH_TOOL_NAMES.has(tool.toolName)) return 'swarm-dispatch'
  return undefined
}

/**
 * Group >= 2 consecutive standalone dispatch cards of the same task kind (`subagent` /
 * `SubagentWorkflow` or `swarm_dispatch_worker`) into a collapsible `tool-batch`, while keeping
 * single dispatches, `ask_user`, and all non-dispatch `toolView` cards standalone. Underlying
 * `turn.segments` remains untouched for outline compatibility.
 */
export function groupTurnRenderSegments(segments: ReadonlyArray<AssistantSegment>): TurnRenderBlock[] {
  const blocks: TurnRenderBlock[] = []
  let batchKind: StandaloneTaskBatchKind | undefined
  let batchTools: ToolTrace[] = []

  const flushBatch = (): void => {
    if (batchTools.length === 0 || batchKind === undefined) {
      batchTools = []
      batchKind = undefined
      return
    }
    if (batchTools.length === 1) {
      const only = batchTools[0]!
      blocks.push({ kind: 'tool', key: only.key, tool: only })
    } else {
      blocks.push({
        kind: 'tool-batch',
        key: `batch:${batchTools[0]!.key}`,
        batchKind,
        tools: batchTools,
        summary: summarizeToolCollection(batchTools),
      })
    }
    batchTools = []
    batchKind = undefined
  }

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!
    const nextKind = seg.kind === 'tool' ? resolveBatchableTaskKind(seg.tool) : undefined
    if (seg.kind === 'tool' && nextKind !== undefined) {
      if (batchKind !== undefined && batchKind !== nextKind) {
        flushBatch()
      }
      batchKind = nextKind
      batchTools.push(seg.tool)
      continue
    }
    flushBatch()
    if (seg.kind === 'text') {
      blocks.push({ kind: 'text', key: seg.key, text: seg.text, segmentIndex: i })
    } else if (seg.kind === 'step-group') {
      blocks.push({ kind: 'step-group', key: seg.key, segment: seg })
    } else {
      blocks.push({ kind: 'tool', key: seg.key, tool: seg.tool })
    }
  }
  flushBatch()
  return blocks
}

// ---------------------------------------------------------------------------
// 3. StepGroup summary description (default summary + active phase + honest progress)
// ---------------------------------------------------------------------------

export interface StepGroupDescription {
  readonly title: string
  readonly summaryText?: string
  readonly hasOnlyThinking: boolean
  readonly stepSummary: StepGroupSummary
  readonly toolSummary: ToolCollectionSummary
  /**
   * True only when all tools in an active group belong to a fixed parallel dispatch batch
   * with no interleaved thinking (making `done / total` an honest known denominator).
   */
  readonly hasKnownBatchTotal: boolean
}

function formatToolBreakdownDigest(breakdown: ReadonlyArray<ToolBreakdownEntry>): string {
  return breakdown
    .map((entry) => (entry.count > 1 ? `${entry.toolName} ×${entry.count}` : entry.toolName))
    .join(' · ')
}

export function describeStepGroup(
  steps: ReadonlyArray<FoldableStep>,
  active: boolean,
  t: WebMessageTranslator,
): StepGroupDescription {
  const stepSummary = summarizeStepGroup(steps)
  const tools = steps
    .filter((step): step is Extract<FoldableStep, { kind: 'tool' }> => step.kind === 'tool')
    .map((step) => step.tool)
  const toolSummary = summarizeToolCollection(tools)
  const hasOnlyThinking = stepSummary.toolCount === 0

  const title = hasOnlyThinking
    ? t(active ? 'conv.thinking.stepsActive' : 'conv.thinking.steps', { count: steps.length })
    : t(active ? 'conv.thinking.execActive' : 'conv.thinking.exec', { count: steps.length })

  let summaryText: string | undefined
  if (!hasOnlyThinking) {
    if (active) {
      if (toolSummary.runningCount === 1 && toolSummary.runningToolLabels[0] !== undefined) {
        summaryText = toolSummary.runningToolLabels[0]
      } else if (toolSummary.runningCount > 1) {
        const runningBreakdown = toolSummary.toolBreakdown
          .filter((b) => b.runningCount > 0)
          .map((b) => (b.runningCount > 1 ? `${b.toolName} ×${b.runningCount}` : b.toolName))
          .join(' · ')
        summaryText = `${t('conv.exec.parallel')} · ${runningBreakdown}`
      } else {
        const digest = formatToolBreakdownDigest(toolSummary.toolBreakdown)
        summaryText = toolSummary.targetsPreview !== '' ? `${digest} (${toolSummary.targetsPreview})` : digest
      }
    } else if (toolSummary.errorCount > 0) {
      const digest = formatToolBreakdownDigest(toolSummary.toolBreakdown)
      summaryText =
        toolSummary.failedToolNames.length > 0 && toolSummary.toolBreakdown.length > 1
          ? `${t('conv.exec.failedToolSummary', { names: toolSummary.failedToolNames.join(', ') })} · ${digest}`
          : toolSummary.targetsPreview !== '' && toolSummary.toolBreakdown.length === 1
            ? `${digest} · ${toolSummary.targetsPreview}`
            : digest
    } else {
      const digest = formatToolBreakdownDigest(toolSummary.toolBreakdown)
      summaryText =
        toolSummary.toolBreakdown.length === 1 && toolSummary.targetsPreview !== ''
          ? `${digest} · ${toolSummary.targetsPreview}`
          : digest
    }
  }

  const hasKnownBatchTotal =
    active &&
    stepSummary.thinkingCount === 0 &&
    toolSummary.totalCount >= 2 &&
    toolSummary.runningCount > 0 &&
    toolSummary.isParallel

  return {
    title,
    ...(summaryText !== undefined && summaryText !== '' ? { summaryText } : {}),
    hasOnlyThinking,
    stepSummary,
    toolSummary,
    hasKnownBatchTotal,
  }
}

// ---------------------------------------------------------------------------
// 4. Turn-level touched-files aggregate & execution outcome summary
// ---------------------------------------------------------------------------

export interface TurnTouchedFilesAggregate {
  readonly fileCount: number
  readonly editCount: number
  readonly writeCount: number
  readonly totalAddedLines: number
  readonly totalRemovedLines: number
  readonly hasDiffStats: boolean
}

export function summarizeTurnTouchedFiles(files: ReadonlyArray<TurnTouchedFile>): TurnTouchedFilesAggregate {
  let editCount = 0
  let writeCount = 0
  let totalAddedLines = 0
  let totalRemovedLines = 0
  let hasDiffStats = false

  for (const file of files) {
    if (file.kind === 'edit') editCount += 1
    else writeCount += 1
    if (file.addedLines !== undefined || file.removedLines !== undefined) {
      hasDiffStats = true
      totalAddedLines += file.addedLines ?? 0
      totalRemovedLines += file.removedLines ?? 0
    }
  }

  return {
    fileCount: files.length,
    editCount,
    writeCount,
    totalAddedLines,
    totalRemovedLines,
    hasDiffStats,
  }
}

export interface TurnExecutionOutcomeSummary {
  readonly hasExecutionSteps: boolean
  readonly toolCount: number
  readonly errorCount: number
  readonly runningCount: number
  readonly hasFinalText: boolean
}

export interface WorkbenchChangesPanelCandidate {
  readonly pluginId: string
  readonly spec: {
    readonly id: string
    readonly icon?: string
    readonly layout?: string
    readonly preferredWidth?: string
  }
}

export interface WorkbenchChangesPluginCandidate {
  readonly id: string
  readonly enabled: boolean
  readonly actions: ReadonlyArray<string>
}

/**
 * Discover a read-only workspace changes inspector panel by explicit UI + action semantics
 * rather than bare `spec.id` matching or hardcoded plugin IDs, avoiding misrouting turn/file
 * params to unrelated third-party panels that happen to reuse `id: 'changes'`.
 */
export function resolveChangesWorkbenchTabId(
  groupedUi: { readonly workbenchPanels: ReadonlyArray<WorkbenchChangesPanelCandidate> },
  plugins: ReadonlyArray<WorkbenchChangesPluginCandidate>,
): string | undefined {
  const enabledActionSets = new Map<string, ReadonlySet<string>>()
  for (const plugin of plugins) {
    if (plugin.enabled) {
      enabledActionSets.set(plugin.id, new Set(plugin.actions))
    }
  }
  const panel = groupedUi.workbenchPanels.find((p) => {
    if (
      p.spec.id !== 'changes' ||
      p.spec.icon !== 'file-diff' ||
      p.spec.layout !== 'full-bleed' ||
      p.spec.preferredWidth !== 'wide'
    ) {
      return false
    }
    const actions = enabledActionSets.get(p.pluginId)
    return actions !== undefined && actions.has('inspect_workspace') && actions.has('inspect_workspace_file')
  })
  return panel !== undefined ? `plugin:${panel.pluginId}/${panel.spec.id}` : undefined
}

export function summarizeTurnExecution(turn: AssistantTurn): TurnExecutionOutcomeSummary {
  let toolCount = 0
  let errorCount = 0
  let runningCount = 0
  let hasFinalText = false
  let hasExecutionSteps = false

  for (const seg of turn.segments) {
    if (seg.kind === 'text') {
      if (seg.text.trim() !== '') hasFinalText = true
    } else if (seg.kind === 'step-group') {
      hasExecutionSteps = true
      for (const step of seg.steps) {
        if (step.kind === 'tool') {
          toolCount += 1
          if (isToolFailed(step.tool)) errorCount += 1
          if (step.tool.status === 'running') runningCount += 1
        }
      }
    } else {
      hasExecutionSteps = true
      toolCount += 1
      if (isToolFailed(seg.tool)) errorCount += 1
      if (seg.tool.status === 'running') runningCount += 1
    }
  }

  return {
    hasExecutionSteps,
    toolCount,
    errorCount,
    runningCount,
    hasFinalText,
  }
}
