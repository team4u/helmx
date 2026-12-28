import { isQuiet } from '../lib/quiet-turn.js'
import { Component, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { ASSISTANT_TURN_FOOTER_SLOT, type AssistantTurnFooterSlotProps, type ConversationEntry, type ConversationLive, type ConversationSummary, type ProfileStarterPrompt } from '@helmx/protocol/browser'
import { Button, HelmxIcon, isVisibleForInteraction, LoadingState, TimelineDetailGroup, useIsomorphicLayoutEffect, useSelectionAsk } from '@helmx/ui'
import { createTimelineToolCallsStore, PluginSlot, TimelineToolCallsContext } from '@helmx/plugin-client'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { matchesVisiblePaneShortcut, PaneShortcutContext } from '../lib/pane-shortcuts.js'
import type { HelmxShortcutDetail } from '../shell/shortcuts-model.js'
import { useConversationDetail, useHelmxExternalStore, useHighlightedEntryForConversation, useLoadError } from '../lib/store-context.js'
import { AssistantModelBoundary, AssistantTurnView } from './AssistantTurn.js'
import type { ComposerDraftTarget } from './Composer.js'
import type { TimelineView } from './use-timeline-view.js'
import { ContextDivider, ForkContextBoundary, PluginCard, QueuedIdleNotice, TimelineLiveWaitingRow, TurnErrorNotice } from './TimelineAuxRows.js'
import { ConversationSelectionBar } from './ConversationSelection.js'
import { extractMessageSelection } from './selection-source.js'
import { TimelineHumanMessage } from './TimelineHumanMessage.js'
import { TimelineIncomingMessage } from './TimelineIncomingMessage.js'
import { StarterPromptList } from './StarterPromptList.js'
import type { OutlineAnchor } from './outline-model.js'
import { selectEmptyPinnedStarters, type PromptTemplateModelPreset } from './prompt-templates-model.js'
import { useTimelineEntryActions } from './timeline-actions.js'
import { entryEnd } from './entry-window-model.js'
import { isEntryInInheritedForkContext } from './fork-context-model.js'
import { containsProcessEntry, timelineAnchorId, timelineEntryIds } from './timeline-entries.js'
import { resolveContainmentClass, supportsTimelineContainment, type ContainmentExclusions } from './timeline-containment-model.js'
import { collectToolCallsByName } from './timeline-plugins.js'
import { isSteeredInput, lastEditableHumanInput, type EditRequestTarget } from './timeline-input.js'
import type { TimelineItem } from './timeline-model.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import { selectAskDockPendingAsks, useAskDockPendingKey } from './ask-dock-model.js'
import { useTimelineScroll, type TimelineOutlineScrollRequest } from './use-timeline-scroll.js'

interface BeforeCommitProps {
  conversationId: number
  detailEntries: ReadonlyArray<ConversationEntry>
  onBeforeEntriesCommit: (previousEntries: ReadonlyArray<ConversationEntry>) => void
}
class TimelineBeforeCommitSnapshot extends Component<BeforeCommitProps> {
  override getSnapshotBeforeUpdate(prev: BeforeCommitProps): null {
    if (prev.conversationId === this.props.conversationId && prev.detailEntries !== this.props.detailEntries) {
      this.props.onBeforeEntriesCommit(prev.detailEntries)
    }
    return null
  }
  override componentDidUpdate(): void {}
  override render(): ReactNode { return null }
}

function usePaneInteractionVisibility(ref: RefObject<HTMLDivElement | null>, enabled: boolean): boolean {
  const [visible, setVisible] = useState(false)
  useIsomorphicLayoutEffect(() => {
    const element = ref.current
    if (!enabled || !element) { setVisible(false); return }
    const refresh = () => setVisible(isVisibleForInteraction(element))
    const observer = new MutationObserver(refresh)
    // The shell can make an otherwise staged pane inert when another surface takes over.
    for (let current: HTMLElement | null = element; current; current = current.parentElement) {
      observer.observe(current, { attributes: true, attributeFilter: ['inert', 'aria-hidden', 'hidden'] })
    }
    refresh()
    return () => observer.disconnect()
  }, [ref, enabled])
  return enabled && visible
}

export type OutlineScrollRequest = TimelineOutlineScrollRequest

export interface ConversationTimelineProps {
  conversation: ConversationSummary
  detailEntries: ReadonlyArray<ConversationEntry>
  live?: ConversationLive
  view: TimelineView
  draftTarget?: ComposerDraftTarget | null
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
}

export function ConversationTimeline({
  conversation,
  detailEntries,
  live,
  view,
  draftTarget,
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
}: ConversationTimelineProps) {
  const externalStore = useHelmxExternalStore()
  const pendingAsks = useAskDockPendingKey(conversation.id)
  const highlightedEntry = useHighlightedEntryForConversation(conversation.id)
  const conversationDetail = useConversationDetail(conversation.id)
  const historyError = useLoadError(`history:${conversation.id}`)
  const { t } = useWebLocale()
  const entryActions = useTimelineEntryActions(conversation, onRequestEdit)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const {
    items, tailTrimmed, forkPartition, isForkFolded, canCollapseFork,
    lastAssistantKey, latestProcessTurnKey, hasLiveTurn, queuedCount, activeFailure: activeFailureSegment,
  } = view
  const isWorking = !tailTrimmed && conversation.status === 'working'
  const isCompacting = !tailTrimmed && conversation.contextUsage?.compacting === true
  const hasForkBoundary = forkPartition.anchorEntryId !== undefined && forkPartition.inheritedItems.length > 0

  const toolCalls = useMemo(() => collectToolCallsByName(items), [items])
  const [toolCallsStore] = useState(() => createTimelineToolCallsStore(toolCalls))
  useIsomorphicLayoutEffect(() => { toolCallsStore.update(toolCalls) }, [toolCallsStore, toolCalls])

  const detailsReady = conversationDetail !== undefined
  const showTopLoadOlder = Boolean(conversationDetail?.nextCursor) && !isForkFolded
  const scroll = useTimelineScroll({
    hasOlder: showTopLoadOlder, historyError,
    conversation, detailEntries, view, live, detailsReady, latestResetEntryId: conversationDetail?.latestResetEntryId,
    highlightedEntry, outlineScrollRequest, outlineOpen, onActiveOutlineChange, readingActive, sendingPending,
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
      const toggles = scroll.innerRef.current?.querySelectorAll<HTMLButtonElement>('[data-process-toggle="shell"]')
      if (toggles?.length) toggles[toggles.length - 1]!.click()
    }
    window.addEventListener('helmx:shortcut', onShortcut)
    return () => window.removeEventListener('helmx:shortcut', onShortcut)
  }, [paneId, scroll.innerRef])

  const containmentEnabled = useMemo(() => supportsTimelineContainment(), [])
  const releasedEntryIds = useMemo(() => {
    const ids = new Set<string>()
    if (highlightedEntry?.conversationId === conversation.id && highlightedEntry.entryId) ids.add(String(highlightedEntry.entryId))
    if (scroll.highlightEntryId) ids.add(scroll.highlightEntryId)
    if (scroll.restoringEntryId !== undefined) ids.add(String(scroll.restoringEntryId))
    if (outlineScrollRequest?.entryId) ids.add(outlineScrollRequest.entryId)
    if (editingEntryId !== null && editingEntryId > 0) ids.add(String(editingEntryId))
    return ids
  }, [highlightedEntry, conversation.id, scroll.highlightEntryId, scroll.restoringEntryId, outlineScrollRequest, editingEntryId])
  const cvExclusions: ContainmentExclusions = {
    releasedEntryIds, latestAssistantKey: lastAssistantKey, charsPerLine: scroll.charsPerLine, presentationFor: view.presentationFor,
  }

  const loading = !detailsReady
  const restoring = scroll.restoringEntryId !== undefined && detailsReady
  const hasOlderCursor = Boolean(conversationDetail?.nextCursor)
  const showEmptyState = !loading && !sendingPending && !isWorking && items.length === 0
  const visibleStarters = useMemo(() => selectEmptyPinnedStarters(starters), [starters])
  const startersVisible = visibleStarters.length > 0 && onRequestStarter !== undefined && showEmptyState && conversationDetail?.nextCursor === undefined && conversation.status !== 'blocked' && (live?.queuedInputs?.length ?? 0) === 0
  const showQueuedIdleNotice = !isWorking && conversation.status !== 'blocked' && conversation.status !== 'error' && !isCompacting && !sendingPending && queuedCount > 0

  const latestDialogueItem = !tailTrimmed && view.visibleItems.findLast(item => {
    if (item.kind === 'plugin-card') return false
    if (item.kind !== 'human' || item.entryId === undefined) return true
    const entry = detailEntries.findLast(entry => entry.id === item.entryId)
    return entry === undefined || !isSteeredInput(entry)
  })
  const latestTurn = latestDialogueItem && latestDialogueItem.kind === 'assistant' && !latestDialogueItem.live &&
    !latestDialogueItem.endedWithFailure && !latestDialogueItem.replySource ? latestDialogueItem : undefined
  const latestAnswer = latestTurn && view.presentationFor(latestTurn)
  const footerEntryId = latestAnswer?.answerState === 'complete' ? latestAnswer.lastText?.entryId : undefined
  const queued = queuedCount > 0 || (live?.queuedInputs?.length ?? 0) > 0
  const lastEntryId = conversation.lastEntryId
  const tailEntry = detailEntries.at(-1)
  const hasLatestEntries = !lastEntryId || (tailEntry !== undefined && entryEnd(tailEntry) >= lastEntryId)
  const afterEntryId = Math.max(forkPartition.anchorEntryId ?? 0, conversationDetail?.latestResetEntryId ?? 0)
  const showActiveError = conversation.status === 'error' && !tailTrimmed
  const failureEntryId = activeFailureSegment?.attempts.at(-1)?.entryId
  const canEditFailedInput = showActiveError && hasLatestEntries && !queued && !isQuiet(conversation) &&
    (conversation.failureTaskId === undefined || failureEntryId !== undefined)
  const failedEditTarget = useMemo(() => canEditFailedInput
    ? lastEditableHumanInput(detailEntries, { afterEntryId, responseEntryId: failureEntryId }) : undefined,
  [canEditFailedInput, detailEntries, afterEntryId, failureEntryId])
  const expectedStateSeq = conversation.stateChangeSeq
  const errorNotice = showActiveError ? (
    <div ref={scroll.errorNoticeRef} className="timeline-error-notice-wrap">
      <TurnErrorNotice key={conversation.failureTaskId} failure={activeFailureSegment} conversation={conversation} editTarget={failedEditTarget && { ...failedEditTarget, expectedStateSeq }} onRequestEdit={onRequestEdit} onContinueTurn={entryActions.continueTurn} onClearTurnError={entryActions.clearTurnError} />
    </div>
  ) : undefined

  const responseEntryId = latestAnswer?.answerState === 'complete' ? footerEntryId ?? latestTurn?.entryIds.at(-1) : undefined
  const idleWithNoPendingInput = !queued && !isCompacting && !sendingPending && !pendingAsks && conversation.pendingAskCount === 0 &&
    (conversation.status === 'done' || conversation.status === 'idle')
  const canRegenerate = hasLatestEntries && idleWithNoPendingInput && !isQuiet(conversation)
  const regenerateTarget = useMemo(() => canRegenerate && responseEntryId !== undefined
    ? lastEditableHumanInput(detailEntries, { afterEntryId, responseEntryId }) : undefined,
  [canRegenerate, detailEntries, afterEntryId, responseEntryId])
  const regenerateLatestTurn = useCallback(() => regenerateTarget ? entryActions.regenerateTurn({ ...regenerateTarget, expectedStateSeq }) : Promise.resolve(),
  [entryActions.regenerateTurn, regenerateTarget, expectedStateSeq])
  const { id: conversationId, completionSeq } = conversation
  const answerKey = useMemo(() => ({ conversationId, completionSeq }), [conversationId, completionSeq])
  const visible = usePaneInteractionVisibility(rootRef, readingActive && footerEntryId !== undefined)
  const footerActive = visible && idleWithNoPendingInput
  const insertDraft = useStableCallback((source: object, entryId: number, text: string): boolean => {
    if (!footerActive || source !== answerKey || entryId !== footerEntryId || !isVisibleForInteraction(rootRef.current)) return false
    const current = externalStore?.getConversationSummary(conversationId) ?? externalStore?.getConversationDetail(conversationId)
    const state = externalStore?.getLiveState()
    const read = (id: number) => externalStore?.requestActions.conversationSummaries.getConversationSummaryState(id)?.summary ?? externalStore?.getConversationSummary(id)
    if (!state || !current || current.completionSeq !== completionSeq || current.lastEntryId !== lastEntryId ||
      (current.status !== 'done' && current.status !== 'idle') || current.pendingAskCount > 0 || current.contextUsage?.compacting ||
      selectAskDockPendingAsks(state.pendingAsks, read, conversationId).length > 0 ||
      (state.conversationLives[conversationId]?.queuedInputs?.length ?? 0) > 0) return false
    return draftTarget?.insert(text) === true
  })

  const renderItem = (item: TimelineItem): ReactNode => {
    const anchorId = timelineAnchorId(item)
    const ids = timelineEntryIds(item)
    const highlighted = anchorId === scroll.highlightEntryId
    const origin = item.kind === 'human' || item.kind === 'plugin-card' ? item.origin : undefined
    const incoming = origin === 'agent' || origin === 'trigger'
    const wrapper = {
      tabIndex: -1, 'data-entry-id': anchorId,
      'data-entry-ids': (item.kind === 'assistant' && item.turnKey) || ids.length > 1 ? ids.join(',') : undefined,
      className: [incoming ? 'timeline-incoming' : item.kind === 'human' && 'timeline-human-wrap', highlighted && 'entry-highlighted',
        resolveContainmentClass(item, cvExclusions, containmentEnabled)].filter(Boolean).join(' '),
    }
    if ((item.kind === 'human' || item.kind === 'plugin-card') && incoming) return (
      <div key={item.key} {...wrapper} data-origin={origin}>
        <TimelineIncomingMessage item={item} origin={origin} conversation={conversation} actions={entryActions} />
        {renderRelated?.(item)}
      </div>
    )
    if (item.kind === 'human') {
      const isEditing = editingEntryId !== null && item.queuedMode === undefined && item.entryId === editingEntryId
      return (
        <div key={item.key} {...wrapper} data-origin={item.fallback ? undefined : item.origin}>
          <TimelineHumanMessage item={item} conversation={conversation} isEditing={isEditing} isHighlighted={highlighted} inherited={isEntryInInheritedForkContext(item.entryId, forkPartition.anchorEntryId)} onRequestEdit={onRequestEdit} onForkFromHere={entryActions.forkFromHere} onWithdrawQueuedEdit={entryActions.withdrawQueuedForEdit} onDiscardQueued={entryActions.discardQueued} onPromoteQueued={entryActions.promoteQueued} />
          {renderRelated?.(item)}
        </div>
      )
    }
    if (item.kind === 'divider') return <div key={item.key} {...wrapper}><ContextDivider item={item} conversationId={conversation.id} /></div>
    if (item.kind === 'plugin-card') return (
      <div key={item.key} {...wrapper}>
        <PluginCard item={item} conversationId={conversation.id} conversation={conversation} actions={entryActions} />
          {renderRelated?.(item)}
      </div>
    )
    const modelBoundary = view.modelLabels.boundaries.get(item.key)
    const presentation = view.presentationFor(item)
    const entryId = item === latestTurn ? footerEntryId : undefined
    const target = highlighted ? scroll.processEntryId : undefined
    // A single SDK record can carry both the final answer and a hidden thought.
    const processEntryId = target && containsProcessEntry(item, target) && !presentation.answer.some(block =>
      block.kind === 'text' ? block.entryId === target : block.kind === 'tool' &&
        (block.tool.inputEntryId === target || block.tool.resultEntryId === target)) ? target : undefined
    return (
      <div
        key={item.key === view.initialLiveTurn ? 'initial-live' : item.key}
        {...wrapper}
        data-turn-key={item.key}
        data-turn-live={item.live || undefined}
        data-turn-tail-id={item.entryIds.at(-1)}
        data-latest-process-turn={item.key === latestProcessTurnKey ? 'true' : undefined}
      >
        {modelBoundary ? <AssistantModelBoundary model={modelBoundary.model} label={modelBoundary.label} /> : null}
        <AssistantTurnView
          turn={item} presentation={presentation}
          processEntryId={highlighted ? scroll.explicitProcessEntryId ?? processEntryId : undefined}
          activeFailure={activeFailureSegment && item === view.failureTurn ? { key: activeFailureSegment.key, notice: errorNotice } : undefined}
          conversation={conversation}
          isLatestTurn={item.key === lastAssistantKey}
          modelTagVisible={view.modelLabels.tags.has(item.key)}
          isLatestProcessTurn={item.key === latestProcessTurnKey}
          onInspectTool={scroll.pauseFollowingForInspection}
          onForkFromHere={entryActions.forkFromHere}
          onRegenerate={item === latestTurn && regenerateTarget ? regenerateLatestTurn : undefined}
        />
        {renderRelated?.(item)}
        {entryId !== undefined && draftTarget && (
          <PluginSlot key={`${entryId}:${conversation.completionSeq}`} ownerPluginId="builtin:conversation" name={ASSISTANT_TURN_FOOTER_SLOT}
            conversationId={conversation.id} quiet slotProps={{
              answerKey, conversation, entryId, active: footerActive, draftAvailable: draftTarget.available,
              hasAnswerActions: presentation.answer.some(block => block.kind === 'tool' &&
                (block.placement === 'decision' || block.placement === 'after-answer' || block.placement === 'answer')),
              insertDraft: (text: string) => insertDraft(answerKey, entryId, text),
            } satisfies AssistantTurnFooterSlotProps} />
        )}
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
            {showTopLoadOlder ? <Button variant="ghost" size="sm" pending={scroll.loading === 'older'} className="timeline-load-older-btn" onClick={() => scroll.pageHistory('older')}>{t(scroll.loading === 'older' ? 'conv.timeline.loadingHistory' : 'conv.timeline.loadEarlier')}</Button> : null}
            {historyError ? <p className="callout callout-error" role="alert">{historyError}</p> : null}
            {loading ? <LoadingState label={t('conv.timeline.loadingConversation')} iconSize={14} className="timeline-loading-state" /> : null}
            {showEmptyState ? <div className="timeline-empty-state"><HelmxIcon name="message-square" size={22} /><span>{t('conv.timeline.empty')}</span></div> : null}
            {startersVisible ? <StarterPromptList starters={visibleStarters} onSelect={(p, preset, opts) => onRequestStarter?.(p, preset, opts)} /> : null}
          </div>
        ) : null}
        <TimelineToolCallsContext.Provider value={toolCallsStore}>
          <TimelineDetailGroup key={conversation.id} previousLabel={t('conv.timeline.previousRecord')} nextLabel={t('conv.timeline.nextRecord')} onInspect={scroll.pauseFollowingForInspection}>
            <div ref={scroll.innerRef} className="timeline-inner">
              {hasForkBoundary ? (
                <>
                  {!isForkFolded ? forkPartition.inheritedItems.map(renderItem) : null}
                  <ForkContextBoundary boundaryRef={scroll.forkBoundaryRef} inheritedCount={forkPartition.inheritedItems.length} hasOlderHistory={hasOlderCursor} collapsible={canCollapseFork} collapsed={isForkFolded} onToggle={scroll.toggleForkContext} />
                  {forkPartition.branchItems.map(renderItem)}
                </>
              ) : items.map(renderItem)}
              {!tailTrimmed && renderRelated?.()}
              {(isWorking && !isQuiet(conversation) && !hasLiveTurn) || (!tailTrimmed && sendingPending && !isWorking) ? <TimelineLiveWaitingRow conversation={conversation} isWorking={isWorking} /> : null}
              {tailTrimmed ? (
                <div className="context-divider" data-timeline-newer-gap="true">
                  <span className="context-divider-label">
                    <HelmxIcon name="arrow-down" size={11} />
                    <span>{t('conv.timeline.newerNotLoaded')}</span>
                  </span>
                  <Button variant="inline" size="xs" pending={scroll.loading === 'newer'} onClick={() => scroll.pageHistory('newer')}>{t('conv.timeline.loadNewer')}</Button>
                  <Button variant="inline" size="xs" pending={scroll.loading === 'latest'} onClick={scroll.followLatest}>{t('conv.timeline.jumpToLatest')}</Button>
                </div>
              ) : null}
              {activeFailureSegment === undefined ? errorNotice : null}
              {showQueuedIdleNotice ? <QueuedIdleNotice count={queuedCount} onContinueTurn={() => entryActions.continueTurn(t('conv.queued.continueFailedTitle'))} /> : null}
            </div>
          </TimelineDetailGroup>
        </TimelineToolCallsContext.Provider>
        <div className="timeline-scroll-anchor" />
      </div>
      {readingActive && <ConversationSelectionBar conversationId={conversation.id} text={selection.text}
        author={selection.data?.author} entryId={selection.data?.entryId} isSplit={selection.data?.isSplit ?? false}
        anchorRect={selection.anchorRect} placement={selection.placement} clear={selection.clear} />}
      {restoring ? <LoadingState label={t('conv.timeline.loadingHistory')} iconSize={14} className="timeline-loading-state timeline-restore-indicator" /> : null}
      {!restoring && scroll.showScrollBottom ? (
        <button
          type="button"
          className={`timeline-scroll-bottom-btn${scroll.hasUnreadScrollUpdates ? ' has-unread' : ''}${hasScrollActivity ? ' timeline-scroll-bottom-btn--pill' : ''}`}
          aria-label={t(tailTrimmed ? 'conv.timeline.jumpToLatest' : 'conv.timeline.backToBottom')}
          title={t(tailTrimmed ? 'conv.timeline.jumpToLatest' : 'conv.timeline.backToBottom')}
          onClick={scroll.followLatest}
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
