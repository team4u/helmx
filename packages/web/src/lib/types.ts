import type {
  ActionManifest, PublicArtifactMetadata, AskSpec, CommandSpec, ComposerCompleterSpec, ConversationDetail,
  ConversationEntry, ConversationLive, ConversationScope, ConversationScopeTarget, ConversationSummary,
  CredentialSummary, DraftScope, HelmxLocale, MarkdownCodeBlockSpec, NodeInfo, NotificationEvent, PluginConfigCatalogEntry,
  PluginSlotContributionSpec, PluginSummary, PluginUiContribution, Profile, PromptTemplate, ProviderConfig,
  ScreenSpec, SettingsPanelSpec, SidebarItemSpec, SidebarViewsPreference, SkillSummary, TimelineRendererSpec,
  ToolViewSpec, UiNoticeLevel, UiPreferences, WorkbenchPanelSpec,
} from '@helmx/protocol/browser'
import {
  isCoreNamespace, isPrototypeParamKey, matchesConversationScope, parseNavigationTarget,
  parsePluginUiContribution, parseScreenTargetQuery, SCREEN_PARAM_KEY_PATTERN,
} from '@helmx/protocol/browser'
import type { OmniboxScope } from '../omnibox/types.js'
import type { WorkspaceTabsControllerState } from '../shell/workspace-tabs-model.js'
import type { ModelDescriptor } from './api.js'
import type { RightStageFrame, RightStageState, RightStageTabMode, RightStageTarget } from './right-stage-model.js'
import type { WorkspaceGroup } from './split-group-model.js'
import type { SessionDocKey } from './session-docs.js'
import { isValidSplitGroupId, parseTargetValue } from './target-path-model.js'

export { isPrototypeParamKey, parseScreenTargetQuery, SCREEN_PARAM_KEY_PATTERN }
export type { RightStageFrame, RightStageState, RightStageTabMode, SessionDocKey }

export interface SearchFocusAnchor { anchorId: string; seq: number }
export type ThemeMode = 'light' | 'dark'
export type ThemePreference = 'system' | 'light' | 'dark'
export type LocalePreference = 'auto' | HelmxLocale
export type FocusedPanel = 'primary' | 'split'
export type ModelsCenterTab = 'providers' | 'defaults'
export type PluginsCenterTab = 'plugins' | 'core'
export type ProfilesCenterTab = 'profiles' | 'templates'
export type SseConnectionPhase = 'connecting' | 'connected' | 'reconnecting' | 'disconnected'
export type SidebarSpace = 'conversations' | 'views' | 'settings'

export type ResolvedTarget =
  /**
   * `entryId` is a one-shot deep-link anchor (`#/c/<id>?entry=<entryId>`): it is applied into `nav.highlightedEntry`
   * when the location is applied (boot / `openTarget` / external URL), kept in the live target so the hash stays
   * shareable, but never part of tab identity (`isSameResolvedTarget`, `targetByKey`, persisted scene tokens).
   */
  | { kind: 'conversation'; conversationId: number; entryId?: number }
  | { kind: 'agent'; profileId: string; nodeId?: string; cwd?: string; draftScope?: DraftScope }
  | { kind: 'screen'; pluginId: string; screenId: string; params?: Record<string, string> }
  | { kind: 'group'; groupId: string }
  | { kind: 'overview'; params?: Record<string, string> }
  | { kind: 'plugins'; pluginId?: string; tab?: PluginsCenterTab; coreOwner?: string; coreAction?: string }
  | { kind: 'profiles'; profileId?: string; tab?: ProfilesCenterTab; templateId?: string }
  | { kind: 'skills'; skillId?: string; nodeId?: string }
  | { kind: 'nodes'; nodeId?: string }
  | { kind: 'models'; providerId?: string; tab?: ModelsCenterTab }

export type ActiveModal =
  | { kind: 'command-palette'; splitMode?: boolean; initialScope?: OmniboxScope }
  | { kind: 'shortcuts' }
  | { kind: 'hub-changelog'; from?: string }
  | { kind: 'artifact-preview'; artifactId: string; conversationId?: number }
  | { kind: 'workspace-file'; conversationId: number; path: string; startLine?: number; endLine?: number }
  | { kind: 'skill-preview'; skillId: string; conversationId?: number }
  | null

