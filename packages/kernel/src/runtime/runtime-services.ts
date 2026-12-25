/**
 * RuntimeServices: phased dependency assembly for `KernelRuntime` (leaf -> cyclic core via `LateBound` -> consumers).
 */
import type { Provider } from '@earendil-works/pi-ai'
import { JsonConfigFile } from '@helmx/env-io'
import { tokenAuthenticator, type NodeControlPort } from '@helmx/envfabric'
import {
  FORK_CWD_RESOLVER_CAPABILITY_ID,
  FORK_INITIALIZER_CAPABILITY_ID,
  HELMX_CONTEXT_RESOLVER_CAPABILITY_ID,
  HelmxError,
  isAbsoluteAgentPath,
  isPluginSummaryActive,
  type ConversationInput,
  type ConversationSummary,
  type ForkCwdResolverCapability,
  type ForkInitializerCapability,
  type ModelsChangedEvent,
  type PluginBuildProvider,
  type PluginContextResolver,
  type PluginManagementProvider,
  type TurnSettledPayload,
} from '@helmx/protocol'
import { join } from 'node:path'
import type {
  AccountPort,
  ConfigStorePort,
  ModelSource,
  NodeCredentialPort,
  PluginSecretStore,
  ProfileCatalogPort,
  ProviderCatalogPort,
  ProviderKeyStore,
  SkillStorePort,
  TemplateStorePort,
} from '../platform-ports.js'
import { ArtifactService as SvcArtifactService, SecretStash } from '../services/index.js'
import { ProcessTokenAuthority } from '../shared/process-token-authority.js'
import { AskService } from './asks.js'
import { AssetReloader } from './asset-reloader.js'
import { helmxInputText } from './conversation-detail.js'
import { requireConv } from './conversation-require.js'
import { ConversationService } from './conversation-service.js'
import { ConversationTracker } from './conversations.js'
import { projectPublicEntry } from './entry-projection.js'
import { EventHub, SessionDocEventHub } from './events.js'
import type { ExecutionTargetPort } from './execution-ports.js'
import { HookBridge, prepareToolResultWith } from './hook-bridge.js'
import { LateBound } from './late-bound.js'
import { ModelRegistry } from './model-registry.js'
import { NodeManager } from './node-manager.js'
import { HelmxPluginConfigStore } from './plugin-config-store.js'
import { RuntimeAgentSpawn } from './runtime-agent-spawn.js'
import type { BootstrappedKernelContext, CliBinDirectoryPort, EnvFabricFactory } from './runtime-bootstrap.js'
import { RuntimeOwnershipManager } from './runtime-ownership.js'
import { RuntimeTriggerDispatcher } from './runtime-triggers.js'
import type { RuntimeServicesHost } from './runtime-types.js'
import { ScopedSkillService } from './scoped-skills.js'
import type { HelmxStore } from './store.js'
import { ModelStreamObserver } from './stream-observer.js'
import { trustedPlatformFromEnvFabric } from './target-cwd.js'
import type { HelmxToolDeps } from './tool-deps.js'
import { RuntimeToolRegistry } from './tool-registry.js'
import { buildManagedEnv } from './tools.js'
import { TurnContextAssembler } from './turn-context.js'
import { consumeQueuedTurnSteers } from './turn-steer.js'
import { UiPreferencesStore } from './ui-preferences-store.js'

export interface RuntimeServicesInit extends BootstrappedKernelContext {
  hubPlatform?: () => string | undefined
  execution: EnvFabricFactory
  cliBin?: CliBinDirectoryPort
  defaultModel?: string
  cwd: string
  hubUrl?: string
  seedKeyCache: Record<string, string>
  autoResume: boolean
  nodeJoinGraceMs?: number
  externalModels?: unknown
  providers?: ReadonlyArray<Provider>
  buildProvider?: PluginBuildProvider
  pluginManagementProvider?: PluginManagementProvider
  nodeUpgradeTimeoutMs: number
}

