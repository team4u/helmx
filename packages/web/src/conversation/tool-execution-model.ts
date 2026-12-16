/** Pure execution organization & summary model (plain .ts, zero React/DOM deps). */
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { checkEditToolResult } from './edit-diff-model.js'
import { isStringRecord, toolSummaryText, unionDurationMs, type AssistantSegment, type AssistantTurn, type FoldableStep, type ThinkingTrace, type ToolTrace } from './timeline-model.js'
import { summarizeStepGroup, type StepGroupSummary } from './tool-body-model.js'
import { formatCompactFilePath, type TurnTouchedFile } from './turn-touched-files.js'

const MAX_TARGETS_PREVIEW = 3
const nonEmpty = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined)
const firstLine = (s: string): string => s.split(/\r?\n/, 1)[0]?.trim() ?? ''
const isToolFailed = (t: ToolTrace): boolean => t.isError || t.status === 'error'

export function extractToolTargetLabel(tool: ToolTrace): string {
  const input = isStringRecord(tool.input) ? tool.input : undefined
  const meta = isStringRecord(tool.presentationMeta) ? tool.presentationMeta : undefined
  if (tool.toolName === 'read' || tool.toolName === 'edit' || tool.toolName === 'write') {
    const p = nonEmpty(meta?.['path']) ?? nonEmpty(input?.['path']) ?? nonEmpty(input?.['file_path'])
    if (p) return formatCompactFilePath(p)
  } else if (tool.toolName === 'subagent') {
    const name = nonEmpty(meta?.['label']) ?? nonEmpty(meta?.['name']) ?? nonEmpty(input?.['name']) ?? nonEmpty(input?.['label']) ?? nonEmpty(input?.['agentType'])
    if (name) return firstLine(name)
  } else if (tool.toolName === 'SubagentWorkflow') {
    const name = nonEmpty(meta?.['name']) ?? nonEmpty(input?.['name']) ?? nonEmpty(input?.['workflow'])
    if (name) return firstLine(name)
  } else if (tool.toolName.startsWith('swarm_')) {
    const member = nonEmpty(meta?.['memberName']) ?? nonEmpty(input?.['memberName']) ?? nonEmpty(input?.['name'])
    if (member) return `@${firstLine(member)}`
    const title = nonEmpty(meta?.['title']) ?? nonEmpty(input?.['title'])
    if (title) return firstLine(title)
  }
  const raw = toolSummaryText(tool.toolName, tool.input)
  return raw ? firstLine(raw) : ''
}

export interface ToolBreakdownEntry { readonly toolName: string; readonly count: number; readonly errorCount: number; readonly runningCount: number }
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
}

export function summarizeToolCollection(tools: ReadonlyArray<ToolTrace>): ToolCollectionSummary {
  let doneCount = 0, errorCount = 0, runningCount = 0, unknownCount = 0, cumulativeMs = 0, hasUnanchored = false, diffAdd = 0, diffDel = 0, hasDiff = false
  const intervals: Array<readonly [number, number]> = []
  const breakdown = new Map<string, { count: number; errorCount: number; runningCount: number }>()
  const runTargets: string[] = [], settledTargets: string[] = [], seenTargets = new Set<string>()

  for (const tool of tools) {
    const failed = isToolFailed(tool), running = tool.status === 'running'
    if (running) runningCount++
    else if (failed) errorCount++
    else if (tool.status === 'done') doneCount++
    else unknownCount++

    const b = breakdown.get(tool.toolName) ?? { count: 0, errorCount: 0, runningCount: 0 }
    b.count++; if (failed) b.errorCount++; if (running) b.runningCount++
    breakdown.set(tool.toolName, b)

    const d = tool.durationMs
    if (typeof d === 'number' && Number.isFinite(d) && d > 0) {
      cumulativeMs += d
      if (typeof tool.endedAt === 'number' && Number.isFinite(tool.endedAt) && tool.endedAt > 0) intervals.push([tool.endedAt - d, tool.endedAt])
      else hasUnanchored = true
    }
    if (tool.toolName === 'edit' && tool.status === 'done' && !tool.isError) {
      const checked = checkEditToolResult(tool.presentationMeta)
      if (checked.ok && checked.value.replaced) { hasDiff = true; diffAdd += checked.value.diff.addedLines; diffDel += checked.value.diff.removedLines }
    }
    const target = extractToolTargetLabel(tool)
    if (target && !seenTargets.has(target)) {
      seenTargets.add(target)
      ;(running ? runTargets : settledTargets).push(target)
    }
  }
  const wallMs = !hasUnanchored ? unionDurationMs(intervals) : undefined
  // 运行中目标在前表达真实进度；已结算目标按出现顺序排列，失败目标不插队、不被点名。
  const ordered = [...runTargets, ...settledTargets]
  const shown = ordered.slice(0, MAX_TARGETS_PREVIEW)
  const hidden = ordered.length - shown.length
  return {
    totalCount: tools.length,
    doneCount,
    errorCount,
    runningCount,
    unknownCount,
    isParallel: runningCount >= 2 || (wallMs !== undefined && cumulativeMs > wallMs),
    ...(cumulativeMs > 0 ? { cumulativeDurationMs: cumulativeMs } : {}),
    ...(wallMs !== undefined ? { wallDurationMs: wallMs } : {}),
    ...(hasDiff ? { diffAddedLines: diffAdd, diffRemovedLines: diffDel } : {}),
    toolBreakdown: Array.from(breakdown.entries(), ([toolName, c]) => ({ toolName, ...c })),
    targetsPreview: shown.length > 0 ? (hidden > 0 ? `${shown.join(', ')} (+${hidden})` : shown.join(', ')) : '',
  }
}

