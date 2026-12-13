/**
 * RuntimeServices: service dependency assembly factory for `KernelRuntime` (extracted from `KernelRuntime`).
 *
 * Responsibilities:
 * - Centrally instantiate and wire internal kernel sub-services;
 * - Resolve mutual dependencies and closure wiring (`toolDeps`, `tracker`, `conversations`, `hookBridge`, etc.);
 * - Maintain clear unidirectional ownership and lifecycles instead of piling 300+ lines of wiring in `KernelRuntime`'s constructor.
 *
 * Assembly runs in explicit phases (no DI container):
 *   1. leaf services — no dependency on the kernel's cyclic core;
 *   2. cyclic core — every forward reference (a closure that reads a service constructed later) goes through a
 *      named `LateBound` cell in `late` (bind-once, fail-loud); the edge table sits next to the cells;
 *   3. consumers — constructed after the core is fully bound, so they take direct references only.
 * No callback wired here runs before `assembleRuntimeServices` returns: constructors only store their deps, and
 * every entry point (`initialize()`, SSE snapshots, tools, hooks, node auth) starts afterwards, so cell reads
 * always find a binding.
 */

import { join } from 'node:path'
import type { Provider } from '@earendil-works/pi-ai'
import type {
  ConversationInput,
  ConversationSummary,
  ForkCwdResolverCapability,
  ModelsChangedEvent,
  PluginBuildProvider,
  PluginContextResolver,
  PluginManagementProvider,
  TurnSettledPayload,
} from '@helmx/protocol'
import {
  FORK_CWD_RESOLVER_CAPABILITY_ID,
  HELMX_CONTEXT_RESOLVER_CAPABILITY_ID,
  HelmxError,
  isAbsoluteAgentPath,
  isPluginSummaryActive,
} from '@helmx/protocol'
import {
  ArtifactService as SvcArtifactService,
  SecretStash,
} from '../services/index.js'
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
import { ProcessTokenAuthority } from '../shared/process-token-authority.js'
import { JsonConfigFile } from '@helmx/env-io'
import { tokenAuthenticator, type NodeControlPort } from '@helmx/envfabric'
import type { ExecutionTargetPort } from './execution-ports.js'
import { AskService } from './asks.js'
import { ConversationTracker } from './conversations.js'
import { projectDetailEntry } from './entry-projection.js'
import { EventHub, SessionDocEventHub } from './events.js'
import { LateBound } from './late-bound.js'
import { UiPreferencesStore } from './ui-preferences-store.js'
import type { HelmxStore } from './store.js'
import type { HelmxToolDeps } from './tool-deps.js'
import { buildManagedEnv } from './tools.js'
import { HelmxPluginConfigStore } from './plugin-config-store.js'
import { ConversationService } from './conversation-service.js'
import { helmxInputText } from './conversation-detail.js'
import { NodeManager } from './node-manager.js'
import { ModelRegistry } from './model-registry.js'
import { ModelStreamObserver } from './stream-observer.js'
import { HookBridge, prepareToolResultWith } from './hook-bridge.js'
import { consumeQueuedTurnSteers } from './turn-steer.js'
import { RuntimeToolRegistry } from './tool-registry.js'
import { AssetReloader } from './asset-reloader.js'
import { requireConv } from './conversation-require.js'
import { RuntimeTriggerDispatcher } from './runtime-triggers.js'
import { RuntimeAgentSpawn } from './runtime-agent-spawn.js'
import { trustedPlatformFromEnvFabric } from './target-cwd.js'
import { RuntimeOwnershipManager } from './runtime-ownership.js'
import { ScopedSkillService } from './scoped-skills.js'
import { TurnContextAssembler } from './turn-context.js'
import type { RuntimeServicesHost } from './runtime-types.js'
import type { BootstrappedKernelContext, CliBinDirectoryPort, EnvFabricFactory } from './runtime-bootstrap.js'

