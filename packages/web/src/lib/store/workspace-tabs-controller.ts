/**
 * Store-owned unified workspace scene & multi-tab controller for HelmxExternalStore:
 * - Single owner of `WorkspaceTabsControllerState` and per-tab companion right-stage
 *   memory (`tabRightMemory` keyed by canonical `tabKey`, covering all 5 primary
 *   tab kinds);
 * - Dual-tier persistence (`sessionStorage` + `localStorage`) via `@helmx/ui`'s
 *   `UiStateStore` (`workspace-scene-model.ts`), with zero legacy `helmx:workspace-tabs:v1` I/O;
 * - Reconciles deleted conversations (calling `uiState.evictScope('conv:<id>')`)
 *   and disabled plugins across tabs, companion right stages, and `recentlyClosed`;
 * - Subscribes to `composer-dirty` solely to promote active preview conversation
 *   tabs to pinned when unsubmitted input exists.
 */
import type {
  ScreenBeforeTabCloseHandler,
  ScreenTabMetaUpdate,
  UiStateStore,
} from '@helmx/ui'
import type {
  ConversationSummary,
  HelmxLocale,
  PluginSummary,
  Profile,
} from '@helmx/protocol/browser'
import {
  getComposerDirtySummary,
  subscribeComposerDirty,
} from '../../conversation/composer-dirty.js'
import {
  isStandbyDraftDirty,
  standbyDraftKey,
  subscribeStandbyDrafts,
} from '../../conversation/standby-model.js'
import { createWebTranslator } from '../../i18n/catalog.js'
import { collectViewedScreenTargets } from '../../shell/screen-status-model.js'
import {
  activateWorkspaceTab,
  applyWorkspaceTabDynamicMeta,
  closeWorkspaceTabSet,
  collectAuthoritativeScreenItemIds,
  collectMissingWorkspaceTabStatusDocs,
  collectScreenItemStatusDocKeys,
  createEmptyWorkspaceTabsState,
  demotePreCatalogAutoReplaceableScreenTabs,
  hasPersistedWorkspaceTabsChanged,
  isPluginRightStageFramePruned,
  isRightStageFramePruned,
  isRightStageFrameSoftPruned,
  isWorkspaceTabKeyPruned,
  isWorkspaceTabKeySoftPruned,
  isWorkspaceTargetPruned,
  pinWorkspaceTab,
  reconcileWorkspaceTabsCatalog,
  rekeyPreCatalogScreenTabs,
  reopenClosedWorkspaceTab,
  reorderWorkspaceTab,
  resolvePrimaryNewTopicProfileId,
  resolveWorkspaceTabGroup,
  resolveWorkspaceTabTarget,
  seedSinglePreviewWorkspaceTab,
  syncWorkspacePrimaryTarget,
  targetToWorkspaceTabKey,
  type WorkspaceTabSoftPruneContext,
  type WorkspaceTabsCatalog,
  type WorkspaceTabsControllerState,
} from '../../shell/workspace-tabs-model.js'
import {
  getRememberedTabRightStage,
  pruneConversationFromRightStageMemory,
  pruneDisabledPluginFromRightStage,
  pruneRightStageMemory,
  removeConversationFromRightStage,
  setRememberedTabRightStage,
  type RememberedTabRightStage,
  type RightStageFrame,
  type RightStageState,
} from '../right-stage-model.js'
import {
  defaultSpaceTarget,
  type SpaceTargetInput,
} from '../space-navigation.js'
import {
  isSameResolvedTarget,
  resolveTargetString,
  type GroupedUiSpecs,
  type ResolvedTarget,
  type ToastNotice,
} from '../types.js'
import {
  hydrateTabRightMemoryFromScene,
  hydrateWorkspaceTabsFromScene,
  resolveHomeLandingFromScene,
  saveWorkspaceScene,
  type BootSceneResolution,
  type HomeLandingSceneCandidate,
  type WorkspaceSceneSnapshot,
} from '../workspace-scene-model.js'
import type {
  ConversationBackgroundSlice,
  NavSlice,
  ProfilesSlice,
} from './types.js'
import type { HelmxZustandState } from './zustand-state.js'

export interface PrimaryTabOpenIntent {
  mode?: 'preview' | 'pinned'
  replaceTabKey?: string
}

export interface StoreWorkspaceTabsDeps {
  readonly uiState: UiStateStore
  readonly bootScene: WorkspaceSceneSnapshot | undefined
  readonly bootResolution?: BootSceneResolution
  readonly getWorkspaceTabs: () => WorkspaceTabsControllerState
  readonly setWorkspaceTabs: (next: WorkspaceTabsControllerState) => void
  readonly getAuthenticated: () => boolean
  readonly getKernelBootId: () => string | null
  readonly getHomeLandingPending: () => boolean
  readonly getPrimaryTarget: () => ResolvedTarget
  readonly getNavSlice: () => NavSlice
  readonly patchNav: (patch: Partial<NavSlice>) => void
  readonly getConversations: () => ReadonlyArray<ConversationSummary>
  readonly getConversationBackgroundSlice: () => ConversationBackgroundSlice
  readonly getPlugins: () => ReadonlyArray<PluginSummary>
  readonly getGroupedUi: () => GroupedUiSpecs
  readonly getPluginDocsMap?: () => Readonly<Record<string, unknown>>
  readonly ensurePluginDoc?: (pluginId: string, docName: string) => void
  readonly getProfilesSlice: () => ProfilesSlice
  readonly getLoadErrorsMap?: () => Readonly<Record<string, string>>
  readonly pushNotice?: (notice: Omit<ToastNotice, 'id' | 'createdAt'>) => void
  readonly getLocale: () => HelmxLocale
  readonly openTarget: (
    target: string | ResolvedTarget,
    opts?: {
      split?: boolean
      highlightEntryId?: string
      history?: 'push' | 'replace'
      tabMode?: 'preview' | 'pinned'
      replaceTarget?: ResolvedTarget
    },
  ) => void
  readonly runInBatch: <T>(fn: () => T) => T
}

export class StoreWorkspaceTabsController {
  private readonly deps: StoreWorkspaceTabsDeps
  private bootSceneSnapshot: WorkspaceSceneSnapshot | undefined
  private readonly tabRightMemory: Map<string, RememberedTabRightStage>
  private readonly dynamicMetaByKey = new Map<string, ScreenTabMetaUpdate>()
  private readonly closeGuardsByKey = new Map<string, ScreenBeforeTabCloseHandler>()
  private readonly inFlightCloseGuardKeys = new Set<string>()
  private readonly preCatalogUnpinnedScreenKeys = new Set<string>()
  private readonly bootSceneTabKeys = new Set<string>()
  private readonly sessionNavigatedKeys = new Set<string>()
  private readonly hydratedAuthoritativeScreens = new Set<string>()
  private readonly knownAuthoritativeItemIds = new Map<string, Set<string>>()
  private disposed = false
  private hydratedFromStorage = false
  private hydratedConversationsReconciled = false
  private hydratedPluginsReconciled = false
  private hydratedProfilesReconciled = false
  private conversationsLoaded = false
  private pluginsLoaded = false
  private lastSyncedPrimary: ResolvedTarget | null = null
  private knownConversationIds = new Set<number>()
  private knownConvIdsBeforeStandby = new Set<number>()
  private knownProfileIds = new Set<string>()
  private pendingPrimaryOpen: PrimaryTabOpenIntent | null = null
  private deferredPrimaryOpen: { key: string; intent: PrimaryTabOpenIntent } | null = null
  private composerDirtyUnsubscribe: (() => void) | null = null
  private standbyDirtyUnsubscribe: (() => void) | null = null
  private reconciling = false
  private sceneDirty = false

