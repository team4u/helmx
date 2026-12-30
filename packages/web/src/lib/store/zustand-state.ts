/**
 * Single Zustand vanilla store backing `HelmxExternalStore`:
 * keeps all derived slices referentially stable so `useStore` + `Object.is` never triggers spurious re-renders.
 */
import type { ScreenTabMetaUpdate } from '@helmx/ui'
import { createStore } from 'zustand/vanilla'
import { subscribeWithSelector } from 'zustand/middleware'
import {
  areUiPreferencesEqual,
  collectBackgroundBadgeDocs,
  createDefaultUiPreferences,
  type BackgroundBadgeDocRef,
  type PublicArtifactMetadata,
  type AskSpec,
  type ConversationSummary,
  type HelmxLocale,
  type HostModelsSlice,
  type PluginSummary,
  type UiPreferences,
  type UsePluginsResult,
} from '@helmx/protocol/browser'
import { buildSameTreeWorkspacesMap, type WorkspaceConversationNode } from '../../conversation/workspace-file-url.js'
import { createWebTranslator } from '../../i18n/catalog.js'
import { summarizeConversationBackgroundActivity } from '../../shell/background-activity-model.js'
import { publishBackgroundIndex } from '../../shell/conversation-status-model.js'
import { isTransientOverlayModal } from '../../shell/viewer-window-pool-model.js'
import { getStoredSidebarCollapsed } from '../../shell/shortcuts-model.js'
import { createEmptyWorkspaceTabsState, type WorkspaceTabsControllerState } from '../../shell/workspace-tabs-model.js'
import { affectedConversations, conversationIndex, projectConversationList, summaryChange, type SummaryChange } from '../conversation-index.js'
import { emptyLiveState, type LiveState } from '../live-state.js'
import {
  activeRightStageFrame,
  collectRightStageConversationIds,
  DEFAULT_WORKBENCH_TAB,
  EMPTY_RIGHT_STAGE,
  normalizeWorkbenchTab,
  isSameRightStageFrame,
  isSameRightStageState,
  openRightStageTab,
  rightStageFrameAsResolvedTarget,
  type RightStageFrame, type RightStageState, type RightStageWindow,
} from '../right-stage-model.js'
import { getStoredLocalePreference, getStoredPreference, getStoredQuietNotify, resolveLocale, resolveTheme } from '../theme-preferences.js'
import { matchesUiScope, conversationEntryHighlight, groupUiContributions, isSameResolvedTarget, modalConversationId, type GroupedUiSpecs, type ToastNotice } from '../types.js'
import { isSameLocationState, type WorkspaceLocationState } from '../url-hash-model.js'
import type {
  AuthSlice,
  CatalogSlice,
  ConversationBackgroundSlice,
  LocationTargetsSlice,
  NavSlice,
  PrefsSlice,
  ProfilesSlice,
  StoreUpdater,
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
  rightTabMeta: ReadonlyMap<string, ScreenTabMetaUpdate>
  rememberedRightConversationIds: ReadonlyArray<number>
  rememberedRightDrafts: readonly Extract<RightStageFrame, { kind: 'screen' | 'workbench' }>[]
  rightStageWindows: readonly RightStageWindow[]
  conversationArtifacts: Record<number, PublicArtifactMetadata[]>
  loadErrors: Record<string, string>
  notices: ToastNotice[]
  homeLandingSettled: boolean
  profilesSlice: ProfilesSlice
  hostModelsSlice: HostModelsSlice | undefined
  groupedUi: GroupedUiSpecs
  pluginsSnapshot: UsePluginsResult
  conversationQueryVersion: number
  conversationList: ConversationSummary[]
  summaryById: ReadonlyMap<number, ConversationSummary>
  treeWorkspacesByConv: ReadonlyMap<number, ReadonlyArray<WorkspaceConversationNode>>
  pluginById: ReadonlyMap<string, PluginSummary>
  pendingAsksByConv: ReadonlyMap<number, AskSpec[]>
  backgroundBadgeDocKeys: Set<string>
  conversationBackground: ConversationBackgroundSlice
  locationState: WorkspaceLocationState
  homeLandingPending: boolean
}

