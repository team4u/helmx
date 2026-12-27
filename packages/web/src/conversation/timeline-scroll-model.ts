import { sameJsonValue, type ConversationEntry, type ConversationLive, type ConversationSummary } from '@helmx/protocol/browser'
import type { TimelineItem } from './timeline-model.js'
import { newTimelineMessages } from './timeline-unread-model.js'

export type ScrollMode = 'initial' | 'following' | 'reading' | 'paused' | 'restoring' | 'locating'
export const followsBottom = (mode: ScrollMode) => mode === 'initial' || mode === 'following'
export const keepsReadingPosition = (mode: ScrollMode) => mode === 'reading' || mode === 'paused'

export interface ScrollPosition { top: number; max: number }
const AT_BOTTOM = 32
const SHOW_BACK_TO_BOTTOM = 240

export type ScrollEvent = 'open' | 'follow' | 'inspect' | 'locate' | 'restore' | 'read' | 'input' | 'settled' | 'disconnect'
  | { type: 'scroll'; previous: ScrollPosition; position: ScrollPosition; tailTrimmed: boolean }

export function nextScrollMode(mode: ScrollMode, event: ScrollEvent): ScrollMode {
  switch (event) {
    case 'open': return 'initial'
    case 'follow': return 'following'
    case 'inspect': return 'paused'
    case 'locate': return 'locating'
    case 'restore': return 'restoring'
    case 'read': return 'reading'
    case 'input': return mode === 'following' ? mode : 'reading'
    case 'settled': return mode === 'initial' ? 'following' : 'reading'
    case 'disconnect': return mode === 'locating' || mode === 'restoring' ? 'reading' : mode
    default: {
      // Calibration owns its own scroll events. Layout can clamp top before delivering a scroll.
      if (!keepsReadingPosition(mode) && mode !== 'following') return mode
      const { previous, position: { top, max }, tailTrimmed } = event
      if (top < previous.top && max === previous.max && max - top > 1) return 'reading'
      if (mode === 'reading' && !tailTrimmed && top > previous.top && max - top <= AT_BOTTOM) return 'following'
      return mode
    }
  }
}

// A zero count denotes a streaming update without a new message.
export const CAUGHT_UP = { visible: false, unread: null as number | null }
export function bottomIndicator(previous: typeof CAUGHT_UP, mode: ScrollMode, distance: number, added?: number, locating = false) {
  if (followsBottom(mode) || distance <= AT_BOTTOM) return CAUGHT_UP
  const unread = added === undefined ? previous.unread : (previous.unread ?? 0) + added
  const visible = locating || distance > SHOW_BACK_TO_BOTTOM || unread !== null
  return previous.visible === visible && previous.unread === unread ? previous : { visible, unread }
}

export interface TimelineSnapshot {
  detailEntries: readonly ConversationEntry[]
  visibleItems: readonly TimelineItem[]
  lastHumanKey?: string
  tailTrimmed: boolean
  status: ConversationSummary['status']
  compacting: boolean
  live?: ConversationLive
  ready: boolean
  readingActive: boolean
  sendingPending: boolean
  latestEntryId: number
  lastReset: number
}

export function prependsHistory(previous: readonly ConversationEntry[], entries: readonly ConversationEntry[]) {
  const head = previous[0]?.id
  return head !== undefined && entries[0]?.id !== head && entries.some(entry => entry.id === head)
}

export type TimelineUpdate = 'follow' | 'reload' | { added: number } | undefined

export function timelineUpdate(previous: TimelineSnapshot | undefined, next: TimelineSnapshot, mode: ScrollMode): TimelineUpdate {
  const { readingActive, sendingPending, detailEntries, visibleItems, lastHumanKey } = next
  if (readingActive && previous?.latestEntryId && next.lastReset > previous.latestEntryId) return next.tailTrimmed ? 'reload' : 'follow'
  if (sendingPending && !previous?.sendingPending) return 'follow'
  // Paging through history (including the page that closes the gap) is not a live delivery.
  if (followsBottom(mode) || !previous?.ready || !next.ready || previous.tailTrimmed || next.tailTrimmed) return
  const added = newTimelineMessages(previous.visibleItems, visibleItems, previous.detailEntries, detailEntries)
  if (keepsReadingPosition(mode) && (sendingPending || !readingActive) && lastHumanKey !== previous.lastHumanKey &&
    added.some(item => item.key === lastHumanKey)) return 'follow'
  if (added.length || previous.status !== next.status || previous.compacting !== next.compacting || previous.live?.updatedAt !== next.live?.updatedAt || !sameJsonValue(previous.live, next.live)) {
    return { added: added.length }
  }
  const tail = visibleItems.at(-1)
  if (tail?.kind !== 'assistant') return
  if (detailEntries.at(-1)?.id !== previous.detailEntries.at(-1)?.id) return { added: 0 }
  // Only a live external trace can deliver progress without changing the entries or live frame.
  const prior = previous.visibleItems.at(-1)
  if (tail.live && prior?.kind === 'assistant' && detailEntries === previous.detailEntries &&
    !sameJsonValue(tail.segments, prior.segments)) return { added: 0 }
}