  constructor(deps: StoreWorkspaceTabsDeps) {
    this.deps = deps
    this.bootSceneSnapshot = deps.bootScene
    this.tabRightMemory =
      deps.bootResolution !== undefined
        ? deps.bootResolution.tabRightMemory
        : hydrateTabRightMemoryFromScene(deps.bootScene)
    this.composerDirtyUnsubscribe = subscribeComposerDirty(() => {
      this.autoPinDirtyConversations()
    })
    this.standbyDirtyUnsubscribe = subscribeStandbyDrafts(() => {
      this.autoPinDirtyConversations()
    })
  }

  getState = (): WorkspaceTabsControllerState => this.deps.getWorkspaceTabs()

  dispose(): void {
    this.disposed = true
    this.composerDirtyUnsubscribe?.()
    this.composerDirtyUnsubscribe = null
    this.standbyDirtyUnsubscribe?.()
    this.standbyDirtyUnsubscribe = null
    this.pendingPrimaryOpen = null
    this.deferredPrimaryOpen = null
    this.dynamicMetaByKey.clear()
    this.closeGuardsByKey.clear()
    this.inFlightCloseGuardKeys.clear()
    this.preCatalogUnpinnedScreenKeys.clear()
    this.bootSceneTabKeys.clear()
    this.sessionNavigatedKeys.clear()
    this.hydratedAuthoritativeScreens.clear()
    this.knownAuthoritativeItemIds.clear()
    this.knownProfileIds.clear()
  }

  private tabKeyOf(target: ResolvedTarget): string {
    return targetToWorkspaceTabKey(target, this.deps.getGroupedUi().screens)
  }

  setTabDynamicMeta = (key: string, meta: ScreenTabMetaUpdate | null): void => {
    const prev = this.dynamicMetaByKey.get(key)
    if (meta === null) {
      if (prev === undefined) return
      this.dynamicMetaByKey.delete(key)
    } else {
      if (
        prev !== undefined &&
        prev.title === meta.title &&
        prev.icon === meta.icon &&
        prev.tooltip === meta.tooltip &&
        prev.dirty === meta.dirty &&
        prev.statusTone === meta.statusTone &&
        prev.statusLabel === meta.statusLabel
      ) {
        return
      }
      this.dynamicMetaByKey.set(key, meta)
    }
    if (!this.deps.getAuthenticated() || this.reconciling) return
    const currentState = this.getState()
    if (!currentState.strip.tabs.some((tab) => tab.key === key)) return
    const catalog = this.buildCatalog()
    const next = applyWorkspaceTabDynamicMeta(currentState, key, meta, catalog)
    this.emitWorkspaceTabsState(next)
  }

  registerTabCloseGuard = (key: string, handler: ScreenBeforeTabCloseHandler | null): void => {
    if (handler === null) {
      this.closeGuardsByKey.delete(key)
    } else {
      this.closeGuardsByKey.set(key, handler)
    }
  }

  preparePrimaryTabOpen(opts: PrimaryTabOpenIntent): void {
    this.pendingPrimaryOpen = opts
  }

  // -------------------------------------------------------------------------
  // Unified Scene Memory Accessors (Single Owner)
  // -------------------------------------------------------------------------

  getTabRightStage = (tabKey: string): RememberedTabRightStage | undefined =>
    getRememberedTabRightStage(this.tabRightMemory, tabKey)

  setTabRightStage = (
    tabKey: string,
    stage: RightStageState,
    collapsed = false,
    maximized = false,
  ): void => {
    setRememberedTabRightStage(this.tabRightMemory, tabKey, stage, collapsed, maximized)
    this.sceneDirty = true
  }

  clearTabRightStage = (tabKey: string): void => {
    if (this.tabRightMemory.delete(tabKey)) {
      this.sceneDirty = true
    }
  }

  pruneConversationFromTabRightMemory = (conversationId: number): void => {
    if (pruneConversationFromRightStageMemory(this.tabRightMemory, conversationId)) {
      this.sceneDirty = true
    }
  }

  /** Return currently open workspace tabs' resolved targets ordered by MRU (then remaining tab order). */
  getOpenTargetsByMru = (): ResolvedTarget[] => {
    const state = this.getState()
    const { tabs, mru } = state.strip
    if (tabs.length === 0) return []
    const openKeySet = new Set(tabs.map((tab) => tab.key))
    const seen = new Set<string>()
    const targets: ResolvedTarget[] = []
    const pushKey = (key: string): void => {
      if (seen.has(key) || !openKeySet.has(key)) return
      seen.add(key)
      const target = resolveWorkspaceTabTarget(state, key)
      if (target !== null) targets.push(target)
    }
    for (const key of mru) {
      pushKey(key)
    }
    for (const tab of tabs) {
      pushKey(tab.key)
    }
    return targets
  }

  resolveHomeLandingCandidate = (
    spaceInput: SpaceTargetInput,
    inlineDesktop: boolean,
  ): HomeLandingSceneCandidate | null => {
    const catalog = this.buildCatalog()
    return resolveHomeLandingFromScene(this.bootSceneSnapshot, catalog, spaceInput, {
      inlineDesktop,
    })
  }

  /**
   * Prune a deleted conversation from all scene structures (live rightStage, tabRightMemory,
   * recentlyClosed + closed companion right stages) and evict its `conv:<id>` scope
   * from `UiStateStore`.
   */
  pruneDeletedConversation = (conversationId: number): void => {
    this.deps.runInBatch(() => {
      this.deps.uiState.evictScope(`conv:${conversationId}`)
      this.knownConversationIds.delete(conversationId)

      let changed = pruneConversationFromRightStageMemory(this.tabRightMemory, conversationId)

      const nav = this.deps.getNavSlice()
      const prunedLive = removeConversationFromRightStage(nav.rightStage, conversationId)
      if (prunedLive !== nav.rightStage) {
        const nextCollapsed = prunedLive.tabs.length === 0 ? false : nav.rightCollapsed
        const nextMaximized = nextCollapsed ? false : nav.rightMaximized
        this.deps.patchNav({
          rightStage: prunedLive,
          rightCollapsed: nextCollapsed,
          rightMaximized: nextMaximized,
        })
        const activeKey = this.tabKeyOf(nav.primaryTarget)
        setRememberedTabRightStage(
          this.tabRightMemory,
          activeKey,
          prunedLive,
          nextCollapsed,
          nextMaximized,
        )
        changed = true
      }

      const currentState = this.getState()
      let closedChanged = false
      const nextRecentlyClosed = currentState.recentlyClosed.flatMap((entry) => {
        if (entry.key === `c/${conversationId}`) {
          closedChanged = true
          return []
        }
        if (entry.right !== undefined) {
          const prunedRight = removeConversationFromRightStage(entry.right.stage, conversationId)
          if (prunedRight !== entry.right.stage) {
            closedChanged = true
            return [
              prunedRight.tabs.length > 0
                ? {
                    ...entry,
                    right: {
                      stage: prunedRight,
                      collapsed: entry.right.collapsed,
                      maximized: entry.right.collapsed ? false : entry.right.maximized,
                    },
                  }
                : { key: entry.key, target: entry.target, label: entry.label },
            ]
          }
        }
        return [entry]
      })
      if (closedChanged) {
        this.deps.setWorkspaceTabs({
          ...currentState,
          recentlyClosed: nextRecentlyClosed,
        })
        changed = true
      }

      if (changed) {
        this.persistScene()
      }
    })
  }