export interface RuntimeServicesInit extends BootstrappedKernelContext {
  /** Injected Hub platform fact (for tests; defaults to `process.platform`). */
  hubPlatform?: () => string | undefined
  /** EnvFabric factory (`KernelBootOptions.execution` passthrough; called exactly once at assembly). */
  execution: EnvFabricFactory
  /** `helmx` CLI wrapper directory installer (`KernelBootOptions.cliBin` passthrough; Hub injects, called once by `NodeManager.initialize`). */
  cliBin?: CliBinDirectoryPort
  defaultModel?: string
  cwd: string
  hubUrl?: string
  seedKeyCache: Record<string, string>
  autoResume: boolean
  /** Startup node-join grace budget (ms; 0 disables) — see `runtime-bootstrap.ts` KernelBootOptions.nodeJoinGraceMs. */
  nodeJoinGraceMs?: number
  externalModels?: unknown
  /** Initial runtime providers passed through `KernelRuntimeOptions.providers`. */
  providers?: ReadonlyArray<Provider>
  /** Plugin build port (`KernelBootOptions.buildProvider` passthrough; Hub injects default implementation). */
  buildProvider?: PluginBuildProvider
  /** External plugin management provider (`KernelBootOptions.pluginManagementProvider` passthrough; Hub injects default). */
  pluginManagementProvider?: PluginManagementProvider
  nodeUpgradeTimeoutMs: number
}

export interface AssembledRuntimeServices {
  /**
   * Platform capabilities from the injected factory, split by consumer (never constructed here, never exposed
   * as a lookup surface): `profilesSvc` reaches the session runtime as a `ProfileReader` and the kernel-hosted
   * HTTP/action adapters as a catalog; `skillsSvc` reaches `ScopedSkillService` as a `SkillReader` and the
   * core/plugin managed-skill bootstrap plus `/api/skills*` as a `SkillStorePort`; `modelSource` feeds the model
   * catalog; `pluginSecrets` feeds only the plugin host config/secret ports; `providersSvc`/`providerKeysSvc` back
   * `/api/providers*` and `/api/credentials*`.
   */
  profilesSvc: ProfileCatalogPort
  templatesSvc: TemplateStorePort
  skillsSvc: SkillStorePort
  scopedSkillsSvc: ScopedSkillService
  /** `<dataDir>/config.json` store (`@helmx/env-io` mechanism bound at assembly); kernel consumers see only the port. */
  configSvc: ConfigStorePort
  providersSvc: ProviderCatalogPort
  providerKeysSvc: ProviderKeyStore
  pluginSecrets: PluginSecretStore
  /** Platform single-user account policy (`auth.*` routes + HTTP bearer gate; persisted account tokens only). */
  accounts: AccountPort
  modelSource: ModelSource
  /** Platform node join-token credentials (digest table + fail-closed authenticator source) for the node control plane. */
  nodeCredentials: NodeCredentialPort
  /** Kernel-owned in-process token authority (managed process tokens; never aggregated into the account port). */
  processTokens: ProcessTokenAuthority
  pluginConfig: HelmxPluginConfigStore
  uiPreferences: UiPreferencesStore
  artifactsSvc: SvcArtifactService
  models: ModelRegistry
  /** Narrow runtime execution port (`EnvFabric.execution`); the connection registry never leaves the fabric. */
  envFabric: ExecutionTargetPort
  /** Node control port (`EnvFabric.control`) for the node control plane and the Hub HTTP node gateways. */
  nodeControl: NodeControlPort
  /** Release the fabric (registry close + backend cleanup); owned by the assembler, awaited at teardown. */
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
  // ---- Phase 1: leaf services (no dependency on the cyclic core) ----
  // Node authentication is fail-closed by construction: an unbound credential port is a composition error reported
  // before anything else is assembled (never a local token table or an accept-all stub).
  const nodeCredentials: NodeCredentialPort = init.platform.nodeCredentials
  if (typeof nodeCredentials?.digestOf !== 'function') {
    throw new HelmxError(
      'platform_unavailable',
      'KernelRuntime requires a platform node credential port (PlatformServices.nodeCredentials); inject the default implementation from @helmx/platform (createPlatform)',
      501,
    )
  }
  // The `config.json` file mechanism (lock, atomic write, write generations) is `@helmx/env-io`'s; the kernel only
  // decides the file location and hands the narrow `ConfigStorePort` to its consumers (model defaults, plugin
  // config mirror, plugin management context, asset reloader).
  const configSvc: ConfigStorePort = new JsonConfigFile(join(init.dataDir, 'config.json'))
  // Kernel-owned process token authority: issued tokens gate the kernel's own child processes; the HTTP bearer
  // gate verifies them itself and never routes them through the platform account port.
  const processTokens = new ProcessTokenAuthority(init.dataDir)
  // Platform capabilities come exclusively from the injected factory; the kernel consumes them through
  // narrow ports and never instantiates a platform service. The skill store already scans the resolved
  // machine-level shared roots (`init.externalSkillRoots`, the same list KitSync resolves against).
  const profilesSvc: ProfileCatalogPort = init.platform.profiles
  const templatesSvc: TemplateStorePort = init.platform.templates
  const skillsSvc: SkillStorePort = init.platform.skills
  const providersSvc: ProviderCatalogPort = init.platform.gateways
  const providerKeysSvc: ProviderKeyStore = init.platform.providerKeys
  const pluginSecrets: PluginSecretStore = init.platform.pluginSecrets
  const accounts: AccountPort = init.platform.accounts
  const modelSource: ModelSource = init.platform.modelSource
  // `config.json` is shared: the account policy owns the `auth` key while the kernel's writers own the plugin
  // config mirror / model defaults, and the asset reloader reports external edits through the same mechanism.
  // Every write or invalidation advances the mechanism's process-wide write generation, which is what the
  // account snapshot validates against — no per-runtime listener is needed (nothing to leak or release).
  const pluginConfig = new HelmxPluginConfigStore({ config: configSvc, secrets: pluginSecrets })

