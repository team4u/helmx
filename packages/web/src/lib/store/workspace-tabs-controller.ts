/**
 * Store-owned unified workspace scene & multi-tab controller for HelmxExternalStore.
 * Single owner of `WorkspaceTabsControllerState` and per-tab companion right-stage memory.
 */
import type { SnapshotConversationCoverage } from '@helmx/protocol/browser'
import type { ScreenBeforeTabCloseHandler, ScreenTabMetaUpdate } from '@helmx/ui'
import { assistantTarget } from '../../assistant/personal.js'
import { resetRecoverableDrafts } from '../../conversation/composer-recovery.js'
import { clearPendingComposerInserts } from '../../conversation/composer-inserts.js'
import { getComposerDirtySummary, subscribeComposerDirty } from '../../conversation/composer-dirty.js'
import {
  currentTopic, discardTopic, isStandbyDraftDirty, selectTopic, subscribeDirtyStandbyDrafts, TOPIC_KEY,
} from '../../conversation/agent-standby/standby-drafts.js'
import { createWebTranslator } from '../../i18n/catalog.js'
import { collectViewedScreenTargets } from '../../shell/screen-status-model.js'
import {
  activateWorkspaceTab,
  applyWorkspaceTabDynamicMeta,
  closeWorkspaceTabSet,
  collectMissingWorkspaceTabStatusDocs,
  collectScreenItemStatusDocKeys,
  createEmptyWorkspaceTabsState,
  hasPersistedWorkspaceTabsChanged,
  isWorkspaceTabKeyPruned,
  isWorkspaceTargetPruned,
  pinWorkspaceTab,
  updateScreenPreviews,
  pruneClosedEntryRight,
  reconcileWorkspaceTabsCatalog,
  reconcileWorkspaceTabKeys,
  reopenClosedWorkspaceTab,
  reorderWorkspaceTab,
  resolvePrimaryNewTopicProfileId,
  resolveLockedRightStageForTarget,
  resolveWorkspaceTabGroup,
  resolveWorkspaceTabTarget,
  rightStageFrameConversationId,
  seedSinglePreviewWorkspaceTab,
  syncWorkspacePrimaryTarget,
  targetToWorkspaceTabKey,
  type WorkspaceTabsCatalog,
  type WorkspaceTabsControllerState,
} from '../../shell/workspace-tabs-model.js'
import { TOPIC_TAB, TOPIC_FRAME } from '../target-path-model.js'
import type { HelmxExternalStore } from '../helmx-store.js'
import {
  activateRightStageTab,
  bindRightWorkbenchFrames,
  findRightTab,
  closeRightStageTabSet,
  computeRightStageWindows,
  isDuplicateOfPrimaryTarget,
  excludePrimaryTargetFrame,
  restoreRememberedRightStage,
  openRightStageTab,
  pruneRightStageFrames,
  mapRememberedStages,
  remapFrames,
  rekeyRightStageDocFrames,
  rightStageFrameKey,
  setRememberedTabRightStage,
  trimRememberedStages,
  MAX_REMEMBERED_TAB_RIGHT_STAGES,
  type RememberedTabRightStage,
  type RightStageFrame,
  type RightStageState,
  type RightStageTabMode,
} from '../right-stage-model.js'
import { dirtyRightKeys } from '../workbench-navigation.js'
import { defaultSpaceTarget, type SpaceTargetInput } from '../space-navigation.js'
import { normalizeTabMru } from '../tab-mru.js'
import { isInlineRightStageViewport, isSameResolvedTarget, modalConversationId, primaryPaneVisible, resolveTargetString, type FocusedPanel, type ResolvedTarget } from '../types.js'
import {
  hydrateTabRightMemoryFromScene,
  hydrateWorkspaceTabsFromScene,
  resolveHomeLandingFromScene,
  saveWorkspaceScene,
  type BootSceneResolution,
  type HomeLandingSceneCandidate,
  type WorkspaceSceneSnapshot,
} from '../workspace-scene-model.js'
import { currentPlacement, locateWorkspaceContent, rightLayout, rightStageOwnerKey, transferToRight, transitionPrimary, type Ownership, type PrimaryOpenIntent } from '../workspace-transition.js'
import type { NavigationChange } from './types.js'
import { WorkspaceTabCatalogTracker } from './workspace-tab-catalog.js'
import { shallowEqualObj, type HelmxZustandState } from './zustand-state.js'

function migrateMapKey<V>(map: Map<string, V>, oldKey: string, newKey: string): void {
  const v = map.get(oldKey)
  if (v === undefined) return
  if (!map.has(newKey)) map.set(newKey, v)
  map.delete(oldKey)
}

const sameList = <T>(a: readonly T[], b: readonly T[]): boolean => a.length === b.length && a.every((value, i) => value === b[i])

const isThenable = (v: unknown): v is PromiseLike<boolean> =>
  v !== null && typeof v === 'object' && typeof (v as PromiseLike<boolean>).then === 'function'

type CloseOptions = { force?: boolean }

class TabSideTables {
  constructor(public owner: Ownership = { memory: new Map(), autoCollapsed: false }) {}

  readonly dynamicMeta = new Map<string, ScreenTabMetaUpdate>()
  readonly conversationEditors = { primary: new Map<number, () => boolean>(), split: new Map<number, () => boolean>() }
  readonly closeGuards = { primary: new Map<string, ScreenBeforeTabCloseHandler>(), split: new Map<string, ScreenBeforeTabCloseHandler>() }
  readonly inFlight = { primary: new Map<string, { edited: boolean }>(), split: new Map<string, { edited: boolean }>() }
  readonly preCatalogUnpinnedScreens = new Set<string>()
  readonly bootSceneKeys = new Set<string>()
  readonly catalog = new WorkspaceTabCatalogTracker()
  embeddedTopic?: { owner: string; frame?: string }

  rekey(rekeyed: ReadonlyMap<string, string>): void {
    for (const [oldKey, newKey] of rekeyed) {
      if (this.bootSceneKeys.delete(oldKey)) this.bootSceneKeys.add(newKey)
      migrateMapKey(this.owner.memory, oldKey, newKey)
      migrateMapKey(this.dynamicMeta, oldKey, newKey)
      migrateMapKey(this.closeGuards.primary, oldKey, newKey)
    }
  }
}

export class StoreWorkspaceTabsController {
  private tabs: TabSideTables
  private disposed = false
  private hydratedFromStorage = false
  private pluginsLoaded = false
  private pendingOpen: { target: ResolvedTarget; intent: Pick<PrimaryOpenIntent, 'mode' | 'replaceTarget'> } | null = null
  private readonly unsubscribes: Array<() => void>
  private reconciling = false
  private rightMemoryChanged = false
  private rightStageWindowId = 0

