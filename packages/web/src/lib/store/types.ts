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
  UiPreferences,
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
  SseConnectionPhase,
  SseRecoveryMode,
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
  ssePhase?: SseConnectionPhase
  sseReconnectAttempt?: number
  sseLastRecoveryMode?: SseRecoveryMode | null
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

export interface NavSlice {
  primaryTarget: ResolvedTarget
  rightStage: RightStageState
  rightTarget: ResolvedTarget | null
  rightOpen: boolean
  rightCollapsed: boolean
  rightMaximized: boolean
  rightLocked: boolean
  focusedPanel: FocusedPanel
  sidebarCollapsed: boolean
  focusMode: boolean
  focusModeSnapshot: FocusModeLayoutSnapshot | null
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

/**
 * Every function-valued member of `HelmxStoreValue`: the action bundle is derived from the
 * public value type so adding an action only touches `HelmxStoreValue` and the store.
 */
export type HelmxStoreActions = Pick<
  HelmxStoreValue,
  {
    [K in keyof HelmxStoreValue]-?: HelmxStoreValue[K] extends (...args: never[]) => unknown ? K : never
  }[keyof HelmxStoreValue]
>

export type { StoreBootLocation }
