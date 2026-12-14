import type { OmniboxScope } from '../omnibox/types.js'
import type {
  ActionManifest,
  ArtifactMetadata,
  AskSpec,
  CommandSpec,
  ComposerCompleterSpec,
  MarkdownCodeBlockSpec,
  ConversationDetail,
  ConversationEntry,
  ConversationLive,
  ConversationScope,
  ConversationScopeTarget,
  ConversationSummary,
  CredentialSummary,
  HelmxLocale,
  NodeInfo,
  NotificationEvent,
  PluginConfigCatalogEntry,
  PluginSummary,
  PluginSlotContributionSpec,
  PluginUiContribution,
  Profile,
  PromptTemplate,
  ProviderConfig,
  ScreenSpec,
  SettingsPanelSpec,
  SidebarItemSpec,
  SidebarViewsPreference,
  SkillSummary,
  TimelineRendererSpec,
  ToolViewSpec,
  UiPreferences,
  WorkbenchPanelSpec,
} from '@helmx/protocol/browser'
import {
  SCREEN_PARAM_KEY_PATTERN,
  isCoreNamespace,
  isPrototypeParamKey,
  matchesConversationScope,
  parseNavigationTarget,
  parsePluginUiContribution,
  parseScreenTargetQuery,
} from '@helmx/protocol/browser'
import type { ModelDescriptor } from './api.js'
import type { SessionDocKey } from './session-docs.js'
import { parseTargetValue } from './target-path-model.js'

export type { SessionDocKey }

/** Transient landing focus highlight request emitted by Omnibox (never persisted to the URL hash). */
export interface SearchFocusAnchor {
  anchorId: string
  seq: number
}

export type ThemeMode = 'light' | 'dark'
export type ThemePreference = 'system' | 'light' | 'dark'
export type LocalePreference = 'auto' | HelmxLocale
export type FocusedPanel = 'primary' | 'split'

export { SCREEN_PARAM_KEY_PATTERN, isPrototypeParamKey, parseScreenTargetQuery }

export type ModelsCenterTab = 'providers' | 'defaults'
export type PluginsCenterTab = 'plugins' | 'core'
export type ProfilesCenterTab = 'profiles' | 'templates'

export type ResolvedTarget =
  | { kind: 'conversation'; conversationId: number }
  | { kind: 'agent'; profileId: string; nodeId?: string; cwd?: string }
  | { kind: 'screen'; pluginId: string; screenId: string; params?: Record<string, string> }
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

/** Returns the conversation ID bound to a conversation-scoped modal, or `undefined` if unbound. */
export function modalConversationId(modal: ActiveModal): number | undefined {
  if (modal === null) return undefined
  if (
    modal.kind === 'artifact-preview' ||
    modal.kind === 'workspace-file' ||
    modal.kind === 'skill-preview'
  ) {
    return modal.conversationId
  }
  return undefined
}

export type { RightStageFrame, RightStageState, RightStageTabMode } from './right-stage-model.js'

export interface QualifiedUiSpec<T> {
  pluginId: string
  spec: T
}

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
  /** When true (default), clicking the action dismisses this toast after it settles. */
  dismissOnClick?: boolean
  onAction: () => void | Promise<void>
}

export interface ToastNotice
  extends Omit<NotificationEvent, 'conversationId' | 'title' | 'body' | 'browser' | 'suppressWhenViewing'> {
  id: string
  /** Display title resolved to the active UI locale when ingested from server events. */
  title: string
  /** Optional display body resolved to the active UI locale when ingested from server events. */
  body?: string
  createdAt: number
  /** Explicit structured navigation target rendered as the toast action button. */
  target?: ResolvedTarget
  /** Optional interactive action button rendered on the toast (e.g. Undo archive). */
  action?: ToastNoticeAction
  /** Optional auto-dismiss duration override (ms) for info notices. */
  durationMs?: number
}

export type SseConnectionPhase = 'connecting' | 'connected' | 'reconnecting' | 'disconnected'
export type SseRecoveryMode = 'resumed' | 'snapshot'

/** Whether the conversation or standby scope target matches the plugin-declared ConversationScope. */
export function matchesUiScope(
  conversation: ConversationScopeTarget | undefined,
  scope: ConversationScope | undefined,
): boolean {
  if (!scope) return true
  if (!conversation) return false
  return matchesConversationScope(scope, conversation)
}

