import { captureTimelineScrollAnchor, readingOffset, resolveAnswerAnchor, type AnswerPosition } from './timeline-scroll-anchor.js'

export interface TimelineReadingPosition {
  entryId: number
  chunk?: string
  offset: number
  savedAtEntryId: number
  answer?: AnswerPosition
}

export function parseTimelineReadingPosition(raw: unknown): TimelineReadingPosition | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const { entryId, chunk, offset, savedAtEntryId, answer } = raw as TimelineReadingPosition
  if (!Number.isSafeInteger(entryId) || entryId < 1 || !Number.isFinite(offset) || !Number.isSafeInteger(savedAtEntryId) || savedAtEntryId < entryId) return undefined
  const position: TimelineReadingPosition = { entryId, offset, savedAtEntryId }
  if (chunk !== undefined) {
    if (typeof chunk !== 'string' || !chunk.startsWith('turn:')) return undefined
    position.chunk = chunk
  }
  if (answer !== undefined) {
    if (!answer || typeof answer !== 'object') return undefined
    const { key, offset, height, width } = answer
    if (typeof key !== 'string' || !key || !Number.isFinite(offset) || !Number.isFinite(height) || height <= 0 || !Number.isFinite(width) || width < 0) return undefined
    position.answer = { key, offset, height, width }
  }
  return position
}

export function captureTimelineReadingPosition(scroller: HTMLElement, latestId: number | undefined): TimelineReadingPosition | undefined {
  const anchor = captureTimelineScrollAnchor(scroller, 'reading')
  const chunk = anchor?.entryId?.startsWith('turn:') ? anchor.entryId : undefined
  const entryId = Number(chunk ? anchor?.element.dataset.entryIds?.split(',', 1)[0] : anchor?.entryId)
  if (!anchor || !Number.isSafeInteger(entryId) || entryId < 1) return undefined
  return {
    entryId, ...(chunk && { chunk }), offset: anchor.top - scroller.getBoundingClientRect().top,
    savedAtEntryId: Math.max(entryId, latestId ?? 0),
    ...(anchor.answer && { answer: anchor.answer.position }),
  }
}

export function answerReadingOffset(answer: AnswerPosition, rect: DOMRect, viewportHeight: number) {
  // At the same width the answer may simply have grown below the reader since the last visit.
  return readingOffset(viewportHeight, rect.height, answer.offset, rect.width === answer.width ? undefined : answer.height)
}

export function resolveTimelineReadingTarget(row: HTMLElement, position: TimelineReadingPosition, viewportHeight: number) {
  const answer = position.answer
  if (answer) {
    const target = resolveAnswerAnchor(row, answer)
    if (target) {
      return { ...target, answer, offset: answerReadingOffset(answer, target.rect, viewportHeight) }
    }
  }
  const rect = row.getBoundingClientRect()
  return { element: row, rect, answer: undefined, offset: readingOffset(viewportHeight, rect.height, position.offset) }
}