  persistScene = (): void => {
    if (!this.deps.getAuthenticated() || this.deps.getHomeLandingPending()) return
    this.sceneDirty = false
    const nav = this.deps.getNavSlice()
    const activeRight: RememberedTabRightStage | undefined =
      nav.rightStage.tabs.length > 0
        ? {
            stage: nav.rightStage,
            collapsed: nav.rightCollapsed,
            maximized: nav.rightCollapsed ? false : nav.rightMaximized,
          }
        : undefined
    saveWorkspaceScene(this.deps.uiState, {
      workspaceTabs: this.getState(),
      tabRightMemory: this.tabRightMemory,
      activePrimaryTarget: nav.primaryTarget,
      activeRightStage: activeRight,
      screens: this.deps.getGroupedUi().screens,
    })
  }

  private buildCatalog(): WorkspaceTabsCatalog {
    const rawConversations = this.deps.getConversations()
    const rawPlugins = this.deps.getPlugins()
    const profilesSlice = this.deps.getProfilesSlice()
    const rawProfiles = profilesSlice.profiles
    const loadErrors = this.deps.getLoadErrorsMap?.()
    const profilesReady =
      profilesSlice.profilesLoaded &&
      (loadErrors === undefined || !Object.hasOwn(loadErrors, 'assets:profiles'))
    const conversations = Array.isArray(rawConversations) ? rawConversations : []
    const plugins = Array.isArray(rawPlugins) ? rawPlugins : []
    const profiles = Array.isArray(rawProfiles) ? rawProfiles : []
    const kernelBootId = this.deps.getKernelBootId()
    if (conversations.length > 0 || kernelBootId !== null) {
      this.conversationsLoaded = true
    }
    if (plugins.length > 0 || kernelBootId !== null) {
      this.pluginsLoaded = true
    }
    const locale = this.deps.getLocale()
    const nav = this.deps.getNavSlice()
    const viewedScreenTargets = collectViewedScreenTargets({
      primaryTarget: nav.primaryTarget,
      rightTarget: nav.rightOpen ? nav.rightTarget : null,
      rightStage: nav.rightStage,
    })
    return {
      conversations,
      conversationsLoaded: this.conversationsLoaded,
      background: this.deps.getConversationBackgroundSlice().snapshot.byConversation,
      plugins,
      pluginsLoaded: this.pluginsLoaded,
      groupedUi: this.deps.getGroupedUi(),
      ...(this.deps.getPluginDocsMap !== undefined ? { pluginDocs: this.deps.getPluginDocsMap() } : {}),
      ...(viewedScreenTargets.length > 0 ? { viewedScreenTargets } : {}),
      profiles,
      profilesReady,
      locale,
      t: createWebTranslator(locale),
    }
  }

  private snapshotRightByKey(): Map<string, RememberedTabRightStage> {
    const map = new Map<string, RememberedTabRightStage>(this.tabRightMemory)
    const nav = this.deps.getNavSlice()
    const activeKey = this.tabKeyOf(nav.primaryTarget)
    if (nav.rightStage.tabs.length > 0) {
      map.set(activeKey, {
        stage: nav.rightStage,
        collapsed: nav.rightCollapsed,
        maximized: nav.rightCollapsed ? false : nav.rightMaximized,
      })
    } else {
      map.delete(activeKey)
    }
    return map
  }

  private collectDirtyStandbyTabKeys(
    state: WorkspaceTabsControllerState,
    extraTarget?: ResolvedTarget,
  ): ReadonlySet<string> {
    const dirty = new Set<string>()
    for (const tab of state.strip.tabs) {
      if (!tab.key.startsWith('agent:')) continue
      const target = resolveWorkspaceTabTarget(state, tab.key)
      if (target?.kind !== 'agent') continue
      const draftKey = standbyDraftKey({
        panel: 'primary',
        profileId: target.profileId,
        nodeId: target.nodeId,
        cwd: target.cwd,
      })
      if (isStandbyDraftDirty(draftKey)) {
        dirty.add(tab.key)
      }
    }
    if (extraTarget?.kind === 'agent') {
      const key = `agent:${extraTarget.profileId}`
      const draftKey = standbyDraftKey({
        panel: 'primary',
        profileId: extraTarget.profileId,
        nodeId: extraTarget.nodeId,
        cwd: extraTarget.cwd,
      })
      if (isStandbyDraftDirty(draftKey)) {
        dirty.add(key)
      }
    }
    return dirty
  }

  private applyAutoPinDirty(state: WorkspaceTabsControllerState): WorkspaceTabsControllerState {
    let next = state
    const summary = getComposerDirtySummary()
    if (summary.anyDirty && summary.conversationIds.length > 0) {
      for (const convId of summary.conversationIds) {
        const key = `c/${convId}`
        const tab = next.strip.tabs.find((t) => t.key === key)
        if (tab !== undefined && tab.preview === true) {
          next = pinWorkspaceTab(next, key)
        }
      }
    }
    const dirtyStandbyKeys = this.collectDirtyStandbyTabKeys(next)
    if (dirtyStandbyKeys.size > 0) {
      for (const key of dirtyStandbyKeys) {
        const tab = next.strip.tabs.find((t) => t.key === key)
        if (tab !== undefined && tab.preview === true) {
          next = pinWorkspaceTab(next, key)
        }
      }
    }
    return next
  }

  private emitWorkspaceTabsState(next: WorkspaceTabsControllerState): void {
    if (next === this.getState()) return
    this.deps.runInBatch(() => {
      this.deps.setWorkspaceTabs(next)
      this.persistScene()
    })
  }

  autoPinDirtyConversations(): void {
    if (!this.deps.getAuthenticated() || this.reconciling) return
    const next = this.applyAutoPinDirty(this.getState())
    this.emitWorkspaceTabsState(next)
  }

