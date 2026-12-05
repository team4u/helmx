/**
 * Store-owned unified workspace scene & multi-tab controller for HelmxExternalStore:
 * - Single owner of `WorkspaceTabsControllerState`, per-tab companion right-stage
 *   memory (`tabRightMemory` keyed by canonical `tabKey`, covering all 5 primary
 *   tab kinds), and sidebar `spaceMemory`;
 * - Dual-tier persistence (`sessionStorage` + `localStorage`) via `@helmx/ui`'s
 *   `UiStateStore` (`workspace-scene-model.ts`), with zero legacy `helmx:workspace-tabs:v1` I/O;
 * - Reconciles deleted conversations (calling `uiState.evictScope('conv:<id>')`)
 *   and disabled plugins across tabs, companion right stages, `spaceMemory`, and `recentlyClosed`;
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
import { createWebTranslator } from '../../i18n/catalog.js'
import {
  activateWorkspaceTab,
  applyWorkspaceTabDynamicMeta,
  closeWorkspaceTabSet,
  createEmptyWorkspaceTabsState,
  isPluginRightStageFramePruned,
  isRightStageFramePruned,
  isWorkspaceTabKeyPruned,
  isWorkspaceTargetPruned,
  pinWorkspaceTab,
  reconcileWorkspaceTabsCatalog,
  rekeyPreCatalogScreenTabs,
  reopenLastClosedWorkspaceTab,
  resolvePrimaryNewTopicProfileId,
  resolveWorkspaceTabTarget,
  seedSinglePreviewWorkspaceTab,
  syncWorkspacePrimaryTarget,
  targetToWorkspaceTabKey,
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
  matchesScreenEntryTarget,
  type SpaceTargetInput,
} from '../space-navigation.js'
import {
  isNarrowViewportForSplit,
  isSameResolvedTarget,
  resolveTargetString,
  type GroupedUiSpecs,
  type ResolvedTarget,
  type SpaceMemoryKey,
} from '../types.js'
import {
  hydrateSpaceMemoryFromScene,
  hydrateTabRightMemoryFromScene,
  hydrateWorkspaceTabsFromScene,
  resolveHomeLandingFromScene,
  saveWorkspaceScene,
  type BootSceneResolution,
  type HomeLandingSceneCandidate,
  type WorkspaceSceneSnapshot,
} from '../workspace-scene-model.js'
import { emptyPlan } from './helpers.js'
import type {
  ConversationBackgroundSlice,
  NavSlice,
  NotifyPlan,
  ProfilesSlice,
  StoreDomainKey,
} from './types.js'

const WORKSPACE_TAB_RECONCILE_DOMAINS: ReadonlyArray<StoreDomainKey> = [
  'primaryTarget',
  'homeLanding',
  'conversations',
  'conversationBackground',
  'plugins',
  'groupedUi',
  'profiles',
  'locale',
  'auth',
  'rightStage',
  'rightMaximized',
]

export interface PrimaryTabOpenIntent {
  mode?: 'preview' | 'pinned'
  committedFromStandbyProfileId?: string
}

export interface StoreWorkspaceTabsDeps {
  readonly uiState: UiStateStore
  readonly bootScene: WorkspaceSceneSnapshot | undefined
  readonly bootResolution?: BootSceneResolution
  readonly getAuthenticated: () => boolean
  readonly getKernelBootId: () => string | null
  readonly getHomeLandingPending: () => boolean
  readonly getPrimaryTarget: () => ResolvedTarget
  readonly getNavSlice: () => NavSlice
  readonly patchNav: (patch: Partial<NavSlice>, plan?: NotifyPlan, deferEmit?: boolean) => void
  readonly getConversations: () => ReadonlyArray<ConversationSummary>
  readonly getConversationBackgroundSlice: () => ConversationBackgroundSlice
  readonly getPlugins: () => ReadonlyArray<PluginSummary>
  readonly getGroupedUi: () => GroupedUiSpecs
  readonly getProfilesSlice: () => ProfilesSlice
  readonly getLocale: () => HelmxLocale
  readonly openTarget: (
    target: string | ResolvedTarget,
    opts?: {
      split?: boolean
      highlightEntryId?: string
      history?: 'push' | 'replace'
      tabMode?: 'preview' | 'pinned'
      committedFromStandbyProfileId?: string
      skipRememberOutgoing?: boolean
    },
  ) => void
  readonly runInBatch: <T>(fn: () => T) => T
  readonly emit: (plan: NotifyPlan) => void
}

export class StoreWorkspaceTabsController {
  private readonly deps: StoreWorkspaceTabsDeps
  private state: WorkspaceTabsControllerState = createEmptyWorkspaceTabsState()
  private bootSceneSnapshot: WorkspaceSceneSnapshot | undefined
  private readonly tabRightMemory: Map<string, RememberedTabRightStage>
  private readonly dynamicMetaByKey = new Map<string, ScreenTabMetaUpdate>()
  private readonly closeGuardsByKey = new Map<string, ScreenBeforeTabCloseHandler>()
  private readonly inFlightCloseGuardKeys = new Set<string>()
  private spaceMemory: Partial<Record<SpaceMemoryKey, ResolvedTarget>>
  private disposed = false
  private hydratedFromStorage = false
  private hydratedConversationsReconciled = false
  private hydratedPluginsReconciled = false
  private conversationsLoaded = false
  private pluginsLoaded = false
  private lastSyncedPrimary: ResolvedTarget | null = null
  private knownConversationIds = new Set<number>()
  private knownConvIdsBeforeStandby = new Set<number>()
  private pendingPrimaryOpen: PrimaryTabOpenIntent | null = null
  private deferredPrimaryOpen: { key: string; intent: PrimaryTabOpenIntent } | null = null
  private composerDirtyUnsubscribe: (() => void) | null = null
  private reconciling = false
  private sceneDirty = false

  constructor(deps: StoreWorkspaceTabsDeps) {
    this.deps = deps
    this.bootSceneSnapshot = deps.bootScene
    this.tabRightMemory =
      deps.bootResolution !== undefined
        ? deps.bootResolution.tabRightMemory
        : hydrateTabRightMemoryFromScene(deps.bootScene)
    this.spaceMemory =
      deps.bootResolution !== undefined
        ? deps.bootResolution.spaceMemory
        : hydrateSpaceMemoryFromScene(deps.bootScene)
    this.composerDirtyUnsubscribe = subscribeComposerDirty(() => {
      this.autoPinDirtyConversations()
    })
  }

  getState = (): WorkspaceTabsControllerState => this.state

  dispose(): void {
    this.disposed = true
    this.composerDirtyUnsubscribe?.()
    this.composerDirtyUnsubscribe = null
    this.pendingPrimaryOpen = null
    this.deferredPrimaryOpen = null
    this.dynamicMetaByKey.clear()
    this.closeGuardsByKey.clear()
    this.inFlightCloseGuardKeys.clear()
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
        prev.dirty === meta.dirty
      ) {
        return
      }
      this.dynamicMetaByKey.set(key, meta)
    }
    if (!this.deps.getAuthenticated() || this.reconciling) return
    if (!this.state.strip.tabs.some((tab) => tab.key === key)) return
    const catalog = this.buildCatalog()
    const next = applyWorkspaceTabDynamicMeta(this.state, key, meta, catalog)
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

  getSpaceMemory = (): Partial<Record<SpaceMemoryKey, ResolvedTarget>> => this.spaceMemory

  rememberSpaceTarget = (space: SpaceMemoryKey, target: ResolvedTarget): void => {
    const prev = this.spaceMemory[space]
    if (prev !== undefined && isSameResolvedTarget(prev, target)) return
    this.spaceMemory[space] = target
    this.sceneDirty = true
  }

  deleteSpaceMemory = (space: SpaceMemoryKey, persistNow = false): void => {
    if (!Object.hasOwn(this.spaceMemory, space)) return
    delete this.spaceMemory[space]
    this.sceneDirty = true
    if (persistNow) this.persistScene()
  }

  resetSpaceMemory = (initial: Partial<Record<SpaceMemoryKey, ResolvedTarget>> = {}): void => {
    this.spaceMemory = { ...initial }
    this.sceneDirty = false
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
   * spaceMemory, recentlyClosed + closed companion right stages) and evict its `conv:<id>` scope
   * from `UiStateStore`.
   */
  pruneDeletedConversation = (
    conversationId: number,
    plan?: NotifyPlan,
    deferEmit = false,
  ): void => {
    this.deps.uiState.evictScope(`conv:${conversationId}`)
    this.knownConversationIds.delete(conversationId)

    const emitPlan = plan ?? emptyPlan()
    let changed = pruneConversationFromRightStageMemory(this.tabRightMemory, conversationId)

    const nav = this.deps.getNavSlice()
    const prunedLive = removeConversationFromRightStage(nav.rightStage, conversationId)
    if (prunedLive !== nav.rightStage) {
      const nextCollapsed = prunedLive.tabs.length === 0 ? false : nav.rightCollapsed
      const nextMaximized = nextCollapsed ? false : nav.rightMaximized
      this.deps.patchNav(
        {
          rightStage: prunedLive,
          rightCollapsed: nextCollapsed,
          rightMaximized: nextMaximized,
        },
        emitPlan,
        true,
      )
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

    for (const space of Object.keys(this.spaceMemory) as SpaceMemoryKey[]) {
      const target = this.spaceMemory[space]
      if (target?.kind === 'conversation' && target.conversationId === conversationId) {
        delete this.spaceMemory[space]
        changed = true
      }
    }

    let closedChanged = false
    const nextRecentlyClosed = this.state.recentlyClosed.flatMap((entry) => {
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
      this.state = {
        ...this.state,
        recentlyClosed: nextRecentlyClosed,
      }
      emitPlan.domains.add('workspaceTabs')
      emitPlan.domains.add('all')
      changed = true
    }

    if (changed) {
      this.persistScene()
      if (!deferEmit && plan === undefined && emitPlan.domains.size > 0) {
        this.deps.emit(emitPlan)
      }
    }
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
      workspaceTabs: this.state,
      tabRightMemory: this.tabRightMemory,
      activePrimaryTarget: nav.primaryTarget,
      activeRightStage: activeRight,
      spaceMemory: this.spaceMemory,
      screens: this.deps.getGroupedUi().screens,
    })
  }

  private buildCatalog(): WorkspaceTabsCatalog {
    const rawConversations = this.deps.getConversations()
    const rawPlugins = this.deps.getPlugins()
    const profilesSlice = this.deps.getProfilesSlice()
    const rawProfiles = profilesSlice.profiles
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
    return {
      conversations,
      conversationsLoaded: this.conversationsLoaded,
      background: this.deps.getConversationBackgroundSlice().snapshot.byConversation,
      plugins,
      pluginsLoaded: this.pluginsLoaded,
      groupedUi: this.deps.getGroupedUi(),
      profiles,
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

  private applyAutoPinDirty(state: WorkspaceTabsControllerState): WorkspaceTabsControllerState {
    const summary = getComposerDirtySummary()
    if (!summary.anyDirty || summary.conversationIds.length === 0) return state
    let next = state
    for (const convId of summary.conversationIds) {
      const key = `c/${convId}`
      const tab = next.strip.tabs.find((t) => t.key === key)
      if (tab !== undefined && tab.preview === true) {
        next = pinWorkspaceTab(next, key)
      }
    }
    return next
  }

  private emitWorkspaceTabsState(next: WorkspaceTabsControllerState): void {
    if (next === this.state) return
    this.state = next
    this.persistScene()
    const plan = emptyPlan()
    plan.domains.add('workspaceTabs')
    plan.domains.add('all')
    this.deps.emit(plan)
  }

  autoPinDirtyConversations(): void {
    if (!this.deps.getAuthenticated() || this.reconciling) return
    const next = this.applyAutoPinDirty(this.state)
    this.emitWorkspaceTabsState(next)
  }

  private reconcileSceneCatalog(catalog: WorkspaceTabsCatalog, plan: NotifyPlan): boolean {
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
      catalog.conversationsLoaded && (firstConvReconcile || plan.domains.has('conversations'))
    const shouldCheckPlugins =
      catalog.pluginsLoaded &&
      (firstPluginsReconcile ||
        plan.domains.has('plugins') ||
        plan.domains.has('groupedUi') ||
        plan.domains.has('auth'))

    if (shouldCheckConversations || shouldCheckPlugins) {
      const shouldPruneMemoryFrame = (frame: RightStageFrame): boolean => {
        if (shouldCheckPlugins && isPluginRightStageFramePruned(frame, catalog)) return true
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
            return shouldCheckPlugins && isWorkspaceTabKeyPruned(tabKey, catalog)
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
        this.deps.patchNav(
          {
            rightStage: prunedLive,
            rightCollapsed: nextCollapsed,
            rightMaximized: nextMaximized,
          },
          plan,
          true,
        )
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

      for (const space of Object.keys(this.spaceMemory) as SpaceMemoryKey[]) {
        const remembered = this.spaceMemory[space]
        if (remembered !== undefined && isWorkspaceTargetPruned(remembered, catalog)) {
          delete this.spaceMemory[space]
          changed = true
        }
      }
    }

    return changed
  }

  reconcileFromPlan(plan: NotifyPlan): ResolvedTarget | null {
    if (this.reconciling) return null
    if (
      !this.sceneDirty &&
      !WORKSPACE_TAB_RECONCILE_DOMAINS.some((domain) => plan.domains.has(domain))
    ) {
      return null
    }
    if (!this.deps.getAuthenticated()) {
      this.pendingPrimaryOpen = null
      return null
    }

    this.reconciling = true
    try {
      const catalog = this.buildCatalog()
      let next = this.state
      let sceneChanged = this.sceneDirty

      if (!this.hydratedFromStorage) {
        this.hydratedFromStorage = true
        const loaded = hydrateWorkspaceTabsFromScene(this.bootSceneSnapshot, catalog)
        if (loaded.strip.tabs.length > 0 || loaded.recentlyClosed.length > 0) {
          next = loaded
        }
      }

      const preRekey = rekeyPreCatalogScreenTabs(next, catalog.groupedUi.screens)
      if (preRekey.rekeyed.size > 0) {
        next = preRekey.state
        for (const [oldKey, newKey] of preRekey.rekeyed.entries()) {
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

      if (this.deps.getHomeLandingPending()) {
        this.lastSyncedPrimary = null
        this.pendingPrimaryOpen = null
        this.deferredPrimaryOpen = null
        next = reconcileWorkspaceTabsCatalog(next, catalog, this.dynamicMetaByKey)
        next = this.applyAutoPinDirty(next)
        this.reconcileSceneCatalog(catalog, plan)
        if (next !== this.state) {
          this.state = next
          plan.domains.add('workspaceTabs')
          plan.domains.add('all')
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

      if (this.deferredPrimaryOpen !== null && this.deferredPrimaryOpen.key !== primaryKey) {
        this.deferredPrimaryOpen = null
      }

      const pending = this.pendingPrimaryOpen
      this.pendingPrimaryOpen = null
      const activeIntent: PrimaryTabOpenIntent | null =
        pending ?? (this.deferredPrimaryOpen?.key === primaryKey ? this.deferredPrimaryOpen.intent : null)

      let committedFromStandbyProfileId = activeIntent?.committedFromStandbyProfileId
      if (
        committedFromStandbyProfileId === undefined &&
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
          committedFromStandbyProfileId = prevPrimary.profileId
        }
      }

      if (primaryTarget.kind !== 'agent' || primaryChanged) {
        this.knownConvIdsBeforeStandby = new Set(catalog.conversations.map((c) => c.id))
      }

      const primaryPruned = isWorkspaceTargetPruned(primaryTarget, catalog)
      const pendingMode = activeIntent?.mode
      // Mobile preview protection (<= 860px, where the horizontal tab bar is hidden):
      // default/'preview' opens as 'pinned' so tapping Conversations & Notes accumulates tabs cleanly in [N].
      const effectiveMode: 'preview' | 'pinned' | undefined = isNarrowViewportForSplit()
        ? 'pinned'
        : pendingMode

      if (primaryPruned) {
        if (primaryChanged && (committedFromStandbyProfileId !== undefined || pendingMode !== undefined)) {
          this.deferredPrimaryOpen = {
            key: primaryKey,
            intent: {
              ...(pendingMode !== undefined ? { mode: pendingMode } : {}),
              ...(committedFromStandbyProfileId !== undefined ? { committedFromStandbyProfileId } : {}),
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
          next = syncWorkspacePrimaryTarget(next, primaryTarget, catalog, {
            ...(committedFromStandbyProfileId !== undefined
              ? { committedFromStandbyProfileId }
              : {}),
            ...(effectiveMode !== undefined ? { mode: effectiveMode } : {}),
            dynamicMetaByKey: this.dynamicMetaByKey,
          })
        }
      }

      this.lastSyncedPrimary = primaryTarget

      // Sync active tab's live rightStage into tabRightMemory when rightStage/rightMaximized updated directly (e.g. test hydration).
      if (plan.domains.has('rightStage') || plan.domains.has('rightMaximized')) {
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

      if (this.reconcileSceneCatalog(catalog, plan)) {
        sceneChanged = true
      }

      next = reconcileWorkspaceTabsCatalog(next, catalog, this.dynamicMetaByKey)
      next = this.applyAutoPinDirty(next)

      if (next !== this.state) {
        this.state = next
        plan.domains.add('workspaceTabs')
        plan.domains.add('all')
        sceneChanged = true
      }

      if (sceneChanged) {
        this.persistScene()
      }

      const isUnseenInitialConvDeepLink =
        !wasConversationsReconciled &&
        primaryTarget.kind === 'conversation' &&
        !primaryWasKnownConv
      const nextHasPrimaryTab = next.strip.tabs.some((t) => t.key === primaryKey)
      const primaryWasJustPruned =
        !primaryChanged && prevHadPrimaryTab && !nextHasPrimaryTab && !isUnseenInitialConvDeepLink
      if (primaryWasJustPruned && next.strip.activeKey !== '') {
        const neighbor = resolveWorkspaceTabTarget(next, next.strip.activeKey)
        if (neighbor !== null && !isSameResolvedTarget(neighbor, primaryTarget)) {
          return neighbor
        }
      }

      return null
    } finally {
      this.reconciling = false
    }
  }

  /**
   * When the user explicitly closes workspace tab(s), never let `spaceMemory` keep
   * pointing at a closed document tab (otherwise clicking a quickEntry rail icon
   * after closing all note tabs resurrects the last closed note instead of opening
   * the clean base view such as "All Notes").
   */
  private reconcileSpaceMemoryAfterClose(
    closedKeys: ReadonlySet<string>,
    next: WorkspaceTabsControllerState,
    catalog: WorkspaceTabsCatalog,
  ): void {
    const screens = catalog.groupedUi.screens
    const openKeySet = new Set(next.strip.tabs.map((tab) => tab.key))
    const orderedKeys: string[] = []
    const seen = new Set<string>()
    for (const key of next.strip.mru) {
      if (openKeySet.has(key) && !seen.has(key)) {
        seen.add(key)
        orderedKeys.push(key)
      }
    }
    for (const tab of next.strip.tabs) {
      if (!seen.has(tab.key)) {
        seen.add(tab.key)
        orderedKeys.push(tab.key)
      }
    }

    for (const spaceKey of Object.keys(this.spaceMemory) as SpaceMemoryKey[]) {
      if (!spaceKey.startsWith('screen:') && spaceKey !== 'views') continue
      const remembered = this.spaceMemory[spaceKey]
      if (remembered === undefined || remembered.kind !== 'screen') continue
      const rememberedTabKey = targetToWorkspaceTabKey(remembered, screens)
      if (!closedKeys.has(rememberedTabKey)) continue

      const baseTarget: ResolvedTarget = {
        kind: 'screen',
        pluginId: remembered.pluginId,
        screenId: remembered.screenId,
      }
      let replacement: ResolvedTarget | undefined
      for (const key of orderedKeys) {
        const candidate = resolveWorkspaceTabTarget(next, key)
        if (candidate !== null && matchesScreenEntryTarget(candidate, baseTarget)) {
          replacement = candidate
          break
        }
      }
      if (replacement !== undefined) {
        this.spaceMemory[spaceKey] = replacement
      } else if (spaceKey.startsWith('screen:')) {
        delete this.spaceMemory[spaceKey]
      } else if (remembered.params !== undefined) {
        this.spaceMemory[spaceKey] = baseTarget
      }
      this.sceneDirty = true
    }
  }

  private commitAfterClose(
    prevActiveKey: string,
    next: WorkspaceTabsControllerState,
    catalog: WorkspaceTabsCatalog,
    closedKeys: ReadonlySet<string>,
  ): void {
    const primaryTarget = this.deps.getPrimaryTarget()
    const navOpts = closedKeys.has(prevActiveKey)
      ? ({ history: 'replace', skipRememberOutgoing: true } as const)
      : ({ history: 'replace' } as const)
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
        const prevActiveKey = this.state.strip.activeKey
        const catalog = this.buildCatalog()
        const rightByKey = this.snapshotRightByKey()
        const next = closeWorkspaceTabSet(
          this.state,
          allowedKeys,
          catalog,
          rightByKey,
          this.dynamicMetaByKey,
          fallbackActiveKey,
        )
        if (next !== this.state) {
          this.reconcileSpaceMemoryAfterClose(allowedKeys, next, catalog)
          this.commitAfterClose(prevActiveKey, next, catalog, allowedKeys)
        }
      }
      const firstVetoed = vetoedKeys.find((k) =>
        this.state.strip.tabs.some((tab) => tab.key === k),
      )
      if (firstVetoed !== undefined && this.state.strip.activeKey !== firstVetoed) {
        this.activateTab(firstVetoed)
      }
    })
  }

  private closeCandidatesWithGuards(
    rawCandidates: ReadonlyArray<string>,
    opts?: { force?: boolean; fallbackActiveKey?: string },
  ): void {
    const closableCandidates = rawCandidates.filter((key) => {
      const tab = this.state.strip.tabs.find((t) => t.key === key)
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
      const next = activateWorkspaceTab(this.state, key, catalog, this.dynamicMetaByKey)
      this.emitWorkspaceTabsState(next)
      const target = resolveWorkspaceTabTarget(next, key)
      if (target !== null && !isSameResolvedTarget(target, this.deps.getPrimaryTarget())) {
        this.deps.openTarget(target, { history: 'push' })
      }
    })
  }

  pinTab = (key: string): void => {
    const next = pinWorkspaceTab(this.state, key)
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
    if (!this.state.strip.tabs.some((tab) => tab.key === keepKey)) return
    const candidates = this.state.strip.tabs
      .filter((tab) => tab.fixed !== true && tab.key !== keepKey)
      .map((tab) => tab.key)
    this.closeCandidatesWithGuards(candidates, { ...opts, fallbackActiveKey: keepKey })
  }

  closeTabsToRight = (pivotKey: string, opts?: { force?: boolean }): void => {
    const pivotIdx = this.state.strip.tabs.findIndex((tab) => tab.key === pivotKey)
    if (pivotIdx === -1) return
    const candidates = this.state.strip.tabs
      .slice(pivotIdx + 1)
      .filter((tab) => tab.fixed !== true)
      .map((tab) => tab.key)
    this.closeCandidatesWithGuards(candidates, { ...opts, fallbackActiveKey: pivotKey })
  }

  closeAllTabs = (opts?: { force?: boolean }): void => {
    const candidates = this.state.strip.tabs
      .filter((tab) => tab.fixed !== true)
      .map((tab) => tab.key)
    this.closeCandidatesWithGuards(candidates, opts)
  }

  reopenLastClosedTab = (): void => {
    this.deps.runInBatch(() => {
      const catalog = this.buildCatalog()
      const { state: next, reopened } = reopenLastClosedWorkspaceTab(
        this.state,
        catalog,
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

  resetOnLogoutStorage(): void {
    this.bootSceneSnapshot = undefined
    this.pendingPrimaryOpen = null
    this.deferredPrimaryOpen = null
    this.hydratedFromStorage = false
    this.hydratedConversationsReconciled = false
    this.hydratedPluginsReconciled = false
    this.conversationsLoaded = false
    this.pluginsLoaded = false
    this.lastSyncedPrimary = null
    this.knownConversationIds.clear()
    this.knownConvIdsBeforeStandby.clear()
    this.tabRightMemory.clear()
    this.dynamicMetaByKey.clear()
    this.closeGuardsByKey.clear()
    this.inFlightCloseGuardKeys.clear()
    this.spaceMemory = {}
    this.sceneDirty = false
  }

  resetOnLogoutState(plan: NotifyPlan, deferEmit: boolean): void {
    const empty = createEmptyWorkspaceTabsState()
    const hadState =
      this.state.strip.tabs.length > 0 ||
      this.state.strip.activeKey !== '' ||
      this.state.recentlyClosed.length > 0 ||
      Object.keys(this.state.targetByKey).length > 0
    this.state = empty
    this.tabRightMemory.clear()
    this.dynamicMetaByKey.clear()
    this.closeGuardsByKey.clear()
    this.inFlightCloseGuardKeys.clear()
    this.spaceMemory = { settings: { kind: 'profiles' } }
    this.sceneDirty = false
    if (hadState) {
      plan.domains.add('workspaceTabs')
      plan.domains.add('all')
    }
    if (!deferEmit) {
      this.deps.emit(plan)
    }
  }
}
