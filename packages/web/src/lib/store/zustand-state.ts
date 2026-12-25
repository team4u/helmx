/**
 * Single Zustand vanilla store backing `HelmxExternalStore`:
 * keeps all derived slices referentially stable so `useStore` + `Object.is` never triggers spurious re-renders.
 */
import type { ScreenTabMetaUpdate } from '@helmx/ui'
import { createStore, type StoreApi } from 'zustand/vanilla'
import { subscribeWithSelector } from 'zustand/middleware'
import {
  areUiPreferencesEqual,
  createDefaultUiPreferences,
  type PublicArtifactMetadata,
  type AskSpec,
  type ConversationSummary,
  type HelmxLocale,
  type HostModelsSlice,
  type HostNodesSlice,
  type HostProfilesSlice,
  type PluginSummary,
  type UiPreferences,
  type UsePluginsResult,
} from '@helmx/protocol/browser'
import { buildSameTreeWorkspacesMap, type WorkspaceConversationNode } from '../../conversation/workspace-file-url.js'
import { createWebTranslator } from '../../i18n/catalog.js'
import { collectBackgroundBadgeDocs, summarizeConversationBackgroundActivity, type BackgroundBadgeDocRef } from '../../shell/background-activity-model.js'
import { publishBackgroundIndex } from '../../shell/conversation-status-model.js'
import { getStoredSidebarCollapsed } from '../../shell/shortcuts-model.js'
import { createEmptyWorkspaceTabsState, type WorkspaceTabsControllerState } from '../../shell/workspace-tabs-model.js'
import { affectedConversations, conversationIndex, summaryChange, type SummaryChange } from '../conversation-index.js'
import { emptyLiveState, type LiveState } from '../live-state.js'
import {
  activeRightStageFrame,
  activeRightWorkbenchTab,
  collectRightStageConversationIds,
  DEFAULT_WORKBENCH_TAB,
  EMPTY_RIGHT_STAGE,
  isActiveRightWorkbench,
  isSameRightStageFrame,
  isSameRightStageState,
  openRightStageTab,
  rightStageActiveAsResolvedTarget,
  type RightStageScreenFrame, type RightStageState,
} from '../right-stage-model.js'
import type { WorkspaceGroups, FloatingPage } from '../split-group-model.js'
import { getStoredLocalePreference, getStoredPreference, getStoredQuietNotify, resolveLocale, resolveTheme } from '../theme-preferences.js'
import { matchesUiScope, conversationEntryHighlight, groupUiContributions, isSameResolvedTarget, modalConversationId, type GroupedUiSpecs, type ResolvedTarget, type ToastNotice } from '../types.js'
import { isSameLocationState, type WorkspaceLocationState } from '../url-hash-model.js'
import type {
  AuthSlice,
  CatalogSlice,
  ConversationBackgroundSlice,
  LocationTargetsSlice,
  NavSlice,
  PluginsUiSlice,
  PrefsSlice,
  ProfilesSlice,
  StoreUpdater,
  WorkbenchSlice,
} from './types.js'

export const ESC_ABORT_NOTICE_ID = 'esc-abort-confirm'
export const EMPTY_PENDING_ASKS: AskSpec[] = Object.freeze([]) as unknown as AskSpec[]
export const EMPTY_TREE_WORKSPACES: ReadonlyArray<WorkspaceConversationNode> = Object.freeze([])
const EMPTY_REMEMBERED_RIGHT_CONVERSATION_IDS: ReadonlyArray<number> = Object.freeze([])
const EMPTY_BADGE_DOCS: ReadonlyArray<BackgroundBadgeDocRef> = Object.freeze([])
const EMPTY_PENDING_BADGE_DOCS: ReadonlySet<string> = new Set<string>()
const EMPTY_BACKGROUND_INDEX = publishBackgroundIndex(new Map())

export const applyUpdater = <T>(prev: T, update: StoreUpdater<T>): T =>
  typeof update === 'function' ? (update as (p: T) => T)(prev) : update

export function shallowEqualObj<T extends object>(a: T, b: T): boolean {
  if (a === b) return true
  const ka = Object.keys(a)
  if (ka.length !== Object.keys(b).length) return false
  for (const k of ka) if ((a as Record<string, unknown>)[k] !== (b as Record<string, unknown>)[k]) return false
  return true
}