/** Groups and orders the UI contribution list by extension surface. */
export function groupUiContributions(contributions: PluginUiContribution[]): GroupedUiSpecs {
  const grouped: GroupedUiSpecs = {
    sidebarItems: [],
    screens: [],
    timelineRenderers: [],
    markdownCodeBlocks: [],
    toolViews: [],
    composerCompleters: [],
    workbenchPanels: [],
    commands: [],
    settingsPanels: [],
    pluginSlots: [],
  }
  for (const item of contributions) {
    const known = parsePluginUiContribution(item)
    if (!known) continue
    switch (known.surface) {
      case 'sidebar.item':
        grouped.sidebarItems.push({ pluginId: known.pluginId, spec: known.spec })
        break
      case 'screen':
        grouped.screens.push({ pluginId: known.pluginId, spec: known.spec })
        break
      case 'timeline.renderer':
        grouped.timelineRenderers.push({ pluginId: known.pluginId, spec: known.spec })
        break
      case 'markdown.codeBlock':
        grouped.markdownCodeBlocks.push({ pluginId: known.pluginId, spec: known.spec })
        break
      case 'tool.view':
        grouped.toolViews.push({ pluginId: known.pluginId, spec: known.spec })
        break
      case 'composer.completer':
        grouped.composerCompleters.push({ pluginId: known.pluginId, spec: known.spec })
        break
      case 'workbench.panel':
        grouped.workbenchPanels.push({ pluginId: known.pluginId, spec: known.spec })
        break
      case 'commandPalette':
        grouped.commands.push({ pluginId: known.pluginId, spec: known.spec })
        break
      case 'plugin.slot':
        grouped.pluginSlots.push({ pluginId: known.pluginId, spec: known.spec })
        break
      case 'settings.panel':
        grouped.settingsPanels.push({ pluginId: known.pluginId, spec: known.spec })
        break
    }
  }
  const sidebarOrder = (spec: SidebarItemSpec): number => spec.order ?? 100
  grouped.sidebarItems.sort((a, b) => sidebarOrder(a.spec) - sidebarOrder(b.spec))
  grouped.workbenchPanels.sort((a, b) => (a.spec.order ?? 100) - (b.spec.order ?? 100))
  grouped.settingsPanels.sort((a, b) => (a.spec.order ?? 100) - (b.spec.order ?? 100))
  return grouped
}

/** The five management centers reachable through a declarative `<center>` / `<center>:<sub>` target string. */
const CENTER_TARGET_KINDS = ['plugins', 'profiles', 'skills', 'nodes', 'models'] as const
type CenterTargetKind = (typeof CENTER_TARGET_KINDS)[number]

/**
 * Declarative center targets map their prefix onto the canonical hash path
 * (`settings/<center>[/<sub>]`) and hand parsing to `parseTargetValue`, so the
 * address bar and plugin-authored target strings can never drift apart. The only
 * declarative sugar is the bare core-namespace shorthand: `plugins:core:host`
 * is equivalent to `plugins:core/core:host` (a `core:*` id can never be a plugin id).
 */
function resolveCenterTargetString(center: CenterTargetKind, target: string): ResolvedTarget | null {
  const sub = target === center ? '' : target.slice(center.length + 1).trim()
  if (center === 'plugins' && isCoreNamespace(sub)) {
    return parseTargetValue(`settings/plugins/core/${sub}`)
  }
  return parseTargetValue(sub === '' ? `settings/${center}` : `settings/${center}/${sub}`)
}

/**
 * Parses a declarative navigation target string:
 * - 'conversation:1' / 'conversation:42'
 * - 'conversation:profile:assistant' -> finds the resident or latest conversation of that profileId
 * - 'conversation:tag:worker' -> finds the latest conversation carrying that tag
 * - 'agent:assistant' -> opens that agent's standby page (the conversation is created on first send)
 * - 'screen:builtin:triggers/manager' -> opens a full-screen plugin view
 * - 'screen:<pluginId>/<screenId>?k1=v1&k2=v2' -> opens a full-screen plugin view with route params
 * - 'overview' / 'overview?k=v' -> conversation overview (optionally with filter params)
 * - the five management centers: 'plugins', 'plugins:<pluginId>', 'plugins:core[/<coreOwner>[/<coreAction>]]',
 *   'profiles', 'profiles:<profileId>', 'profiles:templates[/<templateId>]', 'skills:<skillId>',
 *   'nodes:<nodeId>', 'models', 'models:<providerId>', 'models:defaults', 'models:<providerId>/defaults'
 *   (sub-path grammar is the canonical hash path grammar, see target-path-model.ts)
 *
 * Screen query strings are parsed strictly: invalid percent-encoding, empty
 * keys/values, duplicate keys and reserved prototype keys invalidate the whole
 * target.
 */
