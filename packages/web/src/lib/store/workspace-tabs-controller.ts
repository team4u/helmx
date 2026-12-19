/**
 * Store-owned unified workspace scene & multi-tab controller for HelmxExternalStore.
 * Single owner of `WorkspaceTabsControllerState` and per-tab companion right-stage memory.
 */
import type { ScreenBeforeTabCloseHandler, ScreenTabMetaUpdate } from '@helmx/ui'
import { getComposerDirtySummary, subscribeComposerDirty } from '../../conversation/conversation-stores.js'
import { clearPendingComposerInserts } from '../../conversation/conversation-stores.js'
import { getRightStageDirtyKeys } from '../../conversation/conversation-stores.js'
import { isStandbyDraftDirty, standbyDraftKey, subscribeStandbyDrafts } from '../../conversation/conversation-stores.js'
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
import type { HelmxExternalStore } from '../helmx-store.js'
import {
  activeRightStageFrame,
  annotateRightStageFrame,
  canPromoteRightFrame,
  closeRightStageTab,
  closeRightStageTabSet,
  collectRightStageConversationFrameIds,
  EMPTY_RIGHT_STAGE,
  excludePrimaryTargetFrame,
  isDuplicateOfPrimaryTarget,
  isSameRightStageState,
  openRightStageTab,
  pruneConversationFromRightStageMemory,
  pruneRightStageFrames,
  pruneRightStageMemory,
  rekeyRightStageDocFrames,
  removeConversationFromRightStage,
  replaceRightStageTab,
  restoreRememberedRightStage,
  rightStageFrameAsResolvedTarget,
  rightStageFrameKey,
  rightStagePlacementAfterDroppingFrames,
  setRememberedTabRightStage,
  type RememberedTabRightStage,
  type RightStageFrame,
  type RightStageScreenFrame,
  type RightStageState,
  type RightStageTabMode,
} from '../right-stage-model.js'
import { defaultSpaceTarget, type SpaceTargetInput } from '../space-navigation.js'
import { conversationEntryHighlight, isInlineRightStageViewport, isSameResolvedTarget, resolveTargetString, type ActiveModal, type ResolvedTarget } from '../types.js'
import {
  hydrateTabRightMemoryFromScene,
  hydrateWorkspaceTabsFromScene,
  resolveHomeLandingFromScene,
  saveWorkspaceScene,
  type BootSceneResolution,
  type HomeLandingSceneCandidate,
  type WorkspaceSceneSnapshot,
} from '../workspace-scene-model.js'
import type { NavSlice } from './types.js'
import type { HelmxZustandState } from './zustand-state.js'

export interface PrimaryTabOpenIntent {
  mode?: 'preview' | 'pinned'
  replaceTabKey?: string
}

export interface PrimaryOpenIntent {
  readonly mode?: 'preview' | 'pinned'
  readonly replaceTarget?: ResolvedTarget
  readonly focus?: boolean
  readonly promotedRightFrameKey?: string
  /** External URL application: `rightFrame` may carry a conversation entry anchor (`?right=c/<id>?entry=<id>`) to highlight. */
  readonly external?: { readonly rightFrame: RightStageFrame | null; readonly activeModal: ActiveModal }
  readonly placement?: RememberedTabRightStage
  readonly rightLocked?: boolean
  readonly keepRightStage?: boolean
}

const EMPTY_PLACEMENT: RememberedTabRightStage = { stage: EMPTY_RIGHT_STAGE, collapsed: false, maximized: false }

export const rightStageNavPatch = (p: RememberedTabRightStage): Partial<NavSlice> => ({
  rightStage: p.stage,
  rightCollapsed: p.collapsed,
  rightMaximized: p.maximized,
})

const withNavCollapse = (stage: RightStageState, nav: NavSlice): RememberedTabRightStage => ({
  stage,
  collapsed: nav.rightCollapsed,
  maximized: nav.rightCollapsed ? false : nav.rightMaximized,
})

function extractScreenCoord(key: string): string | null {
  if (!key.startsWith('screen:')) return null
  const q = key.indexOf('?')
  return (q === -1 ? key : key.slice(0, q)).slice('screen:'.length)
}

function migrateMapKey<V>(map: Map<string, V>, oldKey: string, newKey: string): void {
  const v = map.get(oldKey)
  if (v === undefined) return
  if (!map.has(newKey)) map.set(newKey, v)
  map.delete(oldKey)
}

function diffRemovedIds(prev: ReadonlySet<string> | undefined, cur: ReadonlySet<string>): Set<string> {
  const out = new Set<string>()
  if (prev) for (const id of prev) if (!cur.has(id)) out.add(id)
  return out
}

const isThenable = (v: unknown): v is PromiseLike<boolean> =>
  v !== null && typeof v === 'object' && typeof (v as PromiseLike<boolean>).then === 'function'

class TabSideTables {
  readonly rightMemory: Map<string, RememberedTabRightStage>
  readonly dynamicMeta = new Map<string, ScreenTabMetaUpdate>()
  readonly closeGuards = new Map<string, ScreenBeforeTabCloseHandler>()
  readonly inFlightCloseGuards = new Set<string>()
  /** Right-stage frame close guards (`Screen.onBeforeTabClose` of split frames), keyed by frame key. */
  readonly rightCloseGuards = new Map<string, ScreenBeforeTabCloseHandler>()
  readonly inFlightRightCloseGuards = new Set<string>()
  readonly preCatalogUnpinnedScreens = new Set<string>()
  readonly bootSceneKeys = new Set<string>()
  readonly sessionNavigatedKeys = new Set<string>()

  constructor(initialRightMemory: Map<string, RememberedTabRightStage>) {
    this.rightMemory = initialRightMemory
  }

  rekey(rekeyed: ReadonlyMap<string, string>): void {
    for (const [oldKey, newKey] of rekeyed) {
      if (this.bootSceneKeys.delete(oldKey)) this.bootSceneKeys.add(newKey)
      if (this.sessionNavigatedKeys.delete(oldKey)) this.sessionNavigatedKeys.add(newKey)
      migrateMapKey(this.rightMemory, oldKey, newKey)
      migrateMapKey(this.dynamicMeta, oldKey, newKey)
      migrateMapKey(this.closeGuards, oldKey, newKey)
    }
  }

  clearPerTabTransient(): void {
    this.dynamicMeta.clear()
    this.closeGuards.clear()
    this.inFlightCloseGuards.clear()
    this.rightCloseGuards.clear()
    this.inFlightRightCloseGuards.clear()
    this.preCatalogUnpinnedScreens.clear()
  }

  clearAll(): void {
    this.rightMemory.clear()
    this.bootSceneKeys.clear()
    this.sessionNavigatedKeys.clear()
    this.clearPerTabTransient()
  }
}

interface CatalogChangeFlags {
  readonly conversationsChanged: boolean
  readonly pluginsChanged: boolean
  readonly groupedUiChanged: boolean
  readonly authChanged: boolean
}

export class StoreWorkspaceTabsController {
  private readonly store: HelmxExternalStore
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
  private knownConvIdsBeforeStandby: Set<number> | null = null
  private knownProfileIds = new Set<string>()
  private pendingOpen: { key: string; intent: PrimaryTabOpenIntent } | null = null
  private composerDirtyUnsub: (() => void) | null = null
  private standbyDirtyUnsub: (() => void) | null = null
  private reconciling = false
  private sceneDirty = false
  private lockedAutoCollapsed = false

  constructor(store: HelmxExternalStore, bootScene: WorkspaceSceneSnapshot | undefined, bootResolution?: BootSceneResolution) {
    this.store = store
    this.bootSceneSnapshot = bootScene
    this.tabs = new TabSideTables(bootResolution ? bootResolution.tabRightMemory : hydrateTabRightMemoryFromScene(bootScene))
    this.composerDirtyUnsub = subscribeComposerDirty(() => this.autoPinDirtyConversations())
    this.standbyDirtyUnsub = subscribeStandbyDrafts(() => this.autoPinDirtyConversations())
  }

