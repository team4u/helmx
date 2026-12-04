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
  SkillSummary,
  TimelineRendererSpec,
  ToolViewSpec,
  WorkbenchPanelSpec,
} from '@helmx/protocol/browser'
import { isCoreNamespace, matchesConversationScope, parsePluginUiContribution } from '@helmx/protocol/browser'
import type { ModelDescriptor } from './api.js'
import type { SessionDocKey } from './session-docs.js'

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

/** Screen param key: non-empty, limited to letters/digits/dot/underscore/hyphen (a stable sub-key inside the URL query namespace). */
export const SCREEN_PARAM_KEY_PATTERN = /^[A-Za-z0-9._-]+$/

/** Reserved names among URL param keys: refused on plain objects (prototype-pollution guard). */
const PROTOTYPE_PARAM_KEY_RE = /^(?:__proto__|constructor|prototype)$/

export const isPrototypeParamKey = (key: string): boolean => PROTOTYPE_PARAM_KEY_RE.test(key)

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
  | { kind: 'command-palette' }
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

export interface ToastNotice extends Omit<NotificationEvent, 'conversationId'> {
  id: string
  createdAt: number
  /** Explicit structured navigation target rendered as the toast action button. */
  target?: ResolvedTarget
}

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

/**
 * Parses a declarative navigation target string:
 * - 'conversation:1' / 'conversation:42'
 * - 'conversation:profile:assistant' -> finds the resident or latest conversation of that profileId
 * - 'conversation:tag:worker' -> finds the latest conversation carrying that tag
 * - 'agent:assistant' -> opens that agent's standby page (the conversation is created on first send)
 * - 'screen:builtin:triggers/manager' -> opens a full-screen plugin view
 * - 'screen:<pluginId>/<screenId>?k1=v1&k2=v2' -> opens a full-screen plugin view with route params
 *
 * Screen query strings are parsed strictly: invalid percent-encoding, empty
 * keys/values, duplicate keys and reserved prototype keys invalidate the whole
 * target.
 */
export function resolveTargetString(
  rawTarget: string,
  conversations: ConversationSummary[],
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
  if (target === 'plugins') {
    return { kind: 'plugins' }
  }
  if (target.startsWith('plugins:')) {
    const sub = target.slice('plugins:'.length).trim()
    if (sub === '') return { kind: 'plugins' }
    if (sub === 'core') return { kind: 'plugins', tab: 'core' }
    if (sub.startsWith('core/')) {
      const rest = sub.slice('core/'.length)
      if (rest === '') return { kind: 'plugins', tab: 'core' }
      const slashIdx = rest.indexOf('/')
      if (slashIdx === -1) return { kind: 'plugins', tab: 'core', coreOwner: rest }
      const coreOwner = rest.slice(0, slashIdx)
      const coreAction = rest.slice(slashIdx + 1)
      if (coreOwner === '' || coreAction.includes('/')) return null
      return coreAction === ''
        ? { kind: 'plugins', tab: 'core', coreOwner }
        : { kind: 'plugins', tab: 'core', coreOwner, coreAction }
    }
    if (isCoreNamespace(sub)) {
      const slashIdx = sub.indexOf('/')
      if (slashIdx === -1) return { kind: 'plugins', tab: 'core', coreOwner: sub }
      const coreOwner = sub.slice(0, slashIdx)
      const coreAction = sub.slice(slashIdx + 1)
      if (coreOwner === '' || coreAction.includes('/')) return null
      return coreAction === ''
        ? { kind: 'plugins', tab: 'core', coreOwner }
        : { kind: 'plugins', tab: 'core', coreOwner, coreAction }
    }
    return { kind: 'plugins', pluginId: sub }
  }
  if (target === 'profiles') {
    return { kind: 'profiles' }
  }
  if (target.startsWith('profiles:')) {
    const sub = target.slice('profiles:'.length).trim()
    if (sub === '') return { kind: 'profiles' }
    if (sub === 'templates') return { kind: 'profiles', tab: 'templates' }
    if (sub.startsWith('templates/')) {
      const templateId = sub.slice('templates/'.length)
      if (templateId === '' || templateId.includes('/')) return null
      return { kind: 'profiles', tab: 'templates', templateId }
    }
    return { kind: 'profiles', profileId: sub }
  }
  if (target === 'skills') {
    return { kind: 'skills' }
  }
  if (target.startsWith('skills:')) {
    const skillId = target.slice('skills:'.length).trim()
    return skillId === '' ? { kind: 'skills' } : { kind: 'skills', skillId }
  }
  if (target === 'nodes') {
    return { kind: 'nodes' }
  }
  if (target.startsWith('nodes:')) {
    const nodeId = target.slice('nodes:'.length).trim()
    return nodeId === '' ? { kind: 'nodes' } : { kind: 'nodes', nodeId }
  }
  if (target === 'models') {
    return { kind: 'models' }
  }
  if (target.startsWith('models:')) {
    const sub = target.slice('models:'.length).trim()
    if (sub === '') return { kind: 'models' }
    // models:defaults deep-links to the global defaults tab (upgraded from the historical virtual card)
    if (sub === 'defaults') return { kind: 'models', tab: 'defaults' }
    return { kind: 'models', providerId: sub }
  }
  if (target.startsWith('agent:')) {
    const profileId = target.slice('agent:'.length).trim()
    return profileId === '' ? null : { kind: 'agent', profileId }
  }
  if (target.startsWith('conversation:profile:')) {
    const profileId = target.slice('conversation:profile:'.length).trim()
    // Resident conversations first: those without parentConversationId are the
    // long-lived conversations created directly by plugins/users; derived
    // Workers (with a parent chain) are not included — no tag-name hardcoding.
    const resident = conversations.filter((c) => c.profileId === profileId && c.parentConversationId === undefined)
    const matched = resident[0] ?? conversations.find((c) => c.profileId === profileId)
    return matched ? { kind: 'conversation', conversationId: matched.id } : null
  }
  if (target.startsWith('conversation:tag:')) {
    const tag = target.slice('conversation:tag:'.length).trim()
    const matched = conversations.find((c) => c.tags.includes(tag))
    return matched ? { kind: 'conversation', conversationId: matched.id } : null
  }
  if (target.startsWith('conversation:')) {
    const idNum = Number(target.slice('conversation:'.length).trim())
    if (Number.isInteger(idNum) && idNum > 0) {
      return { kind: 'conversation', conversationId: idNum }
    }
    return null
  }
  if (target.startsWith('screen:')) {
    const rest = target.slice('screen:'.length).trim()
    const queryIdx = rest.indexOf('?')
    const pathPart = queryIdx === -1 ? rest : rest.slice(0, queryIdx)
    const slashIdx = pathPart.lastIndexOf('/')
    if (slashIdx <= 0 || slashIdx === pathPart.length - 1) return null
    const params = queryIdx === -1 ? undefined : parseScreenTargetQuery(rest.slice(queryIdx + 1))
    if (params === null) return null
    return {
      kind: 'screen',
      pluginId: pathPart.slice(0, slashIdx),
      screenId: pathPart.slice(slashIdx + 1),
      ...(params === undefined ? {} : { params }),
    }
  }
  return null
}

