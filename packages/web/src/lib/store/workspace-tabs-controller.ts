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
import type { ScreenBeforeTabCloseHandler, ScreenTabMetaUpdate, UiStateStore } from '@helmx/ui'
import type { ConversationSummary, HelmxLocale, PluginSummary, UiPreferences } from '@helmx/protocol/browser'
import { getComposerDirtySummary, subscribeComposerDirty } from '../../conversation/composer-dirty.js'
import { clearPendingComposerInserts } from '../../conversation/composer-insert-bridge.js'
import { getRightStageDirtyKeys } from '../../conversation/right-stage-dirty.js'
import { isStandbyDraftDirty, standbyDraftKey, subscribeStandbyDrafts } from '../../conversation/standby-model.js'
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
  isPluginRightStageFramePruned,
  isRightStageFramePruned,
  isRightStageFrameSoftPruned,
  isWorkspaceTabKeyPruned,
  isWorkspaceTabKeySoftPruned,
  isWorkspaceTargetPruned,
  pinWorkspaceTab,
  promotePinnedQuickEntryPreviewTabs,
  pruneClosedEntryRight,
  reconcileWorkspaceTabsCatalog,
  rekeyPreCatalogScreenTabs,
  reopenClosedWorkspaceTab,
  reorderWorkspaceTab,
  replaceWorkspaceTab,
  resolveLockedRightStageForTarget,
  resolvePrimaryNewTopicProfileId,
  resolveWorkspaceTabGroup,
  resolveWorkspaceTabTarget,
  rightStageFrameConversationId,
  seedSinglePreviewWorkspaceTab,
  syncWorkspacePrimaryTarget,
  targetToWorkspaceTabKey,
  type WorkspaceTabSoftPruneContext,
  type WorkspaceTabsCatalog,
  type WorkspaceTabsControllerState,
} from '../../shell/workspace-tabs-model.js'
import {
  activeRightStageFrame,
  canPromoteRightFrame,
  closeRightStageTab,
  collectRightStageConversationFrameIds,
  EMPTY_RIGHT_STAGE,
  excludePrimaryTargetFrame,
  isDuplicateOfPrimaryTarget,
  isSameRightStageState,
  openRightStageTab,
  pruneConversationFromRightStageMemory,
  pruneRightStageFrames,
  pruneRightStageMemory,
  removeConversationFromRightStage,
  replaceRightStageTab,
  restoreRememberedRightStage,
  rightStageFrameAsResolvedTarget,
  rightStageFrameKey,
  rightStagePlacementAfterDroppingFrames,
  setRememberedTabRightStage,
  type RememberedTabRightStage,
  type RightStageFrame,
  type RightStageState,
  type RightStageTabMode,
} from '../right-stage-model.js'
import { defaultSpaceTarget, type SpaceTargetInput } from '../space-navigation.js'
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
import type { ConversationBackgroundSlice, NavSlice, ProfilesSlice } from './types.js'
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

/**
 * Nav patch carrying a companion right stage placement (stage + collapse/maximize);
 * `patchNav` ignores unchanged fields.
 */
export const rightStageNavPatch = (placement: RememberedTabRightStage): Partial<NavSlice> => ({
  rightStage: placement.stage,
  rightCollapsed: placement.collapsed,
  rightMaximized: placement.maximized,
})

const withNavCollapse = (stage: RightStageState, nav: NavSlice): RememberedTabRightStage => ({
  stage,
  collapsed: nav.rightCollapsed,
  maximized: nav.rightCollapsed ? false : nav.rightMaximized,
})

function extractScreenCoord(key: string): string | null {
  if (!key.startsWith('screen:')) return null
  const qIdx = key.indexOf('?')
  return (qIdx === -1 ? key : key.slice(0, qIdx)).slice('screen:'.length)
}

function migrateMapKey<V>(map: Map<string, V>, oldKey: string, newKey: string): void {
  const value = map.get(oldKey)
  if (value === undefined) return
  if (!map.has(newKey)) map.set(newKey, value)
  map.delete(oldKey)
}

function diffRemovedIds(prevIds: ReadonlySet<string> | undefined, currentIds: ReadonlySet<string>): Set<string> {
  const removed = new Set<string>()
  if (prevIds === undefined) return removed
  for (const prevId of prevIds) if (!currentIds.has(prevId)) removed.add(prevId)
  return removed
}

function isThenable(value: unknown): value is PromiseLike<boolean> {
  return value !== null && typeof value === 'object' && typeof (value as PromiseLike<boolean>).then === 'function'
}

/** Consolidated per-tab side tables so rekey, migration, logout, and dispose touch one owner. */
class TabSideTables {
  readonly rightMemory: Map<string, RememberedTabRightStage>
  readonly dynamicMeta = new Map<string, ScreenTabMetaUpdate>()
  readonly closeGuards = new Map<string, ScreenBeforeTabCloseHandler>()
  readonly inFlightCloseGuards = new Set<string>()
  readonly preCatalogUnpinnedScreens = new Set<string>()
  readonly bootSceneKeys = new Set<string>()
  readonly sessionNavigatedKeys = new Set<string>()

  constructor(initialRightMemory: Map<string, RememberedTabRightStage>) {
    this.rightMemory = initialRightMemory
  }

  rekey(rekeyed: ReadonlyMap<string, string>): void {
    for (const [oldKey, newKey] of rekeyed.entries()) {
      if (this.bootSceneKeys.delete(oldKey)) this.bootSceneKeys.add(newKey)
      if (this.sessionNavigatedKeys.delete(oldKey)) this.sessionNavigatedKeys.add(newKey)
      migrateMapKey(this.rightMemory, oldKey, newKey)
      migrateMapKey(this.dynamicMeta, oldKey, newKey)
      migrateMapKey(this.closeGuards, oldKey, newKey)
    }
  }

  /**
   * Drop the per-tab side tables. Shared by `dispose` and both logout phases: `UiStateStore.clearAll()`
   * and `resetStandbyDrafts()` notify subscribers synchronously between the two phases, so the second
   * one cannot rely on the first having kept these empty.
   */
  clearPerTabTransient(): void {
    this.dynamicMeta.clear()
    this.closeGuards.clear()
    this.inFlightCloseGuards.clear()
    this.preCatalogUnpinnedScreens.clear()
  }

  clearAll(): void {
    this.rightMemory.clear()
    this.bootSceneKeys.clear()
    this.sessionNavigatedKeys.clear()
    this.clearPerTabTransient()
  }
}

/** Bound read-side store bridge satisfied directly by `HelmxExternalStore`. */
export interface StoreTabsReadBridge {
  readonly uiState: UiStateStore
  getWorkspaceTabs(): WorkspaceTabsControllerState
  getAuthenticated(): boolean
  getHomeLandingPending(): boolean
  getPrimaryTarget(): ResolvedTarget
  getNavSlice(): NavSlice
  getConversations(): ReadonlyArray<ConversationSummary>
  getConversationBackgroundSlice(): ConversationBackgroundSlice
  getPlugins(): ReadonlyArray<PluginSummary>
  getGroupedUi(): GroupedUiSpecs
  getPluginDocsMap(): Readonly<Record<string, unknown>>
  getProfilesSlice(): ProfilesSlice
  getLoadErrorsMap(): Readonly<Record<string, string>>
  pushNotice(notice: Omit<ToastNotice, 'id' | 'createdAt'>): void
  getLocale(): HelmxLocale
  runInBatch<T>(fn: () => T): T
}

