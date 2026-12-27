import { ToolTiming } from './timeline-timing.js'
import type { AssistantSegment, AssistantTurn, ProcessRange, TimelineItem } from './timeline-model.js'
import { isStepPlacement, isToolFailed, toolPlacement, type ToolPlacement } from './tool-placement.js'

type ToolSegment = Extract<AssistantSegment, { kind: 'tool' }>
export type ToolRecord<P extends ToolPlacement = ToolPlacement> = P extends ToolPlacement ? ToolSegment & { placement: P } : never
type TextSegment = Extract<AssistantSegment, { kind: 'text' }>
type TextBlock = TextSegment & { parts?: TextSegment[] }
type MessageBlock = TextBlock | Extract<AssistantSegment, { kind: 'failure' }>
export type ProcessStep = Extract<AssistantSegment, { kind: 'thinking' }> | ToolRecord<'step' | 'log'>
export type ProcessRecord = ProcessRange | ProcessStep | MessageBlock | ToolRecord<'process'>
export type AnswerBlock = MessageBlock | ToolRecord<'record' | 'decision' | 'answer' | 'after-answer'>
export type TurnBlock = AnswerBlock | ToolRecord<'process'>

export interface AssistantTurnPresentation {
  readonly process: readonly ProcessRecord[]
  readonly answer: readonly AnswerBlock[]
  readonly copyText: string
  readonly lastText?: TextBlock
  readonly processState: 'running' | 'blocked' | 'interrupted' | 'settled'
  readonly busy: boolean
  readonly answerState: 'provisional' | 'complete' | 'interrupted' | 'empty'
}

/** Only execution steps participate in next/previous navigation and step timing. */
export function isProcessStep(record: ProcessRecord | AnswerBlock): record is ProcessStep {
  return record.kind === 'thinking' || (record.kind === 'tool' && isStepPlacement(record.placement))
}

/** Resolve the current record by identity, even if a receipt has moved it into the answer. */
export function resolveTurnDetail(view: AssistantTurnPresentation, key: string) {
  const record = view.process.find(item => item.key === key)
  if (!record) {
    for (const block of view.answer) {
      // The open note keeps its own text when several fragments become one Markdown document.
      const item = block.kind === 'text' && block.parts ? block.parts.find(part => part.key === key) : block
      if (item?.key === key) return { record: item }
    }
    return
  }
  if (record.kind === 'range') return
  if (!isProcessStep(record)) return { record }
  const steps = view.process.filter(isProcessStep)
  return { record, steps, index: steps.indexOf(record) }
}

// Missing receipts describe incomplete history. A later settled reply proves those calls no longer block it.
function hasPendingTool(turn: AssistantTurn): boolean {
  let answered = false
  for (let i = turn.segments.length - 1; i >= 0; i--) {
    const segment = turn.segments[i]!
    if (segment.kind === 'text' && segment.response.state === 'settled' && segment.text.trim()) answered = true
    if (segment.kind === 'tool' && (segment.tool.status === 'running' || (!answered && segment.tool.status === 'unknown'))) return true
  }
  return false
}

/** Resolve every tool once, before any surface selects a window or groups Markdown. */
export function* turnRecords(turn: AssistantTurn) {
  for (const segment of turn.segments) {
    if (segment.kind === 'tool') {
      const record: ToolRecord = { ...segment, placement: toolPlacement(segment.tool) }
      yield record
    } else yield segment
  }
}