export function resolveTargetString(
  rawTarget: string,
  conversations: ReadonlyArray<ConversationSummary>,
): ResolvedTarget | null {
  const target = rawTarget.trim()
  if (target === 'overview') {
    return { kind: 'overview' }
  }
  if (target.startsWith('overview?')) {
    const params = parseScreenTargetQuery(target.slice('overview?'.length))
    if (params === null) return null
    return params === undefined ? { kind: 'overview' } : { kind: 'overview', params }
  }
  const center = CENTER_TARGET_KINDS.find((kind) => target === kind || target.startsWith(`${kind}:`))
  if (center !== undefined) return resolveCenterTargetString(center, target)
  const parsed = parseNavigationTarget(target)
  if (parsed === null || parsed.kind === 'artifact') return null
  if (parsed.kind === 'agent') {
    return { kind: 'agent', profileId: parsed.profileId }
  }
  if (parsed.kind === 'conversation_profile') {
    // Resident conversations first: those without parentConversationId are the
    // long-lived conversations created directly by plugins/users; derived
    // Workers (with a parent chain) are not included — no tag-name hardcoding.
    const resident = conversations.filter((c) => c.profileId === parsed.profileId && c.parentConversationId === undefined)
    const matched = resident[0] ?? conversations.find((c) => c.profileId === parsed.profileId)
    return matched ? { kind: 'conversation', conversationId: matched.id } : null
  }
  if (parsed.kind === 'conversation_tag') {
    const matched = conversations.find((c) => c.tags.includes(parsed.tag))
    return matched ? { kind: 'conversation', conversationId: matched.id } : null
  }
  if (parsed.kind === 'conversation') {
    return { kind: 'conversation', conversationId: parsed.conversationId }
  }
  return {
    kind: 'screen',
    pluginId: parsed.pluginId,
    screenId: parsed.screenId,
    ...(parsed.params === undefined ? {} : { params: parsed.params }),
  }
}

export function isSameResolvedTarget(a: ResolvedTarget | null, b: ResolvedTarget | null): boolean {
  if (a === null || b === null) return a === b
  if (a.kind === 'conversation' && b.kind === 'conversation') {
    return a.conversationId === b.conversationId
  }
  if (a.kind === 'agent' && b.kind === 'agent') {
    return a.profileId === b.profileId && (a.nodeId ?? undefined) === (b.nodeId ?? undefined) && (a.cwd ?? undefined) === (b.cwd ?? undefined)
  }
  if (a.kind === 'screen' && b.kind === 'screen') {
    if (a.pluginId !== b.pluginId || a.screenId !== b.screenId) return false
    const ap = a.params ?? {}
    const bp = b.params ?? {}
    const apKeys = Object.keys(ap)
    const bpKeys = Object.keys(bp)
    if (apKeys.length !== bpKeys.length) return false
    return apKeys.every((key) => Object.hasOwn(bp, key) && bp[key] === ap[key])
  }
  if (a.kind === 'overview' && b.kind === 'overview') {
    const ap = a.params ?? {}
    const bp = b.params ?? {}
    const apKeys = Object.keys(ap)
    const bpKeys = Object.keys(bp)
    if (apKeys.length !== bpKeys.length) return false
    return apKeys.every((key) => Object.hasOwn(bp, key) && bp[key] === ap[key])
  }
  if (a.kind === 'plugins' && b.kind === 'plugins') {
    const aTab: PluginsCenterTab = a.tab === 'core' || (a.coreOwner !== undefined && a.coreOwner !== '') ? 'core' : 'plugins'
    const bTab: PluginsCenterTab = b.tab === 'core' || (b.coreOwner !== undefined && b.coreOwner !== '') ? 'core' : 'plugins'
    return (
      aTab === bTab &&
      a.pluginId === b.pluginId &&
      a.coreOwner === b.coreOwner &&
      a.coreAction === b.coreAction
    )
  }
  if (a.kind === 'profiles' && b.kind === 'profiles') {
    const aTab: ProfilesCenterTab =
      a.tab === 'templates' || (a.templateId !== undefined && a.templateId !== '') ? 'templates' : 'profiles'
    const bTab: ProfilesCenterTab =
      b.tab === 'templates' || (b.templateId !== undefined && b.templateId !== '') ? 'templates' : 'profiles'
    return aTab === bTab && a.profileId === b.profileId && a.templateId === b.templateId
  }
  if (a.kind === 'skills' && b.kind === 'skills') {
    return a.skillId === b.skillId && (a.nodeId ?? undefined) === (b.nodeId ?? undefined)
  }
  if (a.kind === 'nodes' && b.kind === 'nodes') {
    return a.nodeId === b.nodeId
  }
  if (a.kind === 'models' && b.kind === 'models') {
    return a.providerId === b.providerId && a.tab === b.tab
  }
  return false
}

