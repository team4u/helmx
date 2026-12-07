/**
 * Shared slice, subscription, and notification types for HelmxExternalStore.
 */
import type {
  ActionManifest,
  CredentialSummary,
  HelmxLocale,
  PluginConfigCatalogEntry,
  PluginSummary,
  PluginUiContribution,
  Profile,
  PromptTemplate,
  ProviderConfig,
  SkillSummary,
} from '@helmx/protocol/browser'
import type { ModelCatalogDefaults, ModelDescriptor } from '../api.js'
import type { RightStageState } from '../right-stage-model.js'
import type {
  ActiveModal,
  FocusedPanel,
  GroupedUiSpecs,
  HelmxStoreValue,
  LocalePreference,
  ResolvedTarget,
  SearchFocusAnchor,
  ThemeMode,
  ThemePreference,
} from '../types.js'
import type { StoreBootLocation } from '../url-hash-model.js'
import type { BackgroundBadgeDocRef } from '../../shell/background-activity-model.js'
import type { ConversationBackgroundIndex } from '../../shell/conversation-status-model.js'

export type StoreListener = () => void
export type StoreUpdater<T> = T | ((prev: T) => T)

export interface AuthSlice {
  authReady: boolean
  authConfigured: boolean
  authenticated: boolean
  authError: string | null
  sseConnected: boolean
  connectionError: string | null
  kernelBootId: string | null
}

export interface PrefsSlice {
  theme: ThemeMode
  themePreference: ThemePreference
  locale: HelmxLocale
  localePreference: LocalePreference
  quietNotifyEnabled: boolean
}

export interface ProfilesSlice {
  profiles: Profile[]
  profilesLoaded: boolean
  assetsLoaded: boolean
}

export interface CatalogSlice {
  profiles: Profile[]
  profilesLoaded: boolean
  assetsLoaded: boolean
  models: ModelDescriptor[]
  /** GET /api/models 顶层全局默认链（HostModelsSlice 除 models 外的部分；首载前为空对象，由 assetsLoaded 门控读取）。 */
  modelDefaults: ModelCatalogDefaults
  providers: ProviderConfig[]
  credentials: CredentialSummary[]
  skills: SkillSummary[]
  actions: ActionManifest[]
  pluginConfigCatalog: PluginConfigCatalogEntry[]
  templates: PromptTemplate[]
}

export interface PluginsUiSlice {
  plugins: PluginSummary[]
  uiContributions: PluginUiContribution[]
  groupedUi: GroupedUiSpecs
}

export interface LocationTargetsSlice {
  primaryTarget: ResolvedTarget
  rightTarget: ResolvedTarget | null
  rightOpen: boolean
  rightCollapsed: boolean
  rightMaximized: boolean
  focusedPanel: FocusedPanel
}

export interface WorkbenchParamsState {
  tab: string
  conversationId?: number
  params: Readonly<Record<string, unknown>>
}

export interface WorkbenchSlice {
  workbenchOpen: boolean
  workbenchTab: string
  workbenchParams: WorkbenchParamsState | null
}

export interface NavSlice {
  primaryTarget: ResolvedTarget
  rightStage: RightStageState
  rightTarget: ResolvedTarget | null
  rightOpen: boolean
  rightCollapsed: boolean
  rightMaximized: boolean
  focusedPanel: FocusedPanel
  sidebarCollapsed: boolean
  pendingEscAbortConversationId: number | null
  workbenchOpen: boolean
  workbenchTab: string
  workbenchParams: WorkbenchParamsState | null
  activeModal: ActiveModal
  highlightedEntry: { conversationId: number; entryId: string } | null
  searchFocusAnchor: SearchFocusAnchor | null
}

export interface ConversationBackgroundSlice {
  /** Discovered per-conversation workbench badge docs for on-demand ensurePluginDoc. */
  badgeDocs: ReadonlyArray<BackgroundBadgeDocRef>
  /** Badge-doc keys (`${pluginId}/${doc}`) not yet present in `pluginDocs` (honest unknown gate). */
  pendingBadgeDocs: ReadonlySet<string>
  /** Standard background in-flight snapshot shared by host views and the SDK host port. */
  snapshot: {
    unknown: boolean
    byConversation: ConversationBackgroundIndex
  }
}

