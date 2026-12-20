/** Pure execution organization & summary model (plain .ts, zero React/DOM deps). */
import type { ConversationLive } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { checkEditToolResult } from './edit-diff-model.js'
import { isStringRecord, toolStatusIcon, toolSummaryText, unionDurationMs, type AssistantSegment, type AssistantTurn, type FoldableStep, type ThinkingTrace, type ToolTrace } from './timeline-model.js'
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
  | Extract<AssistantSegment, { kind: 'failure' }>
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
    else if (seg.kind === 'failure') blocks.push(seg)
    else blocks.push({ kind: 'tool', key: seg.key, tool: seg.tool })
  })
  flush()
  return blocks
}

export type AssistantTurnAnswerState = 'provisional' | 'complete' | 'interrupted' | 'empty'
export interface AssistantTurnPresentation {
  readonly processBlocks: ReadonlyArray<TurnRenderBlock>
  readonly answerBlocks: ReadonlyArray<Extract<TurnRenderBlock, { kind: 'text' }>>
  readonly hasProcess: boolean
  readonly hasOpenProcess: boolean
  readonly answerState: AssistantTurnAnswerState
}

function hasRunningTool(block: TurnRenderBlock): boolean {
  if (block.kind === 'tool' || block.kind === 'tool-batch') {
    const tools = block.kind === 'tool' ? [block.tool] : block.tools
    return tools.some((tool) => tool.status === 'running' || tool.status === 'unknown')
  }
  if (block.kind === 'step-group') return block.segment.steps.some((step) => step.kind === 'tool' && (step.tool.status === 'running' || step.tool.status === 'unknown'))
  return false
}

/**
 * Projects one assistant turn into a compact execution section and a readable answer section.
 * The projection stays in Web because persisted entries and live frames describe facts, not presentation roles.
 */
export function presentAssistantTurn(turn: AssistantTurn, options: { blocked?: boolean } = {}): AssistantTurnPresentation {
  const blocks = groupTurnRenderSegments(turn.segments)
  const lastProcessIndex = blocks.findLastIndex((block) => block.kind !== 'text')
  const hasFailure = blocks.some((block) => block.kind === 'failure')
  const hasOpenProcess = blocks.some(hasRunningTool)
  const canPresentAnswer =
    turn.isFinalChunk !== false &&
    turn.interrupted !== true &&
    !hasFailure &&
    !hasOpenProcess &&
    options.blocked !== true
  const processBlocks = canPresentAnswer
    ? blocks.slice(0, lastProcessIndex + 1)
    : blocks
  const answerBlocks = canPresentAnswer && lastProcessIndex < blocks.length - 1
    ? blocks.slice(lastProcessIndex + 1).filter((block): block is Extract<TurnRenderBlock, { kind: 'text' }> => block.kind === 'text')
    : canPresentAnswer && lastProcessIndex < 0
      ? blocks.filter((block): block is Extract<TurnRenderBlock, { kind: 'text' }> => block.kind === 'text')
      : []
  const hasProcess = processBlocks.length > 0 && (processBlocks.some((block) => block.kind !== 'text') || !canPresentAnswer)
  const answerState: AssistantTurnAnswerState = turn.interrupted === true
    ? 'interrupted'
    : answerBlocks.length === 0
      ? 'empty'
      : turn.live
        ? 'provisional'
        : 'complete'
  return { processBlocks, answerBlocks, hasProcess, hasOpenProcess: hasOpenProcess || options.blocked === true, answerState }
}

export function toolLinePresentation(tool: ToolTrace) {
  const error = isToolFailed(tool)
  return {
    title: tool.toolName,
    icon: error ? 'x' : toolStatusIcon(tool),
    spinning: tool.status === 'running' && !error,
    error,
    summary: toolSummaryText(tool.toolName, tool.input),
  }
}

export type ConversationActivity =
  | { kind: 'tool'; tool: ToolTrace }
  | { kind: 'thinking'; text: string }
  | { kind: 'generating'; text?: string }
  | { kind: 'blocked'; text?: string }

export function selectConversationActivity(turn: AssistantTurn | undefined, live: ConversationLive | undefined): ConversationActivity {
  // The merged turn carries tool names, statuses and input from external traces as well as native calls.
  for (const segment of (turn?.segments ?? []).toReversed()) {
    if (segment.kind === 'tool' && segment.tool.status === 'running') return { kind: 'tool', tool: segment.tool }
    if (segment.kind !== 'step-group') continue
    const active = segment.steps.findLast((step) => step.kind === 'thinking' ? step.thinking.active : step.tool.status === 'running')
    if (active?.kind === 'thinking') return { kind: 'thinking', text: active.thinking.text }
    if (active?.kind === 'tool') return { kind: 'tool', tool: active.tool }
  }

  const blocks = live?.generation?.message?.content
  const lastBlock = blocks?.at(-1)
  const text = lastBlock?.type === 'text' ? lastBlock.text : blocks === undefined ? live?.text : undefined
  if (text?.trim()) return { kind: 'generating', text }

  const last = turn?.segments.at(-1)
  const lastStep = last?.kind === 'step-group' ? last.steps.at(-1) : last
  if (lastStep?.kind === 'tool' && isToolFailed(lastStep.tool) && live?.tools.some((tool) => tool.callId === lastStep.tool.callId && tool.status !== 'running')) {
    return { kind: 'tool', tool: lastStep.tool }
  }
  return { kind: 'generating' }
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
    else if (seg.kind === 'tool') { hasExecutionSteps = true; countTool(seg.tool) }
  }
  return { hasExecutionSteps, toolCount, errorCount, runningCount, hasFinalText }
}
