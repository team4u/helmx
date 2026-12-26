import type { ConversationEntry } from '@helmx/protocol/browser'
import type { TimelineItem } from './timeline-model.js'
import { countNewTimelineMessages } from './timeline-unread-model.js'

export type ScrollMode = 'initial' | 'following' | 'reading' | 'paused' | 'restoring' | 'locating'
export const followsBottom = (mode: ScrollMode) => mode === 'initial' || mode === 'following'
export const keepsReadingPosition = (mode: ScrollMode) => mode === 'reading' || mode === 'paused'

export interface ScrollPosition { top: number; max: number }
const AT_BOTTOM = 32
const SHOW_BACK_TO_BOTTOM = 240

export function readingHistory({ mode, position }: { mode: ScrollMode; position: ScrollPosition }) {
  return !followsBottom(mode) && position.max - position.top > 48
}

export function modeAfterScroll(mode: ScrollMode, previous: ScrollPosition, { top, max }: ScrollPosition, tailTrimmed: boolean): ScrollMode {
  // Calibration owns its own scroll events. A layout clamp may arrive after the content has grown again.
  if (!keepsReadingPosition(mode) && mode !== 'following') return mode
  if (top < previous.top && max === previous.max && max - top > 1) return 'reading'
  if (mode === 'reading' && !tailTrimmed && top > previous.top && max - top <= AT_BOTTOM) return 'following'
  return mode
}

// A zero count denotes a streaming update without a new message.
export const CAUGHT_UP = { visible: false, unread: null as number | null }
export function bottomIndicator(previous: typeof CAUGHT_UP, mode: ScrollMode, distance: number, added?: number) {
  if (followsBottom(mode) || distance <= AT_BOTTOM) return CAUGHT_UP
  const unread = added === undefined ? previous.unread : (previous.unread ?? 0) + added
  const visible = distance > SHOW_BACK_TO_BOTTOM || unread !== null
  return previous.visible === visible && previous.unread === unread ? previous : { visible, unread }
}

export interface TimelineSnapshot {
  detailEntries: readonly ConversationEntry[]
  visibleItems: readonly TimelineItem[]
  lastHumanKey: string | undefined
  contentFingerprint: string
  renderedTailFingerprint: string
}

export function prependsHistory(previous: readonly ConversationEntry[], entries: readonly ConversationEntry[]) {
  const head = previous[0]?.id
  return head !== undefined && entries[0]?.id !== head && entries.some(entry => entry.id === head)
}

export function timelineUpdate(previous: TimelineSnapshot, next: TimelineSnapshot, options: {
  mode: ScrollMode; readingActive: boolean; tailTrimmed: boolean; sendingPending: boolean
}): 'follow' | number | undefined {
  const { mode, readingActive, tailTrimmed, sendingPending } = options
  if (followsBottom(mode)) return
  const followNewInput = keepsReadingPosition(mode) && (sendingPending || (!readingActive && !tailTrimmed))
  const { detailEntries: entries, visibleItems: items, lastHumanKey } = next
  const count = (messages: readonly TimelineItem[]) => countNewTimelineMessages(previous.visibleItems, messages, previous.detailEntries, entries)
  if (followNewInput && lastHumanKey !== undefined && previous.lastHumanKey !== lastHumanKey) {
    const human = items.find(item => item.key === lastHumanKey)
    if (human && count([human]) > 0) return 'follow'
  }
  const added = items === previous.visibleItems ? 0 : count(items)
  if (added || previous.contentFingerprint !== next.contentFingerprint) return added
  if (previous.renderedTailFingerprint === next.renderedTailFingerprint) return
  if (previous.detailEntries.at(-1)?.id !== entries.at(-1)?.id || !prependsHistory(previous.detailEntries, entries)) return 0
}
