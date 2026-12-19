import { captureTimelineScrollAnchor } from './timeline-scroll-anchor.js'

export interface TimelineReadingPosition {
  entryId: number
  offset: number
  savedAtEntryId: number
}

export function parseTimelineReadingPosition(raw: unknown): TimelineReadingPosition | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const { entryId, offset, savedAtEntryId } = raw as TimelineReadingPosition
  if (!Number.isSafeInteger(entryId) || entryId < 1 || !Number.isFinite(offset) || !Number.isSafeInteger(savedAtEntryId) || savedAtEntryId < entryId) return undefined
  return { entryId, offset, savedAtEntryId }
}

export function captureTimelineReadingPosition(scroller: HTMLElement, latestId: number | undefined): TimelineReadingPosition | undefined {
  const anchor = captureTimelineScrollAnchor(scroller)
  const entryId = Number(anchor?.entryId)
  if (!anchor || !Number.isSafeInteger(entryId) || entryId < 1) return undefined
  return { entryId, offset: anchor.top - scroller.getBoundingClientRect().top, savedAtEntryId: Math.max(entryId, latestId ?? 0) }
}