  constructor(
    private readonly store: HelmxExternalStore,
    private bootSceneSnapshot: WorkspaceSceneSnapshot | undefined,
    bootResolution?: BootSceneResolution,
  ) {
    this.tabs = new TabSideTables({
      memory: bootResolution?.tabRightMemory ?? hydrateTabRightMemoryFromScene(bootSceneSnapshot),
      autoCollapsed: false,
    })
    const pin = () => {
      if (!this.live || this.reconciling) return
      this.store.runInBatch(() => {
        this.setWorkspaceTabs(this.applyAutoPinDirty(this.workspace))
        const { previewKey } = this.state.nav.rightStage
        if (previewKey && dirtyRightKeys(this.state).includes(previewKey)) this.store.navActions.pinRightTab(previewKey)
      })
    }
    this.unsubscribes = [subscribeComposerDirty(pin), subscribeDirtyStandbyDrafts(pin)]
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
    if (!this.state.homeLandingPending) this.clearCatalogTracking()
  }

  private tabKeyOf = (target: ResolvedTarget, panel?: FocusedPanel): string => targetToWorkspaceTabKey(target, this.screens, panel)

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

  private forgetTabRightStage(tabKey: string): void {
    if (this.tabs.owner.memory.delete(tabKey)) this.rightMemoryChanged = true
  }

  private mapStages(transform: (stage: RightStageState) => RightStageState, drop?: (owner: string) => boolean): void {
    const { owner } = this.tabs
    const orphaned: RightStageFrame[] = []
    if (mapRememberedStages(owner.memory, transform, drop && (key => {
      if (!drop(key)) return false
      orphaned.push(...transform(owner.memory.get(key)!.stage).tabs)
      return true
    }))) this.rightMemoryChanged = true
    const { rightStage } = this.state.nav
    const stage = this.retainIndependentDrafts(transform(rightStage), orphaned)
    if (stage !== rightStage) this.store.patchNav({ rightStage: stage })
  }

  private hasCompanionDraft = (frame: RightStageFrame, includeTopics = true): boolean =>
    this.isRightTabDirty(rightStageFrameKey(frame)) ||
    (includeTopics && frame.kind === 'agent' && isStandbyDraftDirty(TOPIC_KEY)) ||
    (frame.kind === 'conversation' && this.getConversationDraftPanel(frame.conversationId) === 'split')

  // A remote deletion cannot ask the owner to close its editors. Park independent drafts
  // in the surviving workbench, leaving its current selection intact.
  private retainIndependentDrafts(stage: RightStageState, orphaned: readonly RightStageFrame[]): RightStageState {
    let next = stage
    for (const frame of orphaned) {
      if (!this.hasCompanionDraft(frame) || isDuplicateOfPrimaryTarget(frame, this.state.nav.primaryTarget, this.screens) ||
          next.tabs.some(other => rightStageFrameKey(other) === rightStageFrameKey(frame))) continue
      next = this.openRightFrame(next, frame, 'pinned')
    }
    return next !== stage && stage.activeKey ? activateRightStageTab(next, stage.activeKey) : next
  }

  pruneConversationFromRightStages = (id: number): void => {
    this.store.runInBatch(() => this.mapStages(stage => pruneRightStageFrames(stage, frame => rightStageFrameConversationId(frame) === id), key => key === `c/${id}`))
  }

  getRememberedRightFrames(): Pick<HelmxZustandState, 'rememberedRightConversationIds' | 'rememberedRightDrafts'> {
    const drafts: Array<HelmxZustandState['rememberedRightDrafts'][number]> = []
    const ids = new Set<number>()
    const missingDraftKeys = new Set(dirtyRightKeys(this.state))
    for (const frame of this.state.nav.rightStage.tabs) missingDraftKeys.delete(rightStageFrameKey(frame))
    const stages = this.tabs.owner.memory.values()
    for (const entry of stages) {
      for (const frame of entry.stage.tabs) {
        if (frame.kind === 'conversation') ids.add(frame.conversationId)
        else if ((frame.kind === 'screen' || frame.kind === 'workbench') && missingDraftKeys.delete(rightStageFrameKey(frame))) drafts.push(frame)
      }
    }
    return { rememberedRightDrafts: drafts, rememberedRightConversationIds: [...ids].sort((a, b) => a - b) }
  }

  setWorkbenchLock(locked: boolean): void {
    const { nav } = this.state
    const key = this.tabKeyOf(nav.primaryTarget)
    if (locked) {
      if (!nav.rightStage.tabs.length || nav.rightLocked) return
      const id = nav.primaryTarget.kind === 'conversation' ? nav.primaryTarget.conversationId : undefined
      this.store.runInBatch(() => {
        this.pinTab(key)
        this.store.patchNav({ rightLockKey: key, rightStage: bindRightWorkbenchFrames(nav.rightStage, id) })
      })
      return
    }
    const source = nav.rightLockKey
    if (!source) return
    const { owner } = this.tabs
    const collapsed = owner.autoCollapsed ? false : currentPlacement(nav)?.collapsed
    owner.autoCollapsed = false
    if (source === key) return this.store.patchNav({ rightLockKey: null })
    // The visible workbench still belongs to its source. Take the destination out
    // of the LRU before parking the source so neither can evict the other.
    const remembered = owner.memory.get(key)
    owner.memory.delete(key)
    const protectedKeys = dirtyRightKeys(this.state)
    const sourceExists = this.workspace.strip.tabs.some(tab => tab.key === source)
    if (sourceExists) {
      setRememberedTabRightStage(owner.memory, source, nav.rightStage, collapsed, nav.rightMaximized)
    }
    this.rightMemoryChanged = true
    const restored = restoreRememberedRightStage(remembered, nav.primaryTarget, isInlineRightStageViewport(), { screens: this.screens, protectedKeys })
    const layout = rightLayout(restored)
    const rightStage = sourceExists ? layout.rightStage : this.retainIndependentDrafts(layout.rightStage, nav.rightStage.tabs)
    this.store.patchNav({ ...layout, rightStage, workbenchParams: null })
  }