export const modalConversationId = (modal: ActiveModal): number | undefined =>
  modal && (modal.kind === 'artifact-preview' || modal.kind === 'workspace-file' || modal.kind === 'skill-preview')
    ? modal.conversationId
    : undefined

export interface QualifiedUiSpec<T> { pluginId: string; spec: T }

export interface GroupedUiSpecs {
  sidebarItems: Array<QualifiedUiSpec<SidebarItemSpec>>
  screens: Array<QualifiedUiSpec<ScreenSpec>>
  timelineRenderers: Array<QualifiedUiSpec<TimelineRendererSpec>>
  markdownCodeBlocks: Array<QualifiedUiSpec<MarkdownCodeBlockSpec>>
  toolViews: Array<QualifiedUiSpec<ToolViewSpec>>
  composerCompleters: Array<QualifiedUiSpec<ComposerCompleterSpec>>
  workbenchPanels: Array<QualifiedUiSpec<WorkbenchPanelSpec>>
  commands: Array<QualifiedUiSpec<CommandSpec>>
  settingsPanels: Array<QualifiedUiSpec<SettingsPanelSpec>>
  pluginSlots: Array<QualifiedUiSpec<PluginSlotContributionSpec>>
}

export interface ToastNoticeAction {
  label: string
  icon?: string
  ariaLabel?: string
  dismissOnClick?: boolean
  onAction: () => void | Promise<void>
}

export interface ToastNotice
  extends Omit<NotificationEvent, 'conversationId' | 'title' | 'body' | 'level' | 'browser' | 'suppressWhenViewing'> {
  id: string
  title: string
  body?: string
  createdAt: number
  target?: ResolvedTarget
  action?: ToastNoticeAction
  durationMs?: number
  level: UiNoticeLevel
  source?: 'plugin' | 'event'
}

export const matchesUiScope = (conv: ConversationScopeTarget | undefined, scope: ConversationScope | undefined): boolean =>
  !scope || (conv !== undefined && matchesConversationScope(scope, conv))

const SURFACE_TO_BUCKET = {
  'sidebar.item': 'sidebarItems',
  screen: 'screens',
  'timeline.renderer': 'timelineRenderers',
  'markdown.codeBlock': 'markdownCodeBlocks',
  'tool.view': 'toolViews',
  'composer.completer': 'composerCompleters',
  'workbench.panel': 'workbenchPanels',
  commandPalette: 'commands',
  'plugin.slot': 'pluginSlots',
  'settings.panel': 'settingsPanels',
} as const

export function groupUiContributions(contributions: PluginUiContribution[]): GroupedUiSpecs {
  const grouped: GroupedUiSpecs = {
    sidebarItems: [], screens: [], timelineRenderers: [], markdownCodeBlocks: [], toolViews: [],
    composerCompleters: [], workbenchPanels: [], commands: [], settingsPanels: [], pluginSlots: [],
  }
  for (const item of contributions) {
    const known = parsePluginUiContribution(item)
    if (!known) continue
    const bucket = SURFACE_TO_BUCKET[known.surface]
    ;(grouped[bucket] as Array<QualifiedUiSpec<unknown>>).push({ pluginId: known.pluginId, spec: known.spec })
  }
  const byOrder = (a: QualifiedUiSpec<{ order?: number }>, b: QualifiedUiSpec<{ order?: number }>) => (a.spec.order ?? 100) - (b.spec.order ?? 100)
  grouped.sidebarItems.sort(byOrder)
  grouped.workbenchPanels.sort(byOrder)
  grouped.settingsPanels.sort(byOrder)
  return grouped
}

const CENTER_TARGET_KINDS = ['plugins', 'profiles', 'skills', 'nodes', 'models'] as const
export const CENTER_TARGETS = ['profiles', 'models', 'skills', 'nodes', 'plugins'] as const

