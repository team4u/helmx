/**
 * Core kernel actions (`core:*`) and the shared command tables behind both `core:*` actions
 * and `@helmx/hub-http` JSON routes.
 */
import {
  ASK_CORE_OPERATIONS,
  CONVERSATION_CORE_OPERATIONS,
  HelmxError,
  MODEL_CORE_OPERATIONS,
  NODE_CORE_OPERATIONS,
  PLUGIN_CORE_OPERATIONS,
  PREFERENCE_CORE_OPERATIONS,
  PROFILE_CORE_OPERATIONS,
  SKILL_CORE_OPERATIONS,
  TEMPLATE_CORE_OPERATIONS,
  filterModelCatalog,
  redactJsonValue,
  type AskAnswers,
  type AskStatus,
  type CoreHandlerOperationKey,
  type CoreOperationSpec,
  type PluginActionContext,
  type PluginManagementPort,
} from '@helmx/protocol'
import type { ProfileCatalogPort, ProfileMutationHooks, TemplateStorePort } from '../../platform-ports.js'
import type { PluginHost } from '../../plugins/plugin-host.js'
import { pickDefined, stripUndefinedProperties } from '../../shared/json.js'
import { normalizeProfileBody, parseDocNameParam } from '../../shared/request-validation.js'
import type { AskService } from '../asks.js'
import type { ConversationService } from '../conversation-service.js'
import { assertNotSelfConversationId, readSanitizedPluginConfig, resolvePluginDoctorTarget } from '../guards/index.js'
import { getModelDefaults, normalizeModelRefreshInput, updateModelDefaults, type ModelDefaultsPatch } from '../model-config-helpers.js'
import type { ModelRegistry } from '../model-registry.js'
import type { CoreActionsRuntimeHost } from '../runtime-types.js'
import type { UiPreferencesStore } from '../ui-preferences-store.js'
import { createConversationCommands } from './conversation.js'
import { createNodeCommands } from './node.js'
import { createSkillCommands } from './skill.js'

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

export type CoreOperationCommands<TOps extends readonly CoreOperationSpec[]> = {
  readonly [K in CoreHandlerOperationKey<TOps>]: CoreOperationCommand
}