export type HelmxZustandStore = ReturnType<typeof createHelmxZustandStore>

export const emptyCatalog = (): CatalogSlice => ({
  profiles: [], profilesLoaded: false, assetsLoaded: false, models: [], modelDefaults: {},
  providers: [], credentials: [], skills: [], actions: [], pluginConfigCatalog: [], templates: [],
})

// Boot and incremental navigation resolve the same active frame and panel constraints.
function resolveNavigation(input: Omit<NavSlice, 'rightOpen' | 'rightTarget' | 'workbenchOpen' | 'rightLocked'>, prev?: NavSlice): NavSlice {
  const { rightStage: stage } = input
  const rightStage = prev && isSameRightStageState(prev.rightStage, stage) ? prev.rightStage : stage
  const hasTabs = rightStage.tabs.length > 0
  const rightOpen = hasTabs && !input.rightCollapsed
  const rightMaximized = rightOpen && input.rightMaximized
  const frame = rightOpen ? activeRightStageFrame(rightStage) : undefined
  const target = frame ? rightStageFrameAsResolvedTarget(frame) : null
  const workbenchOpen = frame?.kind === 'workbench'
  const workbenchTab = workbenchOpen ? normalizeWorkbenchTab(frame.tab) : input.workbenchTab
  return {
    ...input, rightStage, rightOpen, rightMaximized,
    rightTarget: prev && isSameResolvedTarget(prev.rightTarget, target) ? prev.rightTarget : target,
    rightCollapsed: hasTabs && input.rightCollapsed,
    rightLocked: input.rightLockKey !== null,
    focusedPanel: !rightOpen ? 'primary' : rightMaximized ? 'split' : input.focusedPanel,
    workbenchOpen, workbenchTab,
    workbenchParams: workbenchOpen && input.workbenchParams?.tab === workbenchTab ? input.workbenchParams : null,
  }
}

export function selectLocationTargets({ nav }: HelmxZustandState): LocationTargetsSlice {
  const { primaryTarget, rightTarget, rightOpen, rightCollapsed, rightMaximized, rightLocked, focusedPanel } = nav
  return { primaryTarget, rightTarget, rightOpen, rightCollapsed, rightMaximized, rightLocked, focusedPanel }
}

export const selectHostNodes = ({ live }: HelmxZustandState) => live.nodesLoaded ? live.nodes : undefined
export const selectHostProfiles = ({ catalog }: HelmxZustandState) => catalog.profilesLoaded ? catalog.profiles : undefined

function locationState({ primaryTarget, rightStage, rightOpen, activeModal }: NavSlice): WorkspaceLocationState {
  return { primaryTarget, rightFrame: rightOpen ? activeRightStageFrame(rightStage) ?? null : null, activeModal }
}