export function resolveTargetString(rawTarget: string, conversations: ReadonlyArray<ConversationSummary>): ResolvedTarget | null {
  const target = rawTarget.trim()
  if (target.startsWith('group:')) {
    const groupId = target.slice(6)
    return isValidSplitGroupId(groupId) ? { kind: 'group', groupId } : null
  }
  if (target === 'overview') return { kind: 'overview' }
  if (target.startsWith('overview?')) {
    const params = parseScreenTargetQuery(target.slice('overview?'.length))
    return params === null ? null : params ? { kind: 'overview', params } : { kind: 'overview' }
  }
  const center = CENTER_TARGET_KINDS.find((k) => target === k || target.startsWith(`${k}:`))
  if (center) {
    const sub = target === center ? '' : target.slice(center.length + 1).trim()
    if (center === 'plugins' && isCoreNamespace(sub)) return parseTargetValue(`settings/plugins/core/${sub}`)
    return parseTargetValue(sub ? `settings/${center}/${sub}` : `settings/${center}`)
  }
  const parsed = parseNavigationTarget(target)
  if (!parsed || parsed.kind === 'artifact') return null
  if (parsed.kind === 'agent') return { kind: 'agent', profileId: parsed.profileId }
  if (parsed.kind === 'conversation') return { kind: 'conversation', conversationId: parsed.conversationId, ...(parsed.entryId !== undefined ? { entryId: parsed.entryId } : {}) }
  if (parsed.kind === 'conversation_profile') {
    const matched = conversations.find((c) => c.profileId === parsed.profileId && c.parentConversationId === undefined) ?? conversations.find((c) => c.profileId === parsed.profileId)
    return matched ? { kind: 'conversation', conversationId: matched.id } : null
  }
  if (parsed.kind === 'conversation_tag') {
    const matched = conversations.find((c) => c.tags.includes(parsed.tag))
    return matched ? { kind: 'conversation', conversationId: matched.id } : null
  }
  return { kind: 'screen', pluginId: parsed.pluginId, screenId: parsed.screenId, ...(parsed.params ? { params: parsed.params } : {}) }
}

const sameParams = (a?: Record<string, string>, b?: Record<string, string>): boolean => {
  const ap = a ?? {}, bp = b ?? {}
  const ka = Object.keys(ap)
  return ka.length === Object.keys(bp).length && ka.every((k) => Object.hasOwn(bp, k) && bp[k] === ap[k])
}

/** Identity comparison (same tab / frame / slot); a conversation `entryId` anchor never changes identity. */
export function isSameResolvedTarget(a: ResolvedTarget | null, b: ResolvedTarget | null): boolean {
  if (!a || !b) return a === b
  if (a.kind !== b.kind) return false
  switch (a.kind) {
    case 'conversation': return a.conversationId === (b as typeof a).conversationId
    case 'agent': {
      const x = b as typeof a
      return a.profileId === x.profileId && a.nodeId === x.nodeId && a.cwd === x.cwd &&
        a.draftScope?.pluginId === x.draftScope?.pluginId && a.draftScope?.id === x.draftScope?.id
    }
    case 'screen': { const x = b as typeof a; return a.pluginId === x.pluginId && a.screenId === x.screenId && sameParams(a.params, x.params) }
    case 'group': return a.groupId === (b as typeof a).groupId
    case 'overview': return sameParams(a.params, (b as typeof a).params)
    case 'plugins': {
      const x = b as typeof a
      const aTab: PluginsCenterTab = a.tab === 'core' || Boolean(a.coreOwner) ? 'core' : 'plugins'
      const bTab: PluginsCenterTab = x.tab === 'core' || Boolean(x.coreOwner) ? 'core' : 'plugins'
      return aTab === bTab && a.pluginId === x.pluginId && a.coreOwner === x.coreOwner && a.coreAction === x.coreAction
    }
    case 'profiles': {
      const x = b as typeof a
      const aTab: ProfilesCenterTab = a.tab === 'templates' || Boolean(a.templateId) ? 'templates' : 'profiles'
      const bTab: ProfilesCenterTab = x.tab === 'templates' || Boolean(x.templateId) ? 'templates' : 'profiles'
      return aTab === bTab && a.profileId === x.profileId && a.templateId === x.templateId
    }
    case 'skills': { const x = b as typeof a; return a.skillId === x.skillId && (a.nodeId ?? undefined) === (x.nodeId ?? undefined) }
    case 'nodes': return a.nodeId === (b as typeof a).nodeId
    case 'models': { const x = b as typeof a; return a.providerId === x.providerId && a.tab === x.tab }
  }
}