export interface StoreWorkspaceTabsDeps {
  readonly store: StoreTabsReadBridge
  readonly bootScene: WorkspaceSceneSnapshot | undefined
  readonly bootResolution?: BootSceneResolution
  readonly setWorkspaceTabs: (next: WorkspaceTabsControllerState) => void
  readonly getKernelBootId: () => string | null
  readonly patchNav: (patch: Partial<NavSlice>) => void
  readonly getUiPreferences?: () => UiPreferences
  readonly ensurePluginDoc?: (pluginId: string, docName: string) => void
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
}

interface CatalogChangeFlags {
  readonly conversationsChanged: boolean
  readonly pluginsChanged: boolean
  readonly groupedUiChanged: boolean
  readonly authChanged: boolean
}

export class StoreWorkspaceTabsController {
  private readonly deps: StoreWorkspaceTabsDeps
  private readonly store: StoreTabsReadBridge
  private bootSceneSnapshot: WorkspaceSceneSnapshot | undefined
  private readonly tabs: TabSideTables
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
    this.store = deps.store
    this.bootSceneSnapshot = deps.bootScene
    this.tabs = new TabSideTables(
      deps.bootResolution !== undefined
        ? deps.bootResolution.tabRightMemory
        : hydrateTabRightMemoryFromScene(deps.bootScene),
    )
    this.composerDirtyUnsubscribe = subscribeComposerDirty(() => this.autoPinDirtyConversations())
    this.standbyDirtyUnsubscribe = subscribeStandbyDrafts(() => this.autoPinDirtyConversations())
  }

  getState = (): WorkspaceTabsControllerState => this.store.getWorkspaceTabs()

  private clearCatalogTracking(): void {
    this.pendingOpen = null
    this.tabs.clearAll()
    this.hydratedAuthoritativeScreens.clear()
    this.knownAuthoritativeItemIds.clear()
    this.knownProfileIds.clear()
  }

  dispose(): void {
    this.disposed = true
    this.composerDirtyUnsubscribe?.()
    this.composerDirtyUnsubscribe = null
    this.standbyDirtyUnsubscribe?.()
    this.standbyDirtyUnsubscribe = null
    this.clearCatalogTracking()
  }

  private tabKeyOf(target: ResolvedTarget): string {
    return targetToWorkspaceTabKey(target, this.store.getGroupedUi().screens)
  }

  setTabDynamicMeta = (key: string, meta: ScreenTabMetaUpdate | null): void => {
    const prev = this.tabs.dynamicMeta.get(key)
    if (meta === null) {
      if (prev === undefined) return
      this.tabs.dynamicMeta.delete(key)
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
      this.tabs.dynamicMeta.set(key, meta)
    }
    if (!this.store.getAuthenticated() || this.reconciling) return
    const currentState = this.getState()
    if (!currentState.strip.tabs.some((tab) => tab.key === key)) return
    this.emitWorkspaceTabsState(applyWorkspaceTabDynamicMeta(currentState, key, meta, this.buildCatalog()))
  }

  registerTabCloseGuard = (key: string, handler: ScreenBeforeTabCloseHandler | null): void => {
    if (handler === null) this.tabs.closeGuards.delete(key)
    else this.tabs.closeGuards.set(key, handler)
  }

  // -------------------------------------------------------------------------
  // Unified Scene Memory (Single Owner)
  // -------------------------------------------------------------------------
  //
  // The live `nav.rightStage` IS the active primary tab's companion stage; `rightMemory` only remembers
  // the stages of non-active tabs. A primary transition moves the outgoing live stage into memory and the
  // incoming remembered stage into nav, so no right-stage action ever writes the active tab back.

  private liveRightStageEntry(nav: NavSlice): RememberedTabRightStage | undefined {
    return nav.rightStage.tabs.length > 0 ? withNavCollapse(nav.rightStage, nav) : undefined
  }

  /** Remember (or forget) a non-active tab's companion stage. */
  private rememberTabRightStage(tabKey: string, entry: RememberedTabRightStage | undefined): void {
    if (entry === undefined) {
      this.tabs.rightMemory.delete(tabKey)
      return
    }
    setRememberedTabRightStage(this.tabs.rightMemory, tabKey, entry.stage, entry.collapsed, entry.maximized)
    this.sceneDirty = true
  }

  /** Take the incoming tab's remembered stage out of memory (it moves into nav) and restore it for `target`. */
  private takeRememberedRightStage(tabKey: string, target: ResolvedTarget): RememberedTabRightStage {
    const remembered = this.tabs.rightMemory.get(tabKey)
    this.tabs.rightMemory.delete(tabKey)
    return restoreRememberedRightStage(remembered, target, isInlineRightStageViewport()) ?? EMPTY_PLACEMENT
  }

  /** Drop a conversation from every companion stage: non-active memory and the live stage of the active tab. */
  pruneConversationFromRightStages = (conversationId: number): void => {
    this.store.runInBatch(() => {
      let changed = pruneConversationFromRightStageMemory(this.tabs.rightMemory, conversationId)
      const nav = this.store.getNavSlice()
      if (this.pruneLiveRightStage(nav, removeConversationFromRightStage(nav.rightStage, conversationId))) {
        changed = true
      }
      if (changed) {
        this.sceneDirty = true
        this.persistScene()
      }
    })
  }

  /** Collect sorted unique `kind === 'conversation'` IDs present in any non-active tab's remembered right stage. */
  collectRememberedRightConversationIds(): number[] {
    if (this.tabs.rightMemory.size === 0) return []
    const ids = new Set<number>()
    for (const entry of this.tabs.rightMemory.values()) {
      for (const id of collectRightStageConversationFrameIds(entry.stage)) {
        ids.add(id)
      }
    }
    return ids.size === 0 ? [] : Array.from(ids).sort((a, b) => a - b)
  }

  /** Return currently open workspace tabs' resolved targets ordered by MRU (then remaining tab order). */
  getOpenTargetsByMru = (): ResolvedTarget[] => {
    const state = this.getState()
    const { tabs, mru } = state.strip
    if (tabs.length === 0) return []
    const openKeys = new Set(tabs.map((t) => t.key))
    const seen = new Set<string>()
    const targets: ResolvedTarget[] = []
    for (const key of [...mru, ...tabs.map((t) => t.key)]) {
      if (seen.has(key) || !openKeys.has(key)) continue
      seen.add(key)
      const target = resolveWorkspaceTabTarget(state, key)
      if (target !== null) targets.push(target)
    }
    return targets
  }

  resolveHomeLandingCandidate = (
    spaceInput: SpaceTargetInput,
    inlineDesktop: boolean,
  ): HomeLandingSceneCandidate | null =>
    resolveHomeLandingFromScene(this.bootSceneSnapshot, this.buildCatalog(), spaceInput, { inlineDesktop })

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
    const nav = this.store.getNavSlice()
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
      if (
        !this.knownConvIdsBeforeStandby?.has(target.conversationId) &&
        (matched === undefined || matched.profileId === prevPrimary.profileId)
      ) {
        replaceTabKey = `agent:${prevPrimary.profileId}`
        mode = 'pinned'
      }
    }
    if (target.kind !== 'agent' || primaryChanged || this.knownConvIdsBeforeStandby === null) {
      this.knownConvIdsBeforeStandby = new Set(catalog.conversations.map((c) => c.id))
    }

    // A freshly navigated agent/screen tab is protected from soft-pruning until its source hydrates.
    if (primaryChanged || options.fresh) {
      const coord = extractScreenCoord(incomingTabKey)
      if (
        (incomingTabKey.startsWith('agent:') && !this.hydratedProfilesReconciled) ||
        (coord !== null && !this.hydratedAuthoritativeScreens.has(coord))
      ) {
        this.tabs.sessionNavigatedKeys.add(incomingTabKey)
      }
    }

    const dirtyStandbyTabKeys = this.collectDirtyStandbyTabKeys(state, target)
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
          this.tabs.preCatalogUnpinnedScreens.delete(incomingTabKey)
        } else if (
          catalog.groupedUi.screens.length === 0 &&
          target.kind === 'screen' &&
          !state.strip.tabs.some((t) => t.key === incomingTabKey)
        ) {
          this.tabs.preCatalogUnpinnedScreens.add(incomingTabKey)
        }
        next = syncWorkspacePrimaryTarget(state, target, catalog, {
          ...(replaceTabKey !== undefined ? { replaceTabKey } : {}),
          ...(mode !== undefined ? { mode } : {}),
          dynamicMetaByKey: this.tabs.dynamicMeta,
          dirtyStandbyTabKeys,
        })
      }
    }

    const placement = intent.keepRightStage
      ? null
      : (intent.placement ??
        this.resolvePrimaryPlacement(nav, target, intent, { sameSlot, primaryChanged, replaceTabKey }))

    const effectivePlacement =
      nav.focusMode && primaryChanged && !sameSlot && placement !== null && !nav.rightLocked
        ? {
            stage: placement.stage,
            collapsed: placement.stage.tabs.length > 0,
            maximized: false,
          }
        : placement
    const focusSnapshotPatch =
      nav.focusMode && primaryChanged && !sameSlot && placement !== null && !nav.rightLocked
        ? {
            focusModeSnapshot: {
              sidebarCollapsed: nav.focusModeSnapshot?.sidebarCollapsed ?? nav.sidebarCollapsed,
              rightCollapsed: placement.collapsed,
              rightMaximized: placement.maximized,
              focusedPanel: placement.maximized ? ('split' as const) : ('primary' as const),
            },
          }
        : {}

    this.store.runInBatch(() => {
      if (next !== state) this.deps.setWorkspaceTabs(next)
      this.deps.patchNav({
        primaryTarget: target,
        ...(effectivePlacement !== null ? rightStageNavPatch(effectivePlacement) : {}),
        ...focusSnapshotPatch,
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
    const outgoingLive = this.resolvePreFocusRightStageEntry(nav, live)

    if (intent.promotedRightFrameKey !== undefined) {
      this.lockedAutoCollapsed = false
      const remainder = closeRightStageTab(nav.rightStage, intent.promotedRightFrameKey)
      if (sameSlot || nav.rightLocked) {
        return remainder.tabs.length > 0 ? withNavCollapse(remainder, nav) : EMPTY_PLACEMENT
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
      if (!sameSlot && !nav.rightLocked) this.rememberTabRightStage(outgoingTabKey, outgoingLive)
      const base: RightStageState =
        sameSlot || nav.rightLocked
          ? nav.rightStage
          : (this.tabs.rightMemory.get(incomingTabKey)?.stage ?? EMPTY_RIGHT_STAGE)
      if (!nav.rightLocked) this.tabs.rightMemory.delete(incomingTabKey)
      const baseStage = nav.rightLocked ? base : excludePrimaryTargetFrame(base, target)
      if (rightFrame === null || isDuplicateOfPrimaryTarget(rightFrame, target)) {
        // Non-destructive URL sync: a URL without `?right=` never deletes a saved stage; it stays collapsed
        // so one click expands it back.
        return baseStage.tabs.length > 0 ? { stage: baseStage, collapsed: true, maximized: false } : EMPTY_PLACEMENT
      }
      const mode: RightStageTabMode =
        baseStage.previewKey === rightStageFrameKey(rightFrame) ? 'preview' : 'pinned'
      return { stage: openRightStageTab(baseStage, rightFrame, { mode }), collapsed: false, maximized: false }
    }

    if (nav.rightLocked && nav.rightStage.tabs.length > 0) {
      const resolution = resolveLockedRightStageForTarget(nav.rightStage, target)
      if (resolution.kind === 'keep') {
        if (!this.lockedAutoCollapsed) return null
        this.lockedAutoCollapsed = false
        return { stage: nav.rightStage, collapsed: !isInlineRightStageViewport(), maximized: false }
      }
      if (resolution.kind === 'switch') {
        this.lockedAutoCollapsed = false
        return withNavCollapse(resolution.stage, nav)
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
      this.tabs.rightMemory.delete(outgoingTabKey)
      return migrated.tabs.length > 0 ? rightStagePlacementAfterDroppingFrames(nav, migrated) : EMPTY_PLACEMENT
    }

    this.rememberTabRightStage(outgoingTabKey, outgoingLive)
    if (replaceTabKey !== undefined && replaceTabKey !== incomingTabKey) {
      // A background tab's slot is replaced: its remembered stage migrates to the incoming tab.
      migrateMapKey(this.tabs.rightMemory, replaceTabKey, incomingTabKey)
    }
    return this.takeRememberedRightStage(incomingTabKey, target)
  }

  /**
   * Prune a deleted conversation from all scene structures (live rightStage, tabRightMemory,
   * recentlyClosed + closed companion right stages) and evict its `conv:<id>` scope
   * from `UiStateStore`.
   */
  pruneDeletedConversation = (conversationId: number): void => {
    this.store.runInBatch(() => {
      this.store.uiState.evictScope(`conv:${conversationId}`)
      this.knownConversationIds.delete(conversationId)
      this.pruneConversationFromRightStages(conversationId)

      const currentState = this.getState()
      let closedChanged = false
      const nextRecentlyClosed = currentState.recentlyClosed.flatMap((entry) => {
        if (entry.key === `c/${conversationId}`) {
          closedChanged = true
          return []
        }
        const pruned = pruneClosedEntryRight(entry, (f) => rightStageFrameConversationId(f) === conversationId)
        if (pruned !== entry) closedChanged = true
        return [pruned]
      })
      if (closedChanged) {
        this.deps.setWorkspaceTabs({ ...currentState, recentlyClosed: nextRecentlyClosed })
        this.sceneDirty = true
        this.persistScene()
      }
    })
  }

  persistScene = (): void => {
    if (!this.store.getAuthenticated() || this.store.getHomeLandingPending()) return
    this.sceneDirty = false
    const nav = this.store.getNavSlice()
    saveWorkspaceScene(this.store.uiState, {
      workspaceTabs: this.getState(),
      tabRightMemory: this.tabs.rightMemory,
      activePrimaryTarget: nav.primaryTarget,
      activeRightStage: this.liveRightStageEntry(nav),
      rightLocked: nav.rightLocked,
      screens: this.store.getGroupedUi().screens,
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
    const rawConversations = this.store.getConversations()
    const rawPlugins = this.store.getPlugins()
    const profilesSlice = this.store.getProfilesSlice()
    const loadErrors = this.store.getLoadErrorsMap()
    const conversations = Array.isArray(rawConversations) ? rawConversations : []
    const plugins = Array.isArray(rawPlugins) ? rawPlugins : []
    const profiles = Array.isArray(profilesSlice.profiles) ? profilesSlice.profiles : []
    const kernelBootId = this.deps.getKernelBootId()
    if (conversations.length > 0 || kernelBootId !== null) this.conversationsLoaded = true
    if (plugins.length > 0 || kernelBootId !== null) this.pluginsLoaded = true
    const locale = this.store.getLocale()
    const nav = this.store.getNavSlice()
    const viewedScreenTargets = collectViewedScreenTargets({
      primaryTarget: nav.primaryTarget,
      rightTarget: nav.rightOpen ? nav.rightTarget : null,
      rightStage: nav.rightStage,
    })
    return {
      conversations,
      conversationsLoaded: this.conversationsLoaded,
      background: this.store.getConversationBackgroundSlice().snapshot.byConversation,
      plugins,
      pluginsLoaded: this.pluginsLoaded,
      groupedUi: this.store.getGroupedUi(),
      ...(this.deps.getUiPreferences !== undefined
        ? { sidebarViews: this.deps.getUiPreferences().sidebarViews }
        : {}),
      pluginDocs: this.store.getPluginDocsMap(),
      ...(viewedScreenTargets.length > 0 ? { viewedScreenTargets } : {}),
      profiles,
      profilesReady: profilesSlice.profilesLoaded && !Object.hasOwn(loadErrors, 'assets:profiles'),
      locale,
      t: createWebTranslator(locale),
    }
  }

  private resolvePreFocusRightStageEntry(
    nav: NavSlice,
    live: RememberedTabRightStage | undefined,
  ): RememberedTabRightStage | undefined {
    if (!nav.focusMode || nav.focusModeSnapshot === null) return live
    if (nav.rightStage.tabs.length === 0) return undefined
    return {
      stage: nav.rightStage,
      collapsed: nav.focusModeSnapshot.rightCollapsed,
      maximized: nav.focusModeSnapshot.rightMaximized,
    }
  }

  /** All companion stages keyed by tab: non-active memory plus the active tab's live stage. */
  private snapshotRightByKey(): Map<string, RememberedTabRightStage> {
    const nav = this.store.getNavSlice()
    const map = new Map<string, RememberedTabRightStage>(this.tabs.rightMemory)
    const activeKey = this.tabKeyOf(nav.primaryTarget)
    const effective = this.resolvePreFocusRightStageEntry(nav, this.liveRightStageEntry(nav))
    if (effective === undefined) map.delete(activeKey)
    else map.set(activeKey, effective)
    return map
  }

  private collectDirtyStandbyTabKeys(
    state: WorkspaceTabsControllerState,
    extraTarget?: ResolvedTarget,
  ): ReadonlySet<string> {
    const dirty = new Set<string>()
    const check = (target: ResolvedTarget | null | undefined): void => {
      if (target?.kind !== 'agent') return
      const draftKey = standbyDraftKey({
        panel: 'primary',
        profileId: target.profileId,
        nodeId: target.nodeId,
        cwd: target.cwd,
      })
      if (isStandbyDraftDirty(draftKey)) dirty.add(`agent:${target.profileId}`)
    }
    for (const tab of state.strip.tabs) {
      if (tab.key.startsWith('agent:')) check(resolveWorkspaceTabTarget(state, tab.key))
    }
    check(extraTarget)
    return dirty
  }

  private applyAutoPinDirty(state: WorkspaceTabsControllerState): WorkspaceTabsControllerState {
    const summary = getComposerDirtySummary()
    const dirtyKeys = [
      ...(summary.anyDirty ? summary.conversationIds.map((id) => `c/${id}`) : []),
      ...this.collectDirtyStandbyTabKeys(state),
    ]
    let next = state
    for (const key of dirtyKeys) {
      if (next.strip.tabs.some((t) => t.key === key && t.preview === true)) next = pinWorkspaceTab(next, key)
    }
    return next
  }

  private emitWorkspaceTabsState(next: WorkspaceTabsControllerState): void {
    if (next === this.getState()) return
    this.store.runInBatch(() => {
      this.deps.setWorkspaceTabs(next)
      this.persistScene()
    })
  }

  autoPinDirtyConversations(): void {
    if (!this.store.getAuthenticated() || this.reconciling) return
    this.emitWorkspaceTabsState(this.applyAutoPinDirty(this.getState()))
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
        hydratedScreenCoords.add(coord)
      } else {
        const removed = diffRemovedIds(this.knownAuthoritativeItemIds.get(coord), info.ids)
        if (removed.size > 0) removedScreenItemIds.set(coord, removed)
      }
      this.knownAuthoritativeItemIds.set(coord, new Set(info.ids))
    }

    let hydratedProfiles = false
    let deletedProfileIds = new Set<string>()
    if (catalog.profilesReady === true) {
      const currentProfileIds = new Set(catalog.profiles.map((p) => p.id))
      if (!this.hydratedProfilesReconciled) {
        this.hydratedProfilesReconciled = true
        hydratedProfiles = true
      } else {
        deletedProfileIds = diffRemovedIds(this.knownProfileIds, currentProfileIds)
      }
      this.knownProfileIds = currentProfileIds
    }

    const protectedHydrationKeys = new Set(this.tabs.sessionNavigatedKeys)
    // Clear session-navigated keys once their backing source has hydrated so future live deletions prune normally.
    for (const key of this.tabs.sessionNavigatedKeys) {
      const coord = extractScreenCoord(key)
      if ((key.startsWith('agent:') && hydratedProfiles) || (coord !== null && hydratedScreenCoords.has(coord))) {
        this.tabs.sessionNavigatedKeys.delete(key)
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

  private buildSpaceTargetInput(catalog: WorkspaceTabsCatalog): SpaceTargetInput {
    const { profilesLoaded, assetsLoaded } = this.store.getProfilesSlice()
    return {
      conversations: catalog.conversations,
      profiles: catalog.profiles,
      plugins: catalog.plugins,
      assetsLoaded: profilesLoaded || assetsLoaded,
      grouped: this.store.getGroupedUi(),
    }
  }

  /** Standby page of the profile a new topic from `primaryTarget` would use (`null` without a selectable profile). */
  private resolveStandbyTarget(primaryTarget: ResolvedTarget, catalog: WorkspaceTabsCatalog): ResolvedTarget | null {
    const profileId = resolvePrimaryNewTopicProfileId({
      primaryTarget,
      conversations: catalog.conversations,
      profiles: catalog.profiles,
      plugins: catalog.plugins,
    })
    return profileId !== null ? { kind: 'agent', profileId } : null
  }

  private resolveSolePrunedTabFallback(
    primaryTarget: ResolvedTarget,
    catalog: WorkspaceTabsCatalog,
  ): ResolvedTarget | null {
    if (primaryTarget.kind === 'screen' && primaryTarget.params && Object.keys(primaryTarget.params).length > 0) {
      const base: ResolvedTarget = {
        kind: 'screen',
        pluginId: primaryTarget.pluginId,
        screenId: primaryTarget.screenId,
      }
      if (!isWorkspaceTargetPruned(base, catalog)) return base
    }
    const standby = this.resolveStandbyTarget(primaryTarget, catalog)
    if (standby !== null && !isSameResolvedTarget(standby, primaryTarget)) return standby
    const fallback = defaultSpaceTarget('conversations', this.buildSpaceTargetInput(catalog))
    return fallback !== null && !isSameResolvedTarget(fallback, primaryTarget) ? fallback : null
  }

  private reconcileSceneCatalog(
    catalog: WorkspaceTabsCatalog,
    flags: CatalogChangeFlags,
    softPrune?: WorkspaceTabSoftPruneContext,
  ): boolean {
    let changed = false
    const deletedConvIds = new Set<number>()
    if (catalog.conversationsLoaded) {
      const currentIds = new Set(catalog.conversations.map((c) => c.id))
      for (const prevId of this.knownConversationIds) {
        if (!currentIds.has(prevId)) {
          deletedConvIds.add(prevId)
          clearPendingComposerInserts(prevId)
          this.store.uiState.evictScope(`conv:${prevId}`)
        }
      }
      this.knownConversationIds = currentIds
    }

    const firstConvReconcile = catalog.conversationsLoaded && !this.hydratedConversationsReconciled
    if (firstConvReconcile) this.hydratedConversationsReconciled = true
    const firstPluginsReconcile = catalog.pluginsLoaded && !this.hydratedPluginsReconciled
    if (firstPluginsReconcile) this.hydratedPluginsReconciled = true

    const checkConvs =
      catalog.conversationsLoaded && (firstConvReconcile || flags.conversationsChanged || deletedConvIds.size > 0)
    const checkPlugins =
      catalog.pluginsLoaded &&
      (firstPluginsReconcile || flags.pluginsChanged || flags.groupedUiChanged || flags.authChanged)
    const checkSoft =
      softPrune !== undefined &&
      ((softPrune.hydratedScreenCoords?.size ?? 0) > 0 ||
        (softPrune.removedScreenItemIds?.size ?? 0) > 0 ||
        softPrune.hydratedProfiles === true ||
        (softPrune.deletedProfileIds?.size ?? 0) > 0)

    if (checkConvs || checkPlugins || checkSoft) {
      const shouldPruneFrame = (frame: RightStageFrame): boolean => {
        if (checkPlugins && isPluginRightStageFramePruned(frame, catalog)) return true
        if (checkSoft && isRightStageFrameSoftPruned(frame, catalog, softPrune)) return true
        if (!checkConvs) return false
        if (firstConvReconcile) return isRightStageFramePruned(frame, catalog)
        const convId = rightStageFrameConversationId(frame)
        return convId !== undefined && deletedConvIds.has(convId)
      }

      if (
        pruneRightStageMemory(this.tabs.rightMemory, {
          shouldPruneTabKey: (tabKey) => {
            if (tabKey.startsWith('c/')) {
              if (!checkConvs) return false
              return firstConvReconcile
                ? isWorkspaceTabKeyPruned(tabKey, catalog)
                : deletedConvIds.has(Number(tabKey.slice(2)))
            }
            return (
              (checkPlugins && isWorkspaceTabKeyPruned(tabKey, catalog)) ||
              (checkSoft && isWorkspaceTabKeySoftPruned(tabKey, catalog, softPrune))
            )
          },
          shouldPruneFrame,
        })
      ) {
        changed = true
      }
      const nav = this.store.getNavSlice()
      if (this.pruneLiveRightStage(nav, pruneRightStageFrames(nav.rightStage, shouldPruneFrame))) changed = true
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
    const flags: CatalogChangeFlags = {
      conversationsChanged: prev.live.conversations !== current.live.conversations,
      pluginsChanged: prev.live.plugins !== current.live.plugins,
      groupedUiChanged: prev.groupedUi !== current.groupedUi,
      authChanged: prev.auth !== current.auth,
    }
    const rightStageChanged =
      prev.nav.rightStage !== current.nav.rightStage || prev.nav.rightCollapsed !== current.nav.rightCollapsed
    const rightMaximizedChanged = prev.nav.rightMaximized !== current.nav.rightMaximized
    const rightLockedChanged = prev.nav.rightLocked !== current.nav.rightLocked

    if (rightLockedChanged && !current.nav.rightLocked) {
      this.lockedAutoCollapsed = false
      // Unlocking transfers ownership of the live right stage to the active primary tab:
      // discard any stale pre-lock companion entry for this active tab to preserve single ownership.
      this.tabs.rightMemory.delete(this.tabKeyOf(current.nav.primaryTarget))
    } else if (
      this.lockedAutoCollapsed &&
      isSameResolvedTarget(prev.nav.primaryTarget, current.nav.primaryTarget) &&
      rightStageChanged
    ) {
      // Any direct right-stage mutation (manual expand/collapse/open) while staying on the same primary
      // overrides the transient auto-collapse flag.
      this.lockedAutoCollapsed = false
    }

    const uiPreferencesChanged = prev.prefs.uiPreferences !== current.prefs.uiPreferences
    const domainChanged =
      prev.nav.primaryTarget !== current.nav.primaryTarget ||
      prev.homeLandingPending !== current.homeLandingPending ||
      flags.conversationsChanged ||
      prev.conversationBackground !== current.conversationBackground ||
      flags.pluginsChanged ||
      flags.groupedUiChanged ||
      uiPreferencesChanged ||
      prev.profilesSlice !== current.profilesSlice ||
      prev.loadErrors['assets:profiles'] !== current.loadErrors['assets:profiles'] ||
      prev.prefs.locale !== current.prefs.locale ||
      prev.prefs.localePreference !== current.prefs.localePreference ||
      flags.authChanged ||
      rightStageChanged ||
      rightMaximizedChanged ||
      rightLockedChanged

    if (!this.sceneDirty && !domainChanged && !hasRelevantPluginDocChange(prev, current)) return
    if (!this.store.getAuthenticated()) {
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
        for (const tab of loaded.strip.tabs) this.tabs.bootSceneKeys.add(tab.key)
        if (loaded.strip.tabs.length > 0 || loaded.recentlyClosed.length > 0) next = loaded
      }

      const preRekey = rekeyPreCatalogScreenTabs(next, catalog.groupedUi.screens)
      if (preRekey.rekeyed.size > 0) {
        next = preRekey.state
        this.tabs.rekey(preRekey.rekeyed)
        sceneChanged = true
      }

      if (catalog.groupedUi.screens.length > 0 && this.tabs.preCatalogUnpinnedScreens.size > 0) {
        const demoted = demotePreCatalogAutoReplaceableScreenTabs(
          next,
          this.tabs.preCatalogUnpinnedScreens,
          catalog.groupedUi.screens,
          catalog.groupedUi.sidebarItems,
          catalog.sidebarViews,
        )
        this.tabs.preCatalogUnpinnedScreens.clear()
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
      if (next !== initialState) this.deps.setWorkspaceTabs(next)

      if (this.store.getHomeLandingPending()) {
        this.pendingOpen = null
        const softPrune = this.buildSoftPruneContext(catalog, this.collectDirtyStandbyTabKeys(next))
        next = this.applyAutoPinDirty(reconcileWorkspaceTabsCatalog(next, catalog, this.tabs.dynamicMeta, softPrune))
        this.reconcileSceneCatalog(catalog, flags, softPrune)
        if (next !== initialState) this.deps.setWorkspaceTabs(next)
        // Never overwrite persisted scene with the placeholder boot location before home landing settles.
        return
      }

      const primaryTarget = this.store.getPrimaryTarget()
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
        this.applyPrimaryOpen(primaryTarget, { focus: false }, catalog, {
          fresh: !this.tabs.bootSceneKeys.has(primaryKey),
        })
        next = this.getState()
      }

      const prePrunePrimaryTab = next.strip.tabs.find((t) => t.key === primaryKey)
      const prevHadPrimaryTab = prePrunePrimaryTab !== undefined
      const wasConversationsReconciled = this.hydratedConversationsReconciled
      const primaryWasKnownConv =
        primaryTarget.kind === 'conversation' && this.knownConversationIds.has(primaryTarget.conversationId)

      const softPrune = this.buildSoftPruneContext(catalog, this.collectDirtyStandbyTabKeys(next, primaryTarget))
      const primarySoftPruned =
        prevHadPrimaryTab &&
        !isWorkspaceTabKeyPruned(primaryKey, catalog) &&
        isWorkspaceTabKeySoftPruned(primaryKey, catalog, softPrune, { isTabDirty: prePrunePrimaryTab.dirty === true })

      if (this.reconcileSceneCatalog(catalog, flags, softPrune)) sceneChanged = true

      const prevState = this.getState()
      next = this.applyAutoPinDirty(reconcileWorkspaceTabsCatalog(next, catalog, this.tabs.dynamicMeta, softPrune))
      if (next !== prevState) {
        this.deps.setWorkspaceTabs(next)
        if (hasPersistedWorkspaceTabsChanged(prevState, next)) sceneChanged = true
      }
      if (sceneChanged) this.persistScene()

      if (this.deps.ensurePluginDoc !== undefined) {
        const extraDocKeys = next.recentlyClosed.map((entry) => entry.key)
        for (const frame of this.store.getNavSlice().rightStage.tabs) {
          if (frame.kind === 'screen') extraDocKeys.push(targetToWorkspaceTabKey(frame, catalog.groupedUi.screens))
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
        !wasConversationsReconciled && primaryTarget.kind === 'conversation' && !primaryWasKnownConv
      const nextHasPrimaryTab = next.strip.tabs.some((t) => t.key === primaryKey)
      if (
        (!primaryChangedInBatch && prevHadPrimaryTab && !nextHasPrimaryTab && !isUnseenInitialConvDeepLink) ||
        (primarySoftPruned && !nextHasPrimaryTab && (prevHadPrimaryTab || this.tabs.bootSceneKeys.has(primaryKey)))
      ) {
        // The active tab vanished: land the fallback in this same pass (neighbor → sole-tab fallback).
        const neighbor = next.strip.activeKey !== '' ? resolveWorkspaceTabTarget(next, next.strip.activeKey) : null
        const fallbackTarget =
          next.strip.activeKey !== ''
            ? neighbor !== null && !isSameResolvedTarget(neighbor, primaryTarget)
              ? neighbor
              : null
            : this.resolveSolePrunedTabFallback(primaryTarget, catalog)
        if (primarySoftPruned && prePrunePrimaryTab !== undefined) {
          autoClosedNoticeTitle = catalog.t('shell.tabs.autoClosedMissing', {
            label: prePrunePrimaryTab.label || primaryKey,
          })
        }
        if (fallbackTarget !== null) this.deps.openTarget(fallbackTarget, { history: 'replace', focus: false })
      }
    } finally {
      this.reconciling = false
      if (autoClosedNoticeTitle !== null) {
        this.store.pushNotice({ type: 'notification', level: 'info', title: autoClosedNoticeTitle })
      }
      if (missingStatusDocs.length > 0 && this.deps.ensurePluginDoc !== undefined) {
        for (const ref of missingStatusDocs) this.deps.ensurePluginDoc(ref.pluginId, ref.doc)
      }
    }
  }

  private commitAfterClose(
    prevActiveKey: string,
    next: WorkspaceTabsControllerState,
    catalog: WorkspaceTabsCatalog,
  ): void {
    const primaryTarget = this.store.getPrimaryTarget()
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

    const standby = this.resolveStandbyTarget(primaryTarget, catalog)
    if (standby !== null && isSameResolvedTarget(standby, primaryTarget)) {
      this.emitWorkspaceTabsState(
        seedSinglePreviewWorkspaceTab(primaryTarget, catalog, {
          recentlyClosed: next.recentlyClosed,
          dynamicMetaByKey: this.tabs.dynamicMeta,
        }),
      )
      return
    }
    const fallback = standby ?? defaultSpaceTarget('conversations', this.buildSpaceTargetInput(catalog))
    if (fallback !== null && !isSameResolvedTarget(fallback, primaryTarget)) {
      this.emitWorkspaceTabsState(next)
      this.deps.openTarget(fallback, navOpts)
      return
    }
    this.emitWorkspaceTabsState(
      seedSinglePreviewWorkspaceTab(primaryTarget, catalog, {
        fixed: true,
        recentlyClosed: next.recentlyClosed,
        dynamicMetaByKey: this.tabs.dynamicMeta,
      }),
    )
  }

  /**
   * Run registered sync/async close guards for `keys` (skipping keys already in flight), then deliver
   * the allowed & vetoed sets to `onSettled`. Shared by tab closing and tab-to-right-stage detaching.
   */
  private runCloseGuards(
    keys: ReadonlyArray<string>,
    onSettled: (allowed: ReadonlySet<string>, vetoed: ReadonlyArray<string>) => void,
    onAsyncError?: () => void,
  ): void {
    const allowed = new Set<string>()
    const vetoed: string[] = []
    const pending: Array<{ key: string; promise: PromiseLike<boolean> }> = []

    for (const key of keys) {
      const guard = this.tabs.closeGuards.get(key)
      if (guard === undefined) {
        allowed.add(key)
        continue
      }
      if (this.tabs.inFlightCloseGuards.has(key)) continue
      let result: boolean | Promise<boolean>
      try {
        result = guard()
      } catch {
        vetoed.push(key)
        continue
      }
      if (isThenable(result)) {
        this.tabs.inFlightCloseGuards.add(key)
        pending.push({ key, promise: result })
      } else if (result === true) {
        allowed.add(key)
      } else {
        vetoed.push(key)
      }
    }

    if (pending.length === 0) {
      onSettled(allowed, vetoed)
      return
    }
    void (async () => {
      try {
        const settled = await Promise.all(
          pending.map(async ({ key, promise }) => {
            try {
              return { key, allowed: (await promise) === true }
            } catch {
              return { key, allowed: false }
            } finally {
              this.tabs.inFlightCloseGuards.delete(key)
            }
          }),
        )
        for (const entry of settled) {
          if (entry.allowed) allowed.add(entry.key)
          else vetoed.push(entry.key)
        }
        onSettled(allowed, vetoed)
      } catch {
        for (const entry of pending) this.tabs.inFlightCloseGuards.delete(entry.key)
        onAsyncError?.()
      }
    })()
  }

  private finalizeGuardedClose(
    allowedKeys: ReadonlySet<string>,
    vetoedKeys: ReadonlyArray<string>,
    fallbackActiveKey?: string,
  ): void {
    if (this.disposed || !this.store.getAuthenticated()) return
    this.store.runInBatch(() => {
      if (allowedKeys.size > 0) {
        const currentState = this.getState()
        const catalog = this.buildCatalog()
        const next = closeWorkspaceTabSet(
          currentState,
          allowedKeys,
          catalog,
          this.snapshotRightByKey(),
          this.tabs.dynamicMeta,
          fallbackActiveKey,
        )
        if (next !== currentState) this.commitAfterClose(currentState.strip.activeKey, next, catalog)
        // Closed tabs' companion right stages live in `recentlyClosed` (for undo-close) rather
        // than active `rightMemory`, so closing a workspace tab releases its kept-alive workers.
        for (const closedKey of allowedKeys) {
          this.tabs.rightMemory.delete(closedKey)
        }
      }
      const afterClose = this.getState()
      const firstVetoed = vetoedKeys.find((k) => afterClose.strip.tabs.some((tab) => tab.key === k))
      if (firstVetoed !== undefined && afterClose.strip.activeKey !== firstVetoed) this.activateTab(firstVetoed)
    })
  }

  private closeCandidatesWithGuards(
    rawCandidates: ReadonlyArray<string>,
    opts?: { force?: boolean; fallbackActiveKey?: string },
  ): void {
    const tabs = this.getState().strip.tabs
    const closable = rawCandidates.filter((key) => tabs.some((t) => t.key === key && t.fixed !== true))
    if (closable.length === 0) return
    if (opts?.force === true) {
      this.finalizeGuardedClose(new Set(closable), [], opts.fallbackActiveKey)
      return
    }
    this.runCloseGuards(closable, (allowed, vetoed) =>
      this.finalizeGuardedClose(allowed, vetoed, opts?.fallbackActiveKey),
    )
  }

  activateTab = (key: string): void => {
    this.store.runInBatch(() => {
      const next = activateWorkspaceTab(this.getState(), key, this.buildCatalog(), this.tabs.dynamicMeta)
      this.emitWorkspaceTabsState(next)
      const target = resolveWorkspaceTabTarget(next, key)
      if (target !== null && !isSameResolvedTarget(target, this.store.getPrimaryTarget())) {
        this.deps.openTarget(target, { history: 'push' })
      }
    })
  }

  pinTab = (key: string): void => {
    this.tabs.preCatalogUnpinnedScreens.delete(key)
    this.emitWorkspaceTabsState(pinWorkspaceTab(this.getState(), key))
  }

  reorderTab = (fromKey: string, toIndex: number): void => {
    this.emitWorkspaceTabsState(reorderWorkspaceTab(this.getState(), fromKey, toIndex))
  }

  closeTab = (key: string, opts?: { force?: boolean }): void => this.closeCandidatesWithGuards([key], opts)

  closeTarget = (target: string | ResolvedTarget, opts?: { force?: boolean }): void => {
    const resolved =
      typeof target === 'string' ? resolveTargetString(target, [...this.store.getConversations()]) : target
    if (resolved !== null) this.closeTab(this.tabKeyOf(resolved), opts)
  }

  private closeMatchingTabs(
    predicate: (key: string, index: number) => boolean,
    opts?: { force?: boolean; fallbackActiveKey?: string },
  ): void {
    const candidates = this.getState().strip.tabs
      .filter((tab, index) => tab.fixed !== true && predicate(tab.key, index))
      .map((tab) => tab.key)
    this.closeCandidatesWithGuards(candidates, opts)
  }

  closeOtherTabs = (keepKey: string, opts?: { force?: boolean }): void => {
    if (this.getState().strip.tabs.some((t) => t.key === keepKey)) {
      this.closeMatchingTabs((k) => k !== keepKey, { ...opts, fallbackActiveKey: keepKey })
    }
  }

  closeTabsToRight = (pivotKey: string, opts?: { force?: boolean }): void => {
    const pivotIdx = this.getState().strip.tabs.findIndex((t) => t.key === pivotKey)
    if (pivotIdx !== -1) {
      this.closeMatchingTabs((_, i) => i > pivotIdx, { ...opts, fallbackActiveKey: pivotKey })
    }
  }

  closeAllTabs = (opts?: { force?: boolean }): void => this.closeMatchingTabs(() => true, opts)

  closeGroupTabs = (groupId: string, opts?: { force?: boolean }): void => {
    const catalog = this.buildCatalog()
    this.closeMatchingTabs((key) => resolveWorkspaceTabGroup(key, catalog).id === groupId, opts)
  }

  reopenClosedTab = (key?: string): void => {
    this.store.runInBatch(() => {
      const { state: next, reopened } = reopenClosedWorkspaceTab(
        this.getState(),
        this.buildCatalog(),
        key,
        this.tabs.dynamicMeta,
      )
      if (reopened === null) return
      if (reopened.right !== undefined && reopened.right.stage.tabs.length > 0) {
        this.rememberTabRightStage(reopened.key, reopened.right)
      }
      this.emitWorkspaceTabsState(next)
      if (!isSameResolvedTarget(reopened.target, this.store.getPrimaryTarget())) {
        this.deps.openTarget(reopened.target, { history: 'push', tabMode: 'pinned' })
      } else {
        this.pinTab(reopened.key)
      }
    })
  }

  reopenLastClosedTab = (): void => this.reopenClosedTab()

  private finalizeMoveTabToRightStage(targetKey: string): void {
    if (this.disposed || !this.store.getAuthenticated()) return
    const state = this.getState()
    if (!state.strip.tabs.some((t) => t.key === targetKey)) return
    const nav = this.store.getNavSlice()
    const isActive = targetKey === state.strip.activeKey
    if (isActive && state.strip.tabs.length <= 1) return

    const movedTarget = isActive ? nav.primaryTarget : resolveWorkspaceTabTarget(state, targetKey)
    if (movedTarget === null || (!isActive && isDuplicateOfPrimaryTarget(movedTarget, nav.primaryTarget))) return

    const nextTabs = detachWorkspaceTab(state, targetKey, this.buildCatalog(), this.tabs.dynamicMeta)
    let fallbackTarget: ResolvedTarget | null = null
    if (isActive) {
      if (nextTabs === state || nextTabs.strip.tabs.length === 0 || nextTabs.strip.activeKey === '') return
      fallbackTarget = resolveWorkspaceTabTarget(nextTabs, nextTabs.strip.activeKey)
      if (fallbackTarget === null || isSameResolvedTarget(fallbackTarget, movedTarget)) return
    }

    this.store.runInBatch(() => {
      this.tabs.rightMemory.delete(targetKey)
      let baseStage = nav.rightStage
      if (isActive) {
        this.lockedAutoCollapsed = false
        baseStage = nav.rightLocked
          ? nav.rightStage
          : excludePrimaryTargetFrame(
              this.takeRememberedRightStage(nextTabs.strip.activeKey, fallbackTarget!).stage,
              fallbackTarget!,
            )
      }
      if (nextTabs !== state) this.deps.setWorkspaceTabs(nextTabs)
      this.deps.patchNav({
        ...(fallbackTarget !== null ? { primaryTarget: fallbackTarget, workbenchParams: null } : {}),
        rightStage: openRightStageTab(baseStage, movedTarget, { mode: 'pinned' }),
        rightCollapsed: false,
        rightMaximized: false,
        focusedPanel: 'split',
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
    const activateIfBackground = (): void => {
      if (!isActive && this.getState().strip.tabs.some((t) => t.key === targetKey)) {
        this.activateTab(targetKey)
      }
    }
    this.runCloseGuards(
      [targetKey],
      (allowed, vetoed) => {
        if (allowed.has(targetKey)) this.finalizeMoveTabToRightStage(targetKey)
        else if (vetoed.length > 0) activateIfBackground()
      },
      activateIfBackground,
    )
  }

  private finalizeSwapWithRightStage(frameKey: string): void {
    if (this.disposed || !this.store.getAuthenticated()) return
    const state = this.getState()
    const nav = this.store.getNavSlice()
    const frame = nav.rightStage.tabs.find((item) => rightStageFrameKey(item) === frameKey)
    if (frame === undefined || !canPromoteRightFrame(frame)) return
    const incomingPrimary = rightStageFrameAsResolvedTarget(frame)
    if (incomingPrimary === null || isDuplicateOfPrimaryTarget(incomingPrimary, nav.primaryTarget)) return

    const outgoingPrimary = nav.primaryTarget
    const outgoingKey = state.strip.activeKey !== '' ? state.strip.activeKey : this.tabKeyOf(outgoingPrimary)
    const nextTabs = replaceWorkspaceTab(
      state,
      outgoingKey,
      incomingPrimary,
      this.buildCatalog(),
      {
        mode: 'pinned',
        dynamicMetaByKey: this.tabs.dynamicMeta,
        dirtyStandbyTabKeys: this.collectDirtyStandbyTabKeys(state),
      },
    )
    const nextRightStage = replaceRightStageTab(nav.rightStage, frameKey, outgoingPrimary, { mode: 'pinned' })
    const incomingKey = this.tabKeyOf(incomingPrimary)

    this.store.runInBatch(() => {
      if (outgoingKey !== incomingKey) {
        this.tabs.rightMemory.delete(outgoingKey)
      }
      this.tabs.rightMemory.delete(incomingKey)
      this.lockedAutoCollapsed = false
      if (nextTabs !== state) this.deps.setWorkspaceTabs(nextTabs)
      this.deps.patchNav({
        primaryTarget: incomingPrimary,
        rightStage: nextRightStage,
        rightCollapsed: false,
        rightMaximized: false,
        focusedPanel: 'primary',
        workbenchParams: null,
        ...(nav.focusMode ? { focusMode: false, focusModeSnapshot: null } : {}),
      })
      this.persistScene()
    })
  }

  /**
   * Swap the primary pane target with a swappable right-stage frame (`conversation` /
   * `screen` / `overview` / `agent` / `settings`), enforcing dirty and close-guard checks
   * before remounting either pane.
   */
  swapWithRightStage = (key?: string): void => {
    const state = this.getState()
    const nav = this.store.getNavSlice()
    if (!nav.rightOpen) return
    const frame =
      key !== undefined
        ? nav.rightStage.tabs.find((item) => rightStageFrameKey(item) === key)
        : activeRightStageFrame(nav.rightStage)
    if (frame === undefined || !canPromoteRightFrame(frame)) return
    const frameKey = rightStageFrameKey(frame)
    const incomingPrimary = rightStageFrameAsResolvedTarget(frame)
    if (incomingPrimary === null || isDuplicateOfPrimaryTarget(incomingPrimary, nav.primaryTarget)) return

    const t = createWebTranslator(this.store.getLocale())
    if (getRightStageDirtyKeys().includes(frameKey)) {
      this.store.pushNotice({
        type: 'notification',
        level: 'warning',
        title: t('shell.split.swapBlockedDirtyTitle'),
        body: t('shell.split.swapBlockedDirtyBody'),
      })
      return
    }

    const outgoingKey = state.strip.activeKey !== '' ? state.strip.activeKey : this.tabKeyOf(nav.primaryTarget)
    const primaryTab = state.strip.tabs.find((tab) => tab.key === outgoingKey)
    if (this.tabs.closeGuards.has(outgoingKey)) {
      this.runCloseGuards(
        [outgoingKey],
        (allowed) => {
          if (allowed.has(outgoingKey)) this.finalizeSwapWithRightStage(frameKey)
        },
      )
      return
    }
    const hasDirtyPrimaryConversation =
      nav.primaryTarget.kind === 'conversation' &&
      getComposerDirtySummary().conversationIds.includes(nav.primaryTarget.conversationId)
    if (primaryTab?.dirty === true || hasDirtyPrimaryConversation) {
      this.store.pushNotice({
        type: 'notification',
        level: 'warning',
        title: t('shell.split.swapBlockedDirtyTitle'),
        body: t('shell.split.swapBlockedDirtyBody'),
      })
      return
    }
    this.finalizeSwapWithRightStage(frameKey)
  }

  /** Public workspace-tab actions forwarded directly onto `HelmxStoreActions`. */
  get publicActions() {
    return {
      closeTarget: this.closeTarget,
      activateWorkspaceTab: this.activateTab,
      pinWorkspaceTab: this.pinTab,
      reorderWorkspaceTab: this.reorderTab,
      closeWorkspaceTab: this.closeTab,
      closeOtherWorkspaceTabs: this.closeOtherTabs,
      closeWorkspaceTabsToRight: this.closeTabsToRight,
      closeAllWorkspaceTabs: this.closeAllTabs,
      closeWorkspaceTabGroup: this.closeGroupTabs,
      reopenClosedWorkspaceTab: (key: string) => this.reopenClosedTab(key),
      reopenLastClosedWorkspaceTab: this.reopenLastClosedTab,
      moveWorkspaceTabToRightStage: this.moveTabToRightStage,
      swapPrimaryAndRightTarget: this.swapWithRightStage,
    }
  }

  /** Storage-side logout reset: forget the boot scene, hydration markers, known catalogs and per-tab side tables. */
  resetOnLogoutStorage(): void {
    this.bootSceneSnapshot = undefined
    this.hydratedFromStorage = false
    this.hydratedConversationsReconciled = false
    this.hydratedPluginsReconciled = false
    this.hydratedProfilesReconciled = false
    this.conversationsLoaded = false
    this.pluginsLoaded = false
    this.knownConversationIds.clear()
    this.knownConvIdsBeforeStandby = null
    this.clearCatalogTracking()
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
    this.tabs.rightMemory.clear()
    this.tabs.clearPerTabTransient()
    this.sceneDirty = false
    this.lockedAutoCollapsed = false
    if (hadState) this.deps.setWorkspaceTabs(createEmptyWorkspaceTabsState())
  }
}

function hasRelevantPluginDocChange(prev: HelmxZustandState, current: HelmxZustandState): boolean {
  if (prev.live.pluginDocs === current.live.pluginDocs) return false
  for (const docKey of collectScreenItemStatusDocKeys(current.groupedUi.screens, current.groupedUi.sidebarItems)) {
    if (
      Object.hasOwn(prev.live.pluginDocs, docKey) !== Object.hasOwn(current.live.pluginDocs, docKey) ||
      prev.live.pluginDocs[docKey] !== current.live.pluginDocs[docKey]
    ) {
      return true
    }
  }
  return false
}
