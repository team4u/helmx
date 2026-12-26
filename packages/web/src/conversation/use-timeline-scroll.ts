import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { DISCLOSURE_SCROLLING_ATTR, findOutlineReadingIndex, getOutlineReadingLine, listenForOutlineScrollInput, useReadingPosition } from '@helmx/ui'
import type { ConversationEntry } from '@helmx/protocol/browser'
import type { HelmxStoreValue } from '../lib/types.js'
import { answerReadingOffset, captureTimelineReadingPosition, parseTimelineReadingPosition, resolveTimelineReadingTarget } from './timeline-reading-position.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import { sameOutlineAnchor, type OutlineAnchor } from './outline-model.js'
import {
  bottomIndicator, CAUGHT_UP, followsBottom, keepsReadingPosition, modeAfterScroll, prependsHistory, readingHistory, timelineUpdate,
  type ScrollMode, type ScrollPosition, type TimelineSnapshot,
} from './timeline-scroll-model.js'
import {
  matchesElementEntryId,
  resolveCharsPerLine,
} from './timeline-containment-model.js'
import { captureReflowAnchor, captureTimelineScrollAnchor, restoreReflowAnchor, restoreTimelineScrollAnchor, type AnswerPosition, type TimelineScrollAnchor } from './timeline-scroll-anchor.js'

const HEADING_SELECTOR = ':is(h1, h2, h3):not(.sr-only)'
const ANSWER_HEADINGS = `.msg-ai-block > .msg-ai-body ${HEADING_SELECTOR}`
const PROCESS_TEXT = '.msg-ai-process-body > .trace-group-steps > .msg-ai-body'

function findHeading(wrapper: HTMLElement, heading: NonNullable<OutlineAnchor['headingIndex']>) {
  if (typeof heading === 'number') return wrapper.querySelectorAll<HTMLElement>(ANSWER_HEADINGS)[heading]
  const block = wrapper.querySelectorAll<HTMLElement>(PROCESS_TEXT)[heading.processBlock]
  return heading.index === undefined ? block : block?.querySelectorAll<HTMLElement>(HEADING_SELECTOR)[heading.index]
}

type AnchorAlignment = 'start' | 'center' | number | AnswerPosition

// One conversation owns one pending scroll write. Reading-line measurements never move the viewport.
interface Viewport {
  mode: ScrollMode
  position: ScrollPosition
  lastScroll?: ScrollPosition
  width: number
  reflow?: ReturnType<typeof captureReflowAnchor>
  write?: number
  measure?: number
  older?: Promise<void>
  beforeCommit?: { anchor: TimelineScrollAnchor; prepend: boolean }
  previous?: TimelineSnapshot
  latest?: number
  wrappers: HTMLElement[]
  outlineTick?: number
  locked?: OutlineAnchor
  published?: OutlineAnchor
}

function cancelWrite(view: Viewport) {
  if (view.write !== undefined) cancelAnimationFrame(view.write)
  view.write = undefined
  view.beforeCommit = undefined
}

function changeMode(view: Viewport, el: HTMLElement, mode: ScrollMode) {
  // Reading input cancels navigation, but must not cancel compensation for a committed prepend.
  if (!keepsReadingPosition(view.mode) || !keepsReadingPosition(mode)) cancelWrite(view)
  view.mode = mode
  view.locked = undefined
  if (!keepsReadingPosition(mode)) view.reflow = undefined
  // Let native scroll anchoring help only while detached.
  el.toggleAttribute('data-following-bottom', followsBottom(mode))
}

function nextWrite(view: Viewport, apply: () => void) {
  const id = requestAnimationFrame(() => {
    if (view.write !== id) return
    view.write = undefined
    apply()
  })
  view.write = id
}