/**
 * Highlight request derived from a conversation target / right-stage frame anchor: the single bridge from the
 * `?entry=` deep link to `nav.highlightedEntry` (the existing timeline scroll-and-flash jump).
 */
export const conversationEntryHighlight = (
  t: { kind: string; conversationId?: number; entryId?: number } | null | undefined,
): { conversationId: number; entryId: number } | undefined =>
  t?.kind === 'conversation' && t.conversationId !== undefined && t.entryId !== undefined
    ? { conversationId: t.conversationId, entryId: t.entryId }
    : undefined

/** Drop the anchor for tab identity / persisted scene tokens (anchors are bound to the location, not the tab). */
export const withoutConversationEntryAnchor = (t: ResolvedTarget): ResolvedTarget =>
  t.kind === 'conversation' && t.entryId !== undefined ? { kind: 'conversation', conversationId: t.conversationId } : t

export const spaceForTarget = (target: ResolvedTarget): SidebarSpace =>
  target.kind === 'screen' ? 'views' : (CENTER_TARGETS as readonly string[]).includes(target.kind) ? 'settings' : 'conversations'

export const COMPACT_MOBILE_MAX_WIDTH = 680
export const SPLIT_NARROW_MAX_WIDTH = 860
export const COMPACT_MOBILE_DETAIL_TURNS = 5
export const DESKTOP_DETAIL_TURNS = 10
export const RIGHT_STAGE_INLINE_MIN_WIDTH = 1024
/**
 * Narrow overlay dialogs merge their navigation into the active frame topbar (back + `[N]`) only
 * while compact. The overlay is `min(740px, 94vw)` wide, so its usable width exceeds the compact
 * `680px` boundary once the viewport is wider than `680 / 0.94 ≈ 723px`; wider tablet overlays
 * keep the horizontal tab strip exactly like the desktop inline pane.
 */
export const RIGHT_STAGE_OVERLAY_COMPACT_MAX_WIDTH = 723

export const isCompactMobileViewport = (): boolean =>
  typeof window !== 'undefined' && (typeof window.matchMedia === 'function' ? window.matchMedia(`(max-width: ${COMPACT_MOBILE_MAX_WIDTH}px)`).matches : typeof window.innerWidth === 'number' && window.innerWidth > 0 && window.innerWidth <= COMPACT_MOBILE_MAX_WIDTH)

export const isNarrowViewportForSplit = (): boolean =>
  typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(`(max-width: ${SPLIT_NARROW_MAX_WIDTH}px)`).matches

export const isInlineRightStageViewport = (): boolean =>
  typeof window !== 'undefined' && (typeof window.matchMedia === 'function' ? window.matchMedia(`(min-width: ${RIGHT_STAGE_INLINE_MIN_WIDTH}px)`).matches : typeof window.innerWidth === 'number' && window.innerWidth >= RIGHT_STAGE_INLINE_MIN_WIDTH)

export const shouldOpenCenterInRightSplit = (isSplit: boolean | undefined, rightTabCount: number): boolean =>
  isSplit === true || (rightTabCount === 0 && isInlineRightStageViewport())

export const defaultConversationDetailTurns = (): number =>
  isCompactMobileViewport() ? COMPACT_MOBILE_DETAIL_TURNS : DESKTOP_DETAIL_TURNS

