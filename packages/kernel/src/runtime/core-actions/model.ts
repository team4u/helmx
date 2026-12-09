/**
 * `core:models` commands: model catalog, sanitized provider summaries, refresh, defaults, and disabled-model
 * filters — the one execution behind `core:models.*` actions and the `/api/models*` routes.
 */
import { MODEL_CORE_OPERATIONS, filterModelCatalog, redactJsonValue } from '@helmx/protocol'
import type { SecretStash } from '../../services/index.js'
import { getModelDefaults, normalizeModelRefreshInput, updateModelDefaults, type ModelDefaultsPatch } from '../model-config-helpers.js'
import type { ModelRegistry } from '../model-registry.js'
import type { CoreActionsRuntimeHost } from '../runtime-types.js'
import { registerCoreActionsFromOperations, type CoreOperationCommands } from './from-operations.js'
import type { CoreActionRegistrar } from './shared.js'

export type ModelCommandsDeps = {
  readonly models: Pick<
    ModelRegistry,
    'listModels' | 'listModelProviders' | 'refreshModels' | 'setDisabledModels' | 'setDefaultModel' | 'setModelThinkingDefault'
  >
  readonly stash: Pick<SecretStash, 'redact'>
}

export function createModelCommands(deps: ModelCommandsDeps): CoreOperationCommands<typeof MODEL_CORE_OPERATIONS> {
  return {
    'models.list': async (input) => filterModelCatalog(await deps.models.listModels(), input.q as string | undefined),

    // Provider summaries are sanitized here (never only by a transport), so no caller ever sees raw credentials.
    'models.providers': () => redactJsonValue(deps.models.listModelProviders(), (text) => deps.stash.redact(text)),

    'models.refresh': (input) =>
      deps.models.refreshModels(
        normalizeModelRefreshInput(input as { provider?: string; providers?: string[]; force?: boolean }),
      ),

    'models.default_get': () => getModelDefaults(deps.models),

    'models.default': async (input) => {
      const defaults = await updateModelDefaults(deps.models, input as ModelDefaultsPatch)
      return { ok: true, ...defaults }
    },

    'models.filter': async (input) => {
      const catalog = await deps.models.setDisabledModels(
        input.provider as string | undefined,
        input.disabledModels as string[],
      )
      return { ok: true, catalog }
    },
  }
}

export function registerModelCoreActions(runtime: CoreActionsRuntimeHost, pluginHost: CoreActionRegistrar): void {
  registerCoreActionsFromOperations(pluginHost, MODEL_CORE_OPERATIONS, createModelCommands(runtime))
}
