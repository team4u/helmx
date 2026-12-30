/**
 * Minimal `@helmx/kernel` runtime facade: assembles kernel mechanisms, manages unified
 * lifecycle (`open` / `initialize` / `start` / `close`), and exposes domain sub-facades.
 */
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { JsonValue } from '@earendil-works/chord/json'
import type { Harness, Registry, ToolRegistration } from '@earendil-works/pi-durable'
import { NodeForwardService, type NodeControlPort } from '@helmx/envfabric'
import {
  errorMessageOf,
  HelmxError,
  isPluginSummaryActive,
  parseSkillFrontmatter,
  type ConversationInput,
  type ConversationSummary,
  type HubActivityCounts,
  type MaybePromise,
  type PluginManagementPort,
  type PluginSkillAsset,
  type PluginSummary,
  type ProcessTokenScope,
  type TurnRequestContext,
  type TurnSettledPayload,
} from '@helmx/protocol'
import type {
  AccountPort,
  ProcessTokenHandle,
  ProfileCatalogPort,
  ProviderCatalogPort,
  ProviderKeyStore,
  SkillStorePort,
  TemplateStorePort,
} from '../platform-ports.js'
import { PluginHost } from '../plugins/index.js'
import type { ArtifactService as SvcArtifactService, SecretStash } from '../services/index.js'
import type { ProcessTokenAuthority } from '../shared/process-token-authority.js'
import type { AskService } from './asks.js'
import type { ConversationService } from './conversation-service.js'
import { registerCoreActions } from './core-actions/index.js'
import { bootstrapCoreSkills } from './core-skills/index.js'
import { formatDiagnosticError, type KernelDiagnosticInput } from './diagnostics.js'
import type { EventHub, SessionDocEventHub } from './events.js'
import type { ExecutionTargetPort } from './execution-ports.js'
import type { HubListenInfo } from './hub-access.js'
import type { ModelRegistry } from './model-registry.js'
import { waitForNodesOnline } from './node-join-grace.js'
import type { NodeManager } from './node-manager.js'
import type { HelmxPluginConfigStore } from './plugin-config-store.js'
import type { RuntimeAgentSpawn } from './runtime-agent-spawn.js'
import {
  bootstrapKernelRuntime,
  ensureInitialConversation,
  recoverExistingConversations,
  resolveNodeJoinGraceMs,
  teardownKernelRuntime,
  type KernelBootOptions,
} from './runtime-bootstrap.js'
import {
  createGlobalDocumentStore,
  createPluginHostBackend,
  createPluginKvStore,
  createPluginSessionDocStore,
} from './runtime-host-backend.js'
import type { RuntimeOwnershipManager } from './runtime-ownership.js'
import { assembleRuntimeServices, type AssembledRuntimeServices, type RuntimeServicesInit } from './runtime-services.js'
import type { RuntimeTriggerDispatcher } from './runtime-triggers.js'
import type { ScopedSkillService } from './scoped-skills.js'
import { getSdkConversation } from './sdk-ids.js'
import type { HelmxDatabase } from './sqlite.js'
import { summaryOf, type HelmxStore } from './store.js'
import { invalidPathText, normalizePathForTarget, targetPlatformForNode } from './target-platform.js'
import { clearRegistryToolAbortFallbacks } from './tool-registry.js'

export type KernelRuntimeOptions = KernelBootOptions

