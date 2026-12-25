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
  EMPTY_RIGHT_STAGE,
  excludePrimaryTargetFrame,
  isDuplicateOfPrimaryTarget,
  isSameRightStageFrame,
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

function diffRemovedIds(prev: ReadonlySet<string> | undefined, cur: ReadonlySet<string>): Set<string> {
  const out = new Set<string>()
  if (prev) for (const id of prev) if (!cur.has(id)) out.add(id)
  return out
}

const sameList = <T>(a: readonly T[], b: readonly T[]): boolean => a.length === b.length && a.every((value, i) => value === b[i])

const isThenable = (v: unknown): v is PromiseLike<boolean> =>
  v !== null && typeof v === 'object' && typeof (v as PromiseLike<boolean>).then === 'function'

type TabCloseGuard = ScreenBeforeTabCloseHandler & { canCommit?: () => boolean }

class TabSideTables {
  readonly rightMemory: Map<string, RememberedTabRightStage>
  readonly dynamicMeta = new Map<string, ScreenTabMetaUpdate>()
  readonly conversationEditors = { primary: new Map<number, () => boolean>(), split: new Map<number, () => boolean>() }
  readonly closeGuards = { primary: new Map<string, TabCloseGuard>(), split: new Map<string, ScreenBeforeTabCloseHandler>() }
  readonly inFlight = { primary: new Map<string, symbol>(), split: new Map<string, symbol>() }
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
      migrateMapKey(this.closeGuards.primary, oldKey, newKey)
    }
  }

  clearPerTabTransient(): void {
    this.dynamicMeta.clear()
    for (const editors of Object.values(this.conversationEditors)) editors.clear()
    for (const guards of Object.values(this.closeGuards)) guards.clear()
    for (const pending of Object.values(this.inFlight)) pending.clear()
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
  private readonly knownAuthoritativeItemIds = new Map<string, Set<string>>()
  private disposed = false
  private hydratedFromStorage = false
  private hydratedPluginsReconciled = false
  private conversationsLoaded = false
  private pluginsLoaded = false
  private knownConversationIds: Set<number> | undefined
  private knownConvIdsBeforeStandby: Set<number> | null = null
  private knownProfileIds: Set<string> | undefined
  private pendingOpen: { target: ResolvedTarget; intent: Pick<PrimaryOpenIntent, 'mode' | 'replaceTarget'> } | null = null
  private composerDirtyUnsub: (() => void) | null = null
  private standbyDirtyUnsub: (() => void) | null = null
  private reconciling = false
  private rightMemoryChanged = false
  private lockedAutoCollapsed = false
  private suspendedLockedRight: RememberedTabRightStage | undefined

  constructor(store: HelmxExternalStore, bootScene: WorkspaceSceneSnapshot | undefined, bootResolution?: BootSceneResolution) {
    this.store = store
    this.bootSceneSnapshot = bootScene
    this.suspendedLockedRight = bootResolution?.suspendedLockedRight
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
    this.suspendedLockedRight = undefined
    this.tabs.clearAll()
    this.knownAuthoritativeItemIds.clear()
    this.knownProfileIds = undefined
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

  setTabDynamicMeta(key: string, meta: ScreenTabMetaUpdate | null, panel: FocusedPanel): void {
    if (this.disposed || !this.store.getAuthenticated()) return
    const current = panel === 'primary' ? this.tabs.dynamicMeta : this.store.getStateInternal().rightTabMeta
    const previous = current.get(key)
    if (meta === null ? previous === undefined : previous && shallowEqualObj(previous, meta)) return
    const next = panel === 'primary' ? this.tabs.dynamicMeta : new Map(current)
    if (meta === null) next.delete(key)
    else next.set(key, meta)
    if (panel === 'split') {
      this.store.runInBatch(() => {
        this.store.commitInternal({ rightTabMeta: next })
        if (meta?.dirty === true && this.store.getRightStage().previewKey === key) this.store.navActions.pinRightTab(key)
      })
    } else if (!this.reconciling) {
      this.emitWorkspaceTabsState(applyWorkspaceTabDynamicMeta(this.getState(), key, meta, this.buildCatalog()))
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
    else if (!this.disposed && this.store.getAuthenticated()) guards.set(key, handler)
  }

  isRightTabDirty = (key: string): boolean => this.store.getStateInternal().rightTabMeta.get(key)?.dirty === true

  private getRightStageDirtyKeys(): string[] {
    const keys: string[] = []
    for (const [key, meta] of this.store.getStateInternal().rightTabMeta) if (meta.dirty === true) keys.push(key)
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
    return { screens: this.store.getGroupedUi().screens, protectedKeys: this.getRightStageDirtyKeys() }
  }

  private takeRememberedRightStage(tabKey: string, target: ResolvedTarget): RememberedTabRightStage {
    const remembered = this.tabs.rightMemory.get(tabKey)
    this.forgetTabRightStage(tabKey)
    return restoreRememberedRightStage(remembered, target, isInlineRightStageViewport(), this.primaryFrameExclusion()) ?? EMPTY_PLACEMENT
  }

  pruneConversationFromRightStages = (conversationId: number): void => {
    this.store.runInBatch(() => {
      if (pruneConversationFromRightStageMemory(this.tabs.rightMemory, conversationId)) this.rightMemoryChanged = true
      this.pruneSuspendedLockedRight((frame) => rightStageFrameConversationId(frame) === conversationId)
      const nav = this.store.getNavSlice()
      this.pruneLiveRightStage(nav, removeConversationFromRightStage(nav.rightStage, conversationId))
    })
  }

  getRememberedRightFrames(): Pick<HelmxZustandState, 'rememberedRightConversationIds' | 'rememberedRightDrafts'> {
    const drafts: RightStageScreenFrame[] = []
    const ids = new Set<number>()
    const missingDraftKeys = new Set(this.getRightStageDirtyKeys())
    for (const frame of this.store.getRightStage().tabs) missingDraftKeys.delete(rightStageFrameKey(frame))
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
    const current = this.store.getStateInternal()
    if (!this.rightMemoryChanged && current.nav.rightStage === previous.nav.rightStage && current.rightTabMeta === previous.rightTabMeta) return
    const { rememberedRightConversationIds, rememberedRightDrafts } = this.getRememberedRightFrames()
    const patch: Partial<HelmxZustandState> = {}
    if (!sameList(current.rememberedRightConversationIds, rememberedRightConversationIds)) patch.rememberedRightConversationIds = rememberedRightConversationIds
    if (!sameList(current.rememberedRightDrafts, rememberedRightDrafts)) patch.rememberedRightDrafts = rememberedRightDrafts
    if (Object.keys(patch).length > 0) this.store.commitInternal(patch)
  }

  getOpenTargetsByMru = (): ResolvedTarget[] => {
    const state = this.getState()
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
    const key = rightStageFrameKey(annotateRightStageFrame(target, this.store.getGroupedUi().screens))
    if (!this.isRightTabDirty(key)) return false
    const draft = [...this.store.getRightStage().tabs, ...this.store.getStateInternal().rememberedRightDrafts]
      .find((frame) => frame.kind === 'screen' && rightStageFrameKey(frame) === key)
    if (draft?.kind !== 'screen') return false
    this.store.runInBatch(() => {
      if (this.store.getPrimaryTarget().kind === 'group') {
        const ownerKey = [...this.tabs.rightMemory].find(([, entry]) => entry.stage.tabs.includes(draft))?.[0]
        const owner = ownerKey ? resolveWorkspaceTabTarget(this.getState(), ownerKey) : null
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

    let replaceTarget = target.kind === 'group' || intent.replaceTarget?.kind === 'group' ? undefined : intent.replaceTarget
    let mode = target.kind === 'group' ? 'pinned' as const : intent.mode
    if (!replaceTarget && primaryChanged && prevPrimary.kind === 'agent' && !prevPrimary.draftScope && target.kind === 'conversation') {
      const matched = catalog.conversations.find((c) => c.id === target.conversationId)
      if (!this.knownConvIdsBeforeStandby?.has(target.conversationId) && (!matched || matched.profileId === prevPrimary.profileId)) {
        replaceTarget = prevPrimary
        mode = 'pinned'
      }
    }
    const replaceTabKey = replaceTarget === undefined ? undefined : this.tabKeyOf(replaceTarget)
    if (target.kind !== 'agent') this.knownConvIdsBeforeStandby = null
    else if (primaryChanged || this.knownConvIdsBeforeStandby === null) {
      this.knownConvIdsBeforeStandby = new Set(catalog.conversations.map((c) => c.id))
    }

    if (primaryChanged || opts.fresh) {
      const coord = extractScreenCoord(incomingTabKey)
      if ((incomingTabKey.startsWith('agent:') && this.knownProfileIds === undefined) || (coord !== null && !this.knownAuthoritativeItemIds.has(coord))) {
        this.tabs.sessionNavigatedKeys.add(incomingTabKey)
      }
    }

    const dirtyStandbyTabKeys = this.collectDirtyStandbyTabKeys(state, target)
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
          ...(replaceTabKey ? { replaceTabKey } : {}),
          ...(mode ? { mode } : {}),
          dynamicMetaByKey: this.tabs.dynamicMeta,
          dirtyStandbyTabKeys,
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
      const { splitGroups, floatingPages } = this.store.getState()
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

    const groupTransition = this.resolveGroupRightStage(nav, target, intent)
    const placement = groupTransition?.placement ?? (intent.keepRightStage
      ? null
      : (intent.placement ?? this.resolvePrimaryPlacement(nav, target, intent, { sameSlot, primaryChanged, replaceTabKey })))
    const rightLocked = groupTransition?.locked ?? intent.rightLocked
    const applyFocus = nav.focusMode && primaryChanged && !sameSlot && placement !== null && (!nav.rightLocked || groupTransition !== undefined)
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
      if (replacement) this.store.commitInternal(replacement)
      if (next !== state) this.setWorkspaceTabs(next)
      this.store.patchNav({
        primaryTarget: target,
        restoredRightStage: !!intent.external || !!intent.placement || (sameSlot && nav.restoredRightStage),
        ...(effectivePlacement ? rightStageNavPatch(effectivePlacement) : {}),
        ...focusSnapshotPatch,
        ...(rightLocked !== undefined ? { rightLocked } : {}),
        ...(intent.focus !== false ? { focusedPanel: 'primary' as const } : {}),
        ...(highlightedEntry !== undefined ? { highlightedEntry } : {}),
        ...(primaryChanged && intent.external === undefined ? { workbenchParams: null } : {}),
        ...(intent.external !== undefined ? { activeModal: intent.external.activeModal } : {}),
      })
    })
  }

  private resolveGroupRightStage(nav: NavSlice, target: ResolvedTarget, intent: PrimaryOpenIntent): { placement: RememberedTabRightStage; locked: boolean } | undefined {
    if (target.kind === 'group') {
      if (nav.primaryTarget.kind !== 'group') {
        const outgoing = this.resolvePreFocusRightStageEntry(nav, this.liveRightStageEntry(nav))
        if (nav.rightLocked && outgoing) {
          this.suspendedLockedRight = this.lockedAutoCollapsed ? { ...outgoing, collapsed: false } : outgoing
          this.lockedAutoCollapsed = false
          this.rightMemoryChanged = true
        } else {
          this.rememberTabRightStage(this.tabKeyOf(nav.primaryTarget), outgoing)
        }
      }
      if (intent.suspendedLockedRight) {
        this.suspendedLockedRight = intent.suspendedLockedRight
        this.rightMemoryChanged = true
      }
      return { placement: EMPTY_PLACEMENT, locked: false }
    }
    if (nav.primaryTarget.kind !== 'group' || !this.suspendedLockedRight) return undefined
    const suspended = this.suspendedLockedRight
    this.suspendedLockedRight = undefined
    this.rightMemoryChanged = true
    const screens = this.store.getGroupedUi().screens
    const resolved = resolveLockedRightStageForTarget(suspended.stage, target, screens)
    let stage = resolved.kind === 'switch' ? resolved.stage : suspended.stage
    const rawFrame = intent.external?.rightFrame
    const frame = rawFrame && annotateRightStageFrame(rawFrame, screens)
    if (frame && !isDuplicateOfPrimaryTarget(frame, target, screens)) {
      const mode = stage.previewKey === rightStageFrameKey(frame) ? 'preview' : 'pinned'
      stage = this.openRightFrame(stage, frame, mode)
      return { placement: { stage, collapsed: false, maximized: suspended.maximized && isInlineRightStageViewport() }, locked: true }
    }
    this.lockedAutoCollapsed = resolved.kind === 'all-duplicate' && !suspended.collapsed
    const collapsed = resolved.kind === 'all-duplicate' || suspended.collapsed
    return { placement: { stage, collapsed, maximized: !collapsed && suspended.maximized && isInlineRightStageViewport() }, locked: true }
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
      if (sameSlot || nav.rightLocked) return rightStagePlacementAfterDroppingFrames(nav, rem)
      this.rememberTabRightStage(outgoingKey, rem.tabs.length > 0 ? { stage: rem, collapsed: false, maximized: false } : undefined)
      return this.takeRememberedRightStage(incomingKey, target)
    }

    if (intent.external !== undefined) {
      this.lockedAutoCollapsed = false
      const rawRightFrame = intent.external.rightFrame
      const rightFrame = rawRightFrame === null ? null : annotateRightStageFrame(rawRightFrame, exclusion.screens)
      if (!sameSlot && !nav.rightLocked) this.rememberTabRightStage(outgoingKey, outgoingLive)
      const base = sameSlot || nav.rightLocked ? nav.rightStage : (this.tabs.rightMemory.get(incomingKey)?.stage ?? EMPTY_RIGHT_STAGE)
      if (!nav.rightLocked) this.forgetTabRightStage(incomingKey)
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
      if (res.kind === 'switch') { this.lockedAutoCollapsed = false; return rightStagePlacementAfterDroppingFrames(nav, res.stage) }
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
      this.forgetTabRightStage(outgoingKey)
      return migrated.tabs.length > 0 ? rightStagePlacementAfterDroppingFrames(nav, migrated) : EMPTY_PLACEMENT
    }
    this.rememberTabRightStage(outgoingKey, outgoingLive)
    if (replaceTabKey !== undefined && replaceTabKey !== incomingKey && this.tabs.rightMemory.has(replaceTabKey)) {
      migrateMapKey(this.tabs.rightMemory, replaceTabKey, incomingKey)
      this.rightMemoryChanged = true
    }
    return this.takeRememberedRightStage(incomingKey, target)
  }

  pruneDeletedConversation = (conversationId: number): void => {
    this.store.runInBatch(() => {
      this.store.uiState.evictScope(`conv:${conversationId}`)
      this.knownConversationIds?.delete(conversationId)
      this.pruneConversationFromRightStages(conversationId)
      this.pruneSplitGroups((frame) => rightStageFrameConversationId(frame) === conversationId)
      const cur = this.getState()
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
    const state = this.store.getStateInternal()
    if (this.hydratedFromStorage && state.workspaceTabs !== previous.workspaceTabs && Object.keys(state.splitGroups).length > 0) {
      const owned = new Set([...state.workspaceTabs.strip.tabs, ...state.workspaceTabs.recentlyClosed].map((tab) => tab.key))
      const groups = Object.entries(state.splitGroups)
      const kept = groups.filter(([id]) => owned.has(`group:${id}`))
      if (kept.length !== groups.length) this.store.commitInternal({ splitGroups: Object.fromEntries(kept) })
    }
    const next = this.store.getStateInternal()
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

  private pruneSuspendedLockedRight(shouldPrune: (frame: RightStageFrame) => boolean): void {
    const entry = this.suspendedLockedRight
    if (!entry) return
    const stage = pruneRightStageFrames(entry.stage, shouldPrune)
    if (stage === entry.stage) return
    this.suspendedLockedRight = stage.tabs.length > 0 ? { ...entry, stage } : undefined
    this.rightMemoryChanged = true
  }

  private pruneSplitGroups(shouldPrune: (frame: RightStageFrame) => boolean): void {
    const current = this.store.getStateInternal().splitGroups
    const next = Object.values(current).flatMap((group) => pruneSplitGroupPanes(group, shouldPrune) ?? [])
    if (next.length !== Object.keys(current).length || next.some((group) => group !== current[group.id])) {
      this.store.commitInternal({ splitGroups: Object.fromEntries(next.map((group) => [group.id, group])) })
    }
  }

  private reconcileSplitGroupScreenKeys(screens: WorkspaceTabsCatalog['groupedUi']['screens']): void {
    const current = this.store.getStateInternal().splitGroups
    const next = Object.values(current).map((group) => {
      if (!group.panes.some((pane) => pane.target.kind === 'screen')) return group
      const normalized = normalizeSplitGroup(group, screens)
      if (!normalized || !sameList(group.panes.map((pane) => pane.id), normalized.panes.map((pane) => pane.id))) return normalized
      return group.panes.every(({ target }, i) => {
        const nextTarget = normalized.panes[i]!.target
        return rightStageFrameKey(target) === rightStageFrameKey(nextTarget) && isSameRightStageFrame(target, nextTarget)
      }) ? group : normalized
    })
    if (next.some((group) => !group || group !== current[group.id])) {
      this.store.commitInternal({ splitGroups: Object.fromEntries(next.flatMap((group) => group ? [[group.id, group]] : [])) })
    }
  }

  private pruneLiveRightStage(nav: NavSlice, prunedLive: RightStageState): void {
    if (prunedLive !== nav.rightStage) this.store.patchNav(rightStageNavPatch(rightStagePlacementAfterDroppingFrames(nav, prunedLive)))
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
      splitGroups: this.store.getStateInternal().splitGroups,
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
    for (const key of dirtyKeys) if (next.strip.tabs.some((t) => t.key === key && t.preview === true)) next = pinWorkspaceTab(next, key)
    return next
  }

  private emitWorkspaceTabsState(next: WorkspaceTabsControllerState): void {
    if (next === this.getState()) return
    this.setWorkspaceTabs(next)
  }

  autoPinDirtyConversations(): void {
    if (!this.store.getAuthenticated() || this.reconciling) return
    this.emitWorkspaceTabsState(this.applyAutoPinDirty(this.getState()))
  }

  private buildSoftPruneContext(catalog: WorkspaceTabsCatalog, dirtyKeys: ReadonlySet<string>): WorkspaceTabSoftPruneContext {
    const authoritativeScreenItems = collectAuthoritativeScreenItemIds(catalog.groupedUi.screens, catalog.pluginDocs)
    for (const coord of this.knownAuthoritativeItemIds.keys()) {
      if (!authoritativeScreenItems.has(coord)) this.knownAuthoritativeItemIds.delete(coord)
    }
    const hydratedScreenCoords = new Set<string>()
    const removedScreenItemIds = new Map<string, Set<string>>()
    for (const [coord, info] of authoritativeScreenItems) {
      const previous = this.knownAuthoritativeItemIds.get(coord)
      if (!previous) hydratedScreenCoords.add(coord)
      else {
        const removed = diffRemovedIds(previous, info.ids)
        if (removed.size > 0) removedScreenItemIds.set(coord, removed)
      }
      this.knownAuthoritativeItemIds.set(coord, new Set(info.ids))
    }

    let hydratedProfiles = false
    let deletedProfileIds = new Set<string>()
    if (catalog.profilesReady === true) {
      const currentIds = new Set(catalog.profiles.map((p) => p.id))
      if (this.knownProfileIds === undefined) hydratedProfiles = true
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

  private reconcileSceneCatalog(catalog: WorkspaceTabsCatalog, flags: CatalogChangeFlags, softPrune?: WorkspaceTabSoftPruneContext): void {
    const deletedConvIds = new Set<number>()
    const firstConv = catalog.conversationsLoaded && this.knownConversationIds === undefined
    if (firstConv || (catalog.conversationsLoaded && flags.conversationsChanged)) {
      const currentIds = new Set(catalog.conversations.map((c) => c.id))
      for (const prevId of this.knownConversationIds ?? []) {
        if (!currentIds.has(prevId)) {
          deletedConvIds.add(prevId)
          clearPendingComposerInserts(prevId)
          this.store.uiState.evictScope(`conv:${prevId}`)
        }
      }
      this.knownConversationIds = currentIds
    }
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
      ) this.rightMemoryChanged = true
      const nav = this.store.getNavSlice()
      this.pruneLiveRightStage(nav, pruneRightStageFrames(nav.rightStage, shouldPruneFrame))
      this.pruneSuspendedLockedRight(shouldPruneFrame)
      this.pruneSplitGroups(shouldPruneFrame)
      const { floatingPages } = this.store.getState()
      const kept = floatingPages.filter((page) => !shouldPruneFrame(page.target))
      if (kept.length !== floatingPages.length) this.store.commitInternal({ floatingPages: kept })
      catalog.splitGroups = this.store.getStateInternal().splitGroups
    }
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
      this.forgetTabRightStage(this.tabKeyOf(current.nav.primaryTarget))
    } else if (this.lockedAutoCollapsed && isSameResolvedTarget(prev.nav.primaryTarget, current.nav.primaryTarget) && rightStageChanged) {
      this.lockedAutoCollapsed = false
    }

    const uiPrefsChanged = prev.prefs.uiPreferences !== current.prefs.uiPreferences
    const domainChanged =
      prev.splitGroups !== current.splitGroups || prev.nav.primaryTarget !== current.nav.primaryTarget || prev.homeLandingPending !== current.homeLandingPending ||
      flags.conversationsChanged || prev.conversationBackground !== current.conversationBackground ||
      flags.pluginsChanged || flags.groupedUiChanged || uiPrefsChanged ||
      prev.profilesSlice !== current.profilesSlice || prev.loadErrors['assets:profiles'] !== current.loadErrors['assets:profiles'] ||
      prev.prefs.locale !== current.prefs.locale || prev.prefs.localePreference !== current.prefs.localePreference ||
      flags.authChanged || rightStageChanged || rightMaximizedChanged || rightLockedChanged

    if (!domainChanged && !hasRelevantPluginDocChange(prev, current)) return
    if (!this.store.getAuthenticated()) { this.pendingOpen = null; return }

    this.reconciling = true
    let missingStatusDocs: Array<{ pluginId: string; doc: string }> = []
    let autoClosedNoticeTitle: string | null = null
    try {
      const catalog = this.buildCatalog()
      const initialState = this.getState()
      let next = initialState
      const screensChanged = prev.groupedUi.screens !== current.groupedUi.screens || !this.hydratedFromStorage
      if (catalog.groupedUi.screens.length > 0 && (screensChanged || rightStageChanged)) {
        const navNow = this.store.getNavSlice()
        const rekeyedRight = rekeyRightStageDocFrames(navNow.rightStage, catalog.groupedUi.screens)
        if (rekeyedRight.stage !== navNow.rightStage) {
          this.store.patchNav({ rightStage: rekeyedRight.stage })
        }
        for (const [tabKey, entry] of this.tabs.rightMemory) {
          const rekeyed = rekeyRightStageDocFrames(entry.stage, catalog.groupedUi.screens)
          if (rekeyed.stage !== entry.stage) {
            this.tabs.rightMemory.set(tabKey, { ...entry, stage: rekeyed.stage })
            this.rightMemoryChanged = true
          }
        }
      }

      if (screensChanged && catalog.groupedUi.screens.length > 0) {
        this.reconcileSplitGroupScreenKeys(catalog.groupedUi.screens)
        catalog.splitGroups = this.store.getStateInternal().splitGroups
        if (this.suspendedLockedRight) {
          const entry = this.suspendedLockedRight
          const { stage } = rekeyRightStageDocFrames(entry.stage, catalog.groupedUi.screens)
          if (stage !== entry.stage) {
            this.suspendedLockedRight = { ...entry, stage }
            this.rightMemoryChanged = true
          }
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

      if (next !== initialState) this.setWorkspaceTabs(next)

      if (this.store.getHomeLandingPending()) {
        this.pendingOpen = null
        const softPrune = this.buildSoftPruneContext(catalog, this.collectDirtyStandbyTabKeys(next))
        this.reconcileSceneCatalog(catalog, flags, softPrune)
        next = this.applyAutoPinDirty(reconcileWorkspaceTabsCatalog(next, catalog, this.tabs.dynamicMeta, softPrune))
        this.emitWorkspaceTabsState(next)
        return
      }

      const primaryTarget = this.store.getPrimaryTarget()
      const primaryKey = targetToWorkspaceTabKey(primaryTarget, catalog.groupedUi.screens)
      const primaryPruned = isWorkspaceTargetPruned(primaryTarget, catalog)
      const primaryChangedInBatch = !isSameResolvedTarget(prev.nav.primaryTarget, current.nav.primaryTarget)

      if (this.pendingOpen && this.tabKeyOf(this.pendingOpen.target) !== primaryKey) this.pendingOpen = null
      if (!primaryPruned && (this.pendingOpen || next.strip.activeKey !== primaryKey)) {
        const pending = this.pendingOpen
        this.applyPrimaryOpen(primaryTarget, { ...pending?.intent, focus: false }, catalog, { fresh: !pending && !this.tabs.bootSceneKeys.has(primaryKey) })
        next = this.getState()
      }

      const prePrunePrimaryTab = next.strip.tabs.find((t) => t.key === primaryKey)
      const prevHadPrimary = prePrunePrimaryTab !== undefined
      const isUnseenInitialConvDeepLink = this.knownConversationIds === undefined && primaryTarget.kind === 'conversation'

      const softPrune = this.buildSoftPruneContext(catalog, this.collectDirtyStandbyTabKeys(next, primaryTarget))
      const primarySoftPruned =
        prevHadPrimary && !isWorkspaceTabKeyPruned(primaryKey, catalog) &&
        isWorkspaceTabKeySoftPruned(primaryKey, catalog, softPrune, { isTabDirty: prePrunePrimaryTab.dirty === true })

      this.reconcileSceneCatalog(catalog, flags, softPrune)
      next = this.applyAutoPinDirty(reconcileWorkspaceTabsCatalog(next, catalog, this.tabs.dynamicMeta, softPrune))
      this.emitWorkspaceTabsState(next)

      const extraDocKeys = [
        ...next.recentlyClosed.map((e) => e.key),
        ...this.store.getState().floatingPages.flatMap(({ target }) => target.kind === 'screen' ? [this.tabKeyOf(target)] : []),
        ...Object.values(catalog.splitGroups ?? {}).flatMap((group) => group.panes.flatMap(({ target }) =>
          target.kind === 'screen' ? [targetToWorkspaceTabKey(target, catalog.groupedUi.screens)] : [])),
        ...this.store.getNavSlice().rightStage.tabs.filter((f) => f.kind === 'screen').map((f) => targetToWorkspaceTabKey(f, catalog.groupedUi.screens)),
      ]
      missingStatusDocs = collectMissingWorkspaceTabStatusDocs(next.strip.tabs, catalog.groupedUi.screens, catalog.pluginDocs, catalog.groupedUi.sidebarItems, extraDocKeys)

      const nextHasPrimary = next.strip.tabs.some((t) => t.key === primaryKey)
      if (primaryTarget.kind === 'group' && !nextHasPrimary) {
        const neighbor = resolveWorkspaceTabTarget(next, next.strip.activeKey)
        const fallback = neighbor ?? this.resolveSolePrunedTabFallback(primaryTarget, catalog) ?? { kind: 'profiles' }
        this.store.navActions.openTarget(fallback, { history: 'replace', focus: false })
        if (!prevHadPrimary) this.notifyMissingSplitGroup(primaryTarget.groupId)
      } else if ((!primaryChangedInBatch && prevHadPrimary && !nextHasPrimary && !isUnseenInitialConvDeepLink) || (primarySoftPruned && !nextHasPrimary && (prevHadPrimary || this.tabs.bootSceneKeys.has(primaryKey)))) {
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
    const fallback = standby ?? defaultSpaceTarget('conversations', this.buildSpaceTargetInput(catalog)) ?? (primary.kind === 'group' ? { kind: 'profiles' as const } : null)
    if (fallback && !isSameResolvedTarget(fallback, primary)) {
      this.emitWorkspaceTabsState(next)
      this.store.navActions.openTarget(fallback, { history: 'replace' })
      return
    }
    this.emitWorkspaceTabsState(seedSinglePreviewWorkspaceTab(primary, catalog, { fixed: true, recentlyClosed: next.recentlyClosed, dynamicMetaByKey: this.tabs.dynamicMeta }))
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
    const vetoed: string[] = []
    const collect = (key: string, ok: boolean): void => { if (ok) allowed.add(key); else vetoed.push(key) }
    const pending: Array<Promise<{ key: string; ok: boolean }>> = []
    for (const key of keys) {
      const result = this.checkCloseGuard('primary', key)
      if (typeof result === 'boolean') collect(key, result)
      else if (result !== undefined) pending.push(result.then((ok) => ({ key, ok })))
    }
    if (pending.length === 0) { onSettled(allowed, vetoed); return }
    void Promise.all(pending).then((results) => {
      for (const { key, ok } of results) collect(key, ok)
      onSettled(allowed, vetoed)
    }).catch(() => onAsyncError?.())
  }

  private finalizeGuardedClose(allowedKeys: ReadonlySet<string>, vetoedKeys: ReadonlyArray<string>, fallbackActiveKey?: string): void {
    if (this.disposed || !this.store.getAuthenticated()) return
    this.store.runInBatch(() => {
      if (allowedKeys.size > 0) {
        const cur = this.getState()
        const catalog = this.buildCatalog()
        const next = closeWorkspaceTabSet(cur, allowedKeys, catalog, this.snapshotRightByKey(), this.tabs.dynamicMeta, fallbackActiveKey)
        if (next !== cur) this.commitAfterClose(cur.strip.activeKey, next, catalog)
        for (const k of allowedKeys) this.forgetTabRightStage(k)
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
    const dirty = this.getRightStageDirtyKeys()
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
    // Re-evaluate surviving references after each close. Two groups can own the same draft.
    if (closable.some((key) => key.startsWith('group:'))) {
      const requested = closable.map((key) => ({ key, guard: this.tabs.closeGuards.primary.get(key) }))
      void (async () => {
        for (const { key, guard } of requested) {
          if (this.disposed || !this.store.getAuthenticated()) return
          if (!this.getState().strip.tabs.some((tab) => tab.key === key)) continue
          if (guard !== this.tabs.closeGuards.primary.get(key)) return
          const result = this.checkCloseGuard('primary', key)
          if (result === undefined) return
          const allowed = typeof result === 'boolean' ? result : await result
          if (guard !== this.tabs.closeGuards.primary.get(key)) return
          if (!allowed || guard?.canCommit?.() === false) { this.activateTab(key); return }
          this.finalizeGuardedClose(new Set([key]), [], opts?.fallbackActiveKey)
        }
      })()
      return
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
    opts?: { force?: boolean; fallbackActiveKey?: string },
  ): void => {
    const requested = new Set(keys)
    const live = new Map(this.store.getRightStage().tabs.filter((frame) => requested.has(rightStageFrameKey(frame))).map((frame) => [rightStageFrameKey(frame), frame]))
    const targets = [...requested].filter((key) => live.has(key))
    const stillOpen = (key: string) => this.store.getRightStage().tabs.includes(live.get(key)!)
    if (targets.length === 0) return
    const apply = (allowed: ReadonlySet<string>): void => {
      const current = this.store.getRightStage()
      const next = closeRightStageTabSet(current, new Set([...allowed].filter(stillOpen)), opts?.fallbackActiveKey)
      if (next !== current) this.store.patchNav({ rightStage: next })
    }
    if (opts?.force === true) { apply(new Set(targets)); return }
    void (async () => {
      const allowed = new Set<string>()
      let vetoed: string | undefined
      for (const key of targets) {
        if (this.disposed || !this.store.getAuthenticated()) return
        if (!stillOpen(key)) continue
        const check = this.checkCloseGuard('split', key)
        if (check === undefined) break
        const allowedToClose = typeof check === 'boolean' ? check : await check
        if (allowedToClose) allowed.add(key)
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
    const rightFrameKeys = this.store.getRightStage().tabs
      .filter((frame) => isDuplicateOfPrimaryTarget(frame, resolved, this.store.getGroupedUi().screens))
      .map(rightStageFrameKey)
    // Split frames go through the same close guards as `×` unless the caller forces it.
    this.guardedCloseRightTabs(rightFrameKeys, opts)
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
    if (!moved || moved.kind === 'group' || nav.primaryTarget.kind === 'group' || (!isActive && isDuplicateOfPrimaryTarget(moved, nav.primaryTarget, this.store.getGroupedUi().screens))) return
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
      if (isActive) {
        this.lockedAutoCollapsed = false
        baseStage = nav.rightLocked ? nav.rightStage : excludePrimaryTargetFrame(this.takeRememberedRightStage(nextTabs.strip.activeKey, fallback!).stage, fallback!, this.primaryFrameExclusion())
      }
      if (nextTabs !== state) this.setWorkspaceTabs(nextTabs)
      const movedFrame = annotateRightStageFrame(moved, this.store.getGroupedUi().screens)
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
    const state = this.getState()
    const targetKey = key ?? state.strip.activeKey
    const tab = state.strip.tabs.find((t) => t.key === targetKey)
    if (!tab || tab.fixed === true || targetKey.startsWith('group:') || this.store.getPrimaryTarget().kind === 'group') return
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
    if (outgoingPrimary.kind === 'group') return
    const outgoingKey = state.strip.activeKey !== '' ? state.strip.activeKey : this.tabKeyOf(outgoingPrimary)
    const nextTabs = replaceWorkspaceTab(state, outgoingKey, incomingPrimary, this.buildCatalog(), {
      mode: 'pinned', dynamicMetaByKey: this.tabs.dynamicMeta, dirtyStandbyTabKeys: this.collectDirtyStandbyTabKeys(state),
    })
    const nextRightStage = replaceRightStageTab(
      nav.rightStage, frameKey,
      annotateRightStageFrame(outgoingPrimary, this.store.getGroupedUi().screens),
      { mode: 'pinned' },
    )
    const incomingKey = this.tabKeyOf(incomingPrimary)
    this.store.runInBatch(() => {
      if (outgoingKey !== incomingKey) this.forgetTabRightStage(outgoingKey)
      this.forgetTabRightStage(incomingKey)
      this.lockedAutoCollapsed = false
      if (nextTabs !== state) this.setWorkspaceTabs(nextTabs)
      this.store.patchNav({
        primaryTarget: incomingPrimary, rightStage: nextRightStage, rightCollapsed: false, rightMaximized: false,
        focusedPanel: 'primary', workbenchParams: null,
        ...(nav.focusMode ? { focusMode: false, focusModeSnapshot: null } : {}),
      })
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
    if (this.disposed || !this.store.getAuthenticated()) return
    const group = this.normalizeSplitGroup(this.newGroup(targets, 'tiled', title))
    if (group) this.installGroup(group, [])
  }

  private isOpenGroup(id: string): boolean {
    const key = `group:${id}`
    return !this.tabs.inFlight.primary.has(key) && this.getState().strip.tabs.some((tab) => tab.key === key)
  }

  // Move references without running editor close handlers or recording a close.
  private detachTabs(keys: readonly string[]): void {
    const catalog = this.buildCatalog()
    let state = this.getState()
    for (const key of keys) {
      state = detachWorkspaceTab(state, key, catalog, this.tabs.dynamicMeta)
    }
    this.setWorkspaceTabs(state)
  }

  private installGroup(group: WorkspaceGroup, keys: readonly string[], index?: number): void {
    // Workbench drafts live in the mounted panel, unlike retained screen editors.
    if (this.store.getRightStage().tabs.some((frame) => frame.kind === 'workbench' && this.isRightTabDirty(rightStageFrameKey(frame)))) {
      this.notifyDirtyRightFrameBlocked()
      return
    }
    this.store.runInBatch(() => {
      const splitGroups = { ...this.store.getStateInternal().splitGroups, [group.id]: group }
      this.store.commitInternal({ splitGroups })
      this.store.navActions.openTarget({ kind: 'group', groupId: group.id }, {
        history: keys.includes(this.getState().strip.activeKey) ? 'replace' : 'push', tabMode: 'pinned',
      })
      this.detachTabs(keys)
      if (index !== undefined) this.reorderTab(`group:${group.id}`, index)
    })
  }

  groupWorkspaceTabs = (keys: readonly string[], mode: WorkspaceGroup['mode'], groupId?: string, extra: readonly RightStageFrame[] = []): void => {
    if (this.disposed || !this.store.getAuthenticated()) return
    const state = this.getState()
    const existing = groupId === undefined ? undefined : this.store.getStateInternal().splitGroups[groupId]
    if (groupId !== undefined && (!existing || !this.isOpenGroup(groupId))) return
    const selected = new Set(keys)
    const ordered = state.strip.tabs.filter((tab) => selected.has(tab.key))
    if (ordered.length !== selected.size || (!ordered.length && !extra.length)) return
    const stages = this.snapshotRightByKey()
    const nav = this.store.getNavSlice()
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
    const screens = this.store.getGroupedUi().screens
    const active = ordered.findIndex((tab) => tab.key === state.strip.activeKey)
    const candidate = existing ? changeMembers(existing, frames, undefined, screens) : this.newGroup(frames, mode, ordered[0]?.label)
    if (!existing && active >= 0) candidate.focusedId = candidate.panes[active]!.id
    const group = this.normalizeSplitGroup(candidate)
    if (!group) return
    const members = new Set(group.panes.map((pane) => paneObjectKey(pane.target, screens)))
    if (frames.some((frame) => !members.has(paneObjectKey(frame, screens)))) return
    const index = !existing && ordered.length ? state.strip.tabs.indexOf(ordered[0]!) : undefined
    this.installGroup(group, [...selected], index)
  }

  // Plan every promotion before changing either owner. A companion needs a group host.
  private restorePanes(group: WorkspaceGroup, panes: WorkspaceGroup['panes'], remaining: WorkspaceGroup | null, focusId: string): boolean {
    const catalog = this.buildCatalog()
    const groupKey = `group:${group.id}`
    const state = this.getState()
    const index = state.strip.tabs.findIndex((tab) => tab.key === groupKey)
    const targets = panes.map((pane) => rightStageFrameAsResolvedTarget(pane.target))
    const focused = targets[panes.findIndex((pane) => pane.id === focusId)]
    if (!focused || index < 0 || this.tabs.inFlight.primary.has(groupKey)) return false
    const keys = new Set<string>()
    let next = state
    for (const target of targets) {
      if (!target || isWorkspaceTargetPruned(target, catalog)) return false
      const key = this.tabKeyOf(target)
      if (this.tabs.inFlight.primary.has(key) || keys.has(key)) return false
      if (target.kind === 'screen' && this.isRightTabDirty(rightStageFrameKey(annotateRightStageFrame(target, catalog.groupedUi.screens)))) {
        this.notifyDirtyRightFrameBlocked()
        return false
      }
      keys.add(key)
      // A page already open outside the group owns its current route and parameters.
      next = state.strip.tabs.some((tab) => tab.key === key)
        ? pinWorkspaceTab(next, key)
        : syncWorkspacePrimaryTarget(next, target, catalog, { mode: 'pinned', dynamicMetaByKey: this.tabs.dynamicMeta })
    }
    const active = state.strip.activeKey === groupKey
    const anchor = active ? this.tabKeyOf(focused) : state.strip.activeKey
    next = activateWorkspaceTab(next, anchor, catalog, this.tabs.dynamicMeta)
    return this.store.runInBatch(() => {
      this.setWorkspaceTabs(next)
      if (active) this.store.navActions.openTarget(focused, { tabMode: 'pinned', history: remaining ? 'push' : 'replace' })
      if (remaining) {
        const splitGroups = { ...this.store.getStateInternal().splitGroups, [group.id]: remaining }
        this.store.commitInternal({ splitGroups })
      } else this.detachTabs([groupKey])
      let position = index + (remaining ? 1 : 0)
      for (const key of keys) {
        if (!state.strip.tabs.some((tab) => tab.key === key)) this.reorderTab(key, position++)
      }
      return true
    })
  }

  dissolveGroup = (groupId: string): void => {
    if (this.disposed || !this.store.getAuthenticated() || !this.isOpenGroup(groupId)) return
    const group = this.store.getStateInternal().splitGroups[groupId]
    if (group) this.restorePanes(group, group.panes, null, group.focusedId)
  }

  private shrinkGroup(group: WorkspaceGroup, remaining: WorkspaceGroup | null): void {
    if (remaining?.panes.length === 1 && this.restorePanes(group, remaining.panes, null, remaining.focusedId)) return
    if (!remaining) {
      const key = `group:${group.id}`
      if (this.getState().strip.activeKey !== key) this.detachTabs([key])
    }
    const splitGroups = { ...this.store.getStateInternal().splitGroups }
    if (remaining) splitGroups[group.id] = remaining
    else delete splitGroups[group.id]
    this.store.commitInternal({ splitGroups })
  }

  transferGroupPane = (groupId: string, paneId: string, toGroupId: string): void => {
    if (this.disposed || !this.store.getAuthenticated() || groupId === toGroupId || !this.isOpenGroup(groupId) || !this.isOpenGroup(toGroupId)) return
    const groups = this.store.getStateInternal().splitGroups
    const source = groups[groupId]
    const destination = groups[toGroupId]
    const pane = source?.panes.find((item) => item.id === paneId)
    if (!source || !destination || !pane) return
    const screens = this.store.getGroupedUi().screens
    const targetKey = paneObjectKey(pane.target, screens)
    if (this.tabs.inFlight.primary.has(targetKey)) return
    const next = this.normalizeSplitGroup(changeMembers(destination, [pane.target], undefined, screens))
    if (!next || next.panes.length < destination.panes.length) return
    const focused = next.panes.find((item) => item.id === next.focusedId)
    if (!focused || paneObjectKey(focused.target, screens) !== targetKey) return
    const remaining = pruneSplitGroupPanes(source, (frame) => frame === pane.target)
    const replacesActive = !remaining && this.getState().strip.activeKey === `group:${groupId}`
    this.store.runInBatch(() => {
      this.store.commitInternal({ splitGroups: { ...groups, [toGroupId]: next } })
      this.store.navActions.openTarget({ kind: 'group', groupId: toGroupId }, {
        history: replacesActive ? 'replace' : 'push', tabMode: 'pinned',
      })
      this.shrinkGroup(source, remaining)
    })
  }

  updateSplitGroup = (group: WorkspaceGroup): void => {
    if (this.disposed || !this.store.getAuthenticated()) return
    const groups = this.store.getStateInternal().splitGroups
    if (!Object.hasOwn(groups, group.id)) return
    const previous = groups[group.id]!
    const next = this.normalizeSplitGroup({ ...group, title: group.title.trim() || previous.title })
    if (!next && group.panes.length > 0) return
    if (!next || next.panes.length < previous.panes.length) {
      this.store.runInBatch(() => this.shrinkGroup(previous, next))
    } else this.store.commitInternal({ splitGroups: { ...groups, [group.id]: next } })
  }

  floatPage = (target: RightStageFrame, groupId?: string): void => {
    if (this.disposed || !this.store.getAuthenticated()) return
    const { floatingPages, splitGroups } = this.store.getStateInternal()
    const screens = this.store.getGroupedUi().screens
    const key = paneObjectKey(target, screens)
    const existing = floatingPages.find((page) => paneObjectKey(page.target, screens) === key)
    const group = groupId ? splitGroups[groupId] : undefined
    const member = group?.panes.find((pane) => paneObjectKey(pane.target, screens) === key)
    if (groupId && (!member || !this.isOpenGroup(groupId))) return
    const remaining = group && pruneSplitGroupPanes(group, (frame) => frame === member?.target)
    const state = this.getState()
    const source = group ? `group:${group.id}` : key
    const index = state.strip.tabs.findIndex((tab) => tab.key === source)
    if (this.tabs.inFlight.primary.has(source) || state.strip.tabs[index]?.fixed) return
    const right = this.store.getRightStage().tabs.find((frame) => paneObjectKey(frame, screens) === key)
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
      if (right) this.guardedCloseRightTabs([rightStageFrameKey(right)], { force: true })
      if (index >= 0 && !remaining) {
        const catalog = this.buildCatalog()
        const next = detachWorkspaceTab(state, source, catalog, this.tabs.dynamicMeta)
        this.commitAfterClose(state.strip.activeKey, next, catalog)
      }
      if (group) this.shrinkGroup(group, remaining ?? null)
    })
  }

  restoreFloatingPage = (id: string): void => {
    const { floatingPages, splitGroups } = this.store.getStateInternal()
    const page = floatingPages.find((win) => win.id === id)
    if (!page || this.disposed || !this.store.getAuthenticated()) return
    const group = page.groupId && this.isOpenGroup(page.groupId) ? splitGroups[page.groupId] : undefined
    const target = rightStageFrameAsResolvedTarget(page.target)
    const screens = this.store.getGroupedUi().screens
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
    const primary = this.store.getPrimaryTarget()
    if (this.disposed || !this.store.getAuthenticated() || primary.kind !== 'group') return false
    const group = this.store.getStateInternal().splitGroups[primary.groupId]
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
    this.hydratedFromStorage = this.hydratedPluginsReconciled = false
    this.conversationsLoaded = this.pluginsLoaded = this.rightMemoryChanged = this.lockedAutoCollapsed = false
    this.knownConversationIds = undefined
    this.knownConvIdsBeforeStandby = null
    this.clearCatalogTracking()
  }

  resetOnLogoutState(): void {
    const prev = this.getState()
    const hadState = prev.strip.tabs.length > 0 || prev.strip.activeKey !== '' || prev.recentlyClosed.length > 0 || Object.keys(prev.targetByKey).length > 0
    this.tabs.rightMemory.clear()
    this.tabs.clearPerTabTransient()
    if (this.store.getStateInternal().rightTabMeta.size > 0) this.store.commitInternal({ rightTabMeta: new Map() })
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