/** Sidebar space: conversations / views / settings (the three top-level
 * navigation sections of the Activity Rail). The space is derived uniquely
 * from the primary target (spaceForTarget), not an independent URL/store
 * state; Rail clicks navigate straight to the space's main-stage target via
 * store.openSpace. */
export type SidebarSpace = 'conversations' | 'views' | 'settings'

/** System center target keys (shared by the settings-space vertical list and sidebar-space derivation). */
export const CENTER_TARGETS = ['profiles', 'models', 'skills', 'nodes', 'plugins'] as const

/** Derives the space from the primary target: screen -> views, system
 * centers -> settings, everything else -> conversations. The sidebar space is
 * a derived value of the primary target; the URL expresses only the target. */
export function spaceForTarget(target: ResolvedTarget): SidebarSpace {
  if (target.kind === 'screen') return 'views'
  if ((CENTER_TARGETS as readonly string[]).includes(target.kind)) return 'settings'
  return 'conversations'
}

export const COMPACT_MOBILE_MAX_WIDTH = 680
/**
 * Shared `<= 860px` breakpoint: the navigation sidebar turns into an off-canvas drawer,
 * the workspace tab bar hides, and opening a new vertical split is suppressed.
 */
export const SPLIT_NARROW_MAX_WIDTH = 860
export const COMPACT_MOBILE_DETAIL_TURNS = 5
export const DESKTOP_DETAIL_TURNS = 10
/** Minimum desktop viewport width at which the right stage renders inline beside the primary stage. */
export const RIGHT_STAGE_INLINE_MIN_WIDTH = 1024

/** Whether the current viewport is a compact mobile layout (`<= 680px`). */
export function isCompactMobileViewport(): boolean {
  if (typeof window === 'undefined') return false
  if (typeof window.matchMedia === 'function') {
    return window.matchMedia(`(max-width: ${COMPACT_MOBILE_MAX_WIDTH}px)`).matches
  }
  return typeof window.innerWidth === 'number' && window.innerWidth > 0 && window.innerWidth <= COMPACT_MOBILE_MAX_WIDTH
}

/** Whether the current viewport suppresses opening a new vertical split (`<= 860px`). */
export function isNarrowViewportForSplit(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia(`(max-width: ${SPLIT_NARROW_MAX_WIDTH}px)`).matches
}

/** Whether the current viewport renders the right stage inline beside the primary stage (`>= 1024px`). */
export function isInlineRightStageViewport(): boolean {
  if (typeof window === 'undefined') return false
  if (typeof window.matchMedia === 'function') {
    return window.matchMedia(`(min-width: ${RIGHT_STAGE_INLINE_MIN_WIDTH}px)`).matches
  }
  return typeof window.innerWidth === 'number' && window.innerWidth >= RIGHT_STAGE_INLINE_MIN_WIDTH
}

/** Whether a management center shortcut opened from conversation/standby should target the right split. */
export function shouldOpenCenterInRightSplit(
  isSplit: boolean | undefined,
  rightTabCount: number,
): boolean {
  return isSplit === true || (rightTabCount === 0 && isInlineRightStageViewport())
}

/** Default turn count for conversation detail requests based on current viewport width. */
export function defaultConversationDetailTurns(): number {
  return isCompactMobileViewport() ? COMPACT_MOBILE_DETAIL_TURNS : DESKTOP_DETAIL_TURNS
}

