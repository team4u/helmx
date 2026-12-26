/** Pure execution organization & summary model (plain .ts, zero React/DOM deps). */
import { resolveLocalizedText, type HelmxLocale } from '@helmx/protocol/browser'
import { activityTarget, publicLine } from './conversation-activity-model.js'
import { checkEditToolResult } from './edit-diff-model.js'
import { toolPublicText, toolAnswerPlacement, toolStatusIcon, toolSummaryText, type AssistantSegment, type AssistantTurn, type ToolTrace, type TimelineItem } from './timeline-model.js'
import type { TurnTouchedFile } from './turn-touched-files.js'

export const isToolFailed = (t: ToolTrace): boolean => t.isError || t.status === 'error'

type AnswerBlock = Extract<AssistantSegment, { kind: 'text' | 'tool' }>
export type TurnProcessState = 'running' | 'blocked' | 'interrupted' | 'settled'
export type AssistantTurnAnswerState = 'provisional' | 'complete' | 'interrupted' | 'empty'
export interface AssistantTurnPresentation {
  readonly processBlocks: ReadonlyArray<AssistantSegment>
  readonly visibleBlocks: ReadonlyArray<Exclude<AssistantSegment, { kind: 'step-group' }>>
  readonly copyText: string
  readonly processState: TurnProcessState
  readonly hasOpenProcess: boolean
  readonly answerState: AssistantTurnAnswerState
}

function hasRunningTool(block: AssistantSegment): boolean {
  if (block.kind === 'tool') return block.tool.status === 'running' || block.tool.status === 'unknown'
  if (block.kind === 'step-group') return block.steps.some((step) => step.kind === 'tool' && (step.tool.status === 'running' || step.tool.status === 'unknown'))
  return false
}

/**
 * Projects a turn into process, reply text and actionable results.
 * The projection stays in Web because persisted entries and live frames describe facts, not presentation roles.
 */
export function presentAssistantTurn(turn: AssistantTurn, options: { blocked?: boolean; activeFailureKey?: string } = {}): AssistantTurnPresentation {
  // External traces can leave a newline after the final tool.
  const blocks = turn.segments.filter(block => block.kind !== 'text' || block.text.trim())
  const hasOpenProcess = options.blocked === true || blocks.some(hasRunningTool)
  const canPresentAnswer =
    turn.isFinalChunk !== false &&
    turn.endedWithFailure !== true &&
    turn.interrupted !== true &&
    !hasOpenProcess

  const processBlocks: AssistantSegment[] = []
  const visibleBlocks: Exclude<AssistantSegment, { kind: 'step-group' }>[] = []
  const last = blocks.at(-1)
  const failureKey = options.activeFailureKey ?? (last?.kind === 'failure' && turn.endedWithFailure ? last.key : undefined)
  const actions: Extract<AnswerBlock, { kind: 'tool' }>[] = []
  // Keep prose on both sides of an inline card together when execution resumes.
  // Without a card only the trailing run is a reply. Follow-up actions never change this boundary.
  const pending: AnswerBlock[] = []
  const flush = (trailing = false) => {
    // A later running call cannot revoke an earlier inline figure or its surrounding prose.
    const confirmed = !trailing && pending.some(block => block.kind === 'tool')
    for (const block of pending) {
      if (block.kind === 'tool' || confirmed || (trailing && canPresentAnswer)) visibleBlocks.push(block)
      else processBlocks.push(block)
    }
    pending.length = 0
  }
  for (const block of blocks) {
    if (block.kind === 'text' && !block.interim) {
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
    // Standalone rows stay mounted in generation order, including when the execution log is closed.
    const standalone = block.kind === 'tool' && (block.tool.toolView?.spec.placement ?? 'process') === 'process'
    if (standalone || (block.kind === 'failure' && block.key === failureKey)) visibleBlocks.push(block)
    else processBlocks.push(block)
  }
  flush(true)
  for (const action of actions) visibleBlocks.push(action)
  const copyText = canPresentAnswer ? visibleBlocks.findLast(block => block.kind === 'text')?.text ?? '' : ''
  const hasAnswer = !!copyText || visibleBlocks.some(block => block.kind === 'tool' && toolAnswerPlacement(block.tool))
  const answerState: AssistantTurnAnswerState = turn.interrupted === true
    ? 'interrupted'
    : !canPresentAnswer || !hasAnswer
      ? 'empty'
      : turn.live
        ? 'provisional'
        : 'complete'
  const processState: TurnProcessState = turn.endedWithFailure && !failureKey ? 'interrupted'
    : options.blocked ? 'blocked' : turn.live ? 'running' : 'settled'
  return { processBlocks, visibleBlocks, copyText, hasOpenProcess, answerState, processState }
}

export function findLatestProcessTurnKey(items: ReadonlyArray<TimelineItem>): string | undefined {
  return items.findLast(item => item.kind === 'assistant' && presentAssistantTurn(item).processBlocks.length > 0)?.key
}

export function toolLinePresentation(tool: ToolTrace, locale: HelmxLocale, target?: string) {
  const error = isToolFailed(tool)
  const decision = toolPublicText(tool, 'decisionField')
  const text = toolPublicText(tool, 'summaryField')
  const summary = text ? publicLine(resolveLocalizedText(text, locale))
    : target ?? (tool.toolView?.spec.foldable ? activityTarget(tool, true) : toolSummaryText(tool.toolName, tool.input))
  return {
    title: decision ? publicLine(resolveLocalizedText(decision, locale))
      : tool.toolView?.spec.title ? resolveLocalizedText(tool.toolView.spec.title, locale) : tool.toolName,
    icon: error ? 'x' : toolStatusIcon(tool),
    spinning: tool.status === 'running' && !error,
    error,
    summary,
  }
}

export function appliedDiffTotals(tools: readonly ToolTrace[]) {
  let totals: { diffAddedLines: number; diffRemovedLines: number } | undefined
  for (const tool of tools) {
    if (tool.toolName !== 'edit' || tool.status !== 'done' || tool.isError) continue
    const checked = checkEditToolResult(tool.presentationMeta)
    if (!checked.ok || !checked.value.replaced) continue
    totals ??= { diffAddedLines: 0, diffRemovedLines: 0 }
    totals.diffAddedLines += checked.value.diff.addedLines
    totals.diffRemovedLines += checked.value.diff.removedLines
  }
  return totals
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