export function reconcileArtifactList(prev: ReadonlyArray<PublicArtifactMetadata> | undefined, next: PublicArtifactMetadata[]): PublicArtifactMetadata[] {
  if (prev === undefined) return next
  const prevById = new Map(prev.map((item) => [item.id, item]))
  let allSame = prev.length === next.length
  const merged = next.map((item, i) => {
    const existing = prevById.get(item.id)
    if (existing && (existing === item || shallowEqualObj(existing, item))) {
      if (allSame && prev[i] !== existing) allSame = false
      return existing
    }
    allSame = false
    return item
  })
  return allSame ? (prev as PublicArtifactMetadata[]) : merged
}

export interface HelmxZustandState {
  auth: AuthSlice
  prefs: PrefsSlice
  catalog: CatalogSlice
  modelsLoaded: boolean
  live: LiveState
  nav: NavSlice
  workspaceTabs: WorkspaceTabsControllerState
  floatingPages: readonly FloatingPage[]
  splitGroups: WorkspaceGroups
  rightTabMeta: ReadonlyMap<string, ScreenTabMetaUpdate>
  visiblePaneConversationIds: readonly number[]
  readingPaneTarget: ResolvedTarget | null
  rememberedRightConversationIds: ReadonlyArray<number>
  rememberedRightDrafts: readonly RightStageScreenFrame[]
  conversationArtifacts: Record<number, PublicArtifactMetadata[]>
  loadErrors: Record<string, string>
  notices: ToastNotice[]
  homeLandingSettled: boolean
  profilesSlice: ProfilesSlice
  hostProfilesSlice: HostProfilesSlice | undefined
  hostModelsSlice: HostModelsSlice | undefined
  hostNodesSlice: HostNodesSlice | undefined
  groupedUi: GroupedUiSpecs
  pluginsUiSlice: PluginsUiSlice
  pluginsSnapshot: UsePluginsResult
  summaryById: ReadonlyMap<number, ConversationSummary>
  treeWorkspacesByConv: ReadonlyMap<number, ReadonlyArray<WorkspaceConversationNode>>
  pluginById: ReadonlyMap<string, PluginSummary>
  pendingAsksByConv: ReadonlyMap<number, AskSpec[]>
  backgroundBadgeDocKeys: Set<string>
  conversationBackground: ConversationBackgroundSlice
  locationTargets: LocationTargetsSlice
  workbench: WorkbenchSlice
  locationState: WorkspaceLocationState
  homeLandingPending: boolean
}

export type HelmxZustandStore = StoreApi<HelmxZustandState> & {
  subscribe: {
    (listener: (state: HelmxZustandState, prevState: HelmxZustandState) => void): () => void
    <U>(
      selector: (state: HelmxZustandState) => U,
      listener: (selectedState: U, previousSelectedState: U) => void,
      options?: { equalityFn?: (a: U, b: U) => boolean; fireImmediately?: boolean },
    ): () => void
  }
}