  syncRememberedRightFrames(previous: HelmxZustandState): void {
    const { nav, workspaceTabs } = this.state
    if (nav.rightLockKey && this.live && this.hydratedFromStorage &&
        (!nav.rightStage.tabs.length || !workspaceTabs.strip.tabs.some(tab => tab.key === nav.rightLockKey))) {
      this.setWorkbenchLock(false)
    }
    const resolved = this.state.nav
    if (resolved.rightOpen &&
        (resolved.rightStage !== previous.nav.rightStage || !previous.nav.rightOpen ||
        resolved.primaryTarget !== previous.nav.primaryTarget || this.screens !== previous.groupedUi.screens)) {
      const collision = resolveLockedRightStageForTarget(resolved.rightStage, resolved.primaryTarget, this.screens)
      if (collision.kind === 'switch') this.store.patchNav({ rightStage: collision.stage })
      if (collision.kind === 'all-duplicate') this.store.patchNav({ rightCollapsed: true })
    }
    const current = this.state
    // Only the final parked layouts count. Landing, reopen and close can all
    // change the live owner or remove a layout within this batch.
    const { memory } = this.tabs.owner
    const ownerPending = current.homeLandingPending || (!current.nav.rightLocked && current.nav.primaryTarget.kind === 'assistant')
    if (!ownerPending && memory.size > MAX_REMEMBERED_TAB_RIGHT_STAGES) {
      const size = memory.size
      trimRememberedStages(memory, dirtyRightKeys(current))
      this.rightMemoryChanged ||= memory.size !== size
    }
    const framesChanged = this.rightMemoryChanged || current.nav.rightStage !== previous.nav.rightStage || current.rightTabMeta !== previous.rightTabMeta
    const patch: Partial<HelmxZustandState> = {}
    if (framesChanged) {
      const { rememberedRightConversationIds, rememberedRightDrafts } = this.getRememberedRightFrames()
      if (!sameList(current.rememberedRightConversationIds, rememberedRightConversationIds)) patch.rememberedRightConversationIds = rememberedRightConversationIds
      if (!sameList(current.rememberedRightDrafts, rememberedRightDrafts)) patch.rememberedRightDrafts = rememberedRightDrafts
    }
    if (framesChanged || current.nav.rightOpen !== previous.nav.rightOpen || current.nav.rightLockKey !== previous.nav.rightLockKey ||
        current.nav.primaryTarget !== previous.nav.primaryTarget || current.workspaceTabs.targetByKey !== previous.workspaceTabs.targetByKey ||
        current.auth.authenticated !== previous.auth.authenticated) {
      const ownerKey = rightStageOwnerKey(current.nav, this.screens)
      const windows = this.live ? computeRightStageWindows({
        stage: current.nav.rightStage, ownerKey, open: current.nav.rightOpen,
        previous: current.rightStageWindows,
        dirtyKeys: new Set([...current.rightTabMeta].filter(([, meta]) => meta.dirty).map(([key]) => key)),
        getParkedStage: key => Object.hasOwn(current.workspaceTabs.targetByKey, key) ? this.tabs.owner.memory.get(key)?.stage : undefined,
        nextId: () => ++this.rightStageWindowId,
      }) : []
      if (!sameList(current.rightStageWindows, windows)) patch.rightStageWindows = windows
    }
    if (Object.keys(patch).length > 0) this.store.commitInternal(patch)
  }

  getOpenTargetsByMru = (): ResolvedTarget[] => {
    const state = this.workspace
    const keys = new Set(state.strip.tabs.map((tab) => tab.key))
    return normalizeTabMru(state.strip.mru, keys, keys).map((key) => resolveWorkspaceTabTarget(state, key)).filter((target) => target !== null)
  }

  resolveHomeLandingCandidate = (spaceInput: SpaceTargetInput, inlineDesktop: boolean): HomeLandingSceneCandidate | null => {
    const home = resolveHomeLandingFromScene(this.bootSceneSnapshot, this.buildCatalog(), spaceInput, { inlineDesktop, memory: this.tabs.owner.memory })
    return home && this.workspace.targetByKey[home.tabKey] ? home : null
  }

  openRightFrame = (stage: RightStageState, frame: RightStageFrame, mode?: RightStageTabMode, replaceKey?: string): RightStageState => {
    if (frame.kind === 'screen' || frame.kind === 'agent') this.tabs.catalog.protectNavigation(frame)
    return openRightStageTab(stage, frame, { mode, replaceKey, protectedKeys: dirtyRightKeys(this.state) })
  }

  revealPrimaryDraft(target: ResolvedTarget): boolean {
    if (target.kind !== 'screen' || !this.tabs.dynamicMeta.get(this.tabKeyOf(target))?.dirty) return false
    const current = this.workspace.targetByKey[this.tabKeyOf(target)]
    if (current && !isDuplicateOfPrimaryTarget(current, target, this.screens)) return false
    this.store.runInBatch(() => {
      this.openPrimary(target, { reveal: true })
      if (!isInlineRightStageViewport() || this.state.nav.rightMaximized) this.store.navActions.collapseRightStage()
    })
    return true
  }

  /** A second editor for the same document would start from disk, masking the unsaved version. */
  revealRightDraft = (target: ResolvedTarget): boolean => {
    if (target.kind !== 'screen') return false
    const key = this.tabKeyOf(target, 'split')
    if (!this.isRightTabDirty(key)) return false
    const draft = findRightTab(this.state.nav.rightStage, key) ?? this.state.rememberedRightDrafts.find(frame => rightStageFrameKey(frame) === key)
    if (draft?.kind !== 'screen' || !isDuplicateOfPrimaryTarget(draft, target, this.screens)) return false
    this.store.runInBatch(() => {
      if (this.state.nav.rightLocked && !this.state.nav.rightStage.tabs.includes(draft)) this.setWorkbenchLock(false)
      this.store.navActions.openTarget(draft, { split: true, tabMode: 'pinned' })
    })
    this.notifyDirtyRightFrameBlocked()
    return true
  }

  bindEmbeddedTopic(panel: FocusedPanel) {
    const { nav } = this.state
    this.tabs.embeddedTopic = panel === 'primary' ? { owner: this.tabKeyOf(nav.primaryTarget) }
      : { owner: rightStageOwnerKey(nav, this.screens), frame: nav.rightStage.activeKey }
  }

  topicPanel(): FocusedPanel | undefined {
    if (this.workspace.targetByKey[TOPIC_TAB] || this.state.nav.primaryTarget.kind === 'agent') return 'primary'
    if (this.topicWorkbench()) return 'split'
  }

  private topicWorkbench(): string | undefined {
    if (findRightTab(this.state.nav.rightStage, TOPIC_FRAME)) return rightStageOwnerKey(this.state.nav, this.screens)
    for (const [owner, { stage }] of this.tabs.owner.memory) {
      if (this.workspace.targetByKey[owner] && findRightTab(stage, TOPIC_FRAME)) return owner
    }
  }

  revealTopicWorkbench() {
    const owner = this.topicWorkbench()
    if (!owner || owner === rightStageOwnerKey(this.state.nav, this.screens)) return
    if (this.state.nav.rightLocked) this.setWorkbenchLock(false)
    this.activateTab(owner)
  }

  // Automatic navigation must not retarget a message or move its editor out of a workbench.
  private standbyFallback(target: Extract<ResolvedTarget, { kind: 'agent' }>) {
    const panel = this.topicPanel()
    if (panel === 'split') return { kind: 'overview' } as const
    const existing = currentTopic()
    return existing && (panel || isStandbyDraftDirty(TOPIC_KEY)) ? existing : selectTopic(target)
  }

