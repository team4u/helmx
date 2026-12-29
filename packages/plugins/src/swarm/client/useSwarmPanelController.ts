/**
 * State, subscriptions, and guarded action controller for `SwarmWorkbenchPanel`.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { WorkbenchPanelProps } from '@helmx/protocol/browser'
import { usePersistedState } from '@helmx/ui'
import { useConversationSummaries, usePluginContext, usePluginDoc, usePluginLocale, usePluginSessionDocState } from '@helmx/plugin-client'
import type { SwarmIndexDoc } from './models.ts'
import {
  SWARM_INDEX_CLOSED_GROUPS_CAP, countClosedGroupsInIndex, isPlainObject, listCoordinatorGroupOptions,
  mergeSwarmGroupOptions, parseBoardView, resolveConversationBoardLink,
  type BoardStateDoc, type BoardPost,
} from './board-model.ts'
import { buildSwarmPanelModel } from './model-panel.ts'
import { resolveGroupTimingView } from './model-timing.ts'
import {
  useBoardMemberSummaries, useElapsedNowMs, useSwarmBoardPeekPost, useSwarmBoardPosts,
  useSwarmBoardStatusFallback, useSwarmConversationGroupsFallback,
} from './hooks.ts'
import * as C from './copy.ts'
import type { PostPeekState } from './model-post-nav.ts'

interface PostFocus { seq: number; post?: BoardPost; offset?: number }
interface ReturnPoint extends PostFocus { expanded: boolean; restorePage: () => void }

function rowOffset(row: HTMLElement): number | undefined {
  const scroller = row.closest<HTMLElement>('.workbench-body')
  return scroller ? row.getBoundingClientRect().top - scroller.getBoundingClientRect().top : undefined
}

export const SWARM_RECENT_LIMIT_COLLAPSED = 6

interface PersistedSwarmWorkbenchState { selectedGroupId?: string; historyExpanded: boolean }
const DEFAULT_SWARM_WORKBENCH_STATE: PersistedSwarmWorkbenchState = { historyExpanded: false }

function parsePersistedSwarmWorkbenchState(raw: unknown): PersistedSwarmWorkbenchState | undefined {
  if (!isPlainObject(raw) || (raw['selectedGroupId'] !== undefined && typeof raw['selectedGroupId'] !== 'string')) return undefined
  const selectedGroupId = typeof raw['selectedGroupId'] === 'string' && raw['selectedGroupId'].trim() !== '' ? raw['selectedGroupId'].trim() : undefined
  return { ...(selectedGroupId !== undefined ? { selectedGroupId } : {}), historyExpanded: raw['historyExpanded'] === true }
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export function useSwarmPanelController(props?: Partial<WorkbenchPanelProps>) {
  const ctx = usePluginContext(), locale = usePluginLocale()
  const conversationId = props?.conversation?.id ?? ctx.conversationId
  const index = usePluginDoc<SwarmIndexDoc>('index')
  const currentSummary = useConversationSummaries(props?.conversation || conversationId === undefined ? [] : [conversationId])
  const currentState = conversationId === undefined ? undefined : currentSummary.byId.get(conversationId)

  const panelRef = useRef<HTMLDivElement | null>(null), peekAnchorRef = useRef<HTMLElement | null>(null)
  const mountedRef = useRef(true), activeConvRef = useRef<number | undefined>(conversationId), sessionEpochRef = useRef(0)

  const requestedGroupId = typeof props?.params?.['groupId'] === 'string' && props.params['groupId'].trim() !== '' ? props.params['groupId'].trim() : undefined
  const seq = props?.params?.['postSeq']
  const requestedPostSeq = typeof seq === 'string' && /^[1-9]\d*$/.test(seq) && Number.isSafeInteger(Number(seq)) ? Number(seq) : undefined
  const link = useMemo(() => resolveConversationBoardLink(conversationId, index), [conversationId, index])

  const [workbenchState, setWorkbenchState] = usePersistedState<PersistedSwarmWorkbenchState>(
    'workbench-state', DEFAULT_SWARM_WORKBENCH_STATE,
    { scopeKey: conversationId !== undefined ? `conv:${conversationId}` : undefined, tier: 'session', enabled: conversationId !== undefined, parse: parsePersistedSwarmWorkbenchState },
  )

  const [focus, setFocus] = useState<PostFocus>()
  const highlightedSeq = focus?.seq
  const [peekState, setPeekState] = useState<PostPeekState | undefined>(undefined)
  const [returnPoint, setReturnPoint] = useState<ReturnPoint>()
  const [busyAction, setBusyAction] = useState<string | undefined>(undefined)
  const [closeDialogOpen, setCloseDialogOpen] = useState(false)
  const [closeKeepWorktree, setCloseKeepWorktree] = useState(false)
  const [closeAbortRunning, setCloseAbortRunning] = useState(false)
  const [closeError, setCloseError] = useState<string | undefined>(undefined)

  const resetOverlays = useCallback(() => {
    setPeekState(undefined); setReturnPoint(undefined); setFocus(undefined)
    setCloseDialogOpen(false); setCloseError(undefined)
  }, [])

  const lastSeenParamsRef = useRef<unknown>(null)
  // Apply explicit `props.params.groupId` synchronously before effects run so deep-links override persisted selection without stale fetches.
  const prevSeenParams = lastSeenParamsRef.current
  const paramsPendingApply = prevSeenParams !== props?.params && requestedGroupId !== undefined
  const selectedGroupId = paramsPendingApply ? (requestedGroupId === link?.groupId ? undefined : requestedGroupId) : workbenchState.selectedGroupId
  const historyExpanded = paramsPendingApply && requestedGroupId !== (workbenchState.selectedGroupId ?? link?.groupId) ? false : workbenchState.historyExpanded

  const setHistoryExpanded = useCallback((next: boolean | ((prev: boolean) => boolean)): void => {
    setWorkbenchState((prev) => ({
      ...(prev.selectedGroupId !== undefined ? { selectedGroupId: prev.selectedGroupId } : {}),
      historyExpanded: typeof next === 'function' ? next(prev.historyExpanded) : next,
    }))
  }, [setWorkbenchState])

  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false } }, [])

  useEffect(() => {
    if (activeConvRef.current === conversationId) return
    activeConvRef.current = conversationId; sessionEpochRef.current += 1
    setBusyAction(undefined); resetOverlays()
  }, [conversationId, resetOverlays])

  const currentConv = props?.conversation ?? currentState?.summary
  const checkingConversation = conversationId !== undefined && !currentConv && !currentState?.missing
  const hasArchivedTag = currentConv?.tags.includes('swarm-coordinator-archived') === true || currentConv?.tags.includes('swarm-worker-archived') === true
  const indexCoordinatorGroups = useMemo(() => listCoordinatorGroupOptions(conversationId, index), [conversationId, index])
  const isCoordinatorConv = currentConv?.tags.includes('swarm-coordinator') === true || currentConv?.tags.includes('swarm-coordinator-archived') === true || link?.coordinatorConversationId === conversationId || indexCoordinatorGroups.length > 0
  const indexClosedCount = useMemo(() => countClosedGroupsInIndex(index), [index])
  const groupsFallback = useSwarmConversationGroupsFallback(conversationId, { enabled: isCoordinatorConv && index !== undefined && indexClosedCount >= SWARM_INDEX_CLOSED_GROUPS_CAP })

  const targetGroupId = selectedGroupId ?? link?.groupId
  const { data: rawBoard, status: boardStatus } = usePluginSessionDocState<BoardStateDoc | null>('board-state', link ? { conversationId: link.coordinatorConversationId } : undefined)
  const cachedBoard = useMemo(() => {
    const parsed = rawBoard !== undefined ? parseBoardView(rawBoard) : undefined
    return parsed && (targetGroupId === undefined || parsed.group.id === targetGroupId) ? parsed : undefined
  }, [rawBoard, targetGroupId])
  const liveBoard = boardStatus === 'ready' ? cachedBoard : undefined
  const needsFallback = (targetGroupId !== undefined || hasArchivedTag) && (cachedBoard === undefined || boardStatus === 'error')
  const fallback = useSwarmBoardStatusFallback(targetGroupId, { conversationId, enabled: needsFallback, allowConversationLookup: hasArchivedTag && targetGroupId === undefined })
  const matchedFallbackView = needsFallback && fallback.view !== undefined && (targetGroupId === undefined || fallback.view.group.id === targetGroupId) ? fallback.view : undefined
  const board = liveBoard ?? matchedFallbackView ?? cachedBoard
  const loading = needsFallback && fallback.loading && !board
  const loadError = liveBoard ? undefined : fallback.error
  const isFallbackData = !liveBoard && Boolean(matchedFallbackView)
  const canCloseGroup = liveBoard !== undefined || (matchedFallbackView !== undefined && !fallback.loading)
  useEffect(() => {
    if (!canCloseGroup && busyAction === undefined) {
      setCloseDialogOpen(false)
      setCloseError(undefined)
    }
  }, [canCloseGroup, busyAction])
  const resolvedGroupId = targetGroupId ?? board?.group.id

  const [archiveSelection, setArchiveSelection] = useState<{ groupId?: string; conversationId?: number; before?: number }>({})
  const archivedBefore = archiveSelection.groupId === resolvedGroupId && archiveSelection.conversationId === conversationId ? archiveSelection.before : undefined
  const archivePage = useSwarmBoardStatusFallback(resolvedGroupId, { conversationId, enabled: archivedBefore !== undefined, archivedBefore })
  const archive = archivedBefore !== undefined && archivePage.view?.group.id === resolvedGroupId ? archivePage.view : undefined
  const effectiveBoard = useMemo(() => board && archive ? { ...board,
    members: [...board.members.filter((member) => member.lifecycle === 'active'), ...archive.members.filter((member) => member.lifecycle === 'archived')],
    nextArchivedBefore: archive.nextArchivedBefore,
  } : board, [board, archive])

  const readState = useSwarmBoardPosts(resolvedGroupId, { conversationId, headSeq: board?.group.headSeq, historyExpanded })
  const headSeq = board?.group.headSeq ?? 0
  const hasPosts = readState.posts.length > 0
  const withinHead = highlightedSeq !== undefined && highlightedSeq <= headSeq
  const focusMissing = highlightedSeq !== undefined && !readState.posts.some(p => p.seq === highlightedSeq)
  const cachedFocus = focus?.post?.groupId === resolvedGroupId ? focus?.post : undefined
  const focusRead = useSwarmBoardPeekPost(resolvedGroupId, highlightedSeq, {
    conversationId, enabled: focusMissing && !cachedFocus && withinHead && hasPosts,
  })
  const extraPost = focusMissing ? cachedFocus ?? focusRead.post : undefined
  const posts = useMemo(() => extraPost ? [...readState.posts, extraPost].sort((a, b) => a.seq - b.seq) : readState.posts, [readState.posts, extraPost])
  const focusError = focusMissing && !extraPost && !focusRead.loading && hasPosts
    ? focusRead.error ?? C.peekNotFoundLabel(highlightedSeq, locale) : undefined

  const peekTargetSeq = peekState?.targetSeq
  const localPeek = posts.find(p => p.seq === peekTargetSeq)
  const peekReadState = useSwarmBoardPeekPost(resolvedGroupId, peekTargetSeq, {
    conversationId, enabled: !localPeek && peekTargetSeq !== undefined && peekTargetSeq <= headSeq,
  })
  const peekPost = localPeek ?? peekReadState.post

  const groupOptions = useMemo(() => isCoordinatorConv ? mergeSwarmGroupOptions({
    indexGroups: indexCoordinatorGroups, fallbackGroups: groupsFallback.groups, activeBoardGroup: effectiveBoard?.group,
    ...(selectedGroupId !== undefined ? { placeholderGroupId: selectedGroupId } : {}),
    ...(conversationId !== undefined ? { coordinatorConversationId: conversationId } : {}),
  }) : [], [isCoordinatorConv, indexCoordinatorGroups, groupsFallback.groups, effectiveBoard?.group, selectedGroupId, conversationId])
  const showGroupSwitcher = isCoordinatorConv && (groupsFallback.loadOlder || groupsFallback.showLatest || groupOptions.length > 1 || (selectedGroupId !== undefined && selectedGroupId !== link?.groupId))

  const conversations = useBoardMemberSummaries(effectiveBoard)
  const model = useMemo(() => (effectiveBoard ? buildSwarmPanelModel(effectiveBoard, conversations, { posts, recentLimit: historyExpanded ? null : SWARM_RECENT_LIMIT_COLLAPSED }) : undefined), [effectiveBoard, conversations, historyExpanded, posts])

  const selectGroup = (nextGroupId: string): void => {
    if (!nextGroupId || nextGroupId === resolvedGroupId) return
    const nextSelected = link?.groupId === nextGroupId ? undefined : nextGroupId
    setWorkbenchState({ ...(nextSelected !== undefined ? { selectedGroupId: nextSelected } : {}), historyExpanded: false })
    setArchiveSelection({}); resetOverlays()
  }

  useEffect(() => {
    if (lastSeenParamsRef.current === props?.params) return
    lastSeenParamsRef.current = props?.params
    setReturnPoint(undefined); setPeekState(undefined)
    if (requestedGroupId !== undefined) {
      const normalized = link?.groupId === requestedGroupId ? undefined : requestedGroupId
      const changingGroup = requestedGroupId !== (workbenchState.selectedGroupId ?? link?.groupId)
      const nextHistory = changingGroup ? false : workbenchState.historyExpanded
      if (workbenchState.selectedGroupId !== normalized || workbenchState.historyExpanded !== nextHistory) {
        setWorkbenchState({ ...(normalized !== undefined ? { selectedGroupId: normalized } : {}), historyExpanded: nextHistory })
      }
      if (changingGroup) resetOverlays()
    }
    setFocus(requestedPostSeq !== undefined ? { seq: requestedPostSeq } : undefined)
  }, [props?.params, requestedGroupId, requestedPostSeq, link?.groupId, workbenchState.selectedGroupId, workbenchState.historyExpanded, setWorkbenchState, resetOverlays])

  const highlightVisible = model?.recentPosts.some(p => p.seq === highlightedSeq)
  const appliedFocus = useRef<PostFocus | undefined>(undefined)
  useLayoutEffect(() => {
    if (!focus || appliedFocus.current === focus || !hasPosts || !withinHead) return
    if (!highlightVisible) {
      if (!historyExpanded) setHistoryExpanded(true)
      return
    }
    const row = panelRef.current?.querySelector<HTMLElement>(`[data-post-seq="${focus.seq}"]`)
    if (!row) return
    appliedFocus.current = focus
    const scroller = row.closest<HTMLElement>('.workbench-body')
    if (focus.offset !== undefined && scroller) scroller.scrollTop += row.getBoundingClientRect().top - scroller.getBoundingClientRect().top - focus.offset
    else row.scrollIntoView?.({ block: 'nearest' })
    row.focus({ preventScroll: true })
  }, [focus, highlightVisible, hasPosts, historyExpanded, setHistoryExpanded, withinHead])

  const timerActive = effectiveBoard !== undefined && effectiveBoard.group.status === 'active' &&
    (effectiveBoard.group.createdAt > 0 || effectiveBoard.members.some((m) => m.lifecycle === 'active' && (m.liveState === 'working' || m.liveState === 'blocked')))
  const nowMs = useElapsedNowMs(timerActive)
  const groupTiming = effectiveBoard && model ? resolveGroupTimingView(effectiveBoard.group, model.rows, nowMs, locale) : undefined
  const memberConvByName = useMemo(() => new Map((effectiveBoard?.members ?? []).map((m) => [m.name, m.conversationId])), [effectiveBoard])

  const isGuardValid = (targetConvId: number, epoch: number): boolean => mountedRef.current && activeConvRef.current === targetConvId && sessionEpochRef.current === epoch

  const openCloseDialog = (): void => {
    if (!canCloseGroup || !effectiveBoard) return
    setCloseKeepWorktree(effectiveBoard.members.some((m) => m.lifecycle === 'active' && m.worktreeId !== undefined))
    setCloseAbortRunning(effectiveBoard.activeWorkingMembers.length > 0)
    setCloseError(undefined); setCloseDialogOpen(true)
  }
  const dismissCloseDialog = (): void => { if (busyAction !== 'close_group') { setCloseDialogOpen(false); setCloseError(undefined) } }

  const confirmCloseGroup = (): void => {
    if (busyAction || !canCloseGroup || !effectiveBoard || conversationId === undefined) return
    const targetConvId = conversationId, epoch = sessionEpochRef.current
    setBusyAction('close_group'); setCloseError(undefined)
    void ctx.callAction('close_group', {
      groupId: effectiveBoard.group.id, ...(closeKeepWorktree ? { keepWorktree: true } : {}),
      ...(closeAbortRunning && effectiveBoard.activeWorkingMembers.length > 0 ? { abortRunning: true } : {}),
    }, { conversationId: targetConvId })
      .then((res) => {
        if (!isGuardValid(targetConvId, epoch)) return
        setCloseDialogOpen(false)
        const uncleaned = isPlainObject(res) && Array.isArray(res['uncleanedWorktrees']) ? res['uncleanedWorktrees'] : []
        if (uncleaned.length > 0) ctx.notify(C.panelCloseUncleanedNotice(uncleaned.length, locale), 'warning')
      })
      .catch((err: unknown) => {
        if (!isGuardValid(targetConvId, epoch)) return
        setCloseError(C.panelCloseFailed(errorText(err), locale))
      })
      .finally(() => { if (isGuardValid(targetConvId, epoch)) setBusyAction(undefined) })
  }

  const handleOpenPeek = (originSeq: number, targetSeq: number, anchor: HTMLElement): void => {
    peekAnchorRef.current = anchor
    setPeekState({ originSeq, targetSeq })
  }
  const handleLocateFromPeek = (seq: number): void => {
    if (peekState && peekState.originSeq !== seq) {
      const origin = panelRef.current?.querySelector<HTMLElement>(`[data-post-seq="${peekState.originSeq}"]`)
      setReturnPoint({
        seq: peekState.originSeq, post: posts.find(p => p.seq === peekState.originSeq),
        expanded: historyExpanded, restorePage: readState.restorePage, offset: origin ? rowOffset(origin) : undefined,
      })
    }
    setPeekState(undefined)
    setFocus({ seq, post: peekPost?.seq === seq ? peekPost : undefined })
  }
  const handleJumpBack = (): void => {
    if (!returnPoint) return
    returnPoint.restorePage()
    setHistoryExpanded(returnPoint.expanded)
    setFocus({ seq: returnPoint.seq, post: returnPoint.post, offset: returnPoint.offset })
    setReturnPoint(undefined)
  }

  return {
    ctx, locale, conversationId, panelRef, peekAnchorRef, link, targetGroupId, resolvedGroupId,
    groupOptions, showGroupSwitcher, selectGroup, groupsFallback, hasArchivedTag, loading, loadError, isFallbackData,
    checkingConversation, conversationError: currentState?.loadError, retryConversation: currentSummary.reload,
    fallback, peekReadState, effectiveBoard, model, nowMs, groupTiming, memberConvByName,
    readState: {
      ...readState, error: focusError ?? readState.error,
      retry: focusError ? (withinHead ? focusRead.retry : undefined) : readState.retry,
      loadEarlier: () => { setFocus(undefined); readState.loadEarlier() },
      showLatest: readState.showLatest && (() => { setFocus(undefined); readState.showLatest?.() }),
    },
    archivePage, archivedBefore,
    showArchive: (before?: number) => setArchiveSelection({ groupId: resolvedGroupId, conversationId, before }),
    historyExpanded, toggleHistory: () => { setFocus(undefined); setHistoryExpanded(v => !v) }, highlightedSeq, peekState, setPeekState, peekPost,
    returnSeq: returnPoint?.seq, setReturnPoint, busyAction, closeDialogOpen, closeKeepWorktree, setCloseKeepWorktree,
    closeAbortRunning, setCloseAbortRunning, canCloseGroup, closeError, openCloseDialog, dismissCloseDialog, confirmCloseGroup,
    handleOpenPeek, handleLocateFromPeek, handleJumpBack,
  }
}