export class KernelRuntime {
  readonly dataDir: string
  private readonly database: HelmxDatabase
  private readonly harness: Harness
  readonly registry: Registry<ToolRegistration<object, JsonValue>>
  private readonly store: HelmxStore
  readonly events: EventHub
  readonly sessionDocEvents: SessionDocEventHub
  private readonly stashService: SecretStash
  private readonly hostEventListeners = new Map<string, Set<(payload: unknown) => MaybePromise<void>>>()
  private readonly startedListeners = new Set<() => void>()
  private readonly closeListeners = new Set<() => void>()
  readonly envFabric: ExecutionTargetPort
  readonly nodeControl: NodeControlPort
  readonly nodeForward: NodeForwardService
  private processTokenHandle:
    | { tokenOf(): string | undefined; tokenForScope(scope: ProcessTokenScope): string | undefined; dispose(): void }
    | undefined
  private endpoint?: { url: string; listen?: HubListenInfo }
  private pluginHost: PluginHost | undefined
  private pluginManagementPort: PluginManagementPort | undefined
  #started = false
  private startPromise: Promise<void> | undefined
  private nodeJoinGraceDone = false
  private needsStartupAlignment = true
  private bootAlignModelEpoch = -1
  private bootAlignProfileEpoch = -1
  private pendingTombstoneAborts: number[] = []
  private deferPluginSkillReconcile = false
  private closed = false
  private closePromise: Promise<void> | undefined
  #fatalError: HelmxError | undefined
  private fatalStorageNotified = false
  private settledInflight: Promise<void> = Promise.resolve()
  readonly nodes: NodeManager
  readonly conversations: ConversationService
  readonly queryConversationTrees: AssembledRuntimeServices['queryTrees']
  readonly agentSpawn: RuntimeAgentSpawn
  readonly models: ModelRegistry
  readonly asks: AskService
  readonly triggers: RuntimeTriggerDispatcher
  readonly ownership: RuntimeOwnershipManager
  private readonly svc: AssembledRuntimeServices

  readonly documentStore: ReturnType<typeof createGlobalDocumentStore>
  readonly kvStore: ReturnType<typeof createPluginKvStore>
  readonly sessionDocStore: ReturnType<typeof createPluginSessionDocStore>

  static async open(options: KernelRuntimeOptions, registerPlugins?: (plugins: PluginHost) => Promise<void>): Promise<KernelRuntime> {
    if (options.models !== undefined && options.providers !== undefined) {
      throw new HelmxError('validation_error', 'KernelRuntimeOptions.models and KernelRuntimeOptions.providers are mutually exclusive', 400)
    }
    const boot = await bootstrapKernelRuntime(options)
    let runtime: KernelRuntime | undefined
    try {
      runtime = new KernelRuntime({
        ...boot,
        hubPlatform: options.hubPlatform,
        execution: options.execution,
        cliBin: options.cliBin,
        defaultModel: options.model || process.env['HELMX_MODEL'] || undefined,
        cwd: options.cwd ?? process.cwd(),
        hubUrl: options.hubUrl,
        autoResume: options.autoResume !== false,
        nodeJoinGraceMs: options.nodeJoinGraceMs ?? resolveNodeJoinGraceMs(),
        externalModels: options.models,
        providers: options.providers,
        buildProvider: options.buildProvider,
        pluginManagementProvider: options.pluginManagementProvider,
        nodeUpgradeTimeoutMs: options.nodeUpgradeTimeoutMs ?? 120_000,
      })
      await runtime.initialize(registerPlugins)
      return runtime
    } catch (error) {
      if (runtime !== undefined) await runtime.close().catch(() => {})
      else {
        boot.setFatalStorageHandler(() => {}, () => true)
        await boot.harness.close(BACKGROUND_CONTEXT).catch(() => {})
        await boot.store.close().catch(() => {})
        await boot.database.close().catch(() => {})
        boot.stash.clear()
      }
      throw error
    }
  }

