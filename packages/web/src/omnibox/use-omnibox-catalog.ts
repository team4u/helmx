import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { OmniboxPluginHit, OmniboxSurfaceContext } from '@helmx/protocol/browser'
import { copyToClipboard, type StatusLightTone } from '@helmx/ui'
import { buildAsyncMessageItems, type OmniboxMessageHit } from '../conversation/omnibox-contributor.js'
import { isConversationArchived } from '../conversation/archive-model.js'
import { openWorkspaceFileVerified } from '../conversation/preview-blob-hooks.js'
import { useLastCreatedProfileId } from '../profiles/last-created-profile.js'
import { openNewTopic } from '../shell/new-topic-navigation.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { conversationsApi } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'
import { commandsForConversation, executePluginSlashAction, type QualifiedCommand } from '../lib/commands-model.js'
import { focusedPaneShortcutScope } from '../lib/pane-shortcuts.js'
import { resolvedTargetForShortcutPanel, resolveFocusedPanel } from '../lib/panel-focus.js'
import {
  useAuthConnection, useCatalogActions, useConversationBackgroundSlice, useConversations,
  useCredentials, useGroupedUi, useHelmxExternalStore, useLocationTargets, useModels,
  useNodes, usePluginConfigCatalog, usePlugins, useProfilesSlice, useProviders,
  useRightStage, useSidebarCollapsed, useSkills, useStoreActions, useTemplates,
  useThemePreferencesState, useWorkbenchState, useWorkspaceTabs,
} from '../lib/store-context.js'
import type { HelmxStoreActions } from '../lib/helmx-store.js'
import type { ResolvedTarget } from '../lib/types.js'
import { executeMarkAllDoneActivityRead, executeOmniboxDismissAction } from '../shell/activity-dismiss.js'
import { buildGlobalActivityScopeItems } from '../shell/activity-model.js'
import { executeSingleArchiveWithUndo } from '../shell/archive-ops.js'
import { collectEnabledPluginIds } from '../shell/conversation-status-model.js'
import { isConversationArchivable } from '../shell/sidebar-model.js'
import { isPaneGroupTab, PaneActionsContext, splitPaneTargets, uniquePaneTargets } from '../shell/pane-actions.js'
import type { HelmxShortcutDetail } from '../shell/shortcuts-model.js'
import { useGlobalActivity } from '../shell/use-global-activity.js'
import type { OmniboxActiveSurfaceSpec } from './domain-module.js'
import { collectOmniboxDomainCatalog } from './domain-registry.js'
import { loadFrecencyEntries, recordFrecencyUse, type FrecencyEntry } from './frecency.js'
import { resolveOmniboxItemDismissAction } from './item-helpers.js'
import { buildAsyncPluginResourceItems } from './plugin-resources.js'
import { clearOmniboxQueryHistory, recordOmniboxQueryHistory } from './query-history.js'
import { buildOmniboxView } from './ranker.js'
import { resolveOmniboxSurfaceContext } from './surface-protocol.js'
import {
  resolveIntentNavigation, type OmniboxItem, type OmniboxPluginActionIntent,
  type OmniboxPreviewCommand, type OmniboxScope, type OmniboxScopeCounts,
  type OmniboxSection, type ParsedOmniboxQuery,
} from './types.js'
import { clearOmniboxSuggestCache } from './use-omnibox-search.js'
import { buildAsyncWorkspaceFileItems, type OmniboxWorkspaceFileHit } from './workspace-files.js'

const HELMX_SHORTCUT_EVENT = 'helmx:shortcut' as const
type OmniboxFeedback = Parameters<HelmxStoreActions['pushNotice']>[0]

export interface UseOmniboxCatalogOptions {
  onClose: () => void
  query: string
  scope: OmniboxScope
  contextOnly: boolean
  expanded?: boolean
  asyncMessages: ReadonlyArray<OmniboxMessageHit>
  asyncPluginHits: ReadonlyArray<OmniboxPluginHit>
  asyncWorkspaceFiles?: ReadonlyArray<OmniboxWorkspaceFileHit>
  asyncSuggestHits: ReadonlyArray<OmniboxPluginHit>
}

