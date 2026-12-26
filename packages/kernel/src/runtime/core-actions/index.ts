/**
 * Core kernel actions (`core:*`) and the shared command tables behind both `core:*` actions
 * and `@helmx/hub-http` JSON routes.
 */
import {
  omitUndefined,
  ASK_CORE_OPERATIONS,
  CONVERSATION_CORE_OPERATIONS,
  type CORE_OPERATIONS,
  HelmxError,
  MODEL_CORE_OPERATIONS,
  NODE_CORE_OPERATIONS,
  PLUGIN_CORE_OPERATIONS,
  PREFERENCE_CORE_OPERATIONS,
  PROFILE_CORE_OPERATIONS,
  SKILL_CORE_OPERATIONS,
  TEMPLATE_CORE_OPERATIONS,
  filterModelCatalog,
  pickDefinedFields,
  redactJsonValue,
  type CoreRpcContract,
  type CoreHandlerOperationKey,
  type CoreOperationSpec,
  type PluginActionContext,
  type PluginManagementPort,
} from '@helmx/protocol'
import type { ProfileCatalogPort, ProfileMutationHooks, TemplateStorePort } from '../../platform-ports.js'
import type { PluginHost } from '../../plugins/plugin-host.js'
import { stripUndefinedProperties } from '../../shared/json.js'
import { normalizeProfileBody, parseDocNameParam } from '../../shared/request-validation.js'
import type { AskService } from '../asks.js'
import type { ConversationService } from '../conversation-service.js'
import { assertNotSelfConversationId, readSanitizedPluginConfig, resolvePluginDoctorTarget } from '../guards/index.js'
import { getModelDefaults, normalizeModelRefreshInput, updateModelDefaults } from '../model-config-helpers.js'
import type { ModelRegistry } from '../model-registry.js'
import type { CoreActionsRuntimeHost } from '../runtime-types.js'
import type { UiPreferencesStore } from '../ui-preferences-store.js'
import { createConversationCommands, type ConversationCommandsDeps } from './conversation.js'
import { createNodeCommands, type NodeCommandsDeps } from './node.js'
import { createSkillCommands, type SkillCommandsDeps } from './skill.js'

export { createConversationCommands, type ConversationCommandsDeps } from './conversation.js'
export { createNodeCommands, ForwardSessionNotFoundError, type NodeCommandsDeps } from './node.js'
export { createSkillCommands, type SkillCommandsDeps } from './skill.js'

export type CoreActionRegistrar = Pick<PluginHost, 'registerCoreAction'>

export interface CoreOperationCaller {
  readonly conversationId?: number
  readonly agentOrigin: boolean
  readonly forkDefaultsToHuman: boolean
  readonly nodeDirsCwdScope: boolean
  readonly signal?: AbortSignal
}

export type CoreOperationCommand<TIn = Record<string, unknown>, TOut = unknown> = (
  input: TIn,
  caller: CoreOperationCaller,
) => Promise<TOut> | TOut

// Both entry points validate before dispatch. These inputs differ from the HTTP client
// when the action can omit a path parameter, select a doctor target, or patch a profile by id.
type CommandInputs = {
  'nodes.upgrade_check': Partial<CoreRpcContract['nodes.upgrade_check']['input']>
  'plugins.manifest': { id?: string }
  'plugins.doctor': CoreRpcContract['plugins.doctor']['input'] & { target?: string }
  'profiles.update': CoreRpcContract['profiles.create']['input']
}

type CommandInput<K> = K extends keyof CommandInputs ? CommandInputs[K]
  : K extends keyof CoreRpcContract ? CoreRpcContract[K]['input'] : Record<string, unknown>

export type CoreOperationCommands<TOps extends readonly CoreOperationSpec[]> = {
  readonly [K in CoreHandlerOperationKey<TOps>]: CoreOperationCommand<CommandInput<K>>
}

function actionCaller(context: PluginActionContext): CoreOperationCaller {
  return omitUndefined({
    conversationId: context.conversationId,
    agentOrigin: context.conversationId !== undefined || context.authKind === 'process' || context.callerPluginId !== undefined,
    forkDefaultsToHuman: false,
    nodeDirsCwdScope: context.conversationId !== undefined,
    signal: context.signal,
  })
}