function actionCaller(context: PluginActionContext): CoreOperationCaller {
  return pickDefined({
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
  const commandRecord = commands as Record<string, CoreOperationCommand | undefined>
  for (const spec of operations) {
    if (spec.action === false) continue
    const actionSpec = spec.action
    const metadata = pickDefined({
      id: spec.id,
      description: spec.description,
      exposeToPrompt: actionSpec.exposeToPrompt ?? false,
      idempotent: actionSpec.idempotent,
      readOnly: actionSpec.readOnly,
      scope: actionSpec.scope,
      visibility: actionSpec.visibility,
      cli: pickDefined({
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
    const command = commandRecord[spec.key]
    if (!command) throw new Error(`Missing core action command for operation ${spec.key}`)
    pluginHost.registerCoreAction(`core:${spec.domain}`, {
      ...metadata,
      handler: async (input: unknown, context): Promise<unknown> =>
        stripUndefinedProperties(await command(input as Record<string, unknown>, actionCaller(context)), {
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
  readonly asks: Pick<AskService, 'listAsks' | 'getAsk' | 'answerAsk' | 'cancelAsk'>
}

export function createAskCommands(deps: AskCommandsDeps): CoreOperationCommands<typeof ASK_CORE_OPERATIONS> {
  const { asks } = deps
  return {
    'asks.list': (input) => {
      const filter = pickDefined({
        conversationId: input.conversationId as number | undefined,
        status: input.status as AskStatus | undefined,
      })
      return Object.keys(filter).length > 0 ? asks.listAsks(filter) : asks.listAsks()
    },
    'asks.cancel': async (input) => {
      await asks.cancelAsk(input.id as string)
      return { ok: true }
    },
    'asks.answer': async (input, caller) => {
      const { id, answers, expectedStateSeq } = input
      if (caller.conversationId !== undefined) {
        const ask = asks.getAsk(id as string)
        if (ask !== undefined) {
          assertNotSelfConversationId(caller.conversationId, ask.conversationId, 'core:asks.answer', { actionId: 'answer', askId: id })
        }
      }
      await asks.answerAsk(id as string, { ...(answers as AskAnswers) }, expectedStateSeq as number | undefined)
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
    'models.list': async (input) => filterModelCatalog(await deps.models.listModels(), input.q as string | undefined),
    'models.providers': () => {
      const providers = deps.models.listModelProviders()
      return redact ? redactJsonValue(providers, redact) : providers
    },
    'models.refresh': (input) => deps.models.refreshModels(normalizeModelRefreshInput(input as { provider?: string; providers?: string[]; force?: boolean })),
    'models.test': async ({ provider }) => {
      const result = await deps.models.testProviderConnection(provider as string)
      return redact ? redactJsonValue(result, redact) : result
    },
    'models.default_get': () => getModelDefaults(deps.models),
    'models.default': async (input) => ({ ok: true, ...(await updateModelDefaults(deps.models, input as ModelDefaultsPatch)) }),
    'models.filter': async (input) => ({
      ok: true,
      catalog: await deps.models.setDisabledModels(input.provider as string | undefined, input.disabledModels as string[]),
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
    'profiles.get': (input) => deps.profiles.getEnriched(input.id as string),
    'profiles.create': (input) => deps.profiles.createProfile(normalizeProfileBody(input as Parameters<typeof normalizeProfileBody>[0]), hooks),
    'profiles.update': (input) => deps.profiles.patchProfile(input.id as string, input, normalizeProfileBody(input as Parameters<typeof normalizeProfileBody>[0]), hooks),
    'profiles.delete': async (input) => {
      await deps.profiles.deleteProfile(input.id as string, hooks)
      return { ok: true }
    },
  }
}

export function createProfileReplaceCommand(deps: ProfileCommandsDeps): CoreOperationCommand {
  const hooks = profileHooks(deps)
  return ({ profileId, ...body }) => deps.profiles.replaceProfile(profileId as string, normalizeProfileBody(body as Parameters<typeof normalizeProfileBody>[0]), hooks)
}

export type TemplateCommandsDeps = {
  readonly templates: Pick<TemplateStorePort, 'list' | 'save' | 'delete'>
  readonly models: Pick<ModelRegistry, 'assertModelEnabled'>
}

export function createTemplateCommands(deps: TemplateCommandsDeps): CoreOperationCommands<typeof TEMPLATE_CORE_OPERATIONS> {
  const hooks = { assertModelEnabled: (providerId: string, modelId: string) => deps.models.assertModelEnabled(providerId, modelId) }
  return {
    'templates.list': () => deps.templates.list(),
    'templates.save': (input) => deps.templates.save(input.id as string, input, hooks),
    'templates.delete': async (input) => {
      await deps.templates.delete(input.id as string)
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
    'plugins.manifest': (input) => input.id === undefined && plugins.listManifests ? plugins.listManifests() : plugins.getManifest(input.id as string),
    'plugins.doc': (input) => {
      const name = parseDocNameParam(input.name as string)
      return input.conversationId !== undefined
        ? plugins.getPublicSessionDoc(input.pluginId as string, name, input.conversationId as number)
        : plugins.getPublicDoc(input.pluginId as string, name)
    },
    'plugins.config_get': (input) => readSanitizedPluginConfig(plugins, input.id as string, options.redact),
    'plugins.doctor': async (input) => {
      const target = resolvePluginDoctorTarget(input as { target?: string; path?: string; id?: string }, { allowTarget: options.doctorAllowsTarget })
      return requirePluginManagement(deps).doctor(target)
    },
    'plugins.config_set': async (input) => {
      await plugins.setConfig(input.id as string, input.values as Record<string, unknown>)
      return { ok: true }
    },
    'plugins.enable': async (input) => {
      await plugins.enable(input.id as string)
      return plugins.list()
    },
    'plugins.disable': async (input) => {
      await plugins.disable(input.id as string, input.force === true ? { force: true } : undefined)
      return plugins.list()
    },
    'plugins.reload': (input) => requirePluginManagement(deps).reload(input.id as string),
    'plugins.rescan': () => requirePluginManagement(deps).rescan(),
  }
}

export function registerCoreActions(runtime: CoreActionsRuntimeHost, pluginHost: PluginHost): void {
  const redact = (text: string) => runtime.stash.redact(text)
  registerCoreActionsFromOperations(pluginHost, CONVERSATION_CORE_OPERATIONS, createConversationCommands(runtime))
  registerCoreActionsFromOperations(pluginHost, PROFILE_CORE_OPERATIONS, createProfileCommands(runtime))
  registerCoreActionsFromOperations(pluginHost, MODEL_CORE_OPERATIONS, createModelCommands(runtime, redact))
  registerCoreActionsFromOperations(pluginHost, NODE_CORE_OPERATIONS, createNodeCommands(runtime))
  registerCoreActionsFromOperations(pluginHost, PLUGIN_CORE_OPERATIONS, createPluginCommands({
    plugins: pluginHost,
    get pluginManagement() { return runtime.pluginManagement },
  }, {
    doctorAllowsTarget: true,
    redact,
  }))
  registerCoreActionsFromOperations(pluginHost, ASK_CORE_OPERATIONS, createAskCommands(runtime))
  registerCoreActionsFromOperations(pluginHost, SKILL_CORE_OPERATIONS, createSkillCommands(runtime))
  registerCoreActionsFromOperations(pluginHost, TEMPLATE_CORE_OPERATIONS, createTemplateCommands(runtime))
  registerCoreActionsFromOperations(pluginHost, PREFERENCE_CORE_OPERATIONS, createPreferenceCommands(runtime))
}