  const artifactRepo = {
    get: (id: string) => options.store.getArtifact(id),
    list: (cId: number) => options.store.listArtifacts(cId),
    put: (meta: never) => { options.store.putArtifact(meta) },
    deleteByConversation: (cId: number) => { options.store.deleteArtifactsByConversation(cId) },
  }
  const artifactsSvc = new SvcArtifactService(init.dataDir, artifactRepo, options.stashService, {
    assertWritable: options.assertWritable,
  })
  options.store.ftsRedact = (t) => options.stashService.redact(t)

  const sessionDocStreams = new SessionDocEventHub()
  sessionDocStreams.redact = (t) => options.stashService.redact(t)

  // ---- Phase 2: cyclic core ----
  // Forward-reference edges (reader -> cell). Each closure below runs only after assembly completes, so the
  // fail-loud read never trips in practice; it exists to make an ordering mistake explicit instead of masking it.
  //   events.snapshot                     -> conversations, asks, tracker, nodes
  //   models.alignAllConversations        -> conversations
  //   envFabric.authenticate -> platform nodeCredentials (direct) ; envFabric.cliBinDir -> nodes ; envFabric.envOptions -> toolDeps
  //   toolDeps.cliBinDir                  -> nodes
  //   ownership / scopedSkillsSvc         -> conversations
  //   tracker (model override, upsert)    -> conversations
  //   streamObserver (model start flush)  -> tracker
  //   hookBridge (run-end model reset)    -> conversations
  //   conversations.onConversationDeleted -> agentSpawn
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
    initialSeq: options.store.eventSeqNow,
    // SSE snapshots are served only once a client connects (after `KernelRuntime` finished assembling), so every
    // core cell read here is bound.
    snapshot: () => ({
      seq: options.store.eventSeqNow,
      conversations: late.conversations.get().listConversations(),
      pendingAsks: late.asks.get().listAsks('pending'),
      plugins: runtime.plugins ? runtime.plugins.list() : [],
      ui: runtime.plugins ? runtime.plugins.listUi() : [],
      pluginDocs: runtime.plugins?.listPublicDocs() ?? [],
      conversationLives: late.tracker.get().listLiveViews(),
      nodes: late.nodes.get().listNodesSync(),
      uiPreferences: late.uiPreferences.get().getSnapshot(),
    }),
    persistSeq: (seq) => options.store.setEventSeq(seq),
    emitDiagnostic: init.emitDiagnostic,
  })
  const uiPreferences = late.uiPreferences.bind(
    new UiPreferencesStore({
      config: configSvc,
      assertWritable: options.assertWritable,
      events,
    }),
  )
  events.redactFn = (t) => options.stashService.redact(t)
  // Platform services publish `profile.changed` / `templates.changed` through the global EventHub after
  // successful save/delete (HTTP/CLI writes and plugin bootstraps) so connected Web clients refresh catalogs,
  // and reject writes through the kernel's writability guard (fatal storage fault / closing); plaintext secrets
  // they mint (node join tokens) join the kernel's global outbound redaction.
  init.bindPlatformHost(
    (type, payload) => events.publish(type, payload),
    options.assertWritable,
    (secret) => options.stashService.addRedaction(secret),
  )

  let pluginPrefixEpoch = 0
  const sessionDocLifecycleRelease = events.subscribe((frame) => {
    const event = frame.event
    if (event.type === 'plugin.changed') {
      pluginPrefixEpoch += 1
      if ('plugin' in event && !isPluginSummaryActive(event.plugin)) {
        sessionDocStreams.closeForPlugin(event.plugin.id)
      }
    } else if (event.type === 'profile.changed') {
      pluginPrefixEpoch += 1
    } else if (event.type === 'conversation.deleted' && 'conversationId' in event) {
      sessionDocStreams.closeForConversation(event.conversationId)
    } else if (event.type === 'models.changed' && 'payload' in event) {
      // Model windows may change after catalog refresh or rebuild (unknown -> known / value updated / provider gone):
      // force-recompute cached context usage on already-observed conversations. `models.changed` is published only
      // after `initialize()` (tier coordinator binding, catalog reloads), never during assembly, so the tracker
      // cell is bound here; subscribing before `ModelRegistry` exists guarantees no publisher can precede us.
      const providers = (event as ModelsChangedEvent).payload.providers
      late.tracker.get().onModelsChanged(Array.isArray(providers) ? providers : [])
    }
  })

  // ---- Model Registry ----
  const models = new ModelRegistry(
    {
      modelSource,
      defaultsStore: configSvc,
      stash: options.stashService,
      modelsStore: init.modelsStore,
      setModels: init.setModels,
      externalModels: init.externalModels !== undefined,
      events,
      pluginHost: () => runtime.plugins,
      alignAllConversations: () => late.conversations.get().alignAllConversations(),
      isClosed: () => runtime.isClosing,
      assertWritable: options.assertWritable,
      emitDiagnostic: init.emitDiagnostic,
    },
    init.modelsInstance,
    { model: init.defaultModel },
  )
  Object.assign(models.apiKeyCache, init.seedKeyCache)

  // ---- Cross-platform node substrate (EnvFabric via the injected factory) ----
  // Exactly one fabric per kernel, created by the Hub-injected factory with kernel-owned ports: node token
  // authentication reads the platform node credential port's digest table (fail-closed: an unknown nodeId never
  // authenticates), managed env options are composed from the kernel's tool deps / SecretStash, and the CLI
  // wrapper dir comes from the node control plane. The kernel keeps only the `execution` / `control` ports; the
  // Hub HTTP listener attaches its node gateways to the same `control` port, so authentication, tunnels and
  // upgrade waiters share one registry.
  const fabric = init.execution({
    hubPlatform: () => init.hubPlatform?.(),
    authenticate: tokenAuthenticator((nodeId) => nodeCredentials.digestOf(nodeId)),
    cliBinDir: () => late.nodes.get().cliBinDir,
    envOptions: ({ conversationId, cwd, nodeId }) =>
      buildManagedEnv(late.toolDeps.get(), cwd, conversationId, nodeId),
  })
  const envFabric = fabric.execution
  const nodeControl = fabric.control

  const scopedSkillsSvc = new ScopedSkillService({
    skills: skillsSvc,
    profiles: profilesSvc,
    getConversation: (id) => late.conversations.get().getConversation(id),
    executionEnv: (nodeId, cwd) => envFabric.envFor(nodeId, cwd),
    redact: (t) => options.stashService.redact(t),
    isNodeOnline: (nodeId) => envFabric.isOnline(nodeId),
    listPlugins: () => runtime.listPluginsSnapshot(),
  })

  // ---- Tool dependency bundle ----
  const toolDeps = late.toolDeps.bind({
    dataDir: init.dataDir,
    defaultCwd: init.cwd,
    get hubUrl(): string { return runtime.hubUrl },
    redact: (t) => options.stashService.redact(t),
    createStreamingRedactor: () => options.stashService.createStreamingRedactor(),
    processToken: (scope) =>
      scope !== undefined && runtime.processTokenForScope !== undefined
        ? runtime.processTokenForScope(scope)
        : runtime.processToken,
    artifacts: artifactsSvc,
    envFabric,
    nodeIdOf: (id) => options.store.getConv(id)?.nodeId ?? 'local',
    restrictToCwdOf: async (id) => {
      const meta = options.store.getConv(id)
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
    loadSkillForConversation: (conversationId, input) =>
      scopedSkillsSvc.loadSkillForConversation(conversationId, input),
  })

  const turnContextAssembler = new TurnContextAssembler({
    profiles: profilesSvc,
    scopedSkills: scopedSkillsSvc,
    executionEnv: (nodeId, cwd) => envFabric.envFor(nodeId, cwd),
    isNodeOnline: (nodeId) => envFabric.isOnline(nodeId),
    redact: (t) => options.stashService.redact(t),
    notifyWarning: ({ title, body }) => {
      events.publish('notification', { level: 'warning', title, body })
    },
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
      convOf: (id) => requireConv(options.store, id),
      assertWritable: options.assertWritable,
    }),
  )

  // ---- Conversation ownership management ----
  const ownership = new RuntimeOwnershipManager({
    store: options.store,
    events,
    assertWritable: options.assertWritable,
    isDeleting: (id) => late.conversations.get().deletingModeOf(id),
    conversations: {
      summaryWithOwnership: (id) => late.conversations.get().summaryWithOwnership(id),
    },
  })

  // ---- raw model stream observer ----
  const streamObserver = new ModelStreamObserver({
    emit: (event) => {
      events.dispatchTransientStream(event)
    },
    onGenerationModelStarted: (conversationId) => {
      late.tracker.get().notifyGenerationModelStarted(conversationId)
    },
    onError: (error) => {
      init.emitDiagnostic({
        level: 'warn',
        source: 'stream_observer',
        message: 'Failed while dispatching transient conversation.stream event',
        error,
      })
    },
  })
  init.setStreamObserver(streamObserver)

  // ---- Conversation tracking ----
  const tracker = late.tracker.bind(
    new ConversationTracker({
      harness: init.harness,
      store: options.store,
      redactError: (text) => options.stashService.redact(text),
      // Turn unread-count policy: background spawned sub-conversations (helmx/bot-owned with a parent chain) are not marked unread.
      ownershipOf: (id) => ownership.getOwnership(id),
      // Context usage: window resolved from live `Models` registry (never fabricated when unknown).
      models: () => models.models,
      isClosed: () => runtime.isClosing,
      hasRuntimeModelOverride: (id) => late.conversations.get().hasRuntimeModelOverride(id),
      effectiveModelRefOf: (id) => late.conversations.get().effectiveModelRefOf(id),
      forkSourceOf: (id) => late.conversations.get().forkSourceOf(id),
      activeGenerationOf: (id) => streamObserver.activeGenerationOf(id),
      onStopObserving: (id) => streamObserver.clearConversation(id),
      events: {
        onSummaryChanged: (summary) => {
          if (options.store.getConv(summary.id) === undefined || options.store.isDeleted(summary.id)) return
          events.publish('conversation.upsert', late.conversations.get().withOwnership(summary))
        },
        onInputCommitted: () => {},
        onAssistantText: (conversationId, entryId, text) => {
          tracker.recordAssistantText(conversationId, entryId, text)
          options.store.indexFts(conversationId, entryId, options.store.getConv(conversationId)?.title ?? '', text)
        },
        onEntryCommitted: (conversationId, entry) => {
          if (entry.kind === 'helmx.input') {
            const entryId = Number(entry.id)
            if (Number.isSafeInteger(entryId) && entryId > 0) {
              const safeText = options.stashService.redact(helmxInputText(entry))
              if (safeText !== '') {
                options.store.indexFts(
                  conversationId,
                  entryId,
                  options.store.getConv(conversationId)?.title ?? '',
                  safeText,
                )
              }
            }
          }
          const projected = projectDetailEntry(entry)
          if (projected === undefined) {
            events.dispatchInternalOnly('conversation.entry', { conversationId, entry })
            return
          }
          if (projected === entry) {
            events.publish('conversation.entry', { conversationId, entry })
            return
          }
          events.publish(
            'conversation.entry',
            { conversationId, entry: projected },
            { internalPayload: { conversationId, entry } },
          )
        },
        onLiveChanged: (live) => {
          events.publishTransientLive(live)
        },
        onNotification: (payload) => {
          events.publish('notification', payload)
        },
        onTurnSettled: (payload, consumed) => {
          const run = options.dispatchTurnSettled(payload, consumed)
          options.onSettleInflight(run)
          return run
        },
      },
    }),
  )

  // ---- Async approval service ----
  const asks = late.asks.bind(
    new AskService({
      store: options.store,
      validateConversation: (id) => options.store.getConv(id) !== undefined,
      assertWritable: options.assertWritable,
      redact: (t) => options.stashService.redact(t),
      onEvent: (type, payload) => events.publish(type, payload),
      onConvPendingChanged: (id) => {
        tracker.setPendingAskCount(id, asks.pendingCount(id))
      },
    }),
  )

  // ---- hook bridge ----
  const hookBridge = new HookBridge({
    registry: init.registry,
    pluginHost: () => runtime.plugins,
    prepareToolResult: (conversationId, result, guardOptions) =>
      prepareToolResultWith(artifactsSvc, (t) => options.stashService.redact(t), conversationId, result, guardOptions),
    safeSummary: (id) => options.safeSummary(id),
    currentRunInputs: (id) => tracker.currentRunInputs(id),
    redact: (t) => options.stashService.redact(t),
    artifacts: artifactsSvc,
    shouldResetRuntimeModelOnRunEnd: (id) => late.conversations.get().hasAutoResetRuntimeModel(id),
    onAfterRunBoundary: (id) => late.conversations.get().resetRuntimeModelOnRunEnd(id),
    onBeforeModelRequest: ({ signal, conversationId, taskId }) => {
      streamObserver.registerRequest(signal, {
        conversationId,
        taskId,
        attempt: tracker.generationAttemptOf(conversationId),
      })
    },
    generationAttemptOf: (id) => tracker.generationAttemptOf(id),
    onTurnContext: (event) => {
      try {
        events.dispatchTransientTurnContext(event)
      } catch (error) {
        init.emitDiagnostic({
          level: 'warn',
          source: 'hook_bridge.turn_context',
          message: 'Failed while dispatching transient conversation.turn_context event',
          error,
          conversationId: event.conversationId,
        })
      }
    },
    turnContext: turnContextAssembler,
    prefixEpoch: () => pluginPrefixEpoch,
    onHookDiagnostic: ({ source, message, error }) => {
      init.emitDiagnostic({ level: 'warn', source, message, error })
    },
    steerRelay: {
      onSteerAvailable: (conversationId, listener) => tracker.onSteerAvailable(conversationId, listener),
      peekQueuedSteers: (conversationId) => tracker.peekQueuedSteers(conversationId),
      consumeQueuedSteers: ({ conversationId, taskId, submissionIds, signal }) =>
        consumeQueuedTurnSteers({
          harness: init.harness,
          conversationId,
          taskId,
          submissionIds,
          signal,
        }),
    },
  })

  // ---- conversation service ----
  const conversations = late.conversations.bind(
    new ConversationService({
      harness: init.harness,
      storage: init.database.storage,
      store: options.store,
      tracker,
      events,
      profiles: profilesSvc,
      artifactsSvc,
      stash: options.stashService,
      toolDeps: {
        defaultCwd: init.cwd,
        loadSkillForConversation: toolDeps.loadSkillForConversation,
      },
      evictConversationBase: (id) => envFabric.evictConversation(id),
      onConversationDeleted: (id) => {
        hookBridge.clearPromptPrefix(id)
        late.agentSpawn.get().deleteConversationSessions(id)
      },
      onForkPromptPrefix: (targetId, sourceId) => {
        hookBridge.freezePromptPrefixFrom(targetId, sourceId)
      },
      onConversationContextCleared: (id) => {
        hookBridge.clearPromptPrefix(id)
      },
      managedConversations: ownership.managedConversations,
      cancelAsksByConversation: async (id) => {
        await asks.cancelByConversation(id)
      },
      cancelPendingAsksForRewrite: async (id) => {
        const pendingAsks = asks.listPendingByConversation(id)
        await Promise.all(pendingAsks.map((ask) => asks.cancelAsk(ask.id, 'superseded')))
      },
      listPendingAskIds: (id) => asks.listPendingByConversation(id).map((ask) => ask.id),
      supersedePendingAsks: async (id) => {
        const pendingAsks = asks.listPendingByConversation(id)
        for (const ask of pendingAsks) {
          try {
            await asks.cancelAsk(ask.id, 'superseded')
          } catch (err) {
            if (err instanceof HelmxError && (err.code === 'ask_already_settled' || err.code === 'not_found')) {
              continue
            }
            throw err
          }
        }
      },
      markOwnership: (id, owner) => ownership.markOwnership(id, owner),
      ownershipOf: (id) => ownership.getOwnership(id),
      runInputHook: (payload) => hookBridge.runHookChain('input', payload),
      isClosed: () => runtime.isClosing,
      isStarted: () => runtime.started,
      assertWritable: options.assertWritable,
      envFabric,
      isModelDisabled: (provider, modelId) => models.isModelDisabled(provider, modelId),
      defaultModel: () => models.defaultModel,
      defaultThinkingLevel: () => models.defaultThinkingLevel,
      modelThinkingLevelOf: (ref) => models.modelThinkingLevelOf(ref),
      models: () => models.models,
      parseModelRefOrThrow: (ref) => models.parseModelRefOrThrow(ref),
      resolveModelRef: (ref) => models.resolveModelRef(ref),
      statelessCompletionErrorCodeOf: (providerId) => models.statelessCompletionErrorCodeOf(providerId),
      assertModelEnabled: (provider, modelId) => models.assertModelEnabled(provider, modelId),
      trustedPlatformOf: trustedPlatformFromEnvFabric(envFabric),
      resolveForkCwd: (input) => {
        for (const entry of runtime.plugins.consumeCapability<ForkCwdResolverCapability>(FORK_CWD_RESOLVER_CAPABILITY_ID)) {
          try {
            const resolved = entry.impl.resolveForkCwd(input)
            if (typeof resolved !== 'string') continue
            const trimmed = resolved.trim()
            if (trimmed === '') continue
            if (!isAbsoluteAgentPath(trimmed)) {
              init.emitDiagnostic({
                level: 'warn',
                source: `plugin:${entry.pluginId}`,
                message: `resolveForkCwd returned non-absolute path (${options.stashService.redact(trimmed)}); ignoring`,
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
      resolvePluginContextResolver: (provider) => {
        if (!runtime.plugins) return undefined
        const providers = runtime.plugins.consumeCapability<PluginContextResolver>(
          HELMX_CONTEXT_RESOLVER_CAPABILITY_ID,
        )
        return providers.find((entry) => entry.pluginId === provider)?.impl
      },
    }),
  )

  // ---- Native subagent spawning (last core node: closes the conversations -> agentSpawn cycle) ----
  const agentSpawn = late.agentSpawn.bind(
    new RuntimeAgentSpawn({
      store: options.store,
      toolDeps,
      harness: init.harness,
      registry: init.registry,
      tracker,
      conversations,
      events,
      envFabric,
      models,
      hookBridge,
      stashService: options.stashService,
      assertWritable: options.assertWritable,
      updateConversation: (id, patch) => conversations.updateConversation(id, patch),
    }),
  )

  // ---- Phase 3: consumers (core fully bound; direct references only) ----
  // ---- Trigger dispatch ----
  const triggers = new RuntimeTriggerDispatcher({
    store: options.store,
    assertWritable: options.assertWritable,
    redact: (t) => options.stashService.redact(t),
    getConversation: (id) => conversations.getConversation(id),
    getConversationOwnership: (id) => ownership.getOwnership(id),
    createConversation: (cInit) => conversations.createConversation(cInit),
    submitInput: (id, text, opts) => conversations.submitInput(id, text, opts),
  })

  // ---- Tool installation ----
  const toolRegistry = new RuntimeToolRegistry({
    registry: init.registry,
    toolDeps,
    getPluginHost: () => runtime.plugins,
    isArtifactAuthorized: (convId, artifactConvId) =>
      conversations.isArtifactReadable(convId, artifactConvId),
    redact: (t) => options.stashService.redact(t),
    getConversation: (id) => conversations.getConversation(id),
    asks,
  })

  // ---- Asset hot-reload coordinator ----
  const assetReloader = new AssetReloader({
    dataDir: init.dataDir,
    externalModels: init.externalModels !== undefined,
    reloadModels: () => models.reloadModels(),
    invalidateProfiles: () => profilesSvc.invalidateCache(),
    reloadPluginConfig: async () => {
      // Invalidate in-memory derived snapshots when `config.json` is edited/cleared externally (the advanced
      // write generation also drops the platform account snapshot), then reload the plugin config and UI preferences mirrors.
      await configSvc.invalidateCache()
      await pluginConfig.load()
      await uiPreferences.load({ emitOnChange: true })
    },
    notifyError: (title, error) => {
      events.publish('notification', {
        level: 'error',
        title,
        body: error instanceof Error ? error.message : String(error),
      })
    },
  })

  return {
    profilesSvc,
    templatesSvc,
    nodeCredentials,
    skillsSvc,
    scopedSkillsSvc,
    configSvc,
    providersSvc,
    providerKeysSvc,
    pluginSecrets,
    accounts,
    modelSource,
    processTokens,
    pluginConfig,
    uiPreferences,
    artifactsSvc,
    models,
    envFabric,
    nodeControl,
    disposeEnvFabric: () => fabric.dispose(),
    toolDeps,
    nodes,
    ownership,
    agentSpawn,
    events,
    sessionDocStreams,
    sessionDocLifecycleRelease,
    asks,
    tracker,
    conversations,
    hookBridge,
    triggers,
    toolRegistry,
    assetReloader,
  }
}