export interface HelmxStoreValue {
  // Auth & connection state
  authReady: boolean
  authConfigured: boolean
  authenticated: boolean
  authError: string | null
  connectionError: string | null
  loadErrors: Record<string, string>
  sseConnected: boolean
  ssePhase: SseConnectionPhase
  sseReconnectAttempt: number
  sseLastRecoveryMode: SseRecoveryMode | null
  theme: ThemeMode
  themePreference: ThemePreference
  /** Current UI locale (resolved from localePreference; browser-derived default zh-* -> zh-CN, others -> en). */
  locale: HelmxLocale
  /** Stored UI locale preference ('auto' follows navigator.languages; manual value overrides). */
  localePreference: LocalePreference
  /** Background browser notification preference (localStorage persisted; delivered only when permission is granted). */
  quietNotifyEnabled: boolean
  /** Server-persisted UI preferences (Activity Rail pinned sidebar views and order). */
  uiPreferences: UiPreferences

  // Core realtime data
  conversations: ConversationSummary[]
  conversationDetails: Record<number, ConversationDetail>
  conversationLives: Record<number, ConversationLive>
  conversationArtifacts: Record<number, ArtifactMetadata[]>
  pendingAsks: AskSpec[]
  plugins: PluginSummary[]
  uiContributions: PluginUiContribution[]
  groupedUi: GroupedUiSpecs
  pluginDocs: Record<string, unknown> // key: `${pluginId}/${docName}`
  nodes: NodeInfo[]
  /** Whether the host has received an authoritative node list this session (`snapshot.nodes`, `node.changed`, or `refreshNodes`). */
  nodesLoaded: boolean
  /** Current kernel boot generation (bootId of the SSE snapshot; null = no
   * snapshot received yet). Changes after a kernel restart; read-only
   * consumers such as version watching use it as a "re-probe" signal — it does
   * not imply the web assets were updated. */
  kernelBootId: string | null

  // Static config assets
  profiles: Profile[]
  /** Whether profiles finished loading independently of slower assets (models/skills/actions); releases home landing early. */
  profilesLoaded: boolean
  /** Whether static assets (profiles/models/skills/...) finished their first load this session (standby page distinguishes loading from non-existent). */
  assetsLoaded: boolean
  models: ModelDescriptor[]
  providers: ProviderConfig[]
  credentials: CredentialSummary[]
  skills: SkillSummary[]
  actions: ActionManifest[]
  pluginConfigCatalog: PluginConfigCatalogEntry[]
  templates: PromptTemplate[]

  // View routing & unified right-stage state
  primaryTarget: ResolvedTarget
  /** Host primary-stage workspace multi-tab working set state. */
  workspaceTabs: import('../shell/workspace-tabs-model.js').WorkspaceTabsControllerState
  /** Unified right-stage tab group state (`tabs`, `activeKey`, `mru`, optional `previewKey`). */
  rightStage: import('./right-stage-model.js').RightStageState
  /** Active frame projected as a ResolvedTarget (null when empty or when active frame is workbench/file/artifact). */
  rightTarget: ResolvedTarget | null
  /** Whether any frame is currently visible in the unified right stage (`rightStage.tabs.length > 0 && !rightCollapsed`). */
  rightOpen: boolean
  /** Whether the right stage is losslessly collapsed while preserving its open tabs (memory only, not in the URL). */
  rightCollapsed: boolean
  /** Desktop inline right-stage maximized state (memory only, not in the URL). */
  rightMaximized: boolean
  /** Whether the right stage stays locked across primary workspace tab switches (persisted in WorkspaceScene, not in the URL). */
  rightLocked: boolean
  /** Currently focused panel (memory only, not in the URL; reset to 'primary' when the right stage closes). */
  focusedPanel: FocusedPanel
  /** Desktop left secondary navigation collapsed state (localStorage persisted; not in the URL). */
  sidebarCollapsed: boolean
  /** Distraction-free focus mode hiding sidebars, tabs, and right split while preserving layout snapshot. */
  focusMode: boolean
  /** Conversation ID inside the 1.5s double-Esc abort confirmation window (null = not armed). */
  pendingEscAbortConversationId: number | null
  /** True while the active right-stage surface is a workbench panel (standalone workbench or conversation workbench tab). */
  workbenchOpen: boolean
  workbenchTab: string // 'artifacts' | `plugin:${pluginId}/${panelId}` (dynamic tab, falls back in WorkbenchSurfaceBody)
  /** Transient focus/deep-link payload delivered to the active workbench panel (never persisted to the URL). */
  workbenchParams: { tab: string; conversationId?: number; params: Readonly<Record<string, unknown>> } | null
  activeModal: ActiveModal
  highlightedEntry: { conversationId: number; entryId: string } | null
  /** Transient landing focus anchor emitted by Omnibox (memory only, never serialized to URL hash). */
  searchFocusAnchor: SearchFocusAnchor | null
  notices: ToastNotice[]

