import { Component, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type {
  ConversationEntry,
  ConversationForkSource,
  ConversationLive,
  ConversationSummary,
  ProfileStarterPrompt,
} from '@helmx/protocol/browser'
import { Button, HelmxIcon, LoadingState, useIsomorphicLayoutEffect } from '@helmx/ui'
import { createTimelineToolCallsStore, TimelineToolCallsContext } from '@helmx/plugin-client'
import { useWebLocale } from '../i18n/use-web-locale.js'
import {
  useConversationDetail,
  useGroupedUi,
  useHighlightedEntryForConversation,
  useLoadError,
  useStoreActions,
} from '../lib/store-context.js'
import { AssistantModelBoundary, AssistantTurnView } from './AssistantTurn.js'
import {
  ContextDivider,
  ForkContextBoundary,
  PluginCard,
  QueuedIdleNotice,
  TimelineLiveWaitingRow,
  TurnErrorNotice,
} from './TimelineAuxRows.js'
import {
  canCollapseForkContext,
  defaultForkContextCollapsed,
  isEntryInInheritedForkContext,
  partitionForkTimelineItems,
} from './fork-context-model.js'
import { resolveActiveReadingContext } from './reading-context-model.js'
import { TimelineHumanMessage } from './TimelineHumanMessage.js'
import { TimelineReadingBar } from './TimelineReadingBar.js'
import { TimelineReadingJumpContext } from './timeline-reading-jump-context.js'
import { useTimelineEntryActions } from './timeline-actions.js'
import {
  resolveContainmentClass,
  supportsTimelineContainment,
  timelineAnchorId,
  type ContainmentExclusions,
} from './timeline-containment-model.js'
import type { OutlineAnchor } from './outline-model.js'
import {
  presetOfTemplate,
  selectEmptyPinnedStarters,
  templateActionIcon,
  type PromptTemplateModelPreset,
} from './prompt-templates-model.js'
import { parsePromptTemplate } from './template-slots-model.js'
import {
  buildAssistantModelBoundaries,
  buildLiveTimelineTail,
  buildSettledTimelinePrefix,
  collectToolCallsByName,
  findLatestProcessTurnKey,
  isQueuedTimelineItem,
  lastEditableHumanInput,
  mergeTimelinePrefixAndTail,
  type EditRequestTarget,
  type ProcessShortcutCommand,
  type TimelineItem,
} from './timeline-model.js'
import { useExternalTurnTraces } from './use-external-turn-traces.js'
import { useTimelineScroll, type TimelineOutlineScrollRequest } from './use-timeline-scroll.js'

interface TimelineBeforeCommitSnapshotProps {
  conversationId: number
  detailEntries: ReadonlyArray<ConversationEntry>
  onBeforeEntriesCommit: (nextConversationId: number, nextEntries: ReadonlyArray<ConversationEntry>) => void
}

/** Pre-mutation lifecycle bridge: captures SWR scroll anchor in `getSnapshotBeforeUpdate` rather than during render. */
class TimelineBeforeCommitSnapshot extends Component<TimelineBeforeCommitSnapshotProps> {
  override getSnapshotBeforeUpdate(prevProps: TimelineBeforeCommitSnapshotProps): null {
    if (prevProps.conversationId !== this.props.conversationId || prevProps.detailEntries !== this.props.detailEntries) {
      this.props.onBeforeEntriesCommit(this.props.conversationId, this.props.detailEntries)
    }
    return null
  }
  override componentDidUpdate(): void {}
  override render(): ReactNode {
    return null
  }
}

export type OutlineScrollRequest = TimelineOutlineScrollRequest

export interface ConversationTimelineProps {
  conversation: ConversationSummary
  detailEntries: ReadonlyArray<ConversationEntry>
  live?: ConversationLive
  timelineItems?: ReadonlyArray<TimelineItem>
  editingEntryId?: number | null
  sendingPending?: boolean
  outlineOpen?: boolean
  outlineScrollRequest?: OutlineScrollRequest | null
  onActiveOutlineChange?: (anchor: OutlineAnchor | undefined) => void
  onRequestEdit: (target: EditRequestTarget) => void
  onRequestStarter?: (
    text: string,
    preset?: PromptTemplateModelPreset,
    options?: { autoSend?: boolean },
  ) => void
  starters?: ProfileStarterPrompt[]
  forkedFrom?: ConversationForkSource
  forkContextCollapsed?: boolean
  onForkContextCollapsedChange?: (collapsed: boolean) => void
}

function findLastItemKey(items: ReadonlyArray<TimelineItem>, predicate: (item: TimelineItem) => boolean): string | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    if (predicate(items[i]!)) return items[i]!.key
  }
  return undefined
}

