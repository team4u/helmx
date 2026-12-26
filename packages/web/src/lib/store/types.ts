import type { ModelCatalogDefaults } from '../api.js'
import type { HelmxStoreValue } from '../types.js'
import type { StoreBootLocation } from '../url-hash-model.js'
import type { BackgroundBadgeDocRef } from '../../shell/background-activity-model.js'
import type { ConversationBackgroundIndex } from '../../shell/conversation-status-model.js'
import type { FocusModeLayoutSnapshot } from '../../shell/focus-mode-model.js'

export type StoreListener = () => void
export type StoreUpdater<T> = T | ((prev: T) => T)

export interface AuthSlice extends Pick<HelmxStoreValue,
  | 'authReady' | 'authConfigured' | 'authenticated' | 'authError' | 'sseConnected'
  | 'ssePhase' | 'sseReconnectAttempt' | 'connectionError' | 'kernelBootId'
> {}

export interface PrefsSlice extends Pick<HelmxStoreValue,
  'theme' | 'themePreference' | 'locale' | 'localePreference' | 'quietNotifyEnabled' | 'uiPreferences'
> {}

export interface ProfilesSlice extends Pick<HelmxStoreValue, 'profiles' | 'profilesLoaded' | 'assetsLoaded'> {}

export interface CatalogSlice extends ProfilesSlice, Pick<HelmxStoreValue,
  'models' | 'providers' | 'credentials' | 'skills' | 'actions' | 'pluginConfigCatalog' | 'templates'
> {
  modelDefaults: ModelCatalogDefaults
}

export interface PluginsUiSlice extends Pick<HelmxStoreValue, 'plugins' | 'uiContributions' | 'groupedUi'> {}

export interface LocationTargetsSlice extends Pick<HelmxStoreValue,
  'primaryTarget' | 'rightTarget' | 'rightOpen' | 'rightCollapsed' | 'rightMaximized' | 'rightLocked' | 'focusedPanel'
> {}

export interface WorkbenchParamsState extends NonNullable<HelmxStoreValue['workbenchParams']> {}

export interface WorkbenchSlice extends Pick<HelmxStoreValue, 'workbenchOpen' | 'workbenchTab' | 'workbenchParams'> {}

export interface NavSlice extends LocationTargetsSlice, WorkbenchSlice, Pick<HelmxStoreValue,
  | 'rightStage' | 'sidebarCollapsed' | 'focusMode' | 'pendingEscAbortConversationId'
  | 'activeModal' | 'highlightedEntry' | 'searchFocusAnchor'
> {
  /** A restored layout owns the right stage even when the URL omits right=. */
  restoredRightStage: boolean
  rightLockKey: string | null
  focusModeSnapshot: FocusModeLayoutSnapshot | null
  requestedAsk?: { conversationId: number; id: string }
}

/** These fields are projections of the active right frame in resolveNavigation. */
export type NavigationChange = Partial<Omit<NavSlice, 'rightTarget' | 'rightOpen' | 'workbenchOpen' | 'rightLocked'>>

export interface ConversationBackgroundSlice {
  badgeDocs: ReadonlyArray<BackgroundBadgeDocRef>
  pendingBadgeDocs: ReadonlySet<string>
  snapshot: { unknown: boolean; byConversation: ConversationBackgroundIndex }
}

export type HelmxStoreActions = import('../helmx-store.js').HelmxExternalStore['actions']

export type { StoreBootLocation }
