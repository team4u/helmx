import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { recentAssistantId } from '../assistant/personal.js'
import { usePendingActions } from '../centers/center-hooks.js'
import { copyToClipboard, useModelDisplay, type StatusLightTone } from '@helmx/ui'
import { buildAsyncMessageItems, buildLocalConversationItems } from '../conversation/omnibox-contributor.js'
import { useVisibleWorkbenchPanels } from '../conversation/workbench-hooks.js'
import { isConversationArchived } from '../conversation/archive-model.js'
import { openWorkspaceFileVerified } from '../conversation/preview-blob-hooks.js'
import { isViewerModal } from '../shell/viewer-window-pool-model.js'
import { startNewTopic } from '../shell/contextual-new-topic.js'
import { useStandbyTabLabels } from '../shell/use-standby-tab-labels.js'
import { openNewTopic } from '../shell/new-topic-navigation.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { conversationsApi } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'
import { commandsForConversation, executePluginSlashAction, type QualifiedCommand } from '../lib/commands-model.js'
import { openConversationLink } from '../lib/workbench-navigation.js'
import { useCommandFocus } from '../lib/command-focus.js'
import {
  useAuthConnection, useCatalogActions, useConversationBackgroundSlice, useConversationList, useConversationSummaryState,
  useCredentials, useGroupedUi, useHelmxExternalStore, useHelmxSelector, useLocationTargets, useModels,
  useNodes, usePluginConfigCatalog, usePlugins, useProfilesSlice, useProviders,
  useRightStage, useSidebarCollapsed, useSkills, useStoreActions, useTemplates,
  useThemePreferencesState, useWorkbenchState, useWorkspaceTabs,
} from '../lib/store-context.js'
import type { HelmxStoreActions } from '../lib/helmx-store.js'
import { useRetainedConversationSummaries } from '../lib/store/use-retained-conversation-summaries.js'
import type { ResolvedTarget } from '../lib/types.js'
import { archiveUndoContext, executeSingleArchiveWithUndo } from '../shell/archive-ops.js'
import { collectEnabledPluginIds } from '../shell/conversation-status-model.js'
import { isConversationArchivable } from '../shell/sidebar-model.js'
import type { HelmxShortcutDetail } from '../shell/shortcuts-model.js'
import { openActivityConversation } from '../shell/task-locations.js'
import { higherActivityTone } from '../shell/activity-model.js'
import { useActivityItems } from '../shell/use-activity-items.js'
import { useWorkspaceTabClose, useWorkspaceTabHistory } from '../shell/use-group-tab-items.js'
import { useGlobalActivity } from '../shell/use-global-activity.js'
import { collectOpenWorkspaceConversationIds } from '../shell/use-task-sections.js'
import { parseWorkspaceTabKeyToTarget, resolveConversationTabStatus, resolveWorkspaceTabTarget } from '../shell/workspace-tabs-model.js'
import { MAX_OMNIBOX_CLOSED_TABS } from '../shell/workspace-tabs-omnibox.js'
import { collectOmniboxDomainCatalog } from './domain-registry.js'
import { loadFrecencyEntries, recordFrecencyUse, type FrecencyEntry } from './frecency.js'
import { buildAsyncPluginResourceItems } from './plugin-resources.js'
import { clearOmniboxQueryHistory, recordOmniboxQueryHistory } from './query-history.js'
import { buildOmniboxView } from './ranker.js'
import { resolveOmniboxSurfaceContext } from './surface-protocol.js'
import {
  resolveIntentNavigation, type OmniboxItem, type OmniboxPluginActionIntent,
  type OmniboxPreviewCommand, type OmniboxScope,
} from './types.js'
import { useOmniboxSearch } from './use-omnibox-search.js'
import { buildAsyncWorkspaceFileItems, resolveWorkspaceFileSearchProviders } from './workspace-files.js'

const HELMX_SHORTCUT_EVENT = 'helmx:shortcut' as const
type OmniboxFeedback = Parameters<HelmxStoreActions['pushNotice']>[0]

