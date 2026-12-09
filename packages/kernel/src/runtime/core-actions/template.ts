/**
 * `core:templates` commands: global reusable prompt template CRUD over the platform `TemplateStorePort` — the
 * one execution behind `core:templates.*` actions and the `/api/templates*` routes.
 */
import { TEMPLATE_CORE_OPERATIONS } from '@helmx/protocol'
import type { TemplateSaveHooks } from '../../platform-ports.js'
import type { ModelRegistry } from '../model-registry.js'
import type { TemplateStorePort } from '../../platform-ports.js'
import type { CoreActionsRuntimeHost } from '../runtime-types.js'
import { registerCoreActionsFromOperations, type CoreOperationCommands } from './from-operations.js'
import type { CoreActionRegistrar } from './shared.js'

export type TemplateCommandsDeps = {
  readonly templates: Pick<TemplateStorePort, 'list' | 'save' | 'delete'>
  readonly models: Pick<ModelRegistry, 'assertModelEnabled'>
}

export function createTemplateCommands(deps: TemplateCommandsDeps): CoreOperationCommands<typeof TEMPLATE_CORE_OPERATIONS> {
  const templateHooks: TemplateSaveHooks = {
    assertModelEnabled: (providerId, modelId) => deps.models.assertModelEnabled(providerId, modelId),
  }
  return {
    'templates.list': () => deps.templates.list(),

    'templates.save': (input) => deps.templates.save(input.id as string, input, templateHooks),

    'templates.delete': async (input) => {
      await deps.templates.delete(input.id as string)
      return { ok: true }
    },
  }
}

export function registerTemplateCoreActions(
  runtime: CoreActionsRuntimeHost,
  pluginHost: CoreActionRegistrar,
): void {
  registerCoreActionsFromOperations(pluginHost, TEMPLATE_CORE_OPERATIONS, createTemplateCommands(runtime))
}
