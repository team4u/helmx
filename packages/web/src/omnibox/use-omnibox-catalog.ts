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
import { openStandbyWithFocus } from '../conversation/standby-focus.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import {
  commandActionPluginId,
  commandsForConversation,
  type QualifiedCommand,
} from '../lib/commands-model.js'
import { activeTargetForPanel, resolveFocusedPanel } from '../lib/panel-focus.js'
import type { HelmxShortcutDetail } from '../shell/shortcuts-model.js'

const HELMX_SHORTCUT_EVENT = 'helmx:shortcut' as const
import {
  useAuthConnection,
  useCatalogActions,
  useConversationBackgroundSlice,
  useConversations,
  useCredentials,
  useGroupedUi,
  useLocationTargets,
  useModels,
  useNodes,
  usePluginConfigCatalog,
  usePlugins,
  useProfilesSlice,
  useProviders,
  useSidebarCollapsed,
  useSkills,
  useStoreActions,
  useTemplates,
  useThemePreferencesState,
  useWorkbenchState,
  useWorkspaceTabs,
} from '../lib/store-context.js'
import type { LocalePreference, ResolvedTarget } from '../lib/types.js'
import { collectEnabledPluginIds } from '../shell/conversation-status-model.js'
import type { OmniboxActiveSurfaceSpec } from './domain-module.js'
import { collectOmniboxDomainCatalog } from './domain-registry.js'
import { loadFrecencyEntries, recordFrecencyUse, type FrecencyEntry } from './frecency.js'
import { buildAsyncPluginResourceItems } from './plugin-resources.js'
import { buildOmniboxView } from './ranker.js'
import { resolveOmniboxSurfaceContext } from './surface-protocol.js'
import {
  resolveIntentNavigation,
  type OmniboxItem,
  type OmniboxPreviewCommand,
  type OmniboxScope,
  type OmniboxScopeCounts,
  type OmniboxSection,
  type ParsedOmniboxQuery,
} from './types.js'

export interface UseOmniboxCatalogOptions {
  onClose: () => void
  query: string
  scope: OmniboxScope
  contextOnly: boolean
  asyncMessages: ReadonlyArray<OmniboxMessageHit>
  asyncPluginHits: ReadonlyArray<OmniboxPluginHit>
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
  previewCmd: OmniboxPreviewCommand | null
  setPreviewCmd: (next: OmniboxPreviewCommand | null) => void
  openShortcutsModal: () => void
  executeItem: (item: OmniboxItem, options?: ExecuteOmniboxItemOptions) => void
  closeWorkspaceTabFromOmnibox: (tabKey: string) => void
  openDirectoryTarget: (target: ResolvedTarget) => void
  handleCloseAutoFocus: (event: Event) => void
}