  openPrimary = (target: ResolvedTarget, intent: PrimaryOpenIntent): void => {
    if (target.kind === 'agent') target = intent.fallback ? this.standbyFallback(target) : selectTopic(target)
    this.applyPrimaryOpen(target, intent, this.buildCatalog(), { fresh: true })
  }

  private applyPrimaryOpen(target: ResolvedTarget, intent: PrimaryOpenIntent, catalog: WorkspaceTabsCatalog, opts: { fresh: boolean }): void {
    const { replaceTarget, mode } = intent
    const key = this.tabKeyOf(target)
    const changed = !isSameResolvedTarget(this.state.nav.primaryTarget, target)
    const state = this.workspace
    if (opts.fresh && !changed && !replaceTarget && mode === 'pinned') {
      this.tabs.preCatalogUnpinnedScreens.delete(key)
      return this.commitPrimary(target, intent, pinWorkspaceTab(state, key))
    }
    if (changed || opts.fresh) this.tabs.catalog.protectNavigation(target)

    const replaceTabKey = replaceTarget && this.tabKeyOf(replaceTarget)
    if (isWorkspaceTabKeyPruned(key, catalog)) {
      if (changed && (replaceTarget || mode)) this.pendingOpen = { target, intent: { mode, replaceTarget } }
      return this.commitPrimary(target, intent, state, replaceTabKey)
    }
    this.pendingOpen = null
    const { screens } = catalog.groupedUi
    const sync = changed || state.strip.activeKey !== key || mode === 'pinned' || !isSameResolvedTarget(state.targetByKey[key] ?? null, target)
    if (mode === 'pinned') this.tabs.preCatalogUnpinnedScreens.delete(key)
    else if (sync && !screens.length && target.kind === 'screen' && !state.strip.tabs.some(tab => tab.key === key)) {
      this.tabs.preCatalogUnpinnedScreens.add(key)
    }

    if (replaceTarget?.kind === 'screen' && target.kind === 'screen' && replaceTabKey !== key &&
        replaceTarget.pluginId === target.pluginId && replaceTarget.screenId === target.screenId &&
        (this.tabs.dynamicMeta.get(key)?.dirty || this.isRightTabDirty(this.tabKeyOf(target, 'split')))) {
      return this.notifyDirtyRightFrameBlocked()
    }
    const next = sync ? syncWorkspacePrimaryTarget(state, target, catalog, {
      replaceTabKey, mode, dynamicMetaByKey: this.tabs.dynamicMeta,
      topicDirty: isStandbyDraftDirty(TOPIC_KEY),
    }) : state
    this.commitPrimary(target, intent, next, replaceTabKey)
  }

  private commitPrimary(
    target: ResolvedTarget, intent: PrimaryOpenIntent, next: WorkspaceTabsControllerState,
    replaceTabKey?: string,
  ) {
    const transition = transitionPrimary(this.state.nav, target, intent, this.tabs.owner, {
      screens: this.screens, protectedKeys: dirtyRightKeys(this.state), inline: isInlineRightStageViewport(), replace: replaceTabKey,
    })
    this.commitLayout({ ...transition, tabs: next })
    intent.onNavigate?.()
  }

  private commitLayout(
    { tabs, patch, next }: { tabs: WorkspaceTabsControllerState; patch: NavigationChange; next: Ownership },
  ): void {
    this.store.runInBatch(() => {
      const previous = this.tabs.owner
      this.rightMemoryChanged ||= next.memory !== previous.memory
      this.tabs.owner = next
      this.setWorkspaceTabs(tabs)
      this.store.patchNav(patch)
    })
  }

  private evictConversationState(id: number): void {
    clearPendingComposerInserts(id)
    resetRecoverableDrafts(id)
    this.store.uiState.evictScope(`conv:${id}`, { descendants: true })
  }

  collectRetainedConversationIds(): Set<number> {
    const ids = new Set<number>()
    const addId = (id: number | undefined) => { if (id !== undefined) ids.add(id) }
    const addTarget = (target: ResolvedTarget) => { if (target.kind === 'conversation') ids.add(target.conversationId) }
    const addStage = (stage: RightStageState) => { for (const frame of stage.tabs) addId(rightStageFrameConversationId(frame)) }
    const { primaryTarget, rightStage, activeModal } = this.state.nav
    addTarget(primaryTarget)
    addId(modalConversationId(activeModal))
    addStage(rightStage)
    for (const target of Object.values(this.workspace.targetByKey)) addTarget(target)
    for (const { stage } of this.tabs.owner.memory.values()) addStage(stage)
    for (const { target, right } of this.workspace.recentlyClosed) {
      addTarget(target)
      if (right) addStage(right.stage)
    }
    return ids
  }

  acceptConversationSnapshot = (ids: Set<number>, coverage: SnapshotConversationCoverage = 'complete'): ReadonlySet<number> =>
    this.tabs.catalog.acceptConversationSnapshot(ids, coverage)

  observeConversationUpsert = (id: number): void => this.tabs.catalog.observeConversationUpsert(id)

  pruneDeletedConversation = (conversationId: number): void => {
    this.store.runInBatch(() => {
      this.evictConversationState(conversationId)
      this.tabs.catalog.observeConversationDeletion(conversationId)
      this.pruneConversationFromRightStages(conversationId)
      const cur = this.workspace
      const recentlyClosed = cur.recentlyClosed.filter(entry => entry.key !== `c/${conversationId}`)
        .map(entry => pruneClosedEntryRight(entry, frame => rightStageFrameConversationId(frame) === conversationId))
      let next = sameList(cur.recentlyClosed, recentlyClosed) ? cur : { ...cur, recentlyClosed }
      if (Object.hasOwn(cur.targetByKey, `c/${conversationId}`)) {
        const catalog = { ...this.buildCatalog(), missingConversations: { has: (id: number) => id === conversationId } }
        next = reconcileWorkspaceTabsCatalog(next, catalog, this.tabs.dynamicMeta)
      }
      this.setWorkspaceTabs(next)
    })
  }

  persistSceneAfterBatch(previous: HelmxZustandState): void {
    const next = this.state
    if (!next.auth.authenticated || next.homeLandingPending) return
    const { nav } = next
    const placementChanged = nav.primaryTarget !== previous.nav.primaryTarget || nav.rightStage !== previous.nav.rightStage ||
      nav.rightCollapsed !== previous.nav.rightCollapsed || nav.rightMaximized !== previous.nav.rightMaximized || nav.rightLockKey !== previous.nav.rightLockKey
    if (!this.rightMemoryChanged && !placementChanged && !hasPersistedWorkspaceTabsChanged(previous.workspaceTabs, next.workspaceTabs)) return
    this.rightMemoryChanged = false
    saveWorkspaceScene(this.store.uiState, {
      workspaceTabs: next.workspaceTabs,
      tabRightMemory: this.tabs.owner.memory,
      activePrimaryTarget: nav.primaryTarget,
      activeRightStage: currentPlacement(nav),
      rightLockKey: nav.rightLockKey,
      screens: next.groupedUi.screens,
    })
  }