export type StepGroupNode =
  | { readonly kind: 'thinking'; readonly key: string; readonly thinking: ThinkingTrace }
  | { readonly kind: 'tool'; readonly key: string; readonly tool: ToolTrace }
  | { readonly kind: 'tool-run'; readonly key: string; readonly toolName: string; readonly tools: ReadonlyArray<ToolTrace>; readonly summary: ToolCollectionSummary }

export function buildStepGroupNodes(steps: ReadonlyArray<FoldableStep>): StepGroupNode[] {
  const nodes: StepGroupNode[] = []
  let run: ToolTrace[] = []
  const flush = () => {
    if (run.length === 1) nodes.push({ kind: 'tool', key: run[0]!.key, tool: run[0]! })
    else if (run.length > 1) nodes.push({ kind: 'tool-run', key: `run:${run[0]!.key}`, toolName: run[0]!.toolName, tools: run, summary: summarizeToolCollection(run) })
    run = []
  }
  for (const step of steps) {
    if (step.kind === 'thinking') { flush(); nodes.push({ kind: 'thinking', key: step.thinking.key, thinking: step.thinking }) }
    else if (run.length > 0 && run[0]!.toolName === step.tool.toolName) run.push(step.tool)
    else { flush(); run.push(step.tool) }
  }
  flush()
  return nodes
}

export const shouldFlattenSingleToolRun = (nodes: ReadonlyArray<StepGroupNode>): boolean => nodes.length === 1 && nodes[0]!.kind === 'tool-run'

export type StandaloneTaskBatchKind = 'subagent' | 'swarm-dispatch'
export type TurnRenderBlock =
  | { readonly kind: 'text'; readonly key: string; readonly text: string; readonly segmentIndex: number }
  | { readonly kind: 'step-group'; readonly key: string; readonly segment: Extract<AssistantSegment, { kind: 'step-group' }> }
  | { readonly kind: 'tool'; readonly key: string; readonly tool: ToolTrace }
  | { readonly kind: 'tool-batch'; readonly key: string; readonly batchKind: StandaloneTaskBatchKind; readonly tools: ReadonlyArray<ToolTrace>; readonly summary: ToolCollectionSummary }

const SUBAGENT_TOOLS = new Set(['subagent', 'SubagentWorkflow'])
const SWARM_TOOLS = new Set(['swarm_dispatch_worker'])
export const resolveBatchableTaskKind = (tool: ToolTrace): StandaloneTaskBatchKind | undefined =>
  !tool.toolView ? undefined : SUBAGENT_TOOLS.has(tool.toolName) ? 'subagent' : SWARM_TOOLS.has(tool.toolName) ? 'swarm-dispatch' : undefined

export function groupTurnRenderSegments(segments: ReadonlyArray<AssistantSegment>): TurnRenderBlock[] {
  const blocks: TurnRenderBlock[] = []
  let batchKind: StandaloneTaskBatchKind | undefined
  let batchTools: ToolTrace[] = []
  const flush = () => {
    if (batchTools.length === 1) blocks.push({ kind: 'tool', key: batchTools[0]!.key, tool: batchTools[0]! })
    else if (batchTools.length > 1 && batchKind) blocks.push({ kind: 'tool-batch', key: `batch:${batchTools[0]!.key}`, batchKind, tools: batchTools, summary: summarizeToolCollection(batchTools) })
    batchTools = []; batchKind = undefined
  }
  segments.forEach((seg, i) => {
    const nextKind = seg.kind === 'tool' ? resolveBatchableTaskKind(seg.tool) : undefined
    if (seg.kind === 'tool' && nextKind) {
      if (batchKind && batchKind !== nextKind) flush()
      batchKind = nextKind; batchTools.push(seg.tool); return
    }
    flush()
    if (seg.kind === 'text') blocks.push({ kind: 'text', key: seg.key, text: seg.text, segmentIndex: i })
    else if (seg.kind === 'step-group') blocks.push({ kind: 'step-group', key: seg.key, segment: seg })
    else blocks.push({ kind: 'tool', key: seg.key, tool: seg.tool })
  })
  flush()
  return blocks
}

export interface FoldedToolPreview {
  readonly tools: readonly ToolTrace[]
  readonly runningCount: number
}

const FOLDED_TOOL_LIMIT = 3

