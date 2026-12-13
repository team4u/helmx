/**
 * `core:models` commands: model catalog, provider summaries, refresh, defaults, and disabled-model filters —
 * the one execution behind `core:models.*` actions and the `/api/models*` routes.
 */
import { MODEL_CORE_OPERATIONS, filterModelCatalog, redactJsonValue } from '@helmx/protocol'
import { getModelDefaults, normalizeModelRefreshInput, updateModelDefaults, type ModelDefaultsPatch } from '../model-config-helpers.js'
import type { ModelRegistry } from '../model-registry.js'
import type { CoreActionsRuntimeHost } from '../runtime-types.js'
import { registerCoreActionsFromOperations, type CoreOperationCommands } from './from-operations.js'
import type { CoreActionRegistrar } from './shared.js'

export type ModelCommandsDeps = {
  readonly models: Pick<
    ModelRegistry,
    | 'listModels'
    | 'listModelProviders'
    | 'refreshModels'
    | 'testProviderConnection'
    | 'setDisabledModels'
    | 'setDefaultModel'
    | 'setModelThinkingDefault'
  >
}

export function createModelCommands(deps: ModelCommandsDeps): CoreOperationCommands<typeof MODEL_CORE_OPERATIONS> {
  return {
    'models.list': async (input) => filterModelCatalog(await deps.models.listModels(), input.q as string | undefined),

    // Raw provider summaries: each entry point redacts once at its own boundary (see `registerModelCoreActions`
    // for the action; the HTTP GET /api/models/providers route relies on its transport-level outlet redaction).
    'models.providers': () => deps.models.listModelProviders(),

    'models.refresh': (input) =>
      deps.models.refreshModels(
        normalizeModelRefreshInput(input as { provider?: string; providers?: string[]; force?: boolean }),
      ),

    'models.test': (input) => deps.models.testProviderConnection(input.provider as string),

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
  registerCoreActionsFromOperations(pluginHost, MODEL_CORE_OPERATIONS, {
    ...createModelCommands(runtime),
    // Action boundary: sanitized through the SecretStash exactly once, before the registry clones the output.
    'models.providers': () => redactJsonValue(runtime.models.listModelProviders(), (text) => runtime.stash.redact(text)),
    'models.test': async (input) =>
      redactJsonValue(
        await runtime.models.testProviderConnection(input.provider as string),
        (text) => runtime.stash.redact(text),
      ),
  })
}