  getState = (): WorkspaceTabsControllerState => this.store.getWorkspaceTabs()

  private setWorkspaceTabs(next: WorkspaceTabsControllerState): void {
    this.store.commitInternal({ workspaceTabs: next })
  }

  private clearCatalogTracking(): void {
    this.pendingOpen = null
    this.tabs.clearAll()
    this.hydratedAuthoritativeScreens.clear()
    this.knownAuthoritativeItemIds.clear()
    this.knownProfileIds.clear()
  }

  dispose(): void {
    this.disposed = true
    this.composerDirtyUnsub?.()
    this.composerDirtyUnsub = null
    this.standbyDirtyUnsub?.()
    this.standbyDirtyUnsub = null
    this.clearCatalogTracking()
  }

  private tabKeyOf = (target: ResolvedTarget): string => targetToWorkspaceTabKey(target, this.store.getGroupedUi().screens)

  setTabDynamicMeta = (key: string, meta: ScreenTabMetaUpdate | null): void => {
    const prev = this.tabs.dynamicMeta.get(key)
    if (meta === null) {
      if (!prev) return
      this.tabs.dynamicMeta.delete(key)
    } else {
      if (prev && prev.title === meta.title && prev.icon === meta.icon && prev.tooltip === meta.tooltip && prev.dirty === meta.dirty && prev.statusTone === meta.statusTone && prev.statusLabel === meta.statusLabel) {
        return
      }
      this.tabs.dynamicMeta.set(key, meta)
    }
    if (!this.store.getAuthenticated() || this.reconciling) return
    const cur = this.getState()
    if (cur.strip.tabs.some((t) => t.key === key)) {
      this.emitWorkspaceTabsState(applyWorkspaceTabDynamicMeta(cur, key, meta, this.buildCatalog()))
    }
  }

  registerTabCloseGuard = (key: string, handler: ScreenBeforeTabCloseHandler | null): void => {
    if (handler === null) this.tabs.closeGuards.delete(key)
    else this.tabs.closeGuards.set(key, handler)
  }

  registerRightStageTabCloseGuard = (frameKey: string, handler: ScreenBeforeTabCloseHandler | null): void => {
    if (handler === null) this.tabs.rightCloseGuards.delete(frameKey)
    else this.tabs.rightCloseGuards.set(frameKey, handler)
  }

  /** Right-stage frame reports unsaved work: pin a single-slot preview so the next preview cannot replace it. */
  pinDirtyRightStagePreview = (frameKey: string): void => {
    const nav = this.store.getNavSlice()
    if (nav.rightStage.previewKey === frameKey && nav.rightStage.tabs.some((f) => rightStageFrameKey(f) === frameKey)) {
      this.store.navActions.pinRightTab(frameKey)
    }
  }

  private liveRightStageEntry = (nav: NavSlice): RememberedTabRightStage | undefined =>
    nav.rightStage.tabs.length > 0 ? withNavCollapse(nav.rightStage, nav) : undefined

  private rememberTabRightStage(tabKey: string, entry: RememberedTabRightStage | undefined): void {
    if (!entry) { this.tabs.rightMemory.delete(tabKey); return }
    setRememberedTabRightStage(this.tabs.rightMemory, tabKey, entry.stage, entry.collapsed, entry.maximized)
    this.sceneDirty = true
  }

  private primaryFrameExclusion() {
    return { screens: this.store.getGroupedUi().screens, protectedKeys: getRightStageDirtyKeys() }
  }

  private takeRememberedRightStage(tabKey: string, target: ResolvedTarget): RememberedTabRightStage {
    const remembered = this.tabs.rightMemory.get(tabKey)
    this.tabs.rightMemory.delete(tabKey)
    return restoreRememberedRightStage(remembered, target, isInlineRightStageViewport(), this.primaryFrameExclusion()) ?? EMPTY_PLACEMENT
  }

  pruneConversationFromRightStages = (conversationId: number): void => {
    this.store.runInBatch(() => {
      let changed = pruneConversationFromRightStageMemory(this.tabs.rightMemory, conversationId)
      const nav = this.store.getNavSlice()
      if (this.pruneLiveRightStage(nav, removeConversationFromRightStage(nav.rightStage, conversationId))) changed = true
      if (changed) { this.sceneDirty = true; this.persistScene() }
    })
  }

  // A primary tab change parks its split in rightMemory. Keep only live drafts mounted there.
  collectRememberedRightDrafts(): RightStageScreenFrame[] {
    const keys = getRightStageDirtyKeys()
    if (!keys.length || !this.tabs.rightMemory.size) return []
    const missing = new Set(keys)
    for (const frame of this.store.getRightStage().tabs) missing.delete(rightStageFrameKey(frame))
    const drafts: RightStageScreenFrame[] = []
    for (const entry of this.tabs.rightMemory.values()) {
      if (!missing.size) break
      for (const frame of entry.stage.tabs) {
        if (frame.kind === 'screen' && missing.delete(rightStageFrameKey(frame))) drafts.push(frame)
      }
    }
    return drafts
  }

  collectRememberedRightConversationIds(): number[] {
    if (this.tabs.rightMemory.size === 0) return []
    const ids = new Set<number>()
    for (const entry of this.tabs.rightMemory.values()) {
      for (const id of collectRightStageConversationFrameIds(entry.stage)) ids.add(id)
    }
    return ids.size === 0 ? [] : [...ids].sort((a, b) => a - b)
  }

  getOpenTargetsByMru = (): ResolvedTarget[] => {
    const state = this.getState()
    const { tabs, mru } = state.strip
    if (tabs.length === 0) return []
    const open = new Set(tabs.map((t) => t.key))
    const seen = new Set<string>()
    const targets: ResolvedTarget[] = []
    for (const key of [...mru, ...tabs.map((t) => t.key)]) {
      if (seen.has(key) || !open.has(key)) continue
      seen.add(key)
      const target = resolveWorkspaceTabTarget(state, key)
      if (target) targets.push(target)
    }
    return targets
  }

  resolveHomeLandingCandidate = (spaceInput: SpaceTargetInput, inlineDesktop: boolean): HomeLandingSceneCandidate | null =>
    resolveHomeLandingFromScene(this.bootSceneSnapshot, this.buildCatalog(), spaceInput, { inlineDesktop })

  openRightFrame = (stage: RightStageState, frame: RightStageFrame, mode: RightStageTabMode): RightStageState =>
    openRightStageTab(stage, frame, { mode, protectedKeys: getRightStageDirtyKeys() })

  /** A second editor for the same document would start from disk, masking the unsaved version. */
  revealRightDraft = (target: ResolvedTarget): boolean => {
    if (target.kind !== 'screen') return false
    const key = rightStageFrameKey(annotateRightStageFrame(target, this.store.getGroupedUi().screens))
    if (!getRightStageDirtyKeys().includes(key)) return false
    const draft = [...this.store.getRightStage().tabs, ...this.store.getStateInternal().rememberedRightDrafts]
      .find((frame) => frame.kind === 'screen' && rightStageFrameKey(frame) === key)
    if (draft?.kind !== 'screen') return false
    this.store.navActions.openTarget(draft, { split: true, tabMode: 'pinned' })
    this.notifyDirtyRightFrameBlocked()
    return true
  }

  openPrimary = (target: ResolvedTarget, intent: PrimaryOpenIntent): void => {
    this.applyPrimaryOpen(target, intent, this.buildCatalog(), { fresh: true })
  }