function knownStart(tool: ToolTrace): number {
  const start = tool.startedAt
  return start !== undefined && Number.isFinite(start) && start > 0 ? start : Number.POSITIVE_INFINITY
}

export function summarizeFoldedToolPreview(segments: ReadonlyArray<AssistantSegment>): FoldedToolPreview {
  const tools = segments.flatMap((segment) => segment.kind === 'step-group'
    ? segment.steps.flatMap((step) => step.kind === 'tool' ? [step.tool] : []) : [])
  const running = tools.filter((tool) => tool.status === 'running' && !isToolFailed(tool))
  const runningCount = running.length
  if (runningCount > FOLDED_TOOL_LIMIT) running.sort((a, b) => knownStart(a) - knownStart(b))
  const selected = new Set(running.slice(0, FOLDED_TOOL_LIMIT))
  for (let index = tools.length - 1; index >= 0 && selected.size < FOLDED_TOOL_LIMIT; index--) {
    const tool = tools[index]!
    if (tool.status === 'done' || isToolFailed(tool)) selected.add(tool)
  }
  return { tools: tools.filter((tool) => selected.has(tool)), runningCount }
}

export function placeFoldedToolRows(
  segments: readonly AssistantSegment[],
  liveGroupKey: string | undefined,
  liveTools: readonly ToolTrace[],
  inspected: ReadonlyMap<string, string>,
  expandedGroups: ReadonlySet<string>,
): ReadonlyMap<string, readonly ToolTrace[]> {
  const rows = new Map<string, ToolTrace[]>()
  if (!inspected.size && !liveTools.length) return rows
  const liveKeys = new Set(liveTools.map((tool) => tool.key))
  const groups = segments.filter((segment) => segment.kind === 'step-group')
  const groupKeys = new Set(groups.map((group) => group.key))
  for (const group of groups) {
    for (const step of group.steps) {
      if (step.kind !== 'tool') continue
      const { tool } = step
      const pinnedTo = inspected.get(tool.key)
      const host = pinnedTo !== undefined
        ? expandedGroups.has(group.key) ? undefined
          : groupKeys.has(pinnedTo) && !expandedGroups.has(pinnedTo) ? pinnedTo : group.key
        : liveKeys.has(tool.key) ? liveGroupKey : undefined
      if (host === undefined) continue
      const groupRows = rows.get(host)
      if (groupRows) groupRows.push(tool)
      else rows.set(host, [tool])
    }
  }
  return rows
}

export interface StepGroupDescription {
  readonly title: string
  readonly stepSummary: StepGroupSummary
  readonly toolSummary: ToolCollectionSummary
}

export function describeStepGroup(steps: ReadonlyArray<FoldableStep>, t: WebMessageTranslator): StepGroupDescription {
  const stepSummary = summarizeStepGroup(steps)
  const tools = steps.flatMap((step) => step.kind === 'tool' ? [step.tool] : [])
  const toolSummary = summarizeToolCollection(tools)
  const title = t(tools.length === 0 ? 'conv.thinking.steps' : 'conv.thinking.exec', { count: steps.length })
  return { title, stepSummary, toolSummary }
}

export interface TurnTouchedFilesAggregate {
  readonly fileCount: number
  readonly editCount: number
  readonly writeCount: number
  readonly totalAddedLines: number
  readonly totalRemovedLines: number
  readonly hasDiffStats: boolean
}
export function summarizeTurnTouchedFiles(files: ReadonlyArray<TurnTouchedFile>): TurnTouchedFilesAggregate {
  let editCount = 0, writeCount = 0, totalAddedLines = 0, totalRemovedLines = 0, hasDiffStats = false
  for (const f of files) {
    if (f.kind === 'edit') editCount++; else writeCount++
    if (f.addedLines !== undefined || f.removedLines !== undefined) { hasDiffStats = true; totalAddedLines += f.addedLines ?? 0; totalRemovedLines += f.removedLines ?? 0 }
  }
  return { fileCount: files.length, editCount, writeCount, totalAddedLines, totalRemovedLines, hasDiffStats }
}

export interface TurnExecutionOutcomeSummary { readonly hasExecutionSteps: boolean; readonly toolCount: number; readonly errorCount: number; readonly runningCount: number; readonly hasFinalText: boolean }
export function summarizeTurnExecution(turn: AssistantTurn): TurnExecutionOutcomeSummary {
  let toolCount = 0, errorCount = 0, runningCount = 0, hasFinalText = false, hasExecutionSteps = false
  const countTool = (t: ToolTrace) => { toolCount++; if (isToolFailed(t)) errorCount++; if (t.status === 'running') runningCount++ }
  for (const seg of turn.segments) {
    if (seg.kind === 'text') { if (seg.text.trim()) hasFinalText = true }
    else if (seg.kind === 'step-group') { hasExecutionSteps = true; for (const s of seg.steps) if (s.kind === 'tool') countTool(s.tool) }
    else { hasExecutionSteps = true; countTool(seg.tool) }
  }
  return { hasExecutionSteps, toolCount, errorCount, runningCount, hasFinalText }
}
