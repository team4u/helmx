/**
 * Domain-autonomous Omnibox contributor contracts (pure IoC, zero mutable global registry,
 * zero extra store subscriptions).
 *
 * Each feature domain (`conversation`, `overview`, `profiles`, `models`, `skills`,
 * `nodes`, `plugins`, `shell`) exports a stateless `OmniboxDomainModule` declaring its
 * 0ms items, context commands, and active-surface spec. Matching & ranking stay strictly
 * centralized in `matcher.ts` and `ranker.ts`.
 */
import type {
  ActionManifest,
  ConversationSummary,
  CredentialSummary,
  HelmxLocale,
  NodeInfo,
  OmniboxSurfaceContext,
  PluginConfigCatalogEntry,
  PluginSummary,
  Profile,
  PromptTemplate,
  ProviderConfig,
  SkillSummary,
} from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import type { ModelDescriptor } from '../lib/api.js'
import type { QualifiedCommand } from '../lib/commands-model.js'
import type {
  FocusedPanel,
  GroupedUiSpecs,
  LocalePreference,
  ResolvedTarget,
  ThemePreference,
} from '../lib/types.js'
import type { GlobalActivitySummary } from '../shell/activity-model.js'
import type { ConversationBackgroundIndex } from '../shell/conversation-status-model.js'
import type { WorkspaceTabsControllerState } from '../shell/workspace-tabs-model.js'
import type { OmniboxItem, OmniboxItemAffinity, OmniboxSectionOrderKey, OmniboxTabGroupBucket } from './types.js'

export type { OmniboxItemAffinity }

export interface OmniboxActiveSurfaceSpec {
  surface: OmniboxSurfaceContext
  /** Human-readable localized label for the current surface (shown in Context Pill and `surface-context` header). */
  label: string
  /** Optional Lucide icon name for Context Pill and surface presentation. */
  icon?: string
  /** Preferred ordering of non-context sections in `all` scope when searching on this surface. */
  sectionOrder?: ReadonlyArray<OmniboxSectionOrderKey>
  /** Optional curated 0ms contextual items shown in empty state under `surface-context`. */
  emptyStateItems?: ReadonlyArray<OmniboxItem>
  /** Whether the user can activate the Context Pill filter on this surface (defaults to `true`). */
  filterable?: boolean
}

export interface OmniboxDomainBuildContext {
  activeTarget: ResolvedTarget
  activePanel: FocusedPanel
  activeSurface: OmniboxSurfaceContext
  activeConversation: ConversationSummary | undefined
  workbenchOpen: boolean
  rightOpen: boolean
  rightLocked?: boolean
  rightCollapsedTabCount?: number
  sidebarCollapsed: boolean
  themePreference: ThemePreference
  localePref: LocalePreference
  quietNotifyEnabled: boolean
  conversations: ReadonlyArray<ConversationSummary>
  background: ConversationBackgroundIndex
  profiles: ReadonlyArray<Profile>
  templates: ReadonlyArray<PromptTemplate>
  providers: ReadonlyArray<ProviderConfig>
  credentials: ReadonlyArray<CredentialSummary>
  models: ReadonlyArray<ModelDescriptor>
  skills: ReadonlyArray<SkillSummary>
  nodes: ReadonlyArray<NodeInfo>
  plugins: ReadonlyArray<PluginSummary>
  enabledPluginIds: ReadonlySet<string>
  actions: ReadonlyArray<ActionManifest>
  pluginConfigCatalog: ReadonlyArray<PluginConfigCatalogEntry>
  groupedUi: GroupedUiSpecs
  scopedPluginCommands: ReadonlyArray<QualifiedCommand>
  workspaceTabs?: WorkspaceTabsControllerState
  openWorkspaceTabKeys?: ReadonlySet<string>
  reopenableWorkspaceTab?: { key: string; label: string } | null
  globalActivity?: GlobalActivitySummary
  primaryTarget?: ResolvedTarget
  locale: HelmxLocale
  t: WebMessageTranslator
  setWorkbenchOpen: (open: boolean) => void
  closeRightStage: () => void
  expandRightStage?: () => void
  toggleRightLocked?: () => void
  moveWorkspaceTabToRightStage?: () => void
  reopenLastClosedWorkspaceTab?: () => void
  onInvokePluginCommand: (cmd: QualifiedCommand) => void
  openTargetRaw: (target: string) => void
  openShortcuts: () => void
  openActivity?: () => void
  toggleSidebarCollapsed?: () => void
  toggleTheme: () => void
  setLocalePreference?: (pref: LocalePreference) => void
  setLocale: (locale: HelmxLocale) => void
  setQuietNotify: (on: boolean) => Promise<void>
}

export interface OmniboxDomainModule {
  readonly id: string
  /** Synchronous 0ms open workspace tab items owned by this domain. */
  buildOpenTabItems?: (ctx: OmniboxDomainBuildContext) => OmniboxItem[]
  /** Synchronous 0ms recently closed workspace tab items owned by this domain. */
  buildClosedTabItems?: (ctx: OmniboxDomainBuildContext) => OmniboxItem[]
  /** Synchronous 0ms semantic tab groups (shared with mobile `<TabSwitcherDialog>`). */
  buildTabGroups?: (ctx: OmniboxDomainBuildContext) => OmniboxTabGroupBucket[]
  /** Synchronous 0ms page and settings items owned by this domain. */
  buildPageItems?: (ctx: OmniboxDomainBuildContext) => OmniboxItem[]
  /** Synchronous 0ms command items owned by this domain. */
  buildCommandItems?: (ctx: OmniboxDomainBuildContext) => OmniboxItem[]
  /** Synchronous 0ms context commands surfaced at the top of empty state when active. */
  buildContextCommands?: (ctx: OmniboxDomainBuildContext) => OmniboxItem[]
  /** Synchronous 0ms local conversation items owned by this domain. */
  buildConversationItems?: (ctx: OmniboxDomainBuildContext) => OmniboxItem[]
  /** Synchronous 0ms curated recent conversation items owned by this domain. */
  buildRecentConversationItems?: (ctx: OmniboxDomainBuildContext) => OmniboxItem[]
  /** Resolves active-surface presentation, section ordering, and empty-state curation if this domain owns `ctx.activeSurface`. */
  describeActiveSurface?: (ctx: OmniboxDomainBuildContext) => OmniboxActiveSurfaceSpec | null
}
