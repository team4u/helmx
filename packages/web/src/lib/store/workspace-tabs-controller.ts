/**
 * Store-owned workspace multi-tab controller for HelmxExternalStore:
 * - Owns `WorkspaceTabsControllerState`, `localStorage` persistence under
 *   `helmx:workspace-tabs:v1`, catalog pruning, and the bounded memory-only
 *   recently-closed tab stack;
 * - Replaces the legacy module-global standby commit token via explicit
 *   `preparePrimaryTabOpen({ mode, committedFromStandbyProfileId })`;
 * - Subscribes to `composer-dirty` solely to promote active preview
 *   conversation tabs to pinned when unsubmitted input exists, keeping
 *   `ConversationWindowStage` keep-alive and `TabStripItem.dirty` decoupled.
 */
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
  closeAllWorkspaceTabs,
  closeOtherWorkspaceTabs,
  closeWorkspaceTab,
  closeWorkspaceTabsToRight,
  createEmptyWorkspaceTabsState,
  isWorkspaceTargetPruned,
  loadWorkspaceTabs,
  pinWorkspaceTab,
  reconcileWorkspaceTabsCatalog,
  reopenLastClosedWorkspaceTab,
  resolvePrimaryNewTopicProfileId,
  resolveWorkspaceTabTarget,
  saveWorkspaceTabs,
  seedSinglePreviewWorkspaceTab,
  syncWorkspacePrimaryTarget,
  targetToWorkspaceTabKey,
  WORKSPACE_TABS_STORAGE_KEY,
  type WorkspaceTabsCatalog,
  type WorkspaceTabsControllerState,
} from '../../shell/workspace-tabs-model.js'
import { defaultSpaceTarget } from '../space-navigation.js'
import { removeStorageItem } from '../storage.js'
import {
  isSameResolvedTarget,
  type GroupedUiSpecs,
  type ResolvedTarget,
} from '../types.js'
import { emptyPlan } from './helpers.js'
import type { ConversationBackgroundSlice, NotifyPlan, ProfilesSlice, StoreDomainKey } from './types.js'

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
]

export interface PrimaryTabOpenIntent {
  mode?: 'preview' | 'pinned'
  committedFromStandbyProfileId?: string
}

export interface StoreWorkspaceTabsDeps {
  readonly getAuthenticated: () => boolean
  readonly getKernelBootId: () => string | null
  readonly getHomeLandingPending: () => boolean
  readonly getPrimaryTarget: () => ResolvedTarget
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
    },
  ) => void
  readonly runInBatch: <T>(fn: () => T) => T
  readonly emit: (plan: NotifyPlan) => void
}

export class StoreWorkspaceTabsController {
  private readonly deps: StoreWorkspaceTabsDeps
  private state: WorkspaceTabsControllerState = createEmptyWorkspaceTabsState()
  private hydratedFromStorage = false
  private conversationsLoaded = false
  private pluginsLoaded = false
  private lastSyncedPrimary: ResolvedTarget | null = null
  private knownConvIdsBeforeStandby = new Set<number>()
  private pendingPrimaryOpen: PrimaryTabOpenIntent | null = null
  private deferredPrimaryOpen: { key: string; intent: PrimaryTabOpenIntent } | null = null
  private composerDirtyUnsubscribe: (() => void) | null = null
  private reconciling = false

  constructor(deps: StoreWorkspaceTabsDeps) {
    this.deps = deps
    this.composerDirtyUnsubscribe = subscribeComposerDirty(() => {
      this.autoPinDirtyConversations()
    })
  }

  getState = (): WorkspaceTabsControllerState => this.state

  dispose(): void {
    this.composerDirtyUnsubscribe?.()
    this.composerDirtyUnsubscribe = null
    this.pendingPrimaryOpen = null
    this.deferredPrimaryOpen = null
  }

  preparePrimaryTabOpen(opts: PrimaryTabOpenIntent): void {
    this.pendingPrimaryOpen = opts
  }

