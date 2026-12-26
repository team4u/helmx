import { Component, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ConversationEntry, ConversationForkSource, ConversationLive, ConversationSummary, ProfileStarterPrompt } from '@helmx/protocol/browser'
import { Button, HelmxIcon, LoadingState, useIsomorphicLayoutEffect, useModelDisplay, useSelectionAsk } from '@helmx/ui'
import { createTimelineToolCallsStore, TimelineToolCallsContext } from '@helmx/plugin-client'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { matchesVisiblePaneShortcut, PaneShortcutContext } from '../lib/pane-shortcuts.js'
import type { HelmxShortcutDetail } from '../shell/shortcuts-model.js'
import { errorText } from '../lib/error-text.js'
import { useConversationDetail, useHelmxExternalStore, useHighlightedEntryForConversation, useLoadError, useStoreActions } from '../lib/store-context.js'
import { AssistantModelBoundary, AssistantTurnView } from './AssistantTurn.js'
import { isConversationTailTrimmed } from './entry-window-model.js'
import { ContextDivider, ForkContextBoundary, PluginCard, QueuedIdleNotice, TimelineLiveWaitingRow, TurnErrorNotice } from './TimelineAuxRows.js'
import { ConversationSelectionBar } from './ConversationSelection.js'
import { extractMessageSelection } from './selection-source.js'
import { TimelineHumanMessage } from './TimelineHumanMessage.js'
import { StarterPromptList } from './StarterPromptList.js'
import { canCollapseForkContext, defaultForkContextCollapsed, isEntryInInheritedForkContext, parsePositiveEntryId, partitionForkTimelineItems } from './fork-context-model.js'
import type { OutlineAnchor } from './outline-model.js'
import { selectEmptyPinnedStarters, type PromptTemplateModelPreset } from './prompt-templates-model.js'
import { useTimelineEntryActions } from './timeline-actions.js'
import { selectModelTagTurnKeys } from './timeline-message-meta.js'
import { resolveContainmentClass, supportsTimelineContainment, timelineAnchorId, type ContainmentExclusions } from './timeline-containment-model.js'
import {
  buildAssistantModelBoundaries,
  collectToolCallsByName,
  isQueuedTimelineItem,
  lastEditableHumanInput,
  type EditRequestTarget,
  type ProcessShortcutCommand,
  type TimelineItem,
  type TurnFailureSegment,
} from './timeline-model.js'
import { findLatestProcessTurnKey } from './tool-execution-model.js'
import { useTimelineScroll, type TimelineOutlineScrollRequest } from './use-timeline-scroll.js'

interface BeforeCommitProps {
  conversationId: number
  detailEntries: ReadonlyArray<ConversationEntry>
  onBeforeEntriesCommit: (nextConversationId: number, nextEntries: ReadonlyArray<ConversationEntry>) => void
}
class TimelineBeforeCommitSnapshot extends Component<BeforeCommitProps> {
  override getSnapshotBeforeUpdate(prev: BeforeCommitProps): null {
    if (prev.conversationId !== this.props.conversationId || prev.detailEntries !== this.props.detailEntries) {
      this.props.onBeforeEntriesCommit(this.props.conversationId, this.props.detailEntries)
    }
    return null
  }
  override componentDidUpdate(): void {}
  override render(): ReactNode { return null }
}

export type OutlineScrollRequest = TimelineOutlineScrollRequest

export interface ConversationTimelineProps {
  conversation: ConversationSummary
  detailEntries: ReadonlyArray<ConversationEntry>
  live?: ConversationLive
  timelineItems: ReadonlyArray<TimelineItem>
  editingEntryId?: number | null
  sendingPending?: boolean
  readingActive?: boolean
  renderRelated?: (item?: TimelineItem) => ReactNode
  outlineOpen?: boolean
  outlineScrollRequest?: OutlineScrollRequest | null
  onActiveOutlineChange?: (anchor: OutlineAnchor | undefined) => void
  onRequestEdit: (target: EditRequestTarget) => void
  onRequestStarter?: (text: string, preset?: PromptTemplateModelPreset, options?: { autoSend?: boolean }) => void
  starters?: ProfileStarterPrompt[]
  forkedFrom?: ConversationForkSource
  forkContextCollapsed?: boolean
  onForkContextCollapsedChange?: (collapsed: boolean) => void
}