  private applyPrimaryOpen(target: ResolvedTarget, intent: PrimaryOpenIntent, catalog: WorkspaceTabsCatalog, opts: { fresh: boolean }): void {
    const nav = this.store.getNavSlice()
    const prevPrimary = nav.primaryTarget
    const outgoingTabKey = this.tabKeyOf(prevPrimary)
    const incomingTabKey = this.tabKeyOf(target)
    const sameSlot = outgoingTabKey === incomingTabKey
    const primaryChanged = !isSameResolvedTarget(prevPrimary, target)
    // Applying a location (open, tab activate, external URL) re-applies its conversation entry anchors once;
    // `nav.highlightedEntry` then decays on its own (matched -> 5s, missing -> notice) while the hash keeps `?entry=`.
    const highlightedEntry = conversationEntryHighlight(target) ?? conversationEntryHighlight(intent.external?.rightFrame ?? null)
    const state = this.getState()
    const pruned = isWorkspaceTargetPruned(target, catalog)

    let replaceTabKey = intent.replaceTarget ? this.tabKeyOf(intent.replaceTarget) : undefined
    let mode = intent.mode
    if (!replaceTabKey && primaryChanged && prevPrimary.kind === 'agent' && target.kind === 'conversation') {
      const matched = catalog.conversations.find((c) => c.id === target.conversationId)
      if (!this.knownConvIdsBeforeStandby?.has(target.conversationId) && (!matched || matched.profileId === prevPrimary.profileId)) {
        replaceTabKey = `agent:${prevPrimary.profileId}`
        mode = 'pinned'
      }
    }
    if (target.kind !== 'agent' || primaryChanged || this.knownConvIdsBeforeStandby === null) {
      this.knownConvIdsBeforeStandby = new Set(catalog.conversations.map((c) => c.id))
    }

    if (primaryChanged || opts.fresh) {
      const coord = extractScreenCoord(incomingTabKey)
      if ((incomingTabKey.startsWith('agent:') && !this.hydratedProfilesReconciled) || (coord !== null && !this.hydratedAuthoritativeScreens.has(coord))) {
        this.tabs.sessionNavigatedKeys.add(incomingTabKey)
      }
    }

    const dirtyStandbyTabKeys = this.collectDirtyStandbyTabKeys(state, target)
    let next = state
    if (pruned) {
      if (primaryChanged && (replaceTabKey !== undefined || mode !== undefined)) {
        this.pendingOpen = { key: incomingTabKey, intent: { ...(mode ? { mode } : {}), ...(replaceTabKey ? { replaceTabKey } : {}) } }
      }
    } else {
      this.pendingOpen = null
      if (primaryChanged || state.strip.activeKey === '' || state.strip.activeKey !== incomingTabKey || mode === 'pinned') {
        if (mode === 'pinned') this.tabs.preCatalogUnpinnedScreens.delete(incomingTabKey)
        else if (catalog.groupedUi.screens.length === 0 && target.kind === 'screen' && !state.strip.tabs.some((t) => t.key === incomingTabKey)) {
          this.tabs.preCatalogUnpinnedScreens.add(incomingTabKey)
        }
        next = syncWorkspacePrimaryTarget(state, target, catalog, {
          ...(replaceTabKey ? { replaceTabKey } : {}),
          ...(mode ? { mode } : {}),
          dynamicMetaByKey: this.tabs.dynamicMeta,
          dirtyStandbyTabKeys,
        })
      }
    }

    const placement = intent.keepRightStage
      ? null
      : (intent.placement ?? this.resolvePrimaryPlacement(nav, target, intent, { sameSlot, primaryChanged, replaceTabKey }))
    const applyFocus = nav.focusMode && primaryChanged && !sameSlot && placement !== null && !nav.rightLocked
    const effectivePlacement = applyFocus ? { stage: placement.stage, collapsed: placement.stage.tabs.length > 0, maximized: false } : placement
    const focusSnapshotPatch = applyFocus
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
      if (next !== state) this.setWorkspaceTabs(next)
      this.store.patchNav({
        primaryTarget: target,
        ...(effectivePlacement ? rightStageNavPatch(effectivePlacement) : {}),
        ...focusSnapshotPatch,
        ...(intent.rightLocked !== undefined ? { rightLocked: intent.rightLocked } : {}),
        ...(intent.focus !== false ? { focusedPanel: 'primary' as const } : {}),
        ...(highlightedEntry !== undefined ? { highlightedEntry } : {}),
        ...(primaryChanged && intent.external === undefined ? { workbenchParams: null } : {}),
        ...(intent.external !== undefined ? { activeModal: intent.external.activeModal } : {}),
      })
      this.persistScene()
    })
  }

  private resolvePrimaryPlacement(
    nav: NavSlice,
    target: ResolvedTarget,
    intent: PrimaryOpenIntent,
    ctx: { sameSlot: boolean; primaryChanged: boolean; replaceTabKey: string | undefined },
  ): RememberedTabRightStage | null {
    const { sameSlot, primaryChanged, replaceTabKey } = ctx
    const outgoingKey = this.tabKeyOf(nav.primaryTarget)
    const incomingKey = this.tabKeyOf(target)
    const outgoingLive = this.resolvePreFocusRightStageEntry(nav, this.liveRightStageEntry(nav))
    const exclusion = this.primaryFrameExclusion()

    if (intent.promotedRightFrameKey !== undefined) {
      this.lockedAutoCollapsed = false
      const rem = closeRightStageTab(nav.rightStage, intent.promotedRightFrameKey)
      if (sameSlot || nav.rightLocked) return rem.tabs.length > 0 ? withNavCollapse(rem, nav) : EMPTY_PLACEMENT
      this.rememberTabRightStage(outgoingKey, rem.tabs.length > 0 ? { stage: rem, collapsed: false, maximized: false } : undefined)
      return this.takeRememberedRightStage(incomingKey, target)
    }

    if (intent.external !== undefined) {
      this.lockedAutoCollapsed = false
      const rawRightFrame = intent.external.rightFrame
      const rightFrame = rawRightFrame === null ? null : annotateRightStageFrame(rawRightFrame, this.buildCatalog().groupedUi.screens)
      if (!sameSlot && !nav.rightLocked) this.rememberTabRightStage(outgoingKey, outgoingLive)
      const base = sameSlot || nav.rightLocked ? nav.rightStage : (this.tabs.rightMemory.get(incomingKey)?.stage ?? EMPTY_RIGHT_STAGE)
      if (!nav.rightLocked) this.tabs.rightMemory.delete(incomingKey)
      const baseStage = nav.rightLocked ? base : excludePrimaryTargetFrame(base, target, exclusion)
      if (!rightFrame || isDuplicateOfPrimaryTarget(rightFrame, target, exclusion.screens)) {
        return baseStage.tabs.length > 0 ? { stage: baseStage, collapsed: true, maximized: false } : EMPTY_PLACEMENT
      }
      const mode: RightStageTabMode = baseStage.previewKey === rightStageFrameKey(rightFrame) ? 'preview' : 'pinned'
      return { stage: this.openRightFrame(baseStage, rightFrame, mode), collapsed: false, maximized: false }
    }

    if (nav.rightLocked && nav.rightStage.tabs.length > 0) {
      const res = resolveLockedRightStageForTarget(nav.rightStage, target, exclusion.screens)
      if (res.kind === 'keep') {
        if (!this.lockedAutoCollapsed) return null
        this.lockedAutoCollapsed = false
        return { stage: nav.rightStage, collapsed: !isInlineRightStageViewport(), maximized: false }
      }
      if (res.kind === 'switch') { this.lockedAutoCollapsed = false; return withNavCollapse(res.stage, nav) }
      if (!nav.rightCollapsed) this.lockedAutoCollapsed = true
      return { stage: nav.rightStage, collapsed: true, maximized: false }
    }

    this.lockedAutoCollapsed = false
    if (sameSlot) {
      if (!primaryChanged || nav.rightStage.tabs.length === 0) return null
      const deduped = excludePrimaryTargetFrame(nav.rightStage, target, exclusion)
      return isSameRightStageState(nav.rightStage, deduped) ? null : rightStagePlacementAfterDroppingFrames(nav, deduped)
    }
    if (replaceTabKey === outgoingKey) {
      const migrated = excludePrimaryTargetFrame(nav.rightStage, target, exclusion)
      this.tabs.rightMemory.delete(outgoingKey)
      return migrated.tabs.length > 0 ? rightStagePlacementAfterDroppingFrames(nav, migrated) : EMPTY_PLACEMENT
    }
    this.rememberTabRightStage(outgoingKey, outgoingLive)
    if (replaceTabKey !== undefined && replaceTabKey !== incomingKey) migrateMapKey(this.tabs.rightMemory, replaceTabKey, incomingKey)
    return this.takeRememberedRightStage(incomingKey, target)
  }

  pruneDeletedConversation = (conversationId: number): void => {
    this.store.runInBatch(() => {
      this.store.uiState.evictScope(`conv:${conversationId}`)
      this.knownConversationIds.delete(conversationId)
      this.pruneConversationFromRightStages(conversationId)
      const cur = this.getState()
      let closedChanged = false
      const nextClosed = cur.recentlyClosed.flatMap((entry) => {
        if (entry.key === `c/${conversationId}`) { closedChanged = true; return [] }
        const pruned = pruneClosedEntryRight(entry, (f) => rightStageFrameConversationId(f) === conversationId)
        if (pruned !== entry) closedChanged = true
        return [pruned]
      })
      if (closedChanged) {
        this.setWorkspaceTabs({ ...cur, recentlyClosed: nextClosed })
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

  private pruneLiveRightStage(nav: NavSlice, prunedLive: RightStageState): boolean {
    if (prunedLive === nav.rightStage) return false
    const nextCollapsed = prunedLive.tabs.length === 0 ? false : nav.rightCollapsed
    this.store.patchNav({ rightStage: prunedLive, rightCollapsed: nextCollapsed, rightMaximized: nextCollapsed ? false : nav.rightMaximized })
    return true
  }

  private buildCatalog(): WorkspaceTabsCatalog {
    const conversations = Array.isArray(this.store.getConversations()) ? this.store.getConversations() : []
    const plugins = Array.isArray(this.store.getPlugins()) ? this.store.getPlugins() : []
    const profilesSlice = this.store.getProfilesSlice()
    const profiles = Array.isArray(profilesSlice.profiles) ? profilesSlice.profiles : []
    const kernelBootId = this.store.getAuthSlice().kernelBootId
    if (conversations.length > 0 || kernelBootId !== null) this.conversationsLoaded = true
    if (plugins.length > 0 || kernelBootId !== null) this.pluginsLoaded = true
    const locale = this.store.getLocale()
    const nav = this.store.getNavSlice()
    const viewedScreenTargets = collectViewedScreenTargets({ primaryTarget: nav.primaryTarget, rightTarget: nav.rightOpen ? nav.rightTarget : null, rightStage: nav.rightStage })
    return {
      conversations,
      conversationsLoaded: this.conversationsLoaded,
      background: this.store.getConversationBackgroundSlice().snapshot.byConversation,
      plugins,
      pluginsLoaded: this.pluginsLoaded,
      groupedUi: this.store.getGroupedUi(),
      sidebarViews: this.store.getPrefsSlice().uiPreferences.sidebarViews,
      pluginDocs: this.store.getPluginDocsMap(),
      ...(viewedScreenTargets.length > 0 ? { viewedScreenTargets } : {}),
      profiles,
      profilesReady: profilesSlice.profilesLoaded && !Object.hasOwn(this.store.getLoadErrorsMap(), 'assets:profiles'),
      locale,
      t: createWebTranslator(locale),
    }
  }

  private resolvePreFocusRightStageEntry(nav: NavSlice, live: RememberedTabRightStage | undefined): RememberedTabRightStage | undefined {
    if (!nav.focusMode || !nav.focusModeSnapshot) return live
    return nav.rightStage.tabs.length === 0 ? undefined : { stage: nav.rightStage, collapsed: nav.focusModeSnapshot.rightCollapsed, maximized: nav.focusModeSnapshot.rightMaximized }
  }

  private snapshotRightByKey(): Map<string, RememberedTabRightStage> {
    const nav = this.store.getNavSlice()
    const map = new Map(this.tabs.rightMemory)
    const activeKey = this.tabKeyOf(nav.primaryTarget)
    const eff = this.resolvePreFocusRightStageEntry(nav, this.liveRightStageEntry(nav))
    if (eff) map.set(activeKey, eff)
    else map.delete(activeKey)
    return map
  }

  private collectDirtyStandbyTabKeys(state: WorkspaceTabsControllerState, extraTarget?: ResolvedTarget): ReadonlySet<string> {
    const dirty = new Set<string>()
    const check = (t: ResolvedTarget | null | undefined): void => {
      if (t?.kind === 'agent' && isStandbyDraftDirty(standbyDraftKey({ panel: 'primary', profileId: t.profileId, nodeId: t.nodeId, cwd: t.cwd }))) {
        dirty.add(`agent:${t.profileId}`)
      }
    }
    for (const tab of state.strip.tabs) if (tab.key.startsWith('agent:')) check(resolveWorkspaceTabTarget(state, tab.key))
    check(extraTarget)
    return dirty
  }

  private applyAutoPinDirty(state: WorkspaceTabsControllerState): WorkspaceTabsControllerState {
    const summary = getComposerDirtySummary()
    const dirtyKeys = [...(summary.anyDirty ? summary.conversationIds.map((id) => `c/${id}`) : []), ...this.collectDirtyStandbyTabKeys(state)]
    let next = state
    for (const key of dirtyKeys) if (next.strip.tabs.some((t) => t.key === key && t.preview === true)) next = pinWorkspaceTab(next, key)
    return next
  }

  private emitWorkspaceTabsState(next: WorkspaceTabsControllerState): void {
    if (next === this.getState()) return
    this.store.runInBatch(() => { this.setWorkspaceTabs(next); this.persistScene() })
  }

  autoPinDirtyConversations(): void {
    if (!this.store.getAuthenticated() || this.reconciling) return
    this.emitWorkspaceTabsState(this.applyAutoPinDirty(this.getState()))
  }

  private buildSoftPruneContext(catalog: WorkspaceTabsCatalog, dirtyKeys: ReadonlySet<string>): WorkspaceTabSoftPruneContext {
    const authoritativeScreenItems = collectAuthoritativeScreenItemIds(catalog.groupedUi.screens, catalog.pluginDocs)
    for (const coord of [...this.hydratedAuthoritativeScreens]) {
      if (!authoritativeScreenItems.has(coord)) {
        this.hydratedAuthoritativeScreens.delete(coord)
        this.knownAuthoritativeItemIds.delete(coord)
      }
    }
    const hydratedScreenCoords = new Set<string>()
    const removedScreenItemIds = new Map<string, Set<string>>()
    for (const [coord, info] of authoritativeScreenItems) {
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
      const currentIds = new Set(catalog.profiles.map((p) => p.id))
      if (!this.hydratedProfilesReconciled) { this.hydratedProfilesReconciled = true; hydratedProfiles = true }
      else deletedProfileIds = diffRemovedIds(this.knownProfileIds, currentIds)
      this.knownProfileIds = currentIds
    }

    const protectedHydrationKeys = new Set(this.tabs.sessionNavigatedKeys)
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
    return { conversations: catalog.conversations, profiles: catalog.profiles, plugins: catalog.plugins, assetsLoaded: profilesLoaded || assetsLoaded, grouped: this.store.getGroupedUi() }
  }

  private resolveStandbyTarget(primary: ResolvedTarget, catalog: WorkspaceTabsCatalog): ResolvedTarget | null {
    const profileId = resolvePrimaryNewTopicProfileId({ primaryTarget: primary, conversations: catalog.conversations, profiles: catalog.profiles, plugins: catalog.plugins })
    return profileId !== null ? { kind: 'agent', profileId } : null
  }

  private resolveSolePrunedTabFallback(primary: ResolvedTarget, catalog: WorkspaceTabsCatalog): ResolvedTarget | null {
    if (primary.kind === 'screen' && primary.params && Object.keys(primary.params).length > 0) {
      const base: ResolvedTarget = { kind: 'screen', pluginId: primary.pluginId, screenId: primary.screenId }
      if (!isWorkspaceTargetPruned(base, catalog)) return base
    }
    const standby = this.resolveStandbyTarget(primary, catalog)
    if (standby && !isSameResolvedTarget(standby, primary)) return standby
    const fallback = defaultSpaceTarget('conversations', this.buildSpaceTargetInput(catalog))
    return fallback && !isSameResolvedTarget(fallback, primary) ? fallback : null
  }

  private reconcileSceneCatalog(catalog: WorkspaceTabsCatalog, flags: CatalogChangeFlags, softPrune?: WorkspaceTabSoftPruneContext): boolean {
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
    const firstConv = catalog.conversationsLoaded && !this.hydratedConversationsReconciled
    if (firstConv) this.hydratedConversationsReconciled = true
    const firstPlugins = catalog.pluginsLoaded && !this.hydratedPluginsReconciled
    if (firstPlugins) this.hydratedPluginsReconciled = true

    const checkConvs = catalog.conversationsLoaded && (firstConv || flags.conversationsChanged || deletedConvIds.size > 0)
    const checkPlugins = catalog.pluginsLoaded && (firstPlugins || flags.pluginsChanged || flags.groupedUiChanged || flags.authChanged)
    const checkSoft =
      softPrune !== undefined &&
      ((softPrune.hydratedScreenCoords?.size ?? 0) > 0 || (softPrune.removedScreenItemIds?.size ?? 0) > 0 || softPrune.hydratedProfiles === true || (softPrune.deletedProfileIds?.size ?? 0) > 0)

    if (checkConvs || checkPlugins || checkSoft) {
      const shouldPruneFrame = (frame: RightStageFrame): boolean => {
        if (checkPlugins && isPluginRightStageFramePruned(frame, catalog)) return true
        if (checkSoft && isRightStageFrameSoftPruned(frame, catalog, softPrune)) return true
        if (!checkConvs) return false
        if (firstConv) return isRightStageFramePruned(frame, catalog)
        const cid = rightStageFrameConversationId(frame)
        return cid !== undefined && deletedConvIds.has(cid)
      }
      if (
        pruneRightStageMemory(this.tabs.rightMemory, {
          shouldPruneTabKey: (tabKey) => {
            if (tabKey.startsWith('c/')) {
              return checkConvs && (firstConv ? isWorkspaceTabKeyPruned(tabKey, catalog) : deletedConvIds.has(Number(tabKey.slice(2))))
            }
            return (checkPlugins && isWorkspaceTabKeyPruned(tabKey, catalog)) || (checkSoft && isWorkspaceTabKeySoftPruned(tabKey, catalog, softPrune))
          },
          shouldPruneFrame,
        })
      ) changed = true
      const nav = this.store.getNavSlice()
      if (this.pruneLiveRightStage(nav, pruneRightStageFrames(nav.rightStage, shouldPruneFrame))) changed = true
    }
    return changed
  }

  reconcileFromStates(prev: HelmxZustandState, current: HelmxZustandState): void {
    if (this.reconciling) return
    const flags: CatalogChangeFlags = {
      conversationsChanged: prev.live.conversations !== current.live.conversations,
      pluginsChanged: prev.live.plugins !== current.live.plugins,
      groupedUiChanged: prev.groupedUi !== current.groupedUi,
      authChanged: prev.auth !== current.auth,
    }
    const rightStageChanged = prev.nav.rightStage !== current.nav.rightStage || prev.nav.rightCollapsed !== current.nav.rightCollapsed
    const rightMaximizedChanged = prev.nav.rightMaximized !== current.nav.rightMaximized
    const rightLockedChanged = prev.nav.rightLocked !== current.nav.rightLocked

    if (rightLockedChanged && !current.nav.rightLocked) {
      this.lockedAutoCollapsed = false
      this.tabs.rightMemory.delete(this.tabKeyOf(current.nav.primaryTarget))
    } else if (this.lockedAutoCollapsed && isSameResolvedTarget(prev.nav.primaryTarget, current.nav.primaryTarget) && rightStageChanged) {
      this.lockedAutoCollapsed = false
    }

    const uiPrefsChanged = prev.prefs.uiPreferences !== current.prefs.uiPreferences
    const domainChanged =
      prev.nav.primaryTarget !== current.nav.primaryTarget || prev.homeLandingPending !== current.homeLandingPending ||
      flags.conversationsChanged || prev.conversationBackground !== current.conversationBackground ||
      flags.pluginsChanged || flags.groupedUiChanged || uiPrefsChanged ||
      prev.profilesSlice !== current.profilesSlice || prev.loadErrors['assets:profiles'] !== current.loadErrors['assets:profiles'] ||
      prev.prefs.locale !== current.prefs.locale || prev.prefs.localePreference !== current.prefs.localePreference ||
      flags.authChanged || rightStageChanged || rightMaximizedChanged || rightLockedChanged

    if (!this.sceneDirty && !domainChanged && !hasRelevantPluginDocChange(prev, current)) return
    if (!this.store.getAuthenticated()) { this.pendingOpen = null; return }

    this.reconciling = true
    let missingStatusDocs: Array<{ pluginId: string; doc: string }> = []
    let autoClosedNoticeTitle: string | null = null
    try {
      const catalog = this.buildCatalog()
      const initialState = this.getState()
      let next = initialState
      let sceneChanged = this.sceneDirty || rightStageChanged || rightMaximizedChanged || rightLockedChanged
      if (catalog.groupedUi.screens.length > 0) {
        const navNow = this.store.getNavSlice()
        const rekeyedRight = rekeyRightStageDocFrames(navNow.rightStage, catalog.groupedUi.screens)
        if (rekeyedRight.stage !== navNow.rightStage) {
          this.store.patchNav({ rightStage: rekeyedRight.stage })
          sceneChanged = true
        }
        for (const [tabKey, entry] of this.tabs.rightMemory) {
          const rekeyed = rekeyRightStageDocFrames(entry.stage, catalog.groupedUi.screens)
          if (rekeyed.stage !== entry.stage) {
            this.tabs.rightMemory.set(tabKey, { ...entry, stage: rekeyed.stage })
            sceneChanged = true
          }
        }
      }

      if (!this.hydratedFromStorage) {
        this.hydratedFromStorage = true
        const loaded = hydrateWorkspaceTabsFromScene(this.bootSceneSnapshot, catalog)
        for (const t of loaded.strip.tabs) this.tabs.bootSceneKeys.add(t.key)
        if (loaded.strip.tabs.length > 0 || loaded.recentlyClosed.length > 0) next = loaded
      }

      const preRekey = rekeyPreCatalogScreenTabs(next, catalog.groupedUi.screens)
      if (preRekey.rekeyed.size > 0) { next = preRekey.state; this.tabs.rekey(preRekey.rekeyed); sceneChanged = true }

      if (catalog.groupedUi.screens.length > 0 && this.tabs.preCatalogUnpinnedScreens.size > 0) {
        const demoted = demotePreCatalogAutoReplaceableScreenTabs(next, this.tabs.preCatalogUnpinnedScreens, catalog.groupedUi.screens, catalog.groupedUi.sidebarItems, catalog.sidebarViews)
        this.tabs.preCatalogUnpinnedScreens.clear()
        if (demoted !== next) { next = demoted; sceneChanged = true }
      }

      if (uiPrefsChanged && catalog.groupedUi.screens.length > 0) {
        const promoted = promotePinnedQuickEntryPreviewTabs(next, catalog.groupedUi.screens, catalog.groupedUi.sidebarItems, catalog.sidebarViews)
        if (promoted !== next) { next = promoted; sceneChanged = true }
      }

      if (next !== initialState) this.setWorkspaceTabs(next)

      if (this.store.getHomeLandingPending()) {
        this.pendingOpen = null
        const softPrune = this.buildSoftPruneContext(catalog, this.collectDirtyStandbyTabKeys(next))
        next = this.applyAutoPinDirty(reconcileWorkspaceTabsCatalog(next, catalog, this.tabs.dynamicMeta, softPrune))
        this.reconcileSceneCatalog(catalog, flags, softPrune)
        if (next !== initialState) this.setWorkspaceTabs(next)
        return
      }

      const primaryTarget = this.store.getPrimaryTarget()
      const primaryKey = targetToWorkspaceTabKey(primaryTarget, catalog.groupedUi.screens)
      const primaryPruned = isWorkspaceTargetPruned(primaryTarget, catalog)
      const primaryChangedInBatch = !isSameResolvedTarget(prev.nav.primaryTarget, current.nav.primaryTarget)

      if (this.pendingOpen !== null) {
        const pending = this.pendingOpen
        this.pendingOpen = null
        if (pending.key === primaryKey && !primaryPruned) {
          this.applyPrimaryOpen(primaryTarget, { ...pending.intent, focus: false }, catalog, { fresh: false })
          next = this.getState()
        }
      } else if (!primaryPruned && next.strip.activeKey !== primaryKey) {
        this.applyPrimaryOpen(primaryTarget, { focus: false }, catalog, { fresh: !this.tabs.bootSceneKeys.has(primaryKey) })
        next = this.getState()
      }

      const prePrunePrimaryTab = next.strip.tabs.find((t) => t.key === primaryKey)
      const prevHadPrimary = prePrunePrimaryTab !== undefined
      const wasConvsReconciled = this.hydratedConversationsReconciled
      const primaryWasKnownConv = primaryTarget.kind === 'conversation' && this.knownConversationIds.has(primaryTarget.conversationId)

      const softPrune = this.buildSoftPruneContext(catalog, this.collectDirtyStandbyTabKeys(next, primaryTarget))
      const primarySoftPruned =
        prevHadPrimary && !isWorkspaceTabKeyPruned(primaryKey, catalog) &&
        isWorkspaceTabKeySoftPruned(primaryKey, catalog, softPrune, { isTabDirty: prePrunePrimaryTab.dirty === true })

      if (this.reconcileSceneCatalog(catalog, flags, softPrune)) sceneChanged = true

      const prevState = this.getState()
      next = this.applyAutoPinDirty(reconcileWorkspaceTabsCatalog(next, catalog, this.tabs.dynamicMeta, softPrune))
      if (next !== prevState) {
        this.setWorkspaceTabs(next)
        if (hasPersistedWorkspaceTabsChanged(prevState, next)) sceneChanged = true
      }
      if (sceneChanged) this.persistScene()

      const extraDocKeys = [
        ...next.recentlyClosed.map((e) => e.key),
        ...this.store.getNavSlice().rightStage.tabs.filter((f) => f.kind === 'screen').map((f) => targetToWorkspaceTabKey(f, catalog.groupedUi.screens)),
      ]
      missingStatusDocs = collectMissingWorkspaceTabStatusDocs(next.strip.tabs, catalog.groupedUi.screens, catalog.pluginDocs, catalog.groupedUi.sidebarItems, extraDocKeys)

      const isUnseenInitialConvDeepLink = !wasConvsReconciled && primaryTarget.kind === 'conversation' && !primaryWasKnownConv
      const nextHasPrimary = next.strip.tabs.some((t) => t.key === primaryKey)
      if ((!primaryChangedInBatch && prevHadPrimary && !nextHasPrimary && !isUnseenInitialConvDeepLink) || (primarySoftPruned && !nextHasPrimary && (prevHadPrimary || this.tabs.bootSceneKeys.has(primaryKey)))) {
        const neighbor = next.strip.activeKey !== '' ? resolveWorkspaceTabTarget(next, next.strip.activeKey) : null
        const fallback = next.strip.activeKey !== ''
          ? (neighbor && !isSameResolvedTarget(neighbor, primaryTarget) ? neighbor : null)
          : this.resolveSolePrunedTabFallback(primaryTarget, catalog)
        if (primarySoftPruned && prePrunePrimaryTab) {
          autoClosedNoticeTitle = catalog.t('shell.tabs.autoClosedMissing', { label: prePrunePrimaryTab.label || primaryKey })
        }
        if (fallback) this.store.navActions.openTarget(fallback, { history: 'replace', focus: false })
      }
    } finally {
      this.reconciling = false
      if (autoClosedNoticeTitle !== null) this.store.pushNotice({ type: 'notification', level: 'info', title: autoClosedNoticeTitle })
      for (const ref of missingStatusDocs) void this.store.requestActions.ensurePluginDoc(ref.pluginId, ref.doc)
    }
  }

  private commitAfterClose(prevActiveKey: string, next: WorkspaceTabsControllerState, catalog: WorkspaceTabsCatalog): void {
    const primary = this.store.getPrimaryTarget()
    if (next.strip.tabs.length > 0) {
      this.emitWorkspaceTabsState(next)
      if (next.strip.activeKey !== '' && next.strip.activeKey !== prevActiveKey) {
        const neighbor = resolveWorkspaceTabTarget(next, next.strip.activeKey)
        if (neighbor && !isSameResolvedTarget(neighbor, primary)) this.store.navActions.openTarget(neighbor, { history: 'replace' })
      }
      return
    }
    const standby = this.resolveStandbyTarget(primary, catalog)
    if (standby && isSameResolvedTarget(standby, primary)) {
      this.emitWorkspaceTabsState(seedSinglePreviewWorkspaceTab(primary, catalog, { recentlyClosed: next.recentlyClosed, dynamicMetaByKey: this.tabs.dynamicMeta }))
      return
    }
    const fallback = standby ?? defaultSpaceTarget('conversations', this.buildSpaceTargetInput(catalog))
    if (fallback && !isSameResolvedTarget(fallback, primary)) {
      this.emitWorkspaceTabsState(next)
      this.store.navActions.openTarget(fallback, { history: 'replace' })
      return
    }
    this.emitWorkspaceTabsState(seedSinglePreviewWorkspaceTab(primary, catalog, { fixed: true, recentlyClosed: next.recentlyClosed, dynamicMetaByKey: this.tabs.dynamicMeta }))
  }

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
      if (!guard) { allowed.add(key); continue }
      if (this.tabs.inFlightCloseGuards.has(key)) continue
      let result: boolean | Promise<boolean>
      try { result = guard() } catch { vetoed.push(key); continue }
      if (isThenable(result)) { this.tabs.inFlightCloseGuards.add(key); pending.push({ key, promise: result }) }
      else if (result === true) allowed.add(key)
      else vetoed.push(key)
    }
    if (pending.length === 0) { onSettled(allowed, vetoed); return }
    void (async () => {
      try {
        const settled = await Promise.all(
          pending.map(async ({ key, promise }) => {
            try { return { key, ok: (await promise) === true } }
            catch { return { key, ok: false } }
            finally { this.tabs.inFlightCloseGuards.delete(key) }
          }),
        )
        for (const e of settled) if (e.ok) allowed.add(e.key); else vetoed.push(e.key)
        onSettled(allowed, vetoed)
      } catch {
        for (const e of pending) this.tabs.inFlightCloseGuards.delete(e.key)
        onAsyncError?.()
      }
    })()
  }

  private finalizeGuardedClose(allowedKeys: ReadonlySet<string>, vetoedKeys: ReadonlyArray<string>, fallbackActiveKey?: string): void {
    if (this.disposed || !this.store.getAuthenticated()) return
    this.store.runInBatch(() => {
      if (allowedKeys.size > 0) {
        const cur = this.getState()
        const catalog = this.buildCatalog()
        const next = closeWorkspaceTabSet(cur, allowedKeys, catalog, this.snapshotRightByKey(), this.tabs.dynamicMeta, fallbackActiveKey)
        if (next !== cur) this.commitAfterClose(cur.strip.activeKey, next, catalog)
        for (const k of allowedKeys) this.tabs.rightMemory.delete(k)
      }
      const after = this.getState()
      const firstVetoed = vetoedKeys.find((k) => after.strip.tabs.some((t) => t.key === k))
      if (firstVetoed !== undefined && after.strip.activeKey !== firstVetoed) this.activateTab(firstVetoed)
    })
  }

  private closeCandidatesWithGuards(rawCandidates: ReadonlyArray<string>, opts?: { force?: boolean; fallbackActiveKey?: string }): void {
    const tabs = this.getState().strip.tabs
    const closable = rawCandidates.filter((k) => tabs.some((t) => t.key === k && t.fixed !== true))
    if (closable.length === 0) return
    if (opts?.force === true) { this.finalizeGuardedClose(new Set(closable), [], opts.fallbackActiveKey); return }
    // Closing the owning primary tab also deletes its remembered split. Reveal any unsaved
    // document before asking a primary guard to tear down the owner.
    const dirty = getRightStageDirtyKeys()
    if (dirty.length) {
      const stages = this.snapshotRightByKey()
      for (const owner of closable) {
        const draft = stages.get(owner)?.stage.tabs.find((f) => f.kind === 'screen' && dirty.includes(rightStageFrameKey(f)))
        if (!draft) continue
        if (owner !== this.getState().strip.activeKey) this.activateTab(owner)
        this.store.navActions.activateRightTab(rightStageFrameKey(draft))
        this.notifyDirtyRightFrameBlocked()
        return
      }
    }
    this.runCloseGuards(closable, (allowed, vetoed) => this.finalizeGuardedClose(allowed, vetoed, opts?.fallbackActiveKey))
  }

  private closeMatchingTabs(predicate: (key: string, index: number) => boolean, opts?: { force?: boolean; fallbackActiveKey?: string }): void {
    this.closeCandidatesWithGuards(this.getState().strip.tabs.filter((t, i) => t.fixed !== true && predicate(t.key, i)).map((t) => t.key), opts)
  }

  /**
   * The single close path for right-stage tabs. Every caller (tab `×`, strip menus, `Alt+W` /
   * `Esc`, omnibox, `ctx.closeScreen`) lands here so `Screen.onBeforeTabClose` guards run once:
   * sequentially (never stacking several confirmations), stopping at the first veto, and only
   * ever closing the frames that were requested and are still open when guards settle.
   */
  guardedCloseRightTabs = (
    keys: readonly string[],
    opts: { force?: boolean; fallbackActiveKey?: string } | undefined,
    commit: (next: RightStageState) => void,
  ): void => {
    const live = new Map(this.store.getRightStage().tabs.map((frame) => [rightStageFrameKey(frame), frame]))
    const targets = [...new Set(keys)].filter((key) => live.has(key))
    const stillOpen = (key: string) => this.store.getRightStage().tabs.includes(live.get(key)!)
    if (targets.length === 0) return
    const apply = (allowed: ReadonlySet<string>): void => {
      const current = this.store.getRightStage()
      const next = closeRightStageTabSet(current, new Set([...allowed].filter(stillOpen)), opts?.fallbackActiveKey)
      if (next !== current) commit(next)
    }
    if (opts?.force === true) { apply(new Set(targets)); return }
    void (async () => {
      const allowed = new Set<string>()
      let vetoed: string | undefined
      for (const key of targets) {
        if (this.disposed || !this.store.getAuthenticated()) return
        if (!stillOpen(key)) continue
        const guard = this.tabs.rightCloseGuards.get(key)
        if (guard === undefined) { allowed.add(key); continue }
        if (this.tabs.inFlightRightCloseGuards.has(key)) break
        let result: boolean | Promise<boolean>
        try { result = guard() } catch { result = false }
        if (isThenable(result)) {
          this.tabs.inFlightRightCloseGuards.add(key)
          try { result = (await result) === true } catch { result = false } finally { this.tabs.inFlightRightCloseGuards.delete(key) }
        } else result = result === true
        if (result === true) allowed.add(key)
        else { vetoed = key; break }
      }
      if (this.disposed || !this.store.getAuthenticated()) return
      this.store.runInBatch(() => {
        apply(allowed)
        const after = this.store.getNavSlice()
        if (!vetoed || !stillOpen(vetoed)) return
        // A veto means the frame is asking the user something: bring it in front, even when the
        // request came from a background tab or a collapsed stage, so the confirmation is visible.
        if (after.rightStage.activeKey !== vetoed) this.store.navActions.activateRightTab(vetoed)
        if (!after.rightOpen) this.store.navActions.expandRightStage()
      })
    })()
  }

  notifyDirtyRightFrameBlocked = (): void => {
    const t = createWebTranslator(this.store.getLocale())
    this.store.pushNotice({ type: 'notification', level: 'warning', title: t('shell.split.swapBlockedDirtyTitle'), body: t('shell.split.swapBlockedDirtyBody') })
  }

  activateTab = (key: string): void => {
    this.store.runInBatch(() => {
      const next = activateWorkspaceTab(this.getState(), key, this.buildCatalog(), this.tabs.dynamicMeta)
      const target = resolveWorkspaceTabTarget(next, key)
      if (target && this.revealRightDraft(target)) return
      this.emitWorkspaceTabsState(next)
      if (target && !isSameResolvedTarget(target, this.store.getPrimaryTarget())) this.store.navActions.openTarget(target, { history: 'push' })
    })
  }

  pinTab = (key: string): void => { this.tabs.preCatalogUnpinnedScreens.delete(key); this.emitWorkspaceTabsState(pinWorkspaceTab(this.getState(), key)) }
  reorderTab = (fromKey: string, toIndex: number): void => this.emitWorkspaceTabsState(reorderWorkspaceTab(this.getState(), fromKey, toIndex))
  closeTab = (key: string, opts?: { force?: boolean }): void => this.closeCandidatesWithGuards([key], opts)
  closeTarget = (target: string | ResolvedTarget, opts?: { force?: boolean }): void => {
    const resolved = typeof target === 'string' ? resolveTargetString(target, [...this.store.getConversations()]) : target
    if (!resolved) return
    this.closeTab(this.tabKeyOf(resolved), opts)
    const rightFrameKeys = this.store.getNavSlice().rightStage.tabs
      .filter((frame) => { const frameTarget = rightStageFrameAsResolvedTarget(frame); return frameTarget !== null && isSameResolvedTarget(frameTarget, resolved) })
      .map(rightStageFrameKey)
    // Split frames go through the same close guards as `×` unless the caller forces it.
    this.guardedCloseRightTabs(rightFrameKeys, opts, (next) => this.store.patchNav({ rightStage: next }))
  }
  closeOtherTabs = (keepKey: string, opts?: { force?: boolean }): void => {
    if (this.getState().strip.tabs.some((t) => t.key === keepKey)) this.closeMatchingTabs((k) => k !== keepKey, { ...opts, fallbackActiveKey: keepKey })
  }
  closeTabsToRight = (pivotKey: string, opts?: { force?: boolean }): void => {
    const idx = this.getState().strip.tabs.findIndex((t) => t.key === pivotKey)
    if (idx !== -1) this.closeMatchingTabs((_, i) => i > idx, { ...opts, fallbackActiveKey: pivotKey })
  }
  closeAllTabs = (opts?: { force?: boolean }): void => this.closeMatchingTabs(() => true, opts)
  closeGroupTabs = (groupId: string, opts?: { force?: boolean }): void => {
    const catalog = this.buildCatalog()
    this.closeMatchingTabs((k) => resolveWorkspaceTabGroup(k, catalog).id === groupId, opts)
  }

  reopenClosedTab = (key?: string): void => {
    this.store.runInBatch(() => {
      const { state: next, reopened } = reopenClosedWorkspaceTab(this.getState(), this.buildCatalog(), key, this.tabs.dynamicMeta)
      if (!reopened) return
      if (reopened.right && reopened.right.stage.tabs.length > 0) this.rememberTabRightStage(reopened.key, reopened.right)
      this.emitWorkspaceTabsState(next)
      if (!isSameResolvedTarget(reopened.target, this.store.getPrimaryTarget())) this.store.navActions.openTarget(reopened.target, { history: 'push', tabMode: 'pinned' })
      else this.pinTab(reopened.key)
    })
  }

  private finalizeMoveTabToRightStage(targetKey: string): void {
    if (this.disposed || !this.store.getAuthenticated()) return
    const state = this.getState()
    if (!state.strip.tabs.some((t) => t.key === targetKey)) return
    const nav = this.store.getNavSlice()
    const isActive = targetKey === state.strip.activeKey
    if (isActive && state.strip.tabs.length <= 1) return
    const moved = isActive ? nav.primaryTarget : resolveWorkspaceTabTarget(state, targetKey)
    if (!moved || (!isActive && isDuplicateOfPrimaryTarget(moved, nav.primaryTarget, this.store.getGroupedUi().screens))) return
    const nextTabs = detachWorkspaceTab(state, targetKey, this.buildCatalog(), this.tabs.dynamicMeta)
    let fallback: ResolvedTarget | null = null
    if (isActive) {
      if (nextTabs === state || nextTabs.strip.tabs.length === 0 || nextTabs.strip.activeKey === '') return
      fallback = resolveWorkspaceTabTarget(nextTabs, nextTabs.strip.activeKey)
      if (!fallback || isSameResolvedTarget(fallback, moved)) return
    }
    this.store.runInBatch(() => {
      this.tabs.rightMemory.delete(targetKey)
      let baseStage = nav.rightStage
      if (isActive) {
        this.lockedAutoCollapsed = false
        baseStage = nav.rightLocked ? nav.rightStage : excludePrimaryTargetFrame(this.takeRememberedRightStage(nextTabs.strip.activeKey, fallback!).stage, fallback!, this.primaryFrameExclusion())
      }
      if (nextTabs !== state) this.setWorkspaceTabs(nextTabs)
      const movedFrame = annotateRightStageFrame(moved, this.buildCatalog().groupedUi.screens)
      this.store.patchNav({
        ...(fallback ? { primaryTarget: fallback, workbenchParams: null } : {}),
        rightStage: this.openRightFrame(baseStage, movedFrame, 'pinned'),
        rightCollapsed: false,
        rightMaximized: false,
        focusedPanel: 'split',
      })
      this.persistScene()
    })
  }

  moveTabToRightStage = (key?: string): void => {
    const state = this.getState()
    const targetKey = key ?? state.strip.activeKey
    const tab = state.strip.tabs.find((t) => t.key === targetKey)
    if (!tab || tab.fixed === true) return
    const isActive = targetKey === state.strip.activeKey
    if (isActive && state.strip.tabs.length <= 1) return
    const activateIfBg = (): void => { if (!isActive && this.getState().strip.tabs.some((t) => t.key === targetKey)) this.activateTab(targetKey) }
    this.runCloseGuards([targetKey], (allowed, vetoed) => {
      if (allowed.has(targetKey)) this.finalizeMoveTabToRightStage(targetKey)
      else if (vetoed.length > 0) activateIfBg()
    }, activateIfBg)
  }

  private finalizeSwapWithRightStage(frameKey: string): void {
    if (this.disposed || !this.store.getAuthenticated()) return
    const state = this.getState()
    const nav = this.store.getNavSlice()
    const frame = nav.rightStage.tabs.find((item) => rightStageFrameKey(item) === frameKey)
    if (!frame || !canPromoteRightFrame(frame)) return
    const incomingPrimary = rightStageFrameAsResolvedTarget(frame)
    if (!incomingPrimary || isDuplicateOfPrimaryTarget(incomingPrimary, nav.primaryTarget, this.store.getGroupedUi().screens)) return
    const outgoingPrimary = nav.primaryTarget
    const outgoingKey = state.strip.activeKey !== '' ? state.strip.activeKey : this.tabKeyOf(outgoingPrimary)
    const nextTabs = replaceWorkspaceTab(state, outgoingKey, incomingPrimary, this.buildCatalog(), {
      mode: 'pinned', dynamicMetaByKey: this.tabs.dynamicMeta, dirtyStandbyTabKeys: this.collectDirtyStandbyTabKeys(state),
    })
    const nextRightStage = replaceRightStageTab(
      nav.rightStage, frameKey,
      annotateRightStageFrame(outgoingPrimary, this.buildCatalog().groupedUi.screens),
      { mode: 'pinned' },
    )
    const incomingKey = this.tabKeyOf(incomingPrimary)
    this.store.runInBatch(() => {
      if (outgoingKey !== incomingKey) this.tabs.rightMemory.delete(outgoingKey)
      this.tabs.rightMemory.delete(incomingKey)
      this.lockedAutoCollapsed = false
      if (nextTabs !== state) this.setWorkspaceTabs(nextTabs)
      this.store.patchNav({
        primaryTarget: incomingPrimary, rightStage: nextRightStage, rightCollapsed: false, rightMaximized: false,
        focusedPanel: 'primary', workbenchParams: null,
        ...(nav.focusMode ? { focusMode: false, focusModeSnapshot: null } : {}),
      })
      this.persistScene()
    })
  }

  swapWithRightStage = (key?: string): void => {
    const state = this.getState()
    const nav = this.store.getNavSlice()
    if (!nav.rightOpen) return
    const frame = key !== undefined ? nav.rightStage.tabs.find((item) => rightStageFrameKey(item) === key) : activeRightStageFrame(nav.rightStage)
    if (!frame || !canPromoteRightFrame(frame)) return
    const frameKey = rightStageFrameKey(frame)
    const incomingPrimary = rightStageFrameAsResolvedTarget(frame)
    if (!incomingPrimary || isDuplicateOfPrimaryTarget(incomingPrimary, nav.primaryTarget, this.store.getGroupedUi().screens)) return
    if (getRightStageDirtyKeys().includes(frameKey)) { this.notifyDirtyRightFrameBlocked(); return }
    const outgoingKey = state.strip.activeKey !== '' ? state.strip.activeKey : this.tabKeyOf(nav.primaryTarget)
    if (this.tabs.closeGuards.has(outgoingKey)) {
      this.runCloseGuards([outgoingKey], (allowed) => { if (allowed.has(outgoingKey)) this.finalizeSwapWithRightStage(frameKey) })
      return
    }
    const primaryTab = state.strip.tabs.find((t) => t.key === outgoingKey)
    const dirtyConv = nav.primaryTarget.kind === 'conversation' && getComposerDirtySummary().conversationIds.includes(nav.primaryTarget.conversationId)
    if (primaryTab?.dirty === true || dirtyConv) { this.notifyDirtyRightFrameBlocked(); return }
    this.finalizeSwapWithRightStage(frameKey)
  }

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
      reopenLastClosedWorkspaceTab: () => this.reopenClosedTab(),
      moveWorkspaceTabToRightStage: this.moveTabToRightStage,
      swapPrimaryAndRightTarget: this.swapWithRightStage,
    }
  }

  resetOnLogoutStorage(): void {
    this.bootSceneSnapshot = undefined
    this.hydratedFromStorage = this.hydratedConversationsReconciled = this.hydratedPluginsReconciled = this.hydratedProfilesReconciled = false
    this.conversationsLoaded = this.pluginsLoaded = this.sceneDirty = this.lockedAutoCollapsed = false
    this.knownConversationIds.clear()
    this.knownConvIdsBeforeStandby = null
    this.clearCatalogTracking()
  }

  resetOnLogoutState(): void {
    const prev = this.getState()
    const hadState = prev.strip.tabs.length > 0 || prev.strip.activeKey !== '' || prev.recentlyClosed.length > 0 || Object.keys(prev.targetByKey).length > 0
    this.tabs.rightMemory.clear()
    this.tabs.clearPerTabTransient()
    this.sceneDirty = this.lockedAutoCollapsed = false
    if (hadState) this.setWorkspaceTabs(createEmptyWorkspaceTabsState())
  }
}

function hasRelevantPluginDocChange(prev: HelmxZustandState, cur: HelmxZustandState): boolean {
  if (prev.live.pluginDocs === cur.live.pluginDocs) return false
  for (const k of collectScreenItemStatusDocKeys(cur.groupedUi.screens, cur.groupedUi.sidebarItems)) {
    if (Object.hasOwn(prev.live.pluginDocs, k) !== Object.hasOwn(cur.live.pluginDocs, k) || prev.live.pluginDocs[k] !== cur.live.pluginDocs[k]) return true
  }
  return false
}