export interface ExecuteOmniboxItemOptions { forceSplit?: boolean; secondary?: boolean }

export interface OmniboxCatalog {
  close: () => void
  runPaneAction: (run: () => void) => void
  tileActivity?: () => void
  groupActive: boolean
  feedback: OmniboxFeedback | null
  runFeedbackAction: () => Promise<void>
  activePanel: ReturnType<typeof resolveFocusedPanel>
  activeSurface: OmniboxSurfaceContext
  activeSurfaceSpec: OmniboxActiveSurfaceSpec
  background: ReturnType<typeof useConversationBackgroundSlice>['snapshot']['byConversation']
  activeConversation: ReturnType<typeof useConversations>[number] | undefined
  scopedPluginCommands: QualifiedCommand[]
  invokePluginCommand: (cmd: QualifiedCommand) => void
  parsed: ParsedOmniboxQuery
  effectiveScope: OmniboxScope
  effectiveContextOnly: boolean
  sections: OmniboxSection[]
  rows: OmniboxItem[]
  scopeCounts: OmniboxScopeCounts
  activityHighestTone: StatusLightTone | null
  hasMoreLocal: boolean
  previewCmd: OmniboxPreviewCommand | null
  setPreviewCmd: (next: OmniboxPreviewCommand | null) => void
  pendingConfirmAction: OmniboxPluginActionIntent | null
  confirmActionPending: boolean
  confirmPendingAction: () => void
  cancelPendingAction: () => void
  openShortcutsModal: () => void
  executeItem: (item: OmniboxItem, options?: ExecuteOmniboxItemOptions) => void
  closeWorkspaceTabFromOmnibox: (tabKey: string) => void
  renameConversationFromOmnibox: (item: OmniboxItem, nextTitle: string) => Promise<boolean>
  toggleArchiveConversationFromOmnibox: (item: OmniboxItem) => Promise<void>
  dismissItemIndicatorFromOmnibox: (item: OmniboxItem) => Promise<void>
  markAllDoneActivityReadFromOmnibox: () => Promise<void>
  copyTextFromOmnibox: (text: string) => void
  openDirectoryTarget: (target: ResolvedTarget) => void
  handleCloseAutoFocus: (event: Event) => void
}