const escapeAttrValue = (value: string): string => value.replace(/["\\]/g, (ch) => `\\${ch}`)

function findEntryElement(container: HTMLElement | null, entryId: string): HTMLElement | null {
  if (container === null) return null
  for (const el of container.querySelectorAll<HTMLElement>('[data-entry-id]')) {
    if (matchesElementEntryId(el, entryId)) return el
  }
  return null
}

// Wait for smooth scrolling and content-visibility layout to settle before correcting residual drift.
function calibrate(view: Viewport, scroller: HTMLElement, goal?: { target: HTMLElement; alignment: AnchorAlignment }) {
  const readingWidth = goal && typeof goal.alignment !== 'string' ? scroller.clientWidth : undefined
  let lastTop = Number.NaN, lastSample = Number.NaN
  let corrections = 0, quietFrames = 0, frames = 0
  const finish = () => { view.mode = goal ? 'reading' : 'following' }
  const tick = () => {
    if (!(goal?.target ?? scroller).isConnected || ++frames > (goal ? 450 : 300)) return finish()
    if (readingWidth !== undefined && scroller.clientWidth !== readingWidth) return finish()
    const top = scroller.scrollTop
    let value: number
    if (goal) {
      const { target, alignment } = goal
      const rect = target.getBoundingClientRect(), viewport = scroller.getBoundingClientRect()
      // A placeholder can be shorter than the saved offset until the answer finishes rendering.
      if (typeof alignment === 'object' && rect.height <= -alignment.offset) {
        quietFrames = 0
        return nextWrite(view, tick)
      }
      const offset = typeof alignment === 'object' ? answerReadingOffset(alignment, rect, scroller.clientHeight)
        : alignment === 'center' ? (viewport.height - rect.height) / 2 : alignment === 'start' ? 0 : alignment
      value = rect.top - viewport.top - offset
    } else value = scroller.scrollHeight
    const stable = goal ? Math.abs(value - lastSample) <= 1 : value === lastSample
    quietFrames = top === lastTop && stable ? quietFrames + 1 : 0
    lastTop = top
    lastSample = value
    if (quietFrames >= 3 && (goal ? Math.abs(value) > 2 : value - top - scroller.clientHeight > 1)) {
      if (++corrections > (goal ? 3 : 8)) return finish()
      quietFrames = 0
      scroller.scrollTop = goal ? top + value : value
    } else if (quietFrames >= (goal ? 45 : 48)) return finish()
    nextWrite(view, tick)
  }
  nextWrite(view, tick)
}

function readingAnchor(scroller: HTMLElement, wrappers: HTMLElement[]): OutlineAnchor | undefined {
  const line = getOutlineReadingLine(scroller)
  if (line === undefined || !wrappers.length) return
  const atLine = (elements: HTMLElement[]) => findOutlineReadingIndex(elements.length, i => elements[i]!.getBoundingClientRect().top, line)
  const wrapper = wrappers[Math.max(0, atLine(wrappers))]!
  const entryId = wrapper.dataset.entryId
  if (!entryId) return
  const headings = Array.from(wrapper.querySelectorAll<HTMLElement>(ANSWER_HEADINGS))
  const index = atLine(headings)
  if (index >= 0) return { entryId, headingIndex: index }
  const process = wrapper.querySelector<HTMLElement>('.msg-ai-process-body:not([hidden])')
  if (process && process.getBoundingClientRect().bottom >= line) {
    const updates = Array.from(wrapper.querySelectorAll<HTMLElement>(PROCESS_TEXT))
    const processBlock = atLine(updates)
    const block = updates[processBlock]
    if (block) {
      const title = atLine(Array.from(block.querySelectorAll<HTMLElement>(HEADING_SELECTOR)))
      return { entryId, headingIndex: { processBlock, index: title < 0 ? undefined : title } }
    }
  }
  return { entryId }
}

export interface TimelineOutlineScrollRequest extends OutlineAnchor {
  tick: number
}

export interface UseTimelineScrollOptions extends TimelineSnapshot {
  conversationId: number
  detailsReady: boolean
  isError?: boolean
  anchorSignature: string
  highlightedEntry: { conversationId: number; entryId: number } | null
  outlineScrollRequest?: TimelineOutlineScrollRequest | null
  outlineOpen?: boolean
  onActiveOutlineChange?: (anchor: OutlineAnchor | undefined) => void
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
  const [bottom, setBottom] = useState(CAUGHT_UP)
  const [highlight, setHighlight] = useState<OutlineAnchor>()
  const [charsPerLine, setCharsPerLine] = useState<number>(() =>
    resolveCharsPerLine(typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : undefined),
  )

  const scrollRef = useRef<HTMLDivElement | null>(null)
  const innerRef = useRef<HTMLDivElement | null>(null)
  const bottomRef = useRef<HTMLDivElement | null>(null)
  const errorNoticeRef = useRef<HTMLDivElement | null>(null)
  const view = useMemo<Viewport>(() => ({
    mode: 'initial', position: { top: 0, max: 0 }, width: 0, wrappers: [],
  }), [conversationId])
  const tracking = outlineOpen && onActiveOutlineChange !== undefined
  const publish = useStableCallback((opening = false) => {
    const el = scrollRef.current
    if (!el || !tracking) return
    const anchor = view.locked ?? readingAnchor(el, view.wrappers)
    if (!opening && sameOutlineAnchor(anchor, view.published)) return
    view.published = anchor
    onActiveOutlineChange(anchor)
  })

  const sync = useStableCallback((el: HTMLElement, { scrolled, added }: { scrolled?: boolean; added?: number } = {}) => {
    if (scrolled && view.reflow && el.clientWidth !== view.width) return
    const position = { top: el.scrollTop, max: el.scrollHeight - el.clientHeight }
    if (scrolled && !el.hasAttribute(DISCLOSURE_SCROLLING_ATTR)) {
      const next = modeAfterScroll(view.mode, view.lastScroll ?? view.position, position, tailTrimmed)
      if (next !== view.mode) changeMode(view, el, next)
    }
    // A layout pass can observe a new scrollTop before the browser dispatches its scroll event.
    if (scrolled || followsBottom(view.mode) || !view.lastScroll) view.lastScroll = position
    view.position = position
    const { mode } = view
    setBottom(prev => bottomIndicator(prev, mode, position.max - position.top, added))
    const reading = readingHistory(view)
    if (!reading && el.clientWidth === view.width) view.reflow = undefined
    if ((!reading && !tracking) || view.measure !== undefined) return
    view.measure = requestAnimationFrame(() => {
      view.measure = undefined
      // A frame may see the new layout before ResizeObserver corrects it. Keep the pre-resize anchor.
      const anchor = view.reflow
      if (readingHistory(view) && el.clientWidth === view.width && view.width > 0 &&
        (!anchor?.insideAnswer || anchor.scrollTop !== el.scrollTop || !el.contains(anchor.element))) {
        view.reflow = captureReflowAnchor(el)
      }
      publish()
    })
  })

  const syncLayout = useStableCallback((el: HTMLElement, added?: number) => {
    if (followsBottom(view.mode)) el.scrollTop = el.scrollHeight
    sync(el, { added })
    if (view.mode === 'initial' && detailsReady && view.write === undefined) calibrate(view, el)
  })

  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    el.toggleAttribute('data-following-bottom', followsBottom(view.mode))
    if (view.previous && keepsReadingPosition(view.mode)) el.scrollTop = view.position.top
    setLoadingOlder(false)
    setHighlight(undefined)
    if (!view.previous) setBottom(CAUGHT_UP)
    return () => {
      // Activity disconnects effects while retaining the viewport and its last non-hidden position.
      view.position.top = el.scrollTop || view.position.top
      if (view.measure !== undefined) cancelAnimationFrame(view.measure)
      view.measure = undefined
      cancelWrite(view)
      if (view.mode === 'locating' && view.locked) view.outlineTick = undefined
      if (view.mode === 'locating' || view.mode === 'restoring') view.mode = 'reading'
      view.older = undefined
    }
  }, [view])

  useLayoutEffect(() => {
    if (!tracking || !innerRef.current) return
    view.wrappers = Array.from(innerRef.current.querySelectorAll<HTMLElement>(':scope > [data-entry-id]'))
    publish(true)
    return () => { view.wrappers = [] }
  }, [view, tracking, anchorSignature, publish])

  const latestReset = Math.max(latestResetEntryId ?? 0, detailEntries.findLast(entry => entry.kind === 'pi.reset')?.id ?? 0)
  const { pending, cancel: cancelReading, clear: clearReading, isPending } = useReadingPosition({
    scopeKey: `conv:${conversationId}`, scroller: scrollRef, active: readingActive, ready: detailsReady,
    skipRestore: highlightedEntry ? `link:${highlightedEntry.entryId}` : outlineScrollRequest ? `outline:${outlineScrollRequest.tick}` : sendingPending,
    canSave: canSaveReadingPosition,
    parse: parseTimelineReadingPosition,
    capture: (el) => {
      if (el.hasAttribute(DISCLOSURE_SCROLLING_ATTR)) return undefined
      return followsBottom(view.mode) && !tailTrimmed ? null : captureTimelineReadingPosition(el, latestEntryId)
    },
    restore: (el, position) => {
      if (latestReset > position.savedAtEntryId) return false
      const row = findEntryElement(innerRef.current, position.chunk ?? String(position.entryId))
      if (!row) return false
      changeMode(view, el, 'restoring')
      const { element, rect, offset, answer } = resolveTimelineReadingTarget(row, position, el.clientHeight)
      const delta = rect.top - el.getBoundingClientRect().top - offset
      if (Math.abs(delta) > 1) el.scrollTop += delta
      calibrate(view, el, { target: element, alignment: answer ?? offset })
      sync(el)
      return true
    },
  })

  const follow = useStableCallback((mode: 'initial' | 'following', discard = true) => {
    if (discard) clearReading()
    else cancelReading()
    const el = scrollRef.current
    if (el) changeMode(view, el, mode)
    setBottom(CAUGHT_UP)
  })
  const scrollToBottomAndFollow = useStableCallback(() => {
    follow('following')
    const el = scrollRef.current
    if (!el) return
    if (typeof el.scrollTo === 'function') el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
    else el.scrollTop = el.scrollHeight
    sync(el)
  })
  const pauseFollowingForInspection = useStableCallback(() => {
    cancelReading()
    if (scrollRef.current) changeMode(view, scrollRef.current, 'paused')
  })

  const cachedAnchor = pending && detailEntries.some(entry => entry.id === pending.entryId)
  const revealReadingEntry = useStableCallback((entryId: number) => onRevealReadingEntry?.(entryId) ?? false)
  const requestedLatest = useStableCallback(() => onRestoreLatest?.())
  useLayoutEffect(() => {
    if (pending && detailsReady && isPending() && scrollRef.current) changeMode(view, scrollRef.current, 'restoring')
  }, [view, pending, detailsReady, isPending])
  useEffect(() => {
    if (!pending || !detailsReady || !isPending()) return
    const fallbackToLatest = (discard: boolean) => {
      follow('initial', discard)
      if (scrollRef.current) syncLayout(scrollRef.current)
      requestedLatest()
    }
    if (latestReset > pending.savedAtEntryId) return fallbackToLatest(true)
    if (cachedAnchor) {
      if (!findEntryElement(innerRef.current, pending.chunk ?? String(pending.entryId)) && !revealReadingEntry(pending.entryId)) fallbackToLatest(true)
      return
    }
    if (!fetchAroundEntry) return fallbackToLatest(false)
    const abort = new AbortController()
    void fetchAroundEntry(conversationId, pending.entryId, { signal: abort.signal, savedAtEntryId: pending.savedAtEntryId, isCurrent: isPending })
      .then(result => { if (!abort.signal.aborted && isPending() && result !== 'ready') fallbackToLatest(result === 'missing') })
    return () => abort.abort()
  }, [pending, conversationId, detailsReady, cachedAnchor, latestReset, fetchAroundEntry, revealReadingEntry, isPending, follow, syncLayout, requestedLatest])

  const highlightId = highlightedEntry?.conversationId === conversationId ? highlightedEntry.entryId : undefined
  const highlightScrollRef = useCallback((node: HTMLDivElement | null) => {
    if (!node || highlightId === undefined || !matchesElementEntryId(node, String(highlightId))) return
    // Child refs attach before the scroll container on the first commit.
    const el = scrollRef.current ?? node.closest<HTMLElement>('.timeline-scroll')
    if (!el) return
    changeMode(view, el, 'locating')
    node.scrollIntoView({ behavior: 'smooth', block: 'center' })
    calibrate(view, el, { target: node, alignment: 'center' })
  }, [view, highlightId])

  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el || highlightId === undefined || findEntryElement(innerRef.current, String(highlightId))) return
    changeMode(view, el, 'reading')
    if (detailsReady && isError) errorNoticeRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }, [view, highlightId, detailsReady, isError, anchorSignature])

  const jumpToTimelineAnchor = useStableCallback(({ entryId, headingIndex, cardId }: OutlineAnchor): boolean => {
    const el = scrollRef.current, wrapper = findEntryElement(innerRef.current, entryId)
    if (!el || !wrapper) return false
    const findTarget = () => cardId !== undefined
      ? wrapper.querySelector<HTMLElement>(`[data-outline-card-id="${escapeAttrValue(cardId)}"]`)
      : headingIndex !== undefined ? findHeading(wrapper, headingIndex) : wrapper
    const target = findTarget()
    const deferred = !target || !!target.closest('[hidden]')
    if (target?.closest('.msg-ai-process-body[hidden]')) wrapper.querySelector<HTMLButtonElement>('[data-process-toggle]')?.click()
    cancelReading()
    changeMode(view, el, 'locating')
    const reveal = (node: HTMLElement) => {
      node.scrollIntoView({ behavior: 'smooth', block: 'start' })
      calibrate(view, el, { target: node, alignment: 'start' })
    }
    if (deferred) nextWrite(view, () => {
      if (wrapper.isConnected) reveal(findTarget() ?? wrapper)
      else view.mode = 'reading'
    })
    else reveal(target)
    wrapper.focus({ preventScroll: true })
    view.locked = { entryId, ...(headingIndex !== undefined && { headingIndex }), ...(cardId !== undefined && { cardId }) }
    setHighlight(view.locked)
    publish(true)
    return true
  })

  useEffect(() => {
    if (!outlineScrollRequest || outlineScrollRequest.tick === view.outlineTick) return
    if (jumpToTimelineAnchor(outlineScrollRequest)) view.outlineTick = outlineScrollRequest.tick
  }, [view, outlineScrollRequest, anchorSignature, jumpToTimelineAnchor])

  useEffect(() => {
    if (!highlight) return
    const timer = setTimeout(() => setHighlight(undefined), 2400)
    return () => clearTimeout(timer)
  }, [highlight])

  useLayoutEffect(() => {
    const el = scrollRef.current, inner = innerRef.current
    if (!el || !inner) return
    const scroll = () => sync(el, { scrolled: true })
    const interruptFollow = () => changeMode(view, el, 'reading')
    const interrupt = () => {
      cancelReading()
      if (view.mode !== 'following') interruptFollow()
    }
    // The shared outline listener releases mouse clicks. Calibration also yields to pen and touch.
    const pointer = (event: PointerEvent) => { if (event.pointerType !== 'mouse') interrupt() }
    const wheel = (event: WheelEvent) => { if (view.mode === 'following' && event.deltaY < 0) interruptFollow() }
    const key = (event: KeyboardEvent) => {
      if (view.mode !== 'following' || event.defaultPrevented || (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable="true"]'))) return
      if (['ArrowUp', 'PageUp', 'Home'].includes(event.key)) interruptFollow()
    }
    const stopListening = listenForOutlineScrollInput(el, interrupt)
    el.addEventListener('scroll', scroll, { passive: true })
    el.addEventListener('wheel', wheel, { passive: true })
    el.addEventListener('keydown', key)
    el.addEventListener('pointerdown', pointer, { passive: true })
    el.addEventListener('touchstart', interrupt, { passive: true })

    const reflow = () => {
      const width = el.clientWidth
      if (width <= 0) return
      const changed = width !== view.width
      const anchor = view.reflow
      if (anchor?.insideAnswer) view.reflow = undefined
      if (anchor && !el.hasAttribute(DISCLOSURE_SCROLLING_ATTR)) restoreReflowAnchor(el, anchor, changed)
      if (changed) {
        view.width = width
        setCharsPerLine(resolveCharsPerLine(width))
      }
    }
    reflow()
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => {
      reflow()
      syncLayout(el)
    })
    observer?.observe(inner)
    observer?.observe(el)
    return () => {
      el.removeEventListener('scroll', scroll)
      el.removeEventListener('wheel', wheel)
      el.removeEventListener('keydown', key)
      el.removeEventListener('pointerdown', pointer)
      el.removeEventListener('touchstart', interrupt)
      stopListening()
      observer?.disconnect()
    }
  }, [view, sync, syncLayout, cancelReading])

  // Measure the reader at commit time, even if a history request started several scrolls ago.
  const captureBeforeEntriesCommit = useStableCallback((nextConversationId: number, nextEntries: readonly ConversationEntry[]) => {
    const el = scrollRef.current
    if (!el || conversationId !== nextConversationId || !detailsReady || !keepsReadingPosition(view.mode) || view.write !== undefined) return
    const anchor = captureTimelineScrollAnchor(el)
    if (anchor) view.beforeCommit = { anchor, prepend: prependsHistory(detailEntries, nextEntries) }
  })
  useLayoutEffect(() => {
    const el = scrollRef.current, snapshot = view.beforeCommit
    if (!el || !snapshot) return
    view.beforeCommit = undefined
    const restore = () => {
      restoreTimelineScrollAnchor(el, snapshot.anchor)
      sync(el)
    }
    // Prepending can remount a partial turn. Let its new content lay out before measuring the tail.
    if (snapshot.prepend) nextWrite(view, restore)
    else restore()
  }, [view, detailEntries, sync])

  const loadEarlierEntries = useStableCallback(() => {
    const el = scrollRef.current
    if (!el || view.older) return
    cancelReading()
    changeMode(view, el, 'reading')
    setLoadingOlder(true)
    const request = fetchEarlierEntries(conversationId)
    view.older = request
    void request.finally(() => {
      if (view.older !== request) return
      view.older = undefined
      setLoadingOlder(false)
    })
  })

  useEffect(() => {
    if (sendingPending) follow('following')
  }, [view, sendingPending, follow])

  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    if (readingActive && view.latest && latestReset > view.latest) {
      follow('following')
      requestedLatest()
    }
    view.latest = Math.max(latestEntryId ?? 0, latestReset)
    const next = { detailEntries, visibleItems, lastHumanKey, contentFingerprint, renderedTailFingerprint }
    const update = detailsReady && view.previous
      ? timelineUpdate(view.previous, next, { mode: view.mode, readingActive, tailTrimmed, sendingPending }) : undefined
    if (detailsReady) view.previous = next
    if (update === 'follow') follow('following')
    syncLayout(el, typeof update === 'number' ? update : undefined)
  }, [view, contentFingerprint, renderedTailFingerprint, detailEntries, visibleItems, lastHumanKey, detailsReady, latestEntryId,
    latestReset, readingActive, sendingPending, tailTrimmed, follow, requestedLatest, syncLayout])

  return {
    scrollRef, innerRef, bottomRef, errorNoticeRef, charsPerLine, loadingOlder, restoringEntryId: pending?.entryId, localHighlightEntryId: highlight?.entryId ?? null,
    showScrollBottom: bottom.visible, hasUnreadScrollUpdates: bottom.unread !== null, unreadMessageCount: bottom.unread ?? 0,
    highlightScrollRef, scrollToBottomAndFollow, pauseFollowingForInspection, loadEarlierEntries, captureBeforeEntriesCommit, jumpToTimelineAnchor,
  }
}