/** Remote search and local actions must refer to the same pane and conversation. */
export function useOmniboxContext() {
  const { target: activeTarget, panel: activePanel } = useCommandFocus()
  const activeConversationId = activeTarget.kind === 'conversation' ? activeTarget.conversationId : undefined
  const activeConversation = useConversationSummaryState(activeConversationId, 'list')?.summary
  const activeSurface = useMemo(() => resolveOmniboxSurfaceContext(activeTarget, activeConversation), [activeTarget, activeConversation])
  return { activeTarget, activePanel, activeConversationId, activeConversation, activeSurface }
}

export interface UseOmniboxCatalogOptions {
  locateConversation?: (id: number) => void
  onClose: () => void
  inputEl: HTMLInputElement | null
  searchDebounceMs: number
  suggestNow?: () => number
  scope: OmniboxScope
  contextOnly: boolean
  expanded?: boolean
}

export interface ExecuteOmniboxItemOptions { forceSplit?: boolean; secondary?: boolean }
export type OmniboxCatalog = ReturnType<typeof useOmniboxCatalog>

export function useOmniboxCatalog({
  inputEl, searchDebounceMs, suggestNow, onClose, scope, contextOnly, expanded = false, locateConversation,
}: UseOmniboxCatalogOptions) {
  const { activeTarget, activePanel, activeConversation, activeConversationId, activeSurface } = useOmniboxContext()
  const workingSet = useConversationList()
  const { authenticated, kernelBootId } = useAuthConnection()
  const { primaryTarget, rightOpen, rightLocked } = useLocationTargets()
  const rightStage = useRightStage()
  const { workbenchOpen } = useWorkbenchState()
  const sidebarCollapsed = useSidebarCollapsed()
  const { themePreference, localePreference: storeLocalePref, quietNotifyEnabled } = useThemePreferencesState()
  const groupedUi = useGroupedUi()
  const plugins = usePlugins()
  const { snapshot: backgroundSnapshot } = useConversationBackgroundSlice()
  const { profiles } = useProfilesSlice()
  const providers = useProviders()
  const credentials = useCredentials()
  const displayModel = useModelDisplay()
  const models = useModels()
  const skills = useSkills()
  const templates = useTemplates()
  const nodes = useNodes()
  const catalogActions = useCatalogActions(authenticated)
  const pluginConfigCatalog = usePluginConfigCatalog()
  const workspaceTabs = useWorkspaceTabs()
  const pendingAsks = useHelmxSelector(s => s.pendingAsksByConv)
  const globalActivity = useGlobalActivity()
  const externalStore = useHelmxExternalStore()
  const displayTab = useStandbyTabLabels(workspaceTabs)
  const queryEvidence = useHelmxSelector(() => externalStore?.getConversationQueryEvidenceVersion())
  const actions = useStoreActions()
  const { locale, t } = useWebLocale()

  const workspaceFileProviders = useMemo(
    () => resolveWorkspaceFileSearchProviders({ composerCompleters: groupedUi.composerCompleters, plugins, actions: catalogActions, activeConversation }),
    [groupedUi.composerCompleters, plugins, catalogActions, activeConversation],
  )
  const enabledPluginsKey = useMemo(() => plugins.filter((p) => p.enabled).map((p) => p.id).sort().join(','), [plugins])
  const search = useOmniboxSearch({
    inputEl, searchDebounceMs, locale, conversationId: activeConversationId, workspaceFileProviders,
    workspaceKey: activeConversation ? `${activeConversation.id}:${activeConversation.nodeId ?? ''}:${activeConversation.cwd}` : '',
    authenticated, kernelBootId, conversationEvidenceVersion: queryEvidence,
    surface: activeSurface, scope, contextOnly, expanded, enabledPluginsKey, suggestNow,
  })
  const { query, parsed, messages, pluginItems, workspaceFiles, suggestItems, conversationMatches } = search
  const directId = authenticated && !search.isComposing && (parsed.effectiveScope === 'all' || parsed.effectiveScope === 'conversations')
    ? parsed.exactConversationId ?? parsed.numericId : null
  const directResult = useConversationSummaryState(directId ?? undefined, 'list')
  const directSummary = directResult?.summary
  const tabConversationIds = useMemo(() => {
    const ids = collectOpenWorkspaceConversationIds(workspaceTabs)
    for (const entry of workspaceTabs.recentlyClosed.slice(0, MAX_OMNIBOX_CLOSED_TABS)) {
      const target = entry.target ?? parseWorkspaceTabKeyToTarget(entry.key)
      if (target?.kind === 'conversation') ids.add(target.conversationId)
    }
    return ids
  }, [workspaceTabs])
  const tabSummaries = useRetainedConversationSummaries(tabConversationIds, 'none', 'list')
  const knownConversations = useMemo(() => {
    const byId = new Map(workingSet.map(summary => [summary.id, summary]))
    for (const id of tabSummaries.missing) byId.delete(id)
    for (const summary of tabSummaries.summaries) byId.set(summary.id, summary)
    if (activeConversation) byId.set(activeConversation.id, activeConversation)
    return byId
  }, [workingSet, tabSummaries, activeConversation])
  const conversations = useMemo(() => [...knownConversations.values()], [knownConversations])
  const displayTabs = useMemo(() => ({
    ...workspaceTabs,
    strip: { ...workspaceTabs.strip, tabs: workspaceTabs.strip.tabs.map(tab => {
      const target = resolveWorkspaceTabTarget(workspaceTabs, tab.key)
      const label = target?.kind === 'conversation' ? knownConversations.get(target.conversationId)?.title.trim() : undefined
      return label && label !== tab.label ? { ...tab, label, title: label } : displayTab(tab)
    }) },
  }), [workspaceTabs, knownConversations, displayTab])
  const historyMatches = useMemo(() => {
    const byId = new Map<number, ConversationSummary>()
    for (const summary of conversationMatches) {
      if (!knownConversations.has(summary.id) && !externalStore?.isConversationKnownDeleted(summary.id)) byId.set(summary.id, summary)
    }
    if (directSummary && !knownConversations.has(directSummary.id)) byId.set(directSummary.id, directSummary)
    return [...byId.values()]
  }, [conversationMatches, directSummary, knownConversations, externalStore, queryEvidence])
  const messageConversationIds = useMemo(() => {
    const resolved = new Set(historyMatches.map(summary => summary.id))
    return new Set(messages.map(hit => hit.conversationId).filter(id => Number.isSafeInteger(id) && id > 0 && !resolved.has(id)))
  }, [historyMatches, messages])
  const messageSummaries = useRetainedConversationSummaries(messageConversationIds, 'none', 'list')

  const [previewCmd, setPreviewCmd] = useState<OmniboxPreviewCommand | null>(null)
  const [pendingConfirmAction, setPendingConfirmAction] = useState<OmniboxPluginActionIntent | null>(null)
  const confirmation = usePendingActions<'confirm'>()
  const confirmActionPending = confirmation.pending.size !== 0
  const [frecencyEntries, setFrecencyEntries] = useState<FrecencyEntry[]>(() => loadFrecencyEntries())
  const skipCloseAutoFocusRef = useRef(false)
  const background = backgroundSnapshot.byConversation
  useEffect(() => {
    if (!authenticated) clearOmniboxQueryHistory()
  }, [authenticated])

  const [feedback, setFeedback] = useState<OmniboxFeedback | null>(null)
  const feedbackRef = useRef<OmniboxFeedback | null>(null)
  const openRef = useRef(true)
  const globalNotice = actions.pushNotice
  const releaseFeedback = useCallback(() => {
    openRef.current = false
    const last = feedbackRef.current
    feedbackRef.current = null
    if (last?.action) globalNotice(last)
  }, [globalNotice])
  useEffect(() => {
    openRef.current = true
    return releaseFeedback
  }, [releaseFeedback])
  const showFeedback = useCallback((notice: OmniboxFeedback) => {
    if (!openRef.current) { globalNotice(notice); return }
    const previous = feedbackRef.current
    if (previous?.action && previous.tag !== notice.tag) globalNotice(previous)
    feedbackRef.current = notice
    setFeedback(notice)
  }, [globalNotice])
  const runFeedbackAction = useCallback(async () => {
    const notice = feedbackRef.current
    if (!notice?.action) return
    feedbackRef.current = null
    setFeedback(null)
    try {
      await notice.action.onAction()
    } catch (err) {
      showFeedback({
        type: 'notification', level: 'error',
        title: t('shell.toast.actionFailedTitle', { action: notice.action.label }), body: errorText(err),
      })
    }
  }, [showFeedback, t])
  const close = useCallback(() => {
    releaseFeedback()
    onClose()
  }, [releaseFeedback, onClose])
  const navigateAfterClose = useCallback((run: () => void) => {
    skipCloseAutoFocusRef.current = true
    close()
    run()
  }, [close])
  const enabledPluginIds = useMemo(() => collectEnabledPluginIds(plugins), [plugins])

  const openShortcutsModal = useCallback(() => {
    skipCloseAutoFocusRef.current = true
    actions.setActiveModal({ kind: 'shortcuts' })
  }, [actions.setActiveModal])

  const openActivityModal = useCallback(() => {
    skipCloseAutoFocusRef.current = true
    actions.setActiveModal({ kind: 'command-palette', initialScope: 'activity' })
  }, [actions.setActiveModal])

  const invokePluginCommand = useCallback((cmd: QualifiedCommand) => {
    // 客户端实现的命令经编辑器分发（无本地处理器时显式失败），不走宿主直调 actionId。
    if (cmd.spec.acceptsArgs === true || cmd.spec.requiresClient === true || (cmd.spec.actionId === undefined && cmd.spec.target?.trim().startsWith('command:') === true)) {
      skipCloseAutoFocusRef.current = true
      const detail: HelmxShortcutDetail = { action: 'run-plugin-command', panel: activePanel, pluginId: cmd.pluginId, commandId: cmd.spec.id, source: 'palette' }
      window.dispatchEvent(new CustomEvent<HelmxShortcutDetail>(HELMX_SHORTCUT_EVENT, { detail }))
      return
    }
    if (!cmd.spec.actionId) return
    void executePluginSlashAction(cmd, {
      invokePluginAction: actions.invokePluginAction, pushNotice: actions.pushNotice, locale, t, conversationId: activeConversation?.id,
    }).catch(() => { /* The command reports its own failure. */ })
  }, [actions, activePanel, locale, activeConversation?.id, t])

  const scopedPluginCommands = useMemo(() => commandsForConversation(groupedUi.commands, activeConversation), [groupedUi.commands, activeConversation])
  const localePref = storeLocalePref ?? 'auto'
  const openTargetRaw = useCallback((target: string) => actions.openTarget(target), [actions.openTarget])
  const { openWorkspaceTabKeys, reopenableWorkspaceTab } = useWorkspaceTabHistory(workspaceTabs)

  const assistantId = useHelmxSelector(recentAssistantId)
  const workbenchPanels = useVisibleWorkbenchPanels(groupedUi.workbenchPanels, activeConversation?.id)
  const domainCatalog = useMemo(() => collectOmniboxDomainCatalog({
    activeTarget, activePanel, activeSurface, activeConversation, recentAssistantId: assistantId, workbenchOpen, rightOpen, rightLocked,
    rightCollapsedTabCount: !rightOpen ? rightStage.tabs.length : 0, sidebarCollapsed, themePreference,
    localePref, quietNotifyEnabled, conversations, background, profiles, templates, providers, credentials,
    models, displayModel, skills, nodes, plugins, enabledPluginIds, actions: catalogActions, pluginConfigCatalog, groupedUi: { ...groupedUi, workbenchPanels },
    scopedPluginCommands, workspaceTabs: displayTabs, openWorkspaceTabKeys, reopenableWorkspaceTab, globalActivity, primaryTarget,
    locale, t, setWorkbenchOpen: actions.setWorkbenchOpen, closeRightStage: actions.closeRightStage,
    expandRightStage: actions.expandRightStage, toggleRightLocked: actions.toggleRightLocked,
    moveWorkspaceTabToRightStage: actions.moveWorkspaceTabToRightStage, reopenLastClosedWorkspaceTab: actions.reopenLastClosedWorkspaceTab,
    onInvokePluginCommand: invokePluginCommand, openTargetRaw, openShortcuts: openShortcutsModal, openActivity: openActivityModal, locateConversation,
    toggleSidebarCollapsed: actions.toggleSidebarCollapsed, toggleTheme: actions.toggleTheme,
    setLocalePreference: actions.setLocalePreference, setLocale: actions.setLocale, setQuietNotify: actions.setQuietNotify,
  }), [
    activeTarget, activePanel, activeSurface, activeConversation, workbenchOpen, rightOpen, rightLocked,
    assistantId, rightStage.tabs.length, sidebarCollapsed, themePreference, localePref, quietNotifyEnabled, conversations,
    background, profiles, templates, providers, credentials, models, displayModel, skills, nodes, plugins, enabledPluginIds,
    catalogActions, pluginConfigCatalog, groupedUi, workbenchPanels, scopedPluginCommands, displayTabs, openWorkspaceTabKeys,
    reopenableWorkspaceTab, globalActivity, primaryTarget, locale, t, actions, invokePluginCommand, openTargetRaw,
    openShortcutsModal, openActivityModal, locateConversation,
  ])

  const { activityItems, dismissItemIndicatorFromOmnibox, markAllDoneActivityReadFromOmnibox } = useActivityItems(globalActivity, showFeedback)
  const activityHighestTone = activityItems.reduce<StatusLightTone | null>((tone, item) => higherActivityTone(tone, item.activity?.statusTone), null)

  const asyncMessageItems = useMemo(() => buildAsyncMessageItems(
    messages.filter(hit => !messageSummaries.missing.has(hit.conversationId) && !externalStore?.isConversationKnownDeleted(hit.conversationId)),
    [...historyMatches, ...conversations, ...messageSummaries.summaries], t, activeConversationId,
  ), [messages, historyMatches, conversations, messageSummaries, activeConversationId, externalStore, queryEvidence, t])
  const asyncPluginItems = useMemo(() => buildAsyncPluginResourceItems(pluginItems, [], plugins, locale, groupedUi.screens), [pluginItems, plugins, locale, groupedUi.screens])
  const asyncFileItems = useMemo(() => buildAsyncWorkspaceFileItems(workspaceFiles, activeConversation, t), [workspaceFiles, activeConversation, t])
  const asyncSuggestItems = useMemo(() => buildAsyncPluginResourceItems(suggestItems, [], plugins, locale, groupedUi.screens), [suggestItems, plugins, locale, groupedUi.screens])

  const ranked = useMemo(() => buildOmniboxView({
    query, scope, contextOnly, expanded, activeSurface,
    ...domainCatalog,
    conversationItems: [...domainCatalog.conversationItems, ...buildLocalConversationItems(historyMatches, t)],
    activityItems,
    asyncPluginItems, asyncFileItems, asyncMessageItems, asyncSuggestItems, frecencyEntries,
    formatMatchedModelSubtitle: (model, sub) => {
      const note = t('modals.omnibox.matchedModel', { model })
      return sub ? `${note} · ${sub}` : note
    },
    formatSurfaceSectionTitle: (label) => t('modals.omnibox.surfaceSectionTitle', { label }),
    formatFilterToSurfaceLabel: (label) => t('modals.omnibox.filterToSurface', { label }),
    formatOverviewFilterLabel: () => t('modals.omnibox.filterInOverview'),
    formatActivityOverviewLabel: () => t('shell.activity.openOverview'),
    formatActivityMarkAllReadLabel: () => t('shell.activity.markAllDoneRead'),
  }, parsed), [query, parsed, scope, contextOnly, expanded, activeSurface, domainCatalog, historyMatches, activityItems, asyncPluginItems, asyncFileItems, asyncMessageItems, asyncSuggestItems, frecencyEntries, t])

  const view = useMemo(() => {
    const sections = ranked.sections.map(section => ({ ...section, items: section.items.map(item => {
      if (!item.conv || item.activity) return item
      const { statusTone, statusLabel } = resolveConversationTabStatus(item.conv, false, background, conversations, t, pendingAsks)
      return { ...item, workspaceTabStatusTone: statusTone, workspaceTabStatusLabel: statusLabel }
    }) }))
    return { ...ranked, sections, rows: sections.flatMap(section => section.items) }
  }, [ranked, background, conversations, t, pendingAsks])

  const runPluginSecondaryAction = useCallback(async (intent: OmniboxPluginActionIntent): Promise<void> => {
    try {
      await actions.invokePluginAction(intent.pluginId, intent.actionId, intent.input)
      if (intent.successNotice !== undefined) actions.pushNotice({ type: 'notification', level: intent.noticeLevel ?? 'success', title: intent.successNotice })
    } catch (err: unknown) {
      actions.pushNotice({ type: 'notification', level: 'error', title: t('modals.palette.cmdFailed'), body: errorText(err) })
    }
  }, [actions, t])

  const confirmPendingAction = () => {
    if (!pendingConfirmAction) return
    void confirmation.run('plugin-action', 'confirm', async (current) => {
      await runPluginSecondaryAction(pendingConfirmAction)
      if (current()) { setPendingConfirmAction(null); close() }
    })
  }
  const cancelPendingAction = () => { if (!confirmation.isBusy()) setPendingConfirmAction(null) }

  const executeItem = useCallback((item: OmniboxItem, options?: ExecuteOmniboxItemOptions) => {
    const intent = options?.secondary === true && item.secondaryAction !== undefined ? item.secondaryAction.intent : item.intent
    const forceSplit = options?.forceSplit === true
    if (query.trim() !== '') recordOmniboxQueryHistory(query)
    if (item.recentEligible === true) setFrecencyEntries((prev) => recordFrecencyUse(prev, item.id))

    if (intent.type === 'preview') { setPreviewCmd({ pluginId: intent.pluginId, spec: intent.spec }); return }
    if (intent.type === 'workspace-file') {
      skipCloseAutoFocusRef.current = forceSplit
      const store = externalStore!
      const reader = store.getLocationState().activeModal
      close()
      // Verify against the reader underneath the palette, including a failed open that leaves it in place.
      if (isViewerModal(reader)) actions.setActiveModal(reader)
      void openWorkspaceFileVerified(store, { ...intent, mode: forceSplit ? 'pinned' : undefined })
      return
    }
    if (intent.type === 'plugin-action') {
      if (intent.confirm !== undefined) { skipCloseAutoFocusRef.current = true; setPendingConfirmAction(intent); return }
      close()
      void runPluginSecondaryAction(intent)
      return
    }
    if (intent.type === 'workbench') {
      const { type: _type, ...target } = intent
      navigateAfterClose(() => actions.openRightWorkbench(target))
      return
    }

    if (intent.type === 'new-topic') {
      const panel = forceSplit ? 'split' : activePanel
      navigateAfterClose(() => void startNewTopic(externalStore, { source: activeTarget, panel }))
      return
    }
    const nav = resolveIntentNavigation(intent, activePanel, forceSplit)
    if (item.activity?.sourceKind === 'conversation' && item.conv && externalStore && intent === item.intent) {
      navigateAfterClose(() => openActivityConversation(externalStore, item, nav?.split ?? false))
      return
    }
    if (nav !== null) {
      skipCloseAutoFocusRef.current = true
      const opts = nav.split || nav.highlightEntryId !== undefined
        ? { ...(nav.split ? { split: true } : {}), ...(nav.highlightEntryId !== undefined ? { highlightEntryId: nav.highlightEntryId } : {}) }
        : undefined
      if (nav.target.kind === 'agent') {
        openNewTopic({ target: nav.target, panel: nav.split ? 'split' : 'primary', openTarget: (target, openOpts) => { close(); actions.openTarget(target, openOpts) }, store: externalStore })
        return
      }
      const modal = item.scope === 'conversations' ? externalStore?.getActiveModal() : null
      close()
      // The layout may have changed while the user was searching.
      if (externalStore && nav.target.kind === 'conversation' && modal?.kind === 'command-palette' && modal.splitMode && modal.initialScope === 'conversations') {
        openConversationLink(externalStore, nav.target.conversationId, nav.highlightEntryId ?? nav.target.entryId)
      } else actions.openTarget(nav.target, opts)
      if (nav.focusAnchor !== undefined) actions.focusSearchAnchor(nav.focusAnchor)
      return
    }
    if (intent.type === 'activate-tab') navigateAfterClose(() => actions.activateWorkspaceTab(intent.tabKey))
    else if (intent.type === 'reopen-closed-tab') navigateAfterClose(() => actions.reopenClosedWorkspaceTab(intent.tabKey))
    else if (intent.type === 'run') { if (intent.skipCloseAutoFocus) skipCloseAutoFocusRef.current = true; close(); intent.run() }
  }, [actions, activePanel, activeTarget, close, externalStore, query, navigateAfterClose, runPluginSecondaryAction, t])

  const { closeTab: closeWorkspaceTabFromOmnibox } = useWorkspaceTabClose(workspaceTabs.strip, close, 'omnibox')

  const renameConversationFromOmnibox = useCallback(async (item: OmniboxItem, nextTitle: string): Promise<boolean> => {
    const conv = item.conv
    const trimmed = nextTitle.trim()
    if (!conv || !trimmed) return false
    if (trimmed === conv.title) return true
    try {
      await conversationsApi.patch(conv.id, { title: trimmed })
      showFeedback({ type: 'notification', level: 'success', title: t('conv.pane.conversationRenamed') })
      return true
    } catch (err: unknown) {
      showFeedback({ type: 'notification', level: 'error', title: t('conv.pane.renameFailed'), body: errorText(err), target: { kind: 'conversation', conversationId: conv.id } })
      return false
    }
  }, [showFeedback, t])

  const toggleArchiveConversationFromOmnibox = useCallback(async (item: OmniboxItem): Promise<void> => {
    const conv = item.conv && (externalStore?.requestActions.conversationSummaries.getConversationSummaryState(item.conv.id)?.summary ?? item.conv)
    if (!conv || !isConversationArchivable(conv)) return
    const nextArchived = !isConversationArchived(conv)
    try {
      await executeSingleArchiveWithUndo({
        conversation: conv, targetArchived: nextArchived, ...archiveUndoContext(externalStore, true), pushNotice: showFeedback, t,
      })
    } catch (err: unknown) {
      showFeedback({ type: 'notification', level: 'error', title: nextArchived ? t('conv.row.archiveFailed') : t('conv.row.restoreFailed'), body: t('conv.row.errorBody', { id: conv.id, error: errorText(err) }) })
    }
  }, [showFeedback, externalStore, t])

  const copyTextFromOmnibox = useCallback((text: string) => {
    void copyToClipboard(text).then((ok) => showFeedback({
      type: 'notification', level: ok ? 'success' : 'error',
      title: t(ok ? 'modals.omnibox.action.copiedPath' : 'conv.message.copyFailed'),
    }))
  }, [showFeedback, t])

  const openDirectoryTarget = useCallback((target: ResolvedTarget) => {
    navigateAfterClose(() => actions.openTarget(target, { history: 'push' }))
  }, [actions.openTarget, navigateAfterClose])

  const handleCloseAutoFocus = useCallback((event: Event) => {
    if (skipCloseAutoFocusRef.current) { skipCloseAutoFocusRef.current = false; event.preventDefault() }
  }, [])

  return {
    search, directSearchPending: directId !== null && directResult === undefined, directSearchFailed: directResult?.loadError !== undefined, primaryTarget, close,
    feedback, runFeedbackAction, activePanel, activeSurface, activeSurfaceSpec: domainCatalog.activeSurfaceSpec, background,
    activeConversation, scopedPluginCommands, invokePluginCommand,
    ...view, hasMoreLocal: view.hasMoreLocal || search.moreConversationMatches, activityHighestTone,
    previewCmd, setPreviewCmd, pendingConfirmAction, confirmActionPending,
    confirmPendingAction, cancelPendingAction, openShortcutsModal, executeItem, closeWorkspaceTabFromOmnibox,
    renameConversationFromOmnibox, toggleArchiveConversationFromOmnibox, dismissItemIndicatorFromOmnibox,
    markAllDoneActivityReadFromOmnibox, copyTextFromOmnibox, openDirectoryTarget, handleCloseAutoFocus,
  }
}
