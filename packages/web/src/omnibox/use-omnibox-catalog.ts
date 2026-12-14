/**
 * Assembles all 0ms synchronous domain contributor modules + async search/suggest
 * results into the ranked context-aware Omnibox view and executes typed `OmniboxIntent`
 * actions cleanly.
 *
 * Subscribes strictly to narrow domain store hooks (never `useHelmxStore()`) so
 * high-frequency `conversation.live` updates cause zero re-renders of the modal.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  resolveLocalizedText,
  type OmniboxPluginHit,
  type OmniboxSurfaceContext,
} from '@helmx/protocol/browser'
import {
  buildAsyncMessageItems,
  type OmniboxMessageHit,
} from '../conversation/omnibox-contributor.js'
import { isConversationArchived } from '../conversation/archive-model.js'
import { openWorkspaceFileVerified } from '../conversation/preview-modal/workspace-file-opener.js'
import { openStandbyWithFocus } from '../conversation/standby-focus.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { conversationsApi } from '../lib/api.js'
import {
  commandActionPluginId,
  commandsForConversation,
  type QualifiedCommand,
} from '../lib/commands-model.js'
import { activeTargetForPanel, resolveFocusedPanel } from '../lib/panel-focus.js'
import {
  useAuthConnection,
  useCatalogActions,
  useConversationBackgroundSlice,
  useConversations,
  useCredentials,
  useGroupedUi,
  useHelmxExternalStore,
  useLocationTargets,
  useModels,
  useNodes,
  usePluginConfigCatalog,
  usePlugins,
  useProfilesSlice,
  useProviders,
  useRightStage,
  useSidebarCollapsed,
  useSkills,
  useStoreActions,
  useTemplates,
  useThemePreferencesState,
  useWorkbenchState,
  useWorkspaceTabs,
} from '../lib/store-context.js'
import type { StatusLightTone } from '@helmx/ui'
import type { ResolvedTarget } from '../lib/types.js'
import { executeMarkAllDoneActivityRead, executeOmniboxDismissAction } from '../shell/activity-dismiss.js'
import { buildGlobalActivityScopeItems } from '../shell/activity-model.js'
import { executeSingleArchiveWithUndo } from '../shell/archive-ops.js'
import { collectEnabledPluginIds } from '../shell/conversation-status-model.js'
import { isConversationArchivable } from '../shell/sidebar-model.js'
import type { HelmxShortcutDetail } from '../shell/shortcuts-model.js'
import { useGlobalActivity } from '../shell/use-global-activity.js'
import type { OmniboxActiveSurfaceSpec } from './domain-module.js'
import { collectOmniboxDomainCatalog } from './domain-registry.js'
import { loadFrecencyEntries, recordFrecencyUse, type FrecencyEntry } from './frecency.js'
import { resolveOmniboxItemDismissAction } from './item-helpers.js'
import { buildAsyncPluginResourceItems } from './plugin-resources.js'
import { clearOmniboxQueryHistory, recordOmniboxQueryHistory } from './query-history.js'
import { buildOmniboxView } from './ranker.js'
import { clearOmniboxSuggestCache } from './use-omnibox-search.js'
import { resolveOmniboxSurfaceContext } from './surface-protocol.js'
import {
  resolveIntentNavigation,
  type OmniboxItem,
  type OmniboxPluginActionIntent,
  type OmniboxPreviewCommand,
  type OmniboxScope,
  type OmniboxScopeCounts,
  type OmniboxSection,
  type ParsedOmniboxQuery,
} from './types.js'
import { buildAsyncWorkspaceFileItems, type OmniboxWorkspaceFileHit } from './workspace-files.js'

const HELMX_SHORTCUT_EVENT = 'helmx:shortcut' as const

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

export interface ExecuteOmniboxItemOptions {
  forceSplit?: boolean
  secondary?: boolean
}

export interface OmniboxCatalog {
  close: () => void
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
  onClose,
  query,
  scope,
  contextOnly,
  expanded = false,
  asyncMessages,
  asyncPluginHits,
  asyncWorkspaceFiles = [],
  asyncSuggestHits,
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
  const providers = useProviders()
  const credentials = useCredentials()
  const models = useModels()
  const skills = useSkills()
  const templates = useTemplates()
  const nodes = useNodes()
  const catalogActions = useCatalogActions(authenticated)
  const pluginConfigCatalog = usePluginConfigCatalog()
  const workspaceTabs = useWorkspaceTabs()
  const { summary: globalActivity } = useGlobalActivity()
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
  const prevTabsSnapRef = useRef({
    activeKey: workspaceTabs.strip.activeKey,
    count: workspaceTabs.strip.tabs.length,
  })

  const background = backgroundSnapshot.byConversation
  useEffect(() => {
    if (!authenticated) {
      clearOmniboxQueryHistory()
      clearOmniboxSuggestCache()
      return
    }
    for (const ref of badgeDocs) {
      if (pendingBadgeDocs.has(`${ref.pluginId}/${ref.doc}`)) {
        void actions.ensurePluginDoc(ref.pluginId, ref.doc)
      }
    }
  }, [badgeDocs, pendingBadgeDocs, authenticated, actions.ensurePluginDoc])

  const close = useCallback(() => onClose(), [onClose])

  const activePanel = resolveFocusedPanel(focusedPanel ?? 'primary', rightOpen)
  const activeTarget = activeTargetForPanel(primaryTarget, rightTarget, activePanel, rightOpen)
  const enabledPluginIds = useMemo(() => collectEnabledPluginIds(plugins), [plugins])
  const activeConversation = useMemo(
    () =>
      activeTarget.kind === 'conversation'
        ? conversations.find((c) => c.id === activeTarget.conversationId)
        : undefined,
    [activeTarget, conversations],
  )
  const activeSurface = useMemo(
    () => resolveOmniboxSurfaceContext(activeTarget, activeConversation),
    [activeTarget, activeConversation],
  )

  const openShortcutsModal = useCallback(() => {
    skipCloseAutoFocusRef.current = true
    actions.setActiveModal({ kind: 'shortcuts' })
  }, [actions.setActiveModal])

  const openActivityModal = useCallback(() => {
    skipCloseAutoFocusRef.current = true
    actions.setActiveModal({ kind: 'command-palette', initialScope: 'activity' })
  }, [actions.setActiveModal])

  const invokePluginCommand = useCallback(
    (cmd: QualifiedCommand) => {
      if (
        cmd.spec.acceptsArgs === true ||
        (cmd.spec.actionId === undefined && cmd.spec.target?.trim().startsWith('command:') === true)
      ) {
        skipCloseAutoFocusRef.current = true
        const detail: HelmxShortcutDetail = {
          action: 'run-plugin-command',
          panel: activePanel,
          pluginId: cmd.pluginId,
          commandId: cmd.spec.id,
          source: 'palette',
        }
        window.dispatchEvent(new CustomEvent<HelmxShortcutDetail>(HELMX_SHORTCUT_EVENT, { detail }))
        return
      }
      if (!cmd.spec.actionId) return
      void actions
        .invokePluginAction(commandActionPluginId(cmd), cmd.spec.actionId, cmd.spec.input, activeConversation?.id)
        .then(() =>
          actions.pushNotice({
            type: 'notification',
            level: 'info',
            title: t('modals.palette.cmdExecuted'),
            body: resolveLocalizedText(cmd.spec.title, locale),
          }),
        )
        .catch((err: unknown) =>
          actions.pushNotice({
            type: 'notification',
            level: 'error',
            title: t('modals.palette.cmdFailed'),
            body: err instanceof Error ? err.message : String(err),
          }),
        )
    },
    [actions, activePanel, locale, activeConversation?.id, t],
  )

  const scopedPluginCommands = useMemo(
    () => commandsForConversation(groupedUi.commands, activeConversation),
    [groupedUi.commands, activeConversation],
  )
  const localePref = storeLocalePref ?? 'auto'
  const openTargetRaw = useCallback((target: string) => actions.openTarget(target), [actions.openTarget])
  const openWorkspaceTabKeys = useMemo(
    () => new Set(workspaceTabs.strip.tabs.map((tab) => tab.key)),
    [workspaceTabs.strip.tabs],
  )
  const reopenableWorkspaceTab = useMemo(
    () => workspaceTabs.recentlyClosed.find((entry) => !openWorkspaceTabKeys.has(entry.key)) ?? null,
    [workspaceTabs.recentlyClosed, openWorkspaceTabKeys],
  )

  const domainCatalog = useMemo(
    () =>
      collectOmniboxDomainCatalog({
        activeTarget,
        activePanel,
        activeSurface,
        activeConversation,
        workbenchOpen,
        rightOpen,
        rightLocked,
        rightCollapsedTabCount: !rightOpen ? rightStage.tabs.length : 0,
        sidebarCollapsed,
        themePreference,
        localePref,
        quietNotifyEnabled,
        conversations,
        background,
        profiles,
        templates,
        providers,
        credentials,
        models,
        skills,
        nodes,
        plugins,
        enabledPluginIds,
        actions: catalogActions,
        pluginConfigCatalog,
        groupedUi,
        scopedPluginCommands,
        workspaceTabs,
        openWorkspaceTabKeys,
        reopenableWorkspaceTab,
        globalActivity,
        primaryTarget,
        locale,
        t,
        setWorkbenchOpen: actions.setWorkbenchOpen,
        closeRightStage: actions.closeRightStage,
        expandRightStage: actions.expandRightStage,
        toggleRightLocked: actions.toggleRightLocked,
        moveWorkspaceTabToRightStage: actions.moveWorkspaceTabToRightStage,
        reopenLastClosedWorkspaceTab: actions.reopenLastClosedWorkspaceTab,
        onInvokePluginCommand: invokePluginCommand,
        openTargetRaw,
        openShortcuts: openShortcutsModal,
        openActivity: openActivityModal,
        toggleSidebarCollapsed: actions.toggleSidebarCollapsed,
        toggleTheme: actions.toggleTheme,
        setLocalePreference: actions.setLocalePreference,
        setLocale: actions.setLocale,
        setQuietNotify: actions.setQuietNotify,
      }),
    [
      activeTarget,
      activePanel,
      activeSurface,
      activeConversation,
      workbenchOpen,
      rightOpen,
      rightLocked,
      rightStage.tabs.length,
      sidebarCollapsed,
      themePreference,
      localePref,
      quietNotifyEnabled,
      conversations,
      background,
      profiles,
      templates,
      providers,
      credentials,
      models,
      skills,
      nodes,
      plugins,
      enabledPluginIds,
      catalogActions,
      pluginConfigCatalog,
      groupedUi,
      scopedPluginCommands,
      workspaceTabs,
      openWorkspaceTabKeys,
      reopenableWorkspaceTab,
      globalActivity,
      primaryTarget,
      locale,
      t,
      actions,
      invokePluginCommand,
      openTargetRaw,
      openShortcutsModal,
      openActivityModal,
    ],
  )

  const rawActivityItems = useMemo(
    () =>
      buildGlobalActivityScopeItems(globalActivity, {
        conversations,
        workspaceTabs,
        t,
      }),
    [globalActivity, conversations, workspaceTabs, t],
  )

  useEffect(() => {
    setOptimisticallyDismissedIds((prev) => {
      if (prev.size === 0) return prev
      const liveIds = new Set(rawActivityItems.map((item) => item.id))
      let changed = false
      const next = new Set<string>()
      for (const id of prev) {
        if (liveIds.has(id)) {
          next.add(id)
        } else {
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [rawActivityItems])

  const activityItems = useMemo(
    () =>
      optimisticallyDismissedIds.size === 0
        ? rawActivityItems
        : rawActivityItems.filter((item) => !optimisticallyDismissedIds.has(item.id)),
    [rawActivityItems, optimisticallyDismissedIds],
  )
  const activityHighestTone = activityItems[0]?.activity?.statusTone ?? null

  const asyncMessageItems = useMemo(
    () => buildAsyncMessageItems(asyncMessages, conversations, t, activeConversation?.id),
    [asyncMessages, conversations, t, activeConversation?.id],
  )
  const asyncPluginItems = useMemo(
    () => buildAsyncPluginResourceItems(asyncPluginHits, conversations, plugins, locale, groupedUi.screens),
    [asyncPluginHits, conversations, plugins, locale, groupedUi.screens],
  )
  const asyncFileItems = useMemo(
    () => buildAsyncWorkspaceFileItems(asyncWorkspaceFiles, activeConversation, t),
    [asyncWorkspaceFiles, activeConversation, t],
  )
  const asyncSuggestItems = useMemo(
    () => buildAsyncPluginResourceItems(asyncSuggestHits, conversations, plugins, locale, groupedUi.screens),
    [asyncSuggestHits, conversations, plugins, locale, groupedUi.screens],
  )

  const view = useMemo(
    () =>
      buildOmniboxView({
        query,
        scope,
        contextOnly,
        expanded,
        activeSurface,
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
        asyncPluginItems,
        asyncFileItems,
        asyncMessageItems,
        asyncSuggestItems,
        frecencyEntries,
        formatMatchedModelSubtitle: (modelName, currentSubtitle) => {
          const note = t('modals.omnibox.matchedModel', { model: modelName })
          return currentSubtitle !== undefined && currentSubtitle !== '' ? `${note} · ${currentSubtitle}` : note
        },
        formatSurfaceSectionTitle: (label) => t('modals.omnibox.surfaceSectionTitle', { label }),
        formatFilterToSurfaceLabel: (label) => t('modals.omnibox.filterToSurface', { label }),
        formatOverviewFilterLabel: () => t('modals.omnibox.filterInOverview'),
        formatActivityOverviewLabel: () => t('shell.activity.openOverview'),
        formatActivityMarkAllReadLabel: () => t('shell.activity.markAllDoneRead'),
      }),
    [
      query,
      scope,
      contextOnly,
      expanded,
      activeSurface,
      domainCatalog,
      activityItems,
      asyncPluginItems,
      asyncFileItems,
      asyncMessageItems,
      asyncSuggestItems,
      frecencyEntries,
      t,
    ],
  )

  const runPluginSecondaryAction = useCallback(
    async (intent: OmniboxPluginActionIntent): Promise<void> => {
      try {
        await actions.invokePluginAction(intent.pluginId, intent.actionId, intent.input)
        if (intent.successNotice !== undefined) {
          actions.pushNotice({
            type: 'notification',
            level: 'info',
            title: intent.successNotice,
          })
        }
      } catch (err: unknown) {
        actions.pushNotice({
          type: 'notification',
          level: 'error',
          title: t('modals.palette.cmdFailed'),
          body: err instanceof Error ? err.message : String(err),
        })
      }
    },
    [actions, t],
  )

  const confirmPendingAction = useCallback(() => {
    if (pendingConfirmAction === null || confirmInFlightRef.current) return
    const targetAction = pendingConfirmAction
    confirmInFlightRef.current = true
    setConfirmActionPending(true)
    void runPluginSecondaryAction(targetAction).finally(() => {
      confirmInFlightRef.current = false
      setConfirmActionPending(false)
      setPendingConfirmAction(null)
      close()
    })
  }, [pendingConfirmAction, runPluginSecondaryAction, close])

  const cancelPendingAction = useCallback(() => {
    if (confirmInFlightRef.current) return
    setPendingConfirmAction(null)
  }, [])

  const executeItem = useCallback(
    (item: OmniboxItem, options?: ExecuteOmniboxItemOptions) => {
      const intent =
        options?.secondary === true && item.secondaryAction !== undefined
          ? item.secondaryAction.intent
          : item.intent

      if (query.trim() !== '') {
        recordOmniboxQueryHistory(query)
      }
      if (item.recentEligible === true) {
        setFrecencyEntries((prev) => recordFrecencyUse(prev, item.id))
      }
      if (intent.type === 'preview') {
        setPreviewCmd({ pluginId: intent.pluginId, spec: intent.spec })
        return
      }
      if (intent.type === 'workspace-file') {
        skipCloseAutoFocusRef.current = true
        close()
        void openWorkspaceFileVerified(
          {
            conversationId: intent.conversationId,
            path: intent.path,
            ...(intent.startLine !== undefined ? { startLine: intent.startLine } : {}),
            ...(intent.endLine !== undefined ? { endLine: intent.endLine } : {}),
            mode: options?.forceSplit === true ? 'pinned' : 'preview',
          },
          {
            openFilePreview: actions.openFilePreview,
            pushNotice: actions.pushNotice,
            t,
          },
        )
        return
      }
      if (intent.type === 'plugin-action') {
        if (intent.confirm !== undefined) {
          skipCloseAutoFocusRef.current = true
          setPendingConfirmAction(intent)
          return
        }
        close()
        void runPluginSecondaryAction(intent)
        return
      }
      if (intent.type === 'workbench') {
        skipCloseAutoFocusRef.current = true
        close()
        actions.openRightWorkbench({
          tab: intent.tab,
          ...(intent.conversationId !== undefined ? { conversationId: intent.conversationId } : {}),
          ...(intent.params !== undefined ? { params: intent.params } : {}),
        })
        return
      }

      const nav = resolveIntentNavigation(intent, activePanel, options?.forceSplit === true)
      if (nav !== null) {
        skipCloseAutoFocusRef.current = true
        const opts =
          nav.split || nav.highlightEntryId !== undefined
            ? {
                ...(nav.split ? { split: true } : {}),
                ...(nav.highlightEntryId !== undefined ? { highlightEntryId: nav.highlightEntryId } : {}),
              }
            : undefined
        if (nav.target.kind === 'agent') {
          openStandbyWithFocus(
            { panel: nav.split ? 'split' : 'primary', profileId: nav.target.profileId },
            () => {
              close()
              actions.openTarget(nav.target, opts)
            },
          )
          return
        }
        close()
        actions.openTarget(nav.target, opts)
        if (nav.focusAnchor !== undefined) actions.focusSearchAnchor(nav.focusAnchor)
        return
      }

      if (intent.type === 'activate-tab') {
        skipCloseAutoFocusRef.current = true
        close()
        actions.activateWorkspaceTab(intent.tabKey)
      } else if (intent.type === 'reopen-closed-tab') {
        skipCloseAutoFocusRef.current = true
        close()
        actions.reopenClosedWorkspaceTab(intent.tabKey)
      } else if (intent.type === 'run') {
        if (intent.skipCloseAutoFocus) skipCloseAutoFocusRef.current = true
        close()
        intent.run()
      }
    },
    [actions, activePanel, close, query, runPluginSecondaryAction],
  )

  // Dismiss Omnibox cleanly when a dirty-tab close guard vetoes and activates that tab.
  useEffect(() => {
    const activeKey = workspaceTabs.strip.activeKey
    const tabCount = workspaceTabs.strip.tabs.length
    const prev = prevTabsSnapRef.current
    prevTabsSnapRef.current = { activeKey, count: tabCount }
    const pendingKey = pendingCloseTabKeyRef.current
    if (pendingKey === null) return
    const activeTab = workspaceTabs.strip.tabs.find((tab) => tab.key === activeKey)
    if (
      pendingKey === activeKey ||
      (prev.activeKey !== activeKey && prev.count === tabCount && activeTab?.dirty === true)
    ) {
      pendingCloseTabKeyRef.current = null
      close()
    } else if (!workspaceTabs.strip.tabs.some((tab) => tab.key === pendingKey)) {
      pendingCloseTabKeyRef.current = null
    }
  }, [workspaceTabs.strip.activeKey, workspaceTabs.strip.tabs, close])

  const closeWorkspaceTabFromOmnibox = useCallback(
    (tabKey: string) => {
      const targetTab = workspaceTabs.strip.tabs.find((tab) => tab.key === tabKey)
      if (targetTab === undefined || targetTab.fixed === true) return
      if (targetTab.dirty === true && tabKey === workspaceTabs.strip.activeKey) {
        pendingCloseTabKeyRef.current = null
        close()
      } else {
        pendingCloseTabKeyRef.current = tabKey
      }
      actions.closeWorkspaceTab(tabKey)
    },
    [workspaceTabs.strip.tabs, workspaceTabs.strip.activeKey, actions.closeWorkspaceTab, close],
  )

  const renameConversationFromOmnibox = useCallback(
    async (item: OmniboxItem, nextTitle: string): Promise<boolean> => {
      const conv = item.conv
      const trimmed = nextTitle.trim()
      if (conv === undefined || trimmed === '') return false
      if (trimmed === conv.title) return true
      try {
        await conversationsApi.patch(conv.id, { title: trimmed })
        actions.pushNotice({
          type: 'notification',
          level: 'info',
          title: t('conv.pane.conversationRenamed'),
          target: { kind: 'conversation', conversationId: conv.id },
        })
        return true
      } catch (err: unknown) {
        actions.pushNotice({
          type: 'notification',
          level: 'error',
          title: t('conv.pane.actionFailedTitle', { title: t('modals.omnibox.action.rename') }),
          body: err instanceof Error ? err.message : String(err),
          target: { kind: 'conversation', conversationId: conv.id },
        })
        return false
      }
    },
    [actions, t],
  )

  const toggleArchiveConversationFromOmnibox = useCallback(
    async (item: OmniboxItem): Promise<void> => {
      const conv = item.conv
      if (conv === undefined || !isConversationArchivable(conv)) return
      const nextArchived = !isConversationArchived(conv)
      try {
        await executeSingleArchiveWithUndo({
          conversation: conv,
          targetArchived: nextArchived,
          getConversation: externalStore?.getConversationSummary,
          pushNotice: actions.pushNotice,
          t,
        })
      } catch (err: unknown) {
        actions.pushNotice({
          type: 'notification',
          level: 'error',
          title: nextArchived ? t('conv.row.archiveFailed') : t('conv.row.restoreFailed'),
          body: t('conv.row.errorBody', {
            id: conv.id,
            error: err instanceof Error ? err.message : String(err),
          }),
        })
      }
    },
    [actions, externalStore, t],
  )

  const copyTextFromOmnibox = useCallback(
    (text: string) => {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(text).then(
          () => {
            actions.pushNotice({
              type: 'notification',
              level: 'info',
              title: t('modals.omnibox.action.copiedPath'),
              body: text,
            })
          },
          () => {},
        )
      }
    },
    [actions, t],
  )

  const dismissItemIndicatorFromOmnibox = useCallback(
    async (item: OmniboxItem): Promise<void> => {
      const action = resolveOmniboxItemDismissAction(item)
      if (action === null) return
      const key = item.id
      if (dismissInFlightRef.current.has(key)) return
      dismissInFlightRef.current.add(key)
      if (item.activity !== undefined) {
        setOptimisticallyDismissedIds((prev) => {
          if (prev.has(key)) return prev
          const next = new Set(prev)
          next.add(key)
          return next
        })
      }
      try {
        const ok = await executeOmniboxDismissAction(action, {
          conversations,
          invokePluginAction: actions.invokePluginAction,
          pushNotice: actions.pushNotice,
          t,
        })
        if (!ok && item.activity !== undefined) {
          setOptimisticallyDismissedIds((prev) => {
            if (!prev.has(key)) return prev
            const next = new Set(prev)
            next.delete(key)
            return next
          })
        }
      } finally {
        dismissInFlightRef.current.delete(key)
      }
    },
    [conversations, actions.invokePluginAction, actions.pushNotice, t],
  )

  const markAllDoneActivityReadFromOmnibox = useCallback(async (): Promise<void> => {
    const doneItems = activityItems.filter(
      (item) => item.activity?.bucket === 'unread_done' && resolveOmniboxItemDismissAction(item) !== null,
    )
    if (doneItems.length === 0) return
    const batchKey = '__batch:mark-all-done-read__'
    if (dismissInFlightRef.current.has(batchKey)) return
    dismissInFlightRef.current.add(batchKey)
    const pendingIds = doneItems.map((item) => item.id)
    setOptimisticallyDismissedIds((prev) => {
      const next = new Set(prev)
      for (const id of pendingIds) next.add(id)
      return next
    })
    try {
      const failedIds = await executeMarkAllDoneActivityRead(activityItems, {
        conversations,
        invokePluginAction: actions.invokePluginAction,
        pushNotice: actions.pushNotice,
        t,
      })
      if (failedIds.length > 0) {
        const failedSet = new Set(failedIds)
        setOptimisticallyDismissedIds((prev) => {
          const next = new Set(prev)
          for (const id of failedSet) next.delete(id)
          return next
        })
      }
    } finally {
      dismissInFlightRef.current.delete(batchKey)
    }
  }, [activityItems, conversations, actions.invokePluginAction, actions.pushNotice, t])

  const openDirectoryTarget = useCallback(
    (target: ResolvedTarget) => {
      skipCloseAutoFocusRef.current = true
      close()
      actions.openTarget(target, { history: 'push' })
    },
    [actions.openTarget, close],
  )

  const handleCloseAutoFocus = useCallback((event: Event) => {
    if (skipCloseAutoFocusRef.current) {
      skipCloseAutoFocusRef.current = false
      event.preventDefault()
    }
  }, [])

  return {
    close,
    activePanel,
    activeSurface,
    activeSurfaceSpec: domainCatalog.activeSurfaceSpec,
    background,
    activeConversation,
    scopedPluginCommands,
    invokePluginCommand,
    parsed: view.parsed,
    effectiveScope: view.effectiveScope,
    effectiveContextOnly: view.effectiveContextOnly,
    sections: view.sections,
    rows: view.rows,
    scopeCounts: view.scopeCounts,
    activityHighestTone,
    hasMoreLocal: view.hasMoreLocal,
    previewCmd,
    setPreviewCmd,
    pendingConfirmAction,
    confirmActionPending,
    confirmPendingAction,
    cancelPendingAction,
    openShortcutsModal,
    executeItem,
    closeWorkspaceTabFromOmnibox,
    renameConversationFromOmnibox,
    toggleArchiveConversationFromOmnibox,
    dismissItemIndicatorFromOmnibox,
    markAllDoneActivityReadFromOmnibox,
    copyTextFromOmnibox,
    openDirectoryTarget,
    handleCloseAutoFocus,
  }
}
