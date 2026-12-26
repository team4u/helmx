/** Pure execution organization & summary model (plain .ts, zero React/DOM deps). */
import { resolveLocalizedText, type HelmxLocale } from '@helmx/protocol/browser'
import { activityTarget, publicLine } from './conversation-activity-model.js'
import { checkEditToolResult } from './edit-diff-model.js'
import { toolPlacement, toolPublicText, type ToolPlacement } from './tool-placement.js'
import { hasPendingTool, type FoldableStep, toolStatusIcon, toolSummaryText, type AssistantSegment, type AssistantTurn, type ToolTrace, type TimelineItem } from './timeline-model.js'
import type { TurnTouchedFile } from './turn-touched-files.js'

export const isToolFailed = (t: ToolTrace): boolean => t.isError || t.status === 'error'

export type TurnRecord = Exclude<AssistantSegment, { kind: 'tool' }>
  | (Extract<AssistantSegment, { kind: 'tool' }> & { placement: ToolPlacement })
export type TurnBlock = Exclude<TurnRecord, { kind: 'thinking' }>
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
  const actions: Extract<TurnBlock, { kind: 'tool' }>[] = []
  const last = turn.segments.findLast(block => block.kind !== 'text' || block.text.trim())
  const failureKey = options.activeFailureKey ?? (last?.kind === 'failure' && turn.endedWithFailure ? last.key : undefined)
  const hasOpenProcess = options.blocked === true || hasPendingTool(turn)
  let hasCard = false

  const canAnswer = turn.isFinalChunk !== false && !options.blocked
  const canStream = canAnswer && !turn.endedWithFailure && !turn.interrupted && !hasOpenProcess
  // Thinking never splits a Markdown document. A tool or a different response starts a new block.
  let prose: Extract<TurnBlock, { kind: 'text' }> | undefined
  for (const segment of turn.segments) {
    if (segment.kind === 'thinking') {
      processBlocks.push(segment)
      steps.push(segment)
      continue
    }
    if (segment.kind === 'text') {
      const { response } = segment
      if ((response.state === 'settled' && canAnswer) || (response.state === 'streaming' && canStream)) {
        if (prose?.response === response) prose.text += segment.text
        else {
          prose = { ...segment }
          visibleBlocks.push(prose)
        }
      } else if (segment.text.trim()) processBlocks.push(segment)
      continue
    }
    prose = undefined
    if (segment.kind === 'failure') {
      if (segment.key === failureKey) visibleBlocks.push(segment)
      else processBlocks.push(segment)
      continue
    }
    const block: TurnBlock = { ...segment, placement: toolPlacement(segment.tool) }
    switch (block.placement) {
      case 'step': steps.push(block); processBlocks.push(block); break
      case 'process': processBlocks.push(block); break
      case 'after-answer': hasCard = true; actions.push(block); break
      case 'answer': hasCard = true; visibleBlocks.push(block); break
      case 'decision': case 'record': visibleBlocks.push(block); break
    }
  }
  const reply = visibleBlocks.filter(block => block.kind !== 'text' || block.text.trim())
  reply.push(...actions)
  const copyText = reply.flatMap(block => block.kind === 'text' ? [block.text] : []).join('\n\n')
  const lastText = reply.findLast(block => block.kind === 'text')
  const answerState: AssistantTurnAnswerState = turn.interrupted ? 'interrupted'
    : lastText ? (lastText.response.state === 'streaming' ? 'provisional' : 'complete')
    : canStream && hasCard ? (turn.live ? 'provisional' : 'complete') : 'empty'
  const processState: TurnProcessState = turn.endedWithFailure && !failureKey ? 'interrupted'
    : options.blocked ? 'blocked' : turn.live ? 'running' : 'settled'
  return { processBlocks, visibleBlocks: reply, steps, copyText, hasOpenProcess, answerState, processState }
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