export function createHelmxZustandStore(options: {
  readonly bootLocation: WorkspaceLocationState
  readonly needsHomeLanding: boolean
  readonly restoredRightStage?: boolean
  readonly initialRightStage?: RightStageState
  readonly initialRightCollapsed?: boolean
  readonly initialRightMaximized?: boolean
  readonly initialRightLocked?: boolean
  readonly initialUiPreferences?: UiPreferences
  readonly initialSplitGroups?: WorkspaceGroups
}): HelmxZustandStore {
  const themePreference = getStoredPreference()
  const localePreference = getStoredLocalePreference()
  const initialRightStage = options.bootLocation.primaryTarget.kind === 'group' ? EMPTY_RIGHT_STAGE :
    options.initialRightStage ??
    (options.bootLocation.rightFrame !== null
      ? openRightStageTab(EMPTY_RIGHT_STAGE, options.bootLocation.rightFrame, { mode: 'pinned' })
      : EMPTY_RIGHT_STAGE)
  const initialRightCollapsed = initialRightStage.tabs.length > 0 && options.initialRightCollapsed === true
  const initialRightOpen = initialRightStage.tabs.length > 0 && !initialRightCollapsed
  const initialRightMaximized = initialRightOpen && options.initialRightMaximized === true
  const initialRightLocked = initialRightStage.tabs.length > 0 && options.initialRightLocked === true
  const live = emptyLiveState()
  const groupedUi = groupUiContributions([])
  const nav: NavSlice = {
    primaryTarget: options.bootLocation.primaryTarget,
    rightStage: initialRightStage,
    restoredRightStage: options.restoredRightStage === true,
    rightTarget: initialRightOpen ? rightStageActiveAsResolvedTarget(initialRightStage) : null,
    rightOpen: initialRightOpen,
    rightCollapsed: initialRightCollapsed,
    rightMaximized: initialRightMaximized,
    rightLocked: initialRightLocked,
    focusedPanel: initialRightMaximized ? 'split' : 'primary',
    sidebarCollapsed: getStoredSidebarCollapsed(),
    focusMode: false,
    focusModeSnapshot: null,
    pendingEscAbortConversationId: null,
    workbenchOpen: initialRightOpen && isActiveRightWorkbench(initialRightStage),
    workbenchTab: (initialRightOpen ? activeRightWorkbenchTab(initialRightStage) : undefined) ?? DEFAULT_WORKBENCH_TAB,
    workbenchParams: null,
    activeModal: options.bootLocation.activeModal,
    // Boot (refresh / new tab) applies the entry anchors of the booted location: primary `?entry=` first, else the active right conversation frame.
    highlightedEntry: conversationEntryHighlight(options.bootLocation.primaryTarget) ?? conversationEntryHighlight(initialRightOpen ? activeRightStageFrame(initialRightStage) : null) ?? null,
    searchFocusAnchor: null,
  }
  const initialState: HelmxZustandState = {
    auth: {
      authReady: false, authConfigured: false, authenticated: false, authError: null,
      sseConnected: false, ssePhase: 'disconnected', sseReconnectAttempt: 0, connectionError: null, kernelBootId: null,
    },
    prefs: {
      themePreference, theme: resolveTheme(themePreference),
      localePreference, locale: resolveLocale(localePreference),
      quietNotifyEnabled: getStoredQuietNotify(),
      uiPreferences: options.initialUiPreferences ?? createDefaultUiPreferences(),
    },
    catalog: {
      profiles: [], profilesLoaded: false, assetsLoaded: false, models: [], modelDefaults: {},
      providers: [], credentials: [], skills: [], actions: [], pluginConfigCatalog: [], templates: [],
    },
    modelsLoaded: false,
    live,
    nav,
    workspaceTabs: createEmptyWorkspaceTabsState(),
    floatingPages: [],
    splitGroups: options.initialSplitGroups ?? {},
    rightTabMeta: new Map(),
    visiblePaneConversationIds: [],
    readingPaneTarget: null,
    rememberedRightConversationIds: EMPTY_REMEMBERED_RIGHT_CONVERSATION_IDS,
    rememberedRightDrafts: [],
    conversationArtifacts: {},
    loadErrors: {},
    notices: [],
    homeLandingSettled: !options.needsHomeLanding,
    profilesSlice: { profiles: [], profilesLoaded: false, assetsLoaded: false },
    hostProfilesSlice: undefined,
    hostModelsSlice: undefined,
    hostNodesSlice: undefined,
    groupedUi,
    pluginsUiSlice: { plugins: live.plugins, uiContributions: live.uiContributions, groupedUi },
    pluginsSnapshot: { plugins: live.plugins, screens: groupedUi.screens },
    summaryById: conversationIndex(live.conversations),
    treeWorkspacesByConv: new Map(),
    pluginById: new Map(),
    pendingAsksByConv: new Map(),
    backgroundBadgeDocKeys: new Set(),
    conversationBackground: {
      badgeDocs: EMPTY_BADGE_DOCS,
      pendingBadgeDocs: EMPTY_PENDING_BADGE_DOCS,
      snapshot: { unknown: false, byConversation: EMPTY_BACKGROUND_INDEX },
    },
    locationTargets: {
      primaryTarget: nav.primaryTarget, rightTarget: nav.rightTarget, rightOpen: nav.rightOpen,
      rightCollapsed: nav.rightCollapsed, rightMaximized: nav.rightMaximized, rightLocked: nav.rightLocked, focusedPanel: nav.focusedPanel,
    },
    workbench: { workbenchOpen: nav.workbenchOpen, workbenchTab: nav.workbenchTab, workbenchParams: null },
    locationState: {
      primaryTarget: nav.primaryTarget,
      rightFrame: initialRightOpen ? (activeRightStageFrame(nav.rightStage) ?? null) : null,
      activeModal: nav.activeModal,
    },
    homeLandingPending: options.needsHomeLanding,
  }
  const store = createStore<HelmxZustandState>()(subscribeWithSelector(() => initialState)) as HelmxZustandStore
  store.getInitialState = store.getState
  return store
}

