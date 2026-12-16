/** Conversation pane: top bar (title / actions), timeline + outline, Composer (with AskDock), and confirm dialogs. */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ConversationAttachmentRef } from '@helmx/protocol/browser'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useScreenTopbarNavigation } from '@helmx/ui'
import {
  useConversationArtifacts, useConversationDetail, useConversationSummary, useLoadError,
  useLocationTargets, usePlugins, useProfilesSlice, useRightStage, useStoreActions, useWorkbenchState,
} from '../lib/store-context.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import { collectEnabledPluginIds, isHumanSelectableProfile } from '../shell/conversation-status-model.js'
import { isConversationArchivable } from '../shell/sidebar-model.js'
import { isConversationArchived } from './archive-model.js'
import { Composer } from './Composer.js'
import { sendingPendingVisible } from './composer-model.js'
import { ConversationConfirmDialogs, type ConversationConfirmAction } from './conversation-pane/ConversationConfirmDialogs.js'
import { ConversationPaneActions } from './conversation-pane/ConversationPaneActions.js'
import { ConversationPaneError, ConversationPaneLoading } from './conversation-pane/ConversationPaneStates.js'
import { ConversationTitleGroup } from './conversation-pane/ConversationTitleGroup.js'
import { useConversationPaneActions, useConversationPaneOutline, useConversationPaneTimeline } from './conversation-pane/pane-hooks.js'
import { ConversationTimeline } from './ConversationTimeline.js'
import { ConversationVisibilityContext } from './conversation-visibility-context.js'
import { canCollapseForkContext, defaultForkContextCollapsed, partitionForkTimelineItems } from './fork-context-model.js'
import { selectEmptyPinnedStarters, type PromptTemplateModelPreset } from './prompt-templates-model.js'
import { openStandbyWithFocus } from './standby-focus.js'
import type { EditRequestTarget } from './timeline-model.js'
import { useWorkbenchTabs } from './workbench-hooks.js'
import { resolveActiveWorkbenchTab, summarizeWorkbenchBadge } from './workbench-model.js'

interface PanePrefill {
  text: string; entryId?: number; attachments?: ConversationAttachmentRef[]; tick: number
  onlyIfEmpty?: boolean; activateTemplate?: boolean; autoSend?: boolean
  model?: string; thinkingLevel?: string; modelScope?: 'nextTurn' | 'session'
}

export interface ConversationPaneProps {
  conversationId: number
  isSplit?: boolean
  onPromoteToPrimary?: () => void
  staged?: boolean
}

