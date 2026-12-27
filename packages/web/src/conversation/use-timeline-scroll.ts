import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { DISCLOSURE_SCROLLING_ATTR, useReadingPosition } from '@helmx/ui'
import { parseCanonicalId, type ConversationEntry, type ConversationLive, type ConversationSummary } from '@helmx/protocol/browser'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { conversationsApi } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'
import { useHelmxExternalStore, useStoreActions } from '../lib/store-context.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import { dialogueNavigation } from './dialogue-navigation.js'
import { hasDialogueEntry } from './entry-window-model.js'
import { isEntryInInheritedForkContext } from './fork-context-model.js'
import type { OutlineAnchor } from './outline-model.js'
import { entryAnchorId, timelineAnchorId } from './timeline-entries.js'
import { resolveCharsPerLine } from './timeline-containment-model.js'
import { captureTimelineReadingPosition, parseTimelineReadingPosition } from './timeline-reading-position.js'
import { CAUGHT_UP, prependsHistory, timelineUpdate, type TimelineSnapshot } from './timeline-scroll-model.js'
import { TimelineViewport } from './timeline-viewport.js'
import type { TimelineView } from './use-timeline-view.js'

export interface TimelineOutlineScrollRequest extends OutlineAnchor { tick: number }

interface TimelineScrollInput {
  conversation: Pick<ConversationSummary, 'id' | 'lastEntryId' | 'status' | 'contextUsage'>
  detailEntries: readonly ConversationEntry[]
  view: Pick<TimelineView, 'visibleItems' | 'lastHumanKey' | 'tailTrimmed' | 'isForkFolded' | 'forkPartition' | 'setForkCollapsed'>
  live?: ConversationLive
  detailsReady: boolean
  hasOlder?: boolean
  historyError?: string
  latestResetEntryId?: number
  highlightedEntry?: { conversationId: number; entryId: number } | null
  outlineScrollRequest?: TimelineOutlineScrollRequest | null
  outlineOpen?: boolean
  onActiveOutlineChange?: (anchor: OutlineAnchor | undefined) => void
  readingActive?: boolean
  sendingPending?: boolean
}

type Page = 'older' | 'newer' | 'latest'

interface Session {
  viewport: TimelineViewport
  previous?: TimelineSnapshot
  link?: number
  locating?: 'link' | 'outline'
  tick?: number
  jump?: OutlineAnchor | number
  seek?: AbortController
}

