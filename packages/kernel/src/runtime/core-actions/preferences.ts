/**
 * `core:preferences` commands: server-persisted Web UI preferences (`GET/PUT /api/preferences/ui`
 * and `core:preferences.{ui_get,ui_update}` actions) backed by `UiPreferencesStore`.
 */
import { PREFERENCE_CORE_OPERATIONS } from '@helmx/protocol'
import type { CoreActionsRuntimeHost } from '../runtime-types.js'
import type { UiPreferencesStore } from '../ui-preferences-store.js'
import { registerCoreActionsFromOperations, type CoreOperationCommands } from './from-operations.js'
import type { CoreActionRegistrar } from './shared.js'

export type PreferenceCommandsDeps = {
  readonly uiPreferences: Pick<UiPreferencesStore, 'getSnapshot' | 'update'>
}

export function createPreferenceCommands(
  deps: PreferenceCommandsDeps,
): CoreOperationCommands<typeof PREFERENCE_CORE_OPERATIONS> {
  return {
    'preferences.ui_get': () => deps.uiPreferences.getSnapshot(),
    'preferences.ui_update': (input) => deps.uiPreferences.update(input),
  }
}

export function registerPreferenceCoreActions(
  runtime: CoreActionsRuntimeHost,
  pluginHost: CoreActionRegistrar,
): void {
  registerCoreActionsFromOperations(pluginHost, PREFERENCE_CORE_OPERATIONS, createPreferenceCommands(runtime))
}