export function createHelmxZustandStore(options: {
  readonly bootLocation: WorkspaceLocationState
  readonly needsHomeLanding: boolean
  readonly restoredRightStage?: boolean
  readonly initialRightStage?: RightStageState
  readonly initialRightCollapsed?: boolean
  readonly initialRightMaximized?: boolean
  readonly initialRightLockKey?: string | null
  readonly initialUiPreferences?: UiPreferences
}) {
  const themePreference = getStoredPreference()
  const localePreference = getStoredLocalePreference()
  const live = emptyLiveState()
  const groupedUi = groupUiContributions([])
  const { primaryTarget, rightFrame, activeModal } = options.bootLocation
  const nav = resolveNavigation({
    primaryTarget, activeModal,
    rightStage: options.initialRightStage ?? (rightFrame ? openRightStageTab(EMPTY_RIGHT_STAGE, rightFrame) : EMPTY_RIGHT_STAGE),
    restoredRightStage: options.restoredRightStage === true,
    rightCollapsed: options.initialRightCollapsed === true,
    rightMaximized: options.initialRightMaximized === true,
    rightLockKey: options.initialRightLockKey ?? null,
    focusedPanel: 'primary',
    sidebarCollapsed: getStoredSidebarCollapsed(),
    pendingEscAbortConversationId: null,
    workbenchTab: DEFAULT_WORKBENCH_TAB,
    workbenchParams: null,
    highlightedEntry: null,
    searchFocusAnchor: null,
  })
  const location = locationState(nav)
  // Boot applies the primary entry anchor first, then the visible right conversation's anchor.
  nav.highlightedEntry = conversationEntryHighlight(primaryTarget) ?? conversationEntryHighlight(location.rightFrame) ?? null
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
    catalog: emptyCatalog(),
    modelsLoaded: false,
    live,
    nav,
    workspaceTabs: createEmptyWorkspaceTabsState(),
    rightTabMeta: new Map(),
    rememberedRightConversationIds: EMPTY_REMEMBERED_RIGHT_CONVERSATION_IDS,
    rememberedRightDrafts: [],
    rightStageWindows: [],
    conversationArtifacts: {},
    loadErrors: {},
    notices: [],
    homeLandingSettled: !options.needsHomeLanding,
    profilesSlice: { profiles: [], profilesLoaded: false, assetsLoaded: false },
    hostModelsSlice: undefined,
    groupedUi,
    pluginsSnapshot: { plugins: live.plugins, screens: groupedUi.screens },
    conversationQueryVersion: 0,
    conversationList: live.conversations,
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
    locationState: location,
    homeLandingPending: options.needsHomeLanding,
  }
  const store = createStore<HelmxZustandState>()(subscribeWithSelector(() => initialState))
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
  const { catalog } = prev
  const next = { ...catalog, ...patch }
  const modelsLoaded = patch.assetsLoaded === false ? false : patch.models !== undefined || prev.modelsLoaded
  if (modelsLoaded === prev.modelsLoaded && shallowEqualObj(catalog, next)) return null
  const out: Partial<HelmxZustandState> = { catalog: next }
  const { profiles, profilesLoaded, assetsLoaded } = next
  if (profiles !== catalog.profiles || profilesLoaded !== catalog.profilesLoaded || assetsLoaded !== catalog.assetsLoaded) {
    out.profilesSlice = { profiles, profilesLoaded, assetsLoaded }
  }
  if (modelsLoaded !== prev.modelsLoaded) out.modelsLoaded = modelsLoaded
  const ready = assetsLoaded && modelsLoaded
  if (ready !== (catalog.assetsLoaded && prev.modelsLoaded) || (ready && (next.models !== catalog.models || next.modelDefaults !== catalog.modelDefaults))) {
    out.hostModelsSlice = ready ? { models: next.models, ...next.modelDefaults } : undefined
  }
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
  const nav = resolveNavigation({ ...prev.nav, ...patch }, prev.nav)
  if (nav.requestedAsk && ![nav.primaryTarget, nav.rightTarget].some(t =>
    t?.kind === 'conversation' && t.conversationId === nav.requestedAsk?.conversationId)) nav.requestedAsk = undefined
  if (shallowEqualObj(prev.nav, nav)) return null
  const out: Partial<HelmxZustandState> = { nav }
  const location = locationState(nav)
  const before = prev.locationState.rightFrame
  const after = location.rightFrame
  const sameFrame = before === after || (before && after && isSameRightStageFrame(before, after))
  // Command and shortcut dialogs temporarily cover the current address, including its preview chain.
  if (!sameFrame || nav.primaryTarget !== prev.nav.primaryTarget || (nav.activeModal !== prev.nav.activeModal && !isTransientOverlayModal(nav.activeModal))) {
    out.locationState = location
    out.homeLandingPending = !prev.homeLandingSettled && bootNeedsHomeLanding && isSameLocationState(location, bootLocation)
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
    out.conversationList = projectConversationList(prev.conversationList, nextLive.conversations, change)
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
    out.pluginsSnapshot = { plugins: nextLive.plugins, screens: groupedUi.screens }
  }
  if (convsChanged || uiChanged || nextLive.pluginDocs !== prev.live.pluginDocs) {
    Object.assign(out, recomputeBackground(prev, groupedUi.workbenchPanels, nextLive.conversations, nextLive.pluginDocs, prev.prefs.locale, change))
  }
  return out
}
