/**
 * RuntimeServices: phased dependency assembly for `KernelRuntime` (leaf -> cyclic core via `LateBound` -> consumers).
 */
import { JsonConfigFile } from '@helmx/env-io'
import { tokenAuthenticator } from '@helmx/envfabric'
import {
  conversationTrackingCandidates,
  conversationWorkingSetTargets,
  errorMessageOf,
  FORK_CWD_RESOLVER_CAPABILITY_ID,
  FORK_INITIALIZER_CAPABILITY_ID,
  QUIET_REPLY_CAPABILITY_ID,
  type QuietReplyCapability, type QuietReplyInputs,
  HELMX_CONTEXT_RESOLVER_CAPABILITY_ID,
  HelmxError,
  isAbsoluteAgentPath,
  isPluginSummaryActive,
  type ConversationInput,
  type ConversationSummary,
  type ConversationTreeQuery,
  type ForkCwdResolverCapability,
  type ForkInitializerCapability,
  type ModelsChangedEvent,
  type PluginContextResolver,
  type TurnSettledPayload,
} from '@helmx/protocol'
import { join } from 'node:path'
import type { ConfigStorePort } from '../platform-ports.js'
import { ArtifactService as SvcArtifactService, SecretStash } from '../services/index.js'
import { ProcessTokenAuthority } from '../shared/process-token-authority.js'
import { AskService } from './asks.js'
import { AssetReloader } from './asset-reloader.js'
import { helmxInputText } from './conversation-detail.js'
import { requireConv } from './conversation-require.js'
import { ConversationService } from './conversation-service.js'
import {
  ConversationTreeQueryCache, conversationTreeBackground, conversationTreeDirectories, conversationTreeTrackingDocs, indexConversationTreeQuery,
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
    snapshot: () => {
      const ui = runtime.plugins.listUi()
      const pendingAsks = late.asks.get().listAsks('pending')
      const conversationLives = late.tracker.get().listLiveViews()
      const required = [
        ...pendingAsks.map(ask => ask.conversationId), ...conversationLives.map(live => live.conversationId),
        ...conversationTrackingCandidates(conversationTreeTrackingDocs(runtime.plugins)),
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
    } else if (event.type === 'conversation.upsert' || event.type === 'ask.upsert' || event.type === 'ask.resolved') {
      // Token/live frames do not change query membership or activity buckets.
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
  const replySource = (inputs: QuietReplyInputs) => {
    const labels = new Set(quietProviders().map(({ impl }) => impl.source?.(inputs)).filter(label => label?.trim()))
    return redact([...labels].join(' · ')).replace(/\s+/g, ' ').trim().slice(0, 256) || '后台回复'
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
      isContentProtectionProvider: (id) => pluginHost().get(id)?.protectsContent === true,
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
      artifactsSvc,
      stash: stashService,
      contentProtection,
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
      hasGroupMembership: id => runtime.plugins.hasGroupMembership(id),
      requiresHostTools: id => runtime.plugins.requiresHostTools(id),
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

  const queryTrees = async (request: ConversationTreeQuery) => {
    const input: ConversationTreeQuery = request.recentQuiet
      ? { ...request, rootsOnly: true, includeDirectoryMatches: false, includeOptions: false, limit: request.limit ?? 8 }
      : request
    const prepared = prepareConversationTreeQuery(input, events.bootId, Date.now())
    const cache = prepared.bucket === 'archived' ? archiveQueries : activeQueries
    const plugins = pluginHost()
    const revision = () => JSON.stringify([
      store.conversationQueryRevision, conversationActivityRevision, pluginPrefixEpoch, profilesSvc.mutationEpoch,
      plugins.conversationProjectionRevision, stashService.redactionRevision, plugins.activePluginIds(),
    ])
    // The query index stores IDs and sort keys. Loading row metadata here keeps CAS versions fresh.
    const project = (index: ReturnType<typeof indexConversationTreeQuery>) => {
      const visited = new Map<number, ConversationSummary | undefined>()
      const read = (id: number) => {
        if (!visited.has(id)) {
          try { visited.set(id, conversations.getConversation(id)) }
          catch (error) {
            if (!(error instanceof HelmxError && error.code === 'not_found')) throw error
            visited.set(id, undefined)
          }
        }
        return visited.get(id)
      }
      const evidence = { bootId: events.bootId, seq: events.seq, read, redact }
      if (!input.recentQuiet) return readConversationTreeQuery(input, prepared, index, evidence)

      // The regular tree index already applies the public directory and tracking rules.
      // Select the recent page from metadata order before projecting any summaries.
      type Candidate = NonNullable<ReturnType<typeof index.sections.get>>['candidates'][number]
      const candidates = new Map<number, Candidate>()
      for (const key of ['bucket:quiet', 'bucket:resolved']) {
        for (const candidate of index.sections.get(key)?.candidates ?? []) {
          candidates.set(candidate.rootId, candidate)
        }
      }
      const recent: { candidate: Candidate; updatedAt: number; createdAt: number }[] = []
      const limit = input.limit!
      for (const { id, updatedAt, createdAt, pinned } of store.scanConvs('updatedAt')) {
        if (!candidates.size || recent.length === limit && updatedAt < recent.at(-1)!.updatedAt) break
        const candidate = candidates.get(id)
        if (!candidate) continue
        candidates.delete(id)
        if (pinned) continue
        recent.push({ candidate, updatedAt, createdAt })
        recent.sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || b.candidate.rootId - a.candidate.rootId)
        if (recent.length > limit) recent.pop()
      }
      const group = { key: 'bucket:quiet', kind: 'bucket' as const, count: recent.length }
      const sections = new Map(recent.length ? [[group.key, { group, candidates: recent.map(({ candidate }) => candidate) }]] : [])
      return readConversationTreeQuery({ ...input, groupKey: group.key }, prepared, { ...index, sections }, evidence)
    }
    const cached = cache.get(prepared.digest, revision())
    if (cached) return project(cached)

    for (let attempt = 0; attempt < 2; attempt++) {
      const epoch = profilesSvc.mutationEpoch
      const profiles = await profilesSvc.list()
      // File watchers also invalidate profile reads without a profile.changed event.
      if (epoch !== profilesSvc.mutationEpoch) continue
      const current = cache.get(prepared.digest, revision())
      if (current) return project(current)
      const activePlugins = new Set(plugins.activePluginIds())
      const directories = conversationTreeDirectories(plugins, input.locale ?? 'en', redact)
      const trackingDocs = conversationTreeTrackingDocs(plugins)
      const pluginBackground = conversationTreeBackground(plugins)
      const pendingAskConversationIds = new Set(asks.listAsks('pending').map(ask => ask.conversationId))
      const index = indexConversationTreeQuery(prepared, {
        conversations: conversations.listConversations(), profiles, activePlugins, directories, trackingDocs, pendingAskConversationIds, pluginBackground, redact,
      })
      cache.set(prepared.digest, index)
      return project(index)
    }
    throw new HelmxError('conversation_query_catalog_changed', 'The profile or plugin catalog changed during the query', 409)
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