function recomputeBackground(
  prev: HelmxZustandState,
  workbenchPanels: GroupedUiSpecs['workbenchPanels'],
  conversations: ConversationSummary[],
  pluginDocs: Record<string, unknown>,
  locale: HelmxLocale,
  change?: SummaryChange,
): Partial<HelmxZustandState> {
  const prevSlice = prev.conversationBackground
  const prevByConv = prevSlice.snapshot.byConversation
  const panelsChanged = workbenchPanels !== prev.groupedUi.workbenchPanels
  const docsChanged = pluginDocs !== prev.live.pluginDocs && [...prev.backgroundBadgeDocKeys].some(k =>
    Object.hasOwn(prev.live.pluginDocs, k) !== Object.hasOwn(pluginDocs, k) || prev.live.pluginDocs[k] !== pluginDocs[k])
  const sourcesChanged = panelsChanged || docsChanged || locale !== prev.prefs.locale
  const single = !sourcesChanged ? change : undefined
  const scopeChanged = single
    ? workbenchPanels.some(({ spec }) => spec.badge?.byConversationField &&
      (!!single.before && matchesUiScope(single.before, spec.scope)) !== (!!single.after && matchesUiScope(single.after, spec.scope)))
    : conversations !== prev.live.conversations
  if (!sourcesChanged && !scopeChanged && single?.before?.contextUsage?.compacting === single?.after?.contextUsage?.compacting) return {}
  let nextBadgeDocs = prevSlice.badgeDocs
  let nextBadgeDocKeys = prev.backgroundBadgeDocKeys
  if (panelsChanged || scopeChanged) {
    const collected = collectBackgroundBadgeDocs(workbenchPanels, conversations)
    if (collected.length !== prevSlice.badgeDocs.length || collected.some((d, i) => d.pluginId !== prevSlice.badgeDocs[i]!.pluginId || d.doc !== prevSlice.badgeDocs[i]!.doc)) {
      nextBadgeDocs = collected.length === 0 ? EMPTY_BADGE_DOCS : Object.freeze(collected)
      nextBadgeDocKeys = new Set(nextBadgeDocs.map((ref) => `${ref.pluginId}/${ref.doc}`))
    }
  }
  const rawPending = new Set<string>()
  for (const ref of nextBadgeDocs) {
    const k = `${ref.pluginId}/${ref.doc}`
    if (!Object.hasOwn(pluginDocs, k)) rawPending.add(k)
  }
  const samePending = rawPending.size === prevSlice.pendingBadgeDocs.size && [...rawPending].every((k) => prevSlice.pendingBadgeDocs.has(k))
  const nextPending = samePending ? prevSlice.pendingBadgeDocs : rawPending.size === 0 ? EMPTY_PENDING_BADGE_DOCS : rawPending
  const nextUnknown = nextPending.size > 0
  const raw = summarizeConversationBackgroundActivity({
    panels: workbenchPanels, conversations: single ? (single.after ? [single.after] : []) : conversations,
    pluginDocs, locale, t: createWebTranslator(locale),
  })
  let byConversation = prevByConv
  if (single) {
    const id = (single.before ?? single.after)!.id
    const before = prevByConv.get(id), after = raw.get(id)
    if (before?.active !== after?.active || before?.summary !== after?.summary) {
      const updated = new Map(prevByConv)
      if (after) updated.set(id, after)
      else updated.delete(id)
      byConversation = updated
    }
  } else {
    let changed = raw.size !== prevByConv.size
    for (const [id, value] of raw) {
      const old = prevByConv.get(id)
      if (old && old.active === value.active && old.summary === value.summary) raw.set(id, old)
      else changed = true
    }
    if (changed) byConversation = raw
  }
  const nextSnapshot = prevSlice.snapshot.unknown === nextUnknown && prevByConv === byConversation
    ? prevSlice.snapshot : Object.freeze({ unknown: nextUnknown, byConversation: byConversation.size ? publishBackgroundIndex(byConversation) : EMPTY_BACKGROUND_INDEX })
  const out: Partial<HelmxZustandState> = { backgroundBadgeDocKeys: nextBadgeDocKeys }
  if (nextBadgeDocs !== prevSlice.badgeDocs || nextPending !== prevSlice.pendingBadgeDocs || nextSnapshot !== prevSlice.snapshot) {
    out.conversationBackground = { badgeDocs: nextBadgeDocs, pendingBadgeDocs: nextPending, snapshot: nextSnapshot }
  }
  return out
}