  private buildCatalog(): WorkspaceTabsCatalog {
    const rawConversations = this.deps.getConversations()
    const rawPlugins = this.deps.getPlugins()
    const rawProfiles = this.deps.getProfilesSlice().profiles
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
    saveWorkspaceTabs(next)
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

  reconcileFromPlan(plan: NotifyPlan): ResolvedTarget | null {
    if (this.reconciling) return null
    if (!WORKSPACE_TAB_RECONCILE_DOMAINS.some((domain) => plan.domains.has(domain))) {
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
      if (!this.hydratedFromStorage) {
        this.hydratedFromStorage = true
        const loaded = loadWorkspaceTabs(catalog)
        if (loaded.strip.tabs.length > 0) {
          next = loaded
        }
      }

      if (this.deps.getHomeLandingPending()) {
        this.lastSyncedPrimary = null
        this.pendingPrimaryOpen = null
        this.deferredPrimaryOpen = null
        next = reconcileWorkspaceTabsCatalog(next, catalog)
        next = this.applyAutoPinDirty(next)
        if (next !== this.state) {
          this.state = next
          saveWorkspaceTabs(next)
          plan.domains.add('workspaceTabs')
          plan.domains.add('all')
        }
        return null
      }

      const primaryTarget = this.deps.getPrimaryTarget()
      const primaryKey = targetToWorkspaceTabKey(primaryTarget)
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
            ...(pendingMode !== undefined ? { mode: pendingMode } : {}),
          })
        }
      }

      this.lastSyncedPrimary = primaryTarget
      next = reconcileWorkspaceTabsCatalog(next, catalog)
      next = this.applyAutoPinDirty(next)

      if (next !== this.state) {
        this.state = next
        saveWorkspaceTabs(next)
        plan.domains.add('workspaceTabs')
        plan.domains.add('all')
      }

      const nextHasPrimaryTab = next.strip.tabs.some((t) => t.key === primaryKey)
      const primaryWasJustPruned = !primaryChanged && prevHadPrimaryTab && !nextHasPrimaryTab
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

  private commitAfterClose(
    prevActiveKey: string,
    next: WorkspaceTabsControllerState,
    catalog: WorkspaceTabsCatalog,
  ): void {
    const primaryTarget = this.deps.getPrimaryTarget()
    if (next.strip.tabs.length > 0) {
      this.emitWorkspaceTabsState(next)
      if (next.strip.activeKey !== '' && next.strip.activeKey !== prevActiveKey) {
        const neighborTarget = resolveWorkspaceTabTarget(next, next.strip.activeKey)
        if (neighborTarget !== null && !isSameResolvedTarget(neighborTarget, primaryTarget)) {
          this.deps.openTarget(neighborTarget, { history: 'replace' })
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
        })
        this.emitWorkspaceTabsState(seeded)
        return
      }
      this.emitWorkspaceTabsState(next)
      this.deps.openTarget(standbyFallback, { history: 'replace' })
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
      this.deps.openTarget(fallback, { history: 'replace' })
      return
    }

    const seeded = seedSinglePreviewWorkspaceTab(primaryTarget, catalog, {
      fixed: true,
      recentlyClosed: next.recentlyClosed,
    })
    this.emitWorkspaceTabsState(seeded)
  }

  activateTab = (key: string): void => {
    this.deps.runInBatch(() => {
      const catalog = this.buildCatalog()
      const next = activateWorkspaceTab(this.state, key, catalog)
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

  closeTab = (key: string): void => {
    this.deps.runInBatch(() => {
      const prevActiveKey = this.state.strip.activeKey
      const catalog = this.buildCatalog()
      const next = closeWorkspaceTab(this.state, key, catalog)
      if (next === this.state) return
      this.commitAfterClose(prevActiveKey, next, catalog)
    })
  }

  closeOtherTabs = (keepKey: string): void => {
    this.deps.runInBatch(() => {
      const prevActiveKey = this.state.strip.activeKey
      const catalog = this.buildCatalog()
      const next = closeOtherWorkspaceTabs(this.state, keepKey, catalog)
      if (next === this.state) return
      this.commitAfterClose(prevActiveKey, next, catalog)
    })
  }

  closeTabsToRight = (pivotKey: string): void => {
    this.deps.runInBatch(() => {
      const prevActiveKey = this.state.strip.activeKey
      const catalog = this.buildCatalog()
      const next = closeWorkspaceTabsToRight(this.state, pivotKey, catalog)
      if (next === this.state) return
      this.commitAfterClose(prevActiveKey, next, catalog)
    })
  }

  closeAllTabs = (): void => {
    this.deps.runInBatch(() => {
      const prevActiveKey = this.state.strip.activeKey
      const catalog = this.buildCatalog()
      const next = closeAllWorkspaceTabs(this.state, catalog)
      if (next === this.state) return
      this.commitAfterClose(prevActiveKey, next, catalog)
    })
  }

  reopenLastClosedTab = (): void => {
    this.deps.runInBatch(() => {
      const catalog = this.buildCatalog()
      const { state: next, reopened } = reopenLastClosedWorkspaceTab(this.state, catalog)
      if (reopened === null) return
      this.emitWorkspaceTabsState(next)
      if (!isSameResolvedTarget(reopened.target, this.deps.getPrimaryTarget())) {
        this.deps.openTarget(reopened.target, { history: 'push', tabMode: 'pinned' })
      } else {
        this.pinTab(reopened.key)
      }
    })
  }

  resetOnLogoutStorage(): void {
    removeStorageItem(WORKSPACE_TABS_STORAGE_KEY)
    this.pendingPrimaryOpen = null
    this.deferredPrimaryOpen = null
    this.hydratedFromStorage = false
    this.conversationsLoaded = false
    this.pluginsLoaded = false
    this.lastSyncedPrimary = null
    this.knownConvIdsBeforeStandby.clear()
  }

  resetOnLogoutState(plan: NotifyPlan, deferEmit: boolean): void {
    const empty = createEmptyWorkspaceTabsState()
    if (
      this.state.strip.tabs.length > 0 ||
      this.state.strip.activeKey !== '' ||
      this.state.recentlyClosed.length > 0 ||
      Object.keys(this.state.targetByKey).length > 0
    ) {
      this.state = empty
      plan.domains.add('workspaceTabs')
      plan.domains.add('all')
    } else {
      this.state = empty
    }
    if (!deferEmit) {
      this.deps.emit(plan)
    }
  }
}
