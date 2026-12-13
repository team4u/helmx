/**
 * Pure reading-context and scroll-return helpers for ConversationTimeline
 * (zero React/DOM deps; Fast Refresh compliant).
 */
import type { InputOrigin } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import {
  extractAssistantTurnHeadings,
  summarizeOutlineText,
  type ExtractedTurnHeading,
  type OutlineAnchor,
} from './outline-model.js'
import { timelineAnchorId } from './timeline-containment-model.js'
import type { AssistantTurn, HumanInputItem, TimelineItem } from './timeline-model.js'

export interface ActiveReadingQuestion {
  readonly entryId: string
  readonly turnIndex: number
  readonly summary: string
  readonly origin: InputOrigin
}

export interface ActiveReadingContext {
  readonly activeEntryId: string
  readonly question?: ActiveReadingQuestion
  readonly turnAnchorId?: string
  readonly turnHeadings: ReadonlyArray<ExtractedTurnHeading>
  readonly activeHeadingIndex?: number
  readonly activeHeadingText?: string
}

export interface ReadingReturnPoint {
  readonly scrollTop: number
  readonly entryId?: string
  readonly headingIndex?: number
  readonly wasAtBottom: boolean
  readonly label?: string
}

function itemMatchesEntryId(item: TimelineItem, entryId: string): boolean {
  if (timelineAnchorId(item) === entryId) return true
  if (item.kind === 'assistant') return item.entryIds.includes(entryId)
  if (item.kind === 'plugin-card' && item.entries !== undefined) {
    return item.entries.some((entry) => entry.id === entryId)
  }
  return false
}

/**
 * Derive the current question and active long-reply heading context from visible timeline items
 * and the current reading anchor.
 */
export function resolveActiveReadingContext(
  items: ReadonlyArray<TimelineItem>,
  activeAnchor: OutlineAnchor | undefined,
  t: WebMessageTranslator,
): ActiveReadingContext | undefined {
  if (items.length === 0 || activeAnchor === undefined) return undefined

  let activeIdx = items.findIndex((item) => itemMatchesEntryId(item, activeAnchor.entryId))
  if (activeIdx < 0) return undefined

  let humanTurnIndex = 0
  let latestHuman: { item: HumanInputItem; turnIndex: number } | undefined
  let latestHumanOrigin: { item: HumanInputItem; turnIndex: number } | undefined

  for (let i = 0; i <= activeIdx; i++) {
    const item = items[i]!
    if (item.kind === 'human') {
      humanTurnIndex += 1
      latestHuman = { item, turnIndex: humanTurnIndex }
      if (item.origin === 'human') {
        latestHumanOrigin = { item, turnIndex: humanTurnIndex }
      }
    } else if (item.kind === 'divider') {
      latestHuman = undefined
      latestHumanOrigin = undefined
    }
  }

  const chosenHuman = latestHumanOrigin ?? latestHuman
  const question: ActiveReadingQuestion | undefined =
    chosenHuman !== undefined
      ? {
          entryId: chosenHuman.item.entryId,
          turnIndex: chosenHuman.turnIndex,
          summary: summarizeOutlineText(
            chosenHuman.item.text,
            chosenHuman.item.attachments?.length ?? 0,
            t,
            chosenHuman.item.references,
          ),
          origin: chosenHuman.item.origin,
        }
      : undefined

  const activeItem = items[activeIdx]!
  let turnHeadings: ReadonlyArray<ExtractedTurnHeading> = []
  let turnAnchorId: string | undefined
  let activeHeadingIndex: number | undefined
  let activeHeadingText: string | undefined

  if (activeItem.kind === 'assistant') {
    const turn: AssistantTurn = activeItem
    turnAnchorId = timelineAnchorId(turn)
    turnHeadings = extractAssistantTurnHeadings(turn)
    if (activeAnchor.headingIndex !== undefined && turnHeadings.length > 0) {
      const matched = turnHeadings.find((h) => h.headingIndex === activeAnchor.headingIndex)
      if (matched !== undefined) {
        activeHeadingIndex = matched.headingIndex
        activeHeadingText = matched.text
      }
    }
  }

  return {
    activeEntryId: activeAnchor.entryId,
    ...(question !== undefined ? { question } : {}),
    ...(turnAnchorId !== undefined ? { turnAnchorId } : {}),
    turnHeadings,
    ...(activeHeadingIndex !== undefined ? { activeHeadingIndex } : {}),
    ...(activeHeadingText !== undefined ? { activeHeadingText } : {}),
  }
}

/** Count newly added messages / turns between two timeline snapshots while scrolled up. */
export function countNewTimelineMessages(
  prevItems: ReadonlyArray<TimelineItem>,
  nextItems: ReadonlyArray<TimelineItem>,
): number {
  if (nextItems.length <= prevItems.length) return 0
  const prevKeys = new Set(prevItems.map((item) => item.key))
  let added = 0
  for (const item of nextItems) {
    if (!prevKeys.has(item.key)) added += 1
  }
  return added
}