export function deriveNextAuthPatch(prev: HelmxZustandState, patch: Partial<AuthSlice>): Partial<HelmxZustandState> | null {
  const next: AuthSlice = { ...prev.auth, ...patch }
  return shallowEqualObj(prev.auth, next) ? null : { auth: next }
}

export function deriveNextPrefsPatch(prev: HelmxZustandState, patch: Partial<PrefsSlice>): Partial<HelmxZustandState> | null {
  const p = prev.prefs
  const next: PrefsSlice = { ...p, ...patch }
  if (
    p.theme === next.theme && p.themePreference === next.themePreference &&
    p.locale === next.locale && p.localePreference === next.localePreference &&
    p.quietNotifyEnabled === next.quietNotifyEnabled && areUiPreferencesEqual(p.uiPreferences, next.uiPreferences)
  ) return null
  return {
    prefs: next,
    ...(next.locale !== p.locale
      ? recomputeBackground(prev, prev.groupedUi.workbenchPanels, prev.live.conversations, prev.live.pluginDocs, next.locale)
      : {}),
  }
}

export function deriveNextCatalogPatch(prev: HelmxZustandState, patch: Partial<CatalogSlice>): Partial<HelmxZustandState> | null {
  const prevCat = prev.catalog
  const next: CatalogSlice = { ...prevCat, ...patch }
  const out: Partial<HelmxZustandState> = {}
  let changed = !shallowEqualObj(prevCat, next)
  if (next.profiles !== prevCat.profiles || next.profilesLoaded !== prevCat.profilesLoaded || next.assetsLoaded !== prevCat.assetsLoaded) {
    out.profilesSlice = { profiles: next.profiles, profilesLoaded: next.profilesLoaded, assetsLoaded: next.assetsLoaded }
    changed = true
  }
  if (next.profilesLoaded !== prevCat.profilesLoaded || (next.profilesLoaded && next.profiles !== prevCat.profiles)) {
    out.hostProfilesSlice = next.profilesLoaded ? next.profiles : undefined
    changed = true
  }
  const nextModelsLoaded = patch.assetsLoaded === false ? false : patch.models !== undefined ? true : prev.modelsLoaded
  if (nextModelsLoaded !== prev.modelsLoaded) { out.modelsLoaded = nextModelsLoaded; changed = true }
  const prevReady = prevCat.assetsLoaded && prev.modelsLoaded
  const nextReady = next.assetsLoaded && nextModelsLoaded
  if (nextReady !== prevReady || (nextReady && (next.models !== prevCat.models || next.modelDefaults !== prevCat.modelDefaults))) {
    out.hostModelsSlice = nextReady ? { models: next.models, ...next.modelDefaults } : undefined
    changed = true
  }
  if (!changed) return null
  out.catalog = next
  return out
}

export function collectSecondaryNavConversationIds(nav: Pick<NavSlice, 'rightStage' | 'activeModal' | 'highlightedEntry'>): Set<number> {
  const ids = new Set<number>(collectRightStageConversationIds(nav.rightStage))
  const modalId = modalConversationId(nav.activeModal)
  if (modalId !== undefined) ids.add(modalId)
  if (nav.highlightedEntry !== null) ids.add(nav.highlightedEntry.conversationId)
  return ids
}