  private constructor(private readonly init: RuntimeServicesInit) {
    this.dataDir = init.dataDir
    this.database = init.database
    this.harness = init.harness
    this.registry = init.registry
    this.store = init.store
    this.stashService = init.stash
    if (init.hubUrl !== undefined) this.setHubUrl(init.hubUrl)
    this.documentStore = createGlobalDocumentStore(this.store)
    this.kvStore = createPluginKvStore(this.store)
    this.sessionDocStore = createPluginSessionDocStore(this.store)

    this.svc = assembleRuntimeServices(this, init, {
      stashService: this.stashService,
      assertWritable: this.assertWritable,
      dispatchTurnSettled: (payload, consumed) => this.dispatchTurnSettled(payload, consumed),
      onSettleInflight: (run) => {
        const absorbed = run.then(
          () => undefined,
          (error) => {
            this.emitDiagnostic({ level: 'error', source: 'runtime.settle', message: 'Turn settlement chain failed (absorbed so shutdown is not blocked)', error })
            return undefined
          },
        )
        this.settledInflight = this.settledInflight.then(() => absorbed)
      },
      safeSummary: (id) => this.safeSummary(id),
    })

    this.models = this.svc.models
    this.envFabric = this.svc.envFabric
    this.nodeControl = this.svc.nodeControl
    this.nodeForward = new NodeForwardService(this.svc.envFabric, undefined, { assertWritable: this.assertWritable })
    this.nodes = this.svc.nodes
    this.events = this.svc.events
    this.sessionDocEvents = this.svc.sessionDocStreams
    this.conversations = this.svc.conversations
    this.queryConversationTrees = this.svc.queryTrees
    this.agentSpawn = this.svc.agentSpawn
    this.asks = this.svc.asks
    this.triggers = this.svc.triggers
    this.ownership = this.svc.ownership

    this.events.setHostDispatcher((event) => this.dispatchInternalEvent(event.type, event))
    this.nodes.bindEvents()

    const managed: ProcessTokenHandle = this.svc.processTokens.createProcessToken()
    this.processTokenHandle = {
      tokenOf: () => managed.token,
      tokenForScope: (scope) => {
        if (this.closed) return undefined
        try { return managed.tokenForScope(scope) } catch { return undefined }
      },
      dispose: () => managed.dispose(),
    }
    this.stashService.addRedaction(managed.token)
    if (process.env['HELMX_TOKEN']) this.stashService.addRedaction(process.env['HELMX_TOKEN'])
    this.svc.tracker.setDiagnosticSink(this.init.onDiagnostic)
    this.init.setCompactionModelResolver(() => ({
      model: this.models.defaultCompactionModel,
      thinkingLevel: this.models.defaultCompactionThinkingLevel,
      resolveModelRef: (ref) => this.models.resolveModelRef(ref),
      modelThinkingLevel: (providerId, modelId) => this.models.modelThinkingLevelOf({ provider: providerId, modelId }),
      isDisabled: (providerId, modelId) => this.models.isModelDisabled(providerId, modelId),
      emitDiagnostic: this.init.emitDiagnostic,
    }))
    this.init.setCompactionSettingsResolver(() => this.models.compactionSettings())
    this.init.setEnvResolver((target) => {
      const conversationId = target.conversationId as number
      if (this.store.isDeleted(conversationId)) throw new HelmxError('not_found', `conversation not found: ${conversationId}`, 404, { conversationId })
      const conv = this.store.getConv(conversationId)
      const nodeId = conv?.nodeId ?? 'local'
      if (nodeId !== 'local' && !this.envFabric.isOnline(nodeId)) return undefined
      const cwdNorm = normalizePathForTarget(target.cwd ?? conv?.cwd ?? this.init.cwd, targetPlatformForNode(this.envFabric, nodeId))
      if (!cwdNorm.ok) throw new HelmxError('invalid_path', invalidPathText(cwdNorm), 400)
      return this.envFabric.envForTarget({ conversationId, nodeId, cwd: cwdNorm.path })
    })
    this.init.setFatalStorageHandler((source, error) => this.handleFatalStorageError(source, error), () => this.closed)
  }

