import { captureTimelineScrollAnchor, readingOffset, resolveAnswerAnchor, type AnswerPosition } from './timeline-scroll-anchor.js'

export interface TimelineReadingPosition {
  entryId: number
  offset: number
  savedAtEntryId: number
  answer?: AnswerPosition
}

export function parseTimelineReadingPosition(raw: unknown): TimelineReadingPosition | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const { entryId, offset, savedAtEntryId, answer } = raw as TimelineReadingPosition
  if (!Number.isSafeInteger(entryId) || entryId < 1 || !Number.isFinite(offset) || !Number.isSafeInteger(savedAtEntryId) || savedAtEntryId < entryId) return undefined
  const position: TimelineReadingPosition = { entryId, offset, savedAtEntryId }
  if (answer !== undefined) {
    if (!answer || typeof answer !== 'object') return undefined
    const { index, offset, height, width } = answer
    if (!Number.isSafeInteger(index) || index < 0 || !Number.isFinite(offset) || !Number.isFinite(height) || height <= 0 || !Number.isFinite(width) || width < 0) return undefined
    position.answer = { index, offset, height, width }
  }
  return position
}

export function captureTimelineReadingPosition(scroller: HTMLElement, latestId: number | undefined): TimelineReadingPosition | undefined {
  const anchor = captureTimelineScrollAnchor(scroller, 'reading')
  const entryId = Number(anchor?.entryId)
  if (!anchor || !Number.isSafeInteger(entryId) || entryId < 1) return undefined
  return {
    entryId, offset: anchor.top - scroller.getBoundingClientRect().top,
    savedAtEntryId: Math.max(entryId, latestId ?? 0),
    ...(anchor.answer && { answer: anchor.answer.position }),
  }
}

export function resolveTimelineReadingTarget(row: HTMLElement, position: TimelineReadingPosition, viewportHeight: number) {
  const answer = position.answer
  if (answer) {
    const target = resolveAnswerAnchor(row, answer)
    if (target) {
      const { height, width } = target.rect
      // At the same width the answer may simply have grown below the reader since the last visit.
      const offset = readingOffset(viewportHeight, height, answer.offset, width === answer.width ? undefined : answer.height)
      return { ...target, offset }
    }
  }
  const rect = row.getBoundingClientRect()
  return { element: row, rect, offset: readingOffset(viewportHeight, rect.height, position.offset) }
}