export function useTimelineScroll({
  conversation, detailEntries, view, live, detailsReady, hasOlder, historyError, latestResetEntryId, highlightedEntry,
  outlineScrollRequest, outlineOpen = true, onActiveOutlineChange, readingActive = false, sendingPending = false,
}: TimelineScrollInput) {
  const { id, lastEntryId, status } = conversation
  const { tailTrimmed, visibleItems, lastHumanKey, isForkFolded, forkPartition, setForkCollapsed } = view
  const highlightId = highlightedEntry?.entryId
  const linkedRow = useMemo(() => highlightId === undefined ? undefined : entryAnchorId(visibleItems, highlightId), [visibleItems, highlightId])
  const compacting = conversation.contextUsage?.compacting === true
  const lastReset = useMemo(() => Math.max(latestResetEntryId ?? 0, detailEntries.findLast(entry => entry.kind === 'pi.reset')?.id ?? 0), [latestResetEntryId, detailEntries])
  const store = useHelmxExternalStore()
  const { loadConversationAroundEntry, loadConversationDetail, loadEarlierEntries, loadNewerEntries, pushNotice } = useStoreActions()
  const { t } = useWebLocale()
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const innerRef = useRef<HTMLDivElement | null>(null)
  const forkBoundaryRef = useRef<HTMLDivElement | null>(null)
  const errorNoticeRef = useRef<HTMLDivElement | null>(null)
  const [bottom, setBottom] = useState(CAUGHT_UP)
  const [highlight, setHighlight] = useState<OutlineAnchor>()
  const [charsPerLine, setCharsPerLine] = useState(() => resolveCharsPerLine(typeof window === 'undefined' ? undefined : window.innerWidth))
  const [request, setRequest] = useState<{ session: Session; page: Page }>()
  const session = useMemo<Session>(() => ({ viewport: new TimelineViewport() }), [id])
  const { viewport } = session
  const loading = request?.session === session ? request.page : undefined

  const navigation = useMemo(() => dialogueNavigation(visibleItems, detailEntries), [visibleItems, detailEntries])
  const [atStart, setAtStart] = useState<number>()
  const [readingFirst, setReadingFirst] = useState(false)
  const [seeking, setSeeking] = useState<Session>()
  const [previousTarget, setPreviousTarget] = useState<{ session: Session; entryId: number }>()
  const cancelJump = useStableCallback(() => {
    session.seek?.abort()
    session.seek = undefined
    if (highlightedEntry) store?.navActions.cancelHighlightedEntry(highlightedEntry)
    session.jump = undefined
  })
  const interrupt = useStableCallback(() => {
    cancelJump()
    reading.cancel()
  })

  useLayoutEffect(() => {
    if (readingActive) return store?.watchTimeline(id, () => !viewport.following)
  }, [readingActive, store, id, viewport])

  const nearStart = useStableCallback(() => {
    if (readingActive && hasOlder && !loading && !historyError && !session.seek && !session.jump) void fetchPage('older')
  })

  useLayoutEffect(() => {
    const disconnect = viewport.connect(scrollRef.current!, innerRef.current!, {
      bottom: setBottom, width: width => setCharsPerLine(resolveCharsPerLine(width)), interrupt, nearStart,
    })
    setHighlight(undefined)
    return () => {
      // StrictMode and Activity reconnect effects. Retry only navigation that never settled.
      if (viewport.mode === 'locating' && session.locating === 'link') session.link = undefined
      if (viewport.mode === 'locating' && session.locating === 'outline') session.tick = undefined
      session.seek?.abort()
      session.seek = undefined
      disconnect()
    }
  }, [session, viewport, interrupt, nearStart])

  const reading = useReadingPosition({
    scopeKey: `conv:${id}`, scroller: scrollRef, active: readingActive, ready: detailsReady,
    skipRestore: highlightId ?? (outlineScrollRequest ? `outline:${outlineScrollRequest.tick}` : sendingPending),
    canSave: () => store === null || store.getConversationDetail(id) !== undefined,
    parse: parseTimelineReadingPosition,
    capture: el => {
      if (el.hasAttribute(DISCLOSURE_SCROLLING_ATTR)) return undefined
      return viewport.following && !tailTrimmed ? null : captureTimelineReadingPosition(el, lastEntryId)
    },
    restore: (_, position) => lastReset <= position.savedAtEntryId && viewport.restore(position),
  })
  const { pending, isPending } = reading
  const reveal = useStableCallback((entryId: string) => {
    if (!isForkFolded || !(isEntryInInheritedForkContext(parseCanonicalId(entryId), forkPartition.anchorEntryId) ||
      forkPartition.inheritedItems.some(item => timelineAnchorId(item) === entryId))) return false
    setForkCollapsed(false)
    return true
  })

  const fetchPage = useStableCallback(async (page: Page) => {
    if (loading === page) return
    const current = { page, session }
    setRequest(current)
    try {
      if (page === 'latest') await loadConversationDetail(id, true, { silent: true, latest: true })
      else await (page === 'older' ? loadEarlierEntries : loadNewerEntries)(id)
    } catch (err) {
      const title = t(page === 'latest' ? 'conv.timeline.jumpToLatest' : page === 'older' ? 'conv.timeline.loadEarlier' : 'conv.timeline.loadNewer')
      pushNotice({ type: 'notification', level: 'error', title: t('conv.pane.actionFailedTitle', { title }),
        body: errorText(err), target: { kind: 'conversation', conversationId: id } })
    } finally {
      setRequest(active => active === current ? undefined : active)
    }
  })
  const pageHistory = useStableCallback((page: 'older' | 'newer') => {
    if (loading) return
    interrupt()
    viewport.transition('read')
    void fetchPage(page)
  })
  const followLatest = useStableCallback(() => {
    if (loading === 'latest') return
    cancelJump()
    store?.requests.abortRequestKey(`history:${id}`)
    reading.clear()
    setReadingFirst(false)
    viewport.followLatest()
    if (tailTrimmed) void fetchPage('latest')
  })
  const resetToLatest = useStableCallback((discard: boolean) => {
    if (discard) reading.clear()
    else reading.cancel()
    viewport.transition('open')
    viewport.layout()
    if (tailTrimmed) void fetchPage('latest')
  })

  const cached = pending && hasDialogueEntry(detailEntries, pending.entryId)
  useEffect(() => {
    if (!pending || !detailsReady || !isPending()) return
    if (lastReset > pending.savedAtEntryId) return resetToLatest(true)
    if (cached) {
      const key = pending.chunk ?? String(pending.entryId)
      if (!viewport.row(key) && !reveal(String(pending.entryId))) resetToLatest(true)
      return
    }
    const abort = new AbortController()
    void loadConversationAroundEntry(id, pending.entryId, { signal: abort.signal, savedAtEntryId: pending.savedAtEntryId, isCurrent: isPending })
      .then(result => { if (!abort.signal.aborted && isPending() && result !== 'ready') resetToLatest(result === 'missing') })
    return () => abort.abort()
  }, [id, viewport, pending, detailsReady, cached, lastReset, isForkFolded, loadConversationAroundEntry, reveal, isPending, resetToLatest])

  // Only cross the window boundary through the lightweight index. In particular,
  // a long stretch of automated updates must not require paging their bodies.
  const previousTurn = useStableCallback(async () => {
    if (session.seek) return
    const local = navigation.previous(viewport.currentEntry())
    interrupt()
    if (local !== undefined) {
      setPreviousTarget({ session, entryId: local })
      return
    }
    const first = navigation.first ?? detailEntries[0]?.id
    if (!first || !hasOlder || first === atStart) return
    const controller = new AbortController()
    session.seek = controller
    const { signal } = controller
    setSeeking(session)
    try {
      let cursor: string | undefined
      do {
        const page = await conversationsApi.getDetail(id, { view: 'outline', turns: 30, signal, ...(cursor ? { cursor } : { aroundEntryId: first }) })
        if (signal.aborted) return
        const target = page.outline?.findLast(row => row.origin === 'human' && row.entryId < first)
        if (target) {
          const result = await loadConversationAroundEntry(id, target.entryId, { signal })
          if (signal.aborted) return
          if (result === 'ready') setPreviousTarget({ session, entryId: target.entryId })
          else pushNotice({ type: 'notification', level: 'warning', title: t(result === 'missing' ? 'shell.nav.searchEntryGone' : 'shell.history.entryLoadFailed') })
          return
        }
        cursor = page.nextCursor
      } while (cursor)
      setAtStart(first)
    } catch (err) {
      if (!signal.aborted) pushNotice({ type: 'notification', level: 'error', title: t('shell.history.entryLoadFailed'), body: errorText(err) })
    } finally {
      if (session.seek === controller) session.seek = undefined
      if (!session.seek) setSeeking(active => active === session ? undefined : active)
    }
  })
  useLayoutEffect(() => {
    if (previousTarget?.session !== session) return
    const anchor = { entryId: String(previousTarget.entryId) }
    const row = viewport.row(anchor.entryId)
    if (row) {
      viewport.locate(row, anchor)
      setHighlight(anchor)
    }
    setPreviousTarget(undefined)
  }, [session, previousTarget, viewport])

  const tracking = outlineOpen && onActiveOutlineChange !== undefined
  const publish = useStableCallback((anchor: OutlineAnchor | undefined) => {
    if (tracking) onActiveOutlineChange?.(anchor)
    setReadingFirst(!viewport.following && !!anchor && navigation.previous(anchor.entryId) === undefined)
  })
  const canSeek = !!hasOlder && atStart !== (navigation.first ?? detailEntries[0]?.id)
  const trackPrevious = navigation.previous() !== undefined && !canSeek
  useLayoutEffect(() => viewport.trackOutline(tracking || trackPrevious ? publish : undefined), [viewport, tracking, trackPrevious, publish])

  useLayoutEffect(() => {
    if (session.link !== highlightId) {
      if (highlightId) session.seek?.abort()
      session.link = highlightId
      if (highlightId !== undefined || typeof session.jump === 'number') session.jump = highlightId
    }
    if (outlineScrollRequest && outlineScrollRequest.tick !== session.tick) {
      const { tick, ...anchor } = outlineScrollRequest
      cancelJump()
      session.tick = tick
      session.jump = anchor
    }
    if (!outlineScrollRequest && typeof session.jump === 'object') session.jump = undefined
    const jump = session.jump
    if (jump === undefined) return
    const key = typeof jump === 'number' ? String(jump) : jump.entryId
    const numeric = parseCanonicalId(key)
    const rowId = typeof jump === 'number' ? linkedRow : numeric ? entryAnchorId(visibleItems, numeric) : undefined
    const row = viewport.row(rowId ?? key)
    if (!row) {
      viewport.transition('read')
      if (!reveal(key) && typeof jump === 'number' && detailsReady && status === 'error') {
        errorNoticeRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      }
      return
    }
    session.jump = undefined
    const outline = typeof jump === 'number' ? undefined : jump
    session.locating = outline ? 'outline' : 'link'
    viewport.locate(row, outline)
    setHighlight(outline)
  }, [session, viewport, highlightId, linkedRow, outlineScrollRequest, visibleItems, detailsReady, status, reveal, cancelJump])

  useEffect(() => {
    if (!highlight) return
    const timer = setTimeout(() => setHighlight(undefined), 2400)
    return () => clearTimeout(timer)
  }, [highlight])

  useLayoutEffect(() => {
    if (pending && detailsReady && isPending()) viewport.transition('restore')
    const next = {
      detailEntries, visibleItems, lastHumanKey, tailTrimmed, status, compacting, live, ready: detailsReady,
      readingActive, sendingPending, lastReset, latestEntryId: Math.max(lastEntryId ?? 0, lastReset),
    }
    const update = timelineUpdate(session.previous, next, viewport.mode)
    session.previous = next
    if (update === 'follow' || update === 'reload') {
      cancelJump()
      reading.clear()
      viewport.transition('follow')
      if (update === 'reload') void fetchPage('latest')
    }
    viewport.commit(next, forkBoundaryRef.current, typeof update === 'object' ? update.added : undefined)
  }, [session, viewport, detailEntries, visibleItems, lastHumanKey, tailTrimmed, status, compacting, live, detailsReady, lastEntryId,
    lastReset, readingActive, sendingPending, pending, isPending, reading.clear, fetchPage, isForkFolded, cancelJump])

  const toggleForkContext = useStableCallback(() => {
    interrupt()
    if (forkBoundaryRef.current) viewport.pinBoundary(forkBoundaryRef.current)
    setForkCollapsed(!isForkFolded)
  })
  const pauseFollowingForInspection = useStableCallback(() => {
    interrupt()
    viewport.transition('inspect')
  })
  return {
    scrollRef, innerRef, forkBoundaryRef, errorNoticeRef, charsPerLine, loading, restoringEntryId: pending?.entryId,
    highlightEntryId: (highlight && entryAnchorId(visibleItems, Number(highlight.entryId))) ?? highlight?.entryId ?? linkedRow,
    processEntryId: highlight ? (highlight.cardId || highlight.headingIndex !== undefined ? undefined : parseCanonicalId(highlight.entryId)) : highlightId,
    explicitProcessEntryId: highlight?.processEntryId,
    showScrollBottom: bottom.visible,
    previousTurn, seeking: seeking === session,
    hasPrevious: (!readingFirst && navigation.previous() !== undefined) || canSeek,
    hasUnreadScrollUpdates: bottom.unread !== null, unreadMessageCount: bottom.unread ?? 0,
    followLatest, pauseFollowingForInspection, pageHistory, toggleForkContext,
    captureBeforeEntriesCommit: (previous: readonly ConversationEntry[]) => viewport.captureBeforeCommit(prependsHistory(previous, detailEntries)),
  }
}
