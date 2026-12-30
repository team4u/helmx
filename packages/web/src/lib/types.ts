import type {
  ActionManifest, ContextReference, PublicArtifactMetadata, ConversationScope, ConversationScopeTarget, ConversationSummary,
  CredentialSummary, DraftScope, HelmxLocale, NotificationEvent, PluginConfigCatalogEntry,
  PluginUiContribution, Profile, PromptTemplate, ProviderConfig, SkillSummary, UiNoticeLevel, UiPreferences, UiSurfaceSpecs,
} from '@helmx/protocol/browser'
import { sameRecord } from './structural-equal.js'
import type { LiveState } from './live-state.js'
import type { HelmxStoreActions } from './store/types.js'
import {
  isCoreNamespace, isPrototypeParamKey, matchesConversationScope, parseNavigationTarget,
  parsePluginUiContribution, parseScreenTargetQuery, SCREEN_PARAM_KEY_PATTERN,
} from '@helmx/protocol/browser'
import type { OmniboxScope } from '../omnibox/types.js'
import type { WorkspaceTabsControllerState } from '../shell/workspace-tabs-model.js'
import type { ModelDescriptor } from './api.js'
import type { RightStageFrame, RightStageState, RightStageTabMode } from './right-stage-model.js'
import type { SessionDocKey } from './session-docs.js'
import { parseTargetValue } from './target-path-model.js'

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
  | { kind: 'agent'; draftId?: string; profileId: string; nodeId?: string; cwd?: string; workspaceId?: string; draftScope?: DraftScope }
  | { kind: 'screen'; pluginId: string; screenId: string; params?: Record<string, string> }
  | { kind: 'assistant' }
  | { kind: 'overview'; params?: Record<string, string> }
  | { kind: 'plugins'; pluginId?: string; tab?: PluginsCenterTab; coreOwner?: string; coreAction?: string }
  | { kind: 'profiles'; profileId?: string; tab?: ProfilesCenterTab; templateId?: string }
  | { kind: 'skills'; skillId?: string; nodeId?: string }
  | { kind: 'nodes'; nodeId?: string }
  | { kind: 'models'; providerId?: string; tab?: ModelsCenterTab }

export type DocumentTarget =
  | { kind: 'artifact'; artifactId: string; conversationId?: number }
  | { kind: 'file'; conversationId: number; path: string; startLine?: number; endLine?: number; binding?: string; expectedRevision?: string }

export function isDocumentTarget(target: ActiveModal | RightStageFrame): target is DocumentTarget {
  return target?.kind === 'file' || target?.kind === 'artifact'
}

export type ActiveModal =
  | { kind: 'draft'; title: string; target: Extract<ResolvedTarget, { kind: 'agent' }>; references: ContextReference[]; text: string }
  | { kind: 'command-palette'; splitMode?: boolean; initialScope?: OmniboxScope }
  | { kind: 'shortcuts' }
  | { kind: 'hub-changelog'; from?: string }
  | DocumentTarget
  | { kind: 'skill-preview'; skillId: string; conversationId?: number }
  | null

export const modalConversationId = (modal: ActiveModal): number | undefined =>
  modal && 'conversationId' in modal ? modal.conversationId : undefined

export interface QualifiedUiSpec<T> { pluginId: string; spec: T }

export type GroupedUiSpecs = {
  [S in keyof UiSurfaceSpecs as (typeof SURFACE_TO_BUCKET)[S]]: Array<QualifiedUiSpec<UiSurfaceSpecs[S]>>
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
  grouped.sidebarItems.sort((a, b) => byOrder(a, b) || `${a.pluginId}/${a.spec.id}`.localeCompare(`${b.pluginId}/${b.spec.id}`))
  grouped.workbenchPanels.sort(byOrder)
  grouped.settingsPanels.sort(byOrder)
  return grouped
}

export const CENTER_META = {
  profiles: { icon: 'bot', labelKey: 'shell.center.profiles' },
  models: { icon: 'key', labelKey: 'shell.center.models' },
  skills: { icon: 'sparkles', labelKey: 'shell.center.skills' },
  nodes: { icon: 'network', labelKey: 'shell.center.nodes' },
  plugins: { icon: 'puzzle', labelKey: 'shell.center.plugins' },
} as const
export const CENTER_TARGETS = Object.keys(CENTER_META) as readonly (keyof typeof CENTER_META)[]

export function resolveTargetString(rawTarget: string, conversations: ReadonlyArray<ConversationSummary>): ResolvedTarget | null {
  const target = rawTarget.trim()
  if (target === 'assistant') return { kind: 'assistant' }
  if (target === 'overview') return { kind: 'overview' }
  if (target.startsWith('overview?')) {
    const params = parseScreenTargetQuery(target.slice('overview?'.length))
    return params === null ? null : params ? { kind: 'overview', params } : { kind: 'overview' }
  }
  const center = CENTER_TARGETS.find((k) => target === k || target.startsWith(`${k}:`))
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

const sameParams = (a?: Record<string, string>, b?: Record<string, string>): boolean => sameRecord(a ?? {}, b ?? {})

/** Identity comparison (same tab / frame / slot); a conversation `entryId` anchor never changes identity. */
export function isSameResolvedTarget(a: ResolvedTarget | null, b: ResolvedTarget | null): boolean {
  if (!a || !b) return a === b
  if (a.kind !== b.kind) return false
  switch (a.kind) {
    case 'conversation': return a.conversationId === (b as typeof a).conversationId
    case 'agent': {
      const x = b as typeof a
      return a.draftId === x.draftId && a.profileId === x.profileId && a.nodeId === x.nodeId && a.cwd === x.cwd && a.workspaceId === x.workspaceId &&
        a.draftScope?.pluginId === x.draftScope?.pluginId && a.draftScope?.id === x.draftScope?.id
    }
    case 'screen': { const x = b as typeof a; return a.pluginId === x.pluginId && a.screenId === x.screenId && sameParams(a.params, x.params) }
    case 'assistant': return true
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

export const primaryPaneVisible = (rightOpen: boolean, maximized: boolean, inline = isInlineRightStageViewport()): boolean =>
  !rightOpen || (inline && !maximized)

export const shouldOpenCenterInRightSplit = (isSplit: boolean | undefined, rightTabCount: number): boolean =>
  isSplit === true || (rightTabCount === 0 && isInlineRightStageViewport())

export const defaultConversationDetailTurns = (): number =>
  isCompactMobileViewport() ? COMPACT_MOBILE_DETAIL_TURNS : DESKTOP_DETAIL_TURNS

export interface HelmxStoreValue extends HelmxStoreActions, Pick<LiveState,
  | 'conversations' | 'conversationDetails' | 'conversationLives' | 'pendingAsks'
  | 'plugins' | 'uiContributions' | 'pluginDocs' | 'nodes' | 'nodesLoaded'
> {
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
  conversationArtifacts: Record<number, PublicArtifactMetadata[]>
  groupedUi: GroupedUiSpecs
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
  rightStage: RightStageState
  rightTarget: ResolvedTarget | null
  rightOpen: boolean
  rightCollapsed: boolean
  rightMaximized: boolean
  rightLocked: boolean
  focusedPanel: FocusedPanel
  sidebarCollapsed: boolean
  pendingEscAbortConversationId: number | null
  workbenchOpen: boolean
  workbenchTab: string
  workbenchParams: { tab: string; conversationId?: number; params: Readonly<Record<string, unknown>> } | null
  activeModal: ActiveModal
  highlightedEntry: { conversationId: number; entryId: number } | null
  searchFocusAnchor: SearchFocusAnchor | null
  notices: ToastNotice[]
}