  // Actions
  setTheme(theme: ThemeMode): void
  setThemePreference(pref: ThemePreference): void
  toggleTheme(): void
  /** Sets the UI locale and persists the preference. */
  setLocale(locale: HelmxLocale): void
  /** Sets the UI locale preference ('auto' clears storage override and follows the browser). */
  setLocalePreference(pref: LocalePreference): void
  /** When enabling, requests browser notification permission first; on denial stays disabled with a toast notice; disabling takes effect immediately. */
  setQuietNotify(on: boolean): Promise<void>
  /** Optimistically updates sidebar view rail pinning/order and persists to the server via single-flight queue. */
  updateSidebarViewsPreference(next: SidebarViewsPreference): void
  /** Resets sidebar view rail pinning/order back to plugin defaults on the server. */
  resetSidebarViewsPreference(): void
  checkAuth(): Promise<void>
  onAuthenticated(token: string): Promise<void>
  refreshAssets(): Promise<void>
  /** Fully recalibrates the plugin list (after package install/update/remove; SSE plugin.changed remains the incremental truth, merged idempotently). */
  syncPlugins(plugins: PluginSummary[]): void
  refreshNodes(): Promise<NodeInfo[] | undefined>
  loadConversationDetail(
    conversationId: number,
    force?: boolean,
    opts?: { silent?: boolean; limit?: number; turns?: number },
  ): Promise<ConversationDetail | undefined>
  loadEarlierEntries(conversationId: number, opts?: { quiet?: boolean }): Promise<void>
  /** Backfills a single entry's full text (fetched on demand after server-side
   * timeline preview truncation): same upsert semantics as the
   * conversation.entry event (same id replaced in place, order preserved), no
   * network triggered, pagination cursor untouched). */
  backfillConversationEntry(conversationId: number, entry: ConversationEntry): void
  loadConversationArtifacts(conversationId: number, opts?: { silent?: boolean }): Promise<ArtifactMetadata[] | undefined>
  ensurePluginDoc(pluginId: string, docName: string, options?: { force?: boolean }): Promise<unknown>
  /** Explicit retry for a plugin public doc (clears retry-cooldown suppression and refetches immediately). */
  retryPluginDoc(pluginId: string, docName: string): Promise<unknown>
  /** Subscribes to a conversation-scoped doc tuple (ref-counted dedicated SSE stream; see lib/session-docs.ts). */
  subscribeSessionDoc(key: SessionDocKey, listener: () => void): () => void
  /** Keep-alive lease for a conversation-scoped doc tuple across `<Activity mode="hidden">` hides. */
  retainSessionDoc(key: SessionDocKey): () => void
  /** Reads the current cached state of a conversation-scoped doc (with error and deleted markers; empty state when unsubscribed). */
  getSessionDocState(key: SessionDocKey): { value?: unknown; hasValue: boolean; deleted: boolean; error?: string; connected: boolean }
  /** One-shot read of a conversation-scoped doc (GET /api/plugins/:id/docs/:name?conversationId=). */
  getPluginSessionDoc(pluginId: string, docName: string, conversationId: number): Promise<unknown>
  /** Explicit reconnect of a conversation-scoped doc (UI retry entry after a subscription error). */
  retrySessionDoc(key: SessionDocKey): void
  openTarget(
    target: string | ResolvedTarget,
    opts?: {
      split?: boolean
      focus?: boolean
      highlightEntryId?: string
      history?: 'push' | 'replace'
      tabMode?: 'preview' | 'pinned'
      replaceTarget?: string | ResolvedTarget
    },
  ): void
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
  /** Move a workspace tab (active tab by default) into the right split stage; when moving the active tab, falls back primary to the MRU neighbor tab. */
  moveWorkspaceTabToRightStage(key?: string): void
  /** Swap the primary pane target with a swappable right-stage frame (`conversation` / `screen` / `overview` / `agent` / `settings`). */
  swapPrimaryAndRightTarget(key?: string): void
  /** Publishes the sidebar working-set display order (root conversation ids) consumed by Alt+ArrowUp / ArrowDown. */
  setSidebarWorkingSet(ids: readonly number[]): void
  /** Updates the currently focused panel; switching to 'split' is ignored while the right stage is closed. */
  setFocusedPanel(panel: FocusedPanel): void
  /** Sets the desktop sidebar collapsed state and persists it. */
  setSidebarCollapsed(collapsed: boolean): void
  /** Toggles the desktop sidebar collapsed state and persists it. */
  toggleSidebarCollapsed(): void
  /** Enter or exit distraction-free focus mode (restores pre-focus layout when exiting). */
  setFocusMode(enabled: boolean): void
  /** Toggle distraction-free focus mode. */
  toggleFocusMode(): void
  /** Updates the current screen/overview route params (undefined deletes the key); applies to the primary pane when split is omitted. */
  setScreenParams(patch: Record<string, string | undefined>, options?: { split?: boolean; push?: boolean }): void
  setWorkbenchOpen(open: boolean): void
  setWorkbenchTab(tab: string): void
  /** Open (or focus) a conversation tab in the unified right stage. */
  openRightConversation(conversationId: number): void
  /** Open a flattened workbench panel tab in the right stage. */
  openRightWorkbench(options?: { tab?: string; conversationId?: number; params?: Record<string, unknown> }): void
  /** Losslessly collapse the right stage while preserving open tabs. */
  collapseRightStage(): void
  /** Re-open a collapsed right stage (or open the default workbench when empty). */
  expandRightStage(): void
  /** Activate a specific tab in the right stage by key. */
  activateRightTab(key: string): void
  /** Pin a preview tab in the right stage (removing its preview status). */
  pinRightTab(key: string): void
  /** Reorder a tab in the right stage to `toIndex`. */
  reorderRightTab(fromKey: string, toIndex: number): void
  /** Close a specific tab in the right stage by key. */
  closeRightTab(key: string): void
  /** Close all other tabs in the right stage except `keepKey`. */
  closeOtherRightTabs(keepKey: string): void
  /** Close all tabs to the right of `pivotKey` in the right stage. */
  closeRightTabsToRight(pivotKey: string): void
  /** Promote the specified (or active) right-stage target frame to the primary stage. */
  promoteRightTargetToPrimary(key?: string): void
  /** Open a workspace file preview (italic preview tab on desktop inline viewport, modal on narrow). */
  openFilePreview(options: {
    conversationId: number
    path: string
    startLine?: number
    endLine?: number
    mode?: import('./right-stage-model.js').RightStageTabMode
  }): void
  /** Open an artifact preview (italic preview tab on desktop inline viewport, modal on narrow). */
  openArtifactPreview(options: {
    artifactId: string
    conversationId?: number
    mode?: import('./right-stage-model.js').RightStageTabMode
  }): void
  /** Close all tabs in the right stage. */
  closeRightStage(): void
  /** Expand or restore the desktop inline right stage to full width. */
  setRightMaximized(maximized: boolean): void
  /** Toggle desktop inline right-stage maximization. */
  toggleRightMaximized(): void
  /** Lock or unlock the right stage across primary workspace tab switches. */
  setRightLocked(locked: boolean): void
  /** Toggle right-stage lock across primary workspace tab switches. */
  toggleRightLocked(): void
  /** Activity Rail space switch: navigates the primary pane to the most recently used open workspace tab in that space (or the space default when none is open), pushing history. */
  openSpace(space: SidebarSpace): void
  setActiveModal(modal: ActiveModal): void
  /** Requests a brief Quiet Surface focus highlight on `[data-search-anchor="<anchorId>"]` after Omnibox navigation. */
  focusSearchAnchor(anchorId: string): void
  /** Clears any active landing focus anchor highlight request. */
  clearSearchFocusAnchor(): void
  dismissNotice(id: string): void
  pauseNoticeTimer(id: string): void
  resumeNoticeTimer(id: string): void
  pushNotice(notice: Omit<ToastNotice, 'id' | 'createdAt'>): void
  reconnectLive(): void
  invokePluginAction(pluginId: string, actionId: string, input: unknown, conversationId?: number): Promise<unknown>
}