export function deriveNextNavPatch(
  prev: HelmxZustandState,
  patch: Partial<NavSlice>,
  bootLocation: WorkspaceLocationState,
  bootNeedsHomeLanding: boolean,
): Partial<HelmxZustandState> | null {
  const prevNav = prev.nav
  const next: NavSlice = { ...prevNav, ...patch }
  if (next.primaryTarget.kind === 'group') next.rightStage = EMPTY_RIGHT_STAGE
  const rightStageChanged = !isSameRightStageState(prevNav.rightStage, next.rightStage)
  if (!rightStageChanged) next.rightStage = prevNav.rightStage
  if (next.rightStage.tabs.length === 0) { next.rightCollapsed = false; next.rightLocked = false }
  next.rightOpen = next.rightStage.tabs.length > 0 && !next.rightCollapsed
  if (!next.rightOpen) {
    if (next.focusedPanel !== 'primary') next.focusedPanel = 'primary'
    if (next.rightMaximized) next.rightMaximized = false
  } else if (next.rightMaximized && next.focusedPanel !== 'split') {
    next.focusedPanel = 'split'
  }
  const derivedRightTarget = next.rightOpen ? rightStageActiveAsResolvedTarget(next.rightStage) : null
  const rightTargetChanged = !isSameResolvedTarget(prevNav.rightTarget, derivedRightTarget)
  next.rightTarget = rightTargetChanged ? derivedRightTarget : prevNav.rightTarget
  if (next.requestedAsk && ![next.primaryTarget, next.rightTarget].some(t =>
    t?.kind === 'conversation' && t.conversationId === next.requestedAsk?.conversationId)) next.requestedAsk = undefined
  const activeWbTab = next.rightOpen ? activeRightWorkbenchTab(next.rightStage) : undefined
  next.workbenchOpen = activeWbTab !== undefined
  if (activeWbTab !== undefined) next.workbenchTab = activeWbTab
  if (!next.workbenchOpen || (next.workbenchParams !== null && next.workbenchParams.tab !== next.workbenchTab)) {
    next.workbenchParams = null
  }
  if (!rightStageChanged && !rightTargetChanged && shallowEqualObj(prevNav, next)) return null

  const out: Partial<HelmxZustandState> = { nav: next }
  if (
    next.primaryTarget !== prevNav.primaryTarget || rightTargetChanged || next.rightOpen !== prevNav.rightOpen ||
    next.rightCollapsed !== prevNav.rightCollapsed || next.rightMaximized !== prevNav.rightMaximized ||
    next.rightLocked !== prevNav.rightLocked || next.focusedPanel !== prevNav.focusedPanel
  ) {
    out.locationTargets = {
      primaryTarget: next.primaryTarget, rightTarget: next.rightTarget, rightOpen: next.rightOpen,
      rightCollapsed: next.rightCollapsed, rightMaximized: next.rightMaximized, rightLocked: next.rightLocked, focusedPanel: next.focusedPanel,
    }
  }
  if (next.workbenchOpen !== prevNav.workbenchOpen || next.workbenchTab !== prevNav.workbenchTab || next.workbenchParams !== prevNav.workbenchParams) {
    out.workbench = { workbenchOpen: next.workbenchOpen, workbenchTab: next.workbenchTab, workbenchParams: next.workbenchParams }
  }
  const prevRf = prev.locationState.rightFrame
  const nextRf = next.rightOpen ? (activeRightStageFrame(next.rightStage) ?? null) : null
  const rfChanged = (prevRf === null) !== (nextRf === null) || (prevRf !== null && nextRf !== null && !isSameRightStageFrame(prevRf, nextRf))
  if (next.primaryTarget !== prevNav.primaryTarget || rfChanged || next.activeModal !== prevNav.activeModal) {
    const locationState: WorkspaceLocationState = { primaryTarget: next.primaryTarget, rightFrame: nextRf, activeModal: next.activeModal }
    out.locationState = locationState
    out.homeLandingPending = !prev.homeLandingSettled && bootNeedsHomeLanding && isSameLocationState(locationState, bootLocation)
  }
  return out
}

