/**
 * Scroll-follow, keep-alive Activity wake scroll restoration, ResizeObserver width/bottom tracking,
 * SWR scroll-anchor preservation, bounded scroll calibration, and outline reading-anchor tracking
 * for ConversationTimeline.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { DISCLOSURE_SCROLLING_ATTR, useReadingPosition } from '@helmx/ui'
import type * as React from 'react'
import type { ConversationEntry } from '@helmx/protocol/browser'
import type { HelmxStoreValue } from '../lib/types.js'
import { captureTimelineReadingPosition, parseTimelineReadingPosition } from './timeline-reading-position.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import { sameOutlineAnchor, type OutlineAnchor } from './outline-model.js'
import { countNewTimelineMessages } from './timeline-unread-model.js'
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

type AnchorAlignment = 'start' | 'center' | number
type InitialBottomEndReason = 'settled' | 'user-input' | 'cancelled'

const escapeAttrValue = (value: string): string => value.replace(/["\\]/g, (ch) => `\\${ch}`)

function findEntryElement(container: HTMLElement | null, entryId: string): HTMLElement | null {
  if (container === null) return null
  for (const el of container.querySelectorAll<HTMLElement>('[data-entry-id]')) {
    if (matchesElementEntryId(el, entryId)) return el
  }
  return null
}

// Bounded plateau calibration for smooth locate scrolls & initial bottom-stick under content-visibility.
function calibrateAnchorAfterSmoothScroll(opts: {
  scroller: HTMLElement; target: HTMLElement; alignment: AnchorAlignment
}): () => void {
  const { scroller, target, alignment } = opts
  let finished = false, corrections = 0, frame = 0, quietFrames = 0, frames = 0
  let lastTop = scroller.scrollTop, lastDelta = Number.NaN
  const cancel = (): void => {
    if (finished) return
    finished = true
    if (frame !== 0) cancelAnimationFrame(frame)
    for (const type of PHYSICAL_CANCEL_EVENTS) scroller.removeEventListener(type, cancel)
    scroller.removeEventListener('keydown', cancel)
  }
  for (const type of PHYSICAL_CANCEL_EVENTS) scroller.addEventListener(type, cancel, { passive: true })
  scroller.addEventListener('keydown', cancel, { passive: true })
  const tick = (): void => {
    if (finished) return
    if (!target.isConnected) { cancel(); return }
    if (++frames > 450) { cancel(); return }
    const top = scroller.scrollTop
    const t = target.getBoundingClientRect(), s = scroller.getBoundingClientRect()
    const delta = alignment === 'center' ? (t.top + t.height / 2) - (s.top + s.height / 2) : t.top - s.top - (typeof alignment === 'number' ? alignment : 0)
    quietFrames = top === lastTop && Math.abs(delta - lastDelta) <= 1 ? quietFrames + 1 : 0
    lastTop = top; lastDelta = delta
    if (quietFrames >= 3) {
      if (Math.abs(delta) > 2) {
        if (corrections >= 3) { cancel(); return }
        corrections += 1; quietFrames = 0; scroller.scrollTop += delta
      } else if (quietFrames >= 45) { cancel() }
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
  isError?: boolean
  contentFingerprint: string
  renderedTailFingerprint: string
  lastHumanKey: string | undefined
  anchorSignature: string
  highlightedEntry: { conversationId: number; entryId: number } | null
  outlineScrollRequest?: TimelineOutlineScrollRequest | null
  outlineOpen?: boolean
  onActiveOutlineChange?: (anchor: OutlineAnchor | undefined) => void
  onConversationSwitch: () => void
  fetchEarlierEntries: (conversationId: number) => Promise<void>
  readingActive?: boolean
  tailTrimmed?: boolean
  latestEntryId?: number
  sendingPending?: boolean
  fetchAroundEntry?: HelmxStoreValue['loadConversationAroundEntry']
  onRestoreLatest?: () => void
  onRevealReadingEntry?: (entryId: number) => boolean
  latestResetEntryId?: number
  canSaveReadingPosition?: () => boolean
}

export interface UseTimelineScrollResult {
  scrollRef: React.RefObject<HTMLDivElement | null>
  innerRef: React.RefObject<HTMLDivElement | null>
  bottomRef: React.RefObject<HTMLDivElement | null>
  errorNoticeRef: React.RefObject<HTMLDivElement | null>
  charsPerLine: number
  loadingOlder: boolean
  restoringEntryId?: number
  localHighlightEntryId: string | null
  showScrollBottom: boolean
  hasUnreadScrollUpdates: boolean
  unreadMessageCount: number
  highlightScrollRef: (node: HTMLDivElement | null) => void
  scrollToBottomAndFollow: () => void
  pauseFollowingForInspection: () => void
  loadEarlierEntries: () => void
  captureBeforeEntriesCommit: (nextConversationId: number, nextEntries: ReadonlyArray<ConversationEntry>) => void
  jumpToTimelineAnchor: (target: { entryId: string; headingIndex?: number; cardId?: string }) => void
}

export function useTimelineScroll({
  conversationId,
  detailEntries,
  visibleItems,
  detailsReady,
  isError = false,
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
  readingActive = false,
  tailTrimmed = false,
  latestEntryId,
  sendingPending = false,
  fetchAroundEntry,
  onRestoreLatest,
  onRevealReadingEntry,
  latestResetEntryId,
  canSaveReadingPosition,
}: UseTimelineScrollOptions): UseTimelineScrollResult {
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [showScrollBottom, setShowScrollBottom] = useState(false)
  const [hasUnreadScrollUpdates, setHasUnreadScrollUpdates] = useState(false)
  const [unreadMessageCount, setUnreadMessageCount] = useState(0)
  const [localHighlightEntryId, setLocalHighlightEntryId] = useState<string | null>(null)
  const [charsPerLine, setCharsPerLine] = useState<number>(() =>
    resolveCharsPerLine(typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : undefined),
  )

  const scrollRef = useRef<HTMLDivElement | null>(null)
  const innerRef = useRef<HTMLDivElement | null>(null)
  const bottomRef = useRef<HTMLDivElement | null>(null)
  const errorNoticeRef = useRef<HTMLDivElement | null>(null)
  const mountedRef = useRef(true)
  const stickToBottomRef = useRef(true)
  const inspectionPausedRef = useRef(false)
  const programmaticBottomScrollRef = useRef(false)
  const hasUnreadUpdatesRef = useRef(false)
  const loadingOlderRef = useRef(false)
  const readingAnchorRef = useRef<OutlineAnchor | undefined>(undefined)
  const lastScrollTopRef = useRef(0)
  const lastScrollMaxRef = useRef<number | undefined>(undefined)
  const prevReadingSnapshotRef = useRef<{
    fingerprint: string; renderedTailFingerprint: string
    items: ReadonlyArray<TimelineItem>; entries: ReadonlyArray<ConversationEntry>; lastHumanKey: string | undefined
  } | null>(null)
  const loadEarlierRafRef = useRef(0)
  const earlierAnchorRef = useRef<TimelineScrollAnchor | undefined>(undefined)
  const loadEarlierGenRef = useRef(0)
  const activeCalibrationRef = useRef<{ conversationId: number; kind: 'anchor' | 'initial-bottom'; cancel: () => void } | null>(null)
  const prevConvIdRef = useRef(conversationId)
  const prevDetailEntriesRef = useRef(detailEntries)
  const swrAnchorRef = useRef<{ entries: ReadonlyArray<ConversationEntry>; anchor: TimelineScrollAnchor } | null>(null)
  const initialBottomRef = useRef<{ active: boolean; consumed: boolean }>({ active: false, consumed: false })
  const conversationInitRef = useRef(conversationId)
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

  const syncScrollBottomVisibility = useCallback((el: HTMLElement): void => {
    const maxTop = el.scrollHeight - el.clientHeight
    lastScrollMaxRef.current = maxTop
    const distanceFromBottom = maxTop - el.scrollTop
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
  }, [])

  const setFollowingBottom = useCallback((following: boolean): void => {
    stickToBottomRef.current = following
    // Native scroll anchoring preserves the reading position when the timeline is detached from the bottom.
    scrollRef.current?.toggleAttribute('data-following-bottom', following)
  }, [])

  const stopFollowingBottom = useCallback((): void => {
    setFollowingBottom(false)
    programmaticBottomScrollRef.current = false
    initialBottomRef.current.consumed = true
    if (activeCalibrationRef.current?.kind === 'initial-bottom') activeCalibrationRef.current.cancel()
  }, [setFollowingBottom])

  const pauseFollowingForInspection = useCallback((): void => {
    inspectionPausedRef.current = true
    stopFollowingBottom()
  }, [stopFollowingBottom])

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

  // Reset the previous conversation before applying a position to the new timeline.
  useLayoutEffect(() => {
    if (conversationInitRef.current !== conversationId) {
      conversationInitRef.current = conversationId
      loadEarlierGenRef.current += 1
      clearPendingFramesAndTimers()
      loadingOlderRef.current = false
      setFollowingBottom(true)
      inspectionPausedRef.current = false
      programmaticBottomScrollRef.current = false
      hasUnreadUpdatesRef.current = false
      lastScrollTopRef.current = 0
      wakeScrollTopRef.current = null
      lastScrollMaxRef.current = undefined
      earlierAnchorRef.current = undefined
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
  }, [conversationId, clearPendingFramesAndTimers, notifySwitch, setFollowingBottom])

  const jumpToOutlineTarget = useCallback(
    (target: { entryId: string; headingIndex?: number; cardId?: string }): void => {
      const targetWrapper = findEntryElement(innerRef.current, target.entryId)
      if (targetWrapper === null) return
      stopFollowingBottom()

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
    [anchorTrackingEnabled, armScrollCalibration, notifyActiveOutlineChange, stopFollowingBottom],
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

  const latestReset = Math.max(latestResetEntryId ?? 0, detailEntries.findLast((entry) => entry.kind === 'pi.reset')?.id ?? 0)
  const reading = useReadingPosition({
    scopeKey: `conv:${conversationId}`, scroller: scrollRef, active: readingActive,
    ready: detailsReady,
    skipRestore: highlightedEntry ? `link:${highlightedEntry.entryId}` : outlineScrollRequest ? `outline:${outlineScrollRequest.tick}` : sendingPending,
    canSave: canSaveReadingPosition,
    parse: parseTimelineReadingPosition,
    capture: (el) => {
      if (el.hasAttribute(DISCLOSURE_SCROLLING_ATTR)) return undefined
      return stickToBottomRef.current && !tailTrimmed ? null : captureTimelineReadingPosition(el, latestEntryId)
    },
    restore: (el, position) => {
      if (latestReset > position.savedAtEntryId) return false
      const target = findEntryElement(innerRef.current, String(position.entryId))
      if (!target) return false
      stopFollowingBottom()
      const rect = target.getBoundingClientRect()
      const offset = Math.min(el.clientHeight - 1, Math.max(position.offset, 1 - rect.height))
      el.scrollTop += rect.top - el.getBoundingClientRect().top - offset
      armScrollCalibration(target, offset)
      lastScrollTopRef.current = el.scrollTop
      syncScrollBottomVisibility(el)
      return true
    },
  })
  const { pending, cancel: cancelReading, clear: clearReading, isPending } = reading
  const cachedAnchor = pending && detailEntries.some((entry) => entry.id === pending.entryId)
  const revealReadingEntry = useStableCallback((entryId: number) => onRevealReadingEntry?.(entryId) ?? false)
  const requestedLatest = useStableCallback(() => onRestoreLatest?.())
  useLayoutEffect(() => { if (pending && detailsReady) stopFollowingBottom() }, [pending, detailsReady, stopFollowingBottom])
  useEffect(() => {
    if (!pending || !detailsReady || !fetchAroundEntry || !isPending()) return
    const abort = new AbortController()
    const fallbackToLatest = (discard: boolean) => {
      if (discard) clearReading()
      else cancelReading()
      setFollowingBottom(true)
      initialBottomRef.current.consumed = false
      const el = scrollRef.current
      if (el !== null) { el.scrollTop = el.scrollHeight; syncScrollBottomVisibility(el) }
      requestedLatest()
    }
    if (latestReset > pending.savedAtEntryId) { fallbackToLatest(true); return }
    if (cachedAnchor) {
      if (!findEntryElement(innerRef.current, String(pending.entryId)) && !revealReadingEntry(pending.entryId)) fallbackToLatest(true)
      return
    }
    void fetchAroundEntry(conversationId, pending.entryId, { signal: abort.signal, savedAtEntryId: pending.savedAtEntryId, isCurrent: isPending })
      .then((result) => { if (!abort.signal.aborted && isPending() && result !== 'ready') fallbackToLatest(result === 'missing') })
    return () => abort.abort()
  }, [pending, conversationId, detailsReady, cachedAnchor, latestReset, fetchAroundEntry, revealReadingEntry, isPending, cancelReading, clearReading, setFollowingBottom, syncScrollBottomVisibility, requestedLatest])

  const resumeFollowingBottom = useCallback((): void => {
    clearReading()
    activeCalibrationRef.current?.cancel()
    activeCalibrationRef.current = null
    initialBottomRef.current.active = false
    initialBottomRef.current.consumed = true
    if (deferredCardFrameRef.current !== 0) {
      cancelAnimationFrame(deferredCardFrameRef.current)
      deferredCardFrameRef.current = 0
    }
    swrAnchorRef.current = null
    earlierAnchorRef.current = undefined
    setFollowingBottom(true)
    inspectionPausedRef.current = false
    programmaticBottomScrollRef.current = false
    hasUnreadUpdatesRef.current = false
    releaseOutlineJumpLock()
    setShowScrollBottom(false)
    setHasUnreadScrollUpdates(false)
    setUnreadMessageCount(0)
  }, [clearReading, releaseOutlineJumpLock, setFollowingBottom])

  useEffect(() => { if (sendingPending) resumeFollowingBottom() }, [sendingPending, resumeFollowingBottom])
  const seenLatest = useRef({ conversationId, entryId: latestEntryId ?? 0 })
  useEffect(() => {
    const previous = seenLatest.current
    const entryId = Math.max(latestEntryId ?? 0, latestReset)
    seenLatest.current = { conversationId, entryId }
    if (readingActive && previous.conversationId === conversationId && previous.entryId > 0 && latestReset > previous.entryId) {
      resumeFollowingBottom()
      requestedLatest()
    }
  }, [conversationId, latestReset, latestEntryId, readingActive, requestedLatest, resumeFollowingBottom])

  const scrollToBottomAndFollow = useCallback((): void => {
    resumeFollowingBottom()
    const el = scrollRef.current
    if (el === null) return
    programmaticBottomScrollRef.current = true
    if (typeof el.scrollTo === 'function') el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
    else el.scrollTop = el.scrollHeight
    if (el.scrollHeight - el.scrollTop - el.clientHeight <= OUTLINE_BOTTOM_ZONE_PX) programmaticBottomScrollRef.current = false
    lastScrollTopRef.current = el.scrollTop
  }, [resumeFollowingBottom])

  const highlightScrollRef = useCallback((node: HTMLDivElement | null): void => {
    if (node === null || highlightedEntry?.conversationId !== conversationId) return
    if (!matchesElementEntryId(node, String(highlightedEntry.entryId))) return
    node.scrollIntoView({ behavior: 'smooth', block: 'center' })
    armScrollCalibration(node, 'center')
  }, [conversationId, highlightedEntry?.conversationId, highlightedEntry?.entryId, armScrollCalibration])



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
        if (reason === 'user-input') setFollowingBottom(false)
        if (activeCalibrationRef.current?.cancel === cancel) activeCalibrationRef.current = null
      },
    })
    activeCalibrationRef.current = { conversationId, kind: 'initial-bottom', cancel }
  }, [conversationId, setFollowingBottom])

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
      const maxTop = el.scrollHeight - el.clientHeight
      const distanceFromBottom = maxTop - top
      const disclosureScrolling = el.hasAttribute(DISCLOSURE_SCROLLING_ATTR)
      // A layout change can clamp scrollTop before the scroll event is delivered.
      if (top < lastScrollTopRef.current && distanceFromBottom > 1 && maxTop === lastScrollMaxRef.current) {
        if (!disclosureScrolling) stopFollowingBottom()
      } else if (!tailTrimmed && !inspectionPausedRef.current && !disclosureScrolling && distanceFromBottom <= 32 && top > lastScrollTopRef.current) {
        setFollowingBottom(true)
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
  }, [stopFollowingBottom, setFollowingBottom, syncScrollBottomVisibility, scheduleActivation, releaseOutlineJumpLock, tailTrimmed])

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
      if (stickToBottomRef.current) {
        el.scrollTop = el.scrollHeight
        lastScrollTopRef.current = el.scrollTop
      }
      syncScrollBottomVisibility(el)
    })
    ro.observe(inner); ro.observe(scroller)
    return () => ro.disconnect()
  }, [syncScrollBottomVisibility])

  useEffect(() => {
    if (highlightedEntry?.conversationId !== conversationId) return
    stopFollowingBottom()
    if (!detailsReady) return
    if (findEntryElement(innerRef.current, String(highlightedEntry.entryId)) === null && isError) {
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
        !isPending() &&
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
    const swrAnchor = swrAnchorRef.current
    if (swrAnchor === null || swrAnchor.entries !== detailEntries) return
    swrAnchorRef.current = null
    if (pending || stickToBottomRef.current || scrollRef.current === null) return
    restoreTimelineScrollAnchor(scrollRef.current, swrAnchor.anchor)
    lastScrollTopRef.current = scrollRef.current.scrollTop
    syncScrollBottomVisibility(scrollRef.current)
  }, [conversationId, detailEntries, pending, syncScrollBottomVisibility])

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
        if (lastHumanKey !== undefined && lastHumanKey !== previous.lastHumanKey) {
          const latestHuman = visibleItems.find((item) => item.key === lastHumanKey)
          if ((!readingActive || sendingPending) && latestHuman !== undefined && countNewTimelineMessages(previous.items, [latestHuman], previous.entries, detailEntries) > 0) {
            resumeFollowingBottom()
          }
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
  }, [contentFingerprint, renderedTailFingerprint, detailEntries, visibleItems, lastHumanKey, detailsReady, conversationId, readingActive, sendingPending, beginInitialBottomCalibration, resumeFollowingBottom, syncScrollBottomVisibility, scheduleActivation])

  const loadEarlierEntries = useCallback((): void => {
    const scroller = scrollRef.current
    if (loadingOlderRef.current || scroller === null) return
    stopFollowingBottom()
    releaseOutlineJumpLock()
    const targetConversationId = conversationId
    const gen = ++loadEarlierGenRef.current
    earlierAnchorRef.current = captureTimelineScrollAnchor(scroller)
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
        const anchor = earlierAnchorRef.current
        earlierAnchorRef.current = undefined
        if (stickToBottomRef.current || anchor === undefined) return
        restoreTimelineScrollAnchor(scroller, anchor)
        lastScrollTopRef.current = scroller.scrollTop
        syncScrollBottomVisibility(scroller)
        scheduleActivation()
      })
    })
  }, [stopFollowingBottom, releaseOutlineJumpLock, fetchEarlierEntries, conversationId, syncScrollBottomVisibility, scheduleActivation])

  return {
    scrollRef, innerRef, bottomRef, errorNoticeRef, charsPerLine, loadingOlder, restoringEntryId: pending?.entryId, localHighlightEntryId,
    showScrollBottom, hasUnreadScrollUpdates, unreadMessageCount,
    highlightScrollRef, scrollToBottomAndFollow, pauseFollowingForInspection, loadEarlierEntries, captureBeforeEntriesCommit, jumpToTimelineAnchor: jumpToOutlineTarget,
  }
}