export interface AssembledRuntimeServices {
  profilesSvc: ProfileCatalogPort
  templatesSvc: TemplateStorePort
  skillsSvc: SkillStorePort
  scopedSkillsSvc: ScopedSkillService
  configSvc: ConfigStorePort
  providersSvc: ProviderCatalogPort
  providerKeysSvc: ProviderKeyStore
  pluginSecrets: PluginSecretStore
  accounts: AccountPort
  modelSource: ModelSource
  nodeCredentials: NodeCredentialPort
  processTokens: ProcessTokenAuthority
  pluginConfig: HelmxPluginConfigStore
  uiPreferences: UiPreferencesStore
  artifactsSvc: SvcArtifactService
  models: ModelRegistry
  envFabric: ExecutionTargetPort
  nodeControl: NodeControlPort
  disposeEnvFabric: () => Promise<void>
  toolDeps: HelmxToolDeps
  nodes: NodeManager
  ownership: RuntimeOwnershipManager
  agentSpawn: RuntimeAgentSpawn
  events: EventHub
  sessionDocStreams: SessionDocEventHub
  sessionDocLifecycleRelease: () => void
  asks: AskService
  tracker: ConversationTracker
  conversations: ConversationService
  hookBridge: HookBridge
  triggers: RuntimeTriggerDispatcher
  toolRegistry: RuntimeToolRegistry
  assetReloader: AssetReloader
}