/**
 * Strictly parses a `k1=v1&k2=v2` query string into Screen params:
 * - keys must match SCREEN_PARAM_KEY_PATTERN (rejecting prototype keys such as
 *   __proto__ / constructor);
 * - values may contain any character but must not be empty; invalid
 *   percent-encoding (decodeURIComponent throwing) invalidates the whole string;
 * - duplicate keys invalidate the whole string (never silently pick one);
 *   returning undefined means no effective params.
 * Returning null means the query string is invalid and the caller must treat
 * the whole target as invalid.
 */
export function parseScreenTargetQuery(rawQuery: string): Record<string, string> | undefined | null {
  if (rawQuery === '') return undefined
  const seen = new Set<string>()
  const params: Record<string, string> = {}
  for (const pair of rawQuery.split('&')) {
    if (pair === '') return null
    const eqIdx = pair.indexOf('=')
    const rawKey = eqIdx === -1 ? pair : pair.slice(0, eqIdx)
    const rawValue = eqIdx === -1 ? '' : pair.slice(eqIdx + 1)
    if (eqIdx === -1 || rawKey === '' || rawValue === '') return null
    if (!SCREEN_PARAM_KEY_PATTERN.test(rawKey) || isPrototypeParamKey(rawKey)) return null
    if (seen.has(rawKey)) return null
    let value: string
    try {
      value = decodeURIComponent(rawValue)
    } catch {
      return null
    }
    if (value === '') return null
    seen.add(rawKey)
    params[rawKey] = value
  }
  return Object.keys(params).length === 0 ? undefined : params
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
  theme: ThemeMode
  themePreference: ThemePreference
  /** Current UI locale (resolved from localePreference; browser-derived default zh-* -> zh-CN, others -> en). */
  locale: HelmxLocale
  /** Stored UI locale preference ('auto' follows navigator.languages; manual value overrides). */
  localePreference: LocalePreference
  /** Background browser notification preference (localStorage persisted; delivered only when permission is granted). */
  quietNotifyEnabled: boolean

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
  /** Currently focused panel (memory only, not in the URL; reset to 'primary' when the right stage closes). */
  focusedPanel: FocusedPanel
  /** Desktop left secondary navigation collapsed state (localStorage persisted; not in the URL). */
  sidebarCollapsed: boolean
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
  checkAuth(): Promise<void>
  onAuthenticated(token: string): Promise<void>
  logout(): void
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
      committedFromStandbyProfileId?: string
    },
  ): void
  activateWorkspaceTab(key: string): void
  pinWorkspaceTab(key: string): void
  closeWorkspaceTab(key: string): void
  closeOtherWorkspaceTabs(keepKey: string): void
  closeWorkspaceTabsToRight(pivotKey: string): void
  closeAllWorkspaceTabs(): void
  reopenLastClosedWorkspaceTab(): void
  /** Publishes the sidebar working-set display order (root conversation ids) consumed by Alt+ArrowUp / ArrowDown. */
  setSidebarWorkingSet(ids: readonly number[]): void
  /** Updates the currently focused panel; switching to 'split' is ignored while the right stage is closed. */
  setFocusedPanel(panel: FocusedPanel): void
  /** Sets the desktop sidebar collapsed state and persists it. */
  setSidebarCollapsed(collapsed: boolean): void
  /** Toggles the desktop sidebar collapsed state and persists it. */
  toggleSidebarCollapsed(): void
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
  /** Activity Rail space switch: navigates the primary pane to the space's most recent target (space default when none remembered), pushing history. */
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
  invokePluginAction(pluginId: string, actionId: string, input: unknown, conversationId?: number): Promise<unknown>
}