export function useOmniboxCatalog({
  onClose, query, scope, contextOnly, expanded = false,
  asyncMessages, asyncPluginHits, asyncWorkspaceFiles = [], asyncSuggestHits,
}: UseOmniboxCatalogOptions): OmniboxCatalog {
  const conversations = useConversations()
  const { authenticated } = useAuthConnection()
  const { primaryTarget, rightTarget, rightOpen, rightLocked, focusedPanel } = useLocationTargets()
  const rightStage = useRightStage()
  const { workbenchOpen } = useWorkbenchState()
  const sidebarCollapsed = useSidebarCollapsed()
  const { themePreference, localePreference: storeLocalePref, quietNotifyEnabled } = useThemePreferencesState()
  const groupedUi = useGroupedUi()
  const plugins = usePlugins()
  const { badgeDocs, pendingBadgeDocs, snapshot: backgroundSnapshot } = useConversationBackgroundSlice()
  const { profiles } = useProfilesSlice()
  const lastCreatedProfileId = useLastCreatedProfileId()
  const providers = useProviders()
  const credentials = useCredentials()
  const models = useModels()
  const skills = useSkills()
  const templates = useTemplates()
  const nodes = useNodes()
  const catalogActions = useCatalogActions(authenticated)
  const pluginConfigCatalog = usePluginConfigCatalog()
  const workspaceTabs = useWorkspaceTabs()
  const paneActions = useContext(PaneActionsContext)
  const groupActive = isPaneGroupTab(workspaceTabs.strip.activeKey)
  const globalActivity = useGlobalActivity()
  const externalStore = useHelmxExternalStore()
  const actions = useStoreActions()
  const { locale, t } = useWebLocale()

  const [previewCmd, setPreviewCmd] = useState<OmniboxPreviewCommand | null>(null)
  const [pendingConfirmAction, setPendingConfirmAction] = useState<OmniboxPluginActionIntent | null>(null)
  const [confirmActionPending, setConfirmActionPending] = useState(false)
  const confirmInFlightRef = useRef(false)
  const [optimisticallyDismissedIds, setOptimisticallyDismissedIds] = useState<ReadonlySet<string>>(() => new Set())
  const dismissInFlightRef = useRef<Set<string>>(new Set())
  const [frecencyEntries, setFrecencyEntries] = useState<FrecencyEntry[]>(() => loadFrecencyEntries())
  const skipCloseAutoFocusRef = useRef(false)
  const pendingCloseTabKeyRef = useRef<string | null>(null)
  const prevTabsSnapRef = useRef({ activeKey: workspaceTabs.strip.activeKey, count: workspaceTabs.strip.tabs.length })

  const background = backgroundSnapshot.byConversation
  useEffect(() => {
    if (!authenticated) { clearOmniboxQueryHistory(); clearOmniboxSuggestCache(); return }
    for (const ref of badgeDocs) {
      if (pendingBadgeDocs.has(`${ref.pluginId}/${ref.doc}`)) void actions.ensurePluginDoc(ref.pluginId, ref.doc)
    }
  }, [badgeDocs, pendingBadgeDocs, authenticated, actions.ensurePluginDoc])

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
  const runPaneAction = useCallback((run: () => void) => {
    skipCloseAutoFocusRef.current = true
    close()
    run()
  }, [close])
  const paneScope = externalStore ? focusedPaneShortcutScope(externalStore) : undefined
  const activePaneId = paneScope?.id
  const activePanel = paneScope ? 'primary' : resolveFocusedPanel(focusedPanel ?? 'primary', rightOpen)
  const paneTarget = paneScope?.target
  const activeTarget = useMemo(
    () => resolvedTargetForShortcutPanel(primaryTarget, rightTarget, activePanel, rightOpen, paneTarget),
    [paneTarget, primaryTarget, rightTarget, activePanel, rightOpen],
  )
  const enabledPluginIds = useMemo(() => collectEnabledPluginIds(plugins), [plugins])
  const activeConversation = useMemo(
    () => {
      const frame = paneTarget ?? activeTarget
      return frame.kind === 'conversation' ? conversations.find((c) => c.id === frame.conversationId) : undefined
    },
    [activeTarget, conversations, paneTarget],
  )
  const activeSurface = useMemo(() => resolveOmniboxSurfaceContext(activeTarget, activeConversation), [activeTarget, activeConversation])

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
      const detail: HelmxShortcutDetail = { action: 'run-plugin-command', panel: activePanel, ...(activePaneId ? { paneId: activePaneId } : {}), pluginId: cmd.pluginId, commandId: cmd.spec.id, source: 'palette' }
      window.dispatchEvent(new CustomEvent<HelmxShortcutDetail>(HELMX_SHORTCUT_EVENT, { detail }))
      return
    }
    if (!cmd.spec.actionId) return
    void executePluginSlashAction(cmd, {
      invokePluginAction: actions.invokePluginAction, pushNotice: actions.pushNotice, locale, t, conversationId: activeConversation?.id,
    }).catch(() => { /* The command reports its own failure. */ })
  }, [actions, activePanel, activePaneId, locale, activeConversation?.id, t])

  const scopedPluginCommands = useMemo(() => commandsForConversation(groupedUi.commands, activeConversation), [groupedUi.commands, activeConversation])
  const localePref = storeLocalePref ?? 'auto'
  const openTargetRaw = useCallback((target: string) => actions.openTarget(target), [actions.openTarget])
  const openWorkspaceTabKeys = useMemo(() => new Set(workspaceTabs.strip.tabs.map((tab) => tab.key)), [workspaceTabs.strip.tabs])
  const reopenableWorkspaceTab = useMemo(() => workspaceTabs.recentlyClosed.find((e) => !openWorkspaceTabKeys.has(e.key)) ?? null, [workspaceTabs.recentlyClosed, openWorkspaceTabKeys])

  const convertPaneTargets = useMemo(() => paneActions && rightOpen
    ? splitPaneTargets(workspaceTabs, rightStage, groupedUi.screens, primaryTarget.kind === 'conversation' ? primaryTarget.conversationId : undefined)
    : [], [paneActions, rightOpen, workspaceTabs, rightStage, groupedUi.screens, primaryTarget])
  const setWorkbenchOpen = useCallback((open: boolean) => {
    if (paneScope) paneScope.workbench?.()
    else actions.setWorkbenchOpen(open)
  }, [actions, paneScope])

  const domainCatalog = useMemo(() => collectOmniboxDomainCatalog({
    activeTarget, activePanel, activePaneId, activeSurface, activeConversation, workbenchOpen, rightOpen, rightLocked,
    ...(paneActions ? { paneActions, convertPaneTargets } : {}),
    rightCollapsedTabCount: !rightOpen ? rightStage.tabs.length : 0, sidebarCollapsed, themePreference,
    localePref, quietNotifyEnabled, conversations, background, lastCreatedProfileId, profiles, templates, providers, credentials,
    models, skills, nodes, plugins, enabledPluginIds, actions: catalogActions, pluginConfigCatalog, groupedUi,
    scopedPluginCommands, workspaceTabs, openWorkspaceTabKeys, reopenableWorkspaceTab, globalActivity, primaryTarget,
    locale, t, setWorkbenchOpen, closeRightStage: actions.closeRightStage,
    expandRightStage: actions.expandRightStage, toggleRightLocked: actions.toggleRightLocked,
    moveWorkspaceTabToRightStage: actions.moveWorkspaceTabToRightStage, reopenLastClosedWorkspaceTab: actions.reopenLastClosedWorkspaceTab,
    onInvokePluginCommand: invokePluginCommand, openTargetRaw, openShortcuts: openShortcutsModal, openActivity: openActivityModal,
    toggleSidebarCollapsed: actions.toggleSidebarCollapsed, toggleTheme: actions.toggleTheme,
    setLocalePreference: actions.setLocalePreference, setLocale: actions.setLocale, setQuietNotify: actions.setQuietNotify,
  }), [
    activeTarget, activePanel, activePaneId, activeSurface, activeConversation, workbenchOpen, rightOpen, rightLocked,
    rightStage.tabs.length, sidebarCollapsed, themePreference, localePref, quietNotifyEnabled, conversations,
    background, lastCreatedProfileId, profiles, templates, providers, credentials, models, skills, nodes, plugins, enabledPluginIds,
    catalogActions, pluginConfigCatalog, groupedUi, scopedPluginCommands, workspaceTabs, openWorkspaceTabKeys,
    reopenableWorkspaceTab, globalActivity, primaryTarget, locale, t, actions, invokePluginCommand, openTargetRaw,
    openShortcutsModal, openActivityModal, setWorkbenchOpen, paneActions, convertPaneTargets,
  ])

  const rawActivityItems = useMemo(() => buildGlobalActivityScopeItems(globalActivity, { conversations, workspaceTabs, t }), [globalActivity, conversations, workspaceTabs, t])
  useEffect(() => {
    setOptimisticallyDismissedIds((prev) => {
      if (prev.size === 0) return prev
      const liveIds = new Set(rawActivityItems.map((i) => i.id))
      const next = new Set([...prev].filter((id) => liveIds.has(id)))
      return next.size === prev.size ? prev : next
    })
  }, [rawActivityItems])

  const activityItems = useMemo(
    () => (optimisticallyDismissedIds.size === 0 ? rawActivityItems : rawActivityItems.filter((i) => !optimisticallyDismissedIds.has(i.id))),
    [rawActivityItems, optimisticallyDismissedIds],
  )
  const activityHighestTone = activityItems[0]?.activity?.statusTone ?? null
  const activityTargets = useMemo(() => uniquePaneTargets(activityItems.flatMap(({ activity, intent }) => {
    if (activity?.bucket === 'unread_done') return []
    if (intent.type === 'navigate') return [intent.target]
    return intent.type === 'activate-tab' && intent.splitTarget ? [intent.splitTarget] : []
  }), groupedUi.screens), [activityItems, groupedUi.screens])

  const asyncMessageItems = useMemo(() => buildAsyncMessageItems(asyncMessages, conversations, t, activeConversation?.id), [asyncMessages, conversations, t, activeConversation?.id])
  const asyncPluginItems = useMemo(() => buildAsyncPluginResourceItems(asyncPluginHits, conversations, plugins, locale, groupedUi.screens), [asyncPluginHits, conversations, plugins, locale, groupedUi.screens])
  const asyncFileItems = useMemo(() => buildAsyncWorkspaceFileItems(asyncWorkspaceFiles, activeConversation, t), [asyncWorkspaceFiles, activeConversation, t])
  const asyncSuggestItems = useMemo(() => buildAsyncPluginResourceItems(asyncSuggestHits, conversations, plugins, locale, groupedUi.screens), [asyncSuggestHits, conversations, plugins, locale, groupedUi.screens])

  const view = useMemo(() => buildOmniboxView({
    query, scope, contextOnly, expanded, activeSurface,
    activeSurfaceSpec: domainCatalog.activeSurfaceSpec,
    activityItems,
    openTabItems: domainCatalog.openTabItems,
    closedTabItems: domainCatalog.closedTabItems,
    tabGroups: domainCatalog.tabGroups,
    contextItems: domainCatalog.contextItems,
    recentConversationItems: domainCatalog.recentConversationItems,
    pageItems: domainCatalog.pageItems,
    commandItems: domainCatalog.commandItems,
    conversationItems: domainCatalog.conversationItems,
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
  }), [query, scope, contextOnly, expanded, activeSurface, domainCatalog, activityItems, asyncPluginItems, asyncFileItems, asyncMessageItems, asyncSuggestItems, frecencyEntries, t])

  const runPluginSecondaryAction = useCallback(async (intent: OmniboxPluginActionIntent): Promise<void> => {
    try {
      await actions.invokePluginAction(intent.pluginId, intent.actionId, intent.input)
      if (intent.successNotice !== undefined) actions.pushNotice({ type: 'notification', level: intent.noticeLevel ?? 'success', title: intent.successNotice })
    } catch (err: unknown) {
      actions.pushNotice({ type: 'notification', level: 'error', title: t('modals.palette.cmdFailed'), body: err instanceof Error ? err.message : String(err) })
    }
  }, [actions, t])

  const confirmPendingAction = useCallback(() => {
    if (pendingConfirmAction === null || confirmInFlightRef.current) return
    confirmInFlightRef.current = true
    setConfirmActionPending(true)
    void runPluginSecondaryAction(pendingConfirmAction).finally(() => {
      confirmInFlightRef.current = false
      setConfirmActionPending(false)
      setPendingConfirmAction(null)
      close()
    })
  }, [pendingConfirmAction, runPluginSecondaryAction, close])

  const cancelPendingAction = useCallback(() => { if (!confirmInFlightRef.current) setPendingConfirmAction(null) }, [])

  const executeItem = useCallback((item: OmniboxItem, options?: ExecuteOmniboxItemOptions) => {
    const intent = options?.secondary === true && item.secondaryAction !== undefined ? item.secondaryAction.intent : item.intent
    const forceSplit = options?.forceSplit === true && !groupActive && !('tabKey' in intent && isPaneGroupTab(intent.tabKey))
    if (query.trim() !== '') recordOmniboxQueryHistory(query)
    if (item.recentEligible === true) setFrecencyEntries((prev) => recordFrecencyUse(prev, item.id))

    if (intent.type === 'preview') { setPreviewCmd({ pluginId: intent.pluginId, spec: intent.spec }); return }
    if (intent.type === 'workspace-file') {
      skipCloseAutoFocusRef.current = forceSplit
      close()
      void openWorkspaceFileVerified(
        { conversationId: intent.conversationId, path: intent.path, ...(intent.startLine !== undefined ? { startLine: intent.startLine } : {}), ...(intent.endLine !== undefined ? { endLine: intent.endLine } : {}), ...(forceSplit ? { mode: 'pinned' as const } : {}) },
        { openFilePreview: actions.openFilePreview, pushNotice: actions.pushNotice, t },
      )
      return
    }
    if (intent.type === 'plugin-action') {
      if (intent.confirm !== undefined) { skipCloseAutoFocusRef.current = true; setPendingConfirmAction(intent); return }
      close()
      void runPluginSecondaryAction(intent)
      return
    }
    if (intent.type === 'workbench') {
      skipCloseAutoFocusRef.current = true
      close()
      actions.openRightWorkbench({ tab: intent.tab, ...(intent.conversationId !== undefined ? { conversationId: intent.conversationId } : {}), ...(intent.params !== undefined ? { params: intent.params } : {}) })
      return
    }

    const nav = resolveIntentNavigation(intent, groupActive ? 'primary' : activePanel, forceSplit)
    if (nav !== null) {
      skipCloseAutoFocusRef.current = true
      const opts = nav.split || nav.highlightEntryId !== undefined
        ? { ...(nav.split ? { split: true } : {}), ...(nav.highlightEntryId !== undefined ? { highlightEntryId: nav.highlightEntryId } : {}) }
        : undefined
      if (nav.target.kind === 'agent') {
        openNewTopic({ target: nav.target, panel: nav.split ? 'split' : 'primary', openTarget: (target, openOpts) => { close(); actions.openTarget(target, openOpts) }, t, pushNotice: actions.pushNotice, getWorkspaceTabs: () => externalStore?.getWorkspaceTabs(), getRightStage: () => externalStore?.getRightStage() })
        return
      }
      close()
      actions.openTarget(nav.target, opts)
      if (nav.focusAnchor !== undefined) actions.focusSearchAnchor(nav.focusAnchor)
      return
    }
    if (intent.type === 'activate-tab') { skipCloseAutoFocusRef.current = true; close(); actions.activateWorkspaceTab(intent.tabKey) }
    else if (intent.type === 'reopen-closed-tab') { skipCloseAutoFocusRef.current = true; close(); actions.reopenClosedWorkspaceTab(intent.tabKey) }
    else if (intent.type === 'run') { if (intent.skipCloseAutoFocus) skipCloseAutoFocusRef.current = true; close(); intent.run() }
  }, [actions, activePanel, close, groupActive, query, runPluginSecondaryAction, t])

  useEffect(() => {
    const activeKey = workspaceTabs.strip.activeKey
    const tabCount = workspaceTabs.strip.tabs.length
    const prev = prevTabsSnapRef.current
    prevTabsSnapRef.current = { activeKey, count: tabCount }
    const pendingKey = pendingCloseTabKeyRef.current
    if (pendingKey === null) return
    const activeTab = workspaceTabs.strip.tabs.find((tab) => tab.key === activeKey)
    if (pendingKey === activeKey || (prev.activeKey !== activeKey && prev.count === tabCount && activeTab?.dirty === true)) {
      pendingCloseTabKeyRef.current = null
      close()
    } else if (!workspaceTabs.strip.tabs.some((tab) => tab.key === pendingKey)) {
      pendingCloseTabKeyRef.current = null
    }
  }, [workspaceTabs.strip.activeKey, workspaceTabs.strip.tabs, close])

  const closeWorkspaceTabFromOmnibox = useCallback((tabKey: string) => {
    const targetTab = workspaceTabs.strip.tabs.find((tab) => tab.key === tabKey)
    if (!targetTab || targetTab.fixed === true) return
    if (targetTab.dirty === true && tabKey === workspaceTabs.strip.activeKey) { pendingCloseTabKeyRef.current = null; close() }
    else pendingCloseTabKeyRef.current = tabKey
    actions.closeWorkspaceTab(tabKey)
  }, [workspaceTabs.strip.tabs, workspaceTabs.strip.activeKey, actions.closeWorkspaceTab, close])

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
      showFeedback({ type: 'notification', level: 'error', title: t('conv.pane.renameFailed'), body: err instanceof Error ? err.message : String(err), target: { kind: 'conversation', conversationId: conv.id } })
      return false
    }
  }, [showFeedback, t])

  const toggleArchiveConversationFromOmnibox = useCallback(async (item: OmniboxItem): Promise<void> => {
    const conv = item.conv
    if (!conv || !isConversationArchivable(conv)) return
    const nextArchived = !isConversationArchived(conv)
    try {
      await executeSingleArchiveWithUndo({ conversation: conv, targetArchived: nextArchived, getConversation: externalStore?.getConversationSummary, undoHistory: externalStore?.archiveUndoHistory, pushNotice: showFeedback, t })
    } catch (err: unknown) {
      showFeedback({ type: 'notification', level: 'error', title: nextArchived ? t('conv.row.archiveFailed') : t('conv.row.restoreFailed'), body: t('conv.row.errorBody', { id: conv.id, error: err instanceof Error ? err.message : String(err) }) })
    }
  }, [showFeedback, externalStore, t])

  const copyTextFromOmnibox = useCallback((text: string) => {
    void copyToClipboard(text).then((ok) => showFeedback({
      type: 'notification', level: ok ? 'success' : 'error',
      title: t(ok ? 'modals.omnibox.action.copiedPath' : 'conv.message.copyFailed'),
    }))
  }, [showFeedback, t])

  const mutateDismissed = (ids: ReadonlyArray<string>, add: boolean) => {
    setOptimisticallyDismissedIds((prev) => {
      const next = new Set(prev)
      for (const id of ids) if (add) next.add(id); else next.delete(id)
      return next.size === prev.size ? prev : next
    })
  }

  const dismissItemIndicatorFromOmnibox = useCallback(async (item: OmniboxItem): Promise<void> => {
    const action = resolveOmniboxItemDismissAction(item)
    if (!action || dismissInFlightRef.current.has(item.id)) return
    dismissInFlightRef.current.add(item.id)
    if (item.activity !== undefined) mutateDismissed([item.id], true)
    try {
      const ok = await executeOmniboxDismissAction(action, { conversations, invokePluginAction: actions.invokePluginAction, pushNotice: showFeedback, t })
      if (!ok && item.activity !== undefined) mutateDismissed([item.id], false)
    } finally { dismissInFlightRef.current.delete(item.id) }
  }, [conversations, actions.invokePluginAction, showFeedback, t])

  const markAllDoneActivityReadFromOmnibox = useCallback(async (): Promise<void> => {
    const doneItems = activityItems.filter((i) => i.activity?.bucket === 'unread_done' && resolveOmniboxItemDismissAction(i) !== null)
    const batchKey = '__batch:mark-all-done-read__'
    if (!doneItems.length || dismissInFlightRef.current.has(batchKey)) return
    dismissInFlightRef.current.add(batchKey)
    mutateDismissed(doneItems.map((i) => i.id), true)
    try {
      const failedIds = await executeMarkAllDoneActivityRead(activityItems, { conversations, invokePluginAction: actions.invokePluginAction, pushNotice: showFeedback, t })
      if (failedIds.length > 0) mutateDismissed(failedIds, false)
    } finally { dismissInFlightRef.current.delete(batchKey) }
  }, [activityItems, conversations, actions.invokePluginAction, showFeedback, t])

  const openDirectoryTarget = useCallback((target: ResolvedTarget) => {
    skipCloseAutoFocusRef.current = true
    close()
    actions.openTarget(target, { history: 'push' })
  }, [actions.openTarget, close])

  const handleCloseAutoFocus = useCallback((event: Event) => {
    if (skipCloseAutoFocusRef.current) { skipCloseAutoFocusRef.current = false; event.preventDefault() }
  }, [])

  return {
    close, runPaneAction, groupActive,
    ...(paneActions && activityTargets.length >= 2 ? { tileActivity: () => runPaneAction(() => paneActions.create(activityTargets)) } : {}),
    feedback, runFeedbackAction, activePanel, activeSurface, activeSurfaceSpec: domainCatalog.activeSurfaceSpec, background,
    activeConversation, scopedPluginCommands, invokePluginCommand,
    parsed: view.parsed, effectiveScope: view.effectiveScope, effectiveContextOnly: view.effectiveContextOnly,
    sections: view.sections, rows: view.rows, scopeCounts: view.scopeCounts, activityHighestTone,
    hasMoreLocal: view.hasMoreLocal, previewCmd, setPreviewCmd, pendingConfirmAction, confirmActionPending,
    confirmPendingAction, cancelPendingAction, openShortcutsModal, executeItem, closeWorkspaceTabFromOmnibox,
    renameConversationFromOmnibox, toggleArchiveConversationFromOmnibox, dismissItemIndicatorFromOmnibox,
    markAllDoneActivityReadFromOmnibox, copyTextFromOmnibox, openDirectoryTarget, handleCloseAutoFocus,
  }
}
