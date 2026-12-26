/**
 * Store-owned unified workspace scene & multi-tab controller for HelmxExternalStore.
 * Single owner of `WorkspaceTabsControllerState` and per-tab companion right-stage memory.
 */
import { resolveLocalizedText } from '@helmx/protocol/browser'
import type { ScreenBeforeTabCloseHandler, ScreenTabMetaUpdate } from '@helmx/ui'
import { clearPendingComposerInserts, getComposerDirtySummary, isStandbyDraftDirty, standbyDraftKey, subscribeComposerDirty, subscribeStandbyDrafts } from '../../conversation/conversation-stores.js'
import { createWebTranslator } from '../../i18n/catalog.js'
import { changeMembers, paneObjectKey } from '../../shell/pane-operations.js'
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
  type WorkspaceTabsCatalog,
  type WorkspaceTabsControllerState,
} from '../../shell/workspace-tabs-model.js'
import type { HelmxExternalStore } from '../helmx-store.js'
import {
  activeRightStageFrame,
  annotateRightStageFrame,
  closeRightStageTab,
  closeRightStageTabSet,
  EMPTY_RIGHT_STAGE,
  excludePrimaryTargetFrame,
  isDuplicateOfPrimaryTarget,
  isSameRightStageFrame,
  openRightStageTab,
  pruneRightStageFrames,
  pruneRightStageMemory,
  rekeyRightStageDocFrames,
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
import { newPaneId, normalizeSplitGroup, pruneSplitGroupPanes, type WorkspaceGroup } from '../split-group-model.js'
import { normalizeTabMru } from '../tab-mru.js'
import { conversationEntryHighlight, isInlineRightStageViewport, isSameResolvedTarget, resolveTargetString, type ActiveModal, type FocusedPanel, type ResolvedTarget } from '../types.js'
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
import { shallowEqualObj, type HelmxZustandState } from './zustand-state.js'

export interface PrimaryOpenIntent {
  readonly mode?: 'preview' | 'pinned'
  readonly replaceTarget?: ResolvedTarget
  readonly focus?: boolean
  readonly promotedRightFrameKey?: string
  /** External URL application: `rightFrame` may carry a conversation entry anchor (`?right=c/<id>?entry=<id>`) to highlight. */
  readonly external?: { readonly rightFrame: RightStageFrame | null; readonly activeModal: ActiveModal }
  readonly placement?: RememberedTabRightStage
  readonly rightLocked?: boolean
  readonly suspendedLockedRight?: RememberedTabRightStage
  readonly keepRightStage?: boolean
}

const EMPTY_PLACEMENT: RememberedTabRightStage = { stage: EMPTY_RIGHT_STAGE, collapsed: false, maximized: false }

export const rightStageNavPatch = (p: RememberedTabRightStage): Partial<NavSlice> => ({
  rightStage: p.stage,
  rightCollapsed: p.collapsed,
  rightMaximized: p.maximized,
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

function removedIds<T>(previous: ReadonlySet<T>, current: ReadonlySet<T>): Set<T> {
  const removed = new Set<T>()
  for (const id of previous) if (!current.has(id)) removed.add(id)
  return removed
}

const sameList = <T>(a: readonly T[], b: readonly T[]): boolean => a.length === b.length && a.every((value, i) => value === b[i])

const isThenable = (v: unknown): v is PromiseLike<boolean> =>
  v !== null && typeof v === 'object' && typeof (v as PromiseLike<boolean>).then === 'function'

type CloseOptions = { force?: boolean }
type TabCloseGuard = ScreenBeforeTabCloseHandler & { canCommit?: () => boolean }

class TabSideTables {
  constructor(readonly rightMemory = new Map<string, RememberedTabRightStage>()) {}

  readonly dynamicMeta = new Map<string, ScreenTabMetaUpdate>()
  readonly conversationEditors = { primary: new Map<number, () => boolean>(), split: new Map<number, () => boolean>() }
  readonly closeGuards = { primary: new Map<string, TabCloseGuard>(), split: new Map<string, ScreenBeforeTabCloseHandler>() }
  readonly inFlight = { primary: new Map<string, symbol>(), split: new Map<string, symbol>() }
  readonly preCatalogUnpinnedScreens = new Set<string>()
  readonly bootSceneKeys = new Set<string>()
  readonly sessionNavigatedKeys = new Set<string>()

  rekey(rekeyed: ReadonlyMap<string, string>): void {
    for (const [oldKey, newKey] of rekeyed) {
      if (this.bootSceneKeys.delete(oldKey)) this.bootSceneKeys.add(newKey)
      if (this.sessionNavigatedKeys.delete(oldKey)) this.sessionNavigatedKeys.add(newKey)
      migrateMapKey(this.rightMemory, oldKey, newKey)
      migrateMapKey(this.dynamicMeta, oldKey, newKey)
      migrateMapKey(this.closeGuards.primary, oldKey, newKey)
    }
  }
}

export class StoreWorkspaceTabsController {
  private tabs: TabSideTables
  private knownScreens = new Map<string, { ids: ReadonlySet<string> }>()
  private disposed = false
  private hydratedFromStorage = false
  private hydratedPluginsReconciled = false
  private conversationsLoaded = false
  private pluginsLoaded = false
  private knownConversationIds: Set<number> | undefined
  private knownConvIdsBeforeStandby: Set<number> | null = null
  private knownProfileIds: Set<string> | undefined
  private pendingOpen: { target: ResolvedTarget; intent: Pick<PrimaryOpenIntent, 'mode' | 'replaceTarget'> } | null = null
  private readonly unsubscribes: Array<() => void>
  private reconciling = false
  private rightMemoryChanged = false
  private lockedAutoCollapsed = false
  private suspendedLockedRight: RememberedTabRightStage | undefined

  constructor(
    private readonly store: HelmxExternalStore,
    private bootSceneSnapshot: WorkspaceSceneSnapshot | undefined,
    bootResolution?: BootSceneResolution,
  ) {
    this.suspendedLockedRight = bootResolution?.suspendedLockedRight
    this.tabs = new TabSideTables(bootResolution?.tabRightMemory ?? hydrateTabRightMemoryFromScene(bootSceneSnapshot))
    const pin = () => {
      if (this.live && !this.reconciling) this.setWorkspaceTabs(this.applyAutoPinDirty(this.workspace))
    }
    this.unsubscribes = [subscribeComposerDirty(pin), subscribeStandbyDrafts(pin)]
  }

  private get live() { return !this.disposed && this.store.getAuthenticated() }
  private get state() { return this.store.getStateInternal() }
  private get workspace() { return this.state.workspaceTabs }
  private get screens() { return this.state.groupedUi.screens }

  private setWorkspaceTabs(next: WorkspaceTabsControllerState): void {
    if (next !== this.workspace) this.store.commitInternal({ workspaceTabs: next })
  }

  dispose(): void {
    this.disposed = true
    for (const unsubscribe of this.unsubscribes.splice(0)) unsubscribe()
    // A StrictMode remount can still settle the original home landing.
    this.clearCatalogTracking()
  }

  private tabKeyOf = (target: ResolvedTarget): string => targetToWorkspaceTabKey(target, this.screens)

  setTabDynamicMeta(key: string, meta: ScreenTabMetaUpdate | null, panel: FocusedPanel): void {
    if (!this.live) return
    const current = panel === 'primary' ? this.tabs.dynamicMeta : this.state.rightTabMeta
    const previous = current.get(key)
    if (meta === null ? previous === undefined : previous && shallowEqualObj(previous, meta)) return
    const next = panel === 'primary' ? this.tabs.dynamicMeta : new Map(current)
    if (meta === null) next.delete(key)
    else next.set(key, meta)
    if (panel === 'split') {
      this.store.runInBatch(() => {
        this.store.commitInternal({ rightTabMeta: next })
        if (meta?.dirty === true && this.state.nav.rightStage.previewKey === key) this.store.navActions.pinRightTab(key)
      })
    } else if (!this.reconciling) {
      this.setWorkspaceTabs(applyWorkspaceTabDynamicMeta(this.workspace, key, meta, this.buildCatalog()))
    }
  }

  registerConversationEditor(id: number, panel: FocusedPanel, isDirty: () => boolean): () => void {
    const editors = this.tabs.conversationEditors[panel]
    editors.set(id, isDirty)
    return () => { if (editors.get(id) === isDirty) editors.delete(id) }
  }

  getConversationDraftPanel(id: number): FocusedPanel | undefined {
    const { primary, split } = this.tabs.conversationEditors
    if (primary.get(id)?.()) return 'primary'
    if (split.get(id)?.()) return 'split'
    return undefined
  }

  registerTabCloseGuard(key: string, handler: ScreenBeforeTabCloseHandler | null, panel: FocusedPanel): void {
    const guards = this.tabs.closeGuards[panel]
    if (handler === null) guards.delete(key)
    else if (this.live) guards.set(key, handler)
  }

  isRightTabDirty = (key: string): boolean => this.state.rightTabMeta.get(key)?.dirty === true

  private getRightStageDirtyKeys(): string[] {
    const keys: string[] = []
    for (const [key, meta] of this.state.rightTabMeta) if (meta.dirty === true) keys.push(key)
    return keys
  }

  private liveRightStageEntry = (nav: NavSlice): RememberedTabRightStage | undefined =>
    nav.rightStage.tabs.length > 0 ? rightStagePlacementAfterDroppingFrames(nav, nav.rightStage) : undefined

  private forgetTabRightStage(tabKey: string): void {
    if (this.tabs.rightMemory.delete(tabKey)) this.rightMemoryChanged = true
  }

  private rememberTabRightStage(tabKey: string, entry: RememberedTabRightStage | undefined): void {
    if (!entry) { this.forgetTabRightStage(tabKey); return }
    setRememberedTabRightStage(this.tabs.rightMemory, tabKey, entry.stage, entry.collapsed, entry.maximized, undefined, this.getRightStageDirtyKeys())
    this.rightMemoryChanged = true
  }

  private primaryFrameExclusion() {
    return { screens: this.screens, protectedKeys: this.getRightStageDirtyKeys() }
  }

  private takeRememberedRightStage(tabKey: string, target: ResolvedTarget): RememberedTabRightStage {
    const remembered = this.tabs.rightMemory.get(tabKey)
    this.forgetTabRightStage(tabKey)
    return restoreRememberedRightStage(remembered, target, isInlineRightStageViewport(), this.primaryFrameExclusion()) ?? EMPTY_PLACEMENT
  }

  private pruneRightStages(shouldPruneTabKey: (key: string) => boolean, shouldPruneFrame: (frame: RightStageFrame) => boolean): void {
    if (pruneRightStageMemory(this.tabs.rightMemory, { shouldPruneTabKey, shouldPruneFrame })) this.rightMemoryChanged = true
    const suspended = this.suspendedLockedRight
    if (suspended) {
      const stage = pruneRightStageFrames(suspended.stage, shouldPruneFrame)
      if (stage !== suspended.stage) {
        this.suspendedLockedRight = stage.tabs.length ? { ...suspended, stage } : undefined
        this.rightMemoryChanged = true
      }
    }
    const { nav } = this.state
    const stage = pruneRightStageFrames(nav.rightStage, shouldPruneFrame)
    if (stage !== nav.rightStage) this.store.patchNav(rightStageNavPatch(rightStagePlacementAfterDroppingFrames(nav, stage)))
  }

  pruneConversationFromRightStages = (id: number): void => {
    this.store.runInBatch(() => this.pruneRightStages((key) => key === `c/${id}`, (frame) => rightStageFrameConversationId(frame) === id))
  }

  getRememberedRightFrames(): Pick<HelmxZustandState, 'rememberedRightConversationIds' | 'rememberedRightDrafts'> {
    const drafts: RightStageScreenFrame[] = []
    const ids = new Set<number>()
    const missingDraftKeys = new Set(this.getRightStageDirtyKeys())
    for (const frame of this.state.nav.rightStage.tabs) missingDraftKeys.delete(rightStageFrameKey(frame))
    const stages = [...this.tabs.rightMemory.values(), ...(this.suspendedLockedRight ? [this.suspendedLockedRight] : [])]
    for (const entry of stages) {
      for (const frame of entry.stage.tabs) {
        if (frame.kind === 'conversation') ids.add(frame.conversationId)
        else if (frame.kind === 'screen' && missingDraftKeys.delete(rightStageFrameKey(frame))) drafts.push(frame)
      }
    }
    return { rememberedRightDrafts: drafts, rememberedRightConversationIds: [...ids].sort((a, b) => a - b) }
  }

  syncRememberedRightFrames(previous: HelmxZustandState): void {
    const current = this.state
    if (!this.rightMemoryChanged && current.nav.rightStage === previous.nav.rightStage && current.rightTabMeta === previous.rightTabMeta) return
    const { rememberedRightConversationIds, rememberedRightDrafts } = this.getRememberedRightFrames()
    const patch: Partial<HelmxZustandState> = {}
    if (!sameList(current.rememberedRightConversationIds, rememberedRightConversationIds)) patch.rememberedRightConversationIds = rememberedRightConversationIds
    if (!sameList(current.rememberedRightDrafts, rememberedRightDrafts)) patch.rememberedRightDrafts = rememberedRightDrafts
    if (Object.keys(patch).length > 0) this.store.commitInternal(patch)
  }

  getOpenTargetsByMru = (): ResolvedTarget[] => {
    const state = this.workspace
    const keys = new Set(state.strip.tabs.map((tab) => tab.key))
    return normalizeTabMru(state.strip.mru, keys, keys).map((key) => resolveWorkspaceTabTarget(state, key)).filter((target) => target !== null)
  }

  resolveHomeLandingCandidate = (spaceInput: SpaceTargetInput, inlineDesktop: boolean): HomeLandingSceneCandidate | null =>
    resolveHomeLandingFromScene(this.bootSceneSnapshot, this.buildCatalog(), spaceInput, { inlineDesktop })

  openRightFrame = (stage: RightStageState, frame: RightStageFrame, mode: RightStageTabMode): RightStageState =>
    openRightStageTab(stage, frame, { mode, protectedKeys: this.getRightStageDirtyKeys() })

  /** A second editor for the same document would start from disk, masking the unsaved version. */
  revealRightDraft = (target: ResolvedTarget): boolean => {
    if (target.kind !== 'screen') return false
    const key = rightStageFrameKey(annotateRightStageFrame(target, this.screens))
    if (!this.isRightTabDirty(key)) return false
    const draft = [...this.state.nav.rightStage.tabs, ...this.state.rememberedRightDrafts]
      .find((frame) => frame.kind === 'screen' && rightStageFrameKey(frame) === key)
    if (draft?.kind !== 'screen') return false
    this.store.runInBatch(() => {
      if (this.state.nav.primaryTarget.kind === 'group') {
        const ownerKey = [...this.tabs.rightMemory].find(([, entry]) => entry.stage.tabs.includes(draft))?.[0]
        const owner = ownerKey ? resolveWorkspaceTabTarget(this.workspace, ownerKey) : null
        this.openPrimary(owner ?? { kind: 'profiles' }, {})
      }
      this.store.navActions.openTarget(draft, { split: true, tabMode: 'pinned' })
    })
    this.notifyDirtyRightFrameBlocked()
    return true
  }

  private notifyMissingSplitGroup(groupId: string): void {
    this.store.pushNotice({
      type: 'notification', level: 'warning', body: groupId,
      title: resolveLocalizedText({ en: 'Tab group not found', 'zh-CN': '找不到标签组' }, this.store.getLocale()),
    })
  }

  openPrimary = (target: ResolvedTarget, intent: PrimaryOpenIntent): void => {
    const catalog = this.buildCatalog()
    if (target.kind === 'group' && isWorkspaceTargetPruned(target, catalog)) {
      this.store.pendingHistoryMode = intent.external ? 'replace' : null
      this.notifyMissingSplitGroup(target.groupId)
      return
    }
    this.applyPrimaryOpen(target, intent, catalog, { fresh: true })
  }

  private applyPrimaryOpen(target: ResolvedTarget, intent: PrimaryOpenIntent, catalog: WorkspaceTabsCatalog, opts: { fresh: boolean }): void {
    const nav = this.state.nav
    const prevPrimary = nav.primaryTarget
    const outgoingTabKey = this.tabKeyOf(prevPrimary)
    const incomingTabKey = this.tabKeyOf(target)
    const sameSlot = outgoingTabKey === incomingTabKey
    const primaryChanged = !isSameResolvedTarget(prevPrimary, target)
    // Applying a location (open, tab activate, external URL) re-applies its conversation entry anchors once;
    // `nav.highlightedEntry` then decays on its own (matched -> 5s, missing -> notice) while the hash keeps `?entry=`.
    const highlightedEntry = conversationEntryHighlight(target) ?? conversationEntryHighlight(intent.external?.rightFrame ?? null)
    const state = this.workspace
    const pruned = isWorkspaceTabKeyPruned(incomingTabKey, catalog)

    let replaceTarget = target.kind === 'group' || intent.replaceTarget?.kind === 'group' ? undefined : intent.replaceTarget
    let mode = target.kind === 'group' ? 'pinned' as const : intent.mode
    if (!replaceTarget && primaryChanged && prevPrimary.kind === 'agent' && !prevPrimary.draftScope && target.kind === 'conversation') {
      const matched = this.state.summaryById.get(target.conversationId)
      if (!this.knownConvIdsBeforeStandby?.has(target.conversationId) && (!matched || matched.profileId === prevPrimary.profileId)) {
        replaceTarget = prevPrimary
        mode = 'pinned'
      }
    }
    const replaceTabKey = replaceTarget === undefined ? undefined : this.tabKeyOf(replaceTarget)
    if (target.kind !== 'agent') this.knownConvIdsBeforeStandby = null
    else if (primaryChanged || this.knownConvIdsBeforeStandby === null) {
      this.knownConvIdsBeforeStandby = new Set(this.state.summaryById.keys())
    }

    if (primaryChanged || opts.fresh) {
      const coord = extractScreenCoord(incomingTabKey)
      if ((incomingTabKey.startsWith('agent:') && this.knownProfileIds === undefined) || (coord !== null && !this.knownScreens.has(coord))) {
        this.tabs.sessionNavigatedKeys.add(incomingTabKey)
      }
    }

    let next = state
    if (pruned) {
      if (primaryChanged && (replaceTabKey !== undefined || mode !== undefined)) {
        this.pendingOpen = { target, intent: { mode, replaceTarget } }
      }
    } else {
      this.pendingOpen = null
      if (primaryChanged || state.strip.activeKey === '' || state.strip.activeKey !== incomingTabKey || mode === 'pinned') {
        if (mode === 'pinned') this.tabs.preCatalogUnpinnedScreens.delete(incomingTabKey)
        else if (catalog.groupedUi.screens.length === 0 && target.kind === 'screen' && !state.strip.tabs.some((t) => t.key === incomingTabKey)) {
          this.tabs.preCatalogUnpinnedScreens.add(incomingTabKey)
        }
        next = syncWorkspacePrimaryTarget(state, target, catalog, {
          replaceTabKey, mode,
          dynamicMetaByKey: this.tabs.dynamicMeta,
          dirtyStandbyTabKeys: this.collectDirtyStandbyTabKeys(state, target),
        })
      }
    }

    let replacement: Pick<HelmxZustandState, 'splitGroups' | 'floatingPages'> | undefined
    if (!pruned && replaceTabKey && replaceTabKey !== incomingTabKey && target.kind === 'screen' && replaceTarget?.kind === 'screen' &&
      replaceTarget.pluginId === target.pluginId && replaceTarget.screenId === target.screenId) {
      const newDraft = this.tabs.dynamicMeta.get(incomingTabKey)?.dirty
      if (newDraft || this.isRightTabDirty(rightStageFrameKey(annotateRightStageFrame(target, catalog.groupedUi.screens)))) {
        this.notifyDirtyRightFrameBlocked()
        return
      }
      const { splitGroups, floatingPages } = this.state
      const matches = (frame: RightStageFrame) => frame.kind === 'screen' && this.tabKeyOf(frame) === replaceTabKey
      const updated = { ...splitGroups }
      let edited = false
      for (const group of Object.values(splitGroups)) {
        if (!group.panes.some((p) => matches(p.target))) continue
        const panes = group.panes.map((p) => matches(p.target) ? { ...p, target } : p)
        const normalized = normalizeSplitGroup({ ...group, panes }, catalog.groupedUi.screens)
        if (normalized) { updated[group.id] = normalized; edited = true }
      }
      const movingWindow = floatingPages.find((p) => matches(p.target))
      if (edited || movingWindow) {
        const windows = movingWindow ? floatingPages.flatMap((p) => p === movingWindow ? [{ ...p, target }]
          : p.target.kind === 'screen' && this.tabKeyOf(p.target) === incomingTabKey ? [] : [p]) : floatingPages
        replacement = { splitGroups: updated, floatingPages: windows }
        this.tabs.rekey(new Map([[replaceTabKey, incomingTabKey]]))
        const lastReplacedTab = { fromKey: replaceTabKey, toKey: incomingTabKey, seq: (state.lastReplacedTab?.seq ?? 0) + 1, paneTarget: target }
        if (outgoingTabKey !== replaceTabKey && (movingWindow || prevPrimary.kind === 'group')) {
          const keep = state.strip.tabs.some((tab) => tab.key === replaceTabKey)
            ? activateWorkspaceTab(next, outgoingTabKey, { ...catalog, splitGroups: updated }, this.tabs.dynamicMeta) : state
          this.store.commitInternal({ ...replacement, workspaceTabs: { ...keep, lastReplacedTab } })
          return
        }
        next = { ...next, lastReplacedTab }
      }
    }

    const patch: Partial<NavSlice> = {
      primaryTarget: target,
      restoredRightStage: !!intent.external || !!intent.placement || (sameSlot && nav.restoredRightStage),
    }
    if (intent.focus !== false) patch.focusedPanel = 'primary'
    if (highlightedEntry !== undefined) patch.highlightedEntry = highlightedEntry
    if (intent.external) patch.activeModal = intent.external.activeModal
    else if (primaryChanged) patch.workbenchParams = null

    const resume = prevPrimary.kind === 'group' && this.suspendedLockedRight
    const placement = this.changeOwner(nav, target, intent, outgoingTabKey, incomingTabKey, replaceTabKey, primaryChanged)
    const groupTransition = target.kind === 'group' || !!resume
    if (groupTransition) patch.rightLocked = target.kind !== 'group'
    else if (intent.rightLocked !== undefined) patch.rightLocked = intent.rightLocked
    if (placement) {
      if (nav.focusMode && primaryChanged && !sameSlot && (!nav.rightLocked || groupTransition)) {
        patch.focusModeSnapshot = {
          sidebarCollapsed: nav.focusModeSnapshot?.sidebarCollapsed ?? nav.sidebarCollapsed,
          rightCollapsed: placement.collapsed,
          rightMaximized: placement.maximized,
          focusedPanel: placement.maximized ? 'split' : 'primary',
        }
        Object.assign(patch, rightStageNavPatch({ stage: placement.stage, collapsed: true, maximized: false }))
      } else Object.assign(patch, rightStageNavPatch(placement))
    }
    this.store.runInBatch(() => {
      if (replacement) this.store.commitInternal(replacement)
      this.setWorkspaceTabs(next)
      this.store.patchNav(patch)
    })
  }

  // A group parks the locked stage independently. External locations select a frame
  // within the incoming owner's stage without discarding its other documents.
  private changeOwner(
    nav: NavSlice, target: ResolvedTarget, intent: PrimaryOpenIntent,
    outgoing: string, incoming: string, replace: string | undefined, changed: boolean,
  ): RememberedTabRightStage | null {
    const { rightStage: live, rightLocked: locked } = nav
    const same = outgoing === incoming
    const suspended = nav.primaryTarget.kind === 'group' ? this.suspendedLockedRight : undefined
    if (target.kind === 'group') {
      if (nav.primaryTarget.kind !== 'group') {
        const entry = this.resolvePreFocusRightStageEntry(nav)
        if (locked && entry) {
          this.suspendedLockedRight = this.lockedAutoCollapsed ? { ...entry, collapsed: false } : entry
          this.lockedAutoCollapsed = false
          this.rightMemoryChanged = true
        } else this.rememberTabRightStage(outgoing, entry)
      }
      if (intent.suspendedLockedRight) {
        this.suspendedLockedRight = intent.suspendedLockedRight
        this.rightMemoryChanged = true
      }
      return EMPTY_PLACEMENT
    }
    if (!suspended && (intent.keepRightStage || intent.placement)) return intent.keepRightStage ? null : intent.placement!
    const exclude = (stage: RightStageState) => excludePrimaryTargetFrame(stage, target, this.primaryFrameExclusion())
    if (!suspended && intent.promotedRightFrameKey !== undefined) {
      this.lockedAutoCollapsed = false
      const stage = closeRightStageTab(live, intent.promotedRightFrameKey)
      if (same || locked) return rightStagePlacementAfterDroppingFrames(nav, stage)
      this.rememberTabRightStage(outgoing, stage.tabs.length ? { ...EMPTY_PLACEMENT, stage } : undefined)
      return this.takeRememberedRightStage(incoming, target)
    }
    if (suspended || intent.external) {
      let stage: RightStageState
      let collapsed: boolean
      if (suspended) {
        this.suspendedLockedRight = undefined
        this.rightMemoryChanged = true
        const result = resolveLockedRightStageForTarget(suspended.stage, target, this.screens)
        stage = result.kind === 'switch' ? result.stage : suspended.stage
        collapsed = result.kind === 'all-duplicate' || suspended.collapsed
      } else {
        if (!same && !locked) this.rememberTabRightStage(outgoing, this.resolvePreFocusRightStageEntry(nav))
        stage = locked ? live : exclude(same ? live : this.tabs.rightMemory.get(incoming)?.stage ?? EMPTY_RIGHT_STAGE)
        if (!locked) this.forgetTabRightStage(incoming)
        collapsed = stage.tabs.length > 0
      }
      const raw = intent.external?.rightFrame
      const frame = raw && annotateRightStageFrame(raw, this.screens)
      if (frame && !isDuplicateOfPrimaryTarget(frame, target, this.screens)) {
        stage = this.openRightFrame(stage, frame, stage.previewKey === rightStageFrameKey(frame) ? 'preview' : 'pinned')
        collapsed = false
      }
      this.lockedAutoCollapsed = collapsed && !!suspended && !suspended.collapsed
      return { stage, collapsed, maximized: !collapsed && !!suspended?.maximized && isInlineRightStageViewport() }
    }
    if (locked && live.tabs.length) {
      const result = resolveLockedRightStageForTarget(live, target, this.screens)
      const wasAutomatic = this.lockedAutoCollapsed
      this.lockedAutoCollapsed = result.kind === 'all-duplicate' && (wasAutomatic || !nav.rightCollapsed)
      if (result.kind === 'switch') return rightStagePlacementAfterDroppingFrames(nav, result.stage)
      if (result.kind === 'keep' && !wasAutomatic) return null
      return { stage: live, collapsed: result.kind === 'all-duplicate' || !isInlineRightStageViewport(), maximized: false }
    }
    this.lockedAutoCollapsed = false
    if (same || replace === outgoing) {
      if (same && !changed) return null
      const stage = exclude(live)
      if (same && stage === live) return null
      if (!same) this.forgetTabRightStage(outgoing)
      return rightStagePlacementAfterDroppingFrames(nav, stage)
    }
    this.rememberTabRightStage(outgoing, this.resolvePreFocusRightStageEntry(nav))
    if (replace !== undefined && replace !== incoming && this.tabs.rightMemory.has(replace)) {
      migrateMapKey(this.tabs.rightMemory, replace, incoming)
      this.rightMemoryChanged = true
    }
    return this.takeRememberedRightStage(incoming, target)
  }

  pruneDeletedConversation = (conversationId: number): void => {
    this.store.runInBatch(() => {
      this.store.uiState.evictScope(`conv:${conversationId}`)
      this.knownConversationIds?.delete(conversationId)
      this.pruneConversationFromRightStages(conversationId)
      this.mapGroups((group) => pruneSplitGroupPanes(group, (frame) => rightStageFrameConversationId(frame) === conversationId))
      const cur = this.workspace
      let closedChanged = false
      const nextClosed = cur.recentlyClosed.flatMap((entry) => {
        if (entry.key === `c/${conversationId}`) { closedChanged = true; return [] }
        const pruned = pruneClosedEntryRight(entry, (f) => rightStageFrameConversationId(f) === conversationId)
        if (pruned !== entry) closedChanged = true
        return [pruned]
      })
      if (closedChanged) this.setWorkspaceTabs({ ...cur, recentlyClosed: nextClosed })
    })
  }

  persistSceneAfterBatch(previous: HelmxZustandState): void {
    const state = this.state
    if (this.hydratedFromStorage && state.workspaceTabs !== previous.workspaceTabs && Object.keys(state.splitGroups).length > 0) {
      const owned = new Set([...state.workspaceTabs.strip.tabs, ...state.workspaceTabs.recentlyClosed].map((tab) => tab.key))
      const groups = Object.entries(state.splitGroups)
      const kept = groups.filter(([id]) => owned.has(`group:${id}`))
      if (kept.length !== groups.length) this.store.commitInternal({ splitGroups: Object.fromEntries(kept) })
    }
    const next = this.state
    if (!next.auth.authenticated || next.homeLandingPending) return
    if (previous.splitGroups !== next.splitGroups && this.tabs.rightMemory.size) {
      const owners = new Set(next.workspaceTabs.strip.tabs.map((tab) => tab.key))
      for (const group of Object.values(next.splitGroups)) {
        for (const { target } of group.panes) {
          const page = rightStageFrameAsResolvedTarget(target)
          if (page) owners.add(this.tabKeyOf(page))
        }
      }
      for (const key of this.tabs.rightMemory.keys()) if (!owners.has(key)) this.forgetTabRightStage(key)
    }
    const { nav } = next
    const prev = previous.nav
    const placementChanged = nav.primaryTarget !== prev.primaryTarget || nav.rightStage !== prev.rightStage ||
      nav.rightCollapsed !== prev.rightCollapsed || nav.rightMaximized !== prev.rightMaximized || nav.rightLocked !== prev.rightLocked
    if (!this.rightMemoryChanged && !placementChanged && previous.splitGroups === next.splitGroups && !hasPersistedWorkspaceTabsChanged(previous.workspaceTabs, next.workspaceTabs)) return
    this.rightMemoryChanged = false
    saveWorkspaceScene(this.store.uiState, {
      workspaceTabs: next.workspaceTabs,
      tabRightMemory: this.tabs.rightMemory,
      activePrimaryTarget: nav.primaryTarget,
      activeRightStage: this.liveRightStageEntry(nav),
      rightLocked: nav.rightLocked,
      suspendedLockedRight: this.suspendedLockedRight,
      splitGroups: next.splitGroups,
      screens: next.groupedUi.screens,
    })
  }

  private mapGroups(transform: (group: WorkspaceGroup) => WorkspaceGroup | null): void {
    const groups = this.state.splitGroups
    let next: Record<string, WorkspaceGroup> | undefined
    for (const group of Object.values(groups)) {
      const updated = transform(group)
      if (updated === group) continue
      next ??= { ...groups }
      if (updated) next[group.id] = updated
      else delete next[group.id]
    }
    if (next) this.store.commitInternal({ splitGroups: next })
  }

  private buildCatalog(): WorkspaceTabsCatalog {
    const { live, profilesSlice, auth, prefs, nav, splitGroups, groupedUi, loadErrors, conversationBackground } = this.state
    const conversations = Array.isArray(live.conversations) ? live.conversations : []
    const plugins = Array.isArray(live.plugins) ? live.plugins : []
    this.conversationsLoaded ||= conversations.length > 0 || auth.kernelBootId !== null
    this.pluginsLoaded ||= plugins.length > 0 || auth.kernelBootId !== null
    return {
      conversations, conversationsLoaded: this.conversationsLoaded,
      plugins, pluginsLoaded: this.pluginsLoaded,
      profiles: Array.isArray(profilesSlice.profiles) ? profilesSlice.profiles : [],
      profilesReady: profilesSlice.profilesLoaded && !Object.hasOwn(loadErrors, 'assets:profiles'),
      background: conversationBackground.snapshot.byConversation,
      groupedUi, splitGroups, pluginDocs: live.pluginDocs,
      viewedScreenTargets: collectViewedScreenTargets(nav),
      sidebarViews: prefs.uiPreferences.sidebarViews,
      locale: prefs.locale, t: createWebTranslator(prefs.locale),
    }
  }

  private resolvePreFocusRightStageEntry(nav: NavSlice): RememberedTabRightStage | undefined {
    if (!nav.focusMode || !nav.focusModeSnapshot) return this.liveRightStageEntry(nav)
    return nav.rightStage.tabs.length === 0 ? undefined : { stage: nav.rightStage, collapsed: nav.focusModeSnapshot.rightCollapsed, maximized: nav.focusModeSnapshot.rightMaximized }
  }

  private snapshotRightByKey(): Map<string, RememberedTabRightStage> {
    const nav = this.state.nav
    const map = new Map(this.tabs.rightMemory)
    const activeKey = this.tabKeyOf(nav.primaryTarget)
    const eff = this.resolvePreFocusRightStageEntry(nav)
    if (eff) map.set(activeKey, eff)
    else map.delete(activeKey)
    return map
  }

  private collectDirtyStandbyTabKeys(state: WorkspaceTabsControllerState, extraTarget?: ResolvedTarget): ReadonlySet<string> {
    const dirty = new Set<string>()
    const check = (t: ResolvedTarget | null | undefined): void => {
      if (t?.kind === 'agent' && isStandbyDraftDirty(standbyDraftKey({ panel: 'primary', ...t }))) {
        dirty.add(this.tabKeyOf(t))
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
    for (const key of dirtyKeys) next = pinWorkspaceTab(next, key)
    return next
  }

  private buildSoftPruneContext(catalog: WorkspaceTabsCatalog, dirtyKeys: ReadonlySet<string>) {
    const authoritativeScreenItems = collectAuthoritativeScreenItemIds(this.screens, catalog.pluginDocs)
    const hydratedScreenCoords = new Set<string>()
    const removedScreenItemIds = new Map<string, Set<string>>()
    for (const [coord, info] of authoritativeScreenItems) {
      const previous = this.knownScreens.get(coord)
      if (!previous) hydratedScreenCoords.add(coord)
      else {
        const removed = removedIds(previous.ids, info.ids)
        if (removed.size) removedScreenItemIds.set(coord, removed)
      }
    }
    this.knownScreens = authoritativeScreenItems
    const hydratedProfiles = !!catalog.profilesReady && !this.knownProfileIds
    const profiles = catalog.profilesReady ? new Set(catalog.profiles.map((p) => p.id)) : undefined
    const deletedProfileIds = profiles && this.knownProfileIds ? removedIds(this.knownProfileIds, profiles) : new Set<string>()
    if (profiles) this.knownProfileIds = profiles

    // Navigation before hydration protects this pass only.
    const protectedHydrationKeys = new Set(this.tabs.sessionNavigatedKeys)
    for (const key of protectedHydrationKeys) {
      if (key.startsWith('agent:') ? hydratedProfiles : hydratedScreenCoords.has(extractScreenCoord(key) ?? '')) {
        this.tabs.sessionNavigatedKeys.delete(key)
      }
    }
    return {
      authoritativeScreenItems, hydratedScreenCoords, removedScreenItemIds,
      hydratedProfiles, deletedProfileIds, dirtyKeys, protectedHydrationKeys,
    }
  }

  buildSpaceTargetInput(catalog?: WorkspaceTabsCatalog): SpaceTargetInput {
    const { profilesSlice, live, groupedUi, prefs } = this.state
    return {
      conversations: catalog?.conversations ?? live.conversations,
      plugins: catalog?.plugins ?? live.plugins,
      profiles: catalog?.profiles ?? profilesSlice.profiles,
      assetsLoaded: profilesSlice.profilesLoaded || profilesSlice.assetsLoaded,
      grouped: groupedUi,
      sidebarViews: prefs.uiPreferences.sidebarViews,
    }
  }

  private resolveStandbyTarget(primary: ResolvedTarget, catalog: WorkspaceTabsCatalog): ResolvedTarget | null {
    const profileId = resolvePrimaryNewTopicProfileId({ primaryTarget: primary, ...catalog })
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

  private reconcileSceneCatalog(
    catalog: WorkspaceTabsCatalog, conversationsChanged: boolean, pluginsChanged: boolean,
    soft: ReturnType<StoreWorkspaceTabsController['buildSoftPruneContext']>,
  ): void {
    const first = catalog.conversationsLoaded && !this.knownConversationIds
    const checkConvs = first || (catalog.conversationsLoaded && conversationsChanged)
    const checkPlugins = catalog.pluginsLoaded && (!this.hydratedPluginsReconciled || pluginsChanged)
    const checkSoft = soft.hydratedProfiles || soft.deletedProfileIds.size || soft.hydratedScreenCoords.size || soft.removedScreenItemIds.size
    if (!checkConvs && !checkPlugins && !checkSoft) return
    if (checkPlugins) this.hydratedPluginsReconciled = true
    let deleted = new Set<number>()
    if (checkConvs) {
      const ids = new Set(catalog.conversations.map((c) => c.id))
      if (this.knownConversationIds) deleted = removedIds(this.knownConversationIds, ids)
      for (const id of deleted) {
        clearPendingComposerInserts(id)
        this.store.uiState.evictScope(`conv:${id}`)
      }
      this.knownConversationIds = ids
    }
    const prune = (frame: RightStageFrame): boolean => {
      if (checkPlugins && isPluginRightStageFramePruned(frame, catalog)) return true
      if (checkSoft && isRightStageFrameSoftPruned(frame, catalog, soft)) return true
      if (first) return isRightStageFramePruned(frame, catalog)
      const id = rightStageFrameConversationId(frame)
      return id !== undefined && deleted.has(id)
    }
    this.pruneRightStages((key) => {
      if (key.startsWith('c/')) return first ? isWorkspaceTabKeyPruned(key, catalog) : deleted.has(Number(key.slice(2)))
      return (checkPlugins && isWorkspaceTabKeyPruned(key, catalog)) || (!!checkSoft && isWorkspaceTabKeySoftPruned(key, catalog, soft))
    }, prune)
    this.mapGroups((group) => pruneSplitGroupPanes(group, prune))
    const { floatingPages } = this.state
    const kept = floatingPages.filter((page) => !prune(page.target))
    if (kept.length !== floatingPages.length) this.store.commitInternal({ floatingPages: kept })
    catalog.splitGroups = this.state.splitGroups
  }

  reconcileFromStates(prev: HelmxZustandState, current: HelmxZustandState): void {
    if (this.reconciling) return
    const conversationsChanged = prev.live.conversations !== current.live.conversations
    const pluginsChanged = prev.live.plugins !== current.live.plugins || prev.groupedUi !== current.groupedUi || prev.auth !== current.auth
    const rightStageChanged = prev.nav.rightStage !== current.nav.rightStage || prev.nav.rightCollapsed !== current.nav.rightCollapsed
    const rightMaximizedChanged = prev.nav.rightMaximized !== current.nav.rightMaximized
    const rightLockedChanged = prev.nav.rightLocked !== current.nav.rightLocked

    if (rightLockedChanged && !current.nav.rightLocked) {
      this.lockedAutoCollapsed = false
      this.forgetTabRightStage(this.tabKeyOf(current.nav.primaryTarget))
    } else if (this.lockedAutoCollapsed && isSameResolvedTarget(prev.nav.primaryTarget, current.nav.primaryTarget) && rightStageChanged) {
      this.lockedAutoCollapsed = false
    }

    const uiPrefsChanged = prev.prefs.uiPreferences !== current.prefs.uiPreferences
    const domainChanged =
      prev.splitGroups !== current.splitGroups || prev.nav.primaryTarget !== current.nav.primaryTarget || prev.homeLandingPending !== current.homeLandingPending ||
      conversationsChanged || prev.conversationBackground !== current.conversationBackground ||
      pluginsChanged || uiPrefsChanged ||
      prev.profilesSlice !== current.profilesSlice || prev.loadErrors['assets:profiles'] !== current.loadErrors['assets:profiles'] ||
      prev.prefs.locale !== current.prefs.locale || prev.prefs.localePreference !== current.prefs.localePreference ||
      rightStageChanged || rightMaximizedChanged || rightLockedChanged

    if (!domainChanged && !hasRelevantPluginDocChange(prev, current)) return
    if (!this.store.getAuthenticated()) { this.pendingOpen = null; return }

    this.reconciling = true
    let missingStatusDocs: Array<{ pluginId: string; doc: string }> = []
    let autoClosedNoticeTitle: string | null = null
    try {
      const catalog = this.buildCatalog()
      let next = this.workspace
      const screensChanged = prev.groupedUi.screens !== current.groupedUi.screens || !this.hydratedFromStorage
      const { screens } = catalog.groupedUi
      if (screens.length && (screensChanged || rightStageChanged)) {
        const rekey = (entry: RememberedTabRightStage) => {
          const { stage } = rekeyRightStageDocFrames(entry.stage, screens)
          if (stage === entry.stage) return entry
          this.rightMemoryChanged = true
          return { ...entry, stage }
        }
        const live = this.state.nav.rightStage
        const { stage } = rekeyRightStageDocFrames(live, screens)
        if (stage !== live) this.store.patchNav({ rightStage: stage })
        for (const [key, entry] of this.tabs.rightMemory) this.tabs.rightMemory.set(key, rekey(entry))
        if (screensChanged) {
          this.mapGroups((group) => {
            if (!group.panes.some(({ target }) => target.kind === 'screen')) return group
            const next = normalizeSplitGroup(group, screens)
            if (!next || next.panes.length !== group.panes.length) return next
            return group.panes.every(({ id, target }, i) => id === next.panes[i]!.id && isSameRightStageFrame(target, next.panes[i]!.target)) ? group : next
          })
          catalog.splitGroups = this.state.splitGroups
          if (this.suspendedLockedRight) this.suspendedLockedRight = rekey(this.suspendedLockedRight)
        }
      }

      if (!this.hydratedFromStorage) {
        this.hydratedFromStorage = true
        const loaded = hydrateWorkspaceTabsFromScene(this.bootSceneSnapshot, catalog)
        for (const t of loaded.strip.tabs) this.tabs.bootSceneKeys.add(t.key)
        if (loaded.strip.tabs.length > 0 || loaded.recentlyClosed.length > 0) next = loaded
      }

      if (screensChanged) {
        const preRekey = rekeyPreCatalogScreenTabs(next, catalog.groupedUi.screens)
        if (preRekey.rekeyed.size > 0) { next = preRekey.state; this.tabs.rekey(preRekey.rekeyed); this.rightMemoryChanged = true }
      }

      if (catalog.groupedUi.screens.length > 0 && this.tabs.preCatalogUnpinnedScreens.size > 0) {
        next = demotePreCatalogAutoReplaceableScreenTabs(next, this.tabs.preCatalogUnpinnedScreens, catalog.groupedUi.screens, catalog.groupedUi.sidebarItems, catalog.sidebarViews)
        this.tabs.preCatalogUnpinnedScreens.clear()
      }

      if (uiPrefsChanged && catalog.groupedUi.screens.length > 0) {
        next = promotePinnedQuickEntryPreviewTabs(next, catalog.groupedUi.screens, catalog.groupedUi.sidebarItems, catalog.sidebarViews)
      }

      this.setWorkspaceTabs(next)

      const landing = this.store.getHomeLandingPending()
      if (landing) this.pendingOpen = null
      const primaryTarget = this.state.nav.primaryTarget
      const primaryKey = targetToWorkspaceTabKey(primaryTarget, catalog.groupedUi.screens)
      const primaryPruned = isWorkspaceTabKeyPruned(primaryKey, catalog)
      const primaryChangedInBatch = !isSameResolvedTarget(prev.nav.primaryTarget, current.nav.primaryTarget)

      if (this.pendingOpen && this.tabKeyOf(this.pendingOpen.target) !== primaryKey) this.pendingOpen = null
      if (!landing && !primaryPruned && (this.pendingOpen || next.strip.activeKey !== primaryKey)) {
        const pending = this.pendingOpen
        this.applyPrimaryOpen(primaryTarget, { ...pending?.intent, focus: false }, catalog, { fresh: !pending && !this.tabs.bootSceneKeys.has(primaryKey) })
        next = this.workspace
      }

      const prePrunePrimaryTab = next.strip.tabs.find((t) => t.key === primaryKey)
      const prevHadPrimary = prePrunePrimaryTab !== undefined
      const isUnseenInitialConvDeepLink = this.knownConversationIds === undefined && primaryTarget.kind === 'conversation'

      const softPrune = this.buildSoftPruneContext(catalog, this.collectDirtyStandbyTabKeys(next, landing ? undefined : primaryTarget))
      const primarySoftPruned =
        !landing && prevHadPrimary && !primaryPruned &&
        isWorkspaceTabKeySoftPruned(primaryKey, catalog, softPrune, { isTabDirty: prePrunePrimaryTab.dirty === true })

      this.reconcileSceneCatalog(catalog, conversationsChanged, pluginsChanged, softPrune)
      next = this.applyAutoPinDirty(reconcileWorkspaceTabsCatalog(next, catalog, this.tabs.dynamicMeta, softPrune))
      this.setWorkspaceTabs(next)

      if (landing) return
      const extraDocKeys = next.recentlyClosed.map((entry) => entry.key)
      const addScreen = (frame: RightStageFrame) => {
        if (frame.kind === 'screen') extraDocKeys.push(this.tabKeyOf(frame))
      }
      for (const page of this.state.floatingPages) addScreen(page.target)
      for (const group of Object.values(catalog.splitGroups ?? {})) for (const pane of group.panes) addScreen(pane.target)
      for (const frame of this.state.nav.rightStage.tabs) addScreen(frame)
      missingStatusDocs = collectMissingWorkspaceTabStatusDocs(next.strip.tabs, catalog.groupedUi.screens, catalog.pluginDocs, catalog.groupedUi.sidebarItems, extraDocKeys)

      if (next.strip.tabs.some((tab) => tab.key === primaryKey)) return
      const missingGroup = primaryTarget.kind === 'group'
      if (!missingGroup && !primarySoftPruned && (primaryChangedInBatch || !prevHadPrimary || isUnseenInitialConvDeepLink)) return
      const neighbor = resolveWorkspaceTabTarget(next, next.strip.activeKey)
      const fallback = missingGroup || !next.strip.activeKey
        ? neighbor ?? this.resolveSolePrunedTabFallback(primaryTarget, catalog) ?? (missingGroup ? { kind: 'profiles' as const } : null)
        : neighbor && !isSameResolvedTarget(neighbor, primaryTarget) ? neighbor : null
      if (primarySoftPruned) autoClosedNoticeTitle = catalog.t('shell.tabs.autoClosedMissing', { label: prePrunePrimaryTab.label || primaryKey })
      if (fallback) this.store.navActions.openTarget(fallback, { history: 'replace', focus: false })
      if (missingGroup && !prevHadPrimary) this.notifyMissingSplitGroup(primaryTarget.groupId)
    } finally {
      this.reconciling = false
      if (autoClosedNoticeTitle !== null) this.store.pushNotice({ type: 'notification', level: 'info', title: autoClosedNoticeTitle })
      for (const ref of missingStatusDocs) void this.store.requestActions.ensurePluginDoc(ref.pluginId, ref.doc)
    }
  }

  private commitAfterClose(prevActiveKey: string, next: WorkspaceTabsControllerState, catalog: WorkspaceTabsCatalog): void {
    const { primaryTarget } = this.state.nav
    const { activeKey, tabs } = next.strip
    const target = tabs.length
      ? activeKey && activeKey !== prevActiveKey && resolveWorkspaceTabTarget(next, activeKey)
      : this.resolveStandbyTarget(primaryTarget, catalog) ?? defaultSpaceTarget('conversations', this.buildSpaceTargetInput(catalog)) ??
        (primaryTarget.kind === 'group' ? { kind: 'profiles' as const } : null)
    if (target && !isSameResolvedTarget(target, primaryTarget)) {
      this.setWorkspaceTabs(next)
      this.store.navActions.openTarget(target, { history: 'replace' })
    } else if (tabs.length) this.setWorkspaceTabs(next)
    else this.setWorkspaceTabs(seedSinglePreviewWorkspaceTab(primaryTarget, catalog, {
      fixed: true, recentlyClosed: next.recentlyClosed, dynamicMetaByKey: this.tabs.dynamicMeta,
    }))
  }

  private checkCloseGuard(panel: FocusedPanel, key: string): boolean | Promise<boolean> | undefined {
    const pending = this.tabs.inFlight[panel]
    if (pending.has(key)) return undefined
    try {
      const guard = this.tabs.closeGuards[panel].get(key)
      const result = guard === undefined ? true : guard()
      if (!isThenable(result)) return result === true
      const token = Symbol(key)
      pending.set(key, token)
      return Promise.resolve(result).then((ok) => ok === true, () => false).finally(() => {
        if (pending.get(key) === token) pending.delete(key)
      })
    } catch {
      return false
    }
  }

  private runCloseGuards(
    keys: readonly string[],
    onSettled: (allowed: ReadonlySet<string>, vetoed: readonly string[]) => void,
    onAsyncError?: () => void,
  ): void {
    const allowed = new Set<string>()
    const session = this.tabs
    const vetoed: string[] = []
    const collect = (key: string, ok: boolean): void => { if (ok) allowed.add(key); else vetoed.push(key) }
    const pending: Array<Promise<{ key: string; ok: boolean }>> = []
    for (const key of keys) {
      const result = this.checkCloseGuard('primary', key)
      if (typeof result === 'boolean') collect(key, result)
      else if (result !== undefined) pending.push(result.then((ok) => ({ key, ok })))
    }
    if (!pending.length) { onSettled(allowed, vetoed); return }
    void Promise.all(pending).then((results) => {
      if (session !== this.tabs || !this.live) return
      for (const { key, ok } of results) collect(key, ok)
      onSettled(allowed, vetoed)
    }).catch(() => onAsyncError?.())
  }

  private finalizeGuardedClose(allowedKeys: ReadonlySet<string>, vetoedKeys: ReadonlyArray<string>, fallbackActiveKey?: string): void {
    if (!this.live) return
    this.store.runInBatch(() => {
      if (allowedKeys.size > 0) {
        const cur = this.workspace
        const catalog = this.buildCatalog()
        const next = closeWorkspaceTabSet(cur, allowedKeys, catalog, this.snapshotRightByKey(), this.tabs.dynamicMeta, fallbackActiveKey)
        if (next !== cur) this.commitAfterClose(cur.strip.activeKey, next, catalog)
        for (const k of allowedKeys) this.forgetTabRightStage(k)
      }
      const after = this.workspace
      const firstVetoed = vetoedKeys.find((k) => after.strip.tabs.some((t) => t.key === k))
      if (firstVetoed !== undefined && after.strip.activeKey !== firstVetoed) this.activateTab(firstVetoed)
    })
  }

  private revealCompanionDraft(owners: readonly string[]): boolean {
    if (!this.state.rightTabMeta.size) return false
    const stages = this.snapshotRightByKey()
    for (const owner of owners) {
      const draft = stages.get(owner)?.stage.tabs.find((f) => f.kind === 'screen' && this.isRightTabDirty(rightStageFrameKey(f)))
      if (!draft) continue
      if (owner !== this.workspace.strip.activeKey) this.activateTab(owner)
      this.store.navActions.activateRightTab(rightStageFrameKey(draft))
      this.notifyDirtyRightFrameBlocked()
      return true
    }
    return false
  }

  closeRelative(panel: FocusedPanel, pivot: string, side: 'others' | 'right', opts?: CloseOptions): void {
    const keys = panel === 'primary' ? this.workspace.strip.tabs.map((tab) => tab.key) : this.state.nav.rightStage.tabs.map(rightStageFrameKey)
    const index = keys.indexOf(pivot)
    if (index < 0) return
    const targets = side === 'right' ? keys.slice(index + 1) : keys.filter((key) => key !== pivot)
    this.close(panel, targets, { ...opts, fallbackActiveKey: pivot })
  }

  // Independent primary editors can answer concurrently. Groups can share an editor,
  // and the split stage can only present one confirmation at a time.
  close(panel: FocusedPanel, keys: readonly string[], { force, fallbackActiveKey }: CloseOptions & { fallbackActiveKey?: string } = {}): void {
    if (!keys.length) return
    if (panel === 'primary') {
      const closable = new Set(this.workspace.strip.tabs.filter((tab) => !tab.fixed).map((tab) => tab.key))
      keys = keys.filter((key) => closable.has(key))
      if (!keys.length) return
      if (force === true) return this.finalizeGuardedClose(new Set(keys), [], fallbackActiveKey)
      if (this.revealCompanionDraft(keys)) return
      if (!keys.some((key) => key.startsWith('group:'))) {
        return this.runCloseGuards(keys, (allowed, vetoed) => this.finalizeGuardedClose(allowed, vetoed, fallbackActiveKey))
      }
    }
    if (force === true) return this.removeRightTabs(keys, fallbackActiveKey)
    void this.closeInOrder(panel, keys, fallbackActiveKey)
  }

  private removeRightTabs(keys: readonly string[], fallback?: string): void {
    const current = this.state.nav.rightStage
    const next = closeRightStageTabSet(current, new Set(keys), fallback)
    if (next !== current) this.store.patchNav({ rightStage: next })
  }

  private async closeInOrder(panel: FocusedPanel, keys: readonly string[], fallback?: string): Promise<void> {
    const primary = panel === 'primary'
    const session = this.tabs
    const guards: ReadonlyMap<string, TabCloseGuard> = session.closeGuards[panel]
    const frames = new Map(primary ? [] : this.state.nav.rightStage.tabs.map((frame) => [rightStageFrameKey(frame), frame] as const))
    const stillOpen = (key: string) => primary ? this.workspace.strip.tabs.some((tab) => tab.key === key)
      : this.state.nav.rightStage.tabs.includes(frames.get(key)!)
    const requested = new Map(keys.map((key) => [key, guards.get(key)]))
    const allowed = new Set<string>()
    let vetoed: string | undefined
    for (const [key, guard] of requested) {
      if (!this.live || session !== this.tabs) return
      if (!stillOpen(key)) continue
      if (primary && guards.get(key) !== guard) return
      const result = this.checkCloseGuard(panel, key)
      if (result === undefined) break
      const ok = typeof result === 'boolean' ? result : await result
      if (session !== this.tabs || !this.live) return
      if (primary) {
        // Commit one group before checking the next editor's surviving owners.
        if (guards.get(key) !== guard) return
        if (!ok || guard?.canCommit?.() === false) return this.activateTab(key)
        this.finalizeGuardedClose(new Set([key]), [], fallback)
      } else if (ok) allowed.add(key)
      else { vetoed = key; break }
    }
    if (primary || !this.live) return
    this.store.runInBatch(() => {
      // A replacement can reuse the key, but never the original frame identity.
      this.removeRightTabs([...allowed].filter(stillOpen), fallback)
      if (!vetoed || !stillOpen(vetoed)) return
      const after = this.state.nav
      if (after.rightStage.activeKey !== vetoed) this.store.navActions.activateRightTab(vetoed)
      if (!after.rightOpen) this.store.navActions.expandRightStage()
    })
  }

  notifyDirtyRightFrameBlocked = (): void => {
    const t = createWebTranslator(this.store.getLocale())
    this.store.pushNotice({ type: 'notification', level: 'warning', title: t('shell.split.swapBlockedDirtyTitle'), body: t('shell.split.swapBlockedDirtyBody') })
  }

  activateTab = (key: string): void => {
    this.store.runInBatch(() => {
      const next = activateWorkspaceTab(this.workspace, key, this.buildCatalog(), this.tabs.dynamicMeta)
      const target = resolveWorkspaceTabTarget(next, key)
      if (target && this.revealRightDraft(target)) return
      this.setWorkspaceTabs(next)
      if (target && !isSameResolvedTarget(target, this.state.nav.primaryTarget)) this.store.navActions.openTarget(target, { history: 'push' })
    })
  }

  pinTab = (key: string): void => { this.tabs.preCatalogUnpinnedScreens.delete(key); this.setWorkspaceTabs(pinWorkspaceTab(this.workspace, key)) }
  reorderTab = (fromKey: string, toIndex: number): void => this.setWorkspaceTabs(reorderWorkspaceTab(this.workspace, fromKey, toIndex))
  closeTab = (key: string, opts?: { force?: boolean }): void => this.close('primary', [key], opts)
  closeTarget = (target: string | ResolvedTarget, opts?: { force?: boolean }): void => {
    const resolved = typeof target === 'string' ? resolveTargetString(target, [...this.store.getConversations()]) : target
    if (!resolved) return
    this.closeTab(this.tabKeyOf(resolved), opts)
    const rightFrameKeys = this.state.nav.rightStage.tabs
      .filter((frame) => isDuplicateOfPrimaryTarget(frame, resolved, this.screens))
      .map(rightStageFrameKey)
    // Split frames go through the same close guards as `×` unless the caller forces it.
    this.close('split', rightFrameKeys, opts)
  }
  closeAllTabs = (opts?: CloseOptions): void => this.close('primary', this.workspace.strip.tabs.map((tab) => tab.key), opts)
  closeGroupTabs = (groupId: string, opts?: CloseOptions): void => {
    const catalog = this.buildCatalog()
    const members = this.workspace.strip.tabs.filter((tab) => !tab.fixed && resolveWorkspaceTabGroup(tab.key, catalog).id === groupId)
    this.close('primary', members.map((tab) => tab.key), opts)
  }

  reopenClosedTab = (key?: string): void => {
    this.store.runInBatch(() => {
      const { state: next, reopened } = reopenClosedWorkspaceTab(this.workspace, this.buildCatalog(), key, this.tabs.dynamicMeta)
      if (!reopened) return
      if (reopened.right && reopened.right.stage.tabs.length > 0) this.rememberTabRightStage(reopened.key, reopened.right)
      this.setWorkspaceTabs(next)
      if (!isSameResolvedTarget(reopened.target, this.state.nav.primaryTarget)) this.store.navActions.openTarget(reopened.target, { history: 'push', tabMode: 'pinned' })
      else this.pinTab(reopened.key)
    })
  }

  private finalizeMoveTabToRightStage(targetKey: string): void {
    if (!this.live) return
    const state = this.workspace
    if (!state.strip.tabs.some((t) => t.key === targetKey)) return
    const nav = this.state.nav
    const isActive = targetKey === state.strip.activeKey
    if (isActive && state.strip.tabs.length <= 1) return
    const moved = isActive ? nav.primaryTarget : resolveWorkspaceTabTarget(state, targetKey)
    if (!moved || moved.kind === 'group' || nav.primaryTarget.kind === 'group' || (!isActive && isDuplicateOfPrimaryTarget(moved, nav.primaryTarget, this.screens))) return
    const nextTabs = detachWorkspaceTab(state, targetKey, this.buildCatalog(), this.tabs.dynamicMeta)
    let fallback: ResolvedTarget | null = null
    if (isActive) {
      if (nextTabs === state || nextTabs.strip.tabs.length === 0 || nextTabs.strip.activeKey === '') return
      fallback = resolveWorkspaceTabTarget(nextTabs, nextTabs.strip.activeKey)
      if (!fallback || fallback.kind === 'group' || isSameResolvedTarget(fallback, moved)) return
    }
    this.store.runInBatch(() => {
      this.forgetTabRightStage(targetKey)
      let baseStage = nav.rightStage
      if (fallback) {
        this.lockedAutoCollapsed = false
        if (!nav.rightLocked) baseStage = this.takeRememberedRightStage(nextTabs.strip.activeKey, fallback).stage
      }
      this.setWorkspaceTabs(nextTabs)
      const movedFrame = annotateRightStageFrame(moved, this.screens)
      this.store.patchNav({
        ...(fallback ? { primaryTarget: fallback, workbenchParams: null } : {}),
        rightStage: this.openRightFrame(baseStage, movedFrame, 'pinned'),
        rightCollapsed: false,
        rightMaximized: false,
        focusedPanel: 'split',
      })
    })
  }

  moveTabToRightStage = (key?: string): void => {
    const state = this.workspace
    const targetKey = key ?? state.strip.activeKey
    const tab = state.strip.tabs.find((t) => t.key === targetKey)
    if (!tab || tab.fixed === true || targetKey.startsWith('group:') || this.state.nav.primaryTarget.kind === 'group') return
    const isActive = targetKey === state.strip.activeKey
    if (isActive && state.strip.tabs.length <= 1) return
    const activateIfBg = (): void => { if (!isActive && this.workspace.strip.tabs.some((t) => t.key === targetKey)) this.activateTab(targetKey) }
    this.runCloseGuards([targetKey], (allowed, vetoed) => {
      if (allowed.has(targetKey)) this.finalizeMoveTabToRightStage(targetKey)
      else if (vetoed.length > 0) activateIfBg()
    }, activateIfBg)
  }

  // Resolve again after an async guard: either side can have navigated while it ran.
  private swapTargets(nav: NavSlice, key?: string) {
    const frame = key === undefined ? activeRightStageFrame(nav.rightStage) : nav.rightStage.tabs.find((tab) => rightStageFrameKey(tab) === key)
    const incomingPrimary = frame && rightStageFrameAsResolvedTarget(frame)
    if (!frame || !incomingPrimary || isDuplicateOfPrimaryTarget(incomingPrimary, nav.primaryTarget, this.screens)) return
    return { frameKey: rightStageFrameKey(frame), incomingPrimary }
  }

  private finalizeSwapWithRightStage(frameKey: string): void {
    if (!this.live) return
    const state = this.workspace
    const nav = this.state.nav
    const outgoingPrimary = nav.primaryTarget
    const incomingPrimary = this.swapTargets(nav, frameKey)?.incomingPrimary
    if (!incomingPrimary || outgoingPrimary.kind === 'group') return
    const outgoingKey = state.strip.activeKey !== '' ? state.strip.activeKey : this.tabKeyOf(outgoingPrimary)
    const nextTabs = replaceWorkspaceTab(state, outgoingKey, incomingPrimary, this.buildCatalog(), {
      mode: 'pinned', dynamicMetaByKey: this.tabs.dynamicMeta, dirtyStandbyTabKeys: this.collectDirtyStandbyTabKeys(state),
    })
    const nextRightStage = replaceRightStageTab(
      nav.rightStage, frameKey,
      annotateRightStageFrame(outgoingPrimary, this.screens),
      { mode: 'pinned' },
    )
    const incomingKey = this.tabKeyOf(incomingPrimary)
    this.store.runInBatch(() => {
      if (outgoingKey !== incomingKey) this.forgetTabRightStage(outgoingKey)
      this.forgetTabRightStage(incomingKey)
      this.lockedAutoCollapsed = false
      this.setWorkspaceTabs(nextTabs)
      this.store.patchNav({
        primaryTarget: incomingPrimary, rightStage: nextRightStage, rightCollapsed: false, rightMaximized: false,
        focusedPanel: 'primary', workbenchParams: null,
        ...(nav.focusMode ? { focusMode: false, focusModeSnapshot: null } : {}),
      })
    })
  }

  swapWithRightStage = (key?: string): void => {
    const state = this.workspace
    const nav = this.state.nav
    if (!nav.rightOpen) return
    const targets = this.swapTargets(nav, key)
    if (!targets) return
    const { frameKey } = targets
    if (this.isRightTabDirty(frameKey)) { this.notifyDirtyRightFrameBlocked(); return }
    const outgoingKey = state.strip.activeKey !== '' ? state.strip.activeKey : this.tabKeyOf(nav.primaryTarget)
    if (this.tabs.closeGuards.primary.has(outgoingKey)) {
      this.runCloseGuards([outgoingKey], (allowed) => { if (allowed.has(outgoingKey)) this.finalizeSwapWithRightStage(frameKey) })
      return
    }
    const primaryTab = state.strip.tabs.find((t) => t.key === outgoingKey)
    const dirtyConv = nav.primaryTarget.kind === 'conversation' && getComposerDirtySummary().conversationIds.includes(nav.primaryTarget.conversationId)
    if (primaryTab?.dirty === true || dirtyConv) { this.notifyDirtyRightFrameBlocked(); return }
    this.finalizeSwapWithRightStage(frameKey)
  }

  private normalizeSplitGroup(group: WorkspaceGroup): WorkspaceGroup | null {
    const catalog = this.buildCatalog()
    const normalized = normalizeSplitGroup(group, catalog.groupedUi.screens)
    return normalized ? pruneSplitGroupPanes(normalized, (frame) => isRightStageFramePruned(frame, catalog)) : null
  }

  private newGroup(targets: readonly RightStageFrame[], mode: WorkspaceGroup['mode'], title?: string): WorkspaceGroup {
    const id = newPaneId()
    return {
      id,
      mode,
      title: title?.trim() || resolveLocalizedText({ en: 'Tab group', 'zh-CN': '标签组' }, this.store.getLocale()),
      panes: targets.map((target, index) => ({ id: `${id}-${index + 1}`, target })),
      layout: 'auto',
      focusedId: `${id}-1`,
    }
  }

  createSplitGroup = (targets: readonly RightStageFrame[], title?: string): void => {
    if (!this.live) return
    const group = this.normalizeSplitGroup(this.newGroup(targets, 'tiled', title))
    if (group) this.installGroup(group)
  }

  private openGroup(id: string) {
    const key = `group:${id}`
    if (!this.live || this.tabs.inFlight.primary.has(key) || !this.workspace.strip.tabs.some((tab) => tab.key === key)) return
    return this.state.splitGroups[id]
  }

  private putGroup(group: WorkspaceGroup): void {
    this.store.commitInternal({ splitGroups: { ...this.state.splitGroups, [group.id]: group } })
  }

  // Transfer ownership without invoking close handlers or recording a close.
  private detach(keys: string | ReadonlySet<string>): void {
    this.setWorkspaceTabs(detachWorkspaceTab(this.workspace, keys, this.buildCatalog(), this.tabs.dynamicMeta))
  }

  private installGroup(group: WorkspaceGroup, source?: { tabs: ReadonlySet<string>; index?: number } | { group: WorkspaceGroup; remaining: WorkspaceGroup | null }): void {
    const { activeKey } = this.workspace.strip
    const transfer = source && 'group' in source
    // Workbench drafts live in the mounted panel, unlike retained screen editors.
    if (!transfer && this.state.nav.rightStage.tabs.some((frame) => frame.kind === 'workbench' && this.isRightTabDirty(rightStageFrameKey(frame)))) {
      return this.notifyDirtyRightFrameBlocked()
    }
    const replace = transfer ? !source.remaining && activeKey === `group:${source.group.id}` : source?.tabs.has(activeKey)
    this.store.runInBatch(() => {
      this.putGroup(group)
      this.store.navActions.openTarget({ kind: 'group', groupId: group.id }, { history: replace ? 'replace' : 'push', tabMode: 'pinned' })
      if (transfer) this.shrinkGroup(source.group, source.remaining)
      else if (source?.tabs.size) {
        this.detach(source.tabs)
        if (source.index !== undefined) this.reorderTab(`group:${group.id}`, source.index)
      }
    })
  }

  groupWorkspaceTabs = (keys: readonly string[], mode: WorkspaceGroup['mode'], groupId?: string, extra: readonly RightStageFrame[] = []): void => {
    if (!this.live) return
    const state = this.workspace
    const existing = groupId === undefined ? undefined : this.openGroup(groupId)
    if (groupId !== undefined && !existing) return
    const selected = new Set(keys)
    const ordered = state.strip.tabs.filter((tab) => selected.has(tab.key))
    if (ordered.length !== selected.size || (!ordered.length && !extra.length)) return
    const stages = this.snapshotRightByKey()
    const nav = this.state.nav
    const frames: RightStageFrame[] = []
    for (const tab of ordered) {
      const target = resolveWorkspaceTabTarget(state, tab.key)
      if (tab.fixed || !target || (target.kind !== 'conversation' && target.kind !== 'screen') || this.tabs.inFlight.primary.has(tab.key)) return
      const right = stages.get(tab.key)?.stage.tabs ?? []
      if (right.some((frame) => this.tabs.inFlight.split.has(rightStageFrameKey(frame)))) return
      // Locked frames have an independent owner while the group is active.
      const suspended = nav.rightLocked && tab.key === state.strip.activeKey
      if (!suspended && right.some((frame) => this.isRightTabDirty(rightStageFrameKey(frame)))) {
        this.notifyDirtyRightFrameBlocked()
        return
      }
      frames.push(target)
    }
    frames.push(...extra)
    if (extra.some((frame) => (frame.kind === 'screen' || frame.kind === 'conversation') && this.tabs.inFlight.primary.has(this.tabKeyOf(frame)))) return
    const screens = this.screens
    const active = ordered.findIndex((tab) => tab.key === state.strip.activeKey)
    const candidate = existing ? changeMembers(existing, frames, undefined, screens) : this.newGroup(frames, mode, ordered[0]?.label)
    if (!existing && active >= 0) candidate.focusedId = candidate.panes[active]!.id
    const group = this.normalizeSplitGroup(candidate)
    if (!group) return
    const members = new Set(group.panes.map((pane) => paneObjectKey(pane.target, screens)))
    if (frames.some((frame) => !members.has(paneObjectKey(frame, screens)))) return
    const index = !existing && ordered.length ? state.strip.tabs.indexOf(ordered[0]!) : undefined
    this.installGroup(group, { tabs: selected, index })
  }

  // Plan every promotion before changing either owner. A companion needs a group host.
  private restorePanes(group: WorkspaceGroup, panes: WorkspaceGroup['panes'], remaining: WorkspaceGroup | null, focusId: string): boolean {
    const catalog = this.buildCatalog()
    const groupKey = `group:${group.id}`
    const state = this.workspace
    const index = state.strip.tabs.findIndex((tab) => tab.key === groupKey)
    const focusedPane = panes.find((pane) => pane.id === focusId)
    const focused = focusedPane && rightStageFrameAsResolvedTarget(focusedPane.target)
    if (!focused || index < 0 || this.tabs.inFlight.primary.has(groupKey)) return false
    const keys = new Set<string>()
    const existing = new Set(state.strip.tabs.map((tab) => tab.key))
    let next = state
    for (const pane of panes) {
      const target = rightStageFrameAsResolvedTarget(pane.target)
      if (!target || isWorkspaceTargetPruned(target, catalog)) return false
      const key = this.tabKeyOf(target)
      if (this.tabs.inFlight.primary.has(key) || keys.has(key)) return false
      if (target.kind === 'screen' && this.isRightTabDirty(rightStageFrameKey(annotateRightStageFrame(target, catalog.groupedUi.screens)))) {
        this.notifyDirtyRightFrameBlocked()
        return false
      }
      keys.add(key)
      // A page already open outside the group owns its current route and parameters.
      next = existing.has(key)
        ? pinWorkspaceTab(next, key)
        : syncWorkspacePrimaryTarget(next, target, catalog, { mode: 'pinned', dynamicMetaByKey: this.tabs.dynamicMeta })
    }
    const active = state.strip.activeKey === groupKey
    const anchor = active ? this.tabKeyOf(focused) : state.strip.activeKey
    next = activateWorkspaceTab(next, anchor, catalog, this.tabs.dynamicMeta)
    return this.store.runInBatch(() => {
      this.setWorkspaceTabs(next)
      if (active) this.store.navActions.openTarget(focused, { tabMode: 'pinned', history: remaining ? 'push' : 'replace' })
      if (remaining) this.putGroup(remaining)
      else this.detach(groupKey)
      let position = index + (remaining ? 1 : 0)
      for (const key of keys) if (!existing.has(key)) this.reorderTab(key, position++)
      return true
    })
  }

  dissolveGroup = (groupId: string): void => {
    const group = this.openGroup(groupId)
    if (group) this.restorePanes(group, group.panes, null, group.focusedId)
  }

  private shrinkGroup(group: WorkspaceGroup, remaining: WorkspaceGroup | null): void {
    if (remaining?.panes.length === 1 && this.restorePanes(group, remaining.panes, null, remaining.focusedId)) return
    if (remaining) return this.putGroup(remaining)
    const key = `group:${group.id}`
    if (this.workspace.strip.activeKey !== key) this.detach(key)
    const splitGroups = { ...this.state.splitGroups }
    delete splitGroups[group.id]
    this.store.commitInternal({ splitGroups })
  }

  transferGroupPane = (groupId: string, paneId: string, toGroupId: string): void => {
    if (groupId === toGroupId) return
    const source = this.openGroup(groupId)
    const destination = this.openGroup(toGroupId)
    const pane = source?.panes.find((item) => item.id === paneId)
    if (!source || !destination || !pane) return
    const screens = this.screens
    const targetKey = paneObjectKey(pane.target, screens)
    if (this.tabs.inFlight.primary.has(targetKey)) return
    const next = this.normalizeSplitGroup(changeMembers(destination, [pane.target], undefined, screens))
    if (!next || next.panes.length < destination.panes.length) return
    const focused = next.panes.find((item) => item.id === next.focusedId)
    if (!focused || paneObjectKey(focused.target, screens) !== targetKey) return
    const remaining = pruneSplitGroupPanes(source, (frame) => frame === pane.target)
    this.installGroup(next, { group: source, remaining })
  }

  updateSplitGroup = (group: WorkspaceGroup): void => {
    if (!this.live) return
    const groups = this.state.splitGroups
    if (!Object.hasOwn(groups, group.id)) return
    const previous = groups[group.id]!
    const next = this.normalizeSplitGroup({ ...group, title: group.title.trim() || previous.title })
    if (!next && group.panes.length > 0) return
    if (!next || next.panes.length < previous.panes.length) {
      this.store.runInBatch(() => this.shrinkGroup(previous, next))
    } else this.putGroup(next)
  }

  floatPage = (target: RightStageFrame, groupId?: string): void => {
    if (!this.live) return
    const { floatingPages } = this.state
    const screens = this.screens
    const key = paneObjectKey(target, screens)
    const existing = floatingPages.find((page) => paneObjectKey(page.target, screens) === key)
    const group = groupId ? this.openGroup(groupId) : undefined
    const member = group?.panes.find((pane) => paneObjectKey(pane.target, screens) === key)
    if (groupId && !member) return
    const remaining = group && pruneSplitGroupPanes(group, (frame) => frame === member?.target)
    const state = this.workspace
    const source = group ? `group:${group.id}` : key
    const index = state.strip.tabs.findIndex((tab) => tab.key === source)
    if (this.tabs.inFlight.primary.has(source) || state.strip.tabs[index]?.fixed) return
    const right = this.state.nav.rightStage.tabs.find((frame) => paneObjectKey(frame, screens) === key)
    if (right && this.tabs.inFlight.split.has(rightStageFrameKey(right))) return
    if (right && this.isRightTabDirty(rightStageFrameKey(right))) {
      this.notifyDirtyRightFrameBlocked()
      return
    }
    const page = {
      id: existing?.id ?? `float:${newPaneId()}`, mode: 'floating' as const, target,
      groupId: index < 0 ? existing?.groupId : remaining?.id,
      tabIndex: index < 0 ? existing?.tabIndex : index,
    }
    this.store.runInBatch(() => {
      this.store.commitInternal({ floatingPages: existing ? floatingPages.map((win) => win === existing ? page : win) : [...floatingPages, page] })
      if (right) this.removeRightTabs([rightStageFrameKey(right)])
      if (index >= 0 && !remaining) {
        const catalog = this.buildCatalog()
        const next = detachWorkspaceTab(state, source, catalog, this.tabs.dynamicMeta)
        this.commitAfterClose(state.strip.activeKey, next, catalog)
      }
      if (group) this.shrinkGroup(group, remaining ?? null)
    })
  }

  restoreFloatingPage = (id: string): void => {
    const { floatingPages } = this.state
    const page = floatingPages.find((win) => win.id === id)
    if (!page || !this.live) return
    const group = page.groupId ? this.openGroup(page.groupId) : undefined
    const target = rightStageFrameAsResolvedTarget(page.target)
    const screens = this.screens
    const key = paneObjectKey(page.target, screens)
    if (this.tabs.inFlight.primary.has(key) || (page.groupId && this.tabs.inFlight.primary.has(`group:${page.groupId}`))) return
    this.store.runInBatch(() => {
      if (group) {
        this.updateSplitGroup(changeMembers(group, [page.target], undefined, screens))
        this.activateTab(`group:${group.id}`)
      } else if (target) {
        this.store.navActions.openTarget(target, { tabMode: 'pinned' })
        if (page.tabIndex !== undefined) this.reorderTab(key, page.tabIndex)
      } else return
      this.store.commitInternal({ floatingPages: floatingPages.filter((win) => win !== page) })
    })
  }

  moveSplitPaneToTab = (paneId: string): boolean => {
    const primary = this.state.nav.primaryTarget
    if (!this.live || primary.kind !== 'group') return false
    const group = this.state.splitGroups[primary.groupId]
    const pane = group?.panes.find((item) => item.id === paneId)
    if (!group || !pane || !rightStageFrameAsResolvedTarget(pane.target)) return false
    const remaining = pruneSplitGroupPanes(group, (frame) => frame === pane.target)
    if (remaining?.panes.length === 1 && rightStageFrameAsResolvedTarget(remaining.panes[0]!.target)) {
      return this.restorePanes(group, group.panes, null, paneId)
    }
    return this.restorePanes(group, [pane], remaining, paneId)
  }

  get publicActions() {
    return {
      groupWorkspaceTabs: this.groupWorkspaceTabs,
      dissolveGroup: this.dissolveGroup,
      transferGroupPane: this.transferGroupPane,
      createSplitGroup: this.createSplitGroup,
      updateSplitGroup: this.updateSplitGroup,
      floatPage: this.floatPage,
      restoreFloatingPage: this.restoreFloatingPage,
      moveSplitPaneToTab: this.moveSplitPaneToTab,
      closeTarget: this.closeTarget,
      activateWorkspaceTab: this.activateTab,
      pinWorkspaceTab: this.pinTab,
      reorderWorkspaceTab: this.reorderTab,
      closeWorkspaceTab: this.closeTab,
      closeOtherWorkspaceTabs: (key: string, opts?: CloseOptions) => this.closeRelative('primary', key, 'others', opts),
      closeWorkspaceTabsToRight: (key: string, opts?: CloseOptions) => this.closeRelative('primary', key, 'right', opts),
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
    this.hydratedFromStorage = this.hydratedPluginsReconciled = false
    this.conversationsLoaded = this.pluginsLoaded = this.rightMemoryChanged = this.lockedAutoCollapsed = false
    this.knownConversationIds = undefined
    this.knownConvIdsBeforeStandby = null
    this.clearCatalogTracking()
  }

  private clearCatalogTracking(): void {
    this.pendingOpen = null
    this.suspendedLockedRight = undefined
    this.tabs = new TabSideTables()
    this.knownScreens.clear()
    this.knownProfileIds = undefined
  }

  resetOnLogoutState(): void {
    const prev = this.workspace
    const hadState = prev.strip.tabs.length > 0 || prev.strip.activeKey !== '' || prev.recentlyClosed.length > 0 || Object.keys(prev.targetByKey).length > 0
    this.tabs = new TabSideTables()
    if (this.state.rightTabMeta.size > 0) this.store.commitInternal({ rightTabMeta: new Map() })
    this.rightMemoryChanged = true
    this.lockedAutoCollapsed = false
    this.suspendedLockedRight = undefined
    this.store.commitInternal({ splitGroups: {}, floatingPages: [], readingPaneTarget: null, visiblePaneConversationIds: [] })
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
