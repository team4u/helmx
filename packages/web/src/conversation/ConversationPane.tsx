/** Conversation pane: top bar (title / actions), timeline + outline, Composer (with AskDock), and confirm dialogs. */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { PluginSlot } from '@helmx/plugin-client'
import { CONVERSATION_HEADER_SLOT, CONVERSATION_THREADS_SLOT, type ConversationHeaderSlotProps, type ConversationThreadsSlotProps } from '@helmx/protocol/browser'
import { useConversationMenuItems } from '../ui/use-conversation-menu-items.js'
import { AssistantHeader } from '../assistant/AssistantHome.js'
import { AssistantActivity, ChangesButton } from '../assistant/AssistantActivity.js'
import { ConversationAttentionHost } from '../overview/ConversationAttentionHost.js'
import { useThreadView } from './conversation-pane/thread-view.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { Callout, KeepAliveBoundary, SegmentedControl, useScreenTopbarNavigation, useWindowHeader } from '@helmx/ui'
import {
  useConversationDetail, useConversationSummary, useHelmxExternalStore, useHelmxSelector, useLoadError,
  useFocusMode, useProfilesSlice, useRightOpen, useRightStage, useStoreActions,
} from '../lib/store-context.js'
import { activeRightStageFrame, findRightWorkbenchReturnKey } from '../lib/right-stage-model.js'
import { SPLIT_NARROW_MAX_WIDTH } from '../lib/types.js'
import { useMaxWidthMediaQuery } from '../lib/use-media-query.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import { startNewTopic } from '../shell/contextual-new-topic.js'
import { isConversationArchivable } from '../shell/sidebar-model.js'
import { conversationDraftProviders } from './agent-standby/conversation-draft-scope.js'
import { isConversationArchived } from './archive-model.js'
import { Composer } from './Composer.js'
import type { ComposerPrefill } from './composer-send.js'
import { setRecoverableDraft } from './conversation-stores.js'
import { attachmentsOfEditTarget, referencesOfEditTarget, sendingPendingVisible } from './composer-model.js'
import { ConversationConfirmDialogs, type ConversationConfirmAction } from './conversation-pane/ConversationConfirmDialogs.js'
import { ConversationPaneActions } from './conversation-pane/ConversationPaneActions.js'
import { ConversationPaneError, ConversationPaneLoading } from './conversation-pane/ConversationPaneStates.js'
import { ConversationTitleGroup } from './conversation-pane/ConversationTitleGroup.js'
import { useConversationPaneActions, useConversationPaneOutline, useConversationPaneTimeline } from './conversation-pane/pane-hooks.js'
import { ConversationTimeline } from './ConversationTimeline.js'
import { ConversationVisibilityContext } from './conversation-visibility-context.js'
import { canCollapseForkContext, defaultForkContextCollapsed, partitionForkTimelineItems } from './fork-context-model.js'
import { selectEmptyPinnedStarters, type PromptTemplateModelPreset } from './prompt-templates-model.js'
import type { EditRequestTarget } from './timeline-model.js'
import { useWorkbenchTabs } from './workbench-hooks.js'

export interface ConversationPaneProps {
  conversationId: number
  isSplit?: boolean
  onOpenPaneWorkbench?: () => void
  staged?: boolean
  initialEntryId?: number
  assistantHome?: boolean
}