export function ConversationTimeline({
  conversation,
  detailEntries,
  live,
  timelineItems: items,
  editingEntryId = null,
  sendingPending = false,
  readingActive = false,
  renderRelated,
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
  const store = useHelmxExternalStore()
  const highlightedEntry = useHighlightedEntryForConversation(conversation.id)
  const conversationDetail = useConversationDetail(conversation.id)
  const historyError = useLoadError(`history:${conversation.id}`)
  const { loadEarlierEntries: fetchEarlierEntries, loadConversationDetail, loadConversationAroundEntry, loadNewerEntries, pushNotice } = useStoreActions()
  const { t } = useWebLocale()
  const entryActions = useTimelineEntryActions(conversation, onRequestEdit)
  const [jumpingLatest, setJumpingLatest] = useState(false)
  const [loadingNewer, setLoadingNewer] = useState(false)
  const [processToggle, setProcessToggle] = useState<{ turnKey: string; command: ProcessShortcutCommand } | null>(null)
  const [uncontrolledFork, setUncontrolledFork] = useState(() => ({ conversationId: conversation.id, collapsed: defaultForkContextCollapsed(conversation) }))
  const rootRef = useRef<HTMLDivElement | null>(null)
  const forkBoundaryRef = useRef<HTMLDivElement | null>(null)
  const pendingForkAnchorRef = useRef<{ conversationId: number; offsetTop: number } | null>(null)
  const processToggleSeqRef = useRef(0)

  useEffect(() => {
    setUncontrolledFork((p) => (p.conversationId === conversation.id ? p : { conversationId: conversation.id, collapsed: defaultForkContextCollapsed(conversation) }))
  }, [conversation.id])

  const setForkCollapsed = useCallback((next: boolean) => {
    if (onForkContextCollapsedChange) onForkContextCollapsedChange(next)
    else setUncontrolledFork({ conversationId: conversation.id, collapsed: next })
  }, [conversation.id, onForkContextCollapsedChange])

  // Deep paging may have trimmed the live end: the window is history, so live-tail affordances stay off until "Jump to latest".
  const tailTrimmed = isConversationTailTrimmed(conversationDetail)
  const shownLive = tailTrimmed ? undefined : live
  const isWorking = !tailTrimmed && conversation.status === 'working'
  const isCompacting = !tailTrimmed && conversation.contextUsage?.compacting === true
  const forkPartition = useMemo(() => partitionForkTimelineItems(items, forkedFrom ?? conversation.forkedFrom ?? conversationDetail?.forkedFrom), [items, forkedFrom, conversation.forkedFrom, conversationDetail?.forkedFrom])
  const effectiveForkCollapsed = forkContextCollapsed ?? (uncontrolledFork.conversationId === conversation.id ? uncontrolledFork.collapsed : defaultForkContextCollapsed(conversation))
  const hasForkBoundary = forkPartition.anchorEntryId !== undefined && forkPartition.inheritedItems.length > 0
  const canCollapseFork = canCollapseForkContext(forkPartition, { isWorking, sendingPending })
  const isForkFolded = canCollapseFork && effectiveForkCollapsed
  const visibleItems = isForkFolded ? forkPartition.branchItems : items

  const toolCalls = useMemo(() => collectToolCallsByName(items), [items])
  const [toolCallsStore] = useState(() => createTimelineToolCallsStore(toolCalls))
  useIsomorphicLayoutEffect(() => { toolCallsStore.update(toolCalls) }, [toolCallsStore, toolCalls])

  const displayModel = useModelDisplay()
  const modelBoundaries = useMemo(() => buildAssistantModelBoundaries(items, displayModel), [items, displayModel])
  const modelTagTurnKeys = useMemo(() => selectModelTagTurnKeys(items), [items])
  // Without the live end no rendered turn is the latest one, so latest-turn affordances (regenerate, retry) stay off.
  const { hasLiveTurn, queuedCount, lastAssistantKey, lastHumanKey, trailingAssistantKey } = useMemo(() => {
    const tail = items.findLast(item => !isQueuedTimelineItem(item))
    return {
      hasLiveTurn: items.some(item => item.kind === 'assistant' && item.live),
      queuedCount: items.reduce((count, item) => isQueuedTimelineItem(item) ? count + 1 : count, 0),
      lastAssistantKey: tailTrimmed ? undefined : items.findLast(item => item.kind === 'assistant')?.key,
      lastHumanKey: items.findLast(item => item.kind === 'human' && item.origin === 'human')?.key,
      trailingAssistantKey: !tailTrimmed && tail?.kind === 'assistant' ? tail.key : undefined,
    }
  }, [items, tailTrimmed])
  const latestProcessTurnKey = useMemo(() => findLatestProcessTurnKey(visibleItems), [visibleItems])

  const renderedTailFingerprint = useMemo(() => {
    const last = items.at(-1)
    return last?.kind === 'assistant'
      ? last.segments.map((s) => (s.kind === 'step-group' ? `g:${s.stepCount}:${s.active ? 1 : 0}` : s.kind === 'tool' ? `t:${s.tool.key}:${s.tool.status}` : s.kind === 'failure' ? `f:${s.key}:${s.attempts.length}` : `x:${s.text.length}`)).join(',')
      : ''
  }, [items])
  const contentFingerprint = `${conversation.status}:${isCompacting ? 1 : 0}:${shownLive?.updatedAt ?? 0}:${shownLive?.thinking?.length ?? 0}:${shownLive?.text.length ?? 0}:${shownLive?.queuedInputs?.map((q) => `${q.id}:${q.mode}`).join(',') ?? ''}`
  const detailsReady = conversationDetail !== undefined
  const anchorSignature = useMemo(() => visibleItems.map(timelineAnchorId).join('\n'), [visibleItems])
  const clearProcessToggle = useCallback(() => setProcessToggle(null), [])

  useEffect(() => {
    if (!isForkFolded || forkPartition.anchorEntryId === undefined) return
    const hlHit = highlightedEntry?.conversationId === conversation.id && isEntryInInheritedForkContext(highlightedEntry.entryId, forkPartition.anchorEntryId)
    const outHit = outlineScrollRequest != null && (isEntryInInheritedForkContext(parsePositiveEntryId(outlineScrollRequest.entryId), forkPartition.anchorEntryId) ||
      forkPartition.inheritedItems.some(item => timelineAnchorId(item) === outlineScrollRequest.entryId))
    if (hlHit || outHit) setForkCollapsed(false)
  }, [isForkFolded, forkPartition, highlightedEntry, conversation.id, outlineScrollRequest, setForkCollapsed])

  const scroll = useTimelineScroll({
    conversationId: conversation.id,
    detailEntries,
    visibleItems,
    detailsReady,
    isError: conversation.status === 'error',
    contentFingerprint,
    renderedTailFingerprint,
    lastHumanKey,
    anchorSignature,
    highlightedEntry,
    outlineScrollRequest,
    outlineOpen,
    onActiveOutlineChange,
    onConversationSwitch: clearProcessToggle,
    fetchEarlierEntries, readingActive, tailTrimmed, latestEntryId: conversation.lastEntryId, sendingPending,
    fetchAroundEntry: loadConversationAroundEntry,
    latestResetEntryId: conversationDetail?.latestResetEntryId,
    canSaveReadingPosition: () => store === null || store.getConversationDetail(conversation.id) !== undefined,
    onRestoreLatest: () => { if (tailTrimmed) void loadConversationDetail(conversation.id, true, { silent: true, latest: true }) },
    onRevealReadingEntry: (entryId) => {
      if (!isForkFolded || !isEntryInInheritedForkContext(entryId, forkPartition.anchorEntryId)) return false
      setForkCollapsed(false)
      return true
    },
  })

  const selection = useSelectionAsk({
    containerRef: scroll.scrollRef,
    enabled: readingActive,
    extract: (container, selected, range) => extractMessageSelection(container, selected, range, detailEntries),
  })
  useIsomorphicLayoutEffect(() => selection.clear(), [conversation.id, selection.clear])

  const paneId = useContext(PaneShortcutContext)
  useEffect(() => {
    const onShortcut = (ev: Event) => {
      const detail = (ev as CustomEvent<Partial<HelmxShortcutDetail> | undefined>).detail
      if (detail?.action !== 'toggle-process-groups') return
      const root = rootRef.current
      if (!root || root.closest('.conversation-drawer') !== null) return
      if (!matchesVisiblePaneShortcut(root, detail, 'primary', paneId)) return
      // Which log exists can change independently of the timeline model (approval or plugin activity).
      const shells = scroll.innerRef.current?.querySelectorAll<HTMLElement>('[data-process-toggle="shell"]')
      if (!shells?.length) return
      const shell = shells[shells.length - 1]!
      const turn = shell.closest<HTMLElement>('[data-turn-key]')
      const targetTurnKey = turn?.dataset.turnKey
      if (!targetTurnKey) return
      const groups = turn.querySelectorAll('[data-process-toggle="root"]')
      const anyOpen = shell.getAttribute('aria-expanded') !== 'false' && (groups?.length
        ? Array.from(groups).some((group) => group.getAttribute('aria-expanded') === 'true')
        : shell.getAttribute('aria-expanded') === 'true')
      if (!anyOpen) scroll.pauseFollowingForInspection()
      setProcessToggle({ turnKey: targetTurnKey, command: { open: !anyOpen, seq: ++processToggleSeqRef.current } })
    }
    window.addEventListener('helmx:shortcut', onShortcut)
    return () => window.removeEventListener('helmx:shortcut', onShortcut)
  }, [paneId, scroll.innerRef, scroll.pauseFollowingForInspection])

  const highlightClass = (anchorId: string, entryIds?: ReadonlyArray<number>): string => {
    const ids = entryIds?.length ? entryIds.map(String) : [anchorId]
    return (highlightedEntry?.conversationId === conversation.id && ids.includes(String(highlightedEntry.entryId))) || (scroll.localHighlightEntryId !== null && ids.includes(scroll.localHighlightEntryId))
      ? ' entry-highlighted'
      : ''
  }

  const containmentEnabled = useMemo(() => supportsTimelineContainment(), [])
  const releasedEntryIds = useMemo(() => {
    const ids = new Set<string>()
    if (highlightedEntry?.conversationId === conversation.id && highlightedEntry.entryId) ids.add(String(highlightedEntry.entryId))
    if (scroll.localHighlightEntryId) ids.add(scroll.localHighlightEntryId)
    if (scroll.restoringEntryId !== undefined) ids.add(String(scroll.restoringEntryId))
    if (outlineScrollRequest?.entryId) ids.add(outlineScrollRequest.entryId)
    if (editingEntryId !== null && editingEntryId > 0) ids.add(String(editingEntryId))
    return ids
  }, [highlightedEntry, conversation.id, scroll.localHighlightEntryId, scroll.restoringEntryId, outlineScrollRequest, editingEntryId])
  const cvExclusions = useMemo<ContainmentExclusions>(() => ({ releasedEntryIds, latestAssistantKey: lastAssistantKey, charsPerLine: scroll.charsPerLine }), [releasedEntryIds, lastAssistantKey, scroll.charsPerLine])

  const handleToggleForkContext = useCallback(() => {
    const scroller = scroll.scrollRef.current
    const boundary = forkBoundaryRef.current
    if (scroller && boundary) pendingForkAnchorRef.current = { conversationId: conversation.id, offsetTop: boundary.getBoundingClientRect().top - scroller.getBoundingClientRect().top }
    setForkCollapsed(!isForkFolded)
  }, [conversation.id, isForkFolded, scroll.scrollRef, setForkCollapsed])

  useIsomorphicLayoutEffect(() => {
    const pending = pendingForkAnchorRef.current
    pendingForkAnchorRef.current = null
    if (!pending || pending.conversationId !== conversation.id) return
    const scroller = scroll.scrollRef.current
    const boundary = forkBoundaryRef.current
    if (!scroller || !boundary) return
    const delta = boundary.getBoundingClientRect().top - scroller.getBoundingClientRect().top - pending.offsetTop
    if (Math.abs(delta) > 0.5) scroller.scrollTop = Math.max(0, scroller.scrollTop + delta)
  }, [conversation.id, isForkFolded, scroll.scrollRef])

  const latestRetryTarget = useMemo(
    () => (tailTrimmed ? undefined : lastEditableHumanInput(detailEntries, forkPartition.anchorEntryId !== undefined ? { afterEntryId: forkPartition.anchorEntryId } : undefined)),
    [tailTrimmed, detailEntries, forkPartition.anchorEntryId],
  )
  const regenerateLatestTurn = useCallback(() => (latestRetryTarget ? entryActions.regenerateTurn(latestRetryTarget) : Promise.resolve()), [entryActions.regenerateTurn, latestRetryTarget])

  const jumpToLatest = useCallback((): void => {
    if (jumpingLatest) return
    setJumpingLatest(true)
    scroll.scrollToBottomAndFollow()
    void loadConversationDetail(conversation.id, true, { silent: true, latest: true }).then(
      () => setJumpingLatest(false),
      (err: unknown) => {
        setJumpingLatest(false)
        pushNotice({ type: 'notification', level: 'error', title: t('conv.pane.actionFailedTitle', { title: t('conv.timeline.jumpToLatest') }), body: errorText(err), target: { kind: 'conversation', conversationId: conversation.id } })
      },
    )
  }, [conversation.id, jumpingLatest, loadConversationDetail, pushNotice, scroll.scrollToBottomAndFollow, t])

  const readNewer = async (): Promise<void> => {
    if (loadingNewer) return
    setLoadingNewer(true)
    try { await loadNewerEntries(conversation.id) } finally { setLoadingNewer(false) }
  }

  const loading = !detailsReady
  const restoring = scroll.restoringEntryId !== undefined && detailsReady
  const hasOlderCursor = Boolean(conversationDetail?.nextCursor)
  const showTopLoadOlder = hasOlderCursor && !isForkFolded
  const showEmptyState = !loading && !sendingPending && !isWorking && items.length === 0
  const visibleStarters = useMemo(() => selectEmptyPinnedStarters(starters), [starters])
  const startersVisible = visibleStarters.length > 0 && onRequestStarter !== undefined && showEmptyState && conversationDetail?.nextCursor === undefined && conversation.status !== 'blocked' && (live?.queuedInputs?.length ?? 0) === 0
  const showQueuedIdleNotice = !isWorking && conversation.status !== 'blocked' && conversation.status !== 'error' && !isCompacting && !sendingPending && queuedCount > 0

  const showActiveError = conversation.status === 'error' && !tailTrimmed
  const activeFailureTurn = showActiveError && conversation.failureTaskId !== undefined ? visibleItems.findLast((item) =>
    item.kind === 'assistant' && item.segments.some((s) => s.kind === 'failure' && s.attempts.at(-1)?.taskId === conversation.failureTaskId),
  ) : undefined
  const activeFailureSegment = activeFailureTurn?.kind === 'assistant' ? activeFailureTurn.segments.findLast((s): s is TurnFailureSegment =>
    s.kind === 'failure' && s.attempts.at(-1)?.taskId === conversation.failureTaskId,
  ) : undefined
  const errorNotice = showActiveError ? (
    <div ref={scroll.errorNoticeRef} className="timeline-error-notice-wrap">
      <TurnErrorNotice key={conversation.failureTaskId} failure={activeFailureSegment} conversation={conversation} editTarget={latestRetryTarget} onRequestEdit={onRequestEdit} onContinueTurn={entryActions.continueTurn} onClearTurnError={entryActions.clearTurnError} />
    </div>
  ) : undefined

  const renderItem = (item: TimelineItem): ReactNode => {
    const cvClass = resolveContainmentClass(item, cvExclusions, containmentEnabled)
    const joinCv = (base: string) => `${base}${cvClass ? ` ${cvClass}` : ''}`.trim()
    if (item.kind === 'human') {
      const hl = highlightClass(timelineAnchorId(item))
      const isEditing = editingEntryId !== null && item.queuedMode === undefined && item.entryId === editingEntryId
      return (
        <div key={item.key} tabIndex={-1} className={`timeline-human-wrap ${hl}${cvClass ? ` ${cvClass}` : ''}`} ref={scroll.highlightScrollRef} data-entry-id={timelineAnchorId(item)}>
          <TimelineHumanMessage item={item} conversation={conversation} isEditing={isEditing} isHighlighted={hl !== ''} onRequestEdit={onRequestEdit} onForkFromHere={entryActions.forkFromHere} onWithdrawQueuedEdit={entryActions.withdrawQueuedForEdit} onDiscardQueued={entryActions.discardQueued} onPromoteQueued={entryActions.promoteQueued} />
          {renderRelated?.(item)}
        </div>
      )
    }
    if (item.kind === 'divider') {
      return <div key={item.key} tabIndex={-1} className={joinCv(highlightClass(timelineAnchorId(item)))} ref={scroll.highlightScrollRef} data-entry-id={timelineAnchorId(item)}><ContextDivider item={item} conversationId={conversation.id} /></div>
    }
    if (item.kind === 'plugin-card') {
      const cardIds = item.entries && item.entries.length > 1 ? item.entries.map((e) => e.id) : undefined
      return (
        <div key={item.key} tabIndex={-1} className={joinCv(highlightClass(timelineAnchorId(item), cardIds))} ref={scroll.highlightScrollRef} data-entry-id={timelineAnchorId(item)} data-entry-ids={cardIds?.join(',')}>
          <PluginCard item={item} conversationId={conversation.id} conversation={conversation} onPromoteQueued={entryActions.promoteQueued} />
        </div>
      )
    }
    const anchorId = timelineAnchorId(item)
    const modelBoundary = modelBoundaries.get(item.key)
    return (
      <div
        key={item.key}
        tabIndex={-1}
        className={joinCv(highlightClass(anchorId, item.entryIds))}
        ref={scroll.highlightScrollRef}
        data-entry-id={anchorId}
        data-entry-ids={item.turnKey || item.entryIds.length > 1 ? item.entryIds.join(',') : undefined}
        data-turn-key={item.key}
        data-turn-live={item.live || undefined}
        data-turn-tail-id={item.entryIds.at(-1)}
        data-latest-process-turn={item.key === latestProcessTurnKey ? 'true' : undefined}
      >
        {modelBoundary ? <AssistantModelBoundary model={modelBoundary.model} label={modelBoundary.label} /> : null}
        <AssistantTurnView
          turn={item}
          activeFailure={activeFailureTurn === item && activeFailureSegment ? { key: activeFailureSegment.key, notice: errorNotice } : undefined}
          conversation={conversation}
          isLatestTurn={item.key === lastAssistantKey}
          isTrailingTurn={item.key === trailingAssistantKey}
          modelTagVisible={modelTagTurnKeys.has(item.key)}
          isLatestProcessTurn={item.key === latestProcessTurnKey}
          processShortcut={processToggle?.turnKey === item.key ? processToggle.command : undefined}
          onInspectTool={scroll.pauseFollowingForInspection}
          onForkFromHere={entryActions.forkFromHere}
          onRegenerate={item.key === lastAssistantKey && !isWorking && !sendingPending && latestRetryTarget ? regenerateLatestTurn : undefined}
        />
        {renderRelated?.(item)}
      </div>
    )
  }

  const hasScrollActivity = isWorking || hasLiveTurn || sendingPending || scroll.hasUnreadScrollUpdates

  return (
    <div ref={rootRef} className="timeline-container">
      <TimelineBeforeCommitSnapshot conversationId={conversation.id} detailEntries={detailEntries} onBeforeEntriesCommit={scroll.captureBeforeEntriesCommit} />
      <div ref={scroll.scrollRef} {...selection.containerProps} className="timeline-scroll" aria-busy={loading || restoring} data-restoring-position={restoring || undefined} tabIndex={0} role="region" aria-label={t('conv.timeline.regionLabel')}>
        {showTopLoadOlder || historyError || loading || showEmptyState || startersVisible ? (
          <div className="timeline-center-slot">
            {showTopLoadOlder ? <Button variant="ghost" size="sm" pending={scroll.loadingOlder} className="timeline-load-older-btn" onClick={scroll.loadEarlierEntries}>{t(scroll.loadingOlder ? 'conv.timeline.loadingHistory' : 'conv.timeline.loadEarlier')}</Button> : null}
            {historyError ? <p className="callout callout-error" role="alert">{historyError}</p> : null}
            {loading ? <LoadingState label={t('conv.timeline.loadingConversation')} iconSize={14} className="timeline-loading-state" /> : null}
            {showEmptyState ? <div className="timeline-empty-state"><HelmxIcon name="message-square" size={22} /><span>{t('conv.timeline.empty')}</span></div> : null}
            {startersVisible ? <StarterPromptList starters={visibleStarters} onSelect={(p, preset, opts) => onRequestStarter?.(p, preset, opts)} /> : null}
          </div>
        ) : null}
        <TimelineToolCallsContext.Provider value={toolCallsStore}>
          <div ref={scroll.innerRef} className="timeline-inner">
            {hasForkBoundary ? (
              <>
                {!isForkFolded ? forkPartition.inheritedItems.map(renderItem) : null}
                <ForkContextBoundary boundaryRef={forkBoundaryRef} inheritedCount={forkPartition.inheritedItems.length} hasOlderHistory={hasOlderCursor} collapsible={canCollapseFork} collapsed={isForkFolded} onToggle={handleToggleForkContext} />
                {forkPartition.branchItems.map(renderItem)}
              </>
            ) : items.map(renderItem)}
            {!tailTrimmed && renderRelated?.()}
            {(isWorking && !hasLiveTurn) || (!tailTrimmed && sendingPending && !isWorking) ? <TimelineLiveWaitingRow conversation={conversation} isWorking={isWorking} /> : null}
            {tailTrimmed ? (
              <div className="context-divider" data-timeline-newer-gap="true">
                <span className="context-divider-label">
                  <HelmxIcon name="arrow-down" size={11} />
                  <span>{t('conv.timeline.newerNotLoaded')}</span>
                </span>
                <Button variant="inline" size="xs" pending={loadingNewer} onClick={() => void readNewer()}>{t('conv.timeline.loadNewer')}</Button>
                <Button variant="inline" size="xs" pending={jumpingLatest} onClick={jumpToLatest}>{t('conv.timeline.jumpToLatest')}</Button>
              </div>
            ) : null}
            {activeFailureSegment === undefined ? errorNotice : null}
            {showQueuedIdleNotice ? <QueuedIdleNotice count={queuedCount} onContinueTurn={() => entryActions.continueTurn(t('conv.queued.continueFailedTitle'))} /> : null}
          </div>
        </TimelineToolCallsContext.Provider>
        <div ref={scroll.bottomRef} className="timeline-scroll-anchor" />
      </div>
      {readingActive && <ConversationSelectionBar conversationId={conversation.id} text={selection.text}
        entryId={selection.data?.entryId} isSplit={selection.data?.isSplit ?? false}
        anchorRect={selection.anchorRect} placement={selection.placement} clear={selection.clear} />}
      {restoring ? <LoadingState label={t('conv.timeline.loadingHistory')} iconSize={14} className="timeline-loading-state timeline-restore-indicator" /> : null}
      {!restoring && scroll.showScrollBottom ? (
        <button
          type="button"
          className={`timeline-scroll-bottom-btn${scroll.hasUnreadScrollUpdates ? ' has-unread' : ''}${hasScrollActivity ? ' timeline-scroll-bottom-btn--pill' : ''}`}
          aria-label={t(tailTrimmed ? 'conv.timeline.jumpToLatest' : 'conv.timeline.backToBottom')}
          title={t(tailTrimmed ? 'conv.timeline.jumpToLatest' : 'conv.timeline.backToBottom')}
          onClick={tailTrimmed ? jumpToLatest : scroll.scrollToBottomAndFollow}
        >
          {hasScrollActivity ? <span className="timeline-scroll-bottom-dot" aria-hidden="true" /> : null}
          <HelmxIcon name="arrow-down" size={hasScrollActivity ? 14 : 16} />
          {hasScrollActivity ? (
            <span className="timeline-scroll-bottom-label">
              {scroll.hasUnreadScrollUpdates ? (scroll.unreadMessageCount > 1 ? t('conv.timeline.newUpdatesCount', { count: scroll.unreadMessageCount }) : t('conv.timeline.newUpdates')) : t('status.generating')}
            </span>
          ) : null}
        </button>
      ) : null}
    </div>
  )
}