export type HelmxStoreActions = Pick<
  HelmxStoreValue,
  | 'setTheme'
  | 'setThemePreference'
  | 'toggleTheme'
  | 'setLocale'
  | 'setLocalePreference'
  | 'setQuietNotify'
  | 'checkAuth'
  | 'onAuthenticated'
  | 'refreshAssets'
  | 'syncPlugins'
  | 'refreshNodes'
  | 'loadConversationDetail'
  | 'loadEarlierEntries'
  | 'backfillConversationEntry'
  | 'loadConversationArtifacts'
  | 'ensurePluginDoc'
  | 'retryPluginDoc'
  | 'subscribeSessionDoc'
  | 'getSessionDocState'
  | 'getPluginSessionDoc'
  | 'retrySessionDoc'
  | 'openTarget'
  | 'closeTarget'
  | 'activateWorkspaceTab'
  | 'pinWorkspaceTab'
  | 'reorderWorkspaceTab'
  | 'closeWorkspaceTab'
  | 'closeOtherWorkspaceTabs'
  | 'closeWorkspaceTabsToRight'
  | 'closeAllWorkspaceTabs'
  | 'closeWorkspaceTabGroup'
  | 'reopenClosedWorkspaceTab'
  | 'reopenLastClosedWorkspaceTab'
  | 'setSidebarWorkingSet'
  | 'setFocusedPanel'
  | 'setSidebarCollapsed'
  | 'toggleSidebarCollapsed'
  | 'setScreenParams'
  | 'setWorkbenchOpen'
  | 'setWorkbenchTab'
  | 'openRightConversation'
  | 'openRightWorkbench'
  | 'collapseRightStage'
  | 'expandRightStage'
  | 'activateRightTab'
  | 'pinRightTab'
  | 'reorderRightTab'
  | 'closeRightTab'
  | 'closeOtherRightTabs'
  | 'closeRightTabsToRight'
  | 'promoteRightTargetToPrimary'
  | 'openFilePreview'
  | 'openArtifactPreview'
  | 'closeRightStage'
  | 'setRightMaximized'
  | 'toggleRightMaximized'
  | 'openSpace'
  | 'setActiveModal'
  | 'focusSearchAnchor'
  | 'clearSearchFocusAnchor'
  | 'dismissNotice'
  | 'pauseNoticeTimer'
  | 'resumeNoticeTimer'
  | 'pushNotice'
  | 'invokePluginAction'
>

export type StoreDomainKey =
  | 'all'
  | 'auth'
  | 'authenticated'
  | 'sseConnected'
  | 'prefs'
  | 'locale'
  | 'theme'
  | 'quietNotify'
  | 'catalog'
  | 'profiles'
  | 'hostProfiles'
  | 'models'
  | 'hostModels'
  | 'providers'
  | 'credentials'
  | 'skills'
  | 'actions'
  | 'pluginConfigCatalog'
  | 'templates'
  | 'conversations'
  | 'workspaceTopology'
  | 'conversationDetailsMap'
  | 'conversationLivesMap'
  | 'conversationArtifactsMap'
  | 'pendingAsks'
  | 'asks'
  | 'plugins'
  | 'groupedUi'
  | 'pluginsUi'
  | 'pluginDocsMap'
  | 'nodes'
  | 'hostNodes'
  | 'loadErrorsMap'
  | 'nav'
  | 'locationTargets'
  | 'primaryTarget'
  | 'rightTarget'
  | 'focusedPanel'
  | 'sidebarCollapsed'
  | 'pendingEscAbort'
  | 'rightStage'
  | 'rightMaximized'
  | 'workspaceTabs'
  | 'workbench'
  | 'activeModal'
  | 'locationState'
  | 'conversationBackground'
  | 'highlightedEntry'
  | 'searchFocusAnchor'
  | 'homeLanding'
  | 'notices'

export type { StoreBootLocation }

export interface NotifyPlan {
  domains: Set<StoreDomainKey>
  liveIds: Set<number>
  detailIds: Set<number>
  summaryIds: Set<number>
  artifactIds: Set<number>
  pendingAskIds: Set<number>
  highlightIds: Set<number>
  loadErrorKeys: Set<string>
  pluginDocKeys: Set<string>
  pluginIds: Set<string>
}