export function registerCoreActionsFromOperations<const TOps extends readonly CoreOperationSpec[]>(
  pluginHost: CoreActionRegistrar,
  operations: TOps,
  commands: CoreOperationCommands<TOps>,
): void {
  type Key = CoreHandlerOperationKey<TOps>
  for (const spec of operations) {
    if (spec.action === false) continue
    const actionSpec = spec.action
    const metadata = omitUndefined({
      id: spec.id,
      description: spec.description,
      exposeToPrompt: actionSpec.exposeToPrompt ?? false,
      idempotent: actionSpec.idempotent,
      readOnly: actionSpec.readOnly,
      scope: actionSpec.scope,
      visibility: actionSpec.visibility,
      cli: omitUndefined({
        command: [...spec.cli.command],
        jsonFileFields: spec.cli.jsonFileFields !== undefined ? [...spec.cli.jsonFileFields] : undefined,
      }),
      inputSchema: actionSpec.inputSchema ?? spec.inputSchema,
      outputSchema: spec.outputSchema,
    })
    if (spec.delegate !== undefined) {
      pluginHost.registerCoreAction(`core:${spec.domain}`, metadata, { delegate: spec.delegate })
      continue
    }
    const command = commands[spec.key as Key]
    if (!command) throw new Error(`Missing core action command for operation ${spec.key}`)
    pluginHost.registerCoreAction(`core:${spec.domain}`, {
      ...metadata,
      handler: async (input: unknown, context): Promise<unknown> =>
        stripUndefinedProperties(await command(input as CommandInput<Key>, actionCaller(context)), {
          onCycle: 'throw',
          cycleErrorMessage: 'Core action output contains a circular reference',
          objectFilter: 'all-objects',
        }),
    })
  }
}

// ---------------------------------------------------------------------------
// Asks / Models / Preferences / Profiles / Templates command tables
// ---------------------------------------------------------------------------

export type AskCommandsDeps = {
  readonly asks: Pick<AskService, 'listAsks' | 'conversationIdOfAsk' | 'answerAsk' | 'cancelAsk'>
}

export function createAskCommands(deps: AskCommandsDeps): CoreOperationCommands<typeof ASK_CORE_OPERATIONS> {
  const { asks } = deps
  return {
    'asks.list': (input) => {
      const filter = pickDefinedFields(input, 'conversationId', 'status')
      return Object.keys(filter).length > 0 ? asks.listAsks(filter) : asks.listAsks()
    },
    'asks.cancel': async (input) => {
      await asks.cancelAsk(input.id)
      return { ok: true }
    },
    'asks.answer': async (input, caller) => {
      const { id, ...response } = input
      if (caller.conversationId !== undefined) {
        const conversationId = asks.conversationIdOfAsk(id)
        if (conversationId !== undefined) {
          assertNotSelfConversationId(caller.conversationId, conversationId, 'core:asks.answer', { actionId: 'answer', askId: id })
        }
      }
      await asks.answerAsk(id, response)
      return { ok: true }
    },
  }
}

export type ModelCommandsDeps = {
  readonly models: Pick<
    ModelRegistry,
    'listModels' | 'listModelProviders' | 'refreshModels' | 'testProviderConnection' | 'setDisabledModels' | 'setDefaultModel' | 'setModelThinkingDefault'
  >
}

export function createModelCommands(
  deps: ModelCommandsDeps,
  redact?: (text: string) => string,
): CoreOperationCommands<typeof MODEL_CORE_OPERATIONS> {
  return {
    'models.list': async (input) => filterModelCatalog(await deps.models.listModels(), input.q),
    'models.providers': () => {
      const providers = deps.models.listModelProviders()
      return redact ? redactJsonValue(providers, redact) : providers
    },
    'models.refresh': (input) => deps.models.refreshModels(normalizeModelRefreshInput(input)),
    'models.test': async ({ provider }) => {
      const result = await deps.models.testProviderConnection(provider)
      return redact ? redactJsonValue(result, redact) : result
    },
    'models.default_get': () => getModelDefaults(deps.models),
    'models.default': async (input) => ({ ok: true, ...(await updateModelDefaults(deps.models, input)) }),
    'models.filter': async (input) => ({
      ok: true,
      catalog: await deps.models.setDisabledModels(input.provider, input.disabledModels),
    }),
  }
}