  private async initialize(registerPlugins?: (plugins: PluginHost) => Promise<void>): Promise<void> {
    // Config edits and symlink changes while stopped are invisible to in-process write generations.
    await this.svc.configSvc.invalidateCache()
    await this.nodes.initialize()
    await this.svc.profilesSvc.ensureDefault()
    await bootstrapCoreSkills(this.svc.skillsSvc)
    await this.models.loadDefaultsFromConfig()
    if (this.init.providers !== undefined && this.init.externalModels === undefined) {
      for (const provider of this.init.providers) await this.models.registerRuntimeProvider(provider)
    }

    this.svc.toolRegistry.installKernelTools()
    this.svc.hookBridge.install()
    await this.svc.pluginConfig.load()
    await this.svc.uiPreferences.load()

    this.pluginHost = new PluginHost({
      dataDir: this.dataDir,
      deferServices: true,
      redactText: (text) => this.stashService.redact(text),
      emitDiagnostic: (input) => this.emitDiagnostic(input),
      providers: {
        register: (provider, pluginId, options) => this.models.registerRuntimeProvider(provider, pluginId, options),
        assertIdle: (pluginId) => this.models.assertRuntimeProvidersIdle(pluginId),
      },
      host: createPluginHostBackend(this, this.svc.pluginSecrets, this.init.platform.resourceAccess),
      currentTurn: (id) => this.svc.tracker.currentTurn(id),
      docs: this.documentStore,
      sessionDocs: this.sessionDocStore,
      encryption: this.init.platform.encryption,
      sessionContextId: (id) => this.store.lastSessionReset(id) ?? 0,
      assertMembershipWritable: (id) => this.conversations.assertMembershipWritable(id),
      kv: this.kvStore,
      config: this.svc.pluginConfig,
      buildProvider: this.init.buildProvider,
    })
    registerCoreActions(this, this.pluginHost)
    this.models.bindPluginHost(this.pluginHost)
    if (this.init.pluginManagementProvider !== undefined) {
      const management = this.init.pluginManagementProvider({
        dataDir: this.dataDir,
        cwd: this.init.cwd,
        config: this.svc.configSvc,
        host: this.pluginHost.managementHost(),
        ...(this.init.buildProvider !== undefined ? { buildProvider: this.init.buildProvider } : {}),
      })
      this.pluginManagementPort = management
      this.pluginHost.attachManagedPackages((pluginId) => management.getRecord(pluginId))
      await management.load()
    }

    // The first durable root needs the same initializer as later roots. Services still start together.
    await registerPlugins?.(this.pluginHost)
    const modelEpochBefore = this.models.alignmentEpoch
    const profileEpochBefore = this.svc.profilesSvc.mutationEpoch
    for (const id of new Set(this.store.listAsks('pending').map((ask) => ask.conversationId))) {
      this.svc.tracker.restorePendingAskCount(id, this.svc.asks.pendingCount(id))
    }
    const initialDeferred = await ensureInitialConversation({
      initialize: () => this.plugins.initializeConversation({}),
      harness: this.harness,
      store: this.store,
      tracker: this.svc.tracker,
      conversations: this.conversations,
      hasProvider: (p) => typeof this.models.models.getProvider !== 'function' || this.models.models.getProvider(p) !== undefined,
      cwd: this.init.cwd,
    })
    await this.svc.asks.reconcileAfterRestart()
    const recovered = await recoverExistingConversations({
      conversations: this.conversations,
      harness: this.harness,
      store: this.store,
      defaultCwd: this.svc.toolDeps.defaultCwd,
    })
    this.bootAlignModelEpoch = this.models.alignmentEpoch
    this.bootAlignProfileEpoch = this.svc.profilesSvc.mutationEpoch
    this.pendingTombstoneAborts = recovered.tombstonesWithLiveTasks
    this.needsStartupAlignment =
      initialDeferred ||
      recovered.deferredTierAlignment ||
      this.bootAlignModelEpoch !== modelEpochBefore ||
      this.bootAlignProfileEpoch !== profileEpochBefore
    if (this.store.needsFtsRebuild || recovered.recoveredCount > 0) await this.conversations.rebuildFts()
    this.svc.assetReloader.start()
    if (this.init.autoResume) await this.start()
  }

