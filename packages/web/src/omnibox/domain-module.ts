import type {
  ActionManifest, ConversationSummary, CredentialSummary, HelmxLocale, ModelDisplayResolver, NodeInfo,
  OmniboxSurfaceContext, PluginConfigCatalogEntry, PluginSummary, Profile,
  PromptTemplate, ProviderConfig, SkillSummary,
} from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import type { ModelDescriptor } from '../lib/api.js'
import type { QualifiedCommand } from '../lib/commands-model.js'
import type { FocusedPanel, GroupedUiSpecs, LocalePreference, ResolvedTarget, ThemePreference } from '../lib/types.js'
import type { RightStageFrame } from '../lib/right-stage-model.js'
import type { PaneActions } from '../shell/pane-actions.js'
import type { GlobalActivitySummary } from '../shell/activity-model.js'
import type { ConversationBackgroundIndex } from '../shell/conversation-status-model.js'
import type { WorkspaceTabsControllerState } from '../shell/workspace-tabs-model.js'
import type { OmniboxItem, OmniboxItemAffinity, OmniboxSectionOrderKey, OmniboxTabGroupBucket } from './types.js'

export type { OmniboxItemAffinity }

export interface OmniboxActiveSurfaceSpec {
  surface: OmniboxSurfaceContext
  label: string
  icon?: string
  sectionOrder?: ReadonlyArray<OmniboxSectionOrderKey>
  emptyStateItems?: ReadonlyArray<OmniboxItem>
  filterable?: boolean
}

export interface OmniboxDomainBuildContext {
  activeTarget: ResolvedTarget
  paneActions?: PaneActions
  convertPaneTargets?: readonly RightStageFrame[]
  activePanel: FocusedPanel
  activePaneId?: string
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
  displayModel?: ModelDisplayResolver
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
  buildOpenTabItems?: (ctx: OmniboxDomainBuildContext) => OmniboxItem[]
  buildClosedTabItems?: (ctx: OmniboxDomainBuildContext) => OmniboxItem[]
  buildTabGroups?: (ctx: OmniboxDomainBuildContext) => OmniboxTabGroupBucket[]
  buildPageItems?: (ctx: OmniboxDomainBuildContext) => OmniboxItem[]
  buildCommandItems?: (ctx: OmniboxDomainBuildContext) => OmniboxItem[]
  buildContextCommands?: (ctx: OmniboxDomainBuildContext) => OmniboxItem[]
  buildConversationItems?: (ctx: OmniboxDomainBuildContext) => OmniboxItem[]
  buildRecentConversationItems?: (ctx: OmniboxDomainBuildContext) => OmniboxItem[]
  describeActiveSurface?: (ctx: OmniboxDomainBuildContext, pages?: OmniboxItem[]) => OmniboxActiveSurfaceSpec | null
}