export type PreferenceCommandsDeps = {
  readonly uiPreferences: Pick<UiPreferencesStore, 'getSnapshot' | 'update'>
}

export function createPreferenceCommands(deps: PreferenceCommandsDeps): CoreOperationCommands<typeof PREFERENCE_CORE_OPERATIONS> {
  return {
    'preferences.ui_get': () => deps.uiPreferences.getSnapshot(),
    'preferences.ui_update': (input) => deps.uiPreferences.update(input),
  }
}

export type ProfileCommandsDeps = {
  readonly profiles: Pick<ProfileCatalogPort, 'list' | 'getEnriched' | 'createProfile' | 'patchProfile' | 'replaceProfile' | 'deleteProfile'>
  readonly conversations: Pick<ConversationService, 'listConversations' | 'alignProfileConversations'>
  readonly models: Pick<ModelRegistry, 'assertModelEnabled'>
}

const profileHooks = (deps: ProfileCommandsDeps): ProfileMutationHooks => ({
  assertModelEnabled: (providerId, modelId) => deps.models.assertModelEnabled(providerId, modelId),
  alignProfileConversations: (profileId) => deps.conversations.alignProfileConversations(profileId),
  isProfileInUse: (profileId) => deps.conversations.listConversations().some((c) => c.profileId === profileId),
})

export function createProfileCommands(deps: ProfileCommandsDeps): CoreOperationCommands<typeof PROFILE_CORE_OPERATIONS> {
  const hooks = profileHooks(deps)
  return {
    'profiles.list': () => deps.profiles.list(),
    'profiles.get': (input) => deps.profiles.getEnriched(input.id),
    'profiles.create': (input) => deps.profiles.createProfile(normalizeProfileBody(input), hooks),
    'profiles.update': (input) => deps.profiles.patchProfile(input.id, { ...input }, normalizeProfileBody(input), hooks),
    'profiles.delete': async (input) => {
      await deps.profiles.deleteProfile(input.id, hooks)
      return { ok: true }
    },
  }
}

export function createProfileReplaceCommand(deps: ProfileCommandsDeps): CoreOperationCommand<CoreRpcContract['profiles.update']['input']> {
  const hooks = profileHooks(deps)
  return ({ profileId, ...body }) => deps.profiles.replaceProfile(profileId, normalizeProfileBody(body), hooks)
}

export type TemplateCommandsDeps = {
  readonly templates: Pick<TemplateStorePort, 'list' | 'save' | 'delete'>
  readonly models: Pick<ModelRegistry, 'assertModelEnabled'>
}

export function createTemplateCommands(deps: TemplateCommandsDeps): CoreOperationCommands<typeof TEMPLATE_CORE_OPERATIONS> {
  const hooks = { assertModelEnabled: (providerId: string, modelId: string) => deps.models.assertModelEnabled(providerId, modelId) }
  return {
    'templates.list': () => deps.templates.list(),
    'templates.save': (input) => deps.templates.save(input.id, input, hooks),
    'templates.delete': async (input) => {
      await deps.templates.delete(input.id)
      return { ok: true }
    },
  }
}

type PluginCommandsHost = Pick<PluginHost,
  | 'list' | 'listConfigCatalog' | 'getManifest' | 'getPublicDoc' | 'getPublicSessionDoc'
  | 'getConfig' | 'getConfigSchema' | 'getConfigSources' | 'setConfig' | 'enable' | 'disable'
> & Partial<Pick<PluginHost, 'listManifests'>>

export function requirePluginManagement(deps: { readonly pluginManagement?: PluginManagementPort }): PluginManagementPort {
  if (!deps.pluginManagement) {
    throw new HelmxError(
      'unsupported_plugin_management',
      'Current kernel has not wired external plugin management (doctor / reload / rescan / package install, update, remove unavailable)',
      501,
    )
  }
  return deps.pluginManagement
}

