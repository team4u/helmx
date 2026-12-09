/**
 * `core:plugins` commands: read-only plugin inspection plus host-governance mutations on the live
 * `PluginHost` — the one execution behind `core:plugins.*` actions (the `/api/plugins*` management routes
 * live in `@helmx/hub-http` `plugin-routes.ts`).
 */
import { PLUGIN_CORE_OPERATIONS, type PluginManagementPort } from '@helmx/protocol'
import { parseDocNameParam } from '../../shared/request-validation.js'
import type { PluginHost } from '../../plugins/plugin-host.js'
import { readSanitizedPluginConfig, resolvePluginDoctorTarget, type PluginConfigReadHost } from '../guards/index.js'
import type { SecretStash } from '../../services/index.js'
import type { CoreActionsRuntimeHost } from '../runtime-types.js'
import { requirePluginManagement } from './plugin-management.js'
import { registerCoreActionsFromOperations, type CoreOperationCommands } from './from-operations.js'
import type { CoreActionRegistrar } from './shared.js'

export type PluginCommandsDeps = {
  readonly plugins: PluginConfigReadHost &
    Pick<
      PluginHost,
      | 'list'
      | 'listConfigCatalog'
      | 'getManifest'
      | 'listManifests'
      | 'getPublicDoc'
      | 'getPublicSessionDoc'
      | 'setConfig'
      | 'enable'
      | 'disable'
    >
  readonly stash: Pick<SecretStash, 'redact'>
  readonly pluginManagement: PluginManagementPort | undefined
}

export function createPluginCommands(deps: PluginCommandsDeps): CoreOperationCommands<typeof PLUGIN_CORE_OPERATIONS> {
  const management = () => requirePluginManagement(deps)
  return {
    'plugins.list': () => deps.plugins.list(),

    'plugins.config_catalog': () => deps.plugins.listConfigCatalog(),

    'plugins.manifest': (input) =>
      input.id !== undefined ? deps.plugins.getManifest(input.id as string) : deps.plugins.listManifests(),

    'plugins.doc': (input) => {
      const name = parseDocNameParam(input.name as string)
      if (input.conversationId !== undefined) {
        return deps.plugins.getPublicSessionDoc(
          input.pluginId as string,
          name,
          input.conversationId as number,
        )
      }
      return deps.plugins.getPublicDoc(input.pluginId as string, name)
    },

    'plugins.config_get': (input) =>
      readSanitizedPluginConfig(deps.plugins, input.id as string, (text) => deps.stash.redact(text)),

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
      await deps.plugins.setConfig(input.id as string, { ...(input.values as Record<string, unknown>) })
      return { ok: true }
    },

    'plugins.enable': async (input) => {
      await deps.plugins.enable(input.id as string)
      return deps.plugins.list()
    },

    'plugins.disable': async (input) => {
      await deps.plugins.disable(input.id as string, input.force === true ? { force: true } : undefined)
      return deps.plugins.list()
    },

    'plugins.reload': async (input) => management().reload(input.id as string),

    'plugins.rescan': async () => management().rescan(),
  }
}

export function registerPluginCoreActions(
  runtime: CoreActionsRuntimeHost,
  registrar: CoreActionRegistrar,
  pluginHost: PluginHost,
): void {
  const commands = createPluginCommands({
    plugins: pluginHost,
    stash: runtime.stash,
    // Read lazily: the composition root wires the management port after core actions are registered.
    get pluginManagement() {
      return runtime.pluginManagement
    },
  })
  registerCoreActionsFromOperations(registrar, PLUGIN_CORE_OPERATIONS, commands)
}
