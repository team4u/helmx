/**
 * Pure reading-context and scroll-return helpers for ConversationTimeline
 * (zero React/DOM deps; Fast Refresh compliant).
 */
import type { ConversationEntry, InputOrigin } from '@helmx/protocol/browser'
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
  readonly anchorOffset?: number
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

  const activeIdx = items.findIndex((item) => itemMatchesEntryId(item, activeAnchor.entryId))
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

function messageEntryIds(item: Exclude<TimelineItem, { kind: 'divider' }>): ReadonlyArray<string> {
  if (item.kind === 'assistant') return item.entryIds
  if (item.kind === 'plugin-card' && item.entries !== undefined) return item.entries.map((entry) => entry.id)
  return [item.entryId]
}

/** Count new tail messages, keeping render-key changes and prepended history out of the count. */
export function countNewTimelineMessages(
  prevItems: ReadonlyArray<TimelineItem>,
  nextItems: ReadonlyArray<TimelineItem>,
  prevEntries: ReadonlyArray<ConversationEntry> = [],
  nextEntries: ReadonlyArray<ConversationEntry> = [],
): number {
  const knownEntryIds = new Set(prevEntries.map((entry) => entry.id))
  const lastShared = nextEntries.findLastIndex((entry) => knownEntryIds.has(entry.id))
  for (let i = 0; i < lastShared; i++) knownEntryIds.add(nextEntries[i]!.id)

  // A steered input splits one assistant turn into chunks with the same entry ids.
  const seenAssistantIds = new Set<string>()
  const seenKeys = new Set<string>()
  const seenMessageIds = new Set<string>()
  for (const item of prevItems) {
    if (item.kind === 'divider') continue
    seenKeys.add(item.kind === 'assistant' ? (item.turnKey ?? item.key) : item.key)
    const seen = item.kind === 'assistant' ? seenAssistantIds : seenMessageIds
    for (const id of messageEntryIds(item)) seen.add(id)
  }
  let added = 0
  for (const item of nextItems) {
    if (item.kind === 'divider') continue
    const ids = messageEntryIds(item)
    const seen = item.kind === 'assistant' ? seenAssistantIds : seenMessageIds
    const key = item.kind === 'assistant' ? (item.turnKey ?? item.key) : item.key
    const existed = seenKeys.has(key) || ids.some((id) => seen.has(id))
    const hasNewEntry = ids.length === 0 || ids.some((id) => !knownEntryIds.has(id))
    if (!existed && hasNewEntry) added += 1
    for (const id of ids) seen.add(id)
    seenKeys.add(key)
  }
  return added
}