export interface HelmxStoreValue {
  authReady: boolean
  authConfigured: boolean
  authenticated: boolean
  authError: string | null
  connectionError: string | null
  loadErrors: Record<string, string>
  sseConnected: boolean
  ssePhase: SseConnectionPhase
  sseReconnectAttempt: number
  theme: ThemeMode
  themePreference: ThemePreference
  locale: HelmxLocale
  localePreference: LocalePreference
  quietNotifyEnabled: boolean
  uiPreferences: UiPreferences
  conversations: ConversationSummary[]
  conversationDetails: Record<number, ConversationDetail>
  conversationLives: Record<number, ConversationLive>
  conversationArtifacts: Record<number, PublicArtifactMetadata[]>
  pendingAsks: AskSpec[]
  plugins: PluginSummary[]
  uiContributions: PluginUiContribution[]
  groupedUi: GroupedUiSpecs
  pluginDocs: Record<string, unknown>
  nodes: NodeInfo[]
  nodesLoaded: boolean
  kernelBootId: string | null
  profiles: Profile[]
  profilesLoaded: boolean
  assetsLoaded: boolean
  models: ModelDescriptor[]
  providers: ProviderConfig[]
  credentials: CredentialSummary[]
  skills: SkillSummary[]
  actions: ActionManifest[]
  pluginConfigCatalog: PluginConfigCatalogEntry[]
  templates: PromptTemplate[]
  primaryTarget: ResolvedTarget
  workspaceTabs: WorkspaceTabsControllerState
  splitGroups: Readonly<Record<string, WorkspaceGroup>>
  rightStage: RightStageState
  rightTarget: RightStageTarget | null
  rightOpen: boolean
  rightCollapsed: boolean
  rightMaximized: boolean
  rightLocked: boolean
  focusedPanel: FocusedPanel
  sidebarCollapsed: boolean
  focusMode: boolean
  pendingEscAbortConversationId: number | null
  workbenchOpen: boolean
  workbenchTab: string
  workbenchParams: { tab: string; conversationId?: number; params: Readonly<Record<string, unknown>> } | null
  activeModal: ActiveModal
  highlightedEntry: { conversationId: number; entryId: number } | null
  searchFocusAnchor: SearchFocusAnchor | null
  notices: ToastNotice[]
  setTheme(theme: ThemeMode): void
  setThemePreference(pref: ThemePreference): void
  toggleTheme(): void
  setLocale(locale: HelmxLocale): void
  setLocalePreference(pref: LocalePreference): void
  setQuietNotify(on: boolean): Promise<void>
  updateSidebarViewsPreference(next: SidebarViewsPreference): void
  resetSidebarViewsPreference(): void
  checkAuth(): Promise<void>
  onAuthenticated(token: string): Promise<void>
  refreshAssets(): Promise<void>
  syncPlugins(plugins: PluginSummary[]): void
  refreshNodes(): Promise<NodeInfo[] | undefined>
  loadConversationDetail(conversationId: number, force?: boolean, opts?: { silent?: boolean; limit?: number; turns?: number; latest?: boolean }): Promise<ConversationDetail | undefined>
  loadConversationAroundEntry(conversationId: number, entryId: number, options?: { signal?: AbortSignal; savedAtEntryId?: number; isCurrent?: () => boolean }): Promise<'ready' | 'missing' | 'unavailable'>
  loadNewerEntries(conversationId: number): Promise<void>
  loadEarlierEntries(conversationId: number, opts?: { quiet?: boolean }): Promise<void>
  backfillConversationEntry(conversationId: number, entry: ConversationEntry): void
  loadConversationArtifacts(conversationId: number, opts?: { silent?: boolean }): Promise<PublicArtifactMetadata[] | undefined>
  ensurePluginDoc(pluginId: string, docName: string, options?: { force?: boolean }): Promise<unknown>
  retryPluginDoc(pluginId: string, docName: string): Promise<unknown>
  subscribeSessionDoc(key: SessionDocKey, listener: () => void): () => void
  retainSessionDoc(key: SessionDocKey): () => void
  getSessionDocState(key: SessionDocKey): { value?: unknown; hasValue: boolean; deleted: boolean; error?: string; connected: boolean }
  getPluginSessionDoc(pluginId: string, docName: string, conversationId: number): Promise<unknown>
  retrySessionDoc(key: SessionDocKey): void
  /** `highlightEntryId` is sugar for a conversation `entryId` anchor: the highlight jump also lands in the shareable `?entry=` hash. */
  openTarget(target: string | ResolvedTarget, opts?: { split?: boolean; focus?: boolean; highlightEntryId?: number; history?: 'push' | 'replace'; tabMode?: 'preview' | 'pinned'; replaceTarget?: string | ResolvedTarget }): void
  createSplitGroup(targets: readonly RightStageFrame[], title?: string): void
  groupWorkspaceTabs(keys: readonly string[], mode: WorkspaceGroup['mode'], groupId?: string, extra?: readonly RightStageFrame[]): void
  dissolveGroup(groupId: string): void
  transferGroupPane(groupId: string, paneId: string, toGroupId: string): void
  updateSplitGroup(group: WorkspaceGroup): void
  floatPage(target: RightStageFrame, groupId?: string): void
  restoreFloatingPage(id: string): void
  moveSplitPaneToTab(paneId: string): boolean
  closeTarget(target: string | ResolvedTarget, opts?: { force?: boolean }): void
  activateWorkspaceTab(key: string): void
  pinWorkspaceTab(key: string): void
  reorderWorkspaceTab(fromKey: string, toIndex: number): void
  closeWorkspaceTab(key: string, opts?: { force?: boolean }): void
  closeOtherWorkspaceTabs(keepKey: string, opts?: { force?: boolean }): void
  closeWorkspaceTabsToRight(pivotKey: string, opts?: { force?: boolean }): void
  closeAllWorkspaceTabs(opts?: { force?: boolean }): void
  closeWorkspaceTabGroup(groupId: string, opts?: { force?: boolean }): void
  reopenClosedWorkspaceTab(key: string): void
  reopenLastClosedWorkspaceTab(): void
  moveWorkspaceTabToRightStage(key?: string): void
  swapPrimaryAndRightTarget(key?: string): void
  setSidebarWorkingSet(ids: readonly number[]): void
  setFocusedPanel(panel: FocusedPanel): void
  setSidebarCollapsed(collapsed: boolean): void
  toggleSidebarCollapsed(): void
  setFocusMode(enabled: boolean): void
  toggleFocusMode(): void
  setScreenParams(patch: Record<string, string | undefined>, options?: { split?: boolean; push?: boolean }): void
  setWorkbenchOpen(open: boolean): void
  setWorkbenchTab(tab: string): void
  openRightConversation(conversationId: number): void
  openRightWorkbench(options?: { focus?: boolean; tab?: string; conversationId?: number; params?: Record<string, unknown> }): void
  collapseRightStage(): void
  expandRightStage(): void
  activateRightTab(key: string): void
  pinRightTab(key: string): void
  reorderRightTab(fromKey: string, toIndex: number): void
  closeRightTab(key: string, opts?: { force?: boolean }): void
  closeOtherRightTabs(keepKey: string, opts?: { force?: boolean }): void
  closeRightTabsToRight(pivotKey: string, opts?: { force?: boolean }): void
  promoteRightTargetToPrimary(key?: string): void
  openFilePreview(options: import('./preview-model.js').FilePreviewRequest): void
  openArtifactPreview(options: import('./preview-model.js').ArtifactPreviewRequest): void
  closeRightStage(opts?: { force?: boolean }): void
  setRightMaximized(maximized: boolean): void
  toggleRightMaximized(): void
  setRightLocked(locked: boolean): void
  toggleRightLocked(): void
  openSpace(space: SidebarSpace): void
  setActiveModal(modal: ActiveModal): void
  focusSearchAnchor(anchorId: string): void
  clearSearchFocusAnchor(): void
  dismissNotice(id: string): void
  pauseNoticeTimer(id: string): void
  resumeNoticeTimer(id: string): void
  pushNotice(notice: Omit<ToastNotice, 'id' | 'createdAt'>): void
  reconnectLive(): void
  invokePluginAction(pluginId: string, actionId: string, input: unknown, conversationId?: number, opts?: { intent?: 'query' }): Promise<unknown>
}
