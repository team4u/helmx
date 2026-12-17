/**
 * State, subscriptions, and guarded action controller for `SwarmWorkbenchPanel`.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { WorkbenchPanelProps } from '@helmx/protocol/browser'
import { usePersistedState } from '@helmx/ui'
import { useConversations, usePluginContext, usePluginDoc, usePluginLocale, usePluginSessionDoc } from '@helmx/plugin-client'
import type { SwarmIndexDoc } from './models.ts'
import {
  SWARM_INDEX_CLOSED_GROUPS_CAP, countClosedGroupsInIndex, isPlainObject, listCoordinatorGroupOptions,
  mergeBoardViewWithRead, mergeSwarmGroupOptions, parseBoardState, resolveConversationBoardLink,
  type BoardStateDoc, type BoardViewDoc,
} from './board-model.ts'
import { buildSwarmPanelModel } from './model-panel.ts'
import { resolveGroupTimingView } from './model-timing.ts'
import {
  useElapsedNowMs, useSwarmBoardPeekPost, useSwarmBoardPosts,
  useSwarmBoardStatusFallback, useSwarmConversationGroupsFallback,
} from './hooks.ts'
import * as C from './copy.ts'
import { currentPeekSeq, openPostPeek, popJumpBack, popPostPeek, pushJumpBack, pushPostPeek, type PostPeekState } from './model-post-nav.ts'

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
  const conversations = useConversations(), index = usePluginDoc<SwarmIndexDoc>('index')

  const panelRef = useRef<HTMLDivElement | null>(null), peekAnchorRef = useRef<HTMLElement | null>(null)
  const mountedRef = useRef(true), activeConvRef = useRef<number | undefined>(conversationId), sessionEpochRef = useRef(0)

  const requestedGroupId = typeof props?.params?.['groupId'] === 'string' && props.params['groupId'].trim() !== '' ? props.params['groupId'].trim() : undefined
  const requestedPostSeq = typeof props?.params?.['postSeq'] === 'number' && Number.isSafeInteger(props.params['postSeq']) && props.params['postSeq'] > 0 ? props.params['postSeq'] : undefined
  const link = useMemo(() => resolveConversationBoardLink(conversationId, index), [conversationId, index])

  const [workbenchState, setWorkbenchState] = usePersistedState<PersistedSwarmWorkbenchState>(
    'workbench-state', DEFAULT_SWARM_WORKBENCH_STATE,
    { scopeKey: conversationId !== undefined ? `conv:${conversationId}` : undefined, tier: 'session', enabled: conversationId !== undefined, parse: parsePersistedSwarmWorkbenchState },
  )

  const [highlightedSeq, setHighlightedSeq] = useState<number | undefined>(requestedPostSeq)
  const [peekState, setPeekState] = useState<PostPeekState | undefined>(undefined)
  const [jumpBackStack, setJumpBackStack] = useState<number[]>([])
  const [busyAction, setBusyAction] = useState<string | undefined>(undefined)
  const [closeDialogOpen, setCloseDialogOpen] = useState(false)
  const [closeKeepWorktree, setCloseKeepWorktree] = useState(false)
  const [closeAbortRunning, setCloseAbortRunning] = useState(false)
  const [closeError, setCloseError] = useState<string | undefined>(undefined)

  const resetOverlays = useCallback((): void => { setPeekState(undefined); setJumpBackStack([]); setCloseDialogOpen(false); setCloseError(undefined) }, [])

  const lastSeenParamsRef = useRef<{ conversationId: number | undefined; params: unknown } | null>(null)
  const pendingFocusPostRef = useRef<{ groupId?: string; postSeq: number } | undefined>(
    requestedPostSeq !== undefined ? { ...(requestedGroupId !== undefined ? { groupId: requestedGroupId } : {}), postSeq: requestedPostSeq } : undefined,
  )
  const latestParamsSnapshotRef = useRef({ params: props?.params, groupId: requestedGroupId, postSeq: requestedPostSeq })
  latestParamsSnapshotRef.current = { params: props?.params, groupId: requestedGroupId, postSeq: requestedPostSeq }

  // Apply explicit `props.params.groupId` synchronously before effects run so deep-links override persisted selection without stale fetches.
  const prevSeenParams = lastSeenParamsRef.current
  const paramsPendingApply = (prevSeenParams === null || prevSeenParams.params !== props?.params) && requestedGroupId !== undefined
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
    const latest = latestParamsSnapshotRef.current
    const paramsAreNew = lastSeenParamsRef.current === null || lastSeenParamsRef.current.params !== latest.params
    pendingFocusPostRef.current = paramsAreNew && latest.postSeq !== undefined ? { ...(latest.groupId !== undefined ? { groupId: latest.groupId } : {}), postSeq: latest.postSeq } : undefined
    setHighlightedSeq(paramsAreNew ? latest.postSeq : undefined); setBusyAction(undefined); resetOverlays()
  }, [conversationId, resetOverlays])

  const currentConv = props?.conversation ?? conversations.find((c) => c.id === conversationId)
  const hasArchivedTag = currentConv?.tags.includes('swarm-coordinator-archived') === true || currentConv?.tags.includes('swarm-worker-archived') === true
  const indexCoordinatorGroups = useMemo(() => listCoordinatorGroupOptions(conversationId, index), [conversationId, index])
  const isCoordinatorConv = currentConv?.tags.includes('swarm-coordinator') === true || currentConv?.tags.includes('swarm-coordinator-archived') === true || link?.coordinatorConversationId === conversationId || indexCoordinatorGroups.length > 0
  const indexClosedCount = useMemo(() => countClosedGroupsInIndex(index), [index])
  const groupsFallback = useSwarmConversationGroupsFallback(conversationId, { enabled: isCoordinatorConv && index !== undefined && indexClosedCount >= SWARM_INDEX_CLOSED_GROUPS_CAP })

  const targetGroupId = selectedGroupId ?? link?.groupId
  const rawBoard = usePluginSessionDoc<BoardStateDoc | null>('board-state', link ? { conversationId: link.coordinatorConversationId } : undefined)
  const liveBoardState = useMemo(() => {
    const parsed = rawBoard !== undefined ? parseBoardState(rawBoard) : undefined
    return parsed && (targetGroupId === undefined || parsed.group.id === targetGroupId) ? parsed : undefined
  }, [rawBoard, targetGroupId])
  const liveBoard = useMemo<BoardViewDoc | undefined>(() => (
    liveBoardState ? { ...liveBoardState, posts: [] } : undefined
  ), [liveBoardState])

  const needsFallback = (targetGroupId !== undefined || hasArchivedTag) && liveBoard === undefined
  const fallback = useSwarmBoardStatusFallback(targetGroupId, { conversationId, enabled: needsFallback, allowConversationLookup: hasArchivedTag && targetGroupId === undefined })
  const matchedFallbackView = fallback.view !== undefined && (targetGroupId === undefined || fallback.view.group.id === targetGroupId) ? fallback.view : undefined
  const board = liveBoard ?? matchedFallbackView
  const loading = needsFallback && fallback.loading && !board
  const loadError = liveBoard ? undefined : fallback.error
  const isFallbackData = !liveBoard && Boolean(board)
  const resolvedGroupId = targetGroupId ?? board?.group.id

  const [archiveSelection, setArchiveSelection] = useState<{ groupId?: string; conversationId?: number; before?: number }>({})
  const archivedBefore = archiveSelection.groupId === resolvedGroupId && archiveSelection.conversationId === conversationId ? archiveSelection.before : undefined
  const archivePage = useSwarmBoardStatusFallback(resolvedGroupId, { conversationId, enabled: archivedBefore !== undefined, archivedBefore })
  const archive = archivedBefore !== undefined && archivePage.view?.group.id === resolvedGroupId ? archivePage.view : undefined
  const boardWithArchive = useMemo(() => board && archive ? { ...board,
    members: [...board.members.filter((member) => member.lifecycle === 'active'), ...archive.members.filter((member) => member.lifecycle === 'archived')],
    nextArchivedBefore: archive.nextArchivedBefore,
  } : board, [board, archive])

  const readState = useSwarmBoardPosts(resolvedGroupId, {
    conversationId, headSeq: board?.group.headSeq, live: Boolean(liveBoard), historyExpanded,
    ...(matchedFallbackView && !liveBoard ? { seedPosts: matchedFallbackView.posts } : {}),
  })
  const boardWithHistory = useMemo(() => (boardWithArchive ? { ...boardWithArchive, posts: [...readState.posts] } : undefined), [boardWithArchive, readState.posts])
  const focusNeedsExact = highlightedSeq !== undefined && boardWithHistory !== undefined && highlightedSeq <= boardWithHistory.group.headSeq && !boardWithHistory.posts.some((p) => p.seq === highlightedSeq)
  const focusRead = useSwarmBoardPeekPost(resolvedGroupId, highlightedSeq, { conversationId, enabled: focusNeedsExact })
  const focusedBoard = useMemo(() => (boardWithHistory && focusRead.posts.length > 0 ? mergeBoardViewWithRead(boardWithHistory, focusRead.posts) : boardWithHistory), [boardWithHistory, focusRead.posts])

  const peekTargetSeq = peekState ? currentPeekSeq(peekState) : undefined
  const peekNeedsExact = peekTargetSeq !== undefined && focusedBoard !== undefined && peekTargetSeq <= focusedBoard.group.headSeq && !focusedBoard.posts.some((p) => p.seq === peekTargetSeq)
  const peekReadState = useSwarmBoardPeekPost(resolvedGroupId, peekTargetSeq, { conversationId, enabled: peekNeedsExact })
  const effectiveBoard = focusedBoard

  const groupOptions = useMemo(() => isCoordinatorConv ? mergeSwarmGroupOptions({
    indexGroups: indexCoordinatorGroups, fallbackGroups: groupsFallback.groups, activeBoardGroup: effectiveBoard?.group,
    ...(selectedGroupId !== undefined ? { placeholderGroupId: selectedGroupId } : {}),
    ...(conversationId !== undefined ? { coordinatorConversationId: conversationId } : {}),
  }) : [], [isCoordinatorConv, indexCoordinatorGroups, groupsFallback.groups, effectiveBoard?.group, selectedGroupId, conversationId])
  const showGroupSwitcher = isCoordinatorConv && (groupsFallback.loadOlder || groupsFallback.showLatest || groupOptions.length > 1 || (selectedGroupId !== undefined && selectedGroupId !== link?.groupId))

  const model = useMemo(() => (effectiveBoard ? buildSwarmPanelModel(effectiveBoard, conversations, { recentLimit: historyExpanded ? null : SWARM_RECENT_LIMIT_COLLAPSED }) : undefined), [effectiveBoard, conversations, historyExpanded])

  const selectGroup = (nextGroupId: string): void => {
    pendingFocusPostRef.current = undefined
    if (!nextGroupId || nextGroupId === resolvedGroupId) return
    const nextSelected = link?.groupId === nextGroupId ? undefined : nextGroupId
    setWorkbenchState({ ...(nextSelected !== undefined ? { selectedGroupId: nextSelected } : {}), historyExpanded: false })
    setHighlightedSeq(undefined); setArchiveSelection({}); resetOverlays()
  }

  useEffect(() => {
    const prev = lastSeenParamsRef.current
    const convChanged = prev !== null && prev.conversationId !== conversationId
    const paramsChanged = prev === null || prev.params !== props?.params
    if (!convChanged && !paramsChanged) return
    lastSeenParamsRef.current = { conversationId, params: props?.params }
    if (paramsChanged && requestedGroupId !== undefined) {
      const normalized = link?.groupId === requestedGroupId ? undefined : requestedGroupId
      const changingGroup = requestedGroupId !== (workbenchState.selectedGroupId ?? link?.groupId)
      const nextHistory = changingGroup ? false : workbenchState.historyExpanded
      if (workbenchState.selectedGroupId !== normalized || workbenchState.historyExpanded !== nextHistory) {
        setWorkbenchState({ ...(normalized !== undefined ? { selectedGroupId: normalized } : {}), historyExpanded: nextHistory })
      }
      if (changingGroup && !convChanged) resetOverlays()
      pendingFocusPostRef.current = requestedPostSeq !== undefined ? { groupId: requestedGroupId, postSeq: requestedPostSeq } : undefined
      setHighlightedSeq(requestedPostSeq)
    } else if (paramsChanged && requestedPostSeq !== undefined) {
      pendingFocusPostRef.current = { postSeq: requestedPostSeq }; setHighlightedSeq(requestedPostSeq)
    }
  }, [conversationId, props?.params, requestedGroupId, requestedPostSeq, link?.groupId, workbenchState.selectedGroupId, workbenchState.historyExpanded, setWorkbenchState, resetOverlays])

  useEffect(() => {
    const pending = pendingFocusPostRef.current
    if (!pending || effectiveBoard === undefined || (pending.groupId !== undefined && effectiveBoard.group.id !== pending.groupId)) return
    if (effectiveBoard.group.headSeq > 0 && effectiveBoard.posts.length === 0 && readState.loading) return
    pendingFocusPostRef.current = undefined
    setHighlightedSeq(pending.postSeq)
    if (!effectiveBoard.posts.slice(-SWARM_RECENT_LIMIT_COLLAPSED).some((p) => p.seq === pending.postSeq)) setHistoryExpanded(true)
  }, [effectiveBoard, readState.loading, props?.params, selectedGroupId, setHistoryExpanded])

  useEffect(() => {
    if (highlightedSeq !== undefined) panelRef.current?.querySelector<HTMLElement>(`[data-post-seq="${highlightedSeq}"]`)?.scrollIntoView?.({ block: 'nearest' })
  }, [highlightedSeq, model?.recentPosts])

  const timerActive = effectiveBoard !== undefined && effectiveBoard.group.status === 'active' &&
    (effectiveBoard.group.createdAt > 0 || effectiveBoard.members.some((m) => m.lifecycle === 'active' && (m.liveState === 'working' || m.liveState === 'blocked')))
  const nowMs = useElapsedNowMs(timerActive)
  const groupTiming = effectiveBoard ? resolveGroupTimingView(effectiveBoard, conversations, nowMs, locale) : undefined
  const memberConvByName = useMemo(() => new Map((effectiveBoard?.members ?? []).map((m) => [m.name, m.conversationId])), [effectiveBoard])

  const isGuardValid = (targetConvId: number, epoch: number): boolean => mountedRef.current && activeConvRef.current === targetConvId && sessionEpochRef.current === epoch

  const openCloseDialog = (): void => {
    if (!effectiveBoard) return
    setCloseKeepWorktree(effectiveBoard.members.some((m) => m.lifecycle === 'active' && m.worktreeId !== undefined))
    setCloseAbortRunning(effectiveBoard.activeWorkingMembers.length > 0)
    setCloseError(undefined); setCloseDialogOpen(true)
  }
  const dismissCloseDialog = (): void => { if (busyAction !== 'close_group') { setCloseDialogOpen(false); setCloseError(undefined) } }

  const confirmCloseGroup = (): void => {
    if (busyAction || !effectiveBoard || conversationId === undefined) return
    const targetConvId = conversationId, epoch = sessionEpochRef.current
    setBusyAction('close_group'); setCloseError(undefined)
    void ctx.callAction('close_group', {
      groupId: effectiveBoard.group.id, ...(closeKeepWorktree ? { keepWorktree: true } : {}), ...(closeAbortRunning ? { abortRunning: true } : {}),
    }, { conversationId: targetConvId })
      .then((res) => {
        if (!isGuardValid(targetConvId, epoch)) return
        setCloseDialogOpen(false)
        const uncleaned = isPlainObject(res) && Array.isArray(res['uncleanedWorktrees']) ? res['uncleanedWorktrees'] : []
        if (uncleaned.length > 0) ctx.notify(C.panelCloseUncleanedNotice(uncleaned.length, locale), 'warning')
      })
      .catch((err: unknown) => {
        if (!isGuardValid(targetConvId, epoch)) return
        const msg = errorText(err); setCloseError(msg); ctx.notify(C.panelCloseFailed(msg, locale), 'error')
      })
      .finally(() => { if (isGuardValid(targetConvId, epoch)) setBusyAction(undefined) })
  }

  const visibleSeqs = new Set(model?.recentPosts.map((p) => p.seq) ?? [])
  const scrollAndHighlightPost = (seq: number): void => {
    if (effectiveBoard && !visibleSeqs.has(seq) && !effectiveBoard.posts.slice(-SWARM_RECENT_LIMIT_COLLAPSED).some((p) => p.seq === seq)) setHistoryExpanded(true)
    setHighlightedSeq(seq)
  }

  const handleOpenPeek = (originSeq: number, targetSeq: number, anchorEl: HTMLElement): void => { peekAnchorRef.current = anchorEl; setPeekState(openPostPeek(originSeq, targetSeq)) }
  const handleLocateFromPeek = (targetSeq: number): void => { if (peekState) setJumpBackStack((prev) => pushJumpBack(prev, peekState.originSeq, targetSeq)); setPeekState(undefined); scrollAndHighlightPost(targetSeq) }
  const handleJumpBack = (): void => { const { targetSeq, nextStack } = popJumpBack(jumpBackStack); setJumpBackStack(nextStack); if (targetSeq !== undefined) scrollAndHighlightPost(targetSeq) }
  const peekPost = peekTargetSeq !== undefined ? (effectiveBoard?.posts.find((p) => p.seq === peekTargetSeq) ?? peekReadState.posts[0]) : undefined

  return {
    ctx, locale, conversationId, panelRef, peekAnchorRef, link, targetGroupId, resolvedGroupId,
    groupOptions, showGroupSwitcher, selectGroup, groupsFallback, hasArchivedTag, loading, loadError, isFallbackData,
    fallback, readState, peekReadState, effectiveBoard, model, nowMs, groupTiming, memberConvByName,
    archivePage, archivedBefore,
    showArchive: (before?: number) => setArchiveSelection({ groupId: resolvedGroupId, conversationId, before }),
    historyExpanded, setHistoryExpanded, highlightedSeq, peekState, setPeekState, peekPost,
    jumpBackStack, setJumpBackStack, busyAction, closeDialogOpen, closeKeepWorktree, setCloseKeepWorktree,
    closeAbortRunning, setCloseAbortRunning, closeError, openCloseDialog, dismissCloseDialog, confirmCloseGroup,
    handleOpenPeek, handleLocateFromPeek, handleJumpBack,
    pushPeekRef: (seq: number) => setPeekState((prev) => (prev ? pushPostPeek(prev, seq) : prev)),
    popPeekRef: () => setPeekState((prev) => (prev ? popPostPeek(prev) : undefined)),
  }
}
