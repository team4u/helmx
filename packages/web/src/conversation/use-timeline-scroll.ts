/**
 * Scroll-follow, keep-alive Activity wake scroll restoration, ResizeObserver width/bottom tracking,
 * SWR scroll-anchor preservation, bounded scroll calibration, and outline reading-anchor tracking
 * for ConversationTimeline.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type * as React from 'react'
import type { ConversationEntry } from '@helmx/protocol/browser'
import { useStableCallback } from '../lib/use-stable-callback.js'
import { sameOutlineAnchor, type OutlineAnchor } from './outline-model.js'
import { countNewTimelineMessages, type ReadingReturnPoint } from './reading-context-model.js'
import {
  OUTLINE_ACTIVE_LINE_PX,
  OUTLINE_BOTTOM_ZONE_PX,
  matchesElementEntryId,
  resolveActiveAnchorIndex,
  resolveCharsPerLine,
  resolveOutlineReadingBaseline,
} from './timeline-containment-model.js'
import type { TimelineItem } from './timeline-model.js'
import { captureTimelineScrollAnchor, restoreTimelineScrollAnchor, type TimelineScrollAnchor } from './timeline-scroll-anchor.js'

const TURN_HEADING_SELECTOR =
  '.msg-ai-block > .msg-ai-body h1:not(.sr-only), .msg-ai-block > .msg-ai-body h2:not(.sr-only), .msg-ai-block > .msg-ai-body h3:not(.sr-only)'
const JUMP_LOCK_RELEASE_KEYS: ReadonlySet<string> = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '])
const SCROLL_NAV_KEYS: ReadonlySet<string> = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'])
const PHYSICAL_CANCEL_EVENTS = ['wheel', 'pointerdown', 'touchstart'] as const

type AnchorAlignment = 'start' | 'center'
type InitialBottomEndReason = 'settled' | 'user-input' | 'cancelled'

const escapeAttrValue = (value: string): string => value.replace(/["\\]/g, (ch) => `\\${ch}`)

function findEntryElement(container: HTMLElement | null, entryId: string): HTMLElement | null {
  if (container === null) return null
  for (const el of container.querySelectorAll<HTMLElement>('[data-entry-id]')) {
    if (matchesElementEntryId(el, entryId)) return el
  }
  return null
}

function findReturnTarget(inner: HTMLElement | null, point: Pick<ReadingReturnPoint, 'entryId' | 'headingIndex'>): HTMLElement | null {
  if (point.entryId === undefined) return null
  const row = findEntryElement(inner, point.entryId)
  if (row === null) return null
  if (point.headingIndex !== undefined) {
    const heading = row.querySelectorAll<HTMLElement>(TURN_HEADING_SELECTOR)[point.headingIndex]
    if (heading !== undefined) return heading
  }
  return row
}

// Bounded plateau calibration for smooth locate scrolls & initial bottom-stick under content-visibility.
function calibrateAnchorAfterSmoothScroll(opts: {
  scroller: HTMLElement; target: HTMLElement; alignment: AnchorAlignment; offset?: number; onSettled?: () => void
}): () => void {
  const { scroller, target, alignment, offset = 0, onSettled } = opts
  let finished = false, corrections = 0, frame = 0, quietFrames = 0, frames = 0
  let lastTop = scroller.scrollTop, lastDelta = Number.NaN
  const cancel = (): void => {
    if (finished) return
    finished = true
    if (frame !== 0) cancelAnimationFrame(frame)
    for (const type of PHYSICAL_CANCEL_EVENTS) scroller.removeEventListener(type, cancel)
    scroller.removeEventListener('keydown', cancel)
  }
  const finish = (): void => { cancel(); onSettled?.() }
  for (const type of PHYSICAL_CANCEL_EVENTS) scroller.addEventListener(type, cancel, { passive: true })
  scroller.addEventListener('keydown', cancel, { passive: true })
  const tick = (): void => {
    if (finished) return
    if (!target.isConnected) { cancel(); return }
    if (++frames > 450) { finish(); return }
    const top = scroller.scrollTop
    const t = target.getBoundingClientRect(), s = scroller.getBoundingClientRect()
    const delta = alignment === 'center' ? (t.top + t.height / 2) - (s.top + s.height / 2) : t.top - s.top - offset
    quietFrames = top === lastTop && Math.abs(delta - lastDelta) <= 1 ? quietFrames + 1 : 0
    lastTop = top; lastDelta = delta
    if (quietFrames >= 3) {
      if (Math.abs(delta) > 2) {
        if (corrections >= 3) { finish(); return }
        corrections += 1; quietFrames = 0; scroller.scrollTop += delta
      } else if (quietFrames >= 45) { finish() }
    }
    if (!finished) frame = requestAnimationFrame(tick)
  }
  frame = requestAnimationFrame(tick)
  return cancel
}

function calibrateInitialStickToBottom(opts: {
  scroller: HTMLElement; onEnd?: (reason: InitialBottomEndReason) => void
}): () => void {
  const { scroller, onEnd } = opts
  let finished = false, frame = 0, corrections = 0, quietFrames = 0, frames = 0
  let lastTop = Number.NaN, lastHeight = Number.NaN
  const finish = (reason: InitialBottomEndReason): void => {
    if (finished) return
    finished = true
    if (frame !== 0) cancelAnimationFrame(frame)
    for (const type of PHYSICAL_CANCEL_EVENTS) scroller.removeEventListener(type, onPhysical)
    scroller.removeEventListener('keydown', onKeyDown)
    onEnd?.(reason)
  }
  const onPhysical = (): void => finish('user-input')
  const onKeyDown = (e: KeyboardEvent): void => { if (SCROLL_NAV_KEYS.has(e.key)) finish('user-input') }
  for (const type of PHYSICAL_CANCEL_EVENTS) scroller.addEventListener(type, onPhysical, { passive: true })
  scroller.addEventListener('keydown', onKeyDown, { passive: true })
  const tick = (): void => {
    if (finished) return
    if (!scroller.isConnected || ++frames > 300) { finish('settled'); return }
    const top = scroller.scrollTop, height = scroller.scrollHeight
    const distanceFromBottom = height - top - scroller.clientHeight
    quietFrames = top === lastTop && height === lastHeight ? quietFrames + 1 : 0
    lastTop = top; lastHeight = height
    if (quietFrames >= 3) {
      if (distanceFromBottom > 1) {
        if (corrections >= 8) { finish('settled'); return }
        corrections += 1; quietFrames = 0
        scroller.scrollTop = scroller.scrollHeight
        lastTop = scroller.scrollTop
      } else if (quietFrames >= 48) { finish('settled'); return }
    }
    if (!finished) frame = requestAnimationFrame(tick)
  }
  frame = requestAnimationFrame(tick)
  return () => finish('cancelled')
}

export interface TimelineOutlineScrollRequest {
  entryId: string
  headingIndex?: number
  cardId?: string
  tick: number
}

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
  outlineOpen?: boolean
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
  const [localHighlightEntryId, setLocalHighlightEntryId] = useState<string | null>(null)
  const [readingAnchor, setReadingAnchor] = useState<OutlineAnchor | undefined>(undefined)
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
    fingerprint: string; renderedTailFingerprint: string
    items: ReadonlyArray<TimelineItem>; entries: ReadonlyArray<ConversationEntry>; lastHumanKey: string | undefined
  } | null>(null)
  const loadEarlierRafRef = useRef(0)
  const loadEarlierGenRef = useRef(0)
  const activeCalibrationRef = useRef<{ conversationId: number; kind: 'anchor' | 'initial-bottom'; cancel: () => void } | null>(null)
  const prevConvIdRef = useRef(conversationId)
  const prevDetailEntriesRef = useRef(detailEntries)
  const swrAnchorRef = useRef<{ entries: ReadonlyArray<ConversationEntry>; anchor: TimelineScrollAnchor } | null>(null)
  const initialBottomRef = useRef<{ active: boolean; consumed: boolean }>({ active: false, consumed: false })
  const conversationInitRef = useRef<number | null>(null)
  const wakeScrollTopRef = useRef<number | null>(null)

  // Outline reading-anchor tracking refs
  const lastOutlineTickRef = useRef<number | null>(null)
  const lastActiveAnchorRef = useRef<OutlineAnchor | undefined>(undefined)
  const lastPublishedOutlineAnchorRef = useRef<OutlineAnchor | undefined>(undefined)
  const anchorWrappersRef = useRef<HTMLElement[]>([])
  const passedAnchorsRef = useRef<Set<number>>(new Set())
  const outlineJumpLockRef = useRef(false)
  const activationFrameRef = useRef(0)
  const deferredCardFrameRef = useRef(0)
  const outlineHighlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const outlineOpenRef = useRef(outlineOpen)
  outlineOpenRef.current = outlineOpen
  const anchorDirtyWhileClosedRef = useRef(false)
  const anchorTrackingEnabled = onActiveOutlineChange !== undefined

  const notifySwitch = useStableCallback(onConversationSwitch)
  const notifyActiveOutlineChange = useStableCallback((anchor: OutlineAnchor | undefined): void => {
    onActiveOutlineChange?.(anchor)
  })

  const clearPendingFramesAndTimers = useCallback((): void => {
    if (loadEarlierRafRef.current !== 0) { cancelAnimationFrame(loadEarlierRafRef.current); loadEarlierRafRef.current = 0 }
    if (activationFrameRef.current !== 0) { cancelAnimationFrame(activationFrameRef.current); activationFrameRef.current = 0 }
    if (deferredCardFrameRef.current !== 0) { cancelAnimationFrame(deferredCardFrameRef.current); deferredCardFrameRef.current = 0 }
    if (outlineHighlightTimerRef.current !== null) { clearTimeout(outlineHighlightTimerRef.current); outlineHighlightTimerRef.current = null }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      clearPendingFramesAndTimers()
    }
  }, [clearPendingFramesAndTimers])

  const syncQuestionVisibility = useCallback((scroller: HTMLElement): void => {
    const qId = activeQuestionEntryIdRef.current
    const distanceFromBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight
    const scrolledAway = !initialBottomRef.current.active && !stickToBottomRef.current && distanceFromBottom > 48
    setIsScrolledAway((prev) => (prev === scrolledAway ? prev : scrolledAway))
    if (!scrolledAway || qId === undefined) {
      setQuestionOutOfView((prev) => (prev ? false : prev))
      return
    }
    const qEl = findEntryElement(innerRef.current, qId)
    if (qEl === null) {
      setQuestionOutOfView((prev) => (prev ? false : prev))
      return
    }
    const out = qEl.getBoundingClientRect().bottom <= scroller.getBoundingClientRect().top + 40
    setQuestionOutOfView((prev) => (prev === out ? prev : out))
  }, [])

  const syncScrollBottomVisibility = useCallback((el: HTMLElement): void => {
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    if (distanceFromBottom <= OUTLINE_BOTTOM_ZONE_PX) programmaticBottomScrollRef.current = false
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

  const armScrollCalibration = useCallback((target: HTMLElement, alignment: AnchorAlignment): void => {
    const scroller = scrollRef.current ?? target.closest<HTMLElement>('.timeline-scroll')
    if (scroller === null) return
    stopFollowingBottom()
    activeCalibrationRef.current?.cancel()
    activeCalibrationRef.current = {
      conversationId,
      kind: 'anchor',
      cancel: calibrateAnchorAfterSmoothScroll({ scroller, target, alignment }),
    }
  }, [conversationId, stopFollowingBottom])

  const resolveReadingAnchor = useCallback((forceMeasure: boolean): OutlineAnchor | undefined => {
    const scroller = scrollRef.current
    const wrappers = anchorWrappersRef.current
    if (scroller === null || wrappers.length === 0) return undefined
    const baseline = resolveOutlineReadingBaseline(
      scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
      scroller.clientHeight,
    )
    const measureRows = forceMeasure || baseline > OUTLINE_ACTIVE_LINE_PX
    let containerTop = 0
    let activeIndex: number
    if (measureRows) {
      containerTop = scroller.getBoundingClientRect().top
      let index = wrappers.length - 1
      while (index >= 0 && wrappers[index]!.getBoundingClientRect().top - containerTop > baseline) index -= 1
      activeIndex = index >= 0 ? index : 0
    } else {
      activeIndex = resolveActiveAnchorIndex(passedAnchorsRef.current, wrappers.length)
    }
    if (activeIndex < 0) return undefined
    const wrapper = wrappers[activeIndex]!
    const entryId = wrapper.dataset.entryId
    if (!entryId) return undefined
    const headings = wrapper.querySelectorAll<HTMLElement>(TURN_HEADING_SELECTOR)
    if (headings.length === 0) return { entryId }
    if (!measureRows) containerTop = scroller.getBoundingClientRect().top
    let headingIndex = -1
    for (let i = 0; i < headings.length; i++) {
      if (headings[i]!.getBoundingClientRect().top - containerTop <= baseline) headingIndex = i
    }
    return headingIndex >= 0 ? { entryId, headingIndex } : { entryId }
  }, [])

  const shouldTrackReadingWhileClosed = useCallback((): boolean => {
    const scroller = scrollRef.current
    if (scroller === null || initialBottomRef.current.active || stickToBottomRef.current) return false
    return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight > 48
  }, [])

  const publishAnchor = useCallback((next: OutlineAnchor | undefined): void => {
    if (!sameOutlineAnchor(next, lastActiveAnchorRef.current)) lastActiveAnchorRef.current = next
    if (shouldTrackReadingWhileClosed() && !sameOutlineAnchor(next, readingAnchorRef.current)) {
      readingAnchorRef.current = next
      setReadingAnchor(next)
    }
    if (outlineOpenRef.current && anchorTrackingEnabled && !sameOutlineAnchor(next, lastPublishedOutlineAnchorRef.current)) {
      lastPublishedOutlineAnchorRef.current = next
      notifyActiveOutlineChange(next)
    }
  }, [anchorTrackingEnabled, notifyActiveOutlineChange, shouldTrackReadingWhileClosed])

  const scheduleActivation = useCallback((): void => {
    const wantOutline = anchorTrackingEnabled && outlineOpenRef.current
    const wantReading = shouldTrackReadingWhileClosed()
    if (!wantOutline && !wantReading) {
      if (anchorTrackingEnabled && !initialBottomRef.current.active) anchorDirtyWhileClosedRef.current = true
      if (lastActiveAnchorRef.current !== undefined && stickToBottomRef.current) {
        lastActiveAnchorRef.current = undefined
        if (readingAnchorRef.current !== undefined) {
          readingAnchorRef.current = undefined
          setReadingAnchor(undefined)
        }
      }
      return
    }
    if (activationFrameRef.current !== 0) return
    activationFrameRef.current = requestAnimationFrame(() => {
      activationFrameRef.current = 0
      if (!mountedRef.current || outlineJumpLockRef.current) return
      const stillOutline = anchorTrackingEnabled && outlineOpenRef.current
      if (!stillOutline && !shouldTrackReadingWhileClosed()) return
      if (stillOutline) anchorDirtyWhileClosedRef.current = false
      publishAnchor(resolveReadingAnchor(typeof IntersectionObserver === 'undefined'))
    })
  }, [anchorTrackingEnabled, publishAnchor, resolveReadingAnchor, shouldTrackReadingWhileClosed])

  const releaseOutlineJumpLock = useCallback((): void => { outlineJumpLockRef.current = false }, [])

  // Reset conversation-level scroll + outline state BEFORE locate / outline effects run.
  useEffect(() => {
    if (conversationInitRef.current !== conversationId) {
      conversationInitRef.current = conversationId
      loadEarlierGenRef.current += 1
      clearPendingFramesAndTimers()
      loadingOlderRef.current = false
      stickToBottomRef.current = true
      programmaticBottomScrollRef.current = false
      hasUnreadUpdatesRef.current = false
      lastScrollTopRef.current = 0
      prevReadingSnapshotRef.current = null
      initialBottomRef.current.active = false
      initialBottomRef.current.consumed = false
      lastOutlineTickRef.current = null
      lastActiveAnchorRef.current = undefined
      readingAnchorRef.current = undefined
      lastPublishedOutlineAnchorRef.current = undefined
      anchorDirtyWhileClosedRef.current = false
      outlineJumpLockRef.current = false
      notifySwitch()
      setLoadingOlder(false)
      setShowScrollBottom(false)
      setHasUnreadScrollUpdates(false)
      setUnreadMessageCount(0)
      setIsScrolledAway(false)
      setQuestionOutOfView(false)
      setReturnPoint(null)
      setReadingAnchor(undefined)
      setLocalHighlightEntryId(null)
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
  }, [conversationId, clearPendingFramesAndTimers, notifySwitch])

  const captureReturnPoint = useCallback((label?: string): void => {
    const el = scrollRef.current
    if (el === null || el.scrollHeight <= el.clientHeight + 24) return
    const wasAtBottom = stickToBottomRef.current || el.scrollHeight - el.scrollTop - el.clientHeight <= 32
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

  const jumpToOutlineTarget = useCallback(
    (target: { entryId: string; headingIndex?: number; cardId?: string; captureReturn?: boolean }): void => {
      const targetWrapper = findEntryElement(innerRef.current, target.entryId)
      if (targetWrapper === null) return
      if (target.captureReturn !== false) captureReturnPoint()
      stickToBottomRef.current = false

      let scrollEl: HTMLElement = targetWrapper
      let cardMatchedNow = true
      if (target.cardId !== undefined) {
        if (typeof CustomEvent === 'function') {
          targetWrapper.dispatchEvent(new CustomEvent('helmx:reveal-outline-card', { detail: { cardId: target.cardId }, bubbles: true }))
        }
        const cardSelector = `[data-outline-card-id="${escapeAttrValue(target.cardId)}"]`
        const cardEl = targetWrapper.querySelector<HTMLElement>(cardSelector)
        if (cardEl !== null) {
          scrollEl = cardEl
        } else {
          cardMatchedNow = false
          if (deferredCardFrameRef.current !== 0) cancelAnimationFrame(deferredCardFrameRef.current)
          deferredCardFrameRef.current = requestAnimationFrame(() => {
            deferredCardFrameRef.current = 0
            if (!mountedRef.current || !targetWrapper.isConnected) return
            const revealed = targetWrapper.querySelector<HTMLElement>(cardSelector)
            if (revealed !== null) {
              revealed.scrollIntoView({ behavior: 'smooth', block: 'start' })
              armScrollCalibration(revealed, 'start')
            }
          })
        }
      } else if (target.headingIndex !== undefined) {
        const matchedHeading = targetWrapper.querySelectorAll<HTMLElement>(TURN_HEADING_SELECTOR)[target.headingIndex]
        if (matchedHeading !== undefined) scrollEl = matchedHeading
      }

      if (cardMatchedNow) {
        scrollEl.scrollIntoView({ behavior: 'smooth', block: 'start' })
        armScrollCalibration(scrollEl, 'start')
      } else {
        targetWrapper.scrollIntoView({ behavior: 'smooth', block: 'start' })
      }
      targetWrapper.focus({ preventScroll: true })
      setLocalHighlightEntryId(target.entryId)
      outlineJumpLockRef.current = true
      const anchor: OutlineAnchor = {
        entryId: target.entryId,
        ...(target.headingIndex !== undefined ? { headingIndex: target.headingIndex } : {}),
        ...(target.cardId !== undefined ? { cardId: target.cardId } : {}),
      }
      lastActiveAnchorRef.current = anchor
      readingAnchorRef.current = anchor
      setReadingAnchor(anchor)
      if (anchorTrackingEnabled && outlineOpenRef.current) {
        lastPublishedOutlineAnchorRef.current = anchor
        notifyActiveOutlineChange(anchor)
      }
      if (outlineHighlightTimerRef.current !== null) clearTimeout(outlineHighlightTimerRef.current)
      outlineHighlightTimerRef.current = setTimeout(() => {
        outlineHighlightTimerRef.current = null
        if (mountedRef.current) setLocalHighlightEntryId((cur) => (cur === target.entryId ? null : cur))
      }, 2400)
    },
    [anchorTrackingEnabled, armScrollCalibration, captureReturnPoint, notifyActiveOutlineChange],
  )

  // Anchor tracking: refresh wrappers on anchorSignature change, maintain IO baseline set.
  useEffect(() => {
    const scroller = scrollRef.current, inner = innerRef.current
    if (scroller === null || inner === null) return
    anchorWrappersRef.current = Array.from(inner.querySelectorAll<HTMLElement>('[data-entry-id]')).filter(
      (el) => (el.dataset.entryId ?? '') !== '',
    )
    const anchors = anchorWrappersRef.current
    if (typeof IntersectionObserver === 'undefined') {
      scheduleActivation()
      return () => { anchorWrappersRef.current = [] }
    }
    const passed = passedAnchorsRef.current
    const indexByEl = new Map<HTMLElement, number>()
    anchors.forEach((el, index) => indexByEl.set(el, index))
    let io: IntersectionObserver | null = null
    const buildObserver = (): void => {
      io?.disconnect()
      passed.clear()
      const bottomInset = Math.max(0, scroller.clientHeight - OUTLINE_ACTIVE_LINE_PX)
      io = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          const idx = indexByEl.get(entry.target as HTMLElement)
          if (idx === undefined) continue
          if (entry.isIntersecting) passed.add(idx)
          else passed.delete(idx)
        }
        if (outlineJumpLockRef.current) return
        if (!(anchorTrackingEnabled && outlineOpenRef.current) && !anchorTrackingEnabled && !shouldTrackReadingWhileClosed()) return
        anchorDirtyWhileClosedRef.current = false
        publishAnchor(resolveReadingAnchor(false))
      }, { root: scroller, rootMargin: `0px 0px -${bottomInset}px 0px` })
      for (const el of anchors) io.observe(el)
    }
    buildObserver()
    let ro: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => { buildObserver(); scheduleActivation() })
      ro.observe(scroller)
    }
    return () => {
      io?.disconnect(); ro?.disconnect(); passed.clear(); anchorWrappersRef.current = []
    }
  }, [anchorTrackingEnabled, anchorSignature, publishAnchor, resolveReadingAnchor, scheduleActivation, shouldTrackReadingWhileClosed])

  // Compute reading anchor synchronously before paint when outline opens after closed-state changes.
  useLayoutEffect(() => {
    if (!anchorTrackingEnabled || !outlineOpen || outlineJumpLockRef.current) return
    if (!anchorDirtyWhileClosedRef.current && lastActiveAnchorRef.current !== undefined) {
      if (!sameOutlineAnchor(lastPublishedOutlineAnchorRef.current, lastActiveAnchorRef.current)) {
        lastPublishedOutlineAnchorRef.current = lastActiveAnchorRef.current
        notifyActiveOutlineChange(lastActiveAnchorRef.current)
      }
      return
    }
    anchorDirtyWhileClosedRef.current = false
    publishAnchor(resolveReadingAnchor(typeof IntersectionObserver === 'undefined'))
  }, [anchorTrackingEnabled, outlineOpen, anchorSignature, notifyActiveOutlineChange, publishAnchor, resolveReadingAnchor])

  useEffect(() => {
    if (!outlineScrollRequest || outlineScrollRequest.tick === lastOutlineTickRef.current) return
    if (findEntryElement(innerRef.current, outlineScrollRequest.entryId) === null) return
    lastOutlineTickRef.current = outlineScrollRequest.tick
    jumpToOutlineTarget(outlineScrollRequest)
  }, [outlineScrollRequest, anchorSignature, jumpToOutlineTarget])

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
    if (typeof el.scrollTo === 'function') el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
    else el.scrollTop = el.scrollHeight
    if (el.scrollHeight - el.scrollTop - el.clientHeight <= OUTLINE_BOTTOM_ZONE_PX) programmaticBottomScrollRef.current = false
    lastScrollTopRef.current = el.scrollTop
  }, [releaseOutlineJumpLock])

  const restoreReturnPoint = useCallback((): void => {
    const point = returnPoint
    if (point === null) return
    setReturnPoint(null)
    if (point.wasAtBottom) { scrollToBottomAndFollow(); return }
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
    const syncRestored = (): void => {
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
          cancel: calibrateAnchorAfterSmoothScroll({ scroller: el, target, alignment: 'start', offset: anchorOffset, onSettled: syncRestored }),
        }
      }
    } else {
      el.scrollTop = top
      syncRestored()
    }
  }, [returnPoint, scrollToBottomAndFollow, stopFollowingBottom, releaseOutlineJumpLock, conversationId, syncScrollBottomVisibility, scheduleActivation])

  const dismissReturnPoint = useCallback((): void => { setReturnPoint(null) }, [])

  const syncActiveQuestionEntryId = useCallback((entryId: string | undefined): void => {
    activeQuestionEntryIdRef.current = entryId
    if (scrollRef.current !== null) syncQuestionVisibility(scrollRef.current)
  }, [syncQuestionVisibility])

  const highlightScrollRef = useCallback((node: HTMLDivElement | null): void => {
    if (node === null || highlightedEntry?.conversationId !== conversationId) return
    if (!matchesElementEntryId(node, highlightedEntry.entryId)) return
    node.scrollIntoView({ behavior: 'smooth', block: 'center' })
    armScrollCalibration(node, 'center')
  }, [conversationId, highlightedEntry?.conversationId, highlightedEntry?.entryId, armScrollCalibration])

  useLayoutEffect(() => {
    const el = scrollRef.current
    if (el === null) return
    if (wakeScrollTopRef.current !== null) {
      el.scrollTop = wakeScrollTopRef.current
      lastScrollTopRef.current = el.scrollTop
      syncScrollBottomVisibility(el)
    }
    return () => { wakeScrollTopRef.current = el.scrollTop || lastScrollTopRef.current || wakeScrollTopRef.current || 0 }
  }, [syncScrollBottomVisibility])

  const beginInitialBottomCalibration = useCallback((): void => {
    const state = initialBottomRef.current
    const scroller = scrollRef.current
    if (state.consumed || state.active || !stickToBottomRef.current || scroller === null) return
    activeCalibrationRef.current?.cancel()
    state.active = true
    const cancel = calibrateInitialStickToBottom({
      scroller,
      onEnd: (reason) => {
        state.active = false
        if (reason !== 'cancelled') state.consumed = true
        if (reason === 'user-input') stickToBottomRef.current = false
        if (activeCalibrationRef.current?.cancel === cancel) activeCalibrationRef.current = null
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
      scheduleActivation()
      if (initialBottomRef.current.active) {
        lastScrollTopRef.current = top
        setShowScrollBottom(false)
        return
      }
      const distanceFromBottom = el.scrollHeight - top - el.clientHeight
      if (top < lastScrollTopRef.current) {
        if (distanceFromBottom > 1) { stickToBottomRef.current = false; programmaticBottomScrollRef.current = false }
      } else if (distanceFromBottom <= 32 && (top > lastScrollTopRef.current || distanceFromBottom <= 8)) {
        stickToBottomRef.current = true
      }
      lastScrollTopRef.current = top
      syncScrollBottomVisibility(el)
    }
    const onWheel = (e: WheelEvent): void => { releaseOutlineJumpLock(); if (e.deltaY < 0) stopFollowingBottom() }
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'ArrowUp' || e.key === 'PageUp' || e.key === 'Home') stopFollowingBottom()
      if (JUMP_LOCK_RELEASE_KEYS.has(e.key)) releaseOutlineJumpLock()
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    el.addEventListener('wheel', onWheel, { passive: true })
    el.addEventListener('pointerdown', releaseOutlineJumpLock, { passive: true })
    el.addEventListener('touchstart', releaseOutlineJumpLock, { passive: true })
    el.addEventListener('keydown', onKeyDown, { passive: true })
    return () => {
      el.removeEventListener('scroll', onScroll)
      el.removeEventListener('wheel', onWheel)
      el.removeEventListener('pointerdown', releaseOutlineJumpLock)
      el.removeEventListener('touchstart', releaseOutlineJumpLock)
      el.removeEventListener('keydown', onKeyDown)
    }
  }, [stopFollowingBottom, syncScrollBottomVisibility, scheduleActivation, releaseOutlineJumpLock])

  useEffect(() => {
    const inner = innerRef.current, scroller = scrollRef.current
    if (inner === null || scroller === null) return
    const syncWidth = (): void => {
      if (scroller.clientWidth > 0) {
        const next = resolveCharsPerLine(scroller.clientWidth)
        setCharsPerLine((prev) => (prev === next ? prev : next))
      }
    }
    syncWidth()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
      syncWidth()
      const el = scrollRef.current
      if (el === null) return
      if (stickToBottomRef.current && (isWorking || hasLiveTurn)) {
        el.scrollTop = el.scrollHeight
        lastScrollTopRef.current = el.scrollTop
      }
      syncScrollBottomVisibility(el)
    })
    ro.observe(inner); ro.observe(scroller)
    return () => ro.disconnect()
  }, [isWorking, hasLiveTurn, syncScrollBottomVisibility])

  useEffect(() => {
    if (highlightedEntry?.conversationId !== conversationId) return
    stopFollowingBottom()
    if (!detailsReady) return
    if (findEntryElement(innerRef.current, highlightedEntry.entryId) === null && isError) {
      errorNoticeRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }
  }, [highlightedEntry, conversationId, detailsReady, isError, anchorSignature, stopFollowingBottom])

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
    if (stickToBottomRef.current || scrollRef.current === null) return
    restoreTimelineScrollAnchor(scrollRef.current, pending.anchor)
    lastScrollTopRef.current = scrollRef.current.scrollTop
    syncScrollBottomVisibility(scrollRef.current)
  }, [conversationId, detailEntries, syncScrollBottomVisibility])

  useEffect(() => {
    if (detailsReady) {
      const previous = prevReadingSnapshotRef.current
      if (previous !== null) {
        const prevHeadId = previous.entries[0]?.id
        const addedHistory = prevHeadId !== undefined && detailEntries[0]?.id !== prevHeadId && detailEntries.some((e) => e.id === prevHeadId)
        const added = previous.items === visibleItems ? 0 : countNewTimelineMessages(previous.items, visibleItems, previous.entries, detailEntries)
        const renderedTailChanged =
          previous.renderedTailFingerprint !== renderedTailFingerprint &&
          (!addedHistory || previous.entries.at(-1)?.id !== detailEntries.at(-1)?.id)
        if (!stickToBottomRef.current && (added > 0 || previous.fingerprint !== contentFingerprint || renderedTailChanged)) {
          hasUnreadUpdatesRef.current = true
          setHasUnreadScrollUpdates(true)
          if (added > 0) setUnreadMessageCount((c) => c + added)
        }
        const humanKeyChanged = lastHumanKey !== undefined && lastHumanKey !== previous.lastHumanKey
        const lastHumanFromHistory =
          addedHistory && previous.lastHumanKey === undefined && humanKeyChanged &&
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
    scheduleActivation()
  }, [contentFingerprint, renderedTailFingerprint, detailEntries, visibleItems, lastHumanKey, detailsReady, conversationId, beginInitialBottomCalibration, syncScrollBottomVisibility, scheduleActivation])

  const loadEarlierEntries = useCallback((): void => {
    const scroller = scrollRef.current
    if (loadingOlderRef.current || scroller === null) return
    stopFollowingBottom()
    releaseOutlineJumpLock()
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
    scrollRef, innerRef, bottomRef, errorNoticeRef, charsPerLine, loadingOlder, localHighlightEntryId, readingAnchor,
    isScrolledAway, questionOutOfView, returnPoint, showScrollBottom, hasUnreadScrollUpdates, unreadMessageCount,
    highlightScrollRef, scrollToBottomAndFollow, loadEarlierEntries, captureBeforeEntriesCommit, captureReturnPoint,
    restoreReturnPoint, dismissReturnPoint, jumpToTimelineAnchor: jumpToOutlineTarget, syncActiveQuestionEntryId,
  }
}
