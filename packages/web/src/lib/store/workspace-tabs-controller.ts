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
  detachWorkspaceTab,
  hasPersistedWorkspaceTabsChanged,
  isPluginRightStageFramePruned,
  isRightStageFramePruned,
  isRightStageFrameSoftPruned,
  isWorkspaceTabKeyPruned,
  isWorkspaceTabKeySoftPruned,
  isWorkspaceTargetPruned,
  pinWorkspaceTab,
  updateScreenPreviews,
  pruneClosedEntryRight,
  reconcileWorkspaceTabsCatalog,
  rekeyPreCatalogScreenTabs,
  reopenClosedWorkspaceTab,
  reorderWorkspaceTab,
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
  activateRightStageTab,
  activeRightStageFrame,
  annotateRightStageFrame,
  closeRightStageTabSet,
  isDuplicateOfPrimaryTarget,
  isSameRightStageFrame,
  openRightStageTab,
  pruneRightStageFrames,
  mapRememberedStages,
  rekeyRightStageDocFrames,
  rightStageFrameAsResolvedTarget,
  rightStageFrameKey,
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
import { isInlineRightStageViewport, isSameResolvedTarget, resolveTargetString, type FocusedPanel, type ResolvedTarget } from '../types.js'
import {
  hydrateTabRightMemoryFromScene,
  hydrateWorkspaceTabsFromScene,
  resolveHomeLandingFromScene,
  saveWorkspaceScene,
  type BootSceneResolution,
  type HomeLandingSceneCandidate,
  type WorkspaceSceneSnapshot,
} from '../workspace-scene-model.js'
import { currentPlacement, transferToRight, transitionPrimary, type Ownership, type PrimaryOpenIntent } from '../workspace-transition.js'
import type { NavigationChange } from './types.js'
import { shallowEqualObj, type HelmxZustandState } from './zustand-state.js'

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
  constructor(public owner: Ownership = { memory: new Map(), autoCollapsed: false }) {}

  readonly dynamicMeta = new Map<string, ScreenTabMetaUpdate>()
  readonly conversationEditors = { primary: new Map<number, () => boolean>(), split: new Map<number, () => boolean>() }
  readonly closeGuards = { primary: new Map<string, TabCloseGuard>(), split: new Map<string, ScreenBeforeTabCloseHandler>() }
  readonly inFlight = { primary: new Map<string, { edited: boolean }>(), split: new Map<string, { edited: boolean }>() }
  readonly preCatalogUnpinnedScreens = new Set<string>()
  readonly bootSceneKeys = new Set<string>()
  readonly sessionNavigatedKeys = new Set<string>()

  rekey(rekeyed: ReadonlyMap<string, string>): void {
    for (const [oldKey, newKey] of rekeyed) {
      if (this.bootSceneKeys.delete(oldKey)) this.bootSceneKeys.add(newKey)
      if (this.sessionNavigatedKeys.delete(oldKey)) this.sessionNavigatedKeys.add(newKey)
      migrateMapKey(this.owner.memory, oldKey, newKey)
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

  constructor(
    private readonly store: HelmxExternalStore,
    private bootSceneSnapshot: WorkspaceSceneSnapshot | undefined,
    bootResolution?: BootSceneResolution,
  ) {
    this.tabs = new TabSideTables({
      memory: bootResolution?.tabRightMemory ?? hydrateTabRightMemoryFromScene(bootSceneSnapshot),
      autoCollapsed: false, suspended: bootResolution?.suspendedLockedRight,
    })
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
    if (next === this.workspace) return
    // A forced close can be followed by a same-key reopen in the very same batch.
    for (const key of this.tabs.inFlight.primary.keys()) {
      if (!next.strip.tabs.some(tab => tab.key === key)) this.tabs.inFlight.primary.delete(key)
    }
    this.store.commitInternal({ workspaceTabs: next })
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

  private forgetTabRightStage(tabKey: string): void {
    if (this.tabs.owner.memory.delete(tabKey)) this.rightMemoryChanged = true
  }

  // All companion owners participate in directory updates, including a locked
  // panel parked behind a group. Only live frames project into navigation.
  private mapStages(transform: (stage: RightStageState) => RightStageState, drop?: (owner: string) => boolean): void {
    const { owner } = this.tabs
    if (mapRememberedStages(owner.memory, transform, drop)) this.rightMemoryChanged = true
    const parked = owner.suspended
    if (parked) {
      const stage = transform(parked.stage)
      if (stage !== parked.stage) {
        owner.suspended = stage.tabs.length ? { ...parked, stage } : undefined
        this.rightMemoryChanged = true
      }
    }
    const { rightStage } = this.state.nav
    const stage = transform(rightStage)
    if (stage !== rightStage) this.store.patchNav({ rightStage: stage })
  }

  pruneConversationFromRightStages = (id: number): void => {
    this.store.runInBatch(() => this.mapStages(stage => pruneRightStageFrames(stage, frame => rightStageFrameConversationId(frame) === id), key => key === `c/${id}`))
  }

  getRememberedRightFrames(): Pick<HelmxZustandState, 'rememberedRightConversationIds' | 'rememberedRightDrafts'> {
    const drafts: RightStageScreenFrame[] = []
    const ids = new Set<number>()
    const missingDraftKeys = new Set(this.getRightStageDirtyKeys())
    for (const frame of this.state.nav.rightStage.tabs) missingDraftKeys.delete(rightStageFrameKey(frame))
    const stages = [...this.tabs.owner.memory.values(), ...(this.tabs.owner.suspended ? [this.tabs.owner.suspended] : [])]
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
        const ownerKey = [...this.tabs.owner.memory].find(([, entry]) => entry.stage.tabs.includes(draft))?.[0]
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
    const primaryChanged = !isSameResolvedTarget(prevPrimary, target)
    const state = this.workspace
    if (opts.fresh && !primaryChanged && !intent.replaceTarget && intent.mode === 'pinned') {
      this.tabs.preCatalogUnpinnedScreens.delete(incomingTabKey)
      this.commitPrimary(target, intent, pinWorkspaceTab(state, incomingTabKey))
      return
    }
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

    this.commitPrimary(target, intent, next, replaceTabKey, replacement)
  }

  private commitPrimary(
    target: ResolvedTarget, intent: PrimaryOpenIntent, next: WorkspaceTabsControllerState,
    replaceTabKey?: string, replacement?: Pick<HelmxZustandState, 'splitGroups' | 'floatingPages'>,
  ) {
    const transition = transitionPrimary(this.state.nav, target, intent, this.tabs.owner, {
      screens: this.screens, protectedKeys: this.getRightStageDirtyKeys(), inline: isInlineRightStageViewport(), replace: replaceTabKey,
    })
    this.commitLayout({ ...transition, tabs: next }, replacement)
  }

  private commitLayout(
    { tabs, patch, next }: { tabs: WorkspaceTabsControllerState; patch: NavigationChange; next: Ownership },
    replacement?: Pick<HelmxZustandState, 'splitGroups' | 'floatingPages'>,
  ): void {
    this.store.runInBatch(() => {
      const previous = this.tabs.owner
      this.rightMemoryChanged ||= next.memory !== previous.memory || next.suspended !== previous.suspended
      this.tabs.owner = next
      if (replacement) this.store.commitInternal(replacement)
      this.setWorkspaceTabs(tabs)
      this.store.patchNav(patch)
    })
  }

  pruneDeletedConversation = (conversationId: number): void => {
    this.store.runInBatch(() => {
      this.store.uiState.evictScope(`conv:${conversationId}`)
      this.knownConversationIds?.delete(conversationId)
      this.pruneConversationFromRightStages(conversationId)
      this.mapGroups((group) => pruneSplitGroupPanes(group, (frame) => rightStageFrameConversationId(frame) === conversationId))
      const cur = this.workspace
      const recentlyClosed = cur.recentlyClosed.filter(entry => entry.key !== `c/${conversationId}`)
        .map(entry => pruneClosedEntryRight(entry, frame => rightStageFrameConversationId(frame) === conversationId))
      if (!sameList(cur.recentlyClosed, recentlyClosed)) this.setWorkspaceTabs({ ...cur, recentlyClosed })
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
    if (previous.splitGroups !== next.splitGroups && this.tabs.owner.memory.size) {
      const owners = new Set(next.workspaceTabs.strip.tabs.map((tab) => tab.key))
      for (const group of Object.values(next.splitGroups)) {
        for (const { target } of group.panes) {
          const page = rightStageFrameAsResolvedTarget(target)
          if (page) owners.add(this.tabKeyOf(page))
        }
      }
      for (const key of this.tabs.owner.memory.keys()) if (!owners.has(key)) this.forgetTabRightStage(key)
    }
    const { nav } = next
    const placementChanged = nav.primaryTarget !== previous.nav.primaryTarget || nav.rightStage !== previous.nav.rightStage ||
      nav.rightCollapsed !== previous.nav.rightCollapsed || nav.rightMaximized !== previous.nav.rightMaximized || nav.rightLocked !== previous.nav.rightLocked
    if (!this.rightMemoryChanged && !placementChanged && previous.splitGroups === next.splitGroups && !hasPersistedWorkspaceTabsChanged(previous.workspaceTabs, next.workspaceTabs)) return
    this.rightMemoryChanged = false
    saveWorkspaceScene(this.store.uiState, {
      workspaceTabs: next.workspaceTabs,
      tabRightMemory: this.tabs.owner.memory,
      activePrimaryTarget: nav.primaryTarget,
      activeRightStage: currentPlacement(nav),
      rightLocked: nav.rightLocked,
      suspendedLockedRight: this.tabs.owner.suspended,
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

  private snapshotRightByKey(): Map<string, RememberedTabRightStage> {
    const nav = this.state.nav
    const map = new Map(this.tabs.owner.memory)
    const activeKey = this.tabKeyOf(nav.primaryTarget)
    const eff = currentPlacement(nav, true)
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
    this.mapStages(stage => pruneRightStageFrames(stage, prune), key => {
      if (key.startsWith('c/')) return first ? isWorkspaceTabKeyPruned(key, catalog) : deleted.has(Number(key.slice(2)))
      return (checkPlugins && isWorkspaceTabKeyPruned(key, catalog)) || (!!checkSoft && isWorkspaceTabKeySoftPruned(key, catalog, soft))
    })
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
    const rightLockedChanged = prev.nav.rightLocked !== current.nav.rightLocked

    if (rightLockedChanged && !current.nav.rightLocked) {
      this.tabs.owner.autoCollapsed = false
      this.forgetTabRightStage(this.tabKeyOf(current.nav.primaryTarget))
    } else if (this.tabs.owner.autoCollapsed && isSameResolvedTarget(prev.nav.primaryTarget, current.nav.primaryTarget) && rightStageChanged) {
      this.tabs.owner.autoCollapsed = false
    }

    const uiPrefsChanged = prev.prefs.uiPreferences !== current.prefs.uiPreferences
    const domainChanged =
      prev.splitGroups !== current.splitGroups || prev.nav.primaryTarget !== current.nav.primaryTarget || prev.homeLandingPending !== current.homeLandingPending ||
      conversationsChanged || prev.conversationBackground !== current.conversationBackground ||
      pluginsChanged || uiPrefsChanged ||
      prev.profilesSlice !== current.profilesSlice || prev.loadErrors['assets:profiles'] !== current.loadErrors['assets:profiles'] ||
      prev.prefs.locale !== current.prefs.locale || prev.prefs.localePreference !== current.prefs.localePreference ||
      rightStageChanged || prev.nav.rightMaximized !== current.nav.rightMaximized || rightLockedChanged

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
        this.mapStages(stage => rekeyRightStageDocFrames(stage, screens).stage)
        if (screensChanged) {
          this.mapGroups((group) => {
            if (!group.panes.some(({ target }) => target.kind === 'screen')) return group
            const next = normalizeSplitGroup(group, screens)
            if (!next || next.panes.length !== group.panes.length) return next
            return group.panes.every(({ id, target }, i) => id === next.panes[i]!.id && isSameRightStageFrame(target, next.panes[i]!.target)) ? group : next
          })
          catalog.splitGroups = this.state.splitGroups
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
        next = updateScreenPreviews(next, screens, catalog.groupedUi.sidebarItems, catalog.sidebarViews, this.tabs.preCatalogUnpinnedScreens)
        this.tabs.preCatalogUnpinnedScreens.clear()
      }

      if (uiPrefsChanged && catalog.groupedUi.screens.length > 0) {
        next = updateScreenPreviews(next, screens, catalog.groupedUi.sidebarItems, catalog.sidebarViews)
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

  editorChanged(panel: FocusedPanel, key: string): void {
    // Dirty is a level, not an edit revision. Invalidate the approval but keep
    // the reservation until its dialog settles, so another click cannot stack one.
    const pending = this.tabs.inFlight[panel].get(key)
    if (pending) pending.edited = true
    if (panel !== 'primary') return
    for (const [owner, request] of this.tabs.inFlight.primary) {
      if (!owner.startsWith('group:')) continue
      const group = this.state.splitGroups[owner.slice(6)]
      if (group?.panes.some(pane => paneObjectKey(pane.target, this.screens) === key)) request.edited = true
    }
  }

  // Capture both the editor registration and the instance. A document key alone
  // survives a force-close, a rename, and a later visit to the same location.
  private closeRequest(panel: FocusedPanel, key: string) {
    const session = this.tabs
    const pending = session.inFlight[panel]
    const guard: TabCloseGuard | undefined = session.closeGuards[panel].get(key)
    const metadata = () => (panel === 'primary' ? session.dynamicMeta : this.state.rightTabMeta).get(key)
    const instance = () => panel === 'primary' ? this.workspace.targetByKey[key]
      : this.state.nav.rightStage.tabs.find(frame => rightStageFrameKey(frame) === key)
    const editor = instance()
    const meta = metadata()
    const token = { edited: false }
    const current = () => {
      if (token.edited || !this.live || session !== this.tabs || pending.get(key) !== token) return false
      if (session.closeGuards[panel].get(key) !== guard || editor !== instance()) return false
      // A guard can finish saving and renaming the same editor before resolving.
      const latest = metadata()
      return latest === meta || (guard !== undefined && meta?.dirty === true && latest?.dirty === false)
    }
    const ask = () => {
      if (pending.has(key) || !editor) return
      pending.set(key, token)
      if (!current()) return
      try {
        const result = guard ? guard() : true
        return isThenable(result) ? Promise.resolve(result).then(ok => ok === true, () => false) : result === true
      } catch { return false }
    }
    const release = () => { if (pending.get(key) === token) pending.delete(key) }
    return { key, ask, current, release, guard }
  }

  // Independent primary editors may answer concurrently. Keep their reservations
  // until the last answer so an early approval cannot close a replacement editor.
  private runCloseGuards(keys: readonly string[], commit: (allowed: ReadonlySet<string>, vetoed: string[]) => void): void {
    const requests = keys.map(key => this.closeRequest('primary', key))
    type Answer = [typeof requests[number], boolean]
    const answered: Answer[] = []
    const pending: Promise<Answer>[] = []
    for (const request of requests) {
      const answer = request.ask()
      if (typeof answer === 'boolean') answered.push([request, answer])
      else if (answer) pending.push(answer.then<Answer>(ok => [request, ok]))
    }
    const settle = (asyncAnswers: Answer[] = []) => {
      const allowed = new Set<string>()
      const vetoed: string[] = []
      for (const [request, ok] of [...answered, ...asyncAnswers]) {
        if (!request.current()) continue
        if (ok) allowed.add(request.key)
        else vetoed.push(request.key)
      }
      for (const request of requests) request.release()
      if (allowed.size || vetoed.length) commit(allowed, vetoed)
    }
    if (pending.length) void Promise.all(pending).then(settle)
    else settle()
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
      this.store.runInBatch(() => {
        if (owner !== this.workspace.strip.activeKey) this.activateTab(owner)
        this.store.navActions.activateRightTab(rightStageFrameKey(draft))
        this.notifyDirtyRightFrameBlocked()
      })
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

  private removeRightTabs(keys: readonly string[], fallback?: string, veto?: string): void {
    const { rightStage } = this.state.nav
    const remaining = closeRightStageTabSet(rightStage, new Set(keys), fallback)
    for (const key of keys) this.tabs.inFlight.split.delete(key)
    if (veto) this.store.patchNav({ rightStage: activateRightStageTab(remaining, veto), rightCollapsed: false })
    else if (remaining !== rightStage) this.store.patchNav({ rightStage: remaining })
  }

  private async closeInOrder(panel: FocusedPanel, keys: readonly string[], fallback?: string): Promise<void> {
    const requests = Array.from(new Set(keys), key => this.closeRequest(panel, key))
    const allowed: typeof requests = []
    let vetoed: typeof requests[number] | undefined
    try {
      for (const request of requests) {
        const result = request.ask()
        if (result === undefined) break
        const ok = typeof result === 'boolean' ? result : await result
        if (!request.current()) break
        if (panel === 'primary') {
          // Commit each group before asking about the next editor's surviving owners.
          request.release()
          if (!ok || request.guard?.canCommit?.() === false) return this.activateTab(request.key)
          this.finalizeGuardedClose(new Set([request.key]), [], fallback)
        } else if (ok) allowed.push(request)
        else { vetoed = request; break }
      }
      if (panel === 'split') {
        const keys = allowed.filter(r => r.current()).map(r => r.key)
        this.removeRightTabs(keys, fallback, vetoed?.current() ? vetoed.key : undefined)
      }
    } finally {
      for (const request of requests) request.release()
    }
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
    this.store.runInBatch(() => {
      this.closeTab(this.tabKeyOf(resolved), opts)
      const rightFrameKeys = this.state.nav.rightStage.tabs
        .filter(frame => isDuplicateOfPrimaryTarget(frame, resolved, this.screens))
        .map(rightStageFrameKey)
      // Split frames go through the same close guards as `×` unless the caller forces it.
      this.close('split', rightFrameKeys, opts)
    })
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
      if (reopened.right?.stage.tabs.length) {
        const { stage, collapsed, maximized } = reopened.right
        setRememberedTabRightStage(this.tabs.owner.memory, reopened.key, stage, collapsed, maximized, undefined, this.getRightStageDirtyKeys())
        this.rightMemoryChanged = true
      }
      this.setWorkspaceTabs(next)
      if (!isSameResolvedTarget(reopened.target, this.state.nav.primaryTarget)) this.store.navActions.openTarget(reopened.target, { history: 'push', tabMode: 'pinned' })
      else this.pinTab(reopened.key)
    })
  }

  moveTabToRightStage = (key = this.workspace.strip.activeKey): void => this.transfer(key)

  swapWithRightStage = (key?: string): void => {
    const { rightStage, rightOpen, primaryTarget } = this.state.nav
    if (!rightOpen) return
    const frame = key === undefined ? activeRightStageFrame(rightStage) : rightStage.tabs.find(tab => rightStageFrameKey(tab) === key)
    if (!frame || !rightStageFrameAsResolvedTarget(frame) || isDuplicateOfPrimaryTarget(frame, primaryTarget, this.screens)) return
    this.transfer(this.workspace.strip.activeKey, frame)
  }

  private transfer(key: string, swap?: RightStageFrame): void {
    const { strip } = this.workspace
    const { primaryTarget } = this.state.nav
    const tab = strip.tabs.find(item => item.key === key)
    const active = strip.activeKey === key
    if (!tab || primaryTarget.kind === 'group' || key.startsWith('group:')) return
    if (!swap && (tab.fixed || (active && strip.tabs.length === 1))) return
    if (swap) {
      const dirty = primaryTarget.kind === 'conversation' && getComposerDirtySummary().conversationIds.includes(primaryTarget.conversationId)
      if (this.isRightTabDirty(rightStageFrameKey(swap)) || ((tab.dirty || dirty) && !this.tabs.closeGuards.primary.has(key))) {
        return this.notifyDirtyRightFrameBlocked()
      }
    }
    this.runCloseGuards([key], (allowed, vetoed) => {
      if (!allowed.has(key)) {
        if (!active && vetoed.length) this.activateTab(key)
        return
      }
      // The destination or the active primary may have changed while awaiting confirmation.
      const { nav } = this.state
      if (nav.primaryTarget !== primaryTarget || active !== (this.workspace.strip.activeKey === key)) return
      if (swap && this.isRightTabDirty(rightStageFrameKey(swap))) return this.notifyDirtyRightFrameBlocked()
      const plan = transferToRight(nav, this.workspace, this.tabs.owner, key, swap,
        this.buildCatalog(), this.tabs.dynamicMeta, this.getRightStageDirtyKeys())
      if (plan) this.commitLayout(plan)
    })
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
    this.conversationsLoaded = this.pluginsLoaded = this.rightMemoryChanged = false
    this.knownConversationIds = undefined
    this.knownConvIdsBeforeStandby = null
    this.clearCatalogTracking()
  }

  private clearCatalogTracking(): void {
    this.pendingOpen = null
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