export function assembleRuntimeServices(
  runtime: RuntimeServicesHost,
  init: RuntimeServicesInit,
  options: {
    store: HelmxStore
    stashService: SecretStash
    assertWritable: () => void
    dispatchTurnSettled(payload: TurnSettledPayload, consumed: ConversationInput[]): Promise<void>
    onSettleInflight(run: Promise<void>): void
    safeSummary(id: number): ConversationSummary | undefined
  },
): AssembledRuntimeServices {
  const { store, stashService, assertWritable } = options
  const redact = (t: string) => stashService.redact(t)

  const nodeCredentials = init.platform.nodeCredentials
  if (typeof nodeCredentials?.digestOf !== 'function') {
    throw new HelmxError(
      'platform_unavailable',
      'KernelRuntime requires a platform node credential port (PlatformServices.nodeCredentials); inject the default implementation from @helmx/platform (createPlatform)',
      501,
    )
  }
  const configSvc: ConfigStorePort = new JsonConfigFile(join(init.dataDir, 'config.json'))
  const processTokens = new ProcessTokenAuthority(init.dataDir)
  const { profiles: profilesSvc, templates: templatesSvc, skills: skillsSvc, gateways: providersSvc, providerKeys: providerKeysSvc, pluginSecrets, accounts, modelSource } = init.platform
  const pluginConfig = new HelmxPluginConfigStore({ config: configSvc, secrets: pluginSecrets })

  const artifactsSvc = new SvcArtifactService(
    init.dataDir,
    {
      get: (id) => store.getArtifact(id),
      list: (cId) => store.listArtifacts(cId),
      put: (meta: never) => { store.putArtifact(meta) },
      deleteByConversation: (cId) => { store.deleteArtifactsByConversation(cId) },
    },
    stashService,
    { assertWritable },
  )
  store.ftsRedact = redact
  const sessionDocStreams = new SessionDocEventHub()
  sessionDocStreams.redact = redact

  const late = {
    toolDeps: new LateBound<HelmxToolDeps>('toolDeps'),
    nodes: new LateBound<NodeManager>('nodes'),
    tracker: new LateBound<ConversationTracker>('tracker'),
    asks: new LateBound<AskService>('asks'),
    conversations: new LateBound<ConversationService>('conversations'),
    agentSpawn: new LateBound<RuntimeAgentSpawn>('agentSpawn'),
    uiPreferences: new LateBound<UiPreferencesStore>('uiPreferences'),
  }

  const events = new EventHub({
    initialSeq: store.eventSeqNow,
    snapshot: () => ({
      seq: store.eventSeqNow,
      conversations: late.conversations.get().listConversations(),
      pendingAsks: late.asks.get().listAsks('pending'),
      plugins: runtime.plugins ? runtime.plugins.list() : [],
      ui: runtime.plugins ? runtime.plugins.listUi() : [],
      pluginDocs: runtime.plugins?.listPublicDocs() ?? [],
      conversationLives: late.tracker.get().listLiveViews(),
      nodes: late.nodes.get().listNodesSync(),
      uiPreferences: late.uiPreferences.get().getSnapshot(),
    }),
    persistSeq: (seq) => store.setEventSeq(seq),
    emitDiagnostic: init.emitDiagnostic,
  })
  const uiPreferences = late.uiPreferences.bind(new UiPreferencesStore({ config: configSvc, assertWritable, events }))
  events.redactFn = redact
  init.bindPlatformHost((type, payload) => events.publish(type, payload), assertWritable, (secret) => stashService.addRedaction(secret))

  let pluginPrefixEpoch = 0
  const sessionDocLifecycleRelease = events.subscribe(({ event }) => {
    if (event.type === 'plugin.changed') {
      pluginPrefixEpoch += 1
      if ('plugin' in event && !isPluginSummaryActive(event.plugin)) sessionDocStreams.closeForPlugin(event.plugin.id)
    } else if (event.type === 'profile.changed') {
      pluginPrefixEpoch += 1
    } else if (event.type === 'conversation.deleted' && 'conversationId' in event) {
      sessionDocStreams.closeForConversation(event.conversationId)
    } else if (event.type === 'models.changed' && 'payload' in event) {
      const providers = (event as ModelsChangedEvent).payload.providers
      late.tracker.get().onModelsChanged(Array.isArray(providers) ? providers : [])
    }
  })

  const models = new ModelRegistry(
    {
      modelSource,
      defaultsStore: configSvc,
      stash: stashService,
      modelsStore: init.modelsStore,
      setModels: init.setModels,
      externalModels: init.externalModels !== undefined,
      events,
      pluginHost: () => runtime.plugins,
      alignAllConversations: () => late.conversations.get().alignAllConversations(),
      isClosed: () => runtime.isClosing,
      assertWritable,
      emitDiagnostic: init.emitDiagnostic,
    },
    init.modelsInstance,
    { model: init.defaultModel },
  )
  Object.assign(models.apiKeyCache, init.seedKeyCache)

  const fabric = init.execution({
    hubPlatform: () => init.hubPlatform?.(),
    authenticate: tokenAuthenticator((nodeId) => nodeCredentials.digestOf(nodeId)),
    cliBinDir: () => late.nodes.get().cliBinDir,
    envOptions: ({ conversationId, cwd, nodeId }) => buildManagedEnv(late.toolDeps.get(), cwd, conversationId, nodeId),
  })
  const { execution: envFabric, control: nodeControl } = fabric

  const scopedSkillsSvc = new ScopedSkillService({
    skills: skillsSvc,
    profiles: profilesSvc,
    getConversation: (id) => late.conversations.get().getConversation(id),
    executionEnv: (nodeId, cwd) => envFabric.envFor(nodeId, cwd),
    redact,
    isNodeOnline: (nodeId) => envFabric.isOnline(nodeId),
    isNodeRegistered: (nodeId) => late.nodes.get().hasNode(nodeId),
    listPlugins: () => runtime.listPluginsSnapshot(),
  })

  const toolDeps = late.toolDeps.bind({
    dataDir: init.dataDir,
    defaultCwd: init.cwd,
    get hubUrl(): string { return runtime.hubUrl },
    redact,
    createStreamingRedactor: () => stashService.createStreamingRedactor(),
    processToken: (scope) => (scope !== undefined && runtime.processTokenForScope ? runtime.processTokenForScope(scope) : runtime.processToken),
    artifacts: artifactsSvc,
    envFabric,
    nodeIdOf: (id) => store.getConv(id)?.nodeId ?? 'local',
    restrictToCwdOf: async (id) => {
      const meta = store.getConv(id)
      if (meta?.profileId === undefined) return false
      try {
        return (await profilesSvc.get(meta.profileId))?.restrictToCwd === true
      } catch (error) {
        throw new HelmxError(
          'profile_read_failed',
          `cannot determine restrictToCwd for profile '${meta.profileId}' of conversation ${id}: ${error instanceof Error ? error.message : String(error)}`,
          500,
          { conversationId: id, profileId: meta.profileId },
        )
      }
    },
    get cliBinDir(): string | undefined { return late.nodes.get().cliBinDir },
    loadSkillForConversation: (id, input) => scopedSkillsSvc.loadSkillForConversation(id, input),
  })

  const turnContextAssembler = new TurnContextAssembler({
    profiles: profilesSvc,
    scopedSkills: scopedSkillsSvc,
    executionEnv: (nodeId, cwd) => envFabric.envFor(nodeId, cwd),
    isNodeOnline: (nodeId) => envFabric.isOnline(nodeId),
    redact,
    notifyWarning: ({ title, body }) => { events.publish('notification', { level: 'warning', title, body }) },
  })

  const nodes = late.nodes.bind(
    new NodeManager({
      dataDir: init.dataDir,
      envFabric,
      nodeControl,
      nodeCredentials,
      toolDeps,
      cliBin: init.cliBin,
      hubListenInfo: () => runtime.hubListenInfo,
      ...(init.publicUrl !== undefined ? { publicUrl: init.publicUrl } : {}),
      events,
      nodeUpgradeTimeoutMs: init.nodeUpgradeTimeoutMs,
      convOf: (id) => requireConv(store, id),
      assertWritable,
    }),
  )

  const ownership = new RuntimeOwnershipManager({
    store,
    events,
    assertWritable,
    isDeleting: (id) => late.conversations.get().deletingModeOf(id),
    conversations: { summaryWithOwnership: (id) => late.conversations.get().summaryWithOwnership(id) },
  })

  const streamObserver = new ModelStreamObserver({
    emit: (event) => events.dispatchTransientStream(event),
    onGenerationModelStarted: (id) => late.tracker.get().notifyGenerationModelStarted(id),
    onError: (error) => init.emitDiagnostic({ level: 'warn', source: 'stream_observer', message: 'Failed while dispatching transient conversation.stream event', error }),
  })
  init.setStreamObserver(streamObserver)

  const tracker = late.tracker.bind(
    new ConversationTracker({
      harness: init.harness,
      store,
      redactError: redact,
      ownershipOf: (id) => ownership.getOwnership(id),
      models: () => models.models,
      isClosed: () => runtime.isClosing,
      hasRuntimeModelOverride: (id) => late.conversations.get().hasRuntimeModelOverride(id),
      effectiveModelRefOf: (id) => late.conversations.get().effectiveModelRefOf(id),
      forkSourceOf: (id) => late.conversations.get().forkSourceOf(id),
      activeGenerationOf: (id) => streamObserver.activeGenerationOf(id),
      onStopObserving: (id) => streamObserver.clearConversation(id),
      onSettleInflight: options.onSettleInflight,
      events: {
        onSummaryChanged: (summary) => {
          if (store.getConv(summary.id) !== undefined && !store.isDeleted(summary.id)) {
            events.publish('conversation.upsert', late.conversations.get().withOwnership(summary))
          }
        },
        onInputCommitted: () => {},
        onAssistantText: (conversationId, entryId, text) => {
          store.indexFts(conversationId, entryId, store.getConv(conversationId)?.title ?? '', text)
        },
        onEntryCommitted: (conversationId, entry) => {
          if (entry.kind === 'helmx.input') {
            const entryId = entry.id
            const safeText = Number.isSafeInteger(entryId) && entryId > 0 ? redact(helmxInputText(entry)) : ''
            if (safeText) store.indexFts(conversationId, entryId, store.getConv(conversationId)?.title ?? '', safeText)
          }
          const projected = projectPublicEntry(entry)
          if (!projected) events.dispatchInternalOnly('conversation.entry', { conversationId, entry })
          else if (projected === entry) events.publish('conversation.entry', { conversationId, entry })
          else events.publish('conversation.entry', { conversationId, entry: projected }, { internalPayload: { conversationId, entry } })
        },
        onLiveChanged: (live) => events.publishTransientLive(live),
        onNotification: (payload) => { events.publish('notification', payload) },
        onTurnSettled: options.dispatchTurnSettled,
      },
    }),
  )

  const asks = late.asks.bind(
    new AskService({
      store,
      validateConversation: (id) => store.getConv(id) !== undefined,
      assertWritable,
      redact,
      onEvent: (type, payload) => events.publish(type, payload),
      onConvPendingChanged: (id) => tracker.setPendingAskCount(id, asks.pendingCount(id)),
    }),
  )

  const hookBridge = new HookBridge({
    registry: init.registry,
    pluginHost: () => runtime.plugins,
    prepareToolResult: (id, result, guardOptions) => prepareToolResultWith(artifactsSvc, redact, id, result, guardOptions),
    safeSummary: options.safeSummary,
    currentRunInputs: (id) => tracker.currentRunInputs(id),
    redact,
    artifacts: artifactsSvc,
    shouldResetRuntimeModelOnRunEnd: (id) => late.conversations.get().hasAutoResetRuntimeModel(id),
    onAfterRunBoundary: (id) => late.conversations.get().resetRuntimeModelOnRunEnd(id),
    onBeforeModelRequest: ({ signal, conversationId, taskId }) =>
      streamObserver.registerRequest(signal, { conversationId, taskId, attempt: tracker.generationAttemptOf(conversationId) }),
    generationAttemptOf: (id) => tracker.generationAttemptOf(id),
    onTurnContext: (event) => {
      try {
        events.dispatchTransientTurnContext(event)
      } catch (error) {
        init.emitDiagnostic({ level: 'warn', source: 'hook_bridge.turn_context', message: 'Failed while dispatching transient conversation.turn_context event', error, conversationId: event.conversationId })
      }
    },
    turnContext: turnContextAssembler,
    prefixEpoch: () => pluginPrefixEpoch,
    onHookDiagnostic: ({ source, message, error }) => init.emitDiagnostic({ level: 'warn', source, message, error }),
    steerRelay: {
      onSteerAvailable: (id, l) => tracker.onSteerAvailable(id, l),
      peekQueuedSteers: (id) => tracker.peekQueuedSteers(id),
      consumeQueuedSteers: ({ conversationId, taskId, submissionIds, signal }) =>
        consumeQueuedTurnSteers({ harness: init.harness, conversationId, taskId, submissionIds, signal }),
    },
  })

  const conversations = late.conversations.bind(
    new ConversationService({
      harness: init.harness,
      storage: init.database.storage,
      store,
      tracker,
      events,
      profiles: profilesSvc,
      artifactsSvc,
      stash: stashService,
      toolDeps: { defaultCwd: init.cwd, loadSkillForConversation: toolDeps.loadSkillForConversation },
      evictConversationBase: (id) => envFabric.evictConversation(id),
      onConversationDeleted: (id) => {
        hookBridge.clearPromptPrefix(id)
        late.agentSpawn.get().deleteConversationSessions(id)
      },
      initializeFork(input) {
        for (const { impl, pluginId } of runtime.plugins.consumeCapability<ForkInitializerCapability>(FORK_INITIALIZER_CAPABILITY_ID)) {
          const result: unknown = impl.initializeFork(input)
          if (result !== undefined) {
            if (result instanceof Promise) void result.catch(() => {})
            throw new HelmxError('invalid_fork_initializer', `Fork initializer from ${pluginId} must return synchronously without a value`, 500)
          }
        }
      },
      onForkPromptPrefix: (targetId, sourceId) => hookBridge.freezePromptPrefixFrom(targetId, sourceId),
      onConversationContextCleared: (id) => hookBridge.clearPromptPrefix(id),
      managedConversations: ownership.managedConversations,
      cancelAsksByConversation: async (id) => { await asks.cancelByConversation(id) },
      cancelPendingAsksForRewrite: (id) => asks.cancelByConversation(id, 'superseded'),
      withAskAdmission: (id, operation) => asks.withInputAdmission(id, operation),
      listPendingAskIds: (id) => asks.listPendingIds(id),
      supersedePendingAsks: async (id) => {
        for (const askId of asks.listPendingIds(id)) {
          try { await asks.cancelAsk(askId, 'superseded') }
          catch (err) {
            if (!(err instanceof HelmxError && (err.code === 'ask_already_settled' || err.code === 'not_found'))) throw err
          }
        }
      },
      markOwnership: (id, owner) => ownership.markOwnership(id, owner),
      ownershipOf: (id) => ownership.getOwnership(id),
      guardInputScopes: (id, meta) => runtime.plugins.guardInputScopes(id, meta),
      runInputHook: (payload) => hookBridge.runHookChain('input', payload),
      isClosed: () => runtime.isClosing,
      isStarted: () => runtime.started,
      assertWritable,
      envFabric,
      isModelDisabled: (p, m) => models.isModelDisabled(p, m),
      defaultModel: () => models.defaultModel,
      defaultThinkingLevel: () => models.defaultThinkingLevel,
      modelThinkingLevelOf: (ref) => models.modelThinkingLevelOf(ref),
      models: () => models.models,
      parseModelRefOrThrow: (ref) => models.parseModelRefOrThrow(ref),
      resolveModelRef: (ref) => models.resolveModelRef(ref),
      statelessCompletionErrorCodeOf: (p) => models.statelessCompletionErrorCodeOf(p),
      assertModelEnabled: (p, m) => models.assertModelEnabled(p, m),
      trustedPlatformOf: trustedPlatformFromEnvFabric(envFabric),
      resolveForkCwd: (input) => {
        for (const entry of runtime.plugins.consumeCapability<ForkCwdResolverCapability>(FORK_CWD_RESOLVER_CAPABILITY_ID)) {
          try {
            const resolved = entry.impl.resolveForkCwd(input)
            if (typeof resolved !== 'string') continue
            const trimmed = resolved.trim()
            if (!trimmed) continue
            if (!isAbsoluteAgentPath(trimmed)) {
              init.emitDiagnostic({
                level: 'warn',
                source: `plugin:${entry.pluginId}`,
                message: `resolveForkCwd returned non-absolute path (${redact(trimmed)}); ignoring`,
                conversationId: input.sourceConversationId,
              })
              continue
            }
            return trimmed
          } catch (err) {
            init.emitDiagnostic({
              level: 'warn',
              source: `plugin:${entry.pluginId}`,
              message: `resolveForkCwd failed: ${err instanceof Error ? err.message : String(err)}`,
              error: err,
              conversationId: input.sourceConversationId,
            })
          }
        }
        return undefined
      },
      resolvePluginContextResolver: (provider) =>
        runtime.plugins?.consumeCapability<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID).find((e) => e.pluginId === provider)?.impl,
    }),
  )

  const agentSpawn = late.agentSpawn.bind(
    new RuntimeAgentSpawn({
      store,
      toolDeps,
      harness: init.harness,
      registry: init.registry,
      tracker,
      conversations,
      events,
      envFabric,
      models,
      hookBridge,
      stashService,
      assertWritable,
      updateConversation: (id, patch) => conversations.updateConversation(id, patch),
    }),
  )

  const triggers = new RuntimeTriggerDispatcher({
    store,
    assertWritable,
    redact,
    getConversation: (id) => conversations.getConversation(id),
    getConversationOwnership: (id) => ownership.getOwnership(id),
    createConversation: (cInit) => conversations.createConversation(cInit),
    submitInput: (id, text, opts) => conversations.submitInput(id, text, opts),
  })

  const toolRegistry = new RuntimeToolRegistry({
    registry: init.registry,
    toolDeps,
    getPluginHost: () => runtime.plugins,
    isArtifactAuthorized: (convId, artifactConvId) => conversations.isArtifactReadable(convId, artifactConvId),
    redact,
    getConversation: (id) => conversations.getConversation(id),
    asks,
  })

  const assetReloader = new AssetReloader({
    dataDir: init.dataDir,
    externalModels: init.externalModels !== undefined,
    reloadModels: () => models.reloadModels(),
    invalidateProfiles: () => profilesSvc.invalidateCache(),
    reloadPluginConfig: async () => {
      await configSvc.invalidateCache()
      await pluginConfig.load()
      await uiPreferences.load({ emitOnChange: true })
    },
    notifyError: (title, error) => {
      events.publish('notification', { level: 'error', title, body: error instanceof Error ? error.message : String(error) })
    },
  })

  return {
    profilesSvc, templatesSvc, nodeCredentials, skillsSvc, scopedSkillsSvc, configSvc,
    providersSvc, providerKeysSvc, pluginSecrets, accounts, modelSource, processTokens,
    pluginConfig, uiPreferences, artifactsSvc, models, envFabric, nodeControl,
    disposeEnvFabric: () => fabric.dispose(),
    toolDeps, nodes, ownership, agentSpawn, events, sessionDocStreams,
    sessionDocLifecycleRelease, asks, tracker, conversations, hookBridge,
    triggers, toolRegistry, assetReloader,
  }
}
