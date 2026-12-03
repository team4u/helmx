/** `core:templates`: Global reusable prompt template CRUD over the platform `TemplateStorePort`. */
import { TEMPLATE_CORE_OPERATIONS } from '@helmx/protocol'
import type { TemplateSaveHooks } from '../../platform-ports.js'
import type { CoreActionsRuntimeHost } from '../runtime-types.js'
import { registerCoreActionsFromOperations } from './from-operations.js'
import type { CoreActionRegistrar } from './shared.js'

export function registerTemplateCoreActions(
  runtime: CoreActionsRuntimeHost,
  pluginHost: CoreActionRegistrar,
): void {
  const templateHooks: TemplateSaveHooks = {
    assertModelEnabled: (providerId: string, modelId: string) =>
      runtime.models.assertModelEnabled(providerId, modelId),
  }

  registerCoreActionsFromOperations(pluginHost, TEMPLATE_CORE_OPERATIONS, {
    'templates.list': () => runtime.templates.list(),

    'templates.save': (input) =>
      runtime.templates.save(input.id as string, input, templateHooks),

    'templates.delete': async (input) => {
      await runtime.templates.delete(input.id as string)
      return { ok: true }
    },
  })
}
