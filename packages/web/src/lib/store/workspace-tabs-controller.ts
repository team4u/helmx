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
  UiPreferences,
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
  detachWorkspaceTab,
  hasPersistedWorkspaceTabsChanged,
  promotePinnedQuickEntryPreviewTabs,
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
  activateRightStageTab,
  activeRightStageFrame,
  closeRightStageTab,
  EMPTY_RIGHT_STAGE,
  excludePrimaryTargetFrame,
  isDuplicateOfPrimaryTarget,
  isSameRightStageState,
  openRightStageTab,
  pruneConversationFromRightStageMemory,
  pruneRightStageFrames,
  pruneRightStageMemory,
  removeConversationFromRightStage,
  restoreRememberedRightStage,
  rightStageFrameKey,
  rightStagePlacementAfterDroppingFrames,
  setRememberedTabRightStage,
  type RememberedTabRightStage,
  type RightStageFrame,
  type RightStageState,
  type RightStageTabMode,
} from '../right-stage-model.js'
import {
  defaultSpaceTarget,
  type SpaceTargetInput,
} from '../space-navigation.js'
import {
  isInlineRightStageViewport,
  isSameResolvedTarget,
  resolveTargetString,
  type ActiveModal,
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

/** Strip intent waiting for a target the catalog does not know yet (pending tab: late SSE delivery). */
export interface PrimaryTabOpenIntent {
  mode?: 'preview' | 'pinned'
  replaceTabKey?: string
}

/**
 * One primary navigation as a single scene transition: user clicks, browser history, home landing, SSE
 * fallbacks, `sp.*` param changes and right-stage promotion all enter through `openPrimary` with this intent.
 */
export interface PrimaryOpenIntent {
  /** Strip intent for the incoming tab (omitted → the target family's default preview/pinned rule). */
  readonly mode?: 'preview' | 'pinned'
  /** Open tab whose slot the incoming target takes over (`replaceTarget`). */
  readonly replaceTarget?: ResolvedTarget
  /** Focus the primary panel (default `true`). */
  readonly focus?: boolean
  readonly highlightedEntry?: NavSlice['highlightedEntry']
  /** Right-stage promotion: the frame leaves the stage and its remainder stays with the outgoing tab. */
  readonly promotedRightFrameKey?: string
  /** Browser history entry: an absent `rightFrame` keeps the remembered stage collapsed; the modal rides along. */
  readonly external?: { readonly rightFrame: RightStageFrame | null; readonly activeModal: ActiveModal }
  /** Home landing restores the persisted scene's own companion placement verbatim. */
  readonly placement?: RememberedTabRightStage
  /** Optional explicit lock override (e.g. home landing restoring a persisted locked split stage). */
  readonly rightLocked?: boolean
  /** Catalog-invalidation fallbacks keep the live split untouched instead of swapping per-tab stages. */
  readonly keepRightStage?: boolean
}

const EMPTY_PLACEMENT: RememberedTabRightStage = { stage: EMPTY_RIGHT_STAGE, collapsed: false, maximized: false }

const rightStageNavPatch = (placement: RememberedTabRightStage): Partial<NavSlice> => ({
  rightStage: placement.stage,
  rightCollapsed: placement.collapsed,
  rightMaximized: placement.maximized,
})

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
  readonly getUiPreferences?: () => UiPreferences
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
      focus?: boolean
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
  private knownConversationIds = new Set<number>()
  /** Conversations known when the standby page was entered (frozen while on standby); `null` until first taken. */
  private knownConvIdsBeforeStandby: Set<number> | null = null
  private knownProfileIds = new Set<string>()
  /** Pending tab: strip intent for a target the catalog does not know yet, applied by the reconcile that sees it. */
  private pendingOpen: { key: string; intent: PrimaryTabOpenIntent } | null = null
  private composerDirtyUnsubscribe: (() => void) | null = null
  private standbyDirtyUnsubscribe: (() => void) | null = null
  private reconciling = false
  private sceneDirty = false
  /** True while a locked right stage was temporarily auto-collapsed solely to avoid duplicating `primaryTarget`. */
  private lockedAutoCollapsed = false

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
    this.pendingOpen = null
    this.clearPerTabSideTables()
    this.bootSceneTabKeys.clear()
    this.sessionNavigatedKeys.clear()
    this.hydratedAuthoritativeScreens.clear()
    this.knownAuthoritativeItemIds.clear()
    this.knownProfileIds.clear()
  }

  /**
   * Drop the per-tab side tables. Shared by `dispose` and both logout phases: `UiStateStore.clearAll()`
   * and `resetStandbyDrafts()` notify subscribers synchronously between the two phases, so the second
   * one cannot rely on the first having kept these empty.
   */
  private clearPerTabSideTables(): void {
    this.dynamicMetaByKey.clear()
    this.closeGuardsByKey.clear()
    this.inFlightCloseGuardKeys.clear()
    this.preCatalogUnpinnedScreenKeys.clear()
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

  // -------------------------------------------------------------------------
  // Unified Scene Memory (Single Owner)
  // -------------------------------------------------------------------------
  //
  // The live `nav.rightStage` IS the active primary tab's companion stage; `tabRightMemory` only remembers
  // the stages of non-active tabs. A primary transition moves the outgoing live stage into memory and the
  // incoming remembered stage into nav, so no right-stage action ever writes the active tab back.

  private liveRightStageEntry(nav: NavSlice): RememberedTabRightStage | undefined {
    if (nav.rightStage.tabs.length === 0) return undefined
    return {
      stage: nav.rightStage,
      collapsed: nav.rightCollapsed,
      maximized: nav.rightCollapsed ? false : nav.rightMaximized,
    }
  }

  /** Remember (or forget) a non-active tab's companion stage. */
  private rememberTabRightStage(tabKey: string, entry: RememberedTabRightStage | undefined): void {
    if (entry === undefined) {
      this.tabRightMemory.delete(tabKey)
      return
    }
    setRememberedTabRightStage(this.tabRightMemory, tabKey, entry.stage, entry.collapsed, entry.maximized)
    this.sceneDirty = true
  }

  /** Take the incoming tab's remembered stage out of memory (it moves into nav) and restore it for `target`. */
  private takeRememberedRightStage(tabKey: string, target: ResolvedTarget): RememberedTabRightStage {
    const remembered = this.tabRightMemory.get(tabKey)
    this.tabRightMemory.delete(tabKey)
    return restoreRememberedRightStage(remembered, target, isInlineRightStageViewport()) ?? EMPTY_PLACEMENT
  }

  /** Drop a conversation from every companion stage: non-active memory and the live stage of the active tab. */
  pruneConversationFromRightStages = (conversationId: number): void => {
    let changed = pruneConversationFromRightStageMemory(this.tabRightMemory, conversationId)
    const nav = this.deps.getNavSlice()
    if (this.pruneLiveRightStage(nav, removeConversationFromRightStage(nav.rightStage, conversationId))) {
      changed = true
    }
    if (changed) {
      this.sceneDirty = true
      this.persistScene()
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

  /** The single entry for every primary navigation; see `PrimaryOpenIntent`. */
  openPrimary = (target: ResolvedTarget, intent: PrimaryOpenIntent): void => {
    this.applyPrimaryOpen(target, intent, this.buildCatalog(), { fresh: true })
  }

  /**
   * One primary transition: resolve the strip intent against the catalog, sync the strip, and swap the
   * companion stage, committing tabs + nav + persistence inside one batch so nothing re-enters through a
   * later reconcile pass.
   */
  private applyPrimaryOpen(
    target: ResolvedTarget,
    intent: PrimaryOpenIntent,
    catalog: WorkspaceTabsCatalog,
    options: { fresh: boolean },
  ): void {
    const nav = this.deps.getNavSlice()
    const prevPrimary = nav.primaryTarget
    const outgoingTabKey = this.tabKeyOf(prevPrimary)
    const incomingTabKey = this.tabKeyOf(target)
    const sameSlot = outgoingTabKey === incomingTabKey
    const primaryChanged = !isSameResolvedTarget(prevPrimary, target)
    const state = this.getState()
    const pruned = isWorkspaceTargetPruned(target, catalog)

    // A standby tab whose first conversation just committed takes that conversation in place (pinned).
    let replaceTabKey = intent.replaceTarget !== undefined ? this.tabKeyOf(intent.replaceTarget) : undefined
    let mode = intent.mode
    if (
      replaceTabKey === undefined &&
      primaryChanged &&
      prevPrimary.kind === 'agent' &&
      target.kind === 'conversation'
    ) {
      const matched = catalog.conversations.find((c) => c.id === target.conversationId)
      const isNewProfileConversation =
        !this.knownConvIdsBeforeStandby?.has(target.conversationId) &&
        (matched === undefined || matched.profileId === prevPrimary.profileId)
      if (isNewProfileConversation) {
        replaceTabKey = `agent:${prevPrimary.profileId}`
        mode = 'pinned'
      }
    }
    if (target.kind !== 'agent' || primaryChanged || this.knownConvIdsBeforeStandby === null) {
      this.knownConvIdsBeforeStandby = new Set(catalog.conversations.map((c) => c.id))
    }

    // A freshly navigated agent/screen tab is protected from soft-pruning until its source hydrates.
    if (primaryChanged || options.fresh) {
      if (incomingTabKey.startsWith('agent:') && !this.hydratedProfilesReconciled) {
        this.sessionNavigatedKeys.add(incomingTabKey)
      } else if (incomingTabKey.startsWith('screen:')) {
        const qIdx = incomingTabKey.indexOf('?')
        const coord = (qIdx === -1 ? incomingTabKey : incomingTabKey.slice(0, qIdx)).slice('screen:'.length)
        if (!this.hydratedAuthoritativeScreens.has(coord)) {
          this.sessionNavigatedKeys.add(incomingTabKey)
        }
      }
    }

    const dirtyStandbyTabKeys = this.collectDirtyStandbyTabKeys(state, target)
    const prevHadPrimaryTab = state.strip.tabs.some((t) => t.key === incomingTabKey)
    let next = state
    if (pruned) {
      // Pending tab: the target renders as primary now; its strip intent waits for the catalog (late SSE).
      if (primaryChanged && (replaceTabKey !== undefined || mode !== undefined)) {
        this.pendingOpen = {
          key: incomingTabKey,
          intent: {
            ...(mode !== undefined ? { mode } : {}),
            ...(replaceTabKey !== undefined ? { replaceTabKey } : {}),
          },
        }
      }
    } else {
      this.pendingOpen = null
      if (
        primaryChanged ||
        state.strip.activeKey === '' ||
        state.strip.activeKey !== incomingTabKey ||
        mode === 'pinned'
      ) {
        if (mode === 'pinned') {
          this.preCatalogUnpinnedScreenKeys.delete(incomingTabKey)
        } else if (catalog.groupedUi.screens.length === 0 && target.kind === 'screen' && !prevHadPrimaryTab) {
          this.preCatalogUnpinnedScreenKeys.add(incomingTabKey)
        }
        next = syncWorkspacePrimaryTarget(state, target, catalog, {
          ...(replaceTabKey !== undefined ? { replaceTabKey } : {}),
          ...(mode !== undefined ? { mode } : {}),
          dynamicMetaByKey: this.dynamicMetaByKey,
          dirtyStandbyTabKeys,
        })
      }
    }

    const placement = intent.keepRightStage
      ? null
      : (intent.placement ??
        this.resolvePrimaryPlacement(nav, target, intent, { sameSlot, primaryChanged, replaceTabKey }))

    this.deps.runInBatch(() => {
      if (next !== state) this.deps.setWorkspaceTabs(next)
      this.deps.patchNav({
        primaryTarget: target,
        ...(placement !== null ? rightStageNavPatch(placement) : {}),
        ...(intent.rightLocked !== undefined ? { rightLocked: intent.rightLocked } : {}),
        ...(intent.focus !== false ? { focusedPanel: 'primary' as const } : {}),
        ...(intent.highlightedEntry !== undefined ? { highlightedEntry: intent.highlightedEntry } : {}),
        // Browser history keeps transient workbench params; every other primary change drops them.
        ...(primaryChanged && intent.external === undefined ? { workbenchParams: null } : {}),
        ...(intent.external !== undefined ? { activeModal: intent.external.activeModal } : {}),
      })
      this.persistScene()
    })
  }

  /**
   * Companion placement for a primary transition; `null` leaves the live stage untouched (same slot, same
   * target). On a slot change the outgoing live stage is remembered and the incoming tab's stage restored.
   */
  private resolvePrimaryPlacement(
    nav: NavSlice,
    target: ResolvedTarget,
    intent: PrimaryOpenIntent,
    context: { sameSlot: boolean; primaryChanged: boolean; replaceTabKey: string | undefined },
  ): RememberedTabRightStage | null {
    const { sameSlot, primaryChanged, replaceTabKey } = context
    const outgoingTabKey = this.tabKeyOf(nav.primaryTarget)
    const incomingTabKey = this.tabKeyOf(target)
    const live = this.liveRightStageEntry(nav)

    if (intent.promotedRightFrameKey !== undefined) {
      this.lockedAutoCollapsed = false
      const remainder = closeRightStageTab(nav.rightStage, intent.promotedRightFrameKey)
      if (sameSlot || nav.rightLocked) {
        return remainder.tabs.length > 0
          ? {
              stage: remainder,
              collapsed: nav.rightCollapsed,
              maximized: nav.rightCollapsed ? false : nav.rightMaximized,
            }
          : EMPTY_PLACEMENT
      }
      this.rememberTabRightStage(
        outgoingTabKey,
        remainder.tabs.length > 0 ? { stage: remainder, collapsed: false, maximized: false } : undefined,
      )
      return this.takeRememberedRightStage(incomingTabKey, target)
    }

    if (intent.external !== undefined) {
      this.lockedAutoCollapsed = false
      const { rightFrame } = intent.external
      if (!sameSlot && !nav.rightLocked) this.rememberTabRightStage(outgoingTabKey, live)
      const base: RightStageState =
        sameSlot || nav.rightLocked
          ? nav.rightStage
          : (this.tabRightMemory.get(incomingTabKey)?.stage ?? EMPTY_RIGHT_STAGE)
      if (!nav.rightLocked) this.tabRightMemory.delete(incomingTabKey)
      if (rightFrame === null || isDuplicateOfPrimaryTarget(rightFrame, target)) {
        // Non-destructive URL sync: a URL without `?right=` never deletes a saved stage; it stays collapsed
        // so one click expands it back.
        const preserved = nav.rightLocked ? base : excludePrimaryTargetFrame(base, target)
        return preserved.tabs.length > 0 ? { stage: preserved, collapsed: true, maximized: false } : EMPTY_PLACEMENT
      }
      const baseStage = nav.rightLocked ? base : excludePrimaryTargetFrame(base, target)
      const key = rightStageFrameKey(rightFrame)
      const mode: RightStageTabMode = baseStage.previewKey === key ? 'preview' : 'pinned'
      return { stage: openRightStageTab(baseStage, rightFrame, { mode }), collapsed: false, maximized: false }
    }

    if (nav.rightLocked && nav.rightStage.tabs.length > 0) {
      const activeFrame = activeRightStageFrame(nav.rightStage)
      const activeDuplicatesPrimary =
        activeFrame !== undefined && isDuplicateOfPrimaryTarget(activeFrame, target)
      if (!activeDuplicatesPrimary) {
        if (this.lockedAutoCollapsed) {
          this.lockedAutoCollapsed = false
          const collapsed = !isInlineRightStageViewport()
          return { stage: nav.rightStage, collapsed, maximized: false }
        }
        return null
      }
      const fallbackRight = nav.rightStage.tabs.find((frame) => !isDuplicateOfPrimaryTarget(frame, target))
      if (fallbackRight !== undefined) {
        this.lockedAutoCollapsed = false
        return {
          stage: activateRightStageTab(nav.rightStage, rightStageFrameKey(fallbackRight)),
          collapsed: nav.rightCollapsed,
          maximized: nav.rightCollapsed ? false : nav.rightMaximized,
        }
      }
      if (!nav.rightCollapsed) this.lockedAutoCollapsed = true
      return { stage: nav.rightStage, collapsed: true, maximized: false }
    }

    this.lockedAutoCollapsed = false

    if (sameSlot) {
      if (!primaryChanged || nav.rightStage.tabs.length === 0) return null
      const deduped = excludePrimaryTargetFrame(nav.rightStage, target)
      return isSameRightStageState(nav.rightStage, deduped)
        ? null
        : rightStagePlacementAfterDroppingFrames(nav, deduped)
    }

    if (replaceTabKey === outgoingTabKey) {
      // The outgoing tab is replaced in place: its live stage (minus the duplicate) transfers to the incoming slot.
      const migrated = excludePrimaryTargetFrame(nav.rightStage, target)
      this.tabRightMemory.delete(outgoingTabKey)
      return migrated.tabs.length > 0 ? rightStagePlacementAfterDroppingFrames(nav, migrated) : EMPTY_PLACEMENT
    }

    this.rememberTabRightStage(outgoingTabKey, live)
    if (replaceTabKey !== undefined && replaceTabKey !== incomingTabKey) {
      // A background tab's slot is replaced: its remembered stage migrates to the incoming tab.
      const migrated = this.tabRightMemory.get(replaceTabKey)
      this.tabRightMemory.delete(replaceTabKey)
      if (migrated !== undefined && !this.tabRightMemory.has(incomingTabKey)) {
        this.tabRightMemory.set(incomingTabKey, migrated)
      }
    }
    return this.takeRememberedRightStage(incomingTabKey, target)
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
      this.pruneConversationFromRightStages(conversationId)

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
        this.sceneDirty = true
        this.persistScene()
      }
    })
  }

  persistScene = (): void => {
    if (!this.deps.getAuthenticated() || this.deps.getHomeLandingPending()) return
    this.sceneDirty = false
    const nav = this.deps.getNavSlice()
    saveWorkspaceScene(this.deps.uiState, {
      workspaceTabs: this.getState(),
      tabRightMemory: this.tabRightMemory,
      activePrimaryTarget: nav.primaryTarget,
      activeRightStage: this.liveRightStageEntry(nav),
      rightLocked: nav.rightLocked,
      screens: this.deps.getGroupedUi().screens,
    })
  }

  /**
   * Commit a pruned live right stage into nav (collapse resets when the stage empties); returns whether
   * anything changed. The live stage belongs to the active tab, so no memory write is involved.
   */
  private pruneLiveRightStage(nav: NavSlice, prunedLive: RightStageState): boolean {
    if (prunedLive === nav.rightStage) return false
    const nextCollapsed = prunedLive.tabs.length === 0 ? false : nav.rightCollapsed
    this.deps.patchNav({
      rightStage: prunedLive,
      rightCollapsed: nextCollapsed,
      rightMaximized: nextCollapsed ? false : nav.rightMaximized,
    })
    return true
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
      ...(this.deps.getUiPreferences !== undefined
        ? { sidebarViews: this.deps.getUiPreferences().sidebarViews }
        : {}),
      ...(this.deps.getPluginDocsMap !== undefined ? { pluginDocs: this.deps.getPluginDocsMap() } : {}),
      ...(viewedScreenTargets.length > 0 ? { viewedScreenTargets } : {}),
      profiles,
      profilesReady,
      locale,
      t: createWebTranslator(locale),
    }
  }

  /** All companion stages keyed by tab: non-active memory plus the active tab's live stage. */
  private snapshotRightByKey(): Map<string, RememberedTabRightStage> {
    const nav = this.deps.getNavSlice()
    const map = new Map<string, RememberedTabRightStage>(this.tabRightMemory)
    const activeKey = this.tabKeyOf(nav.primaryTarget)
    const live = this.liveRightStageEntry(nav)
    if (live === undefined) map.delete(activeKey)
    else map.set(activeKey, live)
    return map
  }

  private collectDirtyStandbyTabKeys(
    state: WorkspaceTabsControllerState,
    extraTarget?: ResolvedTarget,
  ): ReadonlySet<string> {
    const dirty = new Set<string>()
    const recordIfDirty = (target: Extract<ResolvedTarget, { kind: 'agent' }>): void => {
      const draftKey = standbyDraftKey({
        panel: 'primary',
        profileId: target.profileId,
        nodeId: target.nodeId,
        cwd: target.cwd,
      })
      if (isStandbyDraftDirty(draftKey)) dirty.add(`agent:${target.profileId}`)
    }
    for (const tab of state.strip.tabs) {
      if (!tab.key.startsWith('agent:')) continue
      const target = resolveWorkspaceTabTarget(state, tab.key)
      if (target?.kind === 'agent') recordIfDirty(target)
    }
    if (extraTarget?.kind === 'agent') recordIfDirty(extraTarget)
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

    const standbyFallback = this.resolveStandbyTarget(primaryTarget, catalog)
    if (standbyFallback !== null && !isSameResolvedTarget(standbyFallback, primaryTarget)) {
      return standbyFallback
    }

    const fallback = defaultSpaceTarget('conversations', this.buildSpaceTargetInput(catalog))
    return fallback !== null && !isSameResolvedTarget(fallback, primaryTarget) ? fallback : null
  }

  private buildSpaceTargetInput(catalog: WorkspaceTabsCatalog): SpaceTargetInput {
    const { profilesLoaded, assetsLoaded } = this.deps.getProfilesSlice()
    return {
      conversations: catalog.conversations,
      profiles: catalog.profiles,
      plugins: catalog.plugins,
      assetsLoaded: profilesLoaded || assetsLoaded,
      grouped: this.deps.getGroupedUi(),
    }
  }

  /** Standby page of the profile a new topic from `primaryTarget` would use (`null` without a selectable profile). */
  private resolveStandbyTarget(
    primaryTarget: ResolvedTarget,
    catalog: WorkspaceTabsCatalog,
  ): ResolvedTarget | null {
    const profileId = resolvePrimaryNewTopicProfileId({
      primaryTarget,
      conversations: catalog.conversations,
      profiles: catalog.profiles,
      plugins: catalog.plugins,
    })
    return profileId !== null ? { kind: 'agent', profileId } : null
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
      if (
        this.pruneLiveRightStage(
          nav,
          pruneRightStageFrames(nav.rightStage, shouldPruneMemoryFrame),
        )
      ) {
        changed = true
      }
    }

    return changed
  }

  /**
   * Catalog reconciliation — the one place that infers from state: hydrates the persisted strip once, re-keys
   * and demotes pre-catalog screen tabs, prunes deleted conversations / disabled plugins / missing screen
   * items across the strip, companion stages and `recentlyClosed`, lands a pending tab whose target the
   * catalog just learned, and — when the active tab itself vanished — applies the fallback navigation in
   * this same pass. Primary navigation never flows back through here.
   */
  reconcileFromStates(prev: HelmxZustandState, current: HelmxZustandState): void {
    if (this.reconciling) return
    const conversationsChanged = prev.live.conversations !== current.live.conversations
    const pluginsChanged = prev.live.plugins !== current.live.plugins
    const groupedUiChanged = prev.groupedUi !== current.groupedUi
    const authChanged = prev.auth !== current.auth
    const rightStageChanged =
      prev.nav.rightStage !== current.nav.rightStage ||
      prev.nav.rightCollapsed !== current.nav.rightCollapsed
    const rightMaximizedChanged = prev.nav.rightMaximized !== current.nav.rightMaximized
    const rightLockedChanged = prev.nav.rightLocked !== current.nav.rightLocked
    if (rightLockedChanged && !current.nav.rightLocked) {
      this.lockedAutoCollapsed = false
      // Unlocking transfers ownership of the live right stage to the active primary tab:
      // discard any stale pre-lock companion entry for this active tab to preserve single ownership.
      this.tabRightMemory.delete(this.tabKeyOf(current.nav.primaryTarget))
    } else if (
      this.lockedAutoCollapsed &&
      isSameResolvedTarget(prev.nav.primaryTarget, current.nav.primaryTarget) &&
      rightStageChanged
    ) {
      // Any direct right-stage mutation (manual expand/collapse/open) while staying on the same primary
      // overrides the transient auto-collapse flag.
      this.lockedAutoCollapsed = false
    }
    const profilesErrorChanged =
      prev.loadErrors['assets:profiles'] !== current.loadErrors['assets:profiles']
    const uiPreferencesChanged = prev.prefs.uiPreferences !== current.prefs.uiPreferences
    const domainChanged =
      prev.nav.primaryTarget !== current.nav.primaryTarget ||
      prev.homeLandingPending !== current.homeLandingPending ||
      conversationsChanged ||
      prev.conversationBackground !== current.conversationBackground ||
      pluginsChanged ||
      groupedUiChanged ||
      uiPreferencesChanged ||
      prev.profilesSlice !== current.profilesSlice ||
      profilesErrorChanged ||
      prev.prefs.locale !== current.prefs.locale ||
      prev.prefs.localePreference !== current.prefs.localePreference ||
      authChanged ||
      rightStageChanged ||
      rightMaximizedChanged ||
      rightLockedChanged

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

    if (!this.sceneDirty && !domainChanged && !hasRelevantPluginDocChange) return
    if (!this.deps.getAuthenticated()) {
      this.pendingOpen = null
      return
    }

    this.reconciling = true
    let missingStatusDocs: Array<{ pluginId: string; doc: string }> = []
    let autoClosedNoticeTitle: string | null = null
    try {
      const catalog = this.buildCatalog()
      const initialState = this.getState()
      let next = initialState
      let sceneChanged = this.sceneDirty
      // The live stage is the active tab's own storage: a direct change only needs the scene re-persisted.
      if (rightStageChanged || rightMaximizedChanged || rightLockedChanged) sceneChanged = true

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
          catalog.sidebarViews,
        )
        this.preCatalogUnpinnedScreenKeys.clear()
        if (demoted !== next) {
          next = demoted
          sceneChanged = true
        }
      }

      if (uiPreferencesChanged && catalog.groupedUi.screens.length > 0) {
        const promoted = promotePinnedQuickEntryPreviewTabs(
          next,
          catalog.groupedUi.screens,
          catalog.groupedUi.sidebarItems,
          catalog.sidebarViews,
        )
        if (promoted !== next) {
          next = promoted
          sceneChanged = true
        }
      }

      // Hydration / re-key / demote yield the strip the rest of this pass builds on: stage it into the batch
      // state so the primary transitions below read it.
      if (next !== initialState) {
        this.deps.setWorkspaceTabs(next)
      }

      if (this.deps.getHomeLandingPending()) {
        this.pendingOpen = null
        const dirtyKeys = this.collectDirtyStandbyTabKeys(next)
        const softPrune = this.buildSoftPruneContext(catalog, dirtyKeys)
        next = reconcileWorkspaceTabsCatalog(next, catalog, this.dynamicMetaByKey, softPrune)
        next = this.applyAutoPinDirty(next)
        this.reconcileSceneCatalog(
          catalog,
          { conversationsChanged, pluginsChanged, groupedUiChanged, authChanged },
          softPrune,
        )
        if (next !== initialState) {
          this.deps.setWorkspaceTabs(next)
        }
        // Never overwrite persisted scene with the placeholder boot location before home landing settles.
        return
      }

      const primaryTarget = this.deps.getPrimaryTarget()
      const primaryKey = targetToWorkspaceTabKey(primaryTarget, catalog.groupedUi.screens)
      const primaryPruned = isWorkspaceTargetPruned(primaryTarget, catalog)
      // A primary navigated in this very batch must never be "fallen back" from below (the user just chose it).
      const primaryChangedInBatch = !isSameResolvedTarget(prev.nav.primaryTarget, current.nav.primaryTarget)

      // Pending tab: the target the catalog did not know yet is now known → land its full strip intent here.
      if (this.pendingOpen !== null) {
        const pending = this.pendingOpen
        this.pendingOpen = null
        if (pending.key === primaryKey && !primaryPruned) {
          this.applyPrimaryOpen(primaryTarget, { ...pending.intent, focus: false }, catalog, { fresh: false })
          next = this.getState()
        }
      } else if (!primaryPruned && next.strip.activeKey !== primaryKey) {
        // Primaries that never passed through `openPrimary` (cold boot, post-login hydration): settle the
        // strip only; focus and the live stage stay where the boot put them.
        this.applyPrimaryOpen(primaryTarget, { focus: false }, catalog, { fresh: !this.bootSceneTabKeys.has(primaryKey) })
        next = this.getState()
      }

      const prevHadPrimaryTab = next.strip.tabs.some((t) => t.key === primaryKey)
      const dirtyStandbyTabKeys = this.collectDirtyStandbyTabKeys(next, primaryTarget)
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
          { conversationsChanged, pluginsChanged, groupedUiChanged, authChanged },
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
        !primaryChangedInBatch && prevHadPrimaryTab && !nextHasPrimaryTab && !isUnseenInitialConvDeepLink
      const primaryRestoredAndSoftPruned =
        primarySoftPruned && !nextHasPrimaryTab && (prevHadPrimaryTab || this.bootSceneTabKeys.has(primaryKey))
      if (primaryWasJustPruned || primaryRestoredAndSoftPruned) {
        // The active tab vanished: land the fallback in this same pass (neighbor → sole-tab fallback).
        let fallbackTarget: ResolvedTarget | null = null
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
        if (fallbackTarget !== null) {
          this.deps.openTarget(fallbackTarget, { history: 'replace', focus: false })
        }
      }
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

    const standbyFallback = this.resolveStandbyTarget(primaryTarget, catalog)
    if (standbyFallback !== null) {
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

    const fallback = defaultSpaceTarget('conversations', this.buildSpaceTargetInput(catalog))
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

  private finalizeMoveTabToRightStage(targetKey: string): void {
    if (this.disposed || !this.deps.getAuthenticated()) return
    const state = this.getState()
    const tab = state.strip.tabs.find((t) => t.key === targetKey)
    if (tab === undefined) return
    const nav = this.deps.getNavSlice()
    const isActive = targetKey === state.strip.activeKey

    if (!isActive) {
      const movedTarget = resolveWorkspaceTabTarget(state, targetKey)
      if (movedTarget === null) return
      if (isDuplicateOfPrimaryTarget(movedTarget, nav.primaryTarget)) return
      const catalog = this.buildCatalog()
      const nextTabs = detachWorkspaceTab(state, targetKey, catalog, this.dynamicMetaByKey)
      this.tabRightMemory.delete(targetKey)
      this.deps.runInBatch(() => {
        if (nextTabs !== state) this.deps.setWorkspaceTabs(nextTabs)
        const nextRightStage = openRightStageTab(nav.rightStage, movedTarget, { mode: 'pinned' })
        this.deps.patchNav({
          rightStage: nextRightStage,
          rightCollapsed: false,
          rightMaximized: false,
          focusedPanel: 'split',
        })
        this.persistScene()
      })
      return
    }

    if (state.strip.tabs.length <= 1) return
    const movedTarget = nav.primaryTarget
    const catalog = this.buildCatalog()
    const nextTabs = detachWorkspaceTab(state, targetKey, catalog, this.dynamicMetaByKey)
    if (nextTabs === state || nextTabs.strip.tabs.length === 0 || nextTabs.strip.activeKey === '') return
    const fallbackKey = nextTabs.strip.activeKey
    const fallbackTarget = resolveWorkspaceTabTarget(nextTabs, fallbackKey)
    if (fallbackTarget === null || isSameResolvedTarget(fallbackTarget, movedTarget)) return

    this.deps.runInBatch(() => {
      this.lockedAutoCollapsed = false
      this.tabRightMemory.delete(targetKey)
      const baseStage = nav.rightLocked
        ? nav.rightStage
        : this.takeRememberedRightStage(fallbackKey, fallbackTarget).stage
      const cleanBase = nav.rightLocked ? baseStage : excludePrimaryTargetFrame(baseStage, fallbackTarget)
      const nextRightStage = openRightStageTab(cleanBase, movedTarget, { mode: 'pinned' })
      this.deps.setWorkspaceTabs(nextTabs)
      this.deps.patchNav({
        primaryTarget: fallbackTarget,
        rightStage: nextRightStage,
        rightCollapsed: false,
        rightMaximized: false,
        focusedPanel: 'split',
        workbenchParams: null,
      })
      this.persistScene()
    })
  }

  /**
   * Move a workspace tab (`key`, or active tab when omitted) into the right split stage.
   * Respects async close guards on dirty tabs before detaching them from the primary strip.
   */
  moveTabToRightStage = (key?: string): void => {
    const state = this.getState()
    const targetKey = key ?? state.strip.activeKey
    const tab = state.strip.tabs.find((t) => t.key === targetKey)
    if (tab === undefined || tab.fixed === true) return
    const isActive = targetKey === state.strip.activeKey
    if (isActive && state.strip.tabs.length <= 1) return
    const guard = this.closeGuardsByKey.get(targetKey)
    if (guard === undefined) {
      this.finalizeMoveTabToRightStage(targetKey)
      return
    }
    if (this.inFlightCloseGuardKeys.has(targetKey)) return
    let result: boolean | Promise<boolean>
    try {
      result = guard()
    } catch {
      if (!isActive) this.activateTab(targetKey)
      return
    }
    if (
      result !== null &&
      typeof result === 'object' &&
      typeof (result as PromiseLike<boolean>).then === 'function'
    ) {
      this.inFlightCloseGuardKeys.add(targetKey)
      void Promise.resolve(result)
        .then((allowed) => {
          if (allowed === true) {
            this.finalizeMoveTabToRightStage(targetKey)
          } else if (!isActive && this.getState().strip.tabs.some((t) => t.key === targetKey)) {
            this.activateTab(targetKey)
          }
        })
        .catch(() => {
          if (!isActive && this.getState().strip.tabs.some((t) => t.key === targetKey)) {
            this.activateTab(targetKey)
          }
        })
        .finally(() => {
          this.inFlightCloseGuardKeys.delete(targetKey)
        })
      return
    }
    if (result === true) {
      this.finalizeMoveTabToRightStage(targetKey)
    } else if (!isActive) {
      this.activateTab(targetKey)
    }
  }

  /** Storage-side logout reset: forget the boot scene, hydration markers, known catalogs and per-tab side tables. */
  resetOnLogoutStorage(): void {
    this.bootSceneSnapshot = undefined
    this.pendingOpen = null
    this.hydratedFromStorage = false
    this.hydratedConversationsReconciled = false
    this.hydratedPluginsReconciled = false
    this.hydratedProfilesReconciled = false
    this.conversationsLoaded = false
    this.pluginsLoaded = false
    this.knownConversationIds.clear()
    this.knownConvIdsBeforeStandby = null
    this.knownProfileIds.clear()
    this.bootSceneTabKeys.clear()
    this.sessionNavigatedKeys.clear()
    this.hydratedAuthoritativeScreens.clear()
    this.knownAuthoritativeItemIds.clear()
    this.tabRightMemory.clear()
    this.clearPerTabSideTables()
    this.sceneDirty = false
    this.lockedAutoCollapsed = false
  }

  /** Clears the reactive tab state plus the per-tab side tables (re-populatable between the two logout phases). */
  resetOnLogoutState(): void {
    const prev = this.getState()
    const hadState =
      prev.strip.tabs.length > 0 ||
      prev.strip.activeKey !== '' ||
      prev.recentlyClosed.length > 0 ||
      Object.keys(prev.targetByKey).length > 0
    this.tabRightMemory.clear()
    this.clearPerTabSideTables()
    this.sceneDirty = false
    this.lockedAutoCollapsed = false
    if (hadState) {
      this.deps.setWorkspaceTabs(createEmptyWorkspaceTabsState())
    }
  }
}
