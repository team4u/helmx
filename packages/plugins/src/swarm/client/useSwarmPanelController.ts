/**
 * State, subscriptions, and guarded action controller for `SwarmWorkbenchPanel`.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { WorkbenchPanelProps } from '@helmx/protocol/browser'
import { usePersistedState } from '@helmx/ui'
import {
  useConversations,
  usePluginContext,
  usePluginDoc,
  usePluginLocale,
  usePluginSessionDoc,
} from '@helmx/plugin-client'
import type { SwarmIndexDoc } from './models.ts'
import {
  SWARM_INDEX_CLOSED_GROUPS_CAP,
  countClosedGroupsInIndex,
  listCoordinatorGroupOptions,
  mergeBoardViewWithRead,
  mergeSwarmGroupOptions,
  parseBoardView,
  resolveConversationBoardLink,
  type BoardViewDoc,
} from './board-model.ts'
import { buildSwarmPanelModel } from './model-panel.ts'
import { resolveGroupTimingView } from './model-timing.ts'
import {
  useElapsedNowMs,
  useSwarmBoardPeekPost,
  useSwarmBoardReadOnce,
  useSwarmBoardStatusFallback,
  useSwarmConversationGroupsFallback,
} from './hooks.ts'
import * as C from './copy.ts'
import {
  currentPeekSeq, openPostPeek, popJumpBack, popPostPeek, pushJumpBack, pushPostPeek, type PostPeekState,
} from './model-post-nav.ts'

export const SWARM_RECENT_LIMIT_COLLAPSED = 6

interface PersistedSwarmWorkbenchState {
  selectedGroupId?: string
  historyExpanded: boolean
}

const DEFAULT_SWARM_WORKBENCH_STATE: PersistedSwarmWorkbenchState = {
  historyExpanded: false,
}

function parsePersistedSwarmWorkbenchState(raw: unknown): PersistedSwarmWorkbenchState | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  const historyExpanded = typeof rec['historyExpanded'] === 'boolean' ? rec['historyExpanded'] : false
  const rawGroupId = rec['selectedGroupId']
  if (rawGroupId !== undefined && typeof rawGroupId !== 'string') return undefined
  const selectedGroupId =
    typeof rawGroupId === 'string' && rawGroupId.trim() !== '' ? rawGroupId.trim() : undefined
  return {
    ...(selectedGroupId !== undefined ? { selectedGroupId } : {}),
    historyExpanded,
  }
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export function useSwarmPanelController(props?: Partial<WorkbenchPanelProps>) {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const conversationId = props?.conversation?.id ?? ctx.conversationId
  const conversations = useConversations()
  const index = usePluginDoc<SwarmIndexDoc>('index')

  const panelRef = useRef<HTMLDivElement | null>(null)
  const peekAnchorRef = useRef<HTMLElement | null>(null)
  const mountedRef = useRef(true)
  const activeConvRef = useRef<number | undefined>(conversationId)
  const sessionEpochRef = useRef(0)

  const requestedGroupId =
    typeof props?.params?.['groupId'] === 'string' && props.params['groupId'].trim() !== ''
      ? props.params['groupId'].trim()
      : undefined
  const requestedPostSeq =
    typeof props?.params?.['postSeq'] === 'number' &&
    Number.isSafeInteger(props.params['postSeq']) &&
    props.params['postSeq'] > 0
      ? props.params['postSeq']
      : undefined

  const link = useMemo(() => resolveConversationBoardLink(conversationId, index), [conversationId, index])

  const stateScopeKey = conversationId !== undefined ? `conv:${conversationId}` : undefined
  const [workbenchState, setWorkbenchState] = usePersistedState<PersistedSwarmWorkbenchState>(
    'workbench-state',
    DEFAULT_SWARM_WORKBENCH_STATE,
    {
      scopeKey: stateScopeKey,
      tier: 'session',
      enabled: conversationId !== undefined,
      parse: parsePersistedSwarmWorkbenchState,
    },
  )

  const [highlightedSeq, setHighlightedSeq] = useState<number | undefined>(requestedPostSeq)
  const [peekState, setPeekState] = useState<PostPeekState | undefined>(undefined)
  const [jumpBackStack, setJumpBackStack] = useState<number[]>([])
  const [busyAction, setBusyAction] = useState<string | undefined>(undefined)
  const [closeDialogOpen, setCloseDialogOpen] = useState(false)
  const [closeKeepWorktree, setCloseKeepWorktree] = useState(false)
  const [closeAbortRunning, setCloseAbortRunning] = useState(false)
  const [closeError, setCloseError] = useState<string | undefined>(undefined)

  const lastSeenParamsRef = useRef<{ conversationId: number | undefined; params: unknown } | null>(null)
  const pendingFocusPostRef = useRef<{ groupId?: string; postSeq: number } | undefined>(
    requestedPostSeq !== undefined
      ? { ...(requestedGroupId !== undefined ? { groupId: requestedGroupId } : {}), postSeq: requestedPostSeq }
      : undefined,
  )
  const latestParamsSnapshotRef = useRef({
    params: props?.params,
    groupId: requestedGroupId,
    postSeq: requestedPostSeq,
  })
  latestParamsSnapshotRef.current = {
    params: props?.params,
    groupId: requestedGroupId,
    postSeq: requestedPostSeq,
  }

  // Apply explicit `props.params.groupId` synchronously on render before effects run so deep-links
  // take immediate precedence over persisted selection without firing stale fetches.
  const prevSeenParams = lastSeenParamsRef.current
  const paramsPendingApply =
    (prevSeenParams === null || prevSeenParams.params !== props?.params) &&
    requestedGroupId !== undefined
  const selectedGroupId = paramsPendingApply
    ? (requestedGroupId === link?.groupId ? undefined : requestedGroupId)
    : workbenchState.selectedGroupId
  const historyExpanded =
    paramsPendingApply && requestedGroupId !== (workbenchState.selectedGroupId ?? link?.groupId)
      ? false
      : workbenchState.historyExpanded

  const setHistoryExpanded = useCallback(
    (next: boolean | ((prev: boolean) => boolean)): void => {
      setWorkbenchState((prev) => {
        const resolved = typeof next === 'function' ? next(prev.historyExpanded) : next
        return {
          ...(prev.selectedGroupId !== undefined ? { selectedGroupId: prev.selectedGroupId } : {}),
          historyExpanded: resolved,
        }
      })
    },
    [setWorkbenchState],
  )

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (activeConvRef.current === conversationId) return
    activeConvRef.current = conversationId
    sessionEpochRef.current += 1
    const latest = latestParamsSnapshotRef.current
    const paramsAreNew =
      lastSeenParamsRef.current === null || lastSeenParamsRef.current.params !== latest.params
    pendingFocusPostRef.current =
      paramsAreNew && latest.postSeq !== undefined
        ? { ...(latest.groupId !== undefined ? { groupId: latest.groupId } : {}), postSeq: latest.postSeq }
        : undefined
    setHighlightedSeq(paramsAreNew ? latest.postSeq : undefined)
    setPeekState(undefined)
    setJumpBackStack([])
    setBusyAction(undefined)
    setCloseDialogOpen(false)
    setCloseError(undefined)
  }, [conversationId])

  const currentConv = props?.conversation ?? conversations.find((c) => c.id === conversationId)
  const hasArchivedTag =
    currentConv?.tags.includes('swarm-coordinator-archived') === true ||
    currentConv?.tags.includes('swarm-worker-archived') === true
  const indexCoordinatorGroups = useMemo(
    () => listCoordinatorGroupOptions(conversationId, index),
    [conversationId, index],
  )
  const isCoordinatorConv =
    currentConv?.tags.includes('swarm-coordinator') === true ||
    currentConv?.tags.includes('swarm-coordinator-archived') === true ||
    (link !== undefined && link.coordinatorConversationId === conversationId) ||
    indexCoordinatorGroups.length > 0
  const indexClosedCount = useMemo(() => countClosedGroupsInIndex(index), [index])
  const needsGroupsListFallback =
    isCoordinatorConv && index !== undefined && indexClosedCount >= SWARM_INDEX_CLOSED_GROUPS_CAP
  const groupsFallback = useSwarmConversationGroupsFallback(conversationId, { enabled: needsGroupsListFallback })

  const targetGroupId = selectedGroupId ?? link?.groupId

  const rawBoard = usePluginSessionDoc<BoardViewDoc | null>(
    'board-view',
    link ? { conversationId: link.coordinatorConversationId } : undefined,
  )
  const liveBoard = useMemo(() => {
    const parsed = rawBoard !== undefined ? parseBoardView(rawBoard) : undefined
    return parsed && (targetGroupId === undefined || parsed.group.id === targetGroupId) ? parsed : undefined
  }, [rawBoard, targetGroupId])

  const needsFallback = (targetGroupId !== undefined || hasArchivedTag) && liveBoard === undefined
  const fallback = useSwarmBoardStatusFallback(targetGroupId, {
    conversationId,
    enabled: needsFallback,
    allowConversationLookup: hasArchivedTag && targetGroupId === undefined,
  })

  const matchedFallbackView =
    fallback.view !== undefined && (targetGroupId === undefined || fallback.view.group.id === targetGroupId)
      ? fallback.view
      : undefined
  const board = liveBoard ?? matchedFallbackView
  const loading = needsFallback && fallback.loading && !board
  const loadError = liveBoard ? undefined : fallback.error
  const isFallbackData = !liveBoard && Boolean(board)
  const resolvedGroupId = targetGroupId ?? board?.group.id

  const needsFullRead =
    historyExpanded && (isFallbackData || (board !== undefined && board.posts.length < board.group.headSeq))
  const readState = useSwarmBoardReadOnce(resolvedGroupId, needsFullRead, {
    conversationId,
    headSeq: board?.group.headSeq,
    initialOldestSeq: board?.posts[0]?.seq,
  })
  const boardWithHistory = useMemo(
    () => (board && readState.posts.length > 0 ? mergeBoardViewWithRead(board, readState.posts) : board),
    [board, readState.posts],
  )

  const peekTargetSeq = peekState ? currentPeekSeq(peekState) : undefined
  const peekNeedsExact =
    peekTargetSeq !== undefined &&
    boardWithHistory !== undefined &&
    peekTargetSeq <= boardWithHistory.group.headSeq &&
    !boardWithHistory.posts.some((p) => p.seq === peekTargetSeq)
  const peekReadState = useSwarmBoardPeekPost(resolvedGroupId, peekTargetSeq, { conversationId, enabled: peekNeedsExact })
  const effectiveBoard = useMemo(
    () => (boardWithHistory && peekReadState.posts.length > 0 ? mergeBoardViewWithRead(boardWithHistory, peekReadState.posts) : boardWithHistory),
    [boardWithHistory, peekReadState.posts],
  )

  const groupOptions = useMemo(
    () =>
      isCoordinatorConv
        ? mergeSwarmGroupOptions({
            indexGroups: indexCoordinatorGroups,
            fallbackGroups: groupsFallback.groups,
            activeBoardGroup: effectiveBoard?.group,
            ...(selectedGroupId !== undefined ? { placeholderGroupId: selectedGroupId } : {}),
            ...(conversationId !== undefined ? { coordinatorConversationId: conversationId } : {}),
          })
        : [],
    [
      isCoordinatorConv,
      indexCoordinatorGroups,
      groupsFallback.groups,
      effectiveBoard?.group,
      selectedGroupId,
      conversationId,
    ],
  )
  const showGroupSwitcher =
    isCoordinatorConv && (groupOptions.length > 1 || (selectedGroupId !== undefined && selectedGroupId !== link?.groupId))

  const model = useMemo(
    () =>
      effectiveBoard
        ? buildSwarmPanelModel(effectiveBoard, conversations, {
            recentLimit: historyExpanded ? null : SWARM_RECENT_LIMIT_COLLAPSED,
          })
        : undefined,
    [effectiveBoard, conversations, historyExpanded],
  )

  const selectGroup = (nextGroupId: string): void => {
    pendingFocusPostRef.current = undefined
    if (!nextGroupId || nextGroupId === resolvedGroupId) return
    const nextSelected = link?.groupId === nextGroupId ? undefined : nextGroupId
    setWorkbenchState({
      ...(nextSelected !== undefined ? { selectedGroupId: nextSelected } : {}),
      historyExpanded: false,
    })
    setHighlightedSeq(undefined)
    setPeekState(undefined)
    setJumpBackStack([])
    setCloseDialogOpen(false)
    setCloseError(undefined)
  }

  useEffect(() => {
    const prev = lastSeenParamsRef.current
    const convChanged = prev !== null && prev.conversationId !== conversationId
    const paramsChanged = prev === null || prev.params !== props?.params
    if (!convChanged && !paramsChanged) return
    lastSeenParamsRef.current = { conversationId, params: props?.params }
    if (paramsChanged && requestedGroupId !== undefined) {
      const normalized = link?.groupId === requestedGroupId ? undefined : requestedGroupId
      const currentResolved = workbenchState.selectedGroupId ?? link?.groupId
      const changingGroup = requestedGroupId !== currentResolved
      const nextHistory = changingGroup ? false : workbenchState.historyExpanded
      if (
        workbenchState.selectedGroupId !== normalized ||
        workbenchState.historyExpanded !== nextHistory
      ) {
        setWorkbenchState({
          ...(normalized !== undefined ? { selectedGroupId: normalized } : {}),
          historyExpanded: nextHistory,
        })
      }
      if (changingGroup && !convChanged) {
        setPeekState(undefined)
        setJumpBackStack([])
        setCloseDialogOpen(false)
        setCloseError(undefined)
      }
      pendingFocusPostRef.current =
        requestedPostSeq !== undefined ? { groupId: requestedGroupId, postSeq: requestedPostSeq } : undefined
      setHighlightedSeq(requestedPostSeq)
    } else if (paramsChanged && requestedPostSeq !== undefined) {
      pendingFocusPostRef.current = { postSeq: requestedPostSeq }
      setHighlightedSeq(requestedPostSeq)
    }
  }, [
    conversationId,
    props?.params,
    requestedGroupId,
    requestedPostSeq,
    link?.groupId,
    workbenchState.selectedGroupId,
    workbenchState.historyExpanded,
    setWorkbenchState,
  ])

  useEffect(() => {
    const pending = pendingFocusPostRef.current
    if (!pending || effectiveBoard === undefined) return
    if (pending.groupId !== undefined && effectiveBoard.group.id !== pending.groupId) return
    pendingFocusPostRef.current = undefined
    setHighlightedSeq(pending.postSeq)
    if (!effectiveBoard.posts.slice(-SWARM_RECENT_LIMIT_COLLAPSED).some((p) => p.seq === pending.postSeq)) {
      setHistoryExpanded(true)
    }
  }, [effectiveBoard, props?.params, selectedGroupId, setHistoryExpanded])

  useEffect(() => {
    if (highlightedSeq !== undefined) {
      panelRef.current?.querySelector<HTMLElement>(`[data-post-seq="${highlightedSeq}"]`)?.scrollIntoView?.({ block: 'nearest' })
    }
  }, [highlightedSeq, model?.recentPosts])

  const timerActive =
    effectiveBoard !== undefined &&
    effectiveBoard.group.status === 'active' &&
    (effectiveBoard.group.createdAt > 0 ||
      effectiveBoard.members.some((m) => m.lifecycle === 'active' && (m.liveState === 'working' || m.liveState === 'blocked')))
  const nowMs = useElapsedNowMs(timerActive)
  const groupTiming = effectiveBoard ? resolveGroupTimingView(effectiveBoard, conversations, nowMs, locale) : undefined
  const memberConvByName = useMemo(() => {
    const map = new Map<string, number>()
    if (effectiveBoard !== undefined) {
      for (const m of effectiveBoard.members) map.set(m.name, m.conversationId)
    }
    return map
  }, [effectiveBoard])

  const isGuardValid = (targetConvId: number, epoch: number): boolean =>
    mountedRef.current && activeConvRef.current === targetConvId && sessionEpochRef.current === epoch

  const runAbortMember = (memberName: string): void => {
    if (busyAction || !effectiveBoard || conversationId === undefined) return
    const targetConvId = conversationId
    const epoch = sessionEpochRef.current
    setBusyAction(`abort:${memberName}`)
    void ctx
      .callAction('abort_worker', { groupId: effectiveBoard.group.id, name: memberName }, { conversationId: targetConvId })
      .then((res) => {
        if (!isGuardValid(targetConvId, epoch)) return
        if (res !== null && typeof res === 'object' && (res as { settled?: unknown }).settled === false) {
          ctx.notify(C.trayAbortStillSettling(memberName, locale), 'warning')
        }
      })
      .catch((err: unknown) => {
        if (!isGuardValid(targetConvId, epoch)) return
        ctx.notify(C.trayAbortFailed(errorText(err), locale), 'error')
      })
      .finally(() => {
        if (isGuardValid(targetConvId, epoch)) setBusyAction(undefined)
      })
  }

  const openCloseDialog = (): void => {
    if (!effectiveBoard) return
    setCloseKeepWorktree(effectiveBoard.members.some((m) => m.lifecycle === 'active' && m.worktreeId !== undefined))
    setCloseAbortRunning(effectiveBoard.activeWorkingMembers.length > 0)
    setCloseError(undefined)
    setCloseDialogOpen(true)
  }

  const dismissCloseDialog = (): void => {
    if (busyAction === 'close_group') return
    setCloseDialogOpen(false)
    setCloseError(undefined)
  }

  const confirmCloseGroup = (): void => {
    if (busyAction || !effectiveBoard || conversationId === undefined) return
    const targetConvId = conversationId
    const epoch = sessionEpochRef.current
    setBusyAction('close_group')
    setCloseError(undefined)
    void ctx
      .callAction(
        'close_group',
        {
          groupId: effectiveBoard.group.id,
          ...(closeKeepWorktree ? { keepWorktree: true } : {}),
          ...(closeAbortRunning ? { abortRunning: true } : {}),
        },
        { conversationId: targetConvId },
      )
      .then((res) => {
        if (!isGuardValid(targetConvId, epoch)) return
        setCloseDialogOpen(false)
        const uncleaned =
          res !== null && typeof res === 'object' && Array.isArray((res as { uncleanedWorktrees?: unknown }).uncleanedWorktrees)
            ? (res as { uncleanedWorktrees: unknown[] }).uncleanedWorktrees
            : []
        if (uncleaned.length > 0) {
          ctx.notify(C.panelCloseUncleanedNotice(uncleaned.length, locale), 'warning')
        }
      })
      .catch((err: unknown) => {
        if (!isGuardValid(targetConvId, epoch)) return
        const msg = errorText(err)
        setCloseError(msg)
        ctx.notify(C.panelCloseFailed(msg, locale), 'error')
      })
      .finally(() => {
        if (isGuardValid(targetConvId, epoch)) setBusyAction(undefined)
      })
  }

  const visibleSeqs = new Set(model?.recentPosts.map((p) => p.seq) ?? [])
  const scrollAndHighlightPost = (seq: number): void => {
    if (
      effectiveBoard &&
      !visibleSeqs.has(seq) &&
      !effectiveBoard.posts.slice(-SWARM_RECENT_LIMIT_COLLAPSED).some((p) => p.seq === seq)
    ) {
      setHistoryExpanded(true)
    }
    setHighlightedSeq(seq)
  }

  const handleOpenPeek = (originSeq: number, targetSeq: number, anchorEl: HTMLElement): void => {
    peekAnchorRef.current = anchorEl
    setPeekState(openPostPeek(originSeq, targetSeq))
  }

  const handleLocateFromPeek = (targetSeq: number): void => {
    if (peekState) setJumpBackStack((prev) => pushJumpBack(prev, peekState.originSeq, targetSeq))
    setPeekState(undefined)
    scrollAndHighlightPost(targetSeq)
  }

  const handleJumpBack = (): void => {
    const { targetSeq, nextStack } = popJumpBack(jumpBackStack)
    setJumpBackStack(nextStack)
    if (targetSeq !== undefined) scrollAndHighlightPost(targetSeq)
  }

  const peekPost = peekTargetSeq !== undefined ? effectiveBoard?.posts.find((p) => p.seq === peekTargetSeq) : undefined

  return {
    ctx,
    locale,
    conversationId,
    panelRef,
    peekAnchorRef,
    link,
    targetGroupId,
    resolvedGroupId,
    groupOptions,
    showGroupSwitcher,
    selectGroup,
    hasArchivedTag,
    loading,
    loadError,
    isFallbackData,
    fallback,
    readState,
    peekReadState,
    effectiveBoard,
    model,
    nowMs,
    groupTiming,
    memberConvByName,
    historyExpanded,
    setHistoryExpanded,
    highlightedSeq,
    peekState,
    setPeekState,
    peekPost,
    jumpBackStack,
    setJumpBackStack,
    busyAction,
    closeDialogOpen,
    closeKeepWorktree,
    setCloseKeepWorktree,
    closeAbortRunning,
    setCloseAbortRunning,
    closeError,
    runAbortMember,
    openCloseDialog,
    dismissCloseDialog,
    confirmCloseGroup,
    handleOpenPeek,
    handleLocateFromPeek,
    handleJumpBack,
    pushPeekRef: (seq: number) => setPeekState((prev) => (prev ? pushPostPeek(prev, seq) : prev)),
    popPeekRef: () => setPeekState((prev) => (prev ? popPostPeek(prev) : undefined)),
  }
}
