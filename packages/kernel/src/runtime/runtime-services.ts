/**
 * RuntimeServices: phased dependency assembly for `KernelRuntime` (leaf -> cyclic core via `LateBound` -> consumers).
 */
import { replySourceValidator } from './quiet-reading.js'
import { JsonConfigFile } from '@helmx/env-io'
import { tokenAuthenticator } from '@helmx/envfabric'
import {
  conversationActivityBucket, hasUnreadConversationResult, summarizeConversationActivity,
  conversationWorkingSetTargets,
  errorMessageOf,
  FORK_CWD_RESOLVER_CAPABILITY_ID,
  QUIET_REPLY_CAPABILITY_ID,
  redactJsonValue, type QuietReplyCapability, type QuietReplyInputs, type QuietReplySource,
  HELMX_CONTEXT_RESOLVER_CAPABILITY_ID,
  HelmxError,
  isAbsoluteAgentPath,
  isPluginSummaryActive,
  isProfileOwnerActive,
  type ConversationInput,
  type ConversationSummary,
  type ConversationTreeQuery,
  type ForkCwdResolverCapability,
  type ModelsChangedEvent,
  type PublicPluginDoc,
  type PluginContextResolver,
  type TurnSettledPayload,
} from '@helmx/protocol'
import { join } from 'node:path'
import type { ConfigStorePort } from '../platform-ports.js'
import { ArtifactService as SvcArtifactService, SecretStash } from '../services/index.js'
import { nodeResource } from '../shared/node-resource.js'
import { ProcessTokenAuthority } from '../shared/process-token-authority.js'
import { AskService } from './asks.js'
import { AssetReloader } from './asset-reloader.js'
import { helmxInputText } from './conversation-detail.js'
import { requireConv } from './conversation-require.js'
import { ConversationService } from './conversation-service.js'
import { conversationVisibility } from './conversation-visibility.js'
import { guardConversationAccess } from './conversation-service/resource-access.js'
import {
  ConversationTreeQueryCache, conversationTreeBackground, conversationTreeDirectories, indexConversationTreeQuery,
  prepareConversationTreeQuery, readConversationTreeQuery,
} from './conversation-tree-query.js'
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
import type { BootstrappedKernelContext, KernelBootOptions } from './runtime-bootstrap.js'
import { RuntimeOwnershipManager } from './runtime-ownership.js'
import { RuntimeTriggerDispatcher } from './runtime-triggers.js'
import type { RuntimeServicesHost } from './runtime-types.js'
import { ScopedSkillService } from './scoped-skills.js'
import { ModelStreamObserver } from './stream-observer.js'
import { trustedPlatformFromEnvFabric } from './target-cwd.js'
import type { HelmxToolDeps } from './tool-deps.js'
import { RuntimeToolRegistry } from './tool-registry.js'
import { buildManagedEnv } from './tools.js'
import { TurnContextAssembler } from './turn-context.js'
import { consumeQueuedTurnSteers } from './turn-steer.js'
import { UiPreferencesStore } from './ui-preferences-store.js'

export interface RuntimeServicesInit extends BootstrappedKernelContext, Pick<KernelBootOptions,
  'hubPlatform' | 'execution' | 'cliBin' | 'hubUrl' | 'nodeJoinGraceMs' | 'providers' | 'buildProvider' | 'pluginManagementProvider'
> {
  defaultModel?: string
  cwd: string
  autoResume: boolean
  externalModels?: unknown
  nodeUpgradeTimeoutMs: number
}

export type AssembledRuntimeServices = ReturnType<typeof assembleRuntimeServices>