  async ensurePluginSkill(asset: PluginSkillAsset, pluginId: string): Promise<void> {
    let managedByPlugin: string | undefined
    try {
      managedByPlugin = parseSkillFrontmatter(asset.skillMd).managedByPlugin
    } catch (error) {
      throw new HelmxError(
        'invalid_plugin_skill',
        `Managed skill '${asset.id}' for plugin '${pluginId}' has invalid SKILL.md frontmatter: ${errorMessageOf(error)}`,
        400,
        { pluginId, skillId: asset.id },
      )
    }
    if (managedByPlugin !== pluginId) {
      throw new HelmxError(
        'invalid_plugin_skill',
        `Managed skill '${asset.id}' for plugin '${pluginId}' must declare 'managedByPlugin: ${pluginId}' in SKILL.md frontmatter (got: ${managedByPlugin ?? 'missing'})`,
        400,
        { pluginId, skillId: asset.id },
      )
    }
    await this.svc.skillsSvc.ensureSkill(asset, { deferOwnerReconcile: this.deferPluginSkillReconcile })
  }

  emitHostEvent(type: string, payload: unknown, options?: { broadcast?: boolean }): MaybePromise<void> {
    if (options?.broadcast === false) {
      if (type === 'plugin.changed' || type === 'plugin.session_doc.updated' || type.trim() === '') {
        throw new HelmxError('invalid_event', 'Host lifecycle events cannot be overridden for private dispatch', 400)
      }
      return this.dispatchInternalEvent(type, payload)
    }
    if (type === 'plugin.changed') {
      try {
        this.refreshPluginTools()
      } catch (error) {
        this.emitDiagnostic({ level: 'error', source: 'runtime.plugins', message: 'Failed to refresh plugin tools after plugin.changed', error })
      }
      const envelope = payload as { type?: string; plugin?: unknown; ui?: unknown } | undefined
      return this.events.publish('plugin.changed', {
        type: 'plugin.changed',
        plugin: envelope?.plugin ?? {},
        ui: Array.isArray(envelope?.ui) ? envelope!.ui : [],
      }).internal
    }
    if (type === 'plugin.session_doc.updated') {
      this.svc.sessionDocStreams.dispatch(payload)
      return this.dispatchInternalEvent(type, payload)
    }
    return this.events.publish(type, payload).internal
  }

  onEvent(type: string, listener: (payload: unknown) => MaybePromise<void>): () => void {
    let listeners = this.hostEventListeners.get(type)
    if (!listeners) this.hostEventListeners.set(type, (listeners = new Set()))
    listeners.add(listener)
    return () => {
      listeners!.delete(listener)
      if (listeners!.size === 0) this.hostEventListeners.delete(type)
    }
  }

  private dispatchInternalEvent(type: string, payload: unknown): MaybePromise<void> {
    const listeners = this.hostEventListeners.get(type)
    if (!listeners || listeners.size === 0) return
    return (async () => {
      for (const listener of [...listeners]) {
        try {
          await listener(payload)
        } catch (error) {
          this.emitDiagnostic({ level: 'error', source: 'runtime.events', message: `Internal event listener failed (${type})`, error })
        }
      }
    })()
  }

