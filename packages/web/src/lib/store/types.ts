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
  UiPreferences,
} from '@helmx/protocol/browser'
import type { ModelCatalogDefaults, ModelDescriptor } from '../api.js'
import type { RightStageState, RightStageTarget } from '../right-stage-model.js'
import type {
  ActiveModal,
  FocusedPanel,
  GroupedUiSpecs,
  HelmxStoreValue,
  LocalePreference,
  ResolvedTarget,
  SearchFocusAnchor,
  SseConnectionPhase,
  ThemeMode,
  ThemePreference,
} from '../types.js'
import type { StoreBootLocation } from '../url-hash-model.js'
import type { BackgroundBadgeDocRef } from '../../shell/background-activity-model.js'
import type { ConversationBackgroundIndex } from '../../shell/conversation-status-model.js'
import type { FocusModeLayoutSnapshot } from '../../shell/focus-mode-model.js'

export type StoreListener = () => void
export type StoreUpdater<T> = T | ((prev: T) => T)

export interface AuthSlice {
  authReady: boolean
  authConfigured: boolean
  authenticated: boolean
  authError: string | null
  sseConnected: boolean
  ssePhase: SseConnectionPhase
  sseReconnectAttempt: number
  connectionError: string | null
  kernelBootId: string | null
}

export interface PrefsSlice {
  theme: ThemeMode
  themePreference: ThemePreference
  locale: HelmxLocale
  localePreference: LocalePreference
  quietNotifyEnabled: boolean
  uiPreferences: UiPreferences
}

export interface ProfilesSlice {
  profiles: Profile[]
  profilesLoaded: boolean
  assetsLoaded: boolean
}

export interface CatalogSlice extends ProfilesSlice {
  models: ModelDescriptor[]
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
  rightTarget: RightStageTarget | null
  rightOpen: boolean
  rightCollapsed: boolean
  rightMaximized: boolean
  rightLocked: boolean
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

export interface NavSlice extends LocationTargetsSlice, WorkbenchSlice {
  rightStage: RightStageState
  /** A restored layout owns the right stage even when the URL omits right=. */
  restoredRightStage: boolean
  sidebarCollapsed: boolean
  focusMode: boolean
  focusModeSnapshot: FocusModeLayoutSnapshot | null
  pendingEscAbortConversationId: number | null
  activeModal: ActiveModal
  highlightedEntry: { conversationId: number; entryId: number } | null
  searchFocusAnchor: SearchFocusAnchor | null
  requestedAsk?: { conversationId: number; id: string }
}

export interface ConversationBackgroundSlice {
  badgeDocs: ReadonlyArray<BackgroundBadgeDocRef>
  pendingBadgeDocs: ReadonlySet<string>
  snapshot: { unknown: boolean; byConversation: ConversationBackgroundIndex }
}

export type HelmxStoreActions = Pick<
  HelmxStoreValue,
  { [K in keyof HelmxStoreValue]-?: HelmxStoreValue[K] extends (...args: never[]) => unknown ? K : never }[keyof HelmxStoreValue]
>

export type { StoreBootLocation }
