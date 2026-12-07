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
import { TimelineHumanMessage } from './TimelineHumanMessage.js'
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
  type PromptTemplateModelPreset,
} from './prompt-templates-model.js'
import { parsePromptTemplate } from './template-slots-model.js'
import {
  buildActiveEntryIndex,
  buildAssistantModelBoundaries,
  buildLiveTimelineTail,
  buildSettledTimelinePrefix,
  collectToolCallsByName,
  findLatestProcessTurnKey,
  isQueuedTimelineItem,
  lastEditableHumanInput,
  resolveAssistantAnchorEntry,
  type EditRequestTarget,
  type ProcessShortcutCommand,
  type TimelineItem,
} from './timeline-model.js'
import { useTimelineScroll, type TimelineOutlineScrollRequest } from './use-timeline-scroll.js'

interface TimelineBeforeCommitSnapshotProps {
  conversationId: number
  detailEntries: ReadonlyArray<ConversationEntry>
  onBeforeEntriesCommit: (nextConversationId: number, nextEntries: ReadonlyArray<ConversationEntry>) => void
}

/** Pre-mutation lifecycle bridge: captures SWR scroll anchor in `getSnapshotBeforeUpdate` rather than during render. */
class TimelineBeforeCommitSnapshot extends Component<TimelineBeforeCommitSnapshotProps> {
  override getSnapshotBeforeUpdate(prevProps: TimelineBeforeCommitSnapshotProps): null {
    if (
      prevProps.conversationId !== this.props.conversationId ||
      prevProps.detailEntries !== this.props.detailEntries
    ) {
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
  /** 当前阅读位置对应的大纲激活锚点（entryId + 回合内 headingIndex / 卡片 cardId）。 */
  onActiveOutlineChange?: (anchor: OutlineAnchor | undefined) => void
  onRequestEdit: (target: EditRequestTarget) => void
  onRequestStarter?: (text: string, preset?: PromptTemplateModelPreset) => void
  starters?: ProfileStarterPrompt[]
  /** Optional explicit fork provenance (falls back to `conversation.forkedFrom` / `detail.forkedFrom`). */
  forkedFrom?: ConversationForkSource
  /** Optional controlled collapsed state for inherited fork context (used by ConversationPane to sync Outline). */
  forkContextCollapsed?: boolean
  onForkContextCollapsedChange?: (collapsed: boolean) => void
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
  const [uncontrolledForkState, setUncontrolledForkState] = useState<{
    conversationId: number
    collapsed: boolean
  }>(() => ({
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
      if (onForkContextCollapsedChange !== undefined) {
        onForkContextCollapsedChange(nextCollapsed)
        return
      }
      setUncontrolledForkState({ conversationId: conversation.id, collapsed: nextCollapsed })
    },
    [conversation.id, onForkContextCollapsedChange],
  )

  const isWorking = conversation.status === 'working'
  const isCompacting = conversation.contextUsage?.compacting === true
  const fallbackSettledPrefix = useMemo(
    () =>
      timelineItems !== undefined
        ? null
        : buildSettledTimelinePrefix(detailEntries, {
            timelineRenderers: groupedUi.timelineRenderers,
            toolViews: groupedUi.toolViews,
          }),
    [timelineItems, detailEntries, groupedUi.timelineRenderers, groupedUi.toolViews],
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
    })
    return tail.length === 0 ? prefix.items : [...prefix.items, ...tail]
  }, [timelineItems, fallbackSettledPrefix, live, isWorking, isCompacting, groupedUi.timelineRenderers, groupedUi.toolViews])

  const resolvedForkedFrom = forkedFrom ?? conversation.forkedFrom ?? conversationDetail?.forkedFrom
  const forkPartition = useMemo(
    () => partitionForkTimelineItems(items, resolvedForkedFrom),
    [items, resolvedForkedFrom],
  )
  const effectiveForkCollapsed =
    forkContextCollapsed ??
    (uncontrolledForkState.conversationId === conversation.id
      ? uncontrolledForkState.collapsed
      : defaultForkContextCollapsed(conversation))
  const hasForkBoundary = forkPartition.anchorEntryId !== undefined && forkPartition.inheritedItems.length > 0
  const canCollapseFork = canCollapseForkContext(forkPartition, { isWorking, sendingPending })
  const isForkFolded = canCollapseFork && effectiveForkCollapsed
  const visibleItems = isForkFolded ? forkPartition.branchItems : items