  private buildSoftPruneContext(
    catalog: WorkspaceTabsCatalog,
    dirtyKeys: ReadonlySet<string>,
  ): WorkspaceTabSoftPruneContext {
    const authoritativeScreenItems = collectAuthoritativeScreenItemIds(
      catalog.groupedUi.screens,
      catalog.pluginDocs,
    )

    // Reset tracking for any screen coord whose doc disappeared (e.g. plugin disabled or reloaded).
    for (const coord of [...this.hydratedAuthoritativeScreens]) {
      if (!authoritativeScreenItems.has(coord)) {
        this.hydratedAuthoritativeScreens.delete(coord)
        this.knownAuthoritativeItemIds.delete(coord)
      }
    }

    const hydratedScreenCoords = new Set<string>()
    const removedScreenItemIds = new Map<string, Set<string>>()
    for (const [coord, info] of authoritativeScreenItems.entries()) {
      if (!this.hydratedAuthoritativeScreens.has(coord)) {
        this.hydratedAuthoritativeScreens.add(coord)
        this.knownAuthoritativeItemIds.set(coord, new Set(info.ids))
        hydratedScreenCoords.add(coord)
      } else {
        const prevIds = this.knownAuthoritativeItemIds.get(coord)
        if (prevIds !== undefined) {
          const removed = new Set<string>()
          for (const prevId of prevIds) {
            if (!info.ids.has(prevId)) removed.add(prevId)
          }
          if (removed.size > 0) removedScreenItemIds.set(coord, removed)
        }
        this.knownAuthoritativeItemIds.set(coord, new Set(info.ids))
      }
    }

    let hydratedProfiles = false
    const deletedProfileIds = new Set<string>()
    if (catalog.profilesReady === true) {
      const currentProfileIds = new Set(catalog.profiles.map((p) => p.id))
      if (!this.hydratedProfilesReconciled) {
        this.hydratedProfilesReconciled = true
        this.knownProfileIds = currentProfileIds
        hydratedProfiles = true
      } else {
        for (const prevId of this.knownProfileIds) {
          if (!currentProfileIds.has(prevId)) deletedProfileIds.add(prevId)
        }
        this.knownProfileIds = currentProfileIds
      }
    }

    const protectedHydrationKeys = new Set(this.sessionNavigatedKeys)
    // Clear session-navigated keys once their backing source has hydrated so future live deletions prune normally.
    for (const key of this.sessionNavigatedKeys) {
      if (key.startsWith('agent:') && hydratedProfiles) {
        this.sessionNavigatedKeys.delete(key)
      } else if (key.startsWith('screen:')) {
        const idx = key.indexOf('?')
        const base = idx === -1 ? key : key.slice(0, idx)
        const coord = base.slice('screen:'.length)
        if (hydratedScreenCoords.has(coord)) {
          this.sessionNavigatedKeys.delete(key)
        }
      }
    }

    return {
      authoritativeScreenItems,
      ...(hydratedScreenCoords.size > 0 ? { hydratedScreenCoords } : {}),
      ...(removedScreenItemIds.size > 0 ? { removedScreenItemIds } : {}),
      ...(hydratedProfiles ? { hydratedProfiles } : {}),
      ...(deletedProfileIds.size > 0 ? { deletedProfileIds } : {}),
      ...(dirtyKeys.size > 0 ? { dirtyKeys } : {}),
      ...(protectedHydrationKeys.size > 0 ? { protectedHydrationKeys } : {}),
    }
  }

  private resolveSolePrunedTabFallback(
    primaryTarget: ResolvedTarget,
    catalog: WorkspaceTabsCatalog,
  ): ResolvedTarget | null {
    if (
      primaryTarget.kind === 'screen' &&
      primaryTarget.params !== undefined &&
      Object.keys(primaryTarget.params).length > 0
    ) {
      const baseScreenTarget: ResolvedTarget = {
        kind: 'screen',
        pluginId: primaryTarget.pluginId,
        screenId: primaryTarget.screenId,
      }
      if (!isWorkspaceTargetPruned(baseScreenTarget, catalog)) {
        return baseScreenTarget
      }
    }

    const { profilesLoaded, assetsLoaded } = this.deps.getProfilesSlice()
    const standbyProfileId = resolvePrimaryNewTopicProfileId({
      primaryTarget,
      conversations: catalog.conversations,
      profiles: catalog.profiles,
      plugins: catalog.plugins,
    })
    if (standbyProfileId !== null) {
      const standbyFallback: ResolvedTarget = { kind: 'agent', profileId: standbyProfileId }
      if (!isSameResolvedTarget(standbyFallback, primaryTarget)) {
        return standbyFallback
      }
    }

    const fallback = defaultSpaceTarget('conversations', {
      conversations: catalog.conversations as ConversationSummary[],
      profiles: catalog.profiles as Profile[],
      plugins: catalog.plugins,
      assetsLoaded: profilesLoaded || assetsLoaded,
      grouped: this.deps.getGroupedUi(),
    })
    return fallback !== null && !isSameResolvedTarget(fallback, primaryTarget) ? fallback : null
  }

  private reconcileSceneCatalog(
    catalog: WorkspaceTabsCatalog,
    flags: {
      readonly conversationsChanged: boolean
      readonly pluginsChanged: boolean
      readonly groupedUiChanged: boolean
      readonly authChanged: boolean
    },
    softPrune?: WorkspaceTabSoftPruneContext,
  ): boolean {
    let changed = false

    const deletedConvIds = new Set<number>()
    if (catalog.conversationsLoaded) {
      const currentIds = new Set(catalog.conversations.map((c) => c.id))
      for (const prevId of this.knownConversationIds) {
        if (!currentIds.has(prevId)) {
          deletedConvIds.add(prevId)
          this.deps.uiState.evictScope(`conv:${prevId}`)
          if (pruneConversationFromRightStageMemory(this.tabRightMemory, prevId)) {
            changed = true
          }
        }
      }
      this.knownConversationIds = currentIds
    }

    const firstConvReconcile = catalog.conversationsLoaded && !this.hydratedConversationsReconciled
    if (firstConvReconcile) {
      this.hydratedConversationsReconciled = true
    }
    const firstPluginsReconcile = catalog.pluginsLoaded && !this.hydratedPluginsReconciled
    if (firstPluginsReconcile) {
      this.hydratedPluginsReconciled = true
    }

    const shouldCheckConversations =
      catalog.conversationsLoaded && (firstConvReconcile || flags.conversationsChanged)
    const shouldCheckPlugins =
      catalog.pluginsLoaded &&
      (firstPluginsReconcile ||
        flags.pluginsChanged ||
        flags.groupedUiChanged ||
        flags.authChanged)
    const shouldCheckSoftPrune =
      softPrune !== undefined &&
      ((softPrune.hydratedScreenCoords?.size ?? 0) > 0 ||
        (softPrune.removedScreenItemIds?.size ?? 0) > 0 ||
        softPrune.hydratedProfiles === true ||
        (softPrune.deletedProfileIds?.size ?? 0) > 0)

    if (shouldCheckConversations || shouldCheckPlugins || shouldCheckSoftPrune) {
      const shouldPruneMemoryFrame = (frame: RightStageFrame): boolean => {
        if (shouldCheckPlugins && isPluginRightStageFramePruned(frame, catalog)) return true
        if (shouldCheckSoftPrune && isRightStageFrameSoftPruned(frame, catalog, softPrune)) {
          return true
        }
        if (shouldCheckConversations) {
          if (firstConvReconcile) return isRightStageFramePruned(frame, catalog)
          if (deletedConvIds.size > 0) {
            if (frame.kind === 'conversation' || frame.kind === 'file') {
              return deletedConvIds.has(frame.conversationId)
            }
            if ((frame.kind === 'workbench' || frame.kind === 'artifact') && frame.conversationId !== undefined) {
              return deletedConvIds.has(frame.conversationId)
            }
          }
        }
        return false
      }

      if (
        pruneRightStageMemory(this.tabRightMemory, {
          shouldPruneTabKey: (tabKey) => {
            if (tabKey.startsWith('c/')) {
              if (!shouldCheckConversations) return false
              const id = Number(tabKey.slice(2))
              return firstConvReconcile ? isWorkspaceTabKeyPruned(tabKey, catalog) : deletedConvIds.has(id)
            }
            if (shouldCheckPlugins && isWorkspaceTabKeyPruned(tabKey, catalog)) return true
            if (shouldCheckSoftPrune && isWorkspaceTabKeySoftPruned(tabKey, catalog, softPrune)) {
              return true
            }
            return false
          },
          shouldPruneFrame: shouldPruneMemoryFrame,
        })
      ) {
        changed = true
      }

      const nav = this.deps.getNavSlice()
      const prunedLive = pruneDisabledPluginFromRightStage(nav.rightStage, shouldPruneMemoryFrame)
      if (prunedLive !== nav.rightStage) {
        const nextCollapsed = prunedLive.tabs.length === 0 ? false : nav.rightCollapsed
        const nextMaximized = nextCollapsed ? false : nav.rightMaximized
        this.deps.patchNav({
          rightStage: prunedLive,
          rightCollapsed: nextCollapsed,
          rightMaximized: nextMaximized,
        })
        const activeKey = this.tabKeyOf(nav.primaryTarget)
        setRememberedTabRightStage(
          this.tabRightMemory,
          activeKey,
          prunedLive,
          nextCollapsed,
          nextMaximized,
        )
        changed = true
      }
    }

    return changed
  }