export function useOmniboxCatalog({
  onClose,
  query,
  scope,
  contextOnly,
  asyncMessages,
  asyncPluginHits,
  asyncSuggestHits,
}: UseOmniboxCatalogOptions): OmniboxCatalog {
  const conversations = useConversations()
  const { authenticated } = useAuthConnection()
  const { primaryTarget, rightTarget, rightOpen, focusedPanel } = useLocationTargets()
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
  const catalogActions = useCatalogActions()
  const pluginConfigCatalog = usePluginConfigCatalog()
  const workspaceTabs = useWorkspaceTabs()
  const actions = useStoreActions()
  const { locale, t } = useWebLocale()

  const [previewCmd, setPreviewCmd] = useState<OmniboxPreviewCommand | null>(null)
  const [frecencyEntries, setFrecencyEntries] = useState<FrecencyEntry[]>(() => loadFrecencyEntries())
  const skipCloseAutoFocusRef = useRef(false)
  const pendingCloseTabKeyRef = useRef<string | null>(null)
  const prevTabsSnapRef = useRef<{ activeKey: string; count: number }>({
    activeKey: workspaceTabs.strip.activeKey,
    count: workspaceTabs.strip.tabs.length,
  })

  const background = backgroundSnapshot.byConversation
  useEffect(() => {
    if (!authenticated) return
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

  const activeConversation = useMemo(() => {
    if (activeTarget.kind !== 'conversation') return undefined
    return conversations.find((c) => c.id === activeTarget.conversationId)
  }, [activeTarget, conversations])

  const activeSurface = useMemo(
    () => resolveOmniboxSurfaceContext(activeTarget, activeConversation),
    [activeTarget, activeConversation],
  )

  const openShortcutsModal = useCallback(() => {
    skipCloseAutoFocusRef.current = true
    actions.setActiveModal({ kind: 'shortcuts' })
  }, [actions.setActiveModal])

  const invokePluginCommand = useCallback(
    (cmd: QualifiedCommand) => {
      if (cmd.spec.acceptsArgs === true) {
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
      const actionId = cmd.spec.actionId
      if (!actionId) return
      void actions
        .invokePluginAction(commandActionPluginId(cmd), actionId, cmd.spec.input, activeConversation?.id)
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

  const localePref: LocalePreference = storeLocalePref ?? 'auto'

  const openTargetRaw = useCallback(
    (target: string) => {
      actions.openTarget(target)
    },
    [actions.openTarget],
  )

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
        primaryTarget,
        locale,
        t,
        setWorkbenchOpen: actions.setWorkbenchOpen,
        closeRightStage: actions.closeRightStage,
        reopenLastClosedWorkspaceTab: actions.reopenLastClosedWorkspaceTab,
        onInvokePluginCommand: invokePluginCommand,
        openTargetRaw,
        openShortcuts: openShortcutsModal,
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
      primaryTarget,
      locale,
      t,
      actions.setWorkbenchOpen,
      actions.closeRightStage,
      actions.reopenLastClosedWorkspaceTab,
      invokePluginCommand,
      openTargetRaw,
      openShortcutsModal,
      actions.toggleSidebarCollapsed,
      actions.toggleTheme,
      actions.setLocalePreference,
      actions.setLocale,
      actions.setQuietNotify,
    ],
  )

  const asyncMessageItems = useMemo(
    () => buildAsyncMessageItems(asyncMessages, conversations, t, activeConversation?.id),
    [asyncMessages, conversations, t, activeConversation?.id],
  )

  const asyncPluginItems = useMemo(
    () => buildAsyncPluginResourceItems(asyncPluginHits, conversations, plugins, locale, groupedUi.screens),
    [asyncPluginHits, conversations, plugins, locale, groupedUi.screens],
  )

  const asyncSuggestItems = useMemo(
    () => buildAsyncPluginResourceItems(asyncSuggestHits, conversations, plugins, locale, groupedUi.screens),
    [asyncSuggestHits, conversations, plugins, locale, groupedUi.screens],
  )

  const formatMatchedModelSubtitle = useCallback(
    (modelName: string, currentSubtitle?: string) => {
      const note = t('modals.omnibox.matchedModel', { model: modelName })
      return currentSubtitle !== undefined && currentSubtitle !== '' ? `${note} · ${currentSubtitle}` : note
    },
    [t],
  )

  const formatSurfaceSectionTitle = useCallback(
    (label: string) => t('modals.omnibox.surfaceSectionTitle', { label }),
    [t],
  )

  const formatFilterToSurfaceLabel = useCallback(
    (label: string) => t('modals.omnibox.filterToSurface', { label }),
    [t],
  )

  const view = useMemo(
    () =>
      buildOmniboxView({
        query,
        scope,
        contextOnly,
        activeSurface,
        activeSurfaceSpec: domainCatalog.activeSurfaceSpec,
        openTabItems: domainCatalog.openTabItems,
        closedTabItems: domainCatalog.closedTabItems,
        tabGroups: domainCatalog.tabGroups,
        contextItems: domainCatalog.contextItems,
        recentConversationItems: domainCatalog.recentConversationItems,
        pageItems: domainCatalog.pageItems,
        commandItems: domainCatalog.commandItems,
        conversationItems: domainCatalog.conversationItems,
        asyncPluginItems,
        asyncMessageItems,
        asyncSuggestItems,
        frecencyEntries,
        formatMatchedModelSubtitle,
        formatSurfaceSectionTitle,
        formatFilterToSurfaceLabel,
      }),
    [
      query,
      scope,
      contextOnly,
      activeSurface,
      domainCatalog,
      asyncPluginItems,
      asyncMessageItems,
      asyncSuggestItems,
      frecencyEntries,
      formatMatchedModelSubtitle,
      formatSurfaceSectionTitle,
      formatFilterToSurfaceLabel,
    ],
  )

  const executeItem = useCallback(
    (item: OmniboxItem, options?: ExecuteOmniboxItemOptions) => {
      const intent =
        options?.secondary === true && item.secondaryAction !== undefined
          ? item.secondaryAction.intent
          : item.intent

      // Only record explicitly eligible local pages/settings so transient async plugin hits never evict the 32-entry LRU.
      if (item.recentEligible === true) {
        setFrecencyEntries((prev) => recordFrecencyUse(prev, item.id))
      }

      if (intent.type === 'preview') {
        setPreviewCmd({ pluginId: intent.pluginId, spec: intent.spec })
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
          const agentProfileId = nav.target.profileId
          openStandbyWithFocus(
            { panel: nav.split ? 'split' : 'primary', profileId: agentProfileId },
            () => {
              close()
              actions.openTarget(nav.target, opts)
            },
          )
          return
        }

        close()
        actions.openTarget(nav.target, opts)
        if (nav.focusAnchor !== undefined) {
          actions.focusSearchAnchor(nav.focusAnchor)
        }
        return
      }

      if (intent.type === 'activate-tab') {
        skipCloseAutoFocusRef.current = true
        close()
        actions.activateWorkspaceTab(intent.tabKey)
        return
      }

      if (intent.type === 'reopen-closed-tab') {
        skipCloseAutoFocusRef.current = true
        close()
        actions.reopenClosedWorkspaceTab(intent.tabKey)
        return
      }

      if (intent.type === 'run') {
        if (intent.skipCloseAutoFocus) {
          skipCloseAutoFocusRef.current = true
        }
        close()
        intent.run()
      }
    },
    [actions, activePanel, close],
  )

  // Dismiss Omnibox cleanly when a dirty-tab close guard vetoes and activates that tab
  // so its `<ConfirmDialog>` renders unobstructed without two Radix Dialogs colliding.
  useEffect(() => {
    const activeKey = workspaceTabs.strip.activeKey
    const tabCount = workspaceTabs.strip.tabs.length
    const prev = prevTabsSnapRef.current
    prevTabsSnapRef.current = { activeKey, count: tabCount }
    const pendingKey = pendingCloseTabKeyRef.current
    if (pendingKey === null) return
    if (pendingKey === activeKey) {
      pendingCloseTabKeyRef.current = null
      close()
      return
    }
    const activeTab = workspaceTabs.strip.tabs.find((tab) => tab.key === activeKey)
    if (prev.activeKey !== activeKey && prev.count === tabCount && activeTab?.dirty === true) {
      pendingCloseTabKeyRef.current = null
      close()
      return
    }
    if (!workspaceTabs.strip.tabs.some((tab) => tab.key === pendingKey)) {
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
    previewCmd,
    setPreviewCmd,
    openShortcutsModal,
    executeItem,
    closeWorkspaceTabFromOmnibox,
    openDirectoryTarget,
    handleCloseAutoFocus,
  }
}
