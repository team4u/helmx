/** Timeline render-containment & viewport reading-anchor pure-function layer (zero React/DOM deps). */
import { presentAssistantTurn } from './turn-presentation.js'
import { isQueuedTimelineItem } from './timeline-input.js'
import type { TimelineItem } from './timeline-model.js'

export type ContainmentBucket = 'xs' | 'sm' | 'md' | 'lg'
export const containmentClassName = (bucket: ContainmentBucket): string => `tl-cv-${bucket}`

const DEFAULT_CHARS_PER_LINE = 64
const MIN_CHARS_PER_LINE = 18
const AVG_MIXED_CHAR_WIDTH_PX = 14.9
const MAX_TIMELINE_INNER_PX = 960
const NARROW_CONTAINER_THRESHOLD_PX = 680
const LINE_HEIGHT_PX = 23
const TOOL_ROW_PX = 30
const HUMAN_CHROME_PX = 42
const TURN_CHROME_PX = 48
const ATTACHMENT_PX = 34

export interface ContainmentEstimateOptions {
  presentationFor?: typeof presentAssistantTurn
  containerWidthPx?: number
  charsPerLine?: number
}

export function resolveCharsPerLine(containerWidthPx?: number): number {
  if (containerWidthPx === undefined || !Number.isFinite(containerWidthPx) || containerWidthPx <= 0) return DEFAULT_CHARS_PER_LINE
  const pad = containerWidthPx <= NARROW_CONTAINER_THRESHOLD_PX ? 28 : 48
  const contentWidth = Math.min(MAX_TIMELINE_INNER_PX, Math.max(200, containerWidthPx - pad))
  return Math.max(MIN_CHARS_PER_LINE, Math.min(DEFAULT_CHARS_PER_LINE, Math.round(contentWidth / AVG_MIXED_CHAR_WIDTH_PX)))
}

const bucketByHeight = (px: number): ContainmentBucket => (px <= 160 ? 'sm' : px <= 480 ? 'md' : 'lg')

export function estimateContainmentBucket(item: TimelineItem, options?: ContainmentEstimateOptions): ContainmentBucket {
  if (item.kind === 'divider') return 'xs'
  if (item.kind === 'plugin-card') return 'xs'
  const cpl = options?.charsPerLine !== undefined && Number.isFinite(options.charsPerLine) && options.charsPerLine > 0
    ? options.charsPerLine
    : resolveCharsPerLine(options?.containerWidthPx)
  if (item.kind === 'human') {
    const lines = Math.max(1, Math.ceil(item.text.length / cpl))
    const imageCount = item.attachments?.filter(attachment => attachment.mimeType?.startsWith('image/')).length ?? 0
    const fileCount = (item.attachments?.length ?? 0) - imageCount
    const attachmentHeight = fileCount * ATTACHMENT_PX + imageCount * (imageCount === 1 ? 240 : 140)
    return bucketByHeight(lines * LINE_HEIGHT_PX + attachmentHeight + HUMAN_CHROME_PX)
  }
  // Offscreen history reserves one disclosure for the entire process, regardless of its length.
  const { answer, process } = (options?.presentationFor ?? presentAssistantTurn)(item)
  let chars = 0, rows = process.length ? 1 : 0
  for (const seg of answer) {
    if (seg.kind === 'text') chars += seg.text.length
    else rows += 1
  }
  return bucketByHeight((chars === 0 ? 0 : Math.ceil(chars / cpl)) * LINE_HEIGHT_PX + rows * TOOL_ROW_PX + TURN_CHROME_PX)
}

// Steered fragments share the same persisted entries. The preceding input gives each its own stable key.
export const timelineAnchorId = (item: TimelineItem): string =>
  item.kind === 'assistant' && item.turnKey ? item.key : String((item.kind === 'assistant' ? item.entryIds[0] : item.entryId) ?? item.key)

export interface ContainmentExclusions extends ContainmentEstimateOptions {
  releasedEntryIds: ReadonlySet<string>
  latestAssistantKey?: string
}

export function matchesElementEntryId(el: HTMLElement, targetId: string): boolean {
  if (el.dataset.entryId === targetId) return true
  const multi = el.dataset.entryIds
  return multi !== undefined && multi !== '' && multi.split(',').includes(targetId)
}

function isTimelineItemReleased(item: TimelineItem, released: ReadonlySet<string>): boolean {
  if (released.has(timelineAnchorId(item))) return true
  if (item.kind === 'assistant') return item.entryIds.some((id) => released.has(String(id)))
  if (item.kind === 'plugin-card' && item.entries !== undefined) return item.entries.some((e) => released.has(String(e.id)))
  return false
}

export function resolveContainmentClass(item: TimelineItem, exclusions: ContainmentExclusions, enabled: boolean): string {
  if (!enabled || isQueuedTimelineItem(item)) return ''
  if (item.kind === 'assistant' && (item.live || item.key === exclusions.latestAssistantKey)) return ''
  if (isTimelineItemReleased(item, exclusions.releasedEntryIds)) return ''
  return containmentClassName(estimateContainmentBucket(item, exclusions))
}

export function supportsTimelineContainment(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof CSS !== 'undefined' &&
    typeof CSS.supports === 'function' &&
    CSS.supports('content-visibility', 'auto') &&
    CSS.supports('contain-intrinsic-size', 'auto 120px')
  )
}
