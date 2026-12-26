/** Pure execution organization & summary model (plain .ts, zero React/DOM deps). */
import { resolveLocalizedText, type HelmxLocale } from '@helmx/protocol/browser'
import { activityTarget, publicLine } from './conversation-activity-model.js'
import { checkEditToolResult } from './edit-diff-model.js'
import { toolPlacement, toolPublicText, type ToolPlacement } from './tool-placement.js'
import { isPendingTool, type FoldableStep, toolStatusIcon, toolSummaryText, type AssistantSegment, type AssistantTurn, type ToolTrace, type TimelineItem } from './timeline-model.js'
import type { TurnTouchedFile } from './turn-touched-files.js'

export const isToolFailed = (t: ToolTrace): boolean => t.isError || t.status === 'error'

export type TurnRecord = Exclude<AssistantSegment, { kind: 'tool' }>
  | (Extract<AssistantSegment, { kind: 'tool' }> & { placement: ToolPlacement })
export type TurnBlock = Exclude<TurnRecord, { kind: 'thinking' }>
type AnswerBlock = Extract<TurnBlock, { kind: 'text' | 'tool' }>
export type TurnProcessState = 'running' | 'blocked' | 'interrupted' | 'settled'
export type AssistantTurnAnswerState = 'provisional' | 'complete' | 'interrupted' | 'empty'
export interface AssistantTurnPresentation {
  readonly processBlocks: readonly TurnRecord[]
  readonly visibleBlocks: readonly TurnBlock[]
  readonly steps: readonly FoldableStep[]
  readonly copyText: string
  readonly processState: TurnProcessState
  readonly hasOpenProcess: boolean
  readonly answerState: AssistantTurnAnswerState
}

/** One ordered pass assigns records to the log, the reply and its follow-up actions. */
export function presentAssistantTurn(turn: AssistantTurn, options: { blocked?: boolean; activeFailureKey?: string } = {}): AssistantTurnPresentation {
  const processBlocks: TurnRecord[] = []
  const steps: FoldableStep[] = []
  const visibleBlocks: TurnBlock[] = []
  const actions: AnswerBlock[] = []
  const last = turn.segments.findLast(block => block.kind !== 'text' || block.text.trim())
  const failureKey = options.activeFailureKey ?? (last?.kind === 'failure' && turn.endedWithFailure ? last.key : undefined)
  let hasOpenProcess = options.blocked === true
  let hasCard = false

  // A completed inline figure anchors adjacent prose when more tools follow. A suggestion never does.
  const pending: AnswerBlock[] = []
  const flush = (showText: boolean) => {
    for (const block of pending) {
      if (block.kind === 'tool' || showText) visibleBlocks.push(block)
      else processBlocks.push(block)
    }
    pending.length = 0
  }
  for (const segment of turn.segments) {
    const block: TurnRecord = segment.kind === 'tool' ? { ...segment, placement: toolPlacement(segment.tool) } : segment
    if (block.kind === 'text' && !block.text.trim()) continue
    if (block.kind === 'text' && !block.interim) {
      pending.push(block)
      continue
    }
    if (isPendingTool(block)) hasOpenProcess = true
    if (block.kind === 'tool' && (block.placement === 'answer' || block.placement === 'after-answer')) {
      hasCard = true
      if (block.placement === 'after-answer') actions.push(block)
      else pending.push(block)
      continue
    }
    flush(pending.some(item => item.kind === 'tool'))
    if (block.kind === 'tool' && (block.placement === 'decision' || block.placement === 'record') ||
        block.kind === 'failure' && block.key === failureKey) {
      visibleBlocks.push(block)
    } else {
      processBlocks.push(block)
      if (block.kind === 'thinking' || block.kind === 'tool' && block.placement === 'step') steps.push(block)
    }
  }
  const canPresentAnswer = turn.isFinalChunk !== false && !turn.endedWithFailure && !turn.interrupted && !hasOpenProcess
  flush(canPresentAnswer)
  visibleBlocks.push(...actions)
  const copyText = canPresentAnswer ? visibleBlocks.findLast(block => block.kind === 'text')?.text ?? '' : ''
  const hasAnswer = !!copyText || hasCard
  const answerState: AssistantTurnAnswerState = turn.interrupted === true
    ? 'interrupted'
    : !canPresentAnswer || !hasAnswer
      ? 'empty'
      : turn.live
        ? 'provisional'
        : 'complete'
  const processState: TurnProcessState = turn.endedWithFailure && !failureKey ? 'interrupted'
    : options.blocked ? 'blocked' : turn.live ? 'running' : 'settled'
  return { processBlocks, visibleBlocks, steps, copyText, hasOpenProcess, answerState, processState }
}

export function findLatestProcessTurnKey(items: readonly TimelineItem[], presentationFor = presentAssistantTurn): string | undefined {
  return items.findLast(item => item.kind === 'assistant' && presentationFor(item).processBlocks.length > 0)?.key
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