export function ConversationTimeline({
  conversation,
  detailEntries,
  live,
  timelineItems,
  editingEntryId = null,
  sendingPending = false,
  outlineOpen = true,
  outlineScrollRequest,
  onActiveOutlineChange,
  onRequestEdit,
  onRequestStarter,
  starters,
  forkedFrom,
  forkContextCollapsed,
  onForkContextCollapsedChange,
}: ConversationTimelineProps) {
  const groupedUi = useGroupedUi()
  const highlightedEntry = useHighlightedEntryForConversation(conversation.id)
  const conversationDetail = useConversationDetail(conversation.id)
  const historyError = useLoadError(`history:${conversation.id}`)
  const { loadEarlierEntries: fetchEarlierEntries } = useStoreActions()
  const { t } = useWebLocale()
  const entryActions = useTimelineEntryActions(conversation, onRequestEdit)
  const [processToggle, setProcessToggle] = useState<{ turnKey: string; command: ProcessShortcutCommand } | null>(null)
  const [uncontrolledForkState, setUncontrolledForkState] = useState(() => ({
    conversationId: conversation.id,
    collapsed: defaultForkContextCollapsed(conversation),
  }))
  const rootRef = useRef<HTMLDivElement | null>(null)
  const forkBoundaryRef = useRef<HTMLDivElement | null>(null)
  const pendingForkAnchorRef = useRef<{ conversationId: number; offsetTop: number } | null>(null)
  const processToggleSeqRef = useRef(0)
  const latestProcessTurnKeyRef = useRef<string | undefined>(undefined)

  useEffect(() => {
    setUncontrolledForkState((prev) =>
      prev.conversationId === conversation.id
        ? prev
        : { conversationId: conversation.id, collapsed: defaultForkContextCollapsed(conversation) },
    )
  }, [conversation.id])

  const setForkCollapsed = useCallback(
    (nextCollapsed: boolean): void => {
      if (onForkContextCollapsedChange !== undefined) onForkContextCollapsedChange(nextCollapsed)
      else setUncontrolledForkState({ conversationId: conversation.id, collapsed: nextCollapsed })
    },
    [conversation.id, onForkContextCollapsedChange],
  )

  const isWorking = conversation.status === 'working'
  const isCompacting = conversation.contextUsage?.compacting === true
  const { settled: fallbackSettledExternalTraces, live: fallbackLiveExternalTrace } = useExternalTurnTraces({
    enabled: timelineItems === undefined,
    conversationId: conversation.id,
    detailEntries,
    modelRefs: [
      conversation.model,
      conversation.effectiveModelRef,
      conversation.modelOverride,
      conversationDetail?.model,
      conversationDetail?.effectiveModelRef,
      conversationDetail?.modelOverride,
    ],
    liveActive: timelineItems === undefined && (isWorking || live !== undefined),
    liveTaskId: live?.generation?.taskId,
  })
  const fallbackSettledPrefix = useMemo(
    () =>
      timelineItems !== undefined
        ? null
        : buildSettledTimelinePrefix(detailEntries, {
            timelineRenderers: groupedUi.timelineRenderers,
            toolViews: groupedUi.toolViews,
            ...(fallbackSettledExternalTraces !== undefined
              ? { externalTraces: { settled: fallbackSettledExternalTraces } }
              : {}),
          }),
    [timelineItems, detailEntries, groupedUi.timelineRenderers, groupedUi.toolViews, fallbackSettledExternalTraces],
  )
  const items = useMemo(() => {
    if (timelineItems !== undefined) return timelineItems
    const prefix = fallbackSettledPrefix!
    const tail = buildLiveTimelineTail(prefix, {
      ...(live !== undefined ? { live } : {}),
      working: isWorking,
      compacting: isCompacting,
      timelineRenderers: groupedUi.timelineRenderers,
      toolViews: groupedUi.toolViews,
      ...(fallbackSettledExternalTraces !== undefined || fallbackLiveExternalTrace !== null
        ? {
            externalTraces: {
              ...(fallbackSettledExternalTraces !== undefined ? { settled: fallbackSettledExternalTraces } : {}),
              ...(fallbackLiveExternalTrace !== null ? { live: fallbackLiveExternalTrace } : {}),
            },
          }
        : {}),
    })
    return mergeTimelinePrefixAndTail(prefix, tail)
  }, [
    timelineItems,
    fallbackSettledPrefix,
    live,
    isWorking,
    isCompacting,
    groupedUi.timelineRenderers,
    groupedUi.toolViews,
    fallbackSettledExternalTraces,
    fallbackLiveExternalTrace,
  ])

  const resolvedForkedFrom = forkedFrom ?? conversation.forkedFrom ?? conversationDetail?.forkedFrom
  const forkPartition = useMemo(() => partitionForkTimelineItems(items, resolvedForkedFrom), [items, resolvedForkedFrom])
  const effectiveForkCollapsed =
    forkContextCollapsed ??
    (uncontrolledForkState.conversationId === conversation.id
      ? uncontrolledForkState.collapsed
      : defaultForkContextCollapsed(conversation))
  const hasForkBoundary = forkPartition.anchorEntryId !== undefined && forkPartition.inheritedItems.length > 0
  const canCollapseFork = canCollapseForkContext(forkPartition, { isWorking, sendingPending })
  const isForkFolded = canCollapseFork && effectiveForkCollapsed
  const visibleItems = isForkFolded ? forkPartition.branchItems : items

  const hasLiveTurn = items.some((item) => item.kind === 'assistant' && item.live)
  const [toolCallsStore] = useState(() => createTimelineToolCallsStore(collectToolCallsByName(items)))
  useIsomorphicLayoutEffect(() => {
    toolCallsStore.update(collectToolCallsByName(items))
  }, [toolCallsStore, items])

  const modelBoundaries = useMemo(() => buildAssistantModelBoundaries(items), [items])
  const lastAssistantKey = useMemo(() => findLastItemKey(items, (i) => i.kind === 'assistant'), [items])
  const lastHumanKey = useMemo(() => findLastItemKey(items, (i) => i.kind === 'human' && i.origin === 'human'), [items])
  const trailingAssistantKey = useMemo(() => {
    for (let i = items.length - 1; i >= 0; i--) {
      if (isQueuedTimelineItem(items[i]!)) continue
      return items[i]!.kind === 'assistant' ? items[i]!.key : undefined
    }
    return undefined
  }, [items])

  const latestProcessTurnKey = useMemo(() => findLatestProcessTurnKey(visibleItems), [visibleItems])
  latestProcessTurnKeyRef.current = latestProcessTurnKey

  const lastTurnSummary = useMemo(() => {
    const last = items[items.length - 1]
    if (last?.kind !== 'assistant') return ''
    return last.segments
      .map((s) => (s.kind === 'step-group' ? `g:${s.stepCount}:${s.active ? 1 : 0}` : s.kind === 'tool' ? `t:${s.tool.key}:${s.tool.status}` : `x:${s.text.length}`))
      .join(',')
  }, [items])

  const contentFingerprint = `${items.length}:${detailEntries.length}:${conversation.status}:${isCompacting ? 1 : 0}:${lastTurnSummary}:${live?.updatedAt ?? 0}:${live?.thinking?.length ?? 0}:${live?.text.length ?? 0}:${live?.queuedInputs?.map((q) => `${q.id}:${q.mode}`).join(',') ?? ''}`
  const detailsReady = conversationDetail !== undefined
  const anchorSignature = useMemo(() => visibleItems.map((item) => timelineAnchorId(item)).join('\n'), [visibleItems])
  const clearProcessToggle = useCallback(() => setProcessToggle(null), [])

  useEffect(() => {
    if (!isForkFolded || forkPartition.anchorEntryId === undefined) return
    const highlightHits =
      highlightedEntry !== null &&
      highlightedEntry.conversationId === conversation.id &&
      isEntryInInheritedForkContext(highlightedEntry.entryId, forkPartition.anchorEntryId)
    const outlineHits =
      outlineScrollRequest != null && isEntryInInheritedForkContext(outlineScrollRequest.entryId, forkPartition.anchorEntryId)
    if (highlightHits || outlineHits) setForkCollapsed(false)
  }, [isForkFolded, forkPartition.anchorEntryId, highlightedEntry, conversation.id, outlineScrollRequest, setForkCollapsed])

  const scroll = useTimelineScroll({
    conversationId: conversation.id,
    detailEntries,
    visibleItems,
    detailsReady,
    isWorking,
    isError: conversation.status === 'error',
    hasLiveTurn,
    contentFingerprint,
    lastHumanKey,
    anchorSignature,
    highlightedEntry,
    outlineScrollRequest,
    outlineOpen,
    onActiveOutlineChange,
    onConversationSwitch: clearProcessToggle,
    fetchEarlierEntries,
  })

  const activeReadingContext = useMemo(
    () => resolveActiveReadingContext(visibleItems, scroll.readingAnchor, t),
    [visibleItems, scroll.readingAnchor, t],
  )
  const activeQuestionEntryId = activeReadingContext?.question?.entryId
  useEffect(() => {
    scroll.syncActiveQuestionEntryId(activeQuestionEntryId)
  }, [activeQuestionEntryId, scroll.syncActiveQuestionEntryId])

  const handleBeforeAnchorJump = useCallback((): void => {
    scroll.captureReturnPoint()
  }, [scroll.captureReturnPoint])

  const handleJumpToQuestion = useCallback(
    (entryId: string): void => {
      scroll.jumpToTimelineAnchor({ entryId, captureReturn: true })
    },
    [scroll.jumpToTimelineAnchor],
  )

  const handleJumpToHeading = useCallback(
    (entryId: string, headingIndex: number): void => {
      scroll.jumpToTimelineAnchor({ entryId, headingIndex, captureReturn: true })
    },
    [scroll.jumpToTimelineAnchor],
  )

  useEffect(() => {
    const onShortcut = (event: Event): void => {
      if (!(event instanceof CustomEvent)) return
      const detail = event.detail as { action?: unknown; panel?: unknown } | null
      if (!detail || typeof detail !== 'object' || detail.action !== 'toggle-process-groups') return
      if (detail.panel !== 'primary' && detail.panel !== 'split') return
      const root = rootRef.current
      if (root === null || root.closest('.conversation-drawer') !== null) return
      const myPanel = root.closest('[data-helmx-panel]')?.getAttribute('data-helmx-panel') ?? 'primary'
      if (detail.panel !== myPanel) return
      const targetTurnKey = latestProcessTurnKeyRef.current
      if (targetTurnKey === undefined) return
      const turnEl = scroll.innerRef.current?.querySelector<HTMLElement>('[data-latest-process-turn="true"]')
      const rootToggles = turnEl?.querySelectorAll<HTMLElement>('[data-process-toggle="root"]')
      const anyOpen = rootToggles !== undefined && Array.from(rootToggles).some((el) => el.getAttribute('aria-expanded') === 'true')
      setProcessToggle({ turnKey: targetTurnKey, command: { open: !anyOpen, seq: ++processToggleSeqRef.current } })
    }
    window.addEventListener('helmx:shortcut', onShortcut)
    return () => window.removeEventListener('helmx:shortcut', onShortcut)
  }, [scroll.innerRef])

  const highlightClass = (entryId: string, entryIds?: ReadonlyArray<string>): string => {
    const ids = entryIds && entryIds.length > 0 ? entryIds : [entryId]
    const matchedStore = highlightedEntry?.conversationId === conversation.id && ids.includes(highlightedEntry.entryId)
    const matchedLocal = scroll.localHighlightEntryId !== null && ids.includes(scroll.localHighlightEntryId)
    return matchedStore || matchedLocal ? ' entry-highlighted' : ''
  }

  const containmentEnabled = useMemo(() => supportsTimelineContainment(), [])
  const releasedEntryIds = useMemo(() => {
    const ids = new Set<string>()
    if (highlightedEntry?.conversationId === conversation.id && highlightedEntry.entryId !== '') ids.add(highlightedEntry.entryId)
    if (scroll.localHighlightEntryId) ids.add(scroll.localHighlightEntryId)
    if (outlineScrollRequest?.entryId) ids.add(outlineScrollRequest.entryId)
    if (editingEntryId !== null && editingEntryId > 0) ids.add(String(editingEntryId))
    return ids
  }, [highlightedEntry, conversation.id, scroll.localHighlightEntryId, outlineScrollRequest, editingEntryId])

  const cvExclusions = useMemo<ContainmentExclusions>(
    () => ({ releasedEntryIds, latestAssistantKey: lastAssistantKey, charsPerLine: scroll.charsPerLine }),
    [releasedEntryIds, lastAssistantKey, scroll.charsPerLine],
  )

  const handleToggleForkContext = useCallback((): void => {
    const scroller = scroll.scrollRef.current
    const boundary = forkBoundaryRef.current
    if (scroller !== null && boundary !== null) {
      pendingForkAnchorRef.current = {
        conversationId: conversation.id,
        offsetTop: boundary.getBoundingClientRect().top - scroller.getBoundingClientRect().top,
      }
    }
    setForkCollapsed(!isForkFolded)
  }, [conversation.id, isForkFolded, scroll.scrollRef, setForkCollapsed])

  useIsomorphicLayoutEffect(() => {
    const pending = pendingForkAnchorRef.current
    pendingForkAnchorRef.current = null
    if (pending === null || pending.conversationId !== conversation.id) return
    const scroller = scroll.scrollRef.current
    const boundary = forkBoundaryRef.current
    if (scroller === null || boundary === null) return
    const delta = boundary.getBoundingClientRect().top - scroller.getBoundingClientRect().top - pending.offsetTop
    if (Math.abs(delta) > 0.5) scroller.scrollTop = Math.max(0, scroller.scrollTop + delta)
  }, [conversation.id, isForkFolded, scroll.scrollRef])

  const latestRetryTarget = useMemo(
    () =>
      lastEditableHumanInput(
        detailEntries,
        forkPartition.anchorEntryId !== undefined ? { afterEntryId: forkPartition.anchorEntryId } : undefined,
      ),
    [detailEntries, forkPartition.anchorEntryId],
  )
  const regenerateLatestTurn = useCallback(
    () => (latestRetryTarget !== undefined ? entryActions.regenerateTurn(latestRetryTarget) : Promise.resolve()),
    [entryActions.regenerateTurn, latestRetryTarget],
  )

  const loading = !detailsReady
  const hasOlderCursor = Boolean(conversationDetail?.nextCursor)
  const showTopLoadOlder = hasOlderCursor && !isForkFolded
  const showEmptyState = !loading && !sendingPending && !isWorking && items.length === 0
  const visibleStarters = useMemo(() => selectEmptyPinnedStarters(starters), [starters])
  const startersVisible =
    visibleStarters.length > 0 &&
    onRequestStarter !== undefined &&
    showEmptyState &&
    conversationDetail?.nextCursor === undefined &&
    conversation.status !== 'blocked' &&
    (live?.queuedInputs?.length ?? 0) === 0
  const queuedCount = items.reduce((acc, item) => (isQueuedTimelineItem(item) ? acc + 1 : acc), 0)
  const showQueuedIdleNotice =
    !isWorking && conversation.status !== 'blocked' && conversation.status !== 'error' && !isCompacting && !sendingPending && queuedCount > 0
  const hasLeadingCenterSlot = showTopLoadOlder || Boolean(historyError) || loading || showEmptyState || startersVisible

  const renderTimelineItem = (item: TimelineItem): ReactNode => {
    const cvClass = resolveContainmentClass(item, cvExclusions, containmentEnabled)
    const joinCv = (base: string) => `${base}${cvClass !== '' ? ` ${cvClass}` : ''}`.trim()
    if (item.kind === 'human') {
      const hl = highlightClass(item.entryId)
      const isEditing = editingEntryId !== null && item.queuedMode === undefined && item.entryId === String(editingEntryId)
      return (
        <div key={item.key} tabIndex={-1} className={`timeline-human-wrap ${hl}${cvClass !== '' ? ` ${cvClass}` : ''}`} ref={scroll.highlightScrollRef} data-entry-id={item.entryId}>
          <TimelineHumanMessage
            item={item}
            conversation={conversation}
            isEditing={isEditing}
            isHighlighted={hl !== ''}
            onRequestEdit={onRequestEdit}
            onForkFromHere={entryActions.forkFromHere}
            onWithdrawQueuedEdit={entryActions.withdrawQueuedForEdit}
            onDiscardQueued={entryActions.discardQueued}
            onPromoteQueued={entryActions.promoteQueued}
          />
        </div>
      )
    }
    if (item.kind === 'divider') {
      return (
        <div key={item.key} tabIndex={-1} className={joinCv(highlightClass(item.entryId))} ref={scroll.highlightScrollRef} data-entry-id={item.entryId}>
          <ContextDivider item={item} conversationId={conversation.id} />
        </div>
      )
    }
    if (item.kind === 'plugin-card') {
      const cardEntryIds = item.entries && item.entries.length > 1 ? item.entries.map((e) => e.id) : undefined
      return (
        <div key={item.key} tabIndex={-1} className={joinCv(highlightClass(item.entryId, cardEntryIds))} ref={scroll.highlightScrollRef} data-entry-id={item.entryId} data-entry-ids={cardEntryIds?.join(',')}>
          <PluginCard item={item} conversationId={conversation.id} conversation={conversation} onPromoteQueued={entryActions.promoteQueued} />
        </div>
      )
    }
    const anchorId = timelineAnchorId(item)
    const modelBoundary = modelBoundaries.get(item.key)
    const entryIdsAttr = item.entryIds.length > 1 ? item.entryIds.join(',') : undefined
    return (
      <div
        key={item.key}
        tabIndex={-1}
        className={joinCv(highlightClass(anchorId, item.entryIds))}
        ref={scroll.highlightScrollRef}
        data-entry-id={anchorId}
        data-entry-ids={entryIdsAttr}
        data-turn-tail-id={item.entryIds.at(-1)}
        data-latest-process-turn={item.key === latestProcessTurnKey ? 'true' : undefined}
      >
        {modelBoundary !== undefined ? <AssistantModelBoundary model={modelBoundary.model} label={modelBoundary.label} /> : null}
        <AssistantTurnView
          turn={item}
          conversation={conversation}
          isLatestTurn={item.key === lastAssistantKey}
          isTrailingTurn={item.key === trailingAssistantKey}
          isLatestProcessTurn={item.key === latestProcessTurnKey}
          processShortcut={processToggle?.turnKey === item.key ? processToggle.command : undefined}
          onForkFromHere={entryActions.forkFromHere}
          onRegenerate={
            item.key === lastAssistantKey && !isWorking && !sendingPending && latestRetryTarget !== undefined
              ? regenerateLatestTurn
              : undefined
          }
        />
      </div>
    )
  }

  const hasScrollActivity = isWorking || hasLiveTurn || sendingPending || scroll.hasUnreadScrollUpdates

  return (
    <div ref={rootRef} className="timeline-container">
      <TimelineBeforeCommitSnapshot
        conversationId={conversation.id}
        detailEntries={detailEntries}
        onBeforeEntriesCommit={scroll.captureBeforeEntriesCommit}
      />
      <TimelineReadingBar
        context={activeReadingContext}
        questionOutOfView={scroll.questionOutOfView}
        isScrolledAway={scroll.isScrolledAway}
        returnPoint={scroll.returnPoint}
        onJumpToQuestion={handleJumpToQuestion}
        onJumpToHeading={handleJumpToHeading}
        onRestoreReturn={scroll.restoreReturnPoint}
        onDismissReturn={scroll.dismissReturnPoint}
      />
      <div ref={scroll.scrollRef} className="timeline-scroll" tabIndex={0} role="region" aria-label={t('conv.timeline.regionLabel')}>
        {hasLeadingCenterSlot ? (
          <div className="timeline-center-slot">
            {showTopLoadOlder ? (
              <Button variant="ghost" size="sm" pending={scroll.loadingOlder} className="timeline-load-older-btn" onClick={scroll.loadEarlierEntries}>
                {scroll.loadingOlder ? t('conv.timeline.loadingHistory') : t('conv.timeline.loadEarlier')}
              </Button>
            ) : null}
            {historyError ? <p className="callout callout-error" role="alert">{historyError}</p> : null}
            {loading ? <LoadingState label={t('conv.timeline.loadingConversation')} iconSize={14} className="timeline-loading-state" /> : null}
            {showEmptyState ? (
              <div className="timeline-empty-state">
                <HelmxIcon name="message-square" size={22} />
                <span>{t('conv.timeline.empty')}</span>
              </div>
            ) : null}
            {startersVisible ? (
              <div className="timeline-starters">
                {visibleStarters.map((starter, index) => {
                  const parsed = parsePromptTemplate(starter.prompt)
                  const isAutoSend = !parsed.hasSlots && starter.autoSend === true
                  return (
                    <button
                      key={`starter-${index}-${starter.label}`}
                      type="button"
                      className={`timeline-starter-btn${parsed.hasSlots ? ' timeline-starter-btn-template' : ''}`}
                      title={starter.prompt}
                      data-template-slots={parsed.hasSlots ? parsed.slots.length : undefined}
                      data-template-auto-send={isAutoSend ? 'true' : undefined}
                      onClick={() =>
                        onRequestStarter?.(
                          starter.prompt,
                          presetOfTemplate(starter),
                          isAutoSend ? { autoSend: true } : undefined,
                        )
                      }
                    >
                      <HelmxIcon name={templateActionIcon(parsed.hasSlots, starter.autoSend)} size={11} />
                      <span className="timeline-starter-label">{starter.label}</span>
                      {parsed.hasSlots ? (
                        <span className="timeline-starter-slot-count mono tabular-nums" aria-hidden="true">
                          {parsed.slots.length}
                        </span>
                      ) : null}
                    </button>
                  )
                })}
              </div>
            ) : null}
          </div>
        ) : null}
        <TimelineToolCallsContext.Provider value={toolCallsStore}>
          <TimelineReadingJumpContext.Provider value={handleBeforeAnchorJump}>
            <div ref={scroll.innerRef} className="timeline-inner">
              {hasForkBoundary ? (
                <>
                  {!isForkFolded ? forkPartition.inheritedItems.map(renderTimelineItem) : null}
                  <ForkContextBoundary
                    boundaryRef={forkBoundaryRef}
                    inheritedCount={forkPartition.inheritedItems.length}
                    hasOlderHistory={hasOlderCursor}
                    collapsible={canCollapseFork}
                    collapsed={isForkFolded}
                    onToggle={handleToggleForkContext}
                  />
                  {forkPartition.branchItems.map(renderTimelineItem)}
                </>
              ) : (
                items.map(renderTimelineItem)
              )}
              {(isWorking && !hasLiveTurn) || (sendingPending && !isWorking) ? (
                <TimelineLiveWaitingRow conversation={conversation} isWorking={isWorking} />
              ) : null}
              {conversation.status === 'error' ? (
                <div ref={scroll.errorNoticeRef} className="timeline-error-notice-wrap">
                  <TurnErrorNotice
                    conversation={conversation}
                    editTarget={latestRetryTarget}
                    onRequestEdit={onRequestEdit}
                    onContinueTurn={entryActions.continueTurn}
                    onClearTurnError={entryActions.clearTurnError}
                  />
                </div>
              ) : null}
              {showQueuedIdleNotice ? (
                <QueuedIdleNotice count={queuedCount} onContinueTurn={() => entryActions.continueTurn(t('conv.queued.continueFailedTitle'))} />
              ) : null}
            </div>
          </TimelineReadingJumpContext.Provider>
        </TimelineToolCallsContext.Provider>
        <div ref={scroll.bottomRef} className="timeline-scroll-anchor" />
      </div>
      {scroll.showScrollBottom ? (
        <button
          type="button"
          className={`timeline-scroll-bottom-btn${scroll.hasUnreadScrollUpdates ? ' has-unread' : ''}${hasScrollActivity ? ' timeline-scroll-bottom-btn--pill' : ''}`}
          aria-label={t('conv.timeline.backToBottom')}
          title={t('conv.timeline.backToBottom')}
          onClick={scroll.scrollToBottomAndFollow}
        >
          {hasScrollActivity ? <span className="timeline-scroll-bottom-dot" aria-hidden="true" /> : null}
          <HelmxIcon name="arrow-down" size={hasScrollActivity ? 14 : 16} />
          {hasScrollActivity ? (
            <span className="timeline-scroll-bottom-label">
              {scroll.hasUnreadScrollUpdates
                ? scroll.unreadMessageCount > 1
                  ? t('conv.timeline.newUpdatesCount', { count: scroll.unreadMessageCount })
                  : t('conv.timeline.newUpdates')
                : t('conv.timeline.generatingShort')}
            </span>
          ) : null}
        </button>
      ) : null}
    </div>
  )
}
