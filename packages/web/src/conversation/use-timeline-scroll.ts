/**
 * Scroll-follow, keep-alive Activity wake scroll restoration,
 * ResizeObserver width/bottom tracking, and SWR scroll-anchor preservation hook for ConversationTimeline.
 * Outline reading-anchor tracking and jump-lock logic live in use-timeline-outline-tracking.ts.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type * as React from 'react'
import type { ConversationEntry } from '@helmx/protocol/browser'
import { useStableCallback } from '../lib/use-stable-callback.js'
import type { OutlineAnchor } from './outline-model.js'
import { countNewTimelineMessages, type ReadingReturnPoint } from './reading-context-model.js'
import { OUTLINE_BOTTOM_ZONE_PX, matchesElementEntryId, resolveCharsPerLine } from './timeline-containment-model.js'
import type { TimelineItem } from './timeline-model.js'
import { captureTimelineScrollAnchor, restoreTimelineScrollAnchor, type TimelineScrollAnchor } from './timeline-scroll-anchor.js'
import {
  calibrateAnchorAfterSmoothScroll,
  calibrateInitialStickToBottom,
  type AnchorAlignment,
} from './timeline-scroll-calibration.js'
import { TURN_HEADING_SELECTOR, useTimelineOutlineTracking, type TimelineOutlineScrollRequest } from './use-timeline-outline-tracking.js'

export type { TimelineOutlineScrollRequest }

function findReturnTarget(
  inner: HTMLElement | null,
  point: Pick<ReadingReturnPoint, 'entryId' | 'headingIndex'>,
): HTMLElement | null {
  if (inner === null || point.entryId === undefined) return null
  for (const row of inner.querySelectorAll<HTMLElement>('[data-entry-id]')) {
    if (!matchesElementEntryId(row, point.entryId)) continue
    if (point.headingIndex !== undefined) {
      const heading = row.querySelectorAll<HTMLElement>(TURN_HEADING_SELECTOR)[point.headingIndex]
      if (heading !== undefined) return heading
    }
    return row
  }
  return null
}

/** Keys that count as the user taking over the scroll position (releases the outline jump lock). */
const JUMP_LOCK_RELEASE_KEYS: ReadonlySet<string> = new Set([
  'ArrowUp',
  'ArrowDown',
  'PageUp',
  'PageDown',
  'Home',
  'End',
  ' ',
])

export interface UseTimelineScrollOptions {
  conversationId: number
  detailEntries: ReadonlyArray<ConversationEntry>
  visibleItems: ReadonlyArray<TimelineItem>
  detailsReady: boolean
  isWorking: boolean
  isError?: boolean
  hasLiveTurn: boolean
  contentFingerprint: string
  renderedTailFingerprint: string
  lastHumanKey: string | undefined
  anchorSignature: string
  highlightedEntry: { conversationId: number; entryId: string } | null
  outlineScrollRequest?: TimelineOutlineScrollRequest | null
  /** Whether the outline popover is currently open; skips `getBoundingClientRect()` anchor scans while closed. */
  outlineOpen?: boolean
  /**
   * Reading-position outline activation: the last anchor past the reading baseline, refined to the exact H1~H3
   * heading inside the active assistant turn (headingIndex) — or to the clicked card right after an outline jump.
   * `undefined` while the timeline has no anchors.
   */
  onActiveOutlineChange?: (anchor: OutlineAnchor | undefined) => void
  onConversationSwitch: () => void
  fetchEarlierEntries: (conversationId: number) => Promise<void>
}

export interface UseTimelineScrollResult {
  scrollRef: React.RefObject<HTMLDivElement | null>
  innerRef: React.RefObject<HTMLDivElement | null>
  bottomRef: React.RefObject<HTMLDivElement | null>
  errorNoticeRef: React.RefObject<HTMLDivElement | null>
  charsPerLine: number
  loadingOlder: boolean
  localHighlightEntryId: string | null
  readingAnchor: OutlineAnchor | undefined
  isScrolledAway: boolean
  questionOutOfView: boolean
  returnPoint: ReadingReturnPoint | null
  showScrollBottom: boolean
  hasUnreadScrollUpdates: boolean
  unreadMessageCount: number
  highlightScrollRef: (node: HTMLDivElement | null) => void
  scrollToBottomAndFollow: () => void
  loadEarlierEntries: () => void
  captureBeforeEntriesCommit: (nextConversationId: number, nextEntries: ReadonlyArray<ConversationEntry>) => void
  captureReturnPoint: (label?: string) => void
  restoreReturnPoint: () => void
  dismissReturnPoint: () => void
  jumpToTimelineAnchor: (target: { entryId: string; headingIndex?: number; cardId?: string; captureReturn?: boolean }) => void
  syncActiveQuestionEntryId: (entryId: string | undefined) => void
}

