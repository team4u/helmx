/**
 * Core kernel actions (`core:*`) and the shared command tables behind both `core:*` actions
 * and `@helmx/hub-http` JSON routes.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { readResourcePage, type ResourceReader } from '@helmx/env-io'
import {
  HELMX_CONTEXT_RESOLVER_CAPABILITY_ID,
  type PluginContextResolver,
  omitUndefined,
  ASK_CORE_OPERATIONS,
  AUTH_CORE_OPERATIONS,
  CONVERSATION_CORE_OPERATIONS,
  type CORE_OPERATIONS,
  HelmxError,
  MODEL_CORE_OPERATIONS,
  NODE_CORE_OPERATIONS,
  OMNIBOX_CORE_OPERATIONS,
  PLUGIN_CORE_OPERATIONS,
  PREFERENCE_CORE_OPERATIONS,
  PROFILE_CORE_OPERATIONS,
  PROVIDER_CORE_OPERATIONS,
  SKILL_CORE_OPERATIONS,
  TEMPLATE_CORE_OPERATIONS,
  filterModelCatalog,
  pickDefinedFields,
  redactJsonValue,
  type CoreRpcContract,
  type CoreActionOperationKey,
  type CoreOperationSpec,
  type PluginActionContext,
  type PluginManagementPort,
} from '@helmx/protocol'
import type { ProfileCatalogPort, ProfileMutationHooks, ProviderCatalogPort, TemplateStorePort } from '../../platform-ports.js'
import type { PluginHost } from '../../plugins/plugin-host.js'
import { assertPluginOptional } from '../../plugins/plugin-lifecycle.js'
import { stripUndefinedProperties } from '../../shared/json.js'
import { normalizeProfileBody, parseDocNameParam } from '../../shared/request-validation.js'
import type { AskService } from '../asks.js'
import { requireCompleteInventory } from '../conversation-visibility.js'
import type { ConversationService } from '../conversation-service.js'
import { assertNotSelfConversationId, normalizeConversationSearchInput, readSanitizedPluginConfig, resolvePluginDoctorTarget } from '../guards/index.js'
import { getModelDefaults, normalizeModelRefreshInput, updateModelDefaults } from '../model-config-helpers.js'
import type { ModelRegistry } from '../model-registry.js'
import { runOmniboxSearch, runOmniboxSuggest, type OmniboxSearchDeps } from '../omnibox-search.js'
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
  readonly authKind?: PluginActionContext['authKind']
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
  'nodes.issue': { nodeId: string; tokenDigest: string }
  'nodes.upgrade_check': Partial<CoreRpcContract['nodes.upgrade_check']['input']>
  'plugins.manifest': { id?: string }
  'plugins.doctor': CoreRpcContract['plugins.doctor']['input'] & { target?: string }
  'profiles.update': CoreRpcContract['profiles.create']['input']
}

type CommandInput<K> = K extends keyof CommandInputs ? CommandInputs[K]
  : K extends keyof CoreRpcContract ? CoreRpcContract[K]['input'] : Record<string, unknown>

export type CoreOperationCommands<TOps extends readonly CoreOperationSpec[]> = {
  readonly [K in CoreActionOperationKey<TOps>]: CoreOperationCommand<CommandInput<K>>
}

function actionCaller(context: PluginActionContext): CoreOperationCaller {
  return omitUndefined({
    conversationId: context.conversationId,
    authKind: context.authKind,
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
  type Key = CoreActionOperationKey<TOps>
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
// Domain command tables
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
      if (caller.authKind !== 'user' && caller.conversationId !== undefined) {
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
  readonly conversations: Pick<ConversationService, 'countModelOverrides'>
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
    'models.override_counts': ({ profileId }) => deps.conversations.countModelOverrides(profileId),
    'models.default_get': () => getModelDefaults(deps.models),
    'models.default': async (input) => ({ ok: true, ...(await updateModelDefaults(deps.models, input)) }),
    'models.filter': async (input) => ({
      ok: true,
      catalog: await deps.models.setDisabledModels(input.provider, input.disabledModels),
    }),
  }
}

export type ProviderCommandsDeps = {
  readonly providers: Pick<ProviderCatalogPort, 'list' | 'save'>
  readonly models: Pick<ModelRegistry, 'reloadModels'>
}

export function createProviderCommands(deps: ProviderCommandsDeps): CoreOperationCommands<typeof PROVIDER_CORE_OPERATIONS> {
  return {
    'providers.list': () => deps.providers.list(),
    'providers.set': async ({ providers }) => {
      const saved = await deps.providers.save(providers)
      await deps.models.reloadModels()
      return saved
    },
  }
}

export function createOmniboxCommands(
  deps: OmniboxSearchDeps,
  redact?: (text: string) => string,
): CoreOperationCommands<typeof OMNIBOX_CORE_OPERATIONS> {
  const options = ({ signal }: CoreOperationCaller) => ({ signal, surfaceParamsFirst: true, redact })
  return {
    'omnibox.search': (input, caller) => {
      // Validate before aggregation, which reports FTS failures as partial results.
      normalizeConversationSearchInput(input.q)
      return runOmniboxSearch(deps, input, options(caller))
    },
    'omnibox.suggest': (input, caller) => runOmniboxSuggest(deps, input, options(caller)),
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
  readonly profiles: Pick<ProfileCatalogPort, 'list' | 'get' | 'getEnriched' | 'createProfile' | 'patchProfile' | 'replaceProfile' | 'deleteProfile'>
  readonly conversations: Pick<ConversationService, 'listConversations' | 'getConversation' | 'alignProfileConversations'>
  readonly nodes: Pick<NodeCommandsDeps['nodes'], 'envFabric'>
  readonly stash: Pick<CoreActionsRuntimeHost['stash'], 'redact'>
  readonly models: Pick<ModelRegistry, 'assertModelEnabled'>
}

const profileHooks = (deps: ProfileCommandsDeps): ProfileMutationHooks => ({
  assertModelEnabled: (providerId, modelId) => deps.models.assertModelEnabled(providerId, modelId),
  alignProfileConversations: (profileId) => deps.conversations.alignProfileConversations(profileId),
  isProfileInUse: (profileId) => requireCompleteInventory(() => deps.conversations.listConversations({ profileId, limit: 1 }).length > 0),
})

export function createProfileCommands(deps: ProfileCommandsDeps, plugins: Pick<PluginHost, 'consumeCapability'>): CoreOperationCommands<typeof PROFILE_CORE_OPERATIONS> {
  const hooks = profileHooks(deps)
  const reader: ResourceReader = {
    getConversation: id => deps.conversations.getConversation(id),
    getProfile: id => deps.profiles.get(id),
    isOnline: id => deps.nodes.envFabric.isOnline(id),
    scopedFs: target => deps.nodes.envFabric.scopedFs(target),
    resolver: provider => plugins.consumeCapability<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID).find(p => p.pluginId === provider)?.impl,
    redact: text => deps.stash.redact(text),
  }
  return {
    'profiles.list': () => deps.profiles.list(),
    'profiles.get': (input) => deps.profiles.getEnriched(input.id),
    'profiles.read_resource': async (input, caller) => {
      const profile = await reader.getProfile(input.id)
      if (!profile) throw new HelmxError('not_found', `Profile '${input.id}' does not exist`, 404)
      const resource = profile.resources?.find(r => r.id === input.resourceId)
      if (!resource) throw new HelmxError('not_found', `Resource '${input.resourceId}' does not exist on Profile '${input.id}'`, 404)
      return readResourcePage(reader, resource, input, caller)
    },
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
  | 'assertResourceAccess'
  | 'list' | 'get' | 'listConfigCatalog' | 'getManifest' | 'getPublicDoc' | 'getPublicSessionDoc' | 'readConversationGroupMemberships'
  | 'getConfig' | 'getConfigSchema' | 'getConfigSources' | 'setConfig' | 'enable' | 'disable' | 'assertConversationGroupScope'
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
  // Enabling trusted code or changing its configuration can affect every conversation on the Hub.
  const check = (id: string | undefined, tick: 'read' | 'manage') => {
    const catalog = { provider: 'core:plugins', kind: 'catalog', id: 'all' }
    plugins.assertResourceAccess(id === undefined ? [catalog] : [{ provider: catalog.provider, kind: 'plugin', id }, catalog], tick)
  }
  const manage = <T>(id: string | undefined, operation: (assertBeforeCommit: () => void) => T) => {
    check(id, 'manage')
    // Keep the original invocation across provider queues, but resolve its grants at commit time.
    return operation(AsyncLocalStorage.bind(() => check(id, 'manage')))
  }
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
    'plugins.group_memberships': input => plugins.readConversationGroupMemberships(input.pluginId, input.name, input.conversationIds),
    'plugins.config_get': (input) => {
      check(input.id, 'read')
      return readSanitizedPluginConfig(plugins, input.id, options.redact)
    },
    'plugins.doctor': async (input) => {
      const target = resolvePluginDoctorTarget(input, { allowTarget: options.doctorAllowsTarget })
      if ('id' in target) check(target.id, 'read')
      else check(undefined, 'manage')
      return requirePluginManagement(deps).doctor(target)
    },
    'plugins.config_set': ({ id, values }) => manage(id, async assertBeforeCommit => {
      await plugins.setConfig(id, values, { assertBeforeCommit })
      return { ok: true }
    }),
    'plugins.enable': ({ id }) => manage(id, async assertBeforeCommit => {
      await plugins.enable(id, { assertBeforeCommit })
      return plugins.list()
    }),
    'plugins.disable': ({ id, force }) => manage(id, async assertBeforeCommit => {
      await plugins.disable(id, { force, assertBeforeCommit })
      return plugins.list()
    }),
    'plugins.reload': ({ id }) => manage(id, assertBeforeCommit => requirePluginManagement(deps).reload(id, { assertBeforeCommit })),
    'plugins.rescan': () => manage(undefined, assertBeforeCommit => requirePluginManagement(deps).rescan({ assertBeforeCommit })),
    'plugins.install': ({ source, enable }) => manage(undefined, assertBeforeCommit => requirePluginManagement(deps).install(source, { enable, assertBeforeCommit })),
    'plugins.update': ({ id, source }) => manage(id, assertBeforeCommit => requirePluginManagement(deps).update(id, { source, assertBeforeCommit })),
    'plugins.remove': ({ id }) => manage(id, assertBeforeCommit => {
      assertPluginOptional(id, plugins.get(id), 'unregister')
      return requirePluginManagement(deps).remove(id, { assertBeforeCommit })
    }),
  }
}

type CommandDeps = { readonly auth?: Pick<CoreActionsRuntimeHost['auth'], 'status'> } & ConversationCommandsDeps & ProfileCommandsDeps & ModelCommandsDeps & ProviderCommandsDeps & NodeCommandsDeps &
  AskCommandsDeps & SkillCommandsDeps & TemplateCommandsDeps & PreferenceCommandsDeps & { readonly pluginManagement?: PluginManagementPort }

type CoreCommandsOptions =
  | { registrar: CoreActionRegistrar; redact: (text: string) => string }
  | { registrar?: never; redact?: (text: string) => string }

/** Keep the action manifest order and the set of handlers shared with the transport in one place. */
export function createCoreCommands(
  deps: CommandDeps,
  plugins: PluginCommandsHost & Pick<PluginHost, 'consumeCapability'>,
  { registrar, redact }: CoreCommandsOptions,
): CoreOperationCommands<typeof CORE_OPERATIONS> {
  function bind<Ops extends readonly CoreOperationSpec[]>(operations: Ops, commands: CoreOperationCommands<Ops>) {
    if (registrar) registerCoreActionsFromOperations(registrar, operations, commands)
    return commands
  }
  const pluginDeps = { plugins, get pluginManagement() { return deps.pluginManagement } }
  return {
    ...bind(AUTH_CORE_OPERATIONS, {
      'auth.status': async (_, caller) => {
        if (!deps.auth) throw new HelmxError('platform_unavailable', 'Account service is unavailable', 501)
        const { configured } = await deps.auth.status()
        return { configured, authenticated: caller.authKind !== undefined }
      },
    }),
    ...bind(CONVERSATION_CORE_OPERATIONS, createConversationCommands(deps, plugins)),
    ...bind(PROFILE_CORE_OPERATIONS, createProfileCommands(deps, plugins)),
    ...bind(MODEL_CORE_OPERATIONS, createModelCommands(deps, registrar ? redact : undefined)),
    ...bind(PROVIDER_CORE_OPERATIONS, createProviderCommands(deps)),
    ...bind(OMNIBOX_CORE_OPERATIONS, createOmniboxCommands({ conversations: deps.conversations, plugins }, redact)),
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