export function ConversationPane({ conversationId, initialEntryId, isSplit, onOpenPaneWorkbench, staged = true, assistantHome = false }: ConversationPaneProps) {
  const visibility = useMemo(() => ({ conversationId, staged }), [conversationId, staged])
  const detail = useConversationDetail(conversationId)
  const summary = useConversationSummary(conversationId)
  const parentConversationId = summary?.parentConversationId ?? detail?.parentConversationId
  const parentSummary = useConversationSummary(parentConversationId)
  const forkedFrom = summary?.forkedFrom ?? detail?.forkedFrom
  const forkSourceSummary = useConversationSummary(forkedFrom?.conversationId)
  const detailError = useLoadError(`conversation:${conversationId}`)
  const rightOpen = useRightOpen()
  const rightStage = useRightStage()
  const primaryConversationId = useHelmxSelector((s) => s.nav.primaryTarget.kind === 'conversation' ? s.nav.primaryTarget.conversationId : undefined)
  const mobile = useMaxWidthMediaQuery(SPLIT_NARROW_MAX_WIDTH)
  const focusMode = useFocusMode()
  const { profiles } = useProfilesSlice()
  const { loadConversationDetail, loadConversationAroundEntry, openTarget, openRightWorkbench, activateRightTab, collapseRightStage, expandRightStage } = useStoreActions()
  const externalStore = useHelmxExternalStore()
  const { t } = useWebLocale()
  const hostNavigation = useScreenTopbarNavigation()

  const conversation = summary ?? detail
  const threads = useThreadView(conversation, staged && !assistantHome, !!isSplit)
  const showMap = threads.view === 'map'
  const isWorking = conversation?.status === 'working'
  const isCompacting = conversation?.contextUsage?.compacting === true
  const { detailEntries, hasEarlierHistory, tailTrimmed, timelineItems, live } = useConversationPaneTimeline(conversationId, detail, staged, isWorking, isCompacting)

  const [renaming, setRenaming] = useState(false)
  const [titleDraft, setTitleDraft] = useState('')
  const [moreOpen, setMoreOpen] = useState(false)
  const { menuGroups, registerMenuItems } = useConversationMenuItems()
  const titlePrefix = useMemo(() => conversation && staged && !renaming ? (
    <PluginSlot key={conversation.id} ownerPluginId="builtin:conversation" name={CONVERSATION_HEADER_SLOT}
      className="conversation-header-slot" conversationId={conversation.id}
      slotProps={{ conversation, isSplit: !!isSplit, mobile, menuOpen: moreOpen, registerMenuItems } satisfies ConversationHeaderSlotProps} />
  ) : null, [conversation, staged, renaming, isSplit, mobile, moreOpen, registerMenuItems])
  const [prefill, setPrefill] = useState<ComposerPrefill | null>(null)
  const [editingEntryId, setEditingEntryId] = useState<number | null>(null)
  const [sendingInFlight, setSendingInFlight] = useState(false)
  const [confirmAction, setConfirmAction] = useState<ConversationConfirmAction | null>(null)
  const [forkCollapseState, setForkCollapseState] = useState<{ conversationId: number; collapsed: boolean } | null>(() =>
    conversation !== undefined ? { conversationId, collapsed: defaultForkContextCollapsed(conversation) } : null,
  )
  const prefillTickRef = useRef(0)
  const prevConvIdRef = useRef(conversationId)

  useEffect(() => {
    if (conversation === undefined) return
    setForkCollapseState((prev) => prev !== null && prev.conversationId === conversationId ? prev : { conversationId, collapsed: defaultForkContextCollapsed(conversation) })
  }, [conversationId, conversation])

  const effectiveForkCollapsed = forkCollapseState !== null && forkCollapseState.conversationId === conversationId ? forkCollapseState.collapsed : defaultForkContextCollapsed(conversation)
  const handleForkCollapsedChange = useCallback((collapsed: boolean): void => setForkCollapseState({ conversationId, collapsed }), [conversationId])

  const sendingPending = conversation !== undefined ? sendingPendingVisible(sendingInFlight, conversation.status) : false
  // A trimmed live end is history: an in-flight send belongs to the unloaded side and reappears on "Jump to latest".
  const visibleSendingPending = tailTrimmed ? false : sendingPending
  const forkPartition = useMemo(() => partitionForkTimelineItems(timelineItems, forkedFrom), [timelineItems, forkedFrom])
  const isForkFolded = canCollapseForkContext(forkPartition, { isWorking, sendingPending }) && effectiveForkCollapsed
  const outlineTimelineItems = isForkFolded ? forkPartition.branchItems : timelineItems
  const outline = useConversationPaneOutline(conversationId, outlineTimelineItems, isForkFolded ? false : hasEarlierHistory, conversation?.status)
  const actions = useConversationPaneActions(conversationId, conversation)
  const ready = detail !== undefined
  const [entryError, setEntryError] = useState<'missing' | 'unavailable'>()
  useEffect(() => {
    if (!initialEntryId || !ready || !externalStore) return
    setEntryError(undefined)
    const move = () => outline.onSelectTarget({ entryId: String(initialEntryId) })
    if (externalStore.getConversationDetail(conversationId)?.entries.some(e => e.id === initialEntryId)) return move()
    const controller = new AbortController()
    void loadConversationAroundEntry(conversationId, initialEntryId, { signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return
      if (result === 'ready') move()
      else setEntryError(result)
    })
    return () => controller.abort()
  }, [conversationId, initialEntryId, ready, externalStore, outline.onSelectTarget, loadConversationAroundEntry])

  useEffect(() => { if (detail === undefined) void loadConversationDetail(conversationId, true) }, [conversationId, detail, loadConversationDetail])
  useEffect(() => {
    if (prevConvIdRef.current === conversationId) return
    prevConvIdRef.current = conversationId
    setMoreOpen(false); outline.close(); setPrefill(null); setEditingEntryId(null)
  }, [conversationId])
  useEffect(() => {
    if (staged) return
    setMoreOpen(false); outline.onOpenChange(false); setConfirmAction(null); setRenaming(false)
  }, [staged])

  const requestEdit = useCallback((target: EditRequestTarget): void => {
    if (target.withdrawn) {
      setRecoverableDraft({
        conversationId, text: target.text, entryId: target.entryId,
        attachments: attachmentsOfEditTarget(target), references: referencesOfEditTarget(target), kind: 'withdrawn',
      })
      return
    }
    if (target.text.trim() === '' && target.entryId === undefined && !(target.attachments?.length) && !(target.references?.length)) {
      setPrefill(null); return
    }
    setPrefill({ ...target, tick: ++prefillTickRef.current })
  }, [conversationId])

  const requestStarter = useCallback((text: string, preset?: PromptTemplateModelPreset, options?: { autoSend?: boolean }): void => {
    setPrefill({
      text, tick: ++prefillTickRef.current, onlyIfEmpty: true, activateTemplate: true,
      ...(options?.autoSend === true ? { autoSend: true } : {}),
      ...(preset?.model !== undefined ? { model: preset.model } : {}),
      ...(preset?.thinkingLevel !== undefined ? { thinkingLevel: preset.thinkingLevel } : {}),
      ...(preset?.modelScope !== undefined ? { modelScope: preset.modelScope } : {}),
    })
  }, [])

  // Prefetch so the menu and /new normally keep the user gesture for mobile focus.
  const sidebarItems = useHelmxSelector((s) => s.groupedUi.sidebarItems)
  useEffect(() => {
    if (!staged || !externalStore) return
    for (const { pluginId, doc } of conversationDraftProviders(externalStore)) {
      void externalStore.actions.ensurePluginDoc(pluginId, doc)
    }
  }, [externalStore, sidebarItems, staged])

  const startNewThread = useStableCallback(() => startNewTopic(externalStore, {
    source: { kind: 'conversation', conversationId }, panel: isSplit ? 'split' : 'primary',
  }))

  const headerRef = useWindowHeader<HTMLElement>()
  const workbenchTabs = useWorkbenchTabs(conversationId, conversation)

  if (detailError) return <ConversationPaneError conversationId={conversationId} detailError={detailError} onRetry={() => loadConversationDetail(conversationId, true)} />
  if (conversation === undefined) return <ConversationPaneLoading conversationId={conversationId} />

  const currentNodeId = conversation.nodeId || 'local'
  const parentTitle = parentSummary?.title.trim() || t('conv.labelWithId', { id: parentConversationId ?? 0 })
  const forkSourceTitle = forkSourceSummary !== undefined ? forkSourceSummary.title.trim() || t('conv.labelWithId', { id: forkSourceSummary.id }) : undefined
  const profile = profiles.find((p) => p.id === conversation.profileId)
  const pinnedStarters = selectEmptyPinnedStarters(profile?.starters)

  const useGlobalWorkbench = onOpenPaneWorkbench === undefined && !isSplit
  const activeFrame = useGlobalWorkbench && rightOpen ? activeRightStageFrame(rightStage) : undefined
  const workbenchActive = activeFrame?.kind === 'workbench' && (activeFrame.conversationId ?? primaryConversationId) === conversationId
  const restoreRightStage = useGlobalWorkbench && (mobile || focusMode) && !rightOpen && rightStage.tabs.length > 0
  const toggleWorkbench = (): void => {
    if (workbenchActive) {
      const returnKey = findRightWorkbenchReturnKey(rightStage, conversationId, primaryConversationId)
      if (returnKey !== undefined) activateRightTab(returnKey)
      else collapseRightStage()
      return
    }
    openRightWorkbench({ conversationId })
  }

  const threadSlot = (props: Pick<ConversationThreadsSlotProps, 'mode' | 'entryIds' | 'callIds'>) => (
    <PluginSlot name={CONVERSATION_THREADS_SLOT} ownerPluginId="builtin:conversation" conversationId={conversationId}
      className={props.mode === 'map' ? 'conversation-thread-view' : props.mode === 'header' ? 'conversation-header-slot' : undefined}
      slotProps={{ conversation, isSplit: !!isSplit, mobile, onBack: threads.onBack, ...props,
        ...(props.mode === 'header' && { registerAnchors: threads.registerAnchors }),
      } satisfies ConversationThreadsSlotProps} />
  )
  const header = assistantHome ? <AssistantHeader conversation={conversation} /> : (
    <header ref={headerRef} className="pane-topbar conversation-topbar">
      <ConversationTitleGroup
        leading={hostNavigation.leading} titlePrefix={titlePrefix}
        conversation={conversation} profileLabel={profile?.name?.trim() || conversation.profileId} currentNodeId={currentNodeId} renaming={renaming} titleDraft={titleDraft}
        onTitleDraftChange={setTitleDraft} onRenameCommit={() => { setRenaming(false); void actions.saveTitle(titleDraft) }}
        onRenameCancel={() => setRenaming(false)} parentConversationId={parentConversationId} hideParentLink={isSplit === true}
        parentTitle={parentTitle} onOpenParent={() => { if (parentConversationId !== undefined) openTarget({ kind: 'conversation', conversationId: parentConversationId }, isSplit ? { split: true } : undefined) }}
        forkedFrom={forkedFrom} forkSourceTitle={forkSourceTitle}
        onOpenForkSource={() => { if (forkedFrom !== undefined && forkSourceSummary !== undefined) openTarget({ kind: 'conversation', conversationId: forkedFrom.conversationId }, isSplit ? { split: true } : undefined) }}
      />
      <div className="conversation-topic-tools">
        {threads.enabled && threadSlot({ mode: 'header' })}
        {threads.view && <SegmentedControl size="sm" rootClassName="conversation-thread-switch" aria-label={t('shell.assistant.work')}
          value={threads.view} onValueChange={next => threads.select(next === 'map')}
          items={[{ value: 'chat', label: t('shell.assistant.chat') }, { value: 'map', label: t('shell.assistant.map') }]} />}
        {!isSplit && conversation.parentConversationId === undefined && <ChangesButton conversationId={conversation.id} />}
      </div>
      <ConversationPaneActions
        showOutline={!showMap}
        conversation={conversation} isSplit={isSplit} isCompacting={isCompacting}
        compactPending={actions.actionPending === 'compact' || isCompacting} actionPending={actions.actionPending}
        archived={isConversationArchived(conversation)} canManageArchive={isConversationArchivable(conversation)}
        outline={outline} timelineHasItems={outlineTimelineItems.length > 0}
        workbench={{ tabs: workbenchTabs, active: useGlobalWorkbench ? workbenchActive : undefined }}
        onRestoreRightStage={restoreRightStage ? expandRightStage : undefined}
        menuGroups={menuGroups} moreOpen={moreOpen} onMoreOpenChange={setMoreOpen} runAction={actions.runAction}
        onToggleArchive={() => void actions.toggleArchive()} onRename={() => { setTitleDraft(conversation.title); setRenaming(true) }}
        onNewThread={startNewThread} onOpenWorkbench={onOpenPaneWorkbench ?? (useGlobalWorkbench ? toggleWorkbench : undefined)}
        onRequestReset={() => setConfirmAction('reset')} onRequestDelete={() => setConfirmAction('delete')}
      />
    </header>
  )
  const pane = (
    <div className={assistantHome ? 'helmx-pane assistant-home' : 'helmx-pane'} data-conversation-staged={staged ? 'true' : 'false'}>
      {hostNavigation.headerSlot ? createPortal(header, hostNavigation.headerSlot) : header}
      <ConversationVisibilityContext.Provider value={visibility}>
        {entryError && <Callout tone="warn">{t(entryError === 'missing' ? 'shell.nav.searchEntryGone' : 'shell.history.entryLoadFailed')}</Callout>}
        {assistantHome && <AssistantActivity />}
        {showMap && threadSlot({ mode: 'map' })}
        <KeepAliveBoundary active={!showMap && !assistantHome}>
        <ConversationTimeline
          renderRelated={threads.enabled ? item => {
            if (!item) return threadSlot({ mode: 'inline' })
            const anchors = threads.match?.(item)
            return anchors && threadSlot({ mode: 'inline', ...anchors })
          } : undefined}
          conversation={conversation} detailEntries={detailEntries} timelineItems={timelineItems} readingActive={staged && !showMap && !assistantHome}
          editingEntryId={editingEntryId} sendingPending={visibleSendingPending} outlineOpen={outline.open}
          outlineScrollRequest={outline.scrollRequest} onActiveOutlineChange={outline.onActiveAnchorChange}
          {...(live !== undefined ? { live } : {})} starters={pinnedStarters.length > 0 ? pinnedStarters : undefined}
          forkedFrom={forkedFrom} forkContextCollapsed={effectiveForkCollapsed} onForkContextCollapsedChange={handleForkCollapsedChange}
          onRequestEdit={requestEdit} onRequestStarter={requestStarter}
        />
        </KeepAliveBoundary>
        <Composer independent={assistantHome} onSubmitted={assistantHome || showMap ? () => {
          const target = externalStore?.getPrimaryTarget()
          if ((assistantHome && target?.kind === 'assistant') || (target?.kind === 'conversation' && target.conversationId === conversationId && target.view === 'map')) {
            openTarget({ kind: 'conversation', conversationId })
          }
        } : undefined} key={`composer-${conversation.id}`} conversation={conversation} prefill={prefill} onEditingEntryIdChange={setEditingEntryId} onSendingChange={setSendingInFlight} onNewThread={startNewThread} isSplit={isSplit} staged={staged} />
      </ConversationVisibilityContext.Provider>
      <ConversationConfirmDialogs conversationId={conversationId} confirmAction={confirmAction} onConfirmActionChange={setConfirmAction} onConfirmReset={() => void actions.resetContext()} onConfirmDelete={() => void actions.deleteConversation()} />
    </div>
  )
  return <ConversationAttentionHost conversationId={assistantHome ? undefined : conversation.id}>{pane}</ConversationAttentionHost>
}