  reconcileFromStates(prev: HelmxZustandState, current: HelmxZustandState): ResolvedTarget | null {
    if (this.reconciling) return null
    const conversationsChanged = prev.live.conversations !== current.live.conversations
    const pluginsChanged = prev.live.plugins !== current.live.plugins
    const groupedUiChanged = prev.groupedUi !== current.groupedUi
    const authChanged = prev.auth !== current.auth
    const rightStageChanged =
      prev.nav.rightStage !== current.nav.rightStage ||
      prev.nav.rightCollapsed !== current.nav.rightCollapsed
    const rightMaximizedChanged = prev.nav.rightMaximized !== current.nav.rightMaximized
    const profilesErrorChanged =
      prev.loadErrors['assets:profiles'] !== current.loadErrors['assets:profiles']
    const domainChanged =
      prev.nav.primaryTarget !== current.nav.primaryTarget ||
      prev.homeLandingPending !== current.homeLandingPending ||
      conversationsChanged ||
      prev.conversationBackground !== current.conversationBackground ||
      pluginsChanged ||
      groupedUiChanged ||
      prev.profilesSlice !== current.profilesSlice ||
      profilesErrorChanged ||
      prev.prefs.locale !== current.prefs.locale ||
      prev.prefs.localePreference !== current.prefs.localePreference ||
      authChanged ||
      rightStageChanged ||
      rightMaximizedChanged

    let hasRelevantPluginDocChange = false
    if (!domainChanged && !this.sceneDirty && prev.live.pluginDocs !== current.live.pluginDocs) {
      const watchedKeys = collectScreenItemStatusDocKeys(
        current.groupedUi.screens,
        current.groupedUi.sidebarItems,
      )
      for (const docKey of watchedKeys) {
        if (
          Object.hasOwn(prev.live.pluginDocs, docKey) !== Object.hasOwn(current.live.pluginDocs, docKey) ||
          prev.live.pluginDocs[docKey] !== current.live.pluginDocs[docKey]
        ) {
          hasRelevantPluginDocChange = true
          break
        }
      }
    }

    if (!this.sceneDirty && !domainChanged && !hasRelevantPluginDocChange) {
      return null
    }
    if (!this.deps.getAuthenticated()) {
      this.pendingPrimaryOpen = null
      return null
    }

    this.reconciling = true
    let missingStatusDocs: Array<{ pluginId: string; doc: string }> = []
    let fallbackTarget: ResolvedTarget | null = null
    let autoClosedNoticeTitle: string | null = null
    try {
      const catalog = this.buildCatalog()
      const initialState = this.getState()
      let next = initialState
      let sceneChanged = this.sceneDirty

      if (!this.hydratedFromStorage) {
        this.hydratedFromStorage = true
        const loaded = hydrateWorkspaceTabsFromScene(this.bootSceneSnapshot, catalog)
        for (const tab of loaded.strip.tabs) {
          this.bootSceneTabKeys.add(tab.key)
        }
        if (loaded.strip.tabs.length > 0 || loaded.recentlyClosed.length > 0) {
          next = loaded
        }
      }

      const preRekey = rekeyPreCatalogScreenTabs(next, catalog.groupedUi.screens)
      if (preRekey.rekeyed.size > 0) {
        next = preRekey.state
        for (const [oldKey, newKey] of preRekey.rekeyed.entries()) {
          if (this.bootSceneTabKeys.delete(oldKey)) {
            this.bootSceneTabKeys.add(newKey)
          }
          if (this.sessionNavigatedKeys.delete(oldKey)) {
            this.sessionNavigatedKeys.add(newKey)
          }
          const savedRight = this.tabRightMemory.get(oldKey)
          if (savedRight !== undefined) {
            if (!this.tabRightMemory.has(newKey)) {
              this.tabRightMemory.set(newKey, savedRight)
            }
            this.tabRightMemory.delete(oldKey)
          }
          const savedMeta = this.dynamicMetaByKey.get(oldKey)
          if (savedMeta !== undefined) {
            if (!this.dynamicMetaByKey.has(newKey)) {
              this.dynamicMetaByKey.set(newKey, savedMeta)
            }
            this.dynamicMetaByKey.delete(oldKey)
          }
          const savedGuard = this.closeGuardsByKey.get(oldKey)
          if (savedGuard !== undefined) {
            if (!this.closeGuardsByKey.has(newKey)) {
              this.closeGuardsByKey.set(newKey, savedGuard)
            }
            this.closeGuardsByKey.delete(oldKey)
          }
        }
        sceneChanged = true
      }

      if (catalog.groupedUi.screens.length > 0 && this.preCatalogUnpinnedScreenKeys.size > 0) {
        const demoted = demotePreCatalogAutoReplaceableScreenTabs(
          next,
          this.preCatalogUnpinnedScreenKeys,
          catalog.groupedUi.screens,
          catalog.groupedUi.sidebarItems,
        )
        this.preCatalogUnpinnedScreenKeys.clear()
        if (demoted !== next) {
          next = demoted
          sceneChanged = true
        }
      }

      if (this.deps.getHomeLandingPending()) {
        this.lastSyncedPrimary = null
        this.pendingPrimaryOpen = null
        this.deferredPrimaryOpen = null
        const dirtyKeys = this.collectDirtyStandbyTabKeys(next)
        const softPrune = this.buildSoftPruneContext(catalog, dirtyKeys)
        next = reconcileWorkspaceTabsCatalog(next, catalog, this.dynamicMetaByKey, softPrune)
        next = this.applyAutoPinDirty(next)
        this.reconcileSceneCatalog(
          catalog,
          {
            conversationsChanged,
            pluginsChanged,
            groupedUiChanged,
            authChanged,
          },
          softPrune,
        )
        if (next !== initialState) {
          this.deps.setWorkspaceTabs(next)
        }
        // Never overwrite persisted scene with the placeholder boot location before home landing settles.
        return null
      }

      const primaryTarget = this.deps.getPrimaryTarget()
      const primaryKey = targetToWorkspaceTabKey(primaryTarget, catalog.groupedUi.screens)
      const prevHadPrimaryTab = next.strip.tabs.some((t) => t.key === primaryKey)
      const prevPrimary = this.lastSyncedPrimary
      const primaryChanged =
        prevPrimary === null || !isSameResolvedTarget(prevPrimary, primaryTarget)

      // Track newly navigated keys (and fresh deep-link boot URLs absent from persisted bootScene)
      // while their backing authoritative source has not yet hydrated, so initial hydration never
      // clobbers a brand-new or deep-linked target.
      if (primaryChanged) {
        const isFreshNavigation = prevPrimary !== null || !this.bootSceneTabKeys.has(primaryKey)
        if (isFreshNavigation) {
          if (primaryKey.startsWith('agent:') && !this.hydratedProfilesReconciled) {
            this.sessionNavigatedKeys.add(primaryKey)
          } else if (primaryKey.startsWith('screen:')) {
            const qIdx = primaryKey.indexOf('?')
            const coord = (qIdx === -1 ? primaryKey : primaryKey.slice(0, qIdx)).slice('screen:'.length)
            if (!this.hydratedAuthoritativeScreens.has(coord)) {
              this.sessionNavigatedKeys.add(primaryKey)
            }
          }
        }
      }

      if (this.deferredPrimaryOpen !== null && this.deferredPrimaryOpen.key !== primaryKey) {
        this.deferredPrimaryOpen = null
      }

      const pending = this.pendingPrimaryOpen
      this.pendingPrimaryOpen = null
      const activeIntent: PrimaryTabOpenIntent | null =
        pending ?? (this.deferredPrimaryOpen?.key === primaryKey ? this.deferredPrimaryOpen.intent : null)

      let replaceTabKey = activeIntent?.replaceTabKey
      let pendingMode = activeIntent?.mode
      if (
        replaceTabKey === undefined &&
        primaryChanged &&
        prevPrimary !== null &&
        prevPrimary.kind === 'agent' &&
        primaryTarget.kind === 'conversation'
      ) {
        const matchedConv = catalog.conversations.find(
          (c) => c.id === primaryTarget.conversationId,
        )
        const isNewProfileConversation =
          !this.knownConvIdsBeforeStandby.has(primaryTarget.conversationId) &&
          (matchedConv === undefined || matchedConv.profileId === prevPrimary.profileId)
        if (isNewProfileConversation) {
          replaceTabKey = `agent:${prevPrimary.profileId}`
          pendingMode = 'pinned'
        }
      }

      if (primaryTarget.kind !== 'agent' || primaryChanged) {
        this.knownConvIdsBeforeStandby = new Set(catalog.conversations.map((c) => c.id))
      }

      const primaryPruned = isWorkspaceTargetPruned(primaryTarget, catalog)
      const dirtyStandbyTabKeys = this.collectDirtyStandbyTabKeys(next, primaryTarget)

      if (primaryPruned) {
        if (primaryChanged && (replaceTabKey !== undefined || pendingMode !== undefined)) {
          this.deferredPrimaryOpen = {
            key: primaryKey,
            intent: {
              ...(pendingMode !== undefined ? { mode: pendingMode } : {}),
              ...(replaceTabKey !== undefined ? { replaceTabKey } : {}),
            },
          }
        }
      } else {
        this.deferredPrimaryOpen = null
        if (
          primaryChanged ||
          next.strip.activeKey === '' ||
          next.strip.activeKey !== primaryKey ||
          pendingMode === 'pinned'
        ) {
          if (pendingMode === 'pinned') {
            this.preCatalogUnpinnedScreenKeys.delete(primaryKey)
          } else if (
            catalog.groupedUi.screens.length === 0 &&
            primaryTarget.kind === 'screen' &&
            !prevHadPrimaryTab
          ) {
            this.preCatalogUnpinnedScreenKeys.add(primaryKey)
          }
          next = syncWorkspacePrimaryTarget(next, primaryTarget, catalog, {
            ...(replaceTabKey !== undefined ? { replaceTabKey } : {}),
            ...(pendingMode !== undefined ? { mode: pendingMode } : {}),
            dynamicMetaByKey: this.dynamicMetaByKey,
            dirtyStandbyTabKeys,
          })
        }
      }

      this.lastSyncedPrimary = primaryTarget

      // Sync active tab's live rightStage into tabRightMemory when rightStage/rightMaximized updated directly (e.g. test hydration).
      if (rightStageChanged || rightMaximizedChanged) {
        const liveNav = this.deps.getNavSlice()
        const liveKey = targetToWorkspaceTabKey(liveNav.primaryTarget, catalog.groupedUi.screens)
        setRememberedTabRightStage(
          this.tabRightMemory,
          liveKey,
          liveNav.rightStage,
          liveNav.rightCollapsed,
          liveNav.rightCollapsed ? false : liveNav.rightMaximized,
        )
        sceneChanged = true
      }

      const wasConversationsReconciled = this.hydratedConversationsReconciled
      const primaryWasKnownConv =
        primaryTarget.kind === 'conversation' &&
        this.knownConversationIds.has(primaryTarget.conversationId)

      const softPrune = this.buildSoftPruneContext(catalog, dirtyStandbyTabKeys)
      const prePrunePrimaryTab = next.strip.tabs.find((t) => t.key === primaryKey)
      const primarySoftPruned =
        prePrunePrimaryTab !== undefined &&
        !isWorkspaceTabKeyPruned(primaryKey, catalog) &&
        isWorkspaceTabKeySoftPruned(primaryKey, catalog, softPrune, {
          isTabDirty: prePrunePrimaryTab.dirty === true,
        })

      if (
        this.reconcileSceneCatalog(
          catalog,
          {
            conversationsChanged,
            pluginsChanged,
            groupedUiChanged,
            authChanged,
          },
          softPrune,
        )
      ) {
        sceneChanged = true
      }

      const prevState = this.getState()
      next = reconcileWorkspaceTabsCatalog(next, catalog, this.dynamicMetaByKey, softPrune)
      next = this.applyAutoPinDirty(next)

      if (next !== prevState) {
        this.deps.setWorkspaceTabs(next)
        if (hasPersistedWorkspaceTabsChanged(prevState, next)) {
          sceneChanged = true
        }
      }

      if (sceneChanged) {
        this.persistScene()
      }

      if (this.deps.ensurePluginDoc !== undefined) {
        const extraDocKeys: string[] = []
        for (const entry of next.recentlyClosed) {
          extraDocKeys.push(entry.key)
        }
        const liveNav = this.deps.getNavSlice()
        for (const frame of liveNav.rightStage.tabs) {
          if (frame.kind === 'screen') {
            extraDocKeys.push(targetToWorkspaceTabKey(frame, catalog.groupedUi.screens))
          }
        }
        missingStatusDocs = collectMissingWorkspaceTabStatusDocs(
          next.strip.tabs,
          catalog.groupedUi.screens,
          catalog.pluginDocs,
          catalog.groupedUi.sidebarItems,
          extraDocKeys,
        )
      }

      const isUnseenInitialConvDeepLink =
        !wasConversationsReconciled &&
        primaryTarget.kind === 'conversation' &&
        !primaryWasKnownConv
      const nextHasPrimaryTab = next.strip.tabs.some((t) => t.key === primaryKey)
      const primaryWasJustPruned =
        !primaryChanged && prevHadPrimaryTab && !nextHasPrimaryTab && !isUnseenInitialConvDeepLink
      const primaryRestoredAndSoftPruned =
        primarySoftPruned && !nextHasPrimaryTab && (prevHadPrimaryTab || this.bootSceneTabKeys.has(primaryKey))
      if (primaryWasJustPruned || primaryRestoredAndSoftPruned) {
        if (next.strip.activeKey !== '') {
          const neighbor = resolveWorkspaceTabTarget(next, next.strip.activeKey)
          if (neighbor !== null && !isSameResolvedTarget(neighbor, primaryTarget)) {
            fallbackTarget = neighbor
          }
        } else {
          fallbackTarget = this.resolveSolePrunedTabFallback(primaryTarget, catalog)
        }
        if (primarySoftPruned && prePrunePrimaryTab !== undefined && this.deps.pushNotice !== undefined) {
          const label = prePrunePrimaryTab.label || primaryKey
          autoClosedNoticeTitle = catalog.t('shell.tabs.autoClosedMissing', { label })
        }
      }

      return fallbackTarget
    } finally {
      this.reconciling = false
      if (autoClosedNoticeTitle !== null && this.deps.pushNotice !== undefined) {
        this.deps.pushNotice({
          type: 'notification',
          level: 'info',
          title: autoClosedNoticeTitle,
        })
      }
      if (missingStatusDocs.length > 0 && this.deps.ensurePluginDoc !== undefined) {
        for (const ref of missingStatusDocs) {
          this.deps.ensurePluginDoc(ref.pluginId, ref.doc)
        }
      }
    }
  }