export function createPluginCommands(
  deps: { readonly plugins: PluginCommandsHost; readonly pluginManagement?: PluginManagementPort },
  options: {
    readonly doctorAllowsTarget: boolean
    readonly redact?: (text: string) => string
  },
): CoreOperationCommands<typeof PLUGIN_CORE_OPERATIONS> {
  const { plugins } = deps
  return {
    'plugins.list': () => plugins.list(),
    'plugins.config_catalog': () => plugins.listConfigCatalog(),
    'plugins.manifest': (input) => input.id === undefined && plugins.listManifests ? plugins.listManifests() : plugins.getManifest(input.id!),
    'plugins.doc': (input) => {
      const name = parseDocNameParam(input.name)
      return input.conversationId !== undefined
        ? plugins.getPublicSessionDoc(input.pluginId, name, input.conversationId)
        : plugins.getPublicDoc(input.pluginId, name)
    },
    'plugins.config_get': (input) => readSanitizedPluginConfig(plugins, input.id, options.redact),
    'plugins.doctor': async (input) => {
      const target = resolvePluginDoctorTarget(input, { allowTarget: options.doctorAllowsTarget })
      return requirePluginManagement(deps).doctor(target)
    },
    'plugins.config_set': async (input) => {
      await plugins.setConfig(input.id, input.values)
      return { ok: true }
    },
    'plugins.enable': async (input) => {
      await plugins.enable(input.id)
      return plugins.list()
    },
    'plugins.disable': async (input) => {
      await plugins.disable(input.id, input.force === true ? { force: true } : undefined)
      return plugins.list()
    },
    'plugins.reload': (input) => requirePluginManagement(deps).reload(input.id),
    'plugins.rescan': () => requirePluginManagement(deps).rescan(),
  }
}

type CommandDeps = ConversationCommandsDeps & ProfileCommandsDeps & ModelCommandsDeps & NodeCommandsDeps &
  AskCommandsDeps & SkillCommandsDeps & TemplateCommandsDeps & PreferenceCommandsDeps & { readonly pluginManagement?: PluginManagementPort }

type CoreCommandsOptions =
  | { registrar: CoreActionRegistrar; redact: (text: string) => string }
  | { registrar?: never; redact?: (text: string) => string }

/** Keep the action manifest order and the set of handlers shared with the transport in one place. */
export function createCoreCommands(
  deps: CommandDeps,
  plugins: PluginCommandsHost,
  { registrar, redact }: CoreCommandsOptions,
): CoreOperationCommands<typeof CORE_OPERATIONS> {
  function bind<Ops extends readonly CoreOperationSpec[]>(operations: Ops, commands: CoreOperationCommands<Ops>) {
    if (registrar) registerCoreActionsFromOperations(registrar, operations, commands)
    return commands
  }
  const pluginDeps = { plugins, get pluginManagement() { return deps.pluginManagement } }
  return {
    ...bind(CONVERSATION_CORE_OPERATIONS, createConversationCommands(deps)),
    ...bind(PROFILE_CORE_OPERATIONS, createProfileCommands(deps)),
    ...bind(MODEL_CORE_OPERATIONS, createModelCommands(deps, registrar ? redact : undefined)),
    ...bind(NODE_CORE_OPERATIONS, createNodeCommands(deps)),
    ...bind(PLUGIN_CORE_OPERATIONS, createPluginCommands(pluginDeps, { doctorAllowsTarget: !!registrar, redact })),
    ...bind(ASK_CORE_OPERATIONS, createAskCommands(deps)),
    ...bind(SKILL_CORE_OPERATIONS, createSkillCommands(deps)),
    ...bind(TEMPLATE_CORE_OPERATIONS, createTemplateCommands(deps)),
    ...bind(PREFERENCE_CORE_OPERATIONS, createPreferenceCommands(deps)),
  }
}

export function registerCoreActions(runtime: CoreActionsRuntimeHost, pluginHost: PluginHost): void {
  createCoreCommands(runtime, pluginHost, { registrar: pluginHost, redact: text => runtime.stash.redact(text) })
}
