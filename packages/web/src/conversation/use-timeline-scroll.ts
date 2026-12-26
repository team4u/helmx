/**
 * Scroll-follow, keep-alive Activity wake scroll restoration, ResizeObserver width/bottom tracking,
 * SWR scroll-anchor preservation, bounded scroll calibration, and outline reading-anchor tracking
 * for ConversationTimeline.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { DISCLOSURE_SCROLLING_ATTR, findOutlineReadingIndex, getOutlineReadingLine, listenForOutlineScrollInput, useReadingPosition } from '@helmx/ui'
import type { ConversationEntry } from '@helmx/protocol/browser'
import type { HelmxStoreValue } from '../lib/types.js'
import { answerReadingOffset, captureTimelineReadingPosition, parseTimelineReadingPosition, resolveTimelineReadingTarget } from './timeline-reading-position.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import { sameOutlineAnchor, type OutlineAnchor } from './outline-model.js'
import { countNewTimelineMessages } from './timeline-unread-model.js'
import {
  matchesElementEntryId,
  resolveCharsPerLine,
} from './timeline-containment-model.js'
import type { TimelineItem } from './timeline-model.js'
import { captureReflowAnchor, captureTimelineScrollAnchor, restoreReflowAnchor, restoreTimelineScrollAnchor, type AnswerPosition, type TimelineScrollAnchor } from './timeline-scroll-anchor.js'

const TURN_HEADING_SELECTOR =
  ':is(.msg-ai-block, .msg-ai-process-body) > .msg-ai-body :is(h1, h2, h3):not(.sr-only)'
const FOLLOW_BOTTOM_MARGIN_PX = 240
const SCROLL_NAV_KEYS: ReadonlySet<string> = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'])
const PHYSICAL_CANCEL_EVENTS = ['wheel', 'pointerdown', 'touchstart'] as const

type AnchorAlignment = 'start' | 'center' | number | AnswerPosition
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
function calibrateScroll(scroller: HTMLElement, goal:
  | { target: HTMLElement; alignment: AnchorAlignment }
  | { onEnd: (reason: InitialBottomEndReason) => void },
): () => void {
  const anchor = 'target' in goal
  const element = anchor ? goal.target : scroller
  // Saved pixel offsets expire when a width change hands positioning over to the reflow anchor.
  const readingWidth = anchor && typeof goal.alignment !== 'string' ? scroller.clientWidth : undefined
  let awaitingHeight = false
  let lastTop = anchor ? scroller.scrollTop : Number.NaN
  let lastSample = Number.NaN
  let finished = false, frame = 0, corrections = 0, quietFrames = 0, frames = 0
  const finish = (reason: InitialBottomEndReason): void => {
    if (finished) return
    finished = true
    if (frame !== 0) cancelAnimationFrame(frame)
    for (const type of PHYSICAL_CANCEL_EVENTS) scroller.removeEventListener(type, onPhysical)
    scroller.removeEventListener('keydown', onKeyDown)
    if (!anchor) goal.onEnd(reason)
  }
  const onPhysical = () => finish('user-input')
  const onKeyDown = (e: KeyboardEvent) => { if (anchor || SCROLL_NAV_KEYS.has(e.key)) onPhysical() }
  for (const type of PHYSICAL_CANCEL_EVENTS) scroller.addEventListener(type, onPhysical, { passive: true })
  scroller.addEventListener('keydown', onKeyDown, { passive: true })

  const sample = () => {
    if (!anchor) return scroller.scrollHeight
    const t = element.getBoundingClientRect(), s = scroller.getBoundingClientRect()
    const alignment = goal.alignment
    // The initial DOM can still be the plugin loader. Keep the original reading offset until content arrives.
    awaitingHeight = typeof alignment === 'object' && t.height <= -alignment.offset
    const offset = typeof alignment === 'object' ? answerReadingOffset(alignment, t, scroller.clientHeight)
      : alignment === 'center' ? (s.height - t.height) / 2 : alignment === 'start' ? 0 : alignment
    return t.top - s.top - offset
  }
  const tick = (): void => {
    if (finished) return
    if (!element.isConnected || ++frames > (anchor ? 450 : 300)) return finish('settled')
    if (readingWidth !== undefined && scroller.clientWidth !== readingWidth) return finish('settled')
    const top = scroller.scrollTop
    const value = sample()
    const stable = anchor ? Math.abs(value - lastSample) <= 1 : value === lastSample
    quietFrames = top === lastTop && stable ? quietFrames + 1 : 0
    lastTop = top
    lastSample = value
    if (quietFrames >= 3) {
      const adjust = anchor ? Math.abs(value) > 2 : value - top - scroller.clientHeight > 1
      if (awaitingHeight) { quietFrames = 0 }
      else if (adjust) {
        if (++corrections > (anchor ? 3 : 8)) return finish('settled')
        quietFrames = 0
        if (anchor) scroller.scrollTop += value
        else {
          scroller.scrollTop = scroller.scrollHeight
          lastTop = scroller.scrollTop
        }
      } else if (quietFrames >= (anchor ? 45 : 48)) return finish('settled')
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

export type UseTimelineScrollResult = ReturnType<typeof useTimelineScroll>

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
}: UseTimelineScrollOptions) {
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
  const viewportWidthRef = useRef(0)
  const reflowAnchorRef = useRef<ReturnType<typeof captureReflowAnchor>>(undefined)

  // Outline reading-anchor tracking refs
  const lastOutlineTickRef = useRef<number | null>(null)
  const lastPublishedOutlineAnchorRef = useRef<OutlineAnchor | undefined>(undefined)
  const anchorWrappersRef = useRef<HTMLElement[]>([])
  const outlineJumpAnchorRef = useRef<OutlineAnchor | undefined>(undefined)
  const activationFrameRef = useRef(0)
  const deferredCardFrameRef = useRef(0)
  const outlineHighlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const outlineOpenRef = useRef(outlineOpen)
  outlineOpenRef.current = outlineOpen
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
    if (distanceFromBottom <= FOLLOW_BOTTOM_MARGIN_PX) programmaticBottomScrollRef.current = false
    if (distanceFromBottom <= 32) {
      hasUnreadUpdatesRef.current = false
      setHasUnreadScrollUpdates(false)
      setUnreadMessageCount(0)
    }
    const visible =
      !initialBottomRef.current.active &&
      !programmaticBottomScrollRef.current &&
      (distanceFromBottom > FOLLOW_BOTTOM_MARGIN_PX || (hasUnreadUpdatesRef.current && distanceFromBottom > 32))
    setShowScrollBottom((prev) => (prev === visible ? prev : visible))
  }, [])

  const setFollowingBottom = useCallback((following: boolean): void => {
    stickToBottomRef.current = following
    if (following) reflowAnchorRef.current = undefined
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
    reflowAnchorRef.current = undefined
    activeCalibrationRef.current?.cancel()
    activeCalibrationRef.current = {
      conversationId,
      kind: 'anchor',
      cancel: calibrateScroll(scroller, { target, alignment }),
    }
  }, [conversationId, stopFollowingBottom])

  const resolveReadingAnchor = useCallback((): OutlineAnchor | undefined => {
    const scroller = scrollRef.current
    const wrappers = anchorWrappersRef.current
    if (scroller === null || wrappers.length === 0) return undefined
    const line = getOutlineReadingLine(scroller)
    if (line === undefined) return undefined
    const index = Math.max(0, findOutlineReadingIndex(wrappers.length, (i) => wrappers[i]!.getBoundingClientRect().top, line))
    const wrapper = wrappers[index]!
    const entryId = wrapper.dataset.entryId
    if (!entryId) return undefined
    const headings = Array.from(wrapper.querySelectorAll<HTMLElement>(TURN_HEADING_SELECTOR))
    const visible = headings.filter(heading => !heading.closest('[hidden]'))
    const active = findOutlineReadingIndex(visible.length, (i) => visible[i]!.getBoundingClientRect().top, line)
    return active >= 0 ? { entryId, headingIndex: headings.indexOf(visible[active]!) } : { entryId }
  }, [])

  const isReadingHistory = useCallback((): boolean => {
    const scroller = scrollRef.current
    if (scroller === null || initialBottomRef.current.active || stickToBottomRef.current) return false
    return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight > 48
  }, [])

  const publishAnchor = useCallback((next: OutlineAnchor | undefined, opening = false): void => {
    if (outlineOpenRef.current && anchorTrackingEnabled && (opening || !sameOutlineAnchor(next, lastPublishedOutlineAnchorRef.current))) {
      lastPublishedOutlineAnchorRef.current = next
      notifyActiveOutlineChange(next)
    }
  }, [anchorTrackingEnabled, notifyActiveOutlineChange])

  const scheduleActivation = useCallback((): void => {
    const wantOutline = anchorTrackingEnabled && outlineOpenRef.current
    const wantReading = isReadingHistory()
    if (!wantReading && scrollRef.current?.clientWidth === viewportWidthRef.current) reflowAnchorRef.current = undefined
    if (!wantOutline && !wantReading) return
    if (activationFrameRef.current !== 0) return
    activationFrameRef.current = requestAnimationFrame(() => {
      activationFrameRef.current = 0
      if (!mountedRef.current) return
      const scroller = scrollRef.current
      // A pending animation frame may see the new layout before ResizeObserver corrects it.
      if (scroller && isReadingHistory() && scroller.clientWidth === viewportWidthRef.current && scroller.clientWidth > 0) {
        const anchor = reflowAnchorRef.current
        if (!anchor?.insideAnswer || anchor.scrollTop !== scroller.scrollTop || !scroller.contains(anchor.element)) {
          reflowAnchorRef.current = captureReflowAnchor(scroller)
        }
      }
      if (anchorTrackingEnabled && outlineOpenRef.current && !outlineJumpAnchorRef.current) publishAnchor(resolveReadingAnchor())
    })
  }, [anchorTrackingEnabled, publishAnchor, resolveReadingAnchor, isReadingHistory])

  const releaseOutlineJumpLock = useCallback((): void => { outlineJumpAnchorRef.current = undefined }, [])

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
      lastPublishedOutlineAnchorRef.current = undefined
      outlineJumpAnchorRef.current = undefined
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
    ({ entryId, headingIndex, cardId }: OutlineAnchor): boolean => {
      const wrapper = findEntryElement(innerRef.current, entryId)
      if (!wrapper) return false
      stopFollowingBottom()
      const reveal = (el: HTMLElement) => {
        el.scrollIntoView({ behavior: 'smooth', block: 'start' })
        armScrollCalibration(el, 'start')
      }
      const findTarget = () => cardId !== undefined
        ? wrapper.querySelector<HTMLElement>(`[data-outline-card-id="${escapeAttrValue(cardId)}"]`)
        : headingIndex !== undefined ? wrapper.querySelectorAll<HTMLElement>(TURN_HEADING_SELECTOR)[headingIndex] : wrapper
      const target = findTarget()
      if (cardId !== undefined && typeof CustomEvent === 'function') {
        // Bubble from the card to its owning group. Events sent to the turn never reach its children.
        ;(target ?? wrapper).dispatchEvent(new CustomEvent('helmx:reveal-outline-card', { detail: { cardId }, bubbles: true }))
      }
      if (target && !target.closest('[hidden]')) reveal(target)
      else {
        if (target?.closest('.msg-ai-process-body[hidden]')) wrapper.querySelector<HTMLButtonElement>('[data-process-toggle="shell"]')?.click()
        if (deferredCardFrameRef.current !== 0) cancelAnimationFrame(deferredCardFrameRef.current)
        deferredCardFrameRef.current = requestAnimationFrame(() => {
          deferredCardFrameRef.current = 0
          if (mountedRef.current && wrapper.isConnected) reveal(findTarget() ?? wrapper)
        })
      }
      wrapper.focus({ preventScroll: true })
      setLocalHighlightEntryId(entryId)
      const anchor = { entryId, ...(headingIndex !== undefined ? { headingIndex } : {}), ...(cardId !== undefined ? { cardId } : {}) }
      outlineJumpAnchorRef.current = anchor
      publishAnchor(anchor, true)
      if (outlineHighlightTimerRef.current !== null) clearTimeout(outlineHighlightTimerRef.current)
      outlineHighlightTimerRef.current = setTimeout(() => {
        outlineHighlightTimerRef.current = null
        if (mountedRef.current) setLocalHighlightEntryId((cur) => (cur === entryId ? null : cur))
      }, 2400)
      return true
    },
    [armScrollCalibration, publishAnchor, stopFollowingBottom],
  )

  useLayoutEffect(() => {
    const scroller = scrollRef.current, inner = innerRef.current
    if (scroller === null || inner === null) return
    anchorWrappersRef.current = Array.from(inner.querySelectorAll<HTMLElement>(':scope > [data-entry-id]'))
    scheduleActivation()
    return () => { anchorWrappersRef.current = [] }
  }, [anchorSignature, scheduleActivation])

  // The popover starts at a fresh reading position even if the timeline moved while it was closed.
  useLayoutEffect(() => {
    if (anchorTrackingEnabled && outlineOpen) publishAnchor(outlineJumpAnchorRef.current ?? resolveReadingAnchor(), true)
  }, [anchorTrackingEnabled, outlineOpen, anchorSignature, publishAnchor, resolveReadingAnchor])

  useEffect(() => {
    if (!outlineScrollRequest || outlineScrollRequest.tick === lastOutlineTickRef.current) return
    if (jumpToOutlineTarget(outlineScrollRequest)) lastOutlineTickRef.current = outlineScrollRequest.tick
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
      const row = findEntryElement(innerRef.current, position.chunk ?? String(position.entryId))
      if (!row) return false
      const { element, rect, offset, answer } = resolveTimelineReadingTarget(row, position, el.clientHeight)
      armScrollCalibration(element, answer ?? offset)
      const delta = rect.top - el.getBoundingClientRect().top - offset
      if (Math.abs(delta) > 1) el.scrollTop += delta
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
      if (!findEntryElement(innerRef.current, pending.chunk ?? String(pending.entryId)) && !revealReadingEntry(pending.entryId)) fallbackToLatest(true)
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
    if (el.scrollHeight - el.scrollTop - el.clientHeight <= FOLLOW_BOTTOM_MARGIN_PX) programmaticBottomScrollRef.current = false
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
    const cancel = calibrateScroll(scroller, {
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
      if (initialBottomRef.current.active) {
        lastScrollTopRef.current = top
        scheduleActivation()
        setShowScrollBottom(false)
        return
      }
      // A width change can clamp scrollTop before ResizeObserver runs. Keep the old anchor until then.
      if (reflowAnchorRef.current && el.clientWidth !== viewportWidthRef.current) return
      const maxTop = el.scrollHeight - el.clientHeight
      const distanceFromBottom = maxTop - top
      const disclosureScrolling = el.hasAttribute(DISCLOSURE_SCROLLING_ATTR)
      // A layout change can clamp scrollTop before the scroll event is delivered.
      if (top < lastScrollTopRef.current && distanceFromBottom > 1 && maxTop === lastScrollMaxRef.current) {
        if (!disclosureScrolling) {
          inspectionPausedRef.current = false
          stopFollowingBottom()
        }
      } else if (!tailTrimmed && !inspectionPausedRef.current && !disclosureScrolling && distanceFromBottom <= 32 && top > lastScrollTopRef.current) {
        setFollowingBottom(true)
      }
      lastScrollTopRef.current = top
      syncScrollBottomVisibility(el)
      scheduleActivation()
    }
    const onWheel = (e: WheelEvent): void => { if (e.deltaY < 0) stopFollowingBottom() }
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'ArrowUp' || e.key === 'PageUp' || e.key === 'Home') stopFollowingBottom()
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    el.addEventListener('wheel', onWheel, { passive: true })
    const stopListening = listenForOutlineScrollInput(el, () => {
      inspectionPausedRef.current = false
      releaseOutlineJumpLock()
    })
    el.addEventListener('keydown', onKeyDown, { passive: true })
    return () => {
      el.removeEventListener('scroll', onScroll)
      el.removeEventListener('wheel', onWheel)
      stopListening()
      el.removeEventListener('keydown', onKeyDown)
    }
  }, [stopFollowingBottom, setFollowingBottom, syncScrollBottomVisibility, scheduleActivation, releaseOutlineJumpLock, tailTrimmed])

  useEffect(() => {
    const inner = innerRef.current, scroller = scrollRef.current
    if (inner === null || scroller === null) return
    const syncReflow = (): void => {
      const width = scroller.clientWidth
      if (width <= 0) return
      const widthChanged = width !== viewportWidthRef.current
      const anchor = reflowAnchorRef.current
      if (anchor?.insideAnswer) reflowAnchorRef.current = undefined
      if (anchor && !scroller.hasAttribute(DISCLOSURE_SCROLLING_ATTR)) {
        restoreReflowAnchor(scroller, anchor, widthChanged)
        lastScrollTopRef.current = scroller.scrollTop
      }
      if (widthChanged) {
        viewportWidthRef.current = width
        const next = resolveCharsPerLine(width)
        setCharsPerLine((prev) => (prev === next ? prev : next))
      }
    }
    syncReflow()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
      syncReflow()
      const el = scrollRef.current
      if (el === null) return
      if (stickToBottomRef.current) {
        el.scrollTop = el.scrollHeight
        lastScrollTopRef.current = el.scrollTop
      }
      syncScrollBottomVisibility(el)
      scheduleActivation()
    })
    ro.observe(inner); ro.observe(scroller)
    return () => ro.disconnect()
  }, [syncScrollBottomVisibility, scheduleActivation])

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