  const activeEntriesById = useMemo(() => buildActiveEntryIndex(detailEntries), [detailEntries])
  const hasLiveTurn = items.some((item) => item.kind === 'assistant' && item.live)

  const [toolCallsStore] = useState(() => createTimelineToolCallsStore(collectToolCallsByName(items)))
  useIsomorphicLayoutEffect(() => {
    toolCallsStore.update(collectToolCallsByName(items))
  }, [toolCallsStore, items])

  const modelBoundaries = useMemo(() => buildAssistantModelBoundaries(items), [items])

  const lastAssistantKey = useMemo(() => {
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i]!.kind === 'assistant') return items[i]!.key
    }
    return undefined
  }, [items])

  const trailingAssistantKey = useMemo(() => {
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i]!
      if (isQueuedTimelineItem(item)) continue
      return item.kind === 'assistant' ? item.key : undefined
    }
    return undefined
  }, [items])

  const latestProcessTurnKey = useMemo(() => findLatestProcessTurnKey(visibleItems), [visibleItems])
  latestProcessTurnKeyRef.current = latestProcessTurnKey

  const lastHumanKey = useMemo(() => {
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i]!
      if (item.kind === 'human' && item.origin === 'human') return item.key
    }
    return undefined
  }, [items])

  const lastTurnSummary = useMemo(() => {
    const last = items[items.length - 1]
    if (last?.kind !== 'assistant') return ''
    return last.segments
      .map((s) => (s.kind === 'step-group' ? `g:${s.stepCount}:${s.active ? 1 : 0}` : s.kind === 'tool' ? `t:${s.tool.key}:${s.tool.status}` : `x:${s.text.length}`))
      .join(',')
  }, [items])

  const contentFingerprint = `${items.length}:${detailEntries.length}:${conversation.status}:${conversation.contextUsage?.compacting === true ? 1 : 0}:${lastTurnSummary}:${live?.updatedAt ?? 0}:${live?.thinking?.length ?? 0}:${live?.text.length ?? 0}:${live?.queuedInputs?.map((q) => `${q.id}:${q.mode}`).join(',') ?? ''}`
  const detailsReady = conversationDetail !== undefined
  const anchorSignature = useMemo(() => visibleItems.map((item) => timelineAnchorId(item)).join('\n'), [visibleItems])
  const clearProcessToggle = useCallback(() => setProcessToggle(null), [])

  // Auto-expand collapsed inherited context whenever global search highlight or an outline jump targets an inherited entry.
  useEffect(() => {
    if (!isForkFolded || forkPartition.anchorEntryId === undefined) return
    const highlightHitsInherited =
      highlightedEntry !== null &&
      highlightedEntry.conversationId === conversation.id &&
      isEntryInInheritedForkContext(highlightedEntry.entryId, forkPartition.anchorEntryId)
    const outlineHitsInherited =
      outlineScrollRequest !== null &&
      outlineScrollRequest !== undefined &&
      isEntryInInheritedForkContext(outlineScrollRequest.entryId, forkPartition.anchorEntryId)
    if (highlightHitsInherited || outlineHitsInherited) {
      setForkCollapsed(false)
    }
  }, [
    isForkFolded,
    forkPartition.anchorEntryId,
    highlightedEntry,
    conversation.id,
    outlineScrollRequest,
    setForkCollapsed,
  ])

  const {
    scrollRef,
    innerRef,
    bottomRef,
    charsPerLine,
    loadingOlder,
    localHighlightEntryId,
    showScrollBottom,
    hasUnreadScrollUpdates,
    highlightScrollRef,
    scrollToBottomAndFollow,
    loadEarlierEntries,
    captureBeforeEntriesCommit,
  } = useTimelineScroll({
    conversationId: conversation.id,
    detailEntries,
    detailsReady,
    isWorking,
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

  // Ctrl+O global shortcut dispatch: toggles the fold state of the latest assistant turn with process steps per pane.
  useEffect(() => {
    const onShortcut = (event: Event): void => {
      if (!(event instanceof CustomEvent)) return
      const detail = event.detail as unknown
      if (detail === null || typeof detail !== 'object' || Array.isArray(detail)) return
      const { action, panel } = detail as { action?: unknown; panel?: unknown }
      if (action !== 'toggle-process-groups' || (panel !== 'primary' && panel !== 'split')) return
      const root = rootRef.current
      if (root === null) return
      if (root.closest('.conversation-drawer') !== null) return
      const myPanel = root.closest('[data-helmx-panel]')?.getAttribute('data-helmx-panel') ?? 'primary'
      if (panel !== myPanel) return
      const targetTurnKey = latestProcessTurnKeyRef.current
      if (targetTurnKey === undefined) return
      const turnEl = innerRef.current?.querySelector<HTMLElement>('[data-latest-process-turn="true"]')
      const rootToggles = turnEl?.querySelectorAll<HTMLElement>('[data-process-toggle="root"]')
      const anyOpen =
        rootToggles !== undefined &&
        Array.from(rootToggles).some((el) => el.getAttribute('aria-expanded') === 'true')
      const nextSeq = ++processToggleSeqRef.current
      setProcessToggle({
        turnKey: targetTurnKey,
        command: { open: !anyOpen, seq: nextSeq },
      })
    }
    window.addEventListener('helmx:shortcut', onShortcut)
    return () => window.removeEventListener('helmx:shortcut', onShortcut)
  }, [innerRef])

  const highlightClass = (entryId: string, entryIds?: ReadonlyArray<string>): string => {
    const ids = entryIds !== undefined && entryIds.length > 0 ? entryIds : [entryId]
    const matchedStore =
      highlightedEntry !== null &&
      highlightedEntry.conversationId === conversation.id &&
      ids.includes(highlightedEntry.entryId)
    const matchedLocal = localHighlightEntryId !== null && ids.includes(localHighlightEntryId)
    return matchedStore || matchedLocal ? ' entry-highlighted' : ''
  }

  const containmentEnabled = useMemo(() => supportsTimelineContainment(), [])
  const releasedEntryIds = useMemo(() => {
    const ids = new Set<string>()
    if (highlightedEntry !== null && highlightedEntry.conversationId === conversation.id && highlightedEntry.entryId !== '') {
      ids.add(highlightedEntry.entryId)
    }
    if (localHighlightEntryId !== null && localHighlightEntryId !== '') ids.add(localHighlightEntryId)
    const requested = outlineScrollRequest?.entryId
    if (requested !== undefined && requested !== '') ids.add(requested)
    if (editingEntryId !== null && editingEntryId > 0) ids.add(String(editingEntryId))
    return ids
  }, [highlightedEntry, conversation.id, localHighlightEntryId, outlineScrollRequest, editingEntryId])

  const cvExclusions = useMemo<ContainmentExclusions>(
    () => ({ releasedEntryIds, latestAssistantKey: lastAssistantKey, charsPerLine }),
    [releasedEntryIds, lastAssistantKey, charsPerLine],
  )

  const handleToggleForkContext = useCallback((): void => {
    const scroller = scrollRef.current
    const boundary = forkBoundaryRef.current
    if (scroller !== null && boundary !== null) {
      pendingForkAnchorRef.current = {
        conversationId: conversation.id,
        offsetTop: boundary.getBoundingClientRect().top - scroller.getBoundingClientRect().top,
      }
    }
    setForkCollapsed(!isForkFolded)
  }, [conversation.id, isForkFolded, scrollRef, setForkCollapsed])

  // Preserve visual position of the fork boundary when expanding/collapsing inherited messages above the branch.
  useIsomorphicLayoutEffect(() => {
    const pending = pendingForkAnchorRef.current
    if (pending === null) return
    pendingForkAnchorRef.current = null
    if (pending.conversationId !== conversation.id) return
    const scroller = scrollRef.current
    const boundary = forkBoundaryRef.current
    if (scroller === null || boundary === null) return
    const nextOffsetTop = boundary.getBoundingClientRect().top - scroller.getBoundingClientRect().top
    const delta = nextOffsetTop - pending.offsetTop
    if (Math.abs(delta) > 0.5) {
      scroller.scrollTop = Math.max(0, scroller.scrollTop + delta)
    }
  }, [conversation.id, isForkFolded, scrollRef])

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
  const showEmptyState =
    !loading && !sendingPending && !isWorking && items.length === 0
  const visibleStarters = useMemo(() => selectEmptyPinnedStarters(starters), [starters])
  const startersVisible =
    visibleStarters.length > 0 &&
    onRequestStarter !== undefined &&
    !loading &&
    conversationDetail?.nextCursor === undefined &&
    !isWorking &&
    conversation.status !== 'blocked' &&
    !sendingPending &&
    (live?.queuedInputs?.length ?? 0) === 0 &&
    items.length === 0
  const queuedCount = items.reduce(
    (acc, item) => (isQueuedTimelineItem(item) ? acc + 1 : acc),
    0,
  )
  const showQueuedIdleNotice =
    !isWorking &&
    conversation.status !== 'blocked' &&
    conversation.status !== 'error' &&
    conversation.contextUsage?.compacting !== true &&
    !sendingPending &&
    queuedCount > 0
  const hasLeadingCenterSlot =
    showTopLoadOlder || Boolean(historyError) || loading || showEmptyState || startersVisible

  const renderTimelineItem = (item: TimelineItem): ReactNode => {
    const cvClass = resolveContainmentClass(item, cvExclusions, containmentEnabled)
    if (item.kind === 'human') {
      const humanHighlight = highlightClass(item.entryId)
      const isEditing = editingEntryId !== null && item.queuedMode === undefined && item.entryId === String(editingEntryId)
      return (
        <div
          key={item.key}
          className={`timeline-human-wrap ${humanHighlight}${cvClass !== '' ? ` ${cvClass}` : ''}`}
          ref={highlightScrollRef}
          data-entry-id={item.entryId}
        >
          <TimelineHumanMessage
            item={item}
            conversation={conversation}
            isEditing={isEditing}
            isHighlighted={humanHighlight !== ''}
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
        <div
          key={item.key}
          className={`${highlightClass(item.entryId)}${cvClass !== '' ? ` ${cvClass}` : ''}`.trim()}
          ref={highlightScrollRef}
          data-entry-id={item.entryId}
        >
          <ContextDivider item={item} conversationId={conversation.id} />
        </div>
      )
    }
    if (item.kind === 'plugin-card') {
      const cardEntryIds = item.entries !== undefined && item.entries.length > 1 ? item.entries.map((e) => e.id) : undefined
      return (
        <div
          key={item.key}
          className={`${highlightClass(item.entryId, cardEntryIds)}${cvClass !== '' ? ` ${cvClass}` : ''}`.trim()}
          ref={highlightScrollRef}
          data-entry-id={item.entryId}
          data-entry-ids={cardEntryIds?.join(',')}
        >
          <PluginCard
            item={item}
            conversationId={conversation.id}
            conversation={conversation}
            onPromoteQueued={entryActions.promoteQueued}
          />
        </div>
      )
    }
    const anchorId = timelineAnchorId(item)
    const modelBoundary = modelBoundaries.get(item.key)
    return (
      <div
        key={item.key}
        className={`${highlightClass(anchorId)}${cvClass !== '' ? ` ${cvClass}` : ''}`.trim()}
        ref={highlightScrollRef}
        data-entry-id={anchorId}
        data-turn-tail-id={item.entryIds.at(-1)}
        data-latest-process-turn={item.key === latestProcessTurnKey ? 'true' : undefined}
      >
        {modelBoundary !== undefined ? <AssistantModelBoundary model={modelBoundary} /> : null}
        <AssistantTurnView
          turn={item}
          conversation={conversation}
          anchorEntry={resolveAssistantAnchorEntry(item.entryIds, activeEntriesById)}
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

  return (
    <div ref={rootRef} className="timeline-container">
      <TimelineBeforeCommitSnapshot
        conversationId={conversation.id}
        detailEntries={detailEntries}
        onBeforeEntriesCommit={captureBeforeEntriesCommit}
      />
      {/* Keyboard-scrollable log region: a real Tab stop so PageUp / PageDown / arrow keys can read
          long timelines without the mouse (its own keydown listener stops bottom-following). */}
      <div ref={scrollRef} className="timeline-scroll" tabIndex={0} role="region" aria-label={t('conv.timeline.regionLabel')}>
        {hasLeadingCenterSlot ? (
          <div className="timeline-center-slot">
            {showTopLoadOlder ? (
              <Button variant="ghost" size="sm" pending={loadingOlder} className="timeline-load-older-btn" onClick={loadEarlierEntries}>
                {loadingOlder ? t('conv.timeline.loadingHistory') : t('conv.timeline.loadEarlier')}
              </Button>
            ) : null}
            {historyError ? <p className="callout callout-error" role="alert">{historyError}</p> : null}
            {loading ? (
              <LoadingState label={t('conv.timeline.loadingConversation')} iconSize={14} className="timeline-loading-state" />
            ) : null}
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
                  return (
                    <button
                      key={`starter-${index}-${starter.label}`}
                      type="button"
                      className={`timeline-starter-btn${parsed.hasSlots ? ' timeline-starter-btn-template' : ''}`}
                      title={starter.prompt}
                      data-template-slots={parsed.hasSlots ? parsed.slots.length : undefined}
                      onClick={() => onRequestStarter?.(starter.prompt, presetOfTemplate(starter))}
                    >
                      <HelmxIcon name={parsed.hasSlots ? 'sliders' : 'corner-down-right'} size={11} />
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
          <div ref={innerRef} className="timeline-inner">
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
              <TurnErrorNotice
                conversation={conversation}
                editTarget={latestRetryTarget}
                onRequestEdit={onRequestEdit}
                onContinueTurn={entryActions.continueTurn}
                onClearTurnError={entryActions.clearTurnError}
              />
            ) : null}
            {showQueuedIdleNotice ? (
              <QueuedIdleNotice
                count={queuedCount}
                onContinueTurn={() => entryActions.continueTurn(t('conv.queued.continueFailedTitle'))}
              />
            ) : null}
          </div>
        </TimelineToolCallsContext.Provider>
        <div ref={bottomRef} className="timeline-scroll-anchor" />
      </div>
      {showScrollBottom ? (() => {
        const hasScrollActivity = isWorking || hasLiveTurn || sendingPending || hasUnreadScrollUpdates
        return (
          <button
            type="button"
            className={`timeline-scroll-bottom-btn${hasUnreadScrollUpdates ? ' has-unread' : ''}${hasScrollActivity ? ' timeline-scroll-bottom-btn--pill' : ''}`}
            aria-label={t('conv.timeline.backToBottom')}
            title={t('conv.timeline.backToBottom')}
            onClick={scrollToBottomAndFollow}
          >
            {hasScrollActivity ? <span className="timeline-scroll-bottom-dot" aria-hidden="true" /> : null}
            <HelmxIcon name="arrow-down" size={hasScrollActivity ? 14 : 16} />
            {hasScrollActivity ? (
              <span className="timeline-scroll-bottom-label">
                {hasUnreadScrollUpdates ? t('conv.timeline.newUpdates') : t('conv.timeline.generatingShort')}
              </span>
            ) : null}
          </button>
        )
      })() : null}
    </div>
  )
}