  private commitAfterClose(
    prevActiveKey: string,
    next: WorkspaceTabsControllerState,
    catalog: WorkspaceTabsCatalog,
  ): void {
    const primaryTarget = this.deps.getPrimaryTarget()
    const navOpts = { history: 'replace' } as const
    if (next.strip.tabs.length > 0) {
      this.emitWorkspaceTabsState(next)
      if (next.strip.activeKey !== '' && next.strip.activeKey !== prevActiveKey) {
        const neighborTarget = resolveWorkspaceTabTarget(next, next.strip.activeKey)
        if (neighborTarget !== null && !isSameResolvedTarget(neighborTarget, primaryTarget)) {
          this.deps.openTarget(neighborTarget, navOpts)
        }
      }
      return
    }

    const { profilesLoaded, assetsLoaded } = this.deps.getProfilesSlice()
    const standbyProfileId = resolvePrimaryNewTopicProfileId({
      primaryTarget,
      conversations: catalog.conversations,
      profiles: catalog.profiles,
      plugins: catalog.plugins,
    })
    if (standbyProfileId !== null) {
      const standbyFallback: ResolvedTarget = { kind: 'agent', profileId: standbyProfileId }
      if (isSameResolvedTarget(standbyFallback, primaryTarget)) {
        const seeded = seedSinglePreviewWorkspaceTab(primaryTarget, catalog, {
          recentlyClosed: next.recentlyClosed,
          dynamicMetaByKey: this.dynamicMetaByKey,
        })
        this.emitWorkspaceTabsState(seeded)
        return
      }
      this.emitWorkspaceTabsState(next)
      this.deps.openTarget(standbyFallback, navOpts)
      return
    }

    const fallback = defaultSpaceTarget('conversations', {
      conversations: catalog.conversations as ConversationSummary[],
      profiles: catalog.profiles as Profile[],
      plugins: catalog.plugins,
      assetsLoaded: profilesLoaded || assetsLoaded,
      grouped: this.deps.getGroupedUi(),
    })
    if (fallback !== null && !isSameResolvedTarget(fallback, primaryTarget)) {
      this.emitWorkspaceTabsState(next)
      this.deps.openTarget(fallback, navOpts)
      return
    }

    const seeded = seedSinglePreviewWorkspaceTab(primaryTarget, catalog, {
      fixed: true,
      recentlyClosed: next.recentlyClosed,
      dynamicMetaByKey: this.dynamicMetaByKey,
    })
    this.emitWorkspaceTabsState(seeded)
  }

