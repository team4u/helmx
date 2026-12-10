/**
 * Core kernel actions (`core:*` reserved namespace) and the commands behind them:
 *
 * Each domain module under `./core-actions/` (`ask` / `conversation` / `model` / `node` / `profile` / `skill` /
 * `template`, plus the action-only `plugin` with its `plugin-management` port resolver) is driven by the
 * generic registrar in `./from-operations.ts` over the shared building blocks in `./shared.ts`. The shared
 * domains export one command table — `(input, caller)` functions over the kernel services — that
 * `@helmx/hub-http` also binds to the core JSON routes, so HTTP and `core:*` actions are one kernel execution
 * (caller identity is normalized in `./caller.ts`; HTTP keeps only path/query/status shaping).
 *
 * Registration reuses `@helmx/protocol` `REQUEST_SCHEMAS` and real kernel services:
 * - Every `core:*` action sets `exposeToPrompt: false` and declares `cli: { command: [...] }` pointing to
 *   its real static `CORE_CLI_COMMAND_PATHS` command (validated at registration; rendered truthfully in
 *   `run_action({ discover: true })` and `helmx actions list`, while never dynamically mounted by `@helmx/cli`),
 *   discoverable on demand via `run_action({ discover: true, pluginId: "core:" })`;
 * - `core:*` never appears in `PluginHost.list()` / `GET /api/plugins` / Plugin Center;
 * - Full Agent-Human Capability Parity: both `human` and `helmx` conversations (as well as `process`
 *   tokens) can invoke all actionable `core:*` operations across `human` and `helmx` conversations,
 *   honoring optional CAS `expectedStateSeq`;
 * - `create` / `fork` ownership defaults: `create` defaults to `'human'` (or inherits parent ownership)
 *   and `fork` inherits source ownership by default (human HTTP forks default to `'human'`); explicit
 *   `ownedBy: 'human' | 'helmx'` is honored;
 * - Self-Mutation Guard: a session cannot `continue`, `abort`, `reset`, `delete`, or `bulk_delete` itself,
 *   nor self-approve an AskDoc owned by its own conversation (`409 self_mutation_forbidden`);
 * - Honest `origin`: `core:conversations.send` always forces `origin: 'agent'` inside any conversation
 *   or `process`-token context;
 * - Secret & sensitive boundaries: `core:plugins.config_get` masks `secret: true` fields identically to
 *   `GET /api/plugins/:id/config`, `core:models.providers` exposes only sanitized summaries, and
 *   credential writes / `providers.set` / `nodes.issue` / `auth.*` / `plugins.{install,update,remove}` /
 *   `env.exec` stay `action: false` (never exposed in LLM tool context).
 *
 * This module is the composition root for the action transport.
 */
import type { PluginHost } from '../../plugins/plugin-host.js'
import type { CoreActionsRuntimeHost } from '../runtime-types.js'
import { registerAskCoreActions } from './ask.js'
import { registerConversationCoreActions } from './conversation.js'
import { registerModelCoreActions } from './model.js'
import { registerNodeCoreActions } from './node.js'
import { registerPluginCoreActions } from './plugin.js'
import { registerPreferenceCoreActions } from './preferences.js'
import { registerProfileCoreActions } from './profile.js'
import { registerSkillCoreActions } from './skill.js'
import { registerTemplateCoreActions } from './template.js'

export type { CoreOperationCaller } from './caller.js'
export type { CoreOperationCommand, CoreOperationCommands } from './from-operations.js'
export { createAskCommands, type AskCommandsDeps } from './ask.js'
export { createConversationCommands, type ConversationCommandsDeps } from './conversation.js'
export { createModelCommands, type ModelCommandsDeps } from './model.js'
export { createNodeCommands, ForwardSessionNotFoundError, type NodeCommandsDeps } from './node.js'
export { createProfileCommands, createProfileReplaceCommand, type ProfileCommandsDeps } from './profile.js'
export { createPreferenceCommands, type PreferenceCommandsDeps } from './preferences.js'
export { createSkillCommands, type SkillCommandsDeps } from './skill.js'
export { createTemplateCommands, type TemplateCommandsDeps } from './template.js'

/** Register all kernel-owned `core:*` actions onto `pluginHost`: every domain module drives
 * `registerCoreActionsFromOperations`, which normalizes kernel outputs to strict JSON and binds
 * delegated identities (plugin-owned policy, no command) to their delegate action. */
export function registerCoreActions(runtime: CoreActionsRuntimeHost, pluginHost: PluginHost): void {
  registerConversationCoreActions(runtime, pluginHost)
  registerProfileCoreActions(runtime, pluginHost)
  registerModelCoreActions(runtime, pluginHost)
  registerNodeCoreActions(runtime, pluginHost)
  registerPluginCoreActions(runtime, pluginHost, pluginHost)
  registerAskCoreActions(runtime, pluginHost)
  registerSkillCoreActions(runtime, pluginHost)
  registerTemplateCoreActions(runtime, pluginHost)
  registerPreferenceCoreActions(runtime, pluginHost)
}