export function ConversationPane({ conversationId, isSplit, onPromoteToPrimary, staged = true }: ConversationPaneProps) {
  const visibility = useMemo(() => ({ conversationId, staged }), [conversationId, staged])
  const detail = useConversationDetail(conversationId)
  const summary = useConversationSummary(conversationId)
  const parentConversationId = summary?.parentConversationId ?? detail?.parentConversationId
  const parentSummary = useConversationSummary(parentConversationId)
  const forkedFrom = summary?.forkedFrom ?? detail?.forkedFrom
  const forkSourceSummary = useConversationSummary(forkedFrom?.conversationId)
  const convArtifacts = useConversationArtifacts(conversationId)
  const detailError = useLoadError(`conversation:${conversationId}`)
  const { rightOpen } = useLocationTargets()
  const rightStageState = useRightStage()
  const { profiles } = useProfilesSlice()
  const plugins = usePlugins()
  const { workbenchTab } = useWorkbenchState()
  const { loadConversationDetail, openTarget, openRightWorkbench, collapseRightStage, expandRightStage } = useStoreActions()
  const { t } = useWebLocale()
  const hostNavigation = useScreenTopbarNavigation()

  const conversation = summary ?? detail
  const isWorking = conversation?.status === 'working'
  const isCompacting = conversation?.contextUsage?.compacting === true
  const { detailEntries, hasEarlierHistory, timelineItems, live } = useConversationPaneTimeline(conversationId, detail, staged, isWorking, isCompacting)

  const [renaming, setRenaming] = useState(false)
  const [titleDraft, setTitleDraft] = useState('')
  const [moreOpen, setMoreOpen] = useState(false)
  const [prefill, setPrefill] = useState<PanePrefill | null>(null)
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
  const forkPartition = useMemo(() => partitionForkTimelineItems(timelineItems, forkedFrom), [timelineItems, forkedFrom])
  const isForkFolded = canCollapseForkContext(forkPartition, { isWorking, sendingPending }) && effectiveForkCollapsed
  const outlineTimelineItems = isForkFolded ? forkPartition.branchItems : timelineItems
  const outline = useConversationPaneOutline(conversationId, outlineTimelineItems, isForkFolded ? false : hasEarlierHistory, conversation?.status)
  const actions = useConversationPaneActions(conversationId, conversation)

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
    if (target.text.trim() === '' && target.entryId === undefined && !(target.attachments?.length) && !(target.references?.length)) {
      setPrefill(null); return
    }
    setPrefill({ ...target, tick: ++prefillTickRef.current })
  }, [])

  const requestStarter = useCallback((text: string, preset?: PromptTemplateModelPreset, options?: { autoSend?: boolean }): void => {
    setPrefill({
      text, tick: ++prefillTickRef.current, onlyIfEmpty: true, activateTemplate: true,
      ...(options?.autoSend === true ? { autoSend: true } : {}),
      ...(preset?.model !== undefined ? { model: preset.model } : {}),
      ...(preset?.thinkingLevel !== undefined ? { thinkingLevel: preset.thinkingLevel } : {}),
      ...(preset?.modelScope !== undefined ? { modelScope: preset.modelScope } : {}),
    })
  }, [])

  const startNewThread = useStableCallback((opts?: { flush?: boolean }): void => {
    if (conversation === undefined) return
    const targetNodeId = conversation.nodeId || 'local'
    openStandbyWithFocus(
      { panel: isSplit ? 'split' : 'primary', profileId: conversation.profileId },
      () => openTarget({ kind: 'agent', profileId: conversation.profileId, ...(targetNodeId !== 'local' ? { nodeId: targetNodeId } : {}), ...(conversation.cwd !== '' ? { cwd: conversation.cwd } : {}) }, isSplit ? { split: true } : undefined),
      opts,
    )
  })

  const workbenchTabs = useWorkbenchTabs(conversationId, conversation)
  const workbenchBadge = summarizeWorkbenchBadge(workbenchTabs)

  if (detailError) return <ConversationPaneError conversationId={conversationId} detailError={detailError} onRetry={() => loadConversationDetail(conversationId, true)} />
  if (conversation === undefined) return <ConversationPaneLoading conversationId={conversationId} />

  const currentNodeId = conversation.nodeId || 'local'
  const parentTitle = parentSummary?.title.trim() || t('conv.pane.titleFallback', { id: parentConversationId ?? 0 })
  const forkSourceTitle = forkSourceSummary !== undefined ? forkSourceSummary.title.trim() || t('conv.pane.titleFallback', { id: forkSourceSummary.id }) : undefined
  const profile = profiles.find((p) => p.id === conversation.profileId)
  const pinnedStarters = selectEmptyPinnedStarters(profile?.starters)
  const canCreateThread = profile !== undefined && isHumanSelectableProfile(profile, collectEnabledPluginIds(plugins))

  const openWorkbench = (): void => {
    if (isSplit) return
    if (rightOpen) { collapseRightStage(); return }
    if (rightStageState.tabs.length > 0) { expandRightStage(); return }
    openRightWorkbench({ tab: resolveActiveWorkbenchTab(workbenchTab, workbenchTabs), conversationId })
  }

  return (
    <div className="helmx-pane" data-conversation-staged={staged ? 'true' : 'false'}>
      <header className="pane-topbar conversation-topbar">
        <ConversationTitleGroup
          leading={hostNavigation.leading}
          conversation={conversation} currentNodeId={currentNodeId} renaming={renaming} titleDraft={titleDraft}
          onTitleDraftChange={setTitleDraft} onRenameCommit={() => { setRenaming(false); void actions.saveTitle(titleDraft) }}
          onRenameCancel={() => setRenaming(false)} parentConversationId={parentConversationId} hideParentLink={isSplit === true}
          parentTitle={parentTitle} onOpenParent={() => { if (parentConversationId !== undefined) openTarget({ kind: 'conversation', conversationId: parentConversationId }, isSplit ? { split: true } : undefined) }}
          forkedFrom={forkedFrom} hideForkLink={isSplit === true} forkSourceTitle={forkSourceTitle}
          onOpenForkSource={() => { if (forkedFrom !== undefined && forkSourceSummary !== undefined) openTarget({ kind: 'conversation', conversationId: forkedFrom.conversationId }, isSplit ? { split: true } : undefined) }}
        />
        <ConversationPaneActions
          conversation={conversation} isSplit={isSplit} isCompacting={isCompacting}
          compactPending={actions.actionPending === 'compact' || isCompacting} actionPending={actions.actionPending}
          canCreateThread={canCreateThread} archived={isConversationArchived(conversation)} canManageArchive={isConversationArchivable(conversation)}
          outline={outline} timelineHasItems={outlineTimelineItems.length > 0}
          workbench={{ tabs: workbenchTabs, badge: workbenchBadge, hasPanel: workbenchTabs.some((tab) => tab.id !== 'artifacts'), active: !isSplit && rightOpen, hasAnyArtifacts: Array.isArray(convArtifacts) && convArtifacts.length > 0, hasRightTabs: rightStageState.tabs.length > 0 }}
          moreOpen={moreOpen} onMoreOpenChange={setMoreOpen} runAction={actions.runAction}
          onToggleArchive={() => void actions.toggleArchive()} onRename={() => { setTitleDraft(conversation.title); setRenaming(true) }}
          onNewThread={() => startNewThread()} onOpenWorkbench={openWorkbench} onPromoteToPrimary={isSplit ? onPromoteToPrimary : undefined}
          onRequestReset={() => setConfirmAction('reset')} onRequestDelete={() => setConfirmAction('delete')}
        />
      </header>
      <ConversationVisibilityContext.Provider value={visibility}>
        <ConversationTimeline
          conversation={conversation} detailEntries={detailEntries} timelineItems={timelineItems}
          editingEntryId={editingEntryId} sendingPending={sendingPending} outlineOpen={outline.open}
          outlineScrollRequest={outline.scrollRequest} onActiveOutlineChange={outline.onActiveAnchorChange}
          {...(live !== undefined ? { live } : {})} starters={pinnedStarters.length > 0 ? pinnedStarters : undefined}
          forkedFrom={forkedFrom} forkContextCollapsed={effectiveForkCollapsed} onForkContextCollapsedChange={handleForkCollapsedChange}
          onRequestEdit={requestEdit} onRequestStarter={requestStarter}
        />
        <Composer key={`composer-${conversation.id}`} conversation={conversation} prefill={prefill} onEditingEntryIdChange={setEditingEntryId} onSendingChange={setSendingInFlight} onNewThread={startNewThread} isSplit={isSplit} staged={staged} />
      </ConversationVisibilityContext.Provider>
      <ConversationConfirmDialogs conversationId={conversationId} confirmAction={confirmAction} onConfirmActionChange={setConfirmAction} onConfirmReset={() => void actions.resetContext()} onConfirmDelete={() => void actions.deleteConversation()} />
    </div>
  )
}
