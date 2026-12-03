/**
 * Core kernel actions (`core:*` reserved namespace):
 *
 * Registers structured, schema-validated internal actions directly onto `PluginHost` via
 * `registerCoreAction`, reusing `@helmx/protocol` `REQUEST_SCHEMAS` and real kernel services
 * without duplicating business logic.
 *
 * Security & visibility invariants:
 * - Every `core:*` action sets `exposeToPrompt: false` and declares `cli: { command: [...] }` pointing to
 *   its real static `CORE_CLI_COMMAND_PATHS` command (validated at registration; rendered truthfully in
 *   `run_action({ discover: true })` and `helmx actions list`, while never dynamically mounted by `@helmx/cli`),
 *   discoverable on demand via `run_action({ discover: true, pluginId: "core:" })`;
 * - `core:*` never appears in `PluginHost.list()` / `GET /api/plugins` / Plugin Center;
 * - Full Agent-Human Capability Parity: both `human` and `helmx` conversations (as well as `process`
 *   tokens) can invoke all actionable `core:*` operations across `human` and `helmx` conversations,
 *   honoring optional CAS `expectedStateSeq`;
 * - `create` / `fork` ownership defaults: `create` defaults to `'human'` (or inherits parent ownership)
 *   and `fork` inherits source ownership by default; explicit `ownedBy: 'human' | 'helmx'` is honored;
 * - Self-Mutation Guard: a session cannot `continue`, `abort`, `reset`, `delete`, or `bulk_delete` itself,
 *   nor self-approve an AskDoc owned by its own conversation (`409 self_mutation_forbidden`);
 * - Honest `origin`: `core:conversations.send` always forces `origin: 'agent'` inside any conversation
 *   or `process`-token context;
 * - Secret & sensitive boundaries: `core:plugins.config_get` masks `secret: true` fields identically to
 *   `GET /api/plugins/:id/config`, `core:models.providers` exposes only sanitized summaries, and
 *   credential writes / `providers.set` / `nodes.issue` / `auth.*` / `plugins.{install,update,remove}` /
 *   `env.exec` stay `action: false` (never exposed in LLM tool context).
 *
 * Layout: one module per domain under `./core-actions/` (`conversation` / `profile` / `model` / `node` /
 * `plugin` / `ask` / `skill`), shared schema fragments and the strict-JSON registrar in `./shared.ts`;
 * this module is the composition root.
 */
import type { PluginActionSpec } from '@helmx/protocol'
import type { RegistrableActionSpec } from '../../plugins/capability-registry.js'
import type { PluginHost } from '../../plugins/plugin-host.js'
import type { CoreActionsRuntimeHost } from '../runtime-types.js'
import { registerAskCoreActions } from './ask.js'
import { registerConversationCoreActions } from './conversation.js'
import { registerModelCoreActions } from './model.js'
import { registerNodeCoreActions } from './node.js'
import { registerPluginCoreActions } from './plugin.js'
import { registerProfileCoreActions } from './profile.js'
import { registerSkillCoreActions } from './skill.js'
import { registerTemplateCoreActions } from './template.js'
import { registerCore, type CoreActionRegistrar } from './shared.js'

/**
 * Register all kernel-owned `core:*` actions onto `pluginHost`. Kernel handlers go through `registerCore`
 * (strict-JSON output normalization); delegated identities (plugin-owned policy, no handler) pass straight
 * through so the registry binds them to their delegate action.
 */
export function registerCoreActions(runtime: CoreActionsRuntimeHost, pluginHost: PluginHost): void {
  const hostProxy = {
    registerCoreAction: <TIn, TOut>(
      ownerId: string,
      spec: RegistrableActionSpec<TIn, TOut>,
      options?: Parameters<PluginHost['registerCoreAction']>[2],
    ): void => {
      if (options?.delegate !== undefined) {
        pluginHost.registerCoreAction(ownerId, spec, options)
        return
      }
      if (spec.handler === undefined) {
        throw new Error(`Core action ${ownerId}.${spec.id} declares neither handler nor delegate`)
      }
      registerCore(pluginHost, ownerId, spec as PluginActionSpec<TIn, TOut>)
    },
  } as CoreActionRegistrar
  registerConversationCoreActions(runtime, hostProxy)
  registerProfileCoreActions(runtime, hostProxy)
  registerModelCoreActions(runtime, hostProxy)
  registerNodeCoreActions(runtime, hostProxy)
  registerPluginCoreActions(runtime, hostProxy, pluginHost)
  registerAskCoreActions(runtime, hostProxy)
  registerSkillCoreActions(runtime, hostProxy)
  registerTemplateCoreActions(runtime, hostProxy)
}