  get fatalError(): HelmxError | undefined { return this.#fatalError }
  get started(): boolean { return this.#started }
  get isClosing(): boolean { return this.closed }
  get pluginManagement(): PluginManagementPort | undefined { return this.pluginManagementPort }

  onStarted(listener: () => void): () => void {
    this.startedListeners.add(listener)
    return () => { this.startedListeners.delete(listener) }
  }

  onClose(listener: () => void): () => void {
    this.closeListeners.add(listener)
    return () => { this.closeListeners.delete(listener) }
  }

  emitDiagnostic(input: KernelDiagnosticInput): void { this.init.emitDiagnostic(input) }

  private readonly assertWritable = (): void => {
    if (this.#fatalError !== undefined) throw this.#fatalError
    if (this.closed) throw new HelmxError('runtime_closed', 'kernel is closing; rejecting write operation', 503)
  }

  assertStorageWritable(): void { this.assertWritable() }

  private handleFatalStorageError(source: 'harness' | 'store', error: unknown): void {
    if (this.closed) return
    const safeDetail = this.stashService.redact(formatDiagnosticError(error))
    const recorded =
      error instanceof HelmxError
        ? new HelmxError(error.code, this.stashService.redact(error.message), error.status, { source, cause: safeDetail })
        : new HelmxError(source === 'store' ? 'store_flush_failed' : 'storage_failed', `Fatal storage fault (${source}): ${safeDetail}`, 500, { source })
    if (this.#fatalError === undefined) this.#fatalError = recorded
    this.emitDiagnostic({
      level: 'error',
      source,
      message: source === 'store' ? 'HelmxStore persistence failed; kernel entered fatal fault state' : 'Harness closed due to fatal storage fault',
      error,
    })
    if (!this.fatalStorageNotified) {
      this.fatalStorageNotified = true
      const notification = {
        level: 'error' as const,
        title: source === 'store' ? 'Kernel persistence fault' : 'Kernel storage engine exited unexpectedly',
        body: recorded.message,
      }
      try {
        this.events.publish('notification', notification)
      } catch {
        void this.dispatchInternalEvent('notification', { type: 'notification', ...notification })
      }
    }
  }

  async start(): Promise<void> {
    this.assertWritable()
    if (this.#started) return
    if (this.startPromise) return this.startPromise
    const attempt = (async () => {
      if (this.pluginHost) await this.pluginHost.prepare()
      const graceMs = this.init.nodeJoinGraceMs ?? 0
      if (graceMs > 0 && !this.init.autoResume && !this.nodeJoinGraceDone) {
        const needed = new Set<string>()
        const addIfOffline = (nodeId: string) => {
          if (nodeId && nodeId !== 'local' && this.nodes.hasNode(nodeId) && !this.envFabric.isOnline(nodeId)) needed.add(nodeId)
        }
        for (const id of this.svc.tracker.mirrors.keys()) {
          if (!this.svc.tracker.hasRunnableWork(id)) continue
          const meta = this.store.getConv(id)
          if (meta) addIfOffline(meta.nodeId)
        }
        for (const nodeId of this.pluginHost?.collectRecoveryNodeIds() ?? []) addIfOffline(nodeId)
        await waitForNodesOnline({
          nodeIds: needed,
          timeoutMs: graceMs,
          isOnline: (id) => this.envFabric.isOnline(id),
          onNodeChanged: (l) => this.nodeControl.onNodeChanged(l),
        })
        this.nodeJoinGraceDone = true
      }
      if (this.pluginHost) {
        this.deferPluginSkillReconcile = true
        try { await this.pluginHost.start() } finally { this.deferPluginSkillReconcile = false }
        await this.svc.skillsSvc.reconcileManagedOwners(this.pluginHost.list().filter(isPluginSummaryActive).map((p) => p.id))
      }
      if (
        this.needsStartupAlignment ||
        this.models.alignmentEpoch !== this.bootAlignModelEpoch ||
        this.svc.profilesSvc.mutationEpoch !== this.bootAlignProfileEpoch
      ) {
        await this.models.alignConversations()
        this.needsStartupAlignment = false
        this.bootAlignModelEpoch = this.models.alignmentEpoch
        this.bootAlignProfileEpoch = this.svc.profilesSvc.mutationEpoch
      }
      this.harness.resume()
      await this.conversations.dispatchQueuedReports()
      if (this.pendingTombstoneAborts.length > 0) {
        const toAbort = this.pendingTombstoneAborts
        this.pendingTombstoneAborts = []
        for (const id of toAbort) {
          try {
            const conv = await getSdkConversation(this.harness, id, BACKGROUND_CONTEXT)
            if (conv) await conv.abort(BACKGROUND_CONTEXT)
          } catch (error) {
            this.emitDiagnostic({ level: 'warn', source: 'runtime.start', message: `Failed to abort residual live tasks for retained tombstoned conversation #${id}`, error })
          }
        }
      }
      if (this.pluginHost) await this.pluginHost.reconcile()
      if (!this.closed) {
        this.#started = true
        for (const listener of [...this.startedListeners]) {
          try { listener() } catch (error) {
            this.emitDiagnostic({ level: 'error', source: 'runtime.start', message: 'Kernel startup listener failed', error })
          }
        }
      }
    })()
    this.startPromise = attempt
    try { await attempt } finally { if (this.startPromise === attempt) this.startPromise = undefined }
  }

  setHubUrl(url: string, listen?: HubListenInfo): () => void {
    if (typeof url !== 'string' || !url) throw new HelmxError('validation_error', `Hub URL must be a non-empty string: ${String(url)}`, 400)
    const endpoint = { url, listen }
    this.endpoint = endpoint
    // A closing listener must never withdraw a newer publication, even on the same port.
    return () => { if (this.endpoint === endpoint) this.endpoint = undefined }
  }

  describeNodeBusy(nodeId: string): string | undefined {
    let busyConvs = 0
    for (const id of this.svc.tracker.mirrors.keys()) {
      if (this.svc.tracker.isConversationBusy(id) && this.store.getConv(id)?.nodeId === nodeId) busyConvs += 1
    }
    if (busyConvs > 0) return `active conversation(s) bound to node (${busyConvs})`
    if (this.nodeControl.hasActiveTunnels(nodeId)) return 'active passthrough tunnel(s) on node'
    if (this.nodeControl.hasBlockingPipes(nodeId)) return 'active blocking pipe process(es) on node'
    if (this.nodeForward?.list().some((f) => f.nodeId === nodeId)) return 'active port-forwarding session(s) on node'
    if (this.nodeControl.hasActiveOutputSinks(nodeId) || this.nodes.activeExecCount(nodeId) > 0) return 'in-flight remote exec(s) on node'
    return this.pluginHost?.describeNodeBusy(nodeId)
  }

  refreshPluginTools(): void {
    if (this.pluginHost) this.svc.toolRegistry.installPluginTools(this.pluginHost.listTools())
  }

  get plugins(): PluginHost {
    if (!this.pluginHost) throw new HelmxError('internal_error', 'PluginHost is not attached to KernelRuntime yet (initialize not called)', 500)
    return this.pluginHost
  }

  listPluginsSnapshot(): readonly PluginSummary[] { return this.pluginHost ? this.pluginHost.list() : [] }
  resolveTurnRequest(signal?: AbortSignal): TurnRequestContext | undefined { return this.svc.hookBridge.resolveTurnRequest(signal) }

  private async dispatchTurnSettled(payload: TurnSettledPayload, consumed: ConversationInput[]): Promise<void> {
    const { id: convId, completionSeq } = payload.conversation
    if (this.safeSummary(convId)?.completionSeq === completionSeq && this.conversations.hasAutoResetRuntimeModel(convId)) {
      try {
        await this.conversations.resetRuntimeModelOnRunEnd(convId)
      } catch (error) {
        this.emitDiagnostic({ level: 'warn', source: 'runtime.turn_settled', message: `failed to reset transient runtime model at turn settlement (conversation ${convId})`, error, conversationId: convId })
      }
    }
    const current = this.safeSummary(convId)
    const turnEvent: TurnSettledPayload = {
      ...payload,
      // An on-demand history read can outlive a subsequent turn. Its hook owns the captured watermark.
      conversation: current?.completionSeq === completionSeq && current.stateChangeSeq === payload.conversation.stateChangeSeq ? current : payload.conversation,
      inputs: consumed,
      ...(payload.assistantText !== undefined ? { assistantText: this.stash.redact(payload.assistantText) } : {}),
    }
    try {
      const outcome = await this.svc.hookBridge.runHookChain('turn_settled', turnEvent)
      if (outcome?.action === 'handled' || payload.quiet) return
      const event = outcome?.action === 'transform' ? outcome.value : turnEvent
      // Trusted hooks and channels need provenance. Public subscribers only receive visible inputs.
      const hidden = new Set(consumed.filter(input => input.quiet).map(input => input.id))
      if (!hidden.size) this.events.publish('turn.settled', event)
      else {
        const inputs = event.inputs.filter(input => !input.quiet && !hidden.has(input.id))
        this.events.publish('turn.settled', { ...event, inputs }, { internalPayload: event })
      }
    } catch (error) {
      this.emitDiagnostic({ level: 'error', source: 'runtime.turn_settled', message: 'turn_settled dispatch failed', error, conversationId: convId })
    } finally {
      if (payload.outcome === 'completed') await this.conversations.dispatchQueuedReports(convId)
    }
  }

  activitySnapshot(): HubActivityCounts { return this.conversations.activitySnapshot() }
  onActivityBusyEntered(listener: () => void): () => void { return this.conversations.onActivityBusyEntered(listener) }

  get hubUrl(): string | undefined { return this.endpoint?.url }
  get hubListenInfo(): HubListenInfo | undefined { return this.endpoint?.listen }
  get processToken(): string | undefined { return this.processTokenHandle?.tokenOf() }
  processTokenForScope(scope: ProcessTokenScope): string | undefined { return this.processTokenHandle?.tokenForScope(scope) }
  get pluginConfigStore(): HelmxPluginConfigStore { return this.svc.pluginConfig }
  get processTokens(): ProcessTokenAuthority { return this.svc.processTokens }
  get auth(): AccountPort { return this.svc.accounts }
  get profiles(): ProfileCatalogPort { return this.svc.profilesSvc }
  get templates(): TemplateStorePort { return this.svc.templatesSvc }
  get uiPreferences() { return this.svc.uiPreferences }
  get skills(): SkillStorePort { return this.svc.skillsSvc }
  get scopedSkills(): ScopedSkillService { return this.svc.scopedSkillsSvc }
  get artifacts(): SvcArtifactService { return this.svc.artifactsSvc }
  get credentials(): ProviderKeyStore { return this.svc.providerKeysSvc }
  get providers(): ProviderCatalogPort { return this.svc.providersSvc }
  get stash(): SecretStash { return this.stashService }
  private get tracker() { return this.svc.tracker }
  private get toolDeps() { return this.svc.toolDeps }

  get services() {
    return {
      profiles: this.svc.profilesSvc,
      templates: this.svc.templatesSvc,
      skills: this.svc.skillsSvc,
      artifacts: this.svc.artifactsSvc,
      auth: this.svc.accounts,
      credentials: this.svc.providerKeysSvc,
      providers: this.svc.providersSvc,
      stash: this.stashService,
    }
  }

  private safeSummary(id: number): ConversationSummary | undefined {
    const meta = this.store.getConv(id)
    if (!meta) return undefined
    try { return this.conversations.withOwnership(this.svc.tracker.summaryOf(id)) }
    catch { return this.conversations.withOwnership(summaryOf({ meta, status: 'idle', pendingAskCount: 0 })) }
  }

  close(): Promise<void> {
    if (this.closePromise !== undefined) return this.closePromise
    this.closed = true
    this.closePromise = Promise.resolve().then(() => this.performClose())
    return this.closePromise
  }

  private async performClose(): Promise<void> {
    for (const listener of [...this.closeListeners]) {
      try { listener() } catch (error) {
        this.emitDiagnostic({ level: 'error', source: 'runtime.close', message: 'Kernel close listener failed', error })
      }
    }
    this.closeListeners.clear()
    this.startedListeners.clear()
    if (this.startPromise) await this.startPromise.catch(() => {})
    try {
      await this.conversations.drainCreations()
      await teardownKernelRuntime({
        models: this.models,
        assetReloader: this.svc.assetReloader,
        nodes: this.nodes,
        settledInflight: () => this.settledInflight,
        store: this.store,
        harness: this.harness,
        tracker: this.svc.tracker,
        pluginHost: this.pluginHost,
        nodeForward: this.nodeForward,
        envFabric: { dispose: () => this.svc.disposeEnvFabric() },
        processTokenHandle: this.processTokenHandle,
        database: this.database,
        events: this.events,
        sessionDocStreams: this.svc.sessionDocStreams,
        sessionDocLifecycleRelease: this.svc.sessionDocLifecycleRelease,
        stashService: this.stashService,
        emitDiagnostic: (input) => this.emitDiagnostic(input),
      })
    } finally {
      this.svc.processTokens.dispose()
      this.processTokenHandle = undefined
      clearRegistryToolAbortFallbacks(this.registry)
      this.svc.accounts.dispose()
    }
  }
}