export function deriveNextLivePatch(prev: HelmxZustandState, nextLive: LiveState): Partial<HelmxZustandState> | null {
  if (nextLive === prev.live) return null
  const out: Partial<HelmxZustandState> = { live: nextLive }
  const convsChanged = nextLive.conversations !== prev.live.conversations
  const delta = convsChanged ? summaryChange(nextLive.conversations) : undefined
  const change = delta?.from.deref() === prev.live.conversations ? delta : undefined
  if (convsChanged) {
    out.summaryById = conversationIndex(nextLive.conversations)
    const topologyChanged = (c: ConversationSummary) => {
      const old = prev.summaryById.get(c.id)
      return !old || old.parentConversationId !== c.parentConversationId ||
        (old.nodeId ?? 'local') !== (c.nodeId ?? 'local') || (old.cwd ?? '') !== (c.cwd ?? '')
    }
    if (nextLive.conversations.length !== prev.summaryById.size ||
        (change?.after ? topologyChanged(change.after) : nextLive.conversations.some(topologyChanged))) {
      const nextNodes: WorkspaceConversationNode[] = []
      for (const c of change ? affectedConversations(nextLive.conversations, change) : nextLive.conversations) {
        const node: WorkspaceConversationNode = {
          id: c.id, nodeId: c.nodeId ?? 'local', cwd: typeof c.cwd === 'string' ? c.cwd : '',
          ...(c.parentConversationId !== undefined ? { parentConversationId: c.parentConversationId } : {}),
        }
        nextNodes.push(node)
      }
      const nextTreeMap = buildSameTreeWorkspacesMap(nextNodes)
      const groupCache = new Map<ReadonlyArray<WorkspaceConversationNode>, ReadonlyArray<WorkspaceConversationNode>>()
      for (const [id, list] of nextTreeMap) {
        if (list.length === 0) { nextTreeMap.set(id, EMPTY_TREE_WORKSPACES); continue }
        let stable = groupCache.get(list)
        if (!stable) {
          const prevList = prev.treeWorkspacesByConv.get(id)
          stable = prevList && prevList.length === list.length && prevList.every((a, i) => a.id === list[i]!.id && a.nodeId === list[i]!.nodeId && a.cwd === list[i]!.cwd && a.parentConversationId === list[i]!.parentConversationId) ? prevList : list
          groupCache.set(list, stable)
        }
        if (stable !== list) nextTreeMap.set(id, stable)
      }
      if (change) {
        const merged = new Map(prev.treeWorkspacesByConv)
        if (!change.after) merged.delete(change.before!.id)
        for (const [id, list] of nextTreeMap) merged.set(id, list)
        out.treeWorkspacesByConv = merged
      } else out.treeWorkspacesByConv = nextTreeMap
    }
  }
  if (nextLive.pendingAsks !== prev.live.pendingAsks) {
    const byConv = new Map<number, AskSpec[]>()
    for (const ask of nextLive.pendingAsks) {
      const arr = byConv.get(ask.conversationId)
      if (arr) arr.push(ask)
      else byConv.set(ask.conversationId, [ask])
    }
    for (const [cid, prevArr] of prev.pendingAsksByConv) {
      const nextArr = byConv.get(cid)
      if (nextArr && prevArr.length === nextArr.length && prevArr.every((x, i) => x === nextArr[i])) byConv.set(cid, prevArr)
    }
    out.pendingAsksByConv = byConv
  }
  if (nextLive.plugins !== prev.live.plugins) out.pluginById = new Map(nextLive.plugins.map((p) => [p.id, p]))
  const uiChanged = nextLive.uiContributions !== prev.live.uiContributions
  const groupedUi = uiChanged ? groupUiContributions(nextLive.uiContributions) : prev.groupedUi
  if (uiChanged) out.groupedUi = groupedUi
  if (nextLive.plugins !== prev.live.plugins || uiChanged) {
    out.pluginsUiSlice = { plugins: nextLive.plugins, uiContributions: nextLive.uiContributions, groupedUi }
    out.pluginsSnapshot = { plugins: nextLive.plugins, screens: groupedUi.screens }
  }
  if (convsChanged || uiChanged || nextLive.pluginDocs !== prev.live.pluginDocs) {
    Object.assign(out, recomputeBackground(prev, groupedUi.workbenchPanels, nextLive.conversations, nextLive.pluginDocs, prev.prefs.locale, change))
  }
  if (nextLive.nodesLoaded !== prev.live.nodesLoaded || (nextLive.nodesLoaded && nextLive.nodes !== prev.live.nodes)) {
    out.hostNodesSlice = nextLive.nodesLoaded ? nextLive.nodes : undefined
  }
  return out
}
