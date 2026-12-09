/**
 * `core:plugins`: read-only plugin inspection plus host-governance mutations on the live `PluginHost`.
 * Action-only: the `/api/plugins*` management routes keep their own handlers in `@helmx/hub-http`
 * `plugin-routes.ts`, so this domain exports no shared command table.
 */
import { PLUGIN_CORE_OPERATIONS } from '@helmx/protocol'
import { parseDocNameParam } from '../../shared/request-validation.js'
import type { PluginHost } from '../../plugins/plugin-host.js'
import { readSanitizedPluginConfig, resolvePluginDoctorTarget } from '../guards/index.js'
import type { CoreActionsRuntimeHost } from '../runtime-types.js'
import { requirePluginManagement } from './plugin-management.js'
import { registerCoreActionsFromOperations } from './from-operations.js'
import type { CoreActionRegistrar } from './shared.js'

/** `core:plugins` is action-only (the `/api/plugins*` management routes live in `@helmx/hub-http` `plugin-routes.ts`). */
export function registerPluginCoreActions(
  runtime: CoreActionsRuntimeHost,
  registrar: CoreActionRegistrar,
  pluginHost: PluginHost,
): void {
  const management = () => requirePluginManagement(runtime)
  registerCoreActionsFromOperations(registrar, PLUGIN_CORE_OPERATIONS, {
    'plugins.list': () => pluginHost.list(),

    'plugins.config_catalog': () => pluginHost.listConfigCatalog(),

    'plugins.manifest': (input) =>
      input.id !== undefined ? pluginHost.getManifest(input.id as string) : pluginHost.listManifests(),

    'plugins.doc': (input) => {
      const name = parseDocNameParam(input.name as string)
      if (input.conversationId !== undefined) {
        return pluginHost.getPublicSessionDoc(
          input.pluginId as string,
          name,
          input.conversationId as number,
        )
      }
      return pluginHost.getPublicDoc(input.pluginId as string, name)
    },

    'plugins.config_get': (input) =>
      readSanitizedPluginConfig(pluginHost, input.id as string, (text) => runtime.stash.redact(text)),

    // Target validation (400) precedes the management-port check (501): bad input is a caller error
    // regardless of how the kernel was assembled.
    'plugins.doctor': async (input) => {
      const target = resolvePluginDoctorTarget(
        input as { target?: string; path?: string; id?: string },
        { allowTarget: true },
      )
      return management().doctor(target)
    },

    'plugins.config_set': async (input) => {
      await pluginHost.setConfig(input.id as string, { ...(input.values as Record<string, unknown>) })
      return { ok: true }
    },

    'plugins.enable': async (input) => {
      await pluginHost.enable(input.id as string)
      return pluginHost.list()
    },

    'plugins.disable': async (input) => {
      await pluginHost.disable(input.id as string, input.force === true ? { force: true } : undefined)
      return pluginHost.list()
    },

    'plugins.reload': async (input) => management().reload(input.id as string),

    'plugins.rescan': async () => management().rescan(),
  })
}