export function assembleRuntimeServices(
  runtime: RuntimeServicesHost,
  init: RuntimeServicesInit,
  options: {
    stashService: SecretStash
    assertWritable: () => void
    dispatchTurnSettled(payload: TurnSettledPayload, consumed: ConversationInput[]): Promise<void>
    onSettleInflight(run: Promise<void>): void
    safeSummary(id: number): ConversationSummary | undefined
  },
) {
  const { store, harness, registry, dataDir, emitDiagnostic } = init
  const { stashService, assertWritable } = options
  const isClosed = () => runtime.isClosing
  const pluginHost = () => runtime.plugins
  const redact = (t: string) => stashService.redact(t)
  const contentProtection = () => runtime.plugins.contentProtection()
  init.setContentProtection(contentProtection)
  const capture = (id: number, text: string, field?: string) => contentProtection()?.capture(id, text, field) ?? text

  const nodeCredentials = init.platform.nodeCredentials
  if (typeof nodeCredentials?.digestOf !== 'function') {
    throw new HelmxError(
      'platform_unavailable',
      'KernelRuntime requires a platform node credential port (PlatformServices.nodeCredentials); inject the default implementation from @helmx/platform (createPlatform)',
      501,
    )
  }
  const configSvc: ConfigStorePort = new JsonConfigFile(join(dataDir, 'config.json'))
  const processTokens = new ProcessTokenAuthority(dataDir)
  const { profiles: profilesSvc, templates: templatesSvc, skills: skillsSvc, gateways: providersSvc, providerKeys: providerKeysSvc, pluginSecrets, accounts, modelSource } = init.platform
  const pluginConfig = new HelmxPluginConfigStore({ config: configSvc, secrets: pluginSecrets })

  const artifactsSvc = new SvcArtifactService(
    dataDir,
    {
      get: (id) => store.getArtifact(id),
      list: (cId) => store.listArtifacts(cId),
      put: (meta) => { store.putArtifact(meta) },
      deleteByConversation: (cId) => { store.deleteArtifactsByConversation(cId) },
    },
    stashService,
    { assertWritable, capture },
  )
  store.ftsRedact = redact
  const captureDocument = (doc: PublicPluginDoc) => runtime.plugins.capturePublicDoc(doc)
  const sessionDocStreams = new SessionDocEventHub(captureDocument)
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
    initialSeq: store.eventSeqNow, captureDocument,
    snapshot: () => {
      const ui = runtime.plugins.listUi()
      const pendingAsks = late.asks.get().listAsks('pending')
      const conversationLives = late.tracker.get().listLiveViews()
      const required = [
        ...pendingAsks.map(ask => ask.conversationId), ...conversationLives.map(live => live.conversationId),
      ]
      return {
        seq: store.eventSeqNow, conversationCoverage: 'sparse', pendingAsks, conversationLives,
        conversations: late.conversations.get().snapshotConversations(required, conversationTreeBackground(runtime.plugins), conversationWorkingSetTargets(ui)),
        plugins: runtime.plugins.list(), ui,
        pluginDocs: runtime.plugins.listPublicDocs(),
        nodes: late.nodes.get().listNodesSync(),
        uiPreferences: late.uiPreferences.get().getSnapshot(),
      }
    },
    persistSeq: (seq) => store.setEventSeq(seq),
    emitDiagnostic,
  })
  const uiPreferences = late.uiPreferences.bind(new UiPreferencesStore({ config: configSvc, assertWritable, events }))
  events.redactFn = redact
  init.bindPlatformHost((type, payload) => events.publish(type, payload), assertWritable, (secret) => stashService.addRedaction(secret))

  let pluginPrefixEpoch = 0
  let conversationActivityRevision = 0
  const archiveQueries = new ConversationTreeQueryCache()
  const activeQueries = new ConversationTreeQueryCache()
  const sessionDocLifecycleRelease = events.subscribe(({ event }) => {
    if (event.type === 'plugin.changed') {
      pluginPrefixEpoch += 1
      if ('plugin' in event && !isPluginSummaryActive(event.plugin)) sessionDocStreams.closeForPlugin(event.plugin.id)
    } else if (event.type === 'profile.changed') {
      pluginPrefixEpoch += 1
    } else if (event.type === 'ask.upsert' || event.type === 'ask.resolved') {
      conversationActivityRevision++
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
      pluginHost,
      resolveTurnConversationId: signal => hookBridge.resolveTurnRequest(signal)?.conversationId,
      alignAllConversations: () => late.conversations.get().alignAllConversations(),
      isClosed,
      assertWritable,
      emitDiagnostic,
    },
    init.modelsInstance,
    { model: init.defaultModel },
  )
  Object.assign(models.apiKeyCache, init.apiKeyCache)

  const fabric = init.execution({
    hubPlatform: () => init.hubPlatform?.(),
    authenticate: tokenAuthenticator((nodeId) => nodeCredentials.digestOf(nodeId)),
    cliBinDir: () => late.nodes.get().cliBinDir,
    envOptions: ({ conversationId, cwd, nodeId }) => buildManagedEnv(late.toolDeps.get(), cwd, conversationId, nodeId),
  })
  const envFabric: ExecutionTargetPort = fabric.execution
  const nodeControl = fabric.control

  const skillEnvironment = {
    profiles: profilesSvc,
    executionEnv: (nodeId: string, cwd: string) => envFabric.envFor(nodeId, cwd),
    isNodeOnline: (nodeId: string) => envFabric.isOnline(nodeId),
    redact,
  }
  const scopedSkillsSvc = new ScopedSkillService({
    ...skillEnvironment,
    skills: skillsSvc,
    getConversation: (id) => late.conversations.get().getConversation(id),
    isNodeRegistered: (nodeId) => late.nodes.get().hasNode(nodeId),
    listPlugins: () => runtime.listPluginsSnapshot(),
  })

  const toolDeps = late.toolDeps.bind({
    dataDir,
    defaultCwd: init.cwd,
    get hubUrl(): string { return runtime.hubUrl },
    redact,
    contentProtection,
    createStreamingRedactor: () => stashService.createStreamingRedactor(),
    processToken: (scope) => (scope !== undefined ? runtime.processTokenForScope(scope) : runtime.processToken),
    artifacts: artifactsSvc,
    envFabric,
    assertNodeAccess: (nodeId, tick, id) => pluginHost().assertResourceAccess([nodeResource(nodeId)], tick, id),
    nodeIdOf: (id) => store.getConv(id)?.nodeId ?? 'local',
    restrictToCwdOf: async (id) => {
      const meta = store.getConv(id)
      if (meta?.profileId === undefined) return false
      try {
        return (await profilesSvc.get(meta.profileId))?.restrictToCwd === true
      } catch (error) {
        throw new HelmxError(
          'profile_read_failed',
          `cannot determine restrictToCwd for profile '${meta.profileId}' of conversation ${id}: ${errorMessageOf(error)}`,
          500,
          { conversationId: id, profileId: meta.profileId },
        )
      }
    },
    get cliBinDir(): string | undefined { return late.nodes.get().cliBinDir },
    loadSkillForConversation: (id, input) => scopedSkillsSvc.loadSkillForConversation(id, input),
  })

  const turnContextAssembler = new TurnContextAssembler({
    ...skillEnvironment,
    scopedSkills: scopedSkillsSvc,
    notifyWarning: ({ title, body }) => { events.publish('notification', { level: 'warning', title, body }) },
  })

  const nodes = late.nodes.bind(
    new NodeManager({
      dataDir,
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

  const ownershipOf = (id: number) => ownership.getOwnership(id)
  const streamObserver = new ModelStreamObserver({
    emit: (event) => events.dispatchTransientStream(event),
    onGenerationModelStarted: (id) => late.tracker.get().notifyGenerationModelStarted(id),
    onError: (error) => emitDiagnostic({ level: 'warn', source: 'stream_observer', message: 'Failed while dispatching transient conversation.stream event', error }),
  })
  init.setStreamObserver(streamObserver)

  const quietProviders = () => pluginHost()?.consumeCapability<QuietReplyCapability>(QUIET_REPLY_CAPABILITY_ID) ?? []
  const replySource = (inputs: QuietReplyInputs): QuietReplySource => {
    const sources = quietProviders().map(({ impl }) => impl.source?.(inputs)).filter(source => source !== undefined)
    const labels = new Set(sources.map(source => source.label))
    const label = [...labels].join(' · ').replace(/\s+/g, ' ').trim().slice(0, 256) || '后台回复'
    const detail = sources.length === 1 && sources[0]?.detail
    return replySourceValidator.parse(redactJsonValue(detail ? { label, detail } : { label }, redact), 'reply source', 'invalid_reply_source', 500)
  }
  const tracker = late.tracker.bind(
    new ConversationTracker({
      harness,
      store,
      redactError: redact,
      ownershipOf,
      models: () => models.models,
      isClosed,
      hasRuntimeModelOverride: (id) => late.conversations.get().hasRuntimeModelOverride(id),
      effectiveModelRefOf: (id) => late.conversations.get().effectiveModelRefOf(id),
      forkSourceOf: (id) => late.conversations.get().forkSourceOf(id),
      activeGenerationOf: (id) => streamObserver.activeGenerationOf(id),
      onCompactionIdle: id => late.conversations.get().dispatchQueuedReports(id),
      onStopObserving: (id) => streamObserver.clearConversation(id),
      onSettleInflight: options.onSettleInflight,
      events: {
        onSummaryChanged: (summary, usageOnly) => {
          if (store.getConv(summary.id) !== undefined && !store.isDeleted(summary.id)) {
            // Metadata and plugin changes already carry their own revisions. Token counts never affect a tree query.
            if (!usageOnly) conversationActivityRevision++
            events.publish('conversation.upsert', late.conversations.get().withOwnership(summary))
          }
        },
        onInputCommitted: () => {},
        onAssistantText: (conversationId, entryId, text) => {
          store.indexFts(conversationId, entryId, store.getConv(conversationId)?.title ?? '', text)
        },
        onEntryCommitted: (conversationId, entry) => {
          if (entry.quiet) return events.dispatchInternalOnly('conversation.entry', { conversationId, entry })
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
      contentProtection,
      assertWritable,
      redact,
      onEvent: (type, payload) => events.publish(type, payload),
      onConvPendingChanged: (id) => tracker.setPendingAskCount(id, asks.pendingCount(id)),
    }),
  )

  const hookBridge = new HookBridge({
    registry,
    pluginHost,
    prepareToolResult: (id, result, guardOptions) =>
      prepareToolResultWith(artifactsSvc, redact, id, result, guardOptions, contentProtection()),
    safeSummary: options.safeSummary,
    isAgentTurn: (model): boolean => models.resolveModelRef(model).executionMode === 'agent_turn',
    currentRunInputs: (id) => tracker.currentRunInputs(id),
    replySource,
    quietReply: (id, hasText) => tracker.resolveQuietReply(id, hasText, inputs => {
      const providers = quietProviders()
      if (hasText && providers.some(({ impl }) => impl.publish?.(id, inputs))) return true
      const replies = providers.map(({ impl }) => impl.resolve(id, inputs))
      const text = replies.filter(line => line?.trim()).join('\n\n')
      return text ? redact(text) : undefined
    }),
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
        emitDiagnostic({ level: 'warn', source: 'hook_bridge.turn_context', message: 'Failed while dispatching transient conversation.turn_context event', error, conversationId: event.conversationId })
      }
    },
    turnContext: turnContextAssembler,
    prefixEpoch: () => pluginPrefixEpoch,
    onHookDiagnostic: ({ source, message, error }) => emitDiagnostic({ level: 'warn', source, message, error }),
    steerRelay: {
      onSteerAvailable: (id, l) => tracker.onSteerAvailable(id, l),
      peekQueuedSteers: (id) => tracker.peekQueuedSteers(id),
      consumeQueuedSteers: ({ conversationId, taskId, submissionIds, signal }) =>
        consumeQueuedTurnSteers({ harness, conversationId, taskId, submissionIds, signal }),
    },
  })

  const conversations = late.conversations.bind(
    new ConversationService({
      harness,
      listUi: () => runtime.plugins.listUi(),
      replySource,
      storage: init.database.storage,
      store,
      tracker,
      events,
      profiles: profilesSvc,
      assertProfileActive({ id, managedByPlugin }, startingOwner) {
        if (managedByPlugin && managedByPlugin !== startingOwner && !isProfileOwnerActive(managedByPlugin, new Set(runtime.plugins.activePluginIds()))) {
          throw new HelmxError('profile_inactive', `Profile '${id}' requires active plugin '${managedByPlugin}'`, 400, { profileId: id, managedByPlugin })
        }
      },
      artifactsSvc,
      stash: stashService,
      contentProtection,
      toolDeps: { defaultCwd: init.cwd, loadSkillForConversation: toolDeps.loadSkillForConversation },
      evictConversationBase: (id) => envFabric.evictConversation(id),
      onConversationDeleted: (id) => {
        hookBridge.clearPromptPrefix(id)
        late.agentSpawn.get().deleteConversationSessions(id)
      },
      initializeConversation: (init, sourceId) => runtime.plugins.initializeConversation(init, sourceId),
      inDefaultGroup: id => runtime.plugins.inDefaultGroup(id),
      onForkPromptPrefix: (targetId, sourceId) => hookBridge.freezePromptPrefixFrom(targetId, sourceId),
      onConversationContextCleared: (id) => hookBridge.clearPromptPrefix(id),
      management: ownership,
      asks,
      supersedePendingAsks: async (id) => {
        for (const askId of asks.listPendingIds(id)) {
          try { await asks.cancelAsk(askId, 'superseded') }
          catch (err) {
            if (!(err instanceof HelmxError && (err.code === 'ask_already_settled' || err.code === 'not_found'))) throw err
          }
        }
      },
      ownershipOf,
      assertResultReady(id, ids) {
        const read = (id: number) => late.conversations.get().getConversation(id)
        const root = read(id)
        const members = ids.map(member => member === id ? root : read(member))
        const background = conversationTreeBackground(pluginHost())
        const active = new Set(members.filter(c => c.contextUsage?.compacting || background(c)).map(c => c.id))
        const facts = summarizeConversationActivity(root, members, member => active.has(member))
        // The ask index is updated before the public flush advances the summary tracker.
        if (ids.some(member => asks.pendingCount(member) > 0) || conversationActivityBucket(facts, hasUnreadConversationResult(root)) !== 'unread_done') {
          throw new HelmxError('conversation_result_not_ready', 'Only a completed conversation result can be marked read', 409, { conversationId: id })
        }
      },
      hasGroupMembership: id => runtime.plugins.hasGroupMembership(id),
      requiresHostTools: id => runtime.plugins.requiresHostTools(id),
      conversationVisibility: requireComplete => conversationVisibility(pluginHost(), init.platform.resourceAccess, requireComplete),
      guardConversationAccess: (id, ticks, generation) => guardConversationAccess(pluginHost(), id, ticks, generation),
      guardInputScopes: (id, meta) => runtime.plugins.guardInputScopes(id, meta),
      runInputHook: (payload) => hookBridge.runHookChain('input', payload),
      isClosed,
      isStarted: () => runtime.started,
      assertWritable,
      envFabric,
      registry: models,
      trustedPlatformOf: trustedPlatformFromEnvFabric(envFabric),
      resolveForkCwd: (input) => {
        for (const entry of runtime.plugins.consumeCapability<ForkCwdResolverCapability>(FORK_CWD_RESOLVER_CAPABILITY_ID)) {
          try {
            const resolved = entry.impl.resolveForkCwd(input)
            if (typeof resolved !== 'string') continue
            const trimmed = resolved.trim()
            if (!trimmed) continue
            if (!isAbsoluteAgentPath(trimmed)) {
              emitDiagnostic({
                level: 'warn',
                source: `plugin:${entry.pluginId}`,
                message: `resolveForkCwd returned non-absolute path (${redact(trimmed)}); ignoring`,
                conversationId: input.sourceConversationId,
              })
              continue
            }
            return trimmed
          } catch (err) {
            emitDiagnostic({
              level: 'warn',
              source: `plugin:${entry.pluginId}`,
              message: `resolveForkCwd failed: ${errorMessageOf(err)}`,
              error: err,
              conversationId: input.sourceConversationId,
            })
          }
        }
        return undefined
      },
      assertWorkspaceRead: (chain, id) => runtime.plugins.assertResourceAccess(chain, 'read', id),
      assertConversationRead: (targetId, id) => runtime.plugins.assertConversationAccess(targetId, 'read', id),
      resolvePluginContextResolver: (provider) =>
        runtime.plugins?.consumeCapability<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID).find((e) => e.pluginId === provider)?.impl,
    }),
  )

  const agentSpawn = late.agentSpawn.bind(
    new RuntimeAgentSpawn({
      store,
      toolDeps,
      harness,
      registry,
      tracker,
      conversations,
      reserveProfileBinding: id => profilesSvc.reserveBinding(id),
      events,
      envFabric,
      models,
      hookBridge,
      withParentInvocation: (id, run, callerPluginId) => pluginHost().withInvocation(
        callerPluginId ? { surface: 'plugin', callerPluginId } : { surface: 'tool' }, id, run),
      stashService,
      assertWritable,
      updateConversation: (id, patch) => conversations.updateConversation(id, patch),
    }),
  )

  const triggers = new RuntimeTriggerDispatcher({
    assertWritable,
    redact,
    submitInput: (id, text, opts) => conversations.submitInput(id, text, opts),
  })

  const toolRegistry = new RuntimeToolRegistry({
    registry,
    toolDeps,
    getPluginHost: pluginHost,
    isArtifactAuthorized: (convId, artifactConvId) => conversations.isArtifactReadable(convId, artifactConvId),
    redact,
    getConversation: (id) => conversations.getConversation(id),
    asks,
  })

  const assetReloader = new AssetReloader({
    dataDir,
    externalModels: init.externalModels !== undefined,
    reloadModels: () => models.reloadModels(),
    invalidateProfiles: () => profilesSvc.invalidateCache(),
    reloadPluginConfig: async () => {
      await configSvc.invalidateCache()
      await pluginConfig.load()
      await uiPreferences.load({ emitOnChange: true })
    },
    notifyError: (title, error) => {
      events.publish('notification', { level: 'error', title, body: errorMessageOf(error) })
    },
  })

  const queryTrees = async (input: ConversationTreeQuery) => {
    const prepared = prepareConversationTreeQuery(input, events.bootId, Date.now())
    const cache = prepared.bucket === 'archived' ? archiveQueries : activeQueries
    const plugins = pluginHost()
    const visibility = conversationVisibility(plugins, init.platform.resourceAccess)
    const revision = () => JSON.stringify([
      visibility.key,
      store.conversationQueryRevision, store.askQueryRevision, conversationActivityRevision, pluginPrefixEpoch, profilesSvc.mutationEpoch,
      plugins.conversationProjectionRevision, stashService.redactionRevision, plugins.activePluginIds(),
    ])
    let index = cache.get(prepared, revision())
    for (let attempt = 0; !index && attempt < 2; attempt++) {
      const epoch = profilesSvc.mutationEpoch
      const profiles = await profilesSvc.list()
      // File watchers also invalidate profile reads without a profile.changed event.
      if (epoch !== profilesSvc.mutationEpoch) continue
      index = cache.get(prepared, revision())
      if (index) break
      const activePlugins = new Set(plugins.activePluginIds())
      visibility.assertCurrent()
      const directories = conversationTreeDirectories(plugins, input.locale ?? 'en', redact)
      const source = conversations.conversationTreeSource(visibility)
      if (!visibility.unrestricted) {
        // Shared directory documents can name groups belonging only to invisible roots.
        for (const directory of directories.directories.values()) {
          const included = new Set()
          for (const root of source.ordered) {
            if (root.parentConversationId === undefined) included.add(directory.byConversation.get(root.id))
          }
          for (const [id, group] of directory.groups) if (!included.has(group)) directory.groups.delete(id)
        }
      }
      const pluginBackground = conversationTreeBackground(plugins)
      const pendingAskConversationIds = new Set(asks.listAsks('pending').map(ask => ask.conversationId))
      index = indexConversationTreeQuery(prepared, {
        conversations: source, profiles, activePlugins, directories,
        pendingAskConversationIds, pluginBackground, redact,
      })
      visibility.assertCurrent()
      cache.set(prepared.digest, index)
    }
    if (!index) throw new HelmxError('conversation_query_catalog_changed', 'The profile or plugin catalog changed during the query', 409)
    // Only card pages materialize summaries. Shared ancestors need one read per page.
    const visited = new Map<number, ConversationSummary | undefined>()
    const read = (id: number) => {
      if (!visited.has(id)) {
        try {
          const summary = conversations.getConversation(id)
          const parent = summary.parentConversationId
          visited.set(id, parent !== undefined && !visibility.canRead(parent) ? { ...summary, parentConversationId: undefined } : summary)
        } catch (error) {
          if (!(error instanceof HelmxError && error.code === 'not_found')) throw error
          visited.set(id, undefined)
        }
      }
      return visited.get(id)
    }
    const result = readConversationTreeQuery(input, prepared, index, { bootId: events.bootId, seq: events.seq, read, redact })
    visibility.assertCurrent()
    const { disclose } = visibility
    if (disclose && result.page) {
      // The index is shared across invocations. Record this page's cards and ancestors, plus IDs
      // projected without loading a summary (including selection-only pages).
      for (const summary of visited.values()) if (summary) disclose(summary.id)
      for (const row of result.page.rows) {
        disclose(row.root.parentConversationId)
        disclose(row.childMatch?.parentConversationId)
        disclose(row.representative.parentConversationId)
        disclose(row.activeSource?.parentConversationId)
        disclose(row.waitingConversationId)
        row.attentionIds?.forEach(disclose)
      }
      for (const selection of result.page.selection ?? []) disclose(selection.rowId)
    }
    return result
  }

  return {
    profilesSvc, templatesSvc, nodeCredentials, skillsSvc, scopedSkillsSvc, configSvc,
    providersSvc, providerKeysSvc, pluginSecrets, accounts, modelSource, processTokens,
    pluginConfig, uiPreferences, artifactsSvc, models, envFabric, nodeControl,
    disposeEnvFabric: () => fabric.dispose(),
    toolDeps, nodes, ownership, agentSpawn, events, sessionDocStreams,
    sessionDocLifecycleRelease, asks, tracker, conversations, queryTrees, hookBridge,
    triggers, toolRegistry, assetReloader,
  }
}
