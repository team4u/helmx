/** Pure execution organization & summary model (plain .ts, zero React/DOM deps). */
import type { ConversationLive } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { checkEditToolResult } from './edit-diff-model.js'
import { isStringRecord, toolAnswerPlacement, toolStatusIcon, toolSummaryText, unionDurationMs, type AssistantSegment, type AssistantTurn, type FoldableStep, type ToolTrace } from './timeline-model.js'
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

export type StandaloneTaskBatchKind = 'subagent' | 'swarm-dispatch'
export type TurnRenderBlock = AssistantSegment
  | { readonly kind: 'tool-batch'; readonly key: string; readonly batchKind: StandaloneTaskBatchKind; readonly tools: ReadonlyArray<ToolTrace>; readonly summary: ToolCollectionSummary }

const SUBAGENT_TOOLS = new Set(['subagent', 'SubagentWorkflow'])
const SWARM_TOOLS = new Set(['swarm_dispatch_worker'])
export function resolveBatchableTaskKind(tool: ToolTrace): StandaloneTaskBatchKind | undefined {
  if (!tool.toolView || (tool.toolView.spec.placement ?? 'process') !== 'process') return undefined
  return SUBAGENT_TOOLS.has(tool.toolName) ? 'subagent' : SWARM_TOOLS.has(tool.toolName) ? 'swarm-dispatch' : undefined
}

export function groupTurnRenderSegments(segments: ReadonlyArray<AssistantSegment>): TurnRenderBlock[] {
  const blocks: TurnRenderBlock[] = []
  let batchKind: StandaloneTaskBatchKind | undefined
  let batchTools: ToolTrace[] = []
  const flush = () => {
    if (batchTools.length === 1) blocks.push({ kind: 'tool', key: batchTools[0]!.key, tool: batchTools[0]! })
    else if (batchTools.length > 1 && batchKind) blocks.push({ kind: 'tool-batch', key: `batch:${batchTools[0]!.key}`, batchKind, tools: batchTools, summary: summarizeToolCollection(batchTools) })
    batchTools = []; batchKind = undefined
  }
  segments.forEach((seg) => {
    // External traces can leave a newline in a separate segment after the final tool.
    if (seg.kind === 'text' && !seg.text.trim()) return
    const nextKind = seg.kind === 'tool' ? resolveBatchableTaskKind(seg.tool) : undefined
    if (seg.kind === 'tool' && nextKind) {
      if (batchKind && batchKind !== nextKind) flush()
      batchKind = nextKind; batchTools.push(seg.tool); return
    }
    flush()
    blocks.push(seg)
  })
  flush()
  return blocks
}

type AnswerBlock = Extract<AssistantSegment, { kind: 'text' | 'tool' }>
export type AssistantTurnAnswerState = 'provisional' | 'complete' | 'interrupted' | 'empty'
export interface AssistantTurnPresentation {
  readonly processBlocks: ReadonlyArray<TurnRenderBlock>
  readonly answerBlocks: ReadonlyArray<AnswerBlock>
  readonly copyText: string
  readonly hasProcess: boolean
  readonly hasOpenProcess: boolean
  readonly answerState: AssistantTurnAnswerState
}

function hasRunningTool(block: TurnRenderBlock): boolean {
  if (block.kind === 'tool' || block.kind === 'tool-batch') {
    const tools = block.kind === 'tool' ? [block.tool] : block.tools
    return tools.some((tool) => tool.status === 'running' || tool.status === 'unknown')
  }
  if (block.kind === 'step-group') return block.steps.some((step) => step.kind === 'tool' && (step.tool.status === 'running' || step.tool.status === 'unknown'))
  return false
}

/**
 * Projects a turn into process, reply text and actionable results.
 * The projection stays in Web because persisted entries and live frames describe facts, not presentation roles.
 */
export function presentAssistantTurn(turn: AssistantTurn, options: { blocked?: boolean; waitingForReport?: boolean } = {}): AssistantTurnPresentation {
  const blocks = groupTurnRenderSegments(turn.segments)
  const hasOpenProcess = options.blocked === true || blocks.some(hasRunningTool)
  const canPresentAnswer =
    !turn.followedByReport && !options.waitingForReport &&
    turn.isFinalChunk !== false &&
    turn.endedWithFailure !== true &&
    turn.interrupted !== true &&
    !hasOpenProcess

  const processBlocks: TurnRenderBlock[] = []
  const answerBlocks: AnswerBlock[] = []
  const actions: Extract<AnswerBlock, { kind: 'tool' }>[] = []
  // Keep prose on both sides of an inline card together when execution resumes.
  // Without a card only the trailing run is a reply. Follow-up actions never change this boundary.
  const pending: AnswerBlock[] = []
  const flush = (trailing = false) => {
    const target = trailing || pending.some(b => b.kind === 'tool') ? answerBlocks : processBlocks
    for (const block of pending) target.push(block)
    pending.length = 0
  }
  for (const block of blocks) {
    if (block.kind === 'text' && !block.interim && canPresentAnswer) {
      pending.push(block)
      continue
    }
    if (block.kind === 'tool') {
      const placement = toolAnswerPlacement(block.tool)
      if (placement) {
        if (placement === 'after-answer') actions.push(block)
        else pending.push(block)
        continue
      }
    }
    flush()
    processBlocks.push(block)
  }
  flush(true)
  for (const action of actions) answerBlocks.push(action)
  const copyText = answerBlocks.findLast(block => block.kind === 'text')?.text ?? ''
  const hasProcess = processBlocks.length > 0
  const answerState: AssistantTurnAnswerState = turn.interrupted === true
    ? 'interrupted'
    : !canPresentAnswer || answerBlocks.length === 0
      ? 'empty'
      : turn.live
        ? 'provisional'
        : 'complete'
  return { processBlocks, answerBlocks, copyText, hasProcess, hasOpenProcess, answerState }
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