export function useTimelineScroll({
  conversationId,
  detailEntries,
  visibleItems,
  detailsReady,
  isWorking,
  isError = false,
  hasLiveTurn,
  contentFingerprint,
  renderedTailFingerprint,
  lastHumanKey,
  anchorSignature,
  highlightedEntry,
  outlineScrollRequest,
  outlineOpen = true,
  onActiveOutlineChange,
  onConversationSwitch,
  fetchEarlierEntries,
}: UseTimelineScrollOptions): UseTimelineScrollResult {
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [showScrollBottom, setShowScrollBottom] = useState(false)
  const [hasUnreadScrollUpdates, setHasUnreadScrollUpdates] = useState(false)
  const [unreadMessageCount, setUnreadMessageCount] = useState(0)
  const [isScrolledAway, setIsScrolledAway] = useState(false)
  const [questionOutOfView, setQuestionOutOfView] = useState(false)
  const [returnPoint, setReturnPoint] = useState<ReadingReturnPoint | null>(null)
  const [charsPerLine, setCharsPerLine] = useState<number>(() =>
    resolveCharsPerLine(typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : undefined),
  )

  const scrollRef = useRef<HTMLDivElement | null>(null)
  const innerRef = useRef<HTMLDivElement | null>(null)
  const bottomRef = useRef<HTMLDivElement | null>(null)
  const errorNoticeRef = useRef<HTMLDivElement | null>(null)
  const mountedRef = useRef(true)
  const stickToBottomRef = useRef(true)
  const programmaticBottomScrollRef = useRef(false)
  const hasUnreadUpdatesRef = useRef(false)
  const loadingOlderRef = useRef(false)
  const activeQuestionEntryIdRef = useRef<string | undefined>(undefined)
  const readingAnchorRef = useRef<OutlineAnchor | undefined>(undefined)
  const lastScrollTopRef = useRef(0)
  const prevReadingSnapshotRef = useRef<{
    fingerprint: string
    renderedTailFingerprint: string
    items: ReadonlyArray<TimelineItem>
    entries: ReadonlyArray<ConversationEntry>
    lastHumanKey: string | undefined
  } | null>(null)
  const loadEarlierRafRef = useRef(0)
  const loadEarlierGenRef = useRef(0)
  const activeCalibrationRef = useRef<{
    conversationId: number
    kind: 'anchor' | 'initial-bottom'
    cancel: () => void
  } | null>(null)
  const prevConvIdRef = useRef(conversationId)
  const prevDetailEntriesRef = useRef(detailEntries)
  const swrAnchorRef = useRef<{ entries: ReadonlyArray<ConversationEntry>; anchor: TimelineScrollAnchor } | null>(null)
  const initialBottomRef = useRef<{ active: boolean; consumed: boolean }>({ active: false, consumed: false })
  const conversationInitRef = useRef<number | null>(null)
  const wakeScrollTopRef = useRef<number | null>(null)

  const notifySwitch = useStableCallback(onConversationSwitch)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (loadEarlierRafRef.current !== 0) {
        cancelAnimationFrame(loadEarlierRafRef.current)
        loadEarlierRafRef.current = 0
      }
    }
  }, [])

  const syncQuestionVisibility = useCallback((scroller: HTMLElement): void => {
    const qId = activeQuestionEntryIdRef.current
    const inner = innerRef.current
    const distanceFromBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight
    const scrolledAway = !initialBottomRef.current.active && !stickToBottomRef.current && distanceFromBottom > 48
    setIsScrolledAway((prev) => (prev === scrolledAway ? prev : scrolledAway))
    if (!scrolledAway || qId === undefined || inner === null) {
      setQuestionOutOfView((prev) => (prev ? false : prev))
      return
    }
    let qEl: HTMLElement | null = null
    for (const el of inner.querySelectorAll<HTMLElement>('[data-entry-id]')) {
      if (matchesElementEntryId(el, qId)) {
        qEl = el
        break
      }
    }
    if (qEl === null) {
      setQuestionOutOfView((prev) => (prev ? false : prev))
      return
    }
    const scrollerTop = scroller.getBoundingClientRect().top
    const out = qEl.getBoundingClientRect().bottom <= scrollerTop + 40
    setQuestionOutOfView((prev) => (prev === out ? prev : out))
  }, [])

  const syncScrollBottomVisibility = useCallback((el: HTMLElement): void => {
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    if (distanceFromBottom <= OUTLINE_BOTTOM_ZONE_PX) {
      programmaticBottomScrollRef.current = false
    }
    if (distanceFromBottom <= 32) {
      hasUnreadUpdatesRef.current = false
      setHasUnreadScrollUpdates(false)
      setUnreadMessageCount(0)
    }
    const visible =
      !initialBottomRef.current.active &&
      !programmaticBottomScrollRef.current &&
      (distanceFromBottom > OUTLINE_BOTTOM_ZONE_PX || (hasUnreadUpdatesRef.current && distanceFromBottom > 32))
    setShowScrollBottom((prev) => (prev === visible ? prev : visible))
    syncQuestionVisibility(el)
  }, [syncQuestionVisibility])

  const stopFollowingBottom = useCallback((): void => {
    stickToBottomRef.current = false
    programmaticBottomScrollRef.current = false
    initialBottomRef.current.consumed = true
    if (activeCalibrationRef.current?.kind === 'initial-bottom') activeCalibrationRef.current.cancel()
  }, [])

  const armScrollCalibration = useCallback(
    (target: HTMLElement, alignment: AnchorAlignment): void => {
      const scroller = scrollRef.current ?? target.closest<HTMLElement>('.timeline-scroll')
      if (scroller === null) return
      stopFollowingBottom()
      activeCalibrationRef.current?.cancel()
      activeCalibrationRef.current = {
        conversationId,
        kind: 'anchor',
        cancel: calibrateAnchorAfterSmoothScroll({ scroller, target, alignment }),
      }
    },
    [conversationId, stopFollowingBottom],
  )

  // Reset conversation-level scroll state BEFORE outline tracking / locate effects run
  // so initial deep-link or same-render outline jumps are never clobbered by conversation init.
  useEffect(() => {
    if (conversationInitRef.current !== conversationId) {
      conversationInitRef.current = conversationId
      loadEarlierGenRef.current += 1
      if (loadEarlierRafRef.current !== 0) {
        cancelAnimationFrame(loadEarlierRafRef.current)
        loadEarlierRafRef.current = 0
      }
      loadingOlderRef.current = false
      setLoadingOlder(false)
      stickToBottomRef.current = true
      programmaticBottomScrollRef.current = false
      hasUnreadUpdatesRef.current = false
      lastScrollTopRef.current = 0
      prevReadingSnapshotRef.current = null
      initialBottomRef.current.active = false
      initialBottomRef.current.consumed = false
      notifySwitch()
      setShowScrollBottom(false)
      setHasUnreadScrollUpdates(false)
      setUnreadMessageCount(0)
      setIsScrolledAway(false)
      setQuestionOutOfView(false)
      setReturnPoint(null)
    }
    const ownedConversationId = conversationId
    return () => {
      const active = activeCalibrationRef.current
      if (active !== null && active.conversationId === ownedConversationId) {
        active.cancel()
        activeCalibrationRef.current = null
      }
      if (loadEarlierRafRef.current !== 0) {
        cancelAnimationFrame(loadEarlierRafRef.current)
        loadEarlierRafRef.current = 0
      }
    }
  }, [conversationId, notifySwitch])

  const captureReturnPoint = useCallback((label?: string): void => {
    const el = scrollRef.current
    if (el === null) return
    if (el.scrollHeight <= el.clientHeight + 24) return
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    const wasAtBottom = stickToBottomRef.current || distanceFromBottom <= 32
    const anchor = readingAnchorRef.current
    const target = anchor !== undefined ? findReturnTarget(innerRef.current, anchor) : null
    const anchorOffset = target === null ? undefined : target.getBoundingClientRect().top - el.getBoundingClientRect().top
    setReturnPoint({
      scrollTop: el.scrollTop,
      ...(anchor?.entryId !== undefined ? { entryId: anchor.entryId } : {}),
      ...(anchor?.headingIndex !== undefined ? { headingIndex: anchor.headingIndex } : {}),
      ...(anchorOffset !== undefined ? { anchorOffset } : {}),
      wasAtBottom,
      ...(label !== undefined ? { label } : {}),
    })
  }, [])

  const {
    localHighlightEntryId,
    readingAnchor,
    scheduleActivation,
    releaseOutlineJumpLock,
    jumpToOutlineTarget,
  } = useTimelineOutlineTracking({
    conversationId,
    scrollRef,
    innerRef,
    anchorSignature,
    outlineScrollRequest,
    outlineOpen,
    initialBottomActiveRef: initialBottomRef,
    stickToBottomRef,
    onActiveOutlineChange,
    onBeforeOutlineJump: captureReturnPoint,
    armScrollCalibration,
  })
  readingAnchorRef.current = readingAnchor

  const scrollToBottomAndFollow = useCallback((): void => {
    activeCalibrationRef.current?.cancel()
    activeCalibrationRef.current = null
    initialBottomRef.current.active = false
    initialBottomRef.current.consumed = true
    stickToBottomRef.current = true
    programmaticBottomScrollRef.current = true
    hasUnreadUpdatesRef.current = false
    releaseOutlineJumpLock()
    setShowScrollBottom(false)
    setHasUnreadScrollUpdates(false)
    setUnreadMessageCount(0)
    setIsScrolledAway(false)
    setQuestionOutOfView(false)
    setReturnPoint(null)
    const el = scrollRef.current
    if (el === null) return
    if (typeof el.scrollTo === 'function') {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
    } else {
      el.scrollTop = el.scrollHeight
    }
    if (el.scrollHeight - el.scrollTop - el.clientHeight <= OUTLINE_BOTTOM_ZONE_PX) {
      programmaticBottomScrollRef.current = false
    }
    lastScrollTopRef.current = el.scrollTop
  }, [releaseOutlineJumpLock])

  const restoreReturnPoint = useCallback((): void => {
    const point = returnPoint
    if (point === null) return
    setReturnPoint(null)
    if (point.wasAtBottom) {
      scrollToBottomAndFollow()
      return
    }
    activeCalibrationRef.current?.cancel()
    activeCalibrationRef.current = null
    stopFollowingBottom()
    releaseOutlineJumpLock()
    const el = scrollRef.current
    if (el === null) return
    const target = findReturnTarget(innerRef.current, point)
    const { anchorOffset } = point
    const top = target !== null && anchorOffset !== undefined
      ? el.scrollTop + target.getBoundingClientRect().top - el.getBoundingClientRect().top - anchorOffset
      : point.scrollTop
    const syncRestoredPosition = (): void => {
      if (scrollRef.current !== el || !el.isConnected) return
      lastScrollTopRef.current = el.scrollTop
      syncScrollBottomVisibility(el)
      scheduleActivation()
    }
    if (typeof el.scrollTo === 'function') {
      el.scrollTo({ top, behavior: 'smooth' })
      if (target !== null && anchorOffset !== undefined) {
        activeCalibrationRef.current = {
          conversationId,
          kind: 'anchor',
          cancel: calibrateAnchorAfterSmoothScroll({
            scroller: el, target, alignment: 'start', offset: anchorOffset, onSettled: syncRestoredPosition,
          }),
        }
      }
    } else {
      el.scrollTop = top
      syncRestoredPosition()
    }
  }, [returnPoint, scrollToBottomAndFollow, stopFollowingBottom, releaseOutlineJumpLock, conversationId, syncScrollBottomVisibility, scheduleActivation])

  const dismissReturnPoint = useCallback((): void => {
    setReturnPoint(null)
  }, [])

  const syncActiveQuestionEntryId = useCallback((entryId: string | undefined): void => {
    activeQuestionEntryIdRef.current = entryId
    const el = scrollRef.current
    if (el !== null) syncQuestionVisibility(el)
  }, [syncQuestionVisibility])

  const highlightScrollRef = useCallback(
    (node: HTMLDivElement | null): void => {
      if (node === null || highlightedEntry?.conversationId !== conversationId) return
      if (!matchesElementEntryId(node, highlightedEntry.entryId)) return
      node.scrollIntoView({ behavior: 'smooth', block: 'center' })
      armScrollCalibration(node, 'center')
    },
    [conversationId, highlightedEntry?.conversationId, highlightedEntry?.entryId, armScrollCalibration],
  )

  useLayoutEffect(() => {
    const el = scrollRef.current
    if (el === null) return
    if (wakeScrollTopRef.current !== null) {
      el.scrollTop = wakeScrollTopRef.current
      lastScrollTopRef.current = el.scrollTop
      syncScrollBottomVisibility(el)
    }
    return () => {
      wakeScrollTopRef.current = el.scrollTop || lastScrollTopRef.current || wakeScrollTopRef.current || 0
    }
  }, [syncScrollBottomVisibility])

  const beginInitialBottomCalibration = useCallback((): void => {
    const state = initialBottomRef.current
    if (state.consumed || state.active) return
    if (!stickToBottomRef.current) return
    const scroller = scrollRef.current
    if (scroller === null) return
    activeCalibrationRef.current?.cancel()
    state.active = true
    const cancel = calibrateInitialStickToBottom({
      scroller,
      onEnd: (reason) => {
        state.active = false
        if (reason !== 'cancelled') state.consumed = true
        if (reason === 'user-input') stickToBottomRef.current = false
        const active = activeCalibrationRef.current
        if (active !== null && active.cancel === cancel) activeCalibrationRef.current = null
      },
    })
    activeCalibrationRef.current = { conversationId, kind: 'initial-bottom', cancel }
  }, [conversationId])

  useEffect(() => {
    const el = scrollRef.current
    if (el === null) return
    const onScroll = (): void => {
      const top = el.scrollTop
      wakeScrollTopRef.current = top
      // Every scroll frame (rAF-throttled) re-derives the reading anchor; the initial bottom-stick
      // window keeps its synchronous bottom-stick bookkeeping and simply skips the visibility sync.
      scheduleActivation()
      if (initialBottomRef.current.active) {
        lastScrollTopRef.current = top
        setShowScrollBottom(false)
        return
      }
      const distanceFromBottom = el.scrollHeight - top - el.clientHeight
      if (top < lastScrollTopRef.current) {
        if (distanceFromBottom > 1) {
          stickToBottomRef.current = false
          programmaticBottomScrollRef.current = false
        }
      } else if (distanceFromBottom <= 32 && (top > lastScrollTopRef.current || distanceFromBottom <= 8)) {
        stickToBottomRef.current = true
      }
      lastScrollTopRef.current = top
      syncScrollBottomVisibility(el)
    }
    // Wheel / pointer / touch / scroll keys are user takeovers of the scroll position: the outline jump lock
    // is released so scroll-derived activation resumes (an upward wheel additionally drops bottom-follow).
    const onWheel = (event: WheelEvent): void => {
      releaseOutlineJumpLock()
      if (event.deltaY < 0) stopFollowingBottom()
    }
    const onUserPointer = (): void => {
      releaseOutlineJumpLock()
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'ArrowUp' || event.key === 'PageUp' || event.key === 'Home') {
        stopFollowingBottom()
      }
      if (JUMP_LOCK_RELEASE_KEYS.has(event.key)) releaseOutlineJumpLock()
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    el.addEventListener('wheel', onWheel, { passive: true })
    el.addEventListener('pointerdown', onUserPointer, { passive: true })
    el.addEventListener('touchstart', onUserPointer, { passive: true })
    el.addEventListener('keydown', onKeyDown, { passive: true })
    return () => {
      el.removeEventListener('scroll', onScroll)
      el.removeEventListener('wheel', onWheel)
      el.removeEventListener('pointerdown', onUserPointer)
      el.removeEventListener('touchstart', onUserPointer)
      el.removeEventListener('keydown', onKeyDown)
    }
  }, [stopFollowingBottom, syncScrollBottomVisibility, scheduleActivation, releaseOutlineJumpLock])

  useEffect(() => {
    const inner = innerRef.current
    const scroller = scrollRef.current
    if (inner === null || scroller === null) return
    const syncContainerWidth = (): void => {
      const width = scroller.clientWidth
      if (width > 0) {
        const next = resolveCharsPerLine(width)
        setCharsPerLine((prev) => (prev === next ? prev : next))
      }
    }
    syncContainerWidth()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
      syncContainerWidth()
      const el = scrollRef.current
      if (el === null) return
      if (stickToBottomRef.current && (isWorking || hasLiveTurn)) {
        el.scrollTop = el.scrollHeight
        lastScrollTopRef.current = el.scrollTop
      }
      syncScrollBottomVisibility(el)
    })
    ro.observe(inner)
    ro.observe(scroller)
    return () => ro.disconnect()
  }, [isWorking, hasLiveTurn, syncScrollBottomVisibility])

  useEffect(() => {
    if (highlightedEntry?.conversationId !== conversationId) return
    stopFollowingBottom()
    if (!detailsReady) return
    const inner = innerRef.current
    if (inner === null) return
    let matched = false
    for (const el of inner.querySelectorAll<HTMLElement>('[data-entry-id]')) {
      if (matchesElementEntryId(el, highlightedEntry.entryId)) {
        matched = true
        break
      }
    }
    if (!matched && isError && errorNoticeRef.current !== null) {
      errorNoticeRef.current.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }
  }, [highlightedEntry, conversationId, detailsReady, isError, anchorSignature, stopFollowingBottom])

  // Pre-commit SWR silent-replace protection (invoked from `getSnapshotBeforeUpdate`, never during render):
  // captures the visible anchor right before DOM mutations commit when scrolled up.
  const captureBeforeEntriesCommit = useStableCallback(
    (nextConversationId: number, nextEntries: ReadonlyArray<ConversationEntry>): void => {
      if (
        prevConvIdRef.current === nextConversationId &&
        prevDetailEntriesRef.current !== nextEntries &&
        detailsReady &&
        !loadingOlderRef.current &&
        !stickToBottomRef.current &&
        scrollRef.current !== null &&
        typeof document !== 'undefined' &&
        typeof document.elementFromPoint === 'function'
      ) {
        const anchor = captureTimelineScrollAnchor(scrollRef.current)
        swrAnchorRef.current = anchor !== undefined ? { entries: nextEntries, anchor } : null
      } else if (prevConvIdRef.current !== nextConversationId || stickToBottomRef.current) {
        swrAnchorRef.current = null
      }
    },
  )

  useLayoutEffect(() => {
    prevConvIdRef.current = conversationId
    prevDetailEntriesRef.current = detailEntries
    const pending = swrAnchorRef.current
    if (pending === null || pending.entries !== detailEntries) return
    swrAnchorRef.current = null
    if (stickToBottomRef.current) return
    const scroller = scrollRef.current
    if (scroller === null) return
    restoreTimelineScrollAnchor(scroller, pending.anchor)
    lastScrollTopRef.current = scroller.scrollTop
    syncScrollBottomVisibility(scroller)
  }, [conversationId, detailEntries, syncScrollBottomVisibility])

  useEffect(() => {
    if (detailsReady) {
      const previous = prevReadingSnapshotRef.current
      if (previous !== null) {
        const prevHeadId = previous.entries[0]?.id
        const addedHistory = prevHeadId !== undefined &&
          detailEntries[0]?.id !== prevHeadId &&
          detailEntries.some((entry) => entry.id === prevHeadId)
        const added = previous.items === visibleItems
          ? 0
          : countNewTimelineMessages(previous.items, visibleItems, previous.entries, detailEntries)
        // Prepending steps can lengthen the very same assistant row. The live fingerprint
        // remains independent of history, so a concurrent stream update still becomes unread.
        const renderedTailChanged = previous.renderedTailFingerprint !== renderedTailFingerprint &&
          (!addedHistory || previous.entries.at(-1)?.id !== detailEntries.at(-1)?.id)
        if (!stickToBottomRef.current && (added > 0 || previous.fingerprint !== contentFingerprint || renderedTailChanged)) {
          hasUnreadUpdatesRef.current = true
          setHasUnreadScrollUpdates(true)
          if (added > 0) setUnreadMessageCount((count) => count + added)
        }

        const humanKeyChanged = lastHumanKey !== undefined && lastHumanKey !== previous.lastHumanKey
        const lastHumanFromHistory = addedHistory && previous.lastHumanKey === undefined && humanKeyChanged &&
          countNewTimelineMessages([], visibleItems.filter((item) => item.key === lastHumanKey), previous.entries, detailEntries) === 0
        if (humanKeyChanged && !lastHumanFromHistory) {
          stickToBottomRef.current = true
          programmaticBottomScrollRef.current = false
          hasUnreadUpdatesRef.current = false
          setHasUnreadScrollUpdates(false)
          setUnreadMessageCount(0)
          setReturnPoint(null)
        }
      }
      prevReadingSnapshotRef.current = {
        fingerprint: contentFingerprint, renderedTailFingerprint, items: visibleItems, entries: detailEntries, lastHumanKey,
      }
    }
    const el = scrollRef.current
    if (el !== null && stickToBottomRef.current) {
      el.scrollTop = el.scrollHeight
      lastScrollTopRef.current = el.scrollTop
    }
    if (el !== null) syncScrollBottomVisibility(el)
    if (detailsReady) beginInitialBottomCalibration()
    // Content changes (streamed headings, settled turns, SWR replacement) move rows without a scroll event:
    // re-derive the reading anchor once the new layout is committed.
    scheduleActivation()
  }, [contentFingerprint, renderedTailFingerprint, detailEntries, visibleItems, lastHumanKey, detailsReady, conversationId, beginInitialBottomCalibration, syncScrollBottomVisibility, scheduleActivation])

  const loadEarlierEntries = useCallback((): void => {
    if (loadingOlderRef.current) return
    stopFollowingBottom()
    releaseOutlineJumpLock()
    const scroller = scrollRef.current
    if (scroller === null) return
    const targetConversationId = conversationId
    const gen = ++loadEarlierGenRef.current
    const anchor = captureTimelineScrollAnchor(scroller)
    loadingOlderRef.current = true
    setLoadingOlder(true)
    void fetchEarlierEntries(targetConversationId).finally(() => {
      if (!mountedRef.current || conversationInitRef.current !== targetConversationId || gen !== loadEarlierGenRef.current) return
      loadingOlderRef.current = false
      setLoadingOlder(false)
      if (loadEarlierRafRef.current !== 0) cancelAnimationFrame(loadEarlierRafRef.current)
      loadEarlierRafRef.current = requestAnimationFrame(() => {
        loadEarlierRafRef.current = 0
        if (!mountedRef.current || conversationInitRef.current !== targetConversationId || gen !== loadEarlierGenRef.current) return
        restoreTimelineScrollAnchor(scroller, anchor)
        lastScrollTopRef.current = scroller.scrollTop
        syncScrollBottomVisibility(scroller)
        scheduleActivation()
      })
    })
  }, [stopFollowingBottom, releaseOutlineJumpLock, fetchEarlierEntries, conversationId, syncScrollBottomVisibility, scheduleActivation])

  return {
    scrollRef,
    innerRef,
    bottomRef,
    errorNoticeRef,
    charsPerLine,
    loadingOlder,
    localHighlightEntryId,
    readingAnchor,
    isScrolledAway,
    questionOutOfView,
    returnPoint,
    showScrollBottom,
    hasUnreadScrollUpdates,
    unreadMessageCount,
    highlightScrollRef,
    scrollToBottomAndFollow,
    loadEarlierEntries,
    captureBeforeEntriesCommit,
    captureReturnPoint,
    restoreReturnPoint,
    dismissReturnPoint,
    jumpToTimelineAnchor: jumpToOutlineTarget,
    syncActiveQuestionEntryId,
  }
}