  private finalizeGuardedClose(
    allowedKeys: ReadonlySet<string>,
    vetoedKeys: ReadonlyArray<string>,
    fallbackActiveKey?: string,
  ): void {
    if (this.disposed || !this.deps.getAuthenticated()) return
    this.deps.runInBatch(() => {
      if (allowedKeys.size > 0) {
        const currentState = this.getState()
        const prevActiveKey = currentState.strip.activeKey
        const catalog = this.buildCatalog()
        const rightByKey = this.snapshotRightByKey()
        const next = closeWorkspaceTabSet(
          currentState,
          allowedKeys,
          catalog,
          rightByKey,
          this.dynamicMetaByKey,
          fallbackActiveKey,
        )
        if (next !== currentState) {
          this.commitAfterClose(prevActiveKey, next, catalog)
        }
      }
      const afterClose = this.getState()
      const firstVetoed = vetoedKeys.find((k) =>
        afterClose.strip.tabs.some((tab) => tab.key === k),
      )
      if (firstVetoed !== undefined && afterClose.strip.activeKey !== firstVetoed) {
        this.activateTab(firstVetoed)
      }
    })
  }

  private closeCandidatesWithGuards(
    rawCandidates: ReadonlyArray<string>,
    opts?: { force?: boolean; fallbackActiveKey?: string },
  ): void {
    const currentState = this.getState()
    const closableCandidates = rawCandidates.filter((key) => {
      const tab = currentState.strip.tabs.find((t) => t.key === key)
      return tab !== undefined && tab.fixed !== true
    })
    if (closableCandidates.length === 0) return

    if (opts?.force === true) {
      this.finalizeGuardedClose(new Set(closableCandidates), [], opts.fallbackActiveKey)
      return
    }

    const allowedKeys = new Set<string>()
    const vetoedKeys: string[] = []
    const asyncChecks: Array<{ key: string; promise: PromiseLike<boolean> }> = []

    for (const key of closableCandidates) {
      const guard = this.closeGuardsByKey.get(key)
      if (guard === undefined) {
        allowedKeys.add(key)
        continue
      }
      if (this.inFlightCloseGuardKeys.has(key)) {
        continue
      }
      let result: boolean | Promise<boolean>
      try {
        result = guard()
      } catch {
        vetoedKeys.push(key)
        continue
      }
      if (
        result !== null &&
        typeof result === 'object' &&
        typeof (result as PromiseLike<boolean>).then === 'function'
      ) {
        this.inFlightCloseGuardKeys.add(key)
        asyncChecks.push({ key, promise: result })
      } else if (result === true) {
        allowedKeys.add(key)
      } else {
        vetoedKeys.push(key)
      }
    }

    if (asyncChecks.length === 0) {
      this.finalizeGuardedClose(allowedKeys, vetoedKeys, opts?.fallbackActiveKey)
      return
    }

    void (async () => {
      try {
        const settled = await Promise.all(
          asyncChecks.map(async ({ key, promise }) => {
            try {
              const allowed = await promise
              return { key, allowed: allowed === true }
            } catch {
              return { key, allowed: false }
            } finally {
              this.inFlightCloseGuardKeys.delete(key)
            }
          }),
        )
        for (const entry of settled) {
          if (entry.allowed) {
            allowedKeys.add(entry.key)
          } else {
            vetoedKeys.push(entry.key)
          }
        }
        this.finalizeGuardedClose(allowedKeys, vetoedKeys, opts?.fallbackActiveKey)
      } catch {
        for (const entry of asyncChecks) {
          this.inFlightCloseGuardKeys.delete(entry.key)
        }
      }
    })()
  }