/** A response owns its Markdown even across thoughts. A tool or failure ends a contiguous block. */
export function presentAssistantTurn(turn: AssistantTurn, options: { blocked?: boolean; working?: boolean; activeFailureKey?: string } = {}): AssistantTurnPresentation {
  const process: ProcessRecord[] = []
  const answer: AnswerBlock[] = []
  const actions: ToolRecord<'after-answer'>[] = []
  const last = turn.segments.findLast(block => block.kind !== 'text' || block.text.trim())
  const failureKey = options.activeFailureKey ?? (last?.kind === 'failure' && turn.endedWithFailure ? last.key : undefined)
  const hasOpenProcess = options.blocked === true || hasPendingTool(turn)
  const canAnswer = turn.isFinalChunk !== false && !options.blocked
  const canStream = canAnswer && !turn.endedWithFailure && !turn.interrupted && !hasOpenProcess
  let busy = turn.live || hasOpenProcess || !!options.working
  let hasCard = false
  let prose: TextBlock | undefined
  const endProse = () => {
    if (prose?.text.trim()) answer.push(prose)
    prose = undefined
  }
  for (const segment of turnRecords(turn)) {
    if (segment.kind === 'thinking') {
      busy ||= !!segment.thinking.active
      process.push(segment)
      continue
    }
    if (segment.kind === 'text') {
      const { response } = segment
      if (response !== prose?.response) endProse()
      if ((response.state === 'settled' && canAnswer) || (response.state === 'streaming' && canStream)) {
        if (prose) {
          const parts: TextSegment[] = prose.parts ?? [prose]
          parts.push(segment)
          prose = { ...prose, text: prose.text + segment.text, parts }
        } else prose = segment
      } else if (segment.text.trim()) process.push(segment)
      continue
    }
    endProse()
    if (segment.kind === 'range') {
      process.push(segment)
      continue
    }
    if (segment.kind === 'failure') {
      if (segment.key === failureKey) answer.push(segment)
      else process.push(segment)
      continue
    }
    switch (segment.placement) {
      case 'step': case 'log': case 'process': process.push(segment); break
      case 'after-answer': hasCard = true; actions.push(segment); break
      case 'answer': hasCard = true; answer.push(segment); break
      case 'decision': case 'record': answer.push(segment); break
    }
  }
  endProse()
  answer.push(...actions)
  const text = answer.filter(block => block.kind === 'text')
  const copyText = text.map(block => block.text).join('\n\n')
  const lastText = turn.interrupted ? process.findLast(block => block.kind === 'text') : text.at(-1)
  const answerState = turn.interrupted ? 'interrupted'
    : lastText ? (lastText.response.state === 'streaming' ? 'provisional' : 'complete')
    : canStream && hasCard ? (turn.live ? 'provisional' : 'complete') : 'empty'
  const processState = turn.endedWithFailure && !failureKey ? 'interrupted'
    : options.blocked ? 'blocked' : turn.live ? 'running' : 'settled'
  return { process, answer, copyText, lastText, busy, answerState, processState }
}

export function findLatestProcessTurnKey(items: readonly TimelineItem[], presentationFor = presentAssistantTurn): string | undefined {
  return items.findLast(item => item.kind === 'assistant' && presentationFor(item).process.length > 0)?.key
}

export interface ProcessSummary {
  stepCount: number
  thinkingCount: number
  toolCount: number
  errorCount: number
  runningCount: number
  modelDurationMs?: number
  toolDurationMs?: number
  toolWallDurationMs?: number
}

export function summarizeProcess(records: readonly ProcessRecord[]): ProcessSummary {
  let thinkingCount = 0, toolCount = 0, errorCount = 0, runningCount = 0, modelSum = 0
  const timing = new ToolTiming()
  let through = 0
  for (const step of records) {
    if (step.kind === 'range') {
      through = step.throughEntryId
      toolCount += step.toolCount
      thinkingCount += step.thinkingCount
      continue
    }
    if (step.kind !== 'tool' && step.kind !== 'thinking') continue
    if (step.kind === 'thinking') {
      thinkingCount += 1
      const m = step.thinking.responseDurationMs
      if (typeof m === 'number' && Number.isFinite(m) && m > 0) modelSum += m
      continue
    }
    if (step.tool.inputEntryId && step.tool.inputEntryId <= through) continue
    toolCount += 1
    if (isToolFailed(step.tool)) errorCount += 1
    if (step.tool.status === 'running') runningCount += 1
    if (isProcessStep(step)) timing.record(step.tool.durationMs, step.tool.endedAt)
  }
  const toolWallDurationMs = timing.wall
  return {
    stepCount: thinkingCount + toolCount,
    thinkingCount,
    toolCount,
    errorCount,
    runningCount,
    ...(modelSum > 0 ? { modelDurationMs: modelSum } : {}),
    ...(timing.total ? { toolDurationMs: timing.total } : {}),
    ...(toolWallDurationMs !== undefined ? { toolWallDurationMs } : {}),
  }
}