  private buildCatalog(): WorkspaceTabsCatalog {
    const { live, profilesSlice, auth, prefs, nav, groupedUi, loadErrors, conversationBackground } = this.state
    const conversations = Array.isArray(live.conversations) ? live.conversations : []
    const plugins = Array.isArray(live.plugins) ? live.plugins : []
    this.pluginsLoaded ||= plugins.length > 0 || auth.kernelBootId !== null
    return {
      conversations, missingConversations: {
        has: id => this.tabs.catalog.missingConversations.has(id) || this.store.isConversationKnownDeleted(id),
      },
      plugins, pluginsLoaded: this.pluginsLoaded,
      profiles: Array.isArray(profilesSlice.profiles) ? profilesSlice.profiles : [],
      profilesReady: profilesSlice.profilesLoaded && !Object.hasOwn(loadErrors, 'assets:profiles'),
      background: conversationBackground.snapshot.byConversation,
      pendingAsks: this.state.pendingAsksByConv,
      groupedUi, pluginDocs: live.pluginDocs,
      viewedScreenTargets: collectViewedScreenTargets(nav),
      sidebarViews: prefs.uiPreferences.sidebarViews,
      locale: prefs.locale, t: createWebTranslator(prefs.locale),
    }
  }

  private snapshotRightByKey(): Map<string, RememberedTabRightStage> {
    const nav = this.state.nav
    const map = new Map(this.tabs.owner.memory)
    const activeKey = rightStageOwnerKey(nav, this.screens)
    const eff = currentPlacement(nav)
    if (eff) map.set(activeKey, eff)
    else map.delete(activeKey)
    return map
  }

  private applyAutoPinDirty(state: WorkspaceTabsControllerState, topicDirty = isStandbyDraftDirty(TOPIC_KEY)): WorkspaceTabsControllerState {
    let next = state
    for (const id of getComposerDirtySummary().conversationIds) next = pinWorkspaceTab(next, `c/${id}`)
    const owner = this.topicWorkbench()
    if (owner) next = pinWorkspaceTab(next, owner)
    return topicDirty ? pinWorkspaceTab(next, TOPIC_TAB) : next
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
    return defaultSpaceTarget('conversations', this.buildSpaceTargetInput(catalog))
  }

  // The snapshot and group directories can arrive after the hash or a restored scene.
  // Reassign existing slots in place so a background shortcut never takes focus.
  private resolveAssistantShortcut(current: HelmxZustandState, tabs: WorkspaceTabsControllerState) {
    if (current.homeLandingPending || !current.auth.sseConnected) return
    const { primaryTarget, rightTarget, rightLocked, rightStage } = this.state.nav
    const primary = primaryTarget.kind === 'assistant'
    const pending = (stage: RightStageState) => stage.tabs.some(frame => frame.kind === 'assistant')
    if (!primary && !tabs.targetByKey.assistant && !pending(rightStage) &&
        !Array.from(this.tabs.owner.memory.values()).some(entry => pending(entry.stage))) return
    const assistant = assistantTarget(current)
    if (assistant.kind === 'assistant') return
    if (primary || rightTarget?.kind === 'assistant') this.store.pendingHistoryMode = 'replace'

    // The directory can resolve several aliases at once, after the user has started typing.
    const destination = assistant.kind === 'agent' ? this.standbyFallback(assistant) : assistant
    const inMain = primary || tabs.targetByKey.assistant || tabs.targetByKey[TOPIC_TAB]
    const stages = [rightStage, ...Array.from(this.tabs.owner.memory.values(), entry => entry.stage)]
    const workbench = !inMain && (stages.find(stage => findRightTab(stage, TOPIC_FRAME)) ?? stages.find(pending))
    this.mapStages(stage => {
      if (destination.kind === 'overview') return pruneRightStageFrames(stage, frame => frame.kind === 'assistant')
      if (destination.kind === 'agent' && stage !== workbench) {
        return pruneRightStageFrames(stage, frame => frame.kind === 'assistant' || frame.kind === 'agent')
      }
      return pending(stage) ? remapFrames(stage, frame => frame.kind === 'assistant' ? destination : frame).stage : stage
    })
    if (primary) {
      const key = this.tabKeyOf(destination)
      const saved = !rightLocked && this.tabs.owner.memory.get(key)
      const patch: NavigationChange = { primaryTarget: destination }
      if (saved) {
        this.forgetTabRightStage(key)
        // Keep the live selection (including an explicit right= link) and the real tab's other editors.
        const live = this.state.nav.rightStage
        if (live.tabs.length) {
          const protectedKeys = [...dirtyRightKeys(this.state), live.activeKey]
          let stage = live
          for (const frame of saved.stage.tabs) {
            if (!stage.tabs.some(other => rightStageFrameKey(other) === rightStageFrameKey(frame))) {
              stage = openRightStageTab(stage, frame, { mode: 'pinned', protectedKeys })
            }
          }
          patch.rightStage = activateRightStageTab(stage, live.activeKey)
        } else {
          patch.rightStage = saved.stage
          patch.rightCollapsed = true
        }
        patch.restoredRightStage = true
      }
      this.store.patchNav(patch)
    }
    if (!rightLocked && (primary || rightTarget?.kind === 'assistant') && isSameResolvedTarget(this.state.nav.primaryTarget, destination)) {
      const { rightStage } = this.state.nav
      const unique = excludePrimaryTargetFrame(rightStage, destination, { protectedKeys: dirtyRightKeys(this.state) })
      if (unique !== rightStage) this.store.patchNav({ rightStage: unique })
    }
    return destination
  }