  activateTab = (key: string): void => {
    this.deps.runInBatch(() => {
      const catalog = this.buildCatalog()
      const next = activateWorkspaceTab(this.getState(), key, catalog, this.dynamicMetaByKey)
      this.emitWorkspaceTabsState(next)
      const target = resolveWorkspaceTabTarget(next, key)
      if (target !== null && !isSameResolvedTarget(target, this.deps.getPrimaryTarget())) {
        this.deps.openTarget(target, { history: 'push' })
      }
    })
  }

  pinTab = (key: string): void => {
    this.preCatalogUnpinnedScreenKeys.delete(key)
    const next = pinWorkspaceTab(this.getState(), key)
    this.emitWorkspaceTabsState(next)
  }

  reorderTab = (fromKey: string, toIndex: number): void => {
    const next = reorderWorkspaceTab(this.getState(), fromKey, toIndex)
    this.emitWorkspaceTabsState(next)
  }

  closeTab = (key: string, opts?: { force?: boolean }): void => {
    this.closeCandidatesWithGuards([key], opts)
  }

  closeTarget = (target: string | ResolvedTarget, opts?: { force?: boolean }): void => {
    const resolved =
      typeof target === 'string'
        ? resolveTargetString(target, [...this.deps.getConversations()])
        : target
    if (resolved === null) return
    const key = this.tabKeyOf(resolved)
    this.closeTab(key, opts)
  }

  closeOtherTabs = (keepKey: string, opts?: { force?: boolean }): void => {
    const state = this.getState()
    if (!state.strip.tabs.some((tab) => tab.key === keepKey)) return
    const candidates = state.strip.tabs
      .filter((tab) => tab.fixed !== true && tab.key !== keepKey)
      .map((tab) => tab.key)
    this.closeCandidatesWithGuards(candidates, { ...opts, fallbackActiveKey: keepKey })
  }

  closeTabsToRight = (pivotKey: string, opts?: { force?: boolean }): void => {
    const state = this.getState()
    const pivotIdx = state.strip.tabs.findIndex((tab) => tab.key === pivotKey)
    if (pivotIdx === -1) return
    const candidates = state.strip.tabs
      .slice(pivotIdx + 1)
      .filter((tab) => tab.fixed !== true)
      .map((tab) => tab.key)
    this.closeCandidatesWithGuards(candidates, { ...opts, fallbackActiveKey: pivotKey })
  }

  closeAllTabs = (opts?: { force?: boolean }): void => {
    const candidates = this.getState().strip.tabs
      .filter((tab) => tab.fixed !== true)
      .map((tab) => tab.key)
    this.closeCandidatesWithGuards(candidates, opts)
  }

  closeGroupTabs = (groupId: string, opts?: { force?: boolean }): void => {
    const catalog = this.buildCatalog()
    const candidates = this.getState().strip.tabs
      .filter((tab) => tab.fixed !== true && resolveWorkspaceTabGroup(tab.key, catalog).id === groupId)
      .map((tab) => tab.key)
    this.closeCandidatesWithGuards(candidates, opts)
  }

  reopenClosedTab = (key?: string): void => {
    this.deps.runInBatch(() => {
      const catalog = this.buildCatalog()
      const { state: next, reopened } = reopenClosedWorkspaceTab(
        this.getState(),
        catalog,
        key,
        this.dynamicMetaByKey,
      )
      if (reopened === null) return
      if (reopened.right !== undefined && reopened.right.stage.tabs.length > 0) {
        setRememberedTabRightStage(
          this.tabRightMemory,
          reopened.key,
          reopened.right.stage,
          reopened.right.collapsed,
          reopened.right.maximized,
        )
        this.sceneDirty = true
      }
      this.emitWorkspaceTabsState(next)
      if (!isSameResolvedTarget(reopened.target, this.deps.getPrimaryTarget())) {
        this.deps.openTarget(reopened.target, { history: 'push', tabMode: 'pinned' })
      } else {
        this.pinTab(reopened.key)
      }
    })
  }

  reopenLastClosedTab = (): void => {
    this.reopenClosedTab()
  }

  resetOnLogoutStorage(): void {
    this.bootSceneSnapshot = undefined
    this.pendingPrimaryOpen = null
    this.deferredPrimaryOpen = null
    this.hydratedFromStorage = false
    this.hydratedConversationsReconciled = false
    this.hydratedPluginsReconciled = false
    this.hydratedProfilesReconciled = false
    this.conversationsLoaded = false
    this.pluginsLoaded = false
    this.lastSyncedPrimary = null
    this.knownConversationIds.clear()
    this.knownConvIdsBeforeStandby.clear()
    this.knownProfileIds.clear()
    this.bootSceneTabKeys.clear()
    this.sessionNavigatedKeys.clear()
    this.hydratedAuthoritativeScreens.clear()
    this.knownAuthoritativeItemIds.clear()
    this.tabRightMemory.clear()
    this.dynamicMetaByKey.clear()
    this.closeGuardsByKey.clear()
    this.inFlightCloseGuardKeys.clear()
    this.preCatalogUnpinnedScreenKeys.clear()
    this.sceneDirty = false
  }

  resetOnLogoutState(): void {
    const prev = this.getState()
    const hadState =
      prev.strip.tabs.length > 0 ||
      prev.strip.activeKey !== '' ||
      prev.recentlyClosed.length > 0 ||
      Object.keys(prev.targetByKey).length > 0
    this.tabRightMemory.clear()
    this.dynamicMetaByKey.clear()
    this.closeGuardsByKey.clear()
    this.inFlightCloseGuardKeys.clear()
    this.preCatalogUnpinnedScreenKeys.clear()
    this.sceneDirty = false
    if (hadState) {
      this.deps.setWorkspaceTabs(createEmptyWorkspaceTabsState())
    }
  }
}