  reconcileFromStates(prev: HelmxZustandState, current: HelmxZustandState): void {
    if (this.reconciling) return
    const conversationsChanged = prev.conversationList !== current.conversationList
    const pluginsChanged = prev.live.plugins !== current.live.plugins || prev.groupedUi !== current.groupedUi || prev.auth !== current.auth
    const rightStageChanged = prev.nav.rightStage !== current.nav.rightStage || prev.nav.rightCollapsed !== current.nav.rightCollapsed
    const rightLockedChanged = prev.nav.rightLocked !== current.nav.rightLocked

    if (this.tabs.owner.autoCollapsed && isSameResolvedTarget(prev.nav.primaryTarget, current.nav.primaryTarget) && rightStageChanged) {
      this.tabs.owner.autoCollapsed = false
    }

    const uiPrefsChanged = prev.prefs.uiPreferences !== current.prefs.uiPreferences
    const activityChanged = conversationsChanged || pluginsChanged || prev.pendingAsksByConv !== current.pendingAsksByConv || prev.profilesSlice.profiles !== current.profilesSlice.profiles ||
      prev.conversationBackground !== current.conversationBackground || hasRelevantPluginDocChange(prev, current)
    const domainChanged =
      prev.nav.primaryTarget !== current.nav.primaryTarget || prev.homeLandingPending !== current.homeLandingPending ||
      activityChanged || uiPrefsChanged ||
      prev.profilesSlice !== current.profilesSlice || prev.loadErrors['assets:profiles'] !== current.loadErrors['assets:profiles'] ||
      prev.prefs.locale !== current.prefs.locale || prev.prefs.localePreference !== current.prefs.localePreference ||
      rightStageChanged || prev.nav.rightMaximized !== current.nav.rightMaximized || rightLockedChanged

    if (!domainChanged && !this.tabs.catalog.hasNewConversationSnapshot) return
    if (!this.store.getAuthenticated()) { this.pendingOpen = null; return }

    this.reconciling = true
    let missingStatusDocs: Array<{ pluginId: string; doc: string }> = []
    let autoClosedNoticeTitle: string | null = null
    try {
      const catalog = this.buildCatalog()
      let next = this.workspace
      const screensChanged = prev.groupedUi.screens !== current.groupedUi.screens || !this.hydratedFromStorage
      const { screens } = catalog.groupedUi
      if (screens.length && screensChanged) this.mapStages(stage => rekeyRightStageDocFrames(stage, screens).stage)
      else if (screens.length && prev.nav.rightStage.tabs !== current.nav.rightStage.tabs) {
        const stage = rekeyRightStageDocFrames(current.nav.rightStage, screens).stage
        if (stage !== current.nav.rightStage) this.store.patchNav({ rightStage: stage })
      }

      const hydrating = !this.hydratedFromStorage
      if (hydrating) {
        this.hydratedFromStorage = true
        const loaded = hydrateWorkspaceTabsFromScene(this.bootSceneSnapshot, catalog)
        for (const t of loaded.strip.tabs) this.tabs.bootSceneKeys.add(t.key)
        if (loaded.strip.tabs.length > 0 || loaded.recentlyClosed.length > 0) next = loaded
      }

      const destination = this.resolveAssistantShortcut(current, next)
      if (screensChanged || destination && next.targetByKey.assistant) {
        const preRekey = reconcileWorkspaceTabKeys(next, screens, destination)
        if (preRekey.rekeyed.size > 0) {
          next = preRekey.state
          this.tabs.rekey(preRekey.rekeyed)
          const source = this.state.nav.rightLockKey
          if (source && preRekey.rekeyed.has(source)) this.store.patchNav({ rightLockKey: preRekey.rekeyed.get(source)! })
          this.rightMemoryChanged = true
        }
      }

      if (screens.length && this.tabs.preCatalogUnpinnedScreens.size) {
        next = updateScreenPreviews(next, screens, catalog.groupedUi.sidebarItems, catalog.sidebarViews, this.tabs.preCatalogUnpinnedScreens)
        this.tabs.preCatalogUnpinnedScreens.clear()
      }

      if (uiPrefsChanged && screens.length) {
        next = updateScreenPreviews(next, screens, catalog.groupedUi.sidebarItems, catalog.sidebarViews)
      }

      this.setWorkspaceTabs(next)

      const landing = this.store.getHomeLandingPending()
      const primaryTarget = this.state.nav.primaryTarget
      const primaryKey = this.tabKeyOf(primaryTarget)
      const primaryPruned = isWorkspaceTabKeyPruned(primaryKey, catalog)

      if (landing || (this.pendingOpen && this.tabKeyOf(this.pendingOpen.target) !== primaryKey)) this.pendingOpen = null
      // A temporary topic is omitted from the scene. Its surviving active tab may have
      // the same key as the explicit URL but different project or screen parameters.
      if (!landing && !primaryPruned && (hydrating || this.pendingOpen || next.strip.activeKey !== primaryKey)) {
        const pending = this.pendingOpen
        this.applyPrimaryOpen(primaryTarget, { ...pending?.intent, focus: false }, catalog, { fresh: !pending && !this.tabs.bootSceneKeys.has(primaryKey) })
        next = this.workspace
      }

      const prePrunePrimaryTab = next.strip.tabs.find((t) => t.key === primaryKey)
      const topicDirty = isStandbyDraftDirty(TOPIC_KEY)
      const dirty = new Set(topicDirty ? [TOPIC_TAB, TOPIC_FRAME] : [])
      for (const [key, meta] of this.tabs.dynamicMeta) if (meta.dirty) dirty.add(key)
      for (const [key, meta] of this.state.rightTabMeta) if (meta.dirty) dirty.add(key)
      const { soft, stages, firstConversationSnapshot } = this.tabs.catalog.update(catalog, pluginsChanged, dirty)
      if (stages) this.mapStages(stage => pruneRightStageFrames(stage, stages.pruneFrame), stages.pruneOwner)
      next = reconcileWorkspaceTabsCatalog(next, catalog, this.tabs.dynamicMeta, soft)
      next = this.applyAutoPinDirty(next, topicDirty)
      this.setWorkspaceTabs(next)

      if (landing) return
      const extraDocKeys = next.recentlyClosed.map((entry) => entry.key)
      for (const frame of this.state.nav.rightStage.tabs) {
        if (frame.kind === 'screen') extraDocKeys.push(this.tabKeyOf(frame))
      }
      missingStatusDocs = collectMissingWorkspaceTabStatusDocs(next.strip.tabs, catalog.groupedUi.screens, catalog.pluginDocs, catalog.groupedUi.sidebarItems, extraDocKeys, next.targetByKey)

      // Use the actual result of pruning. An otherwise valid tab can disappear
      // only when its directory reports the item missing.
      if (!prePrunePrimaryTab || next.strip.tabs.some(tab => tab.key === primaryKey)) return
      if (primaryPruned && (!isSameResolvedTarget(prev.nav.primaryTarget, current.nav.primaryTarget) ||
          (firstConversationSnapshot && primaryTarget.kind === 'conversation'))) return
      if (!primaryPruned) autoClosedNoticeTitle = catalog.t('shell.tabs.autoClosedMissing', { label: prePrunePrimaryTab.label || primaryKey })
      const fallback = next.strip.activeKey
        ? resolveWorkspaceTabTarget(next, next.strip.activeKey)
        : this.resolveSolePrunedTabFallback(primaryTarget, catalog)
      if (fallback && !isSameResolvedTarget(fallback, primaryTarget)) this.store.navActions.openTarget(fallback, { history: 'replace', focus: false })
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
      : primaryTarget.kind === 'agent' || this.topicWorkbench() ? { kind: 'overview' as const }
      : this.resolveStandbyTarget(primaryTarget, catalog) ?? defaultSpaceTarget('conversations', this.buildSpaceTargetInput(catalog))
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
  }

  // Capture both the editor registration and the instance. A document key alone
  // survives a force-close, a rename, and a later visit to the same location.
  private closeRequest(panel: FocusedPanel, key: string) {
    const session = this.tabs
    const pending = session.inFlight[panel]
    const guard: ScreenBeforeTabCloseHandler | undefined = session.closeGuards[panel].get(key)
    const metadata = () => (panel === 'primary' ? session.dynamicMeta : this.state.rightTabMeta).get(key)
    const owner = panel === 'split' && rightStageOwnerKey(this.state.nav, this.screens)
    const instance = () => panel === 'primary' ? this.workspace.targetByKey[key]
      : owner === rightStageOwnerKey(this.state.nav, this.screens) ? findRightTab(this.state.nav.rightStage, key) : undefined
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
    const ask = (reason?: 'replace') => {
      if (pending.has(key) || !editor) return
      pending.set(key, token)
      if (!current()) return
      try {
        if (!guard && panel === 'split' && editor.kind === 'workbench' && meta?.dirty) {
          this.notifyDirtyRightFrameBlocked()
          return false
        }
        const result = guard ? guard(reason) : true
        return isThenable(result) ? Promise.resolve(result).then(ok => ok === true, () => false) : result === true
      } catch { return false }
    }
    const release = () => { if (pending.get(key) === token) pending.delete(key) }
    return { key, ask, current, release }
  }

  guardReplacement(panel: FocusedPanel, key: string, commit: () => void): void {
    void this.runCloseGuards(panel, new Set([key]), undefined, commit)
  }

  // Main editors can answer concurrently. The workbench presents one dialog at a time
  // and stops at the first refusal. Both commit only the original, still-current instances.
  private async runCloseGuards(panel: FocusedPanel, keys: ReadonlySet<string>, fallback?: string, replace?: () => void) {
    const requests = Array.from(keys, key => this.closeRequest(panel, key))
    const answers = new Map<typeof requests[number], boolean>()
    const pending: Promise<void>[] = []
    for (const request of requests) {
      const answer = request.ask(replace ? 'replace' : undefined)
      if (panel === 'split') {
        if (answer === undefined) break
        const ok = typeof answer === 'boolean' ? answer : await answer
        if (!request.current()) break
        answers.set(request, ok)
        if (!ok) break
      } else if (typeof answer === 'boolean') answers.set(request, answer)
      else if (answer) pending.push(answer.then(ok => { answers.set(request, ok) }))
    }
    if (pending.length) await Promise.all(pending)
    const approved = new Set<string>()
    let veto: string | undefined
    for (const request of requests) {
      if (answers.has(request) && request.current()) {
        if (answers.get(request)) approved.add(request.key)
        else veto ??= request.key
      }
      request.release()
    }
    if (!approved.size && !veto) return
    if (replace && approved.size) return replace()
    if (panel === 'primary' && this.revealCompanionDraft([...approved])) return
    this.commitClose(panel, approved, fallback, veto)
  }

  private commitClose(panel: FocusedPanel, allowedKeys: ReadonlySet<string>, fallbackActiveKey?: string, veto?: string): void {
    if (!this.live) return
    if (panel === 'split') return this.removeRightTabs(allowedKeys, fallbackActiveKey, veto)
    this.store.runInBatch(() => {
      if (allowedKeys.size > 0) {
        const cur = this.workspace
        const catalog = this.buildCatalog()
        const stages = this.snapshotRightByKey()
        const embedded = this.tabs.embeddedTopic
        const owner = this.topicWorkbench()
        if (allowedKeys.has(TOPIC_TAB) || (owner && allowedKeys.has(owner)) ||
            (embedded && !this.topicPanel() && allowedKeys.has(embedded.owner))) {
          discardTopic()
          this.forgetTabRightStage(TOPIC_TAB)
        }
        const next = closeWorkspaceTabSet(cur, allowedKeys, catalog, stages, this.tabs.dynamicMeta, fallbackActiveKey)
        if (next !== cur) this.commitAfterClose(cur.strip.activeKey, next, catalog)
        for (const k of allowedKeys) this.forgetTabRightStage(k)
      }
      if (veto && this.workspace.strip.activeKey !== veto) this.activateTab(veto)
    })
  }

  private revealCompanionDraft(owners: readonly string[], moving = false): boolean {
    if (!this.state.rightTabMeta.size && !getComposerDirtySummary().anyDirty && !(moving && isStandbyDraftDirty(TOPIC_KEY))) return false
    const stages = this.snapshotRightByKey()
    for (const owner of owners) {
      const draft = stages.get(owner)?.stage.tabs.find(frame => this.hasCompanionDraft(frame, moving))
      if (!draft) continue
      this.store.runInBatch(() => {
        if (this.state.nav.rightLocked && this.state.nav.rightLockKey !== owner) this.setWorkbenchLock(false)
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

  close(panel: FocusedPanel, keys: readonly string[], { force, fallbackActiveKey }: CloseOptions & { fallbackActiveKey?: string } = {}): void {
    const requested = new Set(keys)
    if (panel === 'primary') {
      for (const tab of this.workspace.strip.tabs) if (tab.fixed) requested.delete(tab.key)
      for (const key of requested) if (!Object.hasOwn(this.workspace.targetByKey, key)) requested.delete(key)
    }
    if (!requested.size) return
    if (force) return this.commitClose(panel, requested, fallbackActiveKey)
    if (panel === 'primary' && this.revealCompanionDraft([...requested])) return
    void this.runCloseGuards(panel, requested, fallbackActiveKey)
  }

  private removeRightTabs(closing: ReadonlySet<string>, fallback?: string, veto?: string): void {
    this.store.runInBatch(() => {
      const { nav, rightStageWindows } = this.state
      const remaining = closeRightStageTabSet(nav.rightStage, closing, fallback)
      for (const key of closing) this.tabs.inFlight.split.delete(key)
      if (remaining !== nav.rightStage) {
        const ownerKey = rightStageOwnerKey(nav, this.screens)
        const embedded = this.tabs.embeddedTopic
        if ((closing.has(TOPIC_FRAME) && findRightTab(nav.rightStage, TOPIC_FRAME)) ||
            (embedded?.frame && !this.topicPanel() && embedded.owner === ownerKey && closing.has(embedded.frame))) {
          discardTopic()
          this.forgetTabRightStage(TOPIC_TAB)
        }
        // A same-key reopen can happen before React sees the close.
        const windows = rightStageWindows.filter(entry => entry.ownerKey !== ownerKey || !closing.has(entry.frameKey))
        if (windows.length !== rightStageWindows.length) this.store.commitInternal({ rightStageWindows: windows })
      }
      if (veto) this.store.patchNav({ rightStage: activateRightStageTab(remaining, veto), rightCollapsed: false })
      else if (remaining !== nav.rightStage) this.store.patchNav({ rightStage: remaining })
    })
  }

  notifyDirtyRightFrameBlocked = (): void => {
    const t = createWebTranslator(this.store.getLocale())
    this.store.pushNotice({ type: 'notification', level: 'warning', title: t('shell.split.draftBlockedTitle'), body: t('shell.split.draftBlockedBody') })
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
    const resolved = typeof target === 'string' ? resolveTargetString(target, [...this.store.getConversationWorkingSet()]) : target
    if (!resolved) return
    this.store.runInBatch(() => {
      const { primary, split } = locateWorkspaceContent(this.state, resolved)
      const stage = this.state.nav.rightStage
      if (primary) this.closeTab(primary, opts)
      if (split && this.state.nav.rightStage === stage) this.close('split', [split], opts)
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
      const { state: next, reopened } = reopenClosedWorkspaceTab(this.workspace, this.buildCatalog(), key, this.tabs.dynamicMeta, isStandbyDraftDirty(TOPIC_KEY))
      if (!reopened || this.revealRightDraft(reopened.target)) return
      if (reopened.right?.stage.tabs.length) {
        const { stage, collapsed, maximized } = reopened.right
        setRememberedTabRightStage(this.tabs.owner.memory, reopened.key, stage, collapsed, maximized)
        this.rightMemoryChanged = true
      }
      this.setWorkspaceTabs(next)
      if (!isSameResolvedTarget(reopened.target, this.state.nav.primaryTarget)) this.store.navActions.openTarget(reopened.target, { history: 'push', tabMode: 'pinned' })
      else this.pinTab(reopened.key)
    })
  }

  /** Rekey a completed draft in place, including parked workbenches. Never activate a background tab. */
  settleTopicTab(target: Extract<ResolvedTarget, { kind: 'agent' }>, conversationId: number): boolean {
    if (!this.live || !isSameResolvedTarget(currentTopic() ?? null, target) || this.store.isConversationKnownDeleted(conversationId)) return false
    const source = this.tabKeyOf(target)
    const conversation = { kind: 'conversation' as const, conversationId }
    const destination = this.tabKeyOf(conversation)
    const { nav } = this.state
    const primary = this.tabKeyOf(nav.primaryTarget) === source
    const right = nav.rightOpen && nav.rightStage.activeKey === rightStageFrameKey(target)
    const visible = right || (primary && primaryPaneVisible(nav.rightOpen, nav.rightMaximized))
    this.store.runInBatch(() => {
      this.store.requestActions.conversationSummaries.cancelSnapshotVerification(conversationId)
      this.tabs.catalog.observeConversationUpsert(conversationId)
      const replace = (stage: RightStageState) => remapFrames(stage, frame =>
        frame.kind === 'agent' ? conversation : frame).stage
      const { state, rekeyed } = reconcileWorkspaceTabKeys(this.workspace, [], conversation, source)
      // A moved draft has no primary strip item, but can still own a parked layout.
      if (this.tabs.owner.memory.has(source)) rekeyed.set(source, destination)
      if (rekeyed.size) {
        this.tabs.rekey(rekeyed)
        this.rightMemoryChanged = true
      }
      this.setWorkspaceTabs(reconcileWorkspaceTabsCatalog(state, this.buildCatalog(), this.tabs.dynamicMeta))
      if (primary || right) this.store.pendingHistoryMode = 'replace'
      if (primary || nav.rightLockKey === source) this.store.patchNav({
        ...(primary && { primaryTarget: conversation }), ...(nav.rightLockKey === source && { rightLockKey: destination }),
      })
      this.mapStages(replace)
    })
    return visible
  }

  promoteRightTab(target: ResolvedTarget, frameKey: string): void {
    const key = this.tabKeyOf(target)
    if (!this.live || isWorkspaceTargetPruned(target, this.buildCatalog())) return
    if (this.moveBlocked(key, frameKey, 'primary')) return
    this.openPrimary(target, { promotedRightFrameKey: frameKey, mode: 'pinned' })
  }

  private moveBlocked(key: string, frameKey: string, destination: FocusedPanel) {
    const pending = this.tabs.inFlight.split.has(frameKey) || this.tabs.inFlight.primary.has(key)
    const dirty = destination === 'primary' ? this.tabs.dynamicMeta.get(key)?.dirty : this.isRightTabDirty(frameKey)
    if (pending || dirty) this.notifyDirtyRightFrameBlocked()
    return pending || dirty
  }

  moveTabToRightStage = (key = this.workspace.strip.activeKey): void => {
    const { strip } = this.workspace
    const tab = strip.tabs.find(item => item.key === key)
    if (!this.live || !tab || tab.fixed || strip.tabs.length === 1) return
    if (this.revealCompanionDraft([key], true)) return
    const nav = this.state.nav
    const moved = resolveWorkspaceTabTarget(this.workspace, key)
    if (!moved) return
    const frameKey = this.tabKeyOf(moved, 'split')
    if (this.moveBlocked(key, frameKey, 'split')) return
    const plan = transferToRight(nav, this.workspace, this.tabs.owner, key, this.buildCatalog(), this.tabs.dynamicMeta, dirtyRightKeys(this.state))
    if (plan) this.commitLayout(plan)
  }

  get publicActions() {
    return {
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
    }
  }

  resetOnLogoutStorage(): void {
    this.bootSceneSnapshot = undefined
    this.hydratedFromStorage = false
    this.pluginsLoaded = this.rightMemoryChanged = false
    this.clearCatalogTracking()
  }

  private clearCatalogTracking(): void {
    this.pendingOpen = null
    this.tabs = new TabSideTables()
  }

  resetOnLogoutState(): void {
    const prev = this.workspace
    const hadState = prev.strip.tabs.length > 0 || prev.strip.activeKey !== '' || prev.recentlyClosed.length > 0 || Object.keys(prev.targetByKey).length > 0
    this.tabs = new TabSideTables()
    if (this.state.rightTabMeta.size > 0) this.store.commitInternal({ rightTabMeta: new Map() })
    this.rightMemoryChanged = true
    if (hadState) this.setWorkspaceTabs(createEmptyWorkspaceTabsState())
  }
}

function hasRelevantPluginDocChange(prev: HelmxZustandState, cur: HelmxZustandState): boolean {
  if (prev.live.pluginDocs === cur.live.pluginDocs) return false
  const keys = collectScreenItemStatusDocKeys(cur.groupedUi.screens, cur.groupedUi.sidebarItems)
  for (const k of keys) {
    if (Object.hasOwn(prev.live.pluginDocs, k) !== Object.hasOwn(cur.live.pluginDocs, k) || prev.live.pluginDocs[k] !== cur.live.pluginDocs[k]) return true
  }
  return false
}
