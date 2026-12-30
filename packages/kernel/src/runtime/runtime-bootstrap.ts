/**
 * RuntimeBootstrap: startup storage/platform/Harness boot, initial conversation & recovery, and teardown.
 */
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context'
import type { Models, ModelsStore, Provider } from '@earendil-works/pi-ai'
import {
  Harness,
  ROOT_CONVERSATION_ID,
  createRegistry,
  type CompactionSettings,
  type EnvTarget as HarnessEnvTarget,
  type Registry,
  type SessionEnd,
  type Storage,
} from '@earendil-works/pi-durable'
import type { ExecutionEnv } from '@earendil-works/pi-durable/env'
import type { EnvFabric, EnvOptionsComposer } from '@helmx/envfabric'
import { DEFAULT_PROFILE_ID, HelmxError, type ContentProtection, type PluginBuildProvider, type PluginManagementProvider } from '@helmx/protocol'
import type { PluginHost } from '../plugins/plugin-host.js'
import type { PlatformChangeEvent, PlatformFactory, PlatformServices } from '../platform-ports.js'
import { ENCRYPTED_SESSION_DOC_PREFIX, encryptedSessionDocBinding, resetHandoffDigest } from '../plugins/encrypted-session-doc.js'
import { ensureDataDir, resolveDataDir, SecretStash } from '../services/index.js'
import type { ConversationTracker } from './conversations.js'
import { createDiagnosticEmitter, type KernelDiagnosticEmitter, type KernelDiagnosticSink } from './diagnostics.js'
import { normalizePublicHubUrl } from './hub-access.js'
import type { ResolvedModelRef } from './model-registry.js'
import { createModelTaskScope } from './model-task-scope.js'
import { assertModelsStoreHealthyAtBoot, createFileModelsStore } from './models-store.js'
import { buildModels, wrapModelsForCompaction, type CompactionModelResolution } from './models.js'
import { asConversationId, asEntryId, asSdkThinkingLevel, getSdkConversation, scanSdkEntries, scanSdkEntriesSince } from './sdk-ids.js'
import { openHelmxDatabase, type HelmxDatabase } from './sqlite.js'
import { HelmxStore } from './store.js'
import { initialConversationState } from './store/conversation-repo.js'
import { purgeUnreferencedTombstones } from './store/pi-gc.js'
import { wrapModelsForStreamObservation, type ModelStreamObserver } from './stream-observer.js'

export interface EnvFabricFactoryPorts {
  authenticate: (nodeId: string, token: string) => boolean | Promise<boolean>
  cliBinDir: () => string | undefined
  envOptions: EnvOptionsComposer
  hubPlatform: () => string | undefined
}
export type EnvFabricFactory = (ports: EnvFabricFactoryPorts) => EnvFabric

export interface CliBinDirectoryHost {
  readonly dataDir: string
  onWarning(title: string, body: string): void
}
export type CliBinDirectoryPort = (host: CliBinDirectoryHost) => Promise<string | undefined>

export interface KernelBootOptions {
  platform: PlatformFactory
  execution: EnvFabricFactory
  cliBin?: CliBinDirectoryPort
  hubPlatform?: () => string | undefined
  dataDir?: string
  model?: string
  cwd?: string
  hubUrl?: string
  publicUrl?: string
  autoResume?: boolean
  nodeJoinGraceMs?: number
  models?: Models
  providers?: ReadonlyArray<Provider>
  nodeUpgradeTimeoutMs?: number
  externalSkillRoots?: readonly string[]
  buildProvider?: PluginBuildProvider
  pluginManagementProvider?: PluginManagementProvider
  onDiagnostic?: KernelDiagnosticSink
}

export type PlatformPublish = (type: PlatformChangeEvent['type'], payload: PlatformChangeEvent) => unknown

export interface BootstrappedKernelContext {
  dataDir: string
  publicUrl?: string
  database: HelmxDatabase
  store: HelmxStore
  harness: Harness
  registry: Registry
  platform: PlatformServices
  modelsInstance: Models
  modelsStore: ModelsStore
  apiKeyCache: Record<string, string>
  stash: SecretStash
  onDiagnostic?: KernelDiagnosticSink
  emitDiagnostic: KernelDiagnosticEmitter
  setModels(m: Models): void
  setCompactionModelResolver(fn: () => CompactionModelResolution): void
  setCompactionSettingsResolver(fn: () => CompactionSettings): void
  setStreamObserver(observer: ModelStreamObserver): void
  setContentProtection(get: () => ContentProtection | undefined): void
  setEnvResolver(fn: (target: HarnessEnvTarget, context: Context) => ExecutionEnv | undefined | Promise<ExecutionEnv | undefined>): void
  bindPlatformHost(publish: PlatformPublish, assertWritable: () => void, addRedaction: (secret: string) => () => void): void
  setFatalStorageHandler(fn: (source: 'harness' | 'store', error: unknown) => void, isClosing: () => boolean): void
}

async function reconcileEncryptedSessionContexts(store: HelmxStore, storage: Pick<Storage, 'scanEntries'>): Promise<void> {
  // A process can exit between a stored reset and the mirror's cleanup. Only the SDK history decides whether the row survived.
  for (const doc of store.encryptedSessionContexts().sort((a, b) => Number(a.staged) - Number(b.staged))) {
    const { pluginId, storageName, conversationId, data } = doc
    const id = asConversationId(conversationId)
    let cursor: Parameters<Storage['scanEntries']>[2]
    do {
      const page = await storage.scanEntries({ conversationId: id, minEntryId: asEntryId(data.through + 1), order: 'descending' }, 128, cursor, BACKGROUND_CONTEXT)
      const reset = page.items.find(entry => entry.conversationId === id && entry.kind === 'pi.reset')
      if (reset) {
        const matchesHandoff = data.handoff !== undefined && data.handoff === resetHandoffDigest(reset.model)
        if (doc.staged && matchesHandoff) {
          const active = store.getPluginSessionDoc(pluginId, ENCRYPTED_SESSION_DOC_PREFIX + doc.name, conversationId)
          if (active === undefined) store.activateEncryptedSessionContext(doc, Number(reset.id))
          else store.deletePluginSessionDoc(pluginId, storageName, conversationId)
        } else if (!doc.staged && (!matchesHandoff || data.applied !== Number(reset.id))) {
          store.deletePluginSessionDoc(pluginId, storageName, conversationId)
        }
        break
      }
      cursor = page.next
    } while (cursor !== undefined)
  }
  await store.flushPublic()
}

export async function bootstrapKernelRuntime(options: KernelBootOptions): Promise<BootstrappedKernelContext> {
  if (typeof options.platform !== 'function') {
    throw new HelmxError('platform_unavailable', 'KernelRuntime requires a platform factory (KernelRuntimeOptions.platform); inject the default implementation from @helmx/platform (createPlatform)', 501)
  }
  if (typeof options.execution !== 'function') {
    throw new HelmxError('env_fabric_unavailable', 'KernelRuntime requires an EnvFabric factory (KernelRuntimeOptions.execution); inject the default implementation from @helmx/envfabric (createEnvFabric)', 501)
  }
  if (options.models !== undefined && options.providers !== undefined) {
    throw new HelmxError('validation_error', 'KernelRuntimeOptions.models and KernelRuntimeOptions.providers are mutually exclusive', 400)
  }
  const normalizedPublicUrl = normalizePublicHubUrl(options.publicUrl)?.url
  const dataDir = resolveDataDir(options.dataDir)
  await ensureDataDir(dataDir)
  let store: HelmxStore | undefined
  const database = await openHelmxDatabase(dataDir, () => store?.pendingEncryptedDocWrites)

  const stash = new SecretStash()
  const redact = (text: string) => stash.redact(text)
  const emitDiagnostic = createDiagnosticEmitter({ sink: options.onDiagnostic, redact })
  const fatalHandlerSlot: { current?: (source: 'harness' | 'store', error: unknown) => void } = {}
  const isClosingSlot = { current: () => false }
  const pendingBootFailures: Array<{ source: 'harness' | 'store'; error: unknown }> = []

  const dispatchFatalStorage = (source: 'harness' | 'store', error: unknown): void => {
    if (isClosingSlot.current()) return
    if (fatalHandlerSlot.current) { fatalHandlerSlot.current(source, error); return }
    pendingBootFailures.push({ source, error })
    emitDiagnostic({
      level: 'error',
      source,
      message: source === 'store' ? 'HelmxStore persistence failed' : 'Harness closed due to fatal storage fault',
      error,
    })
  }

  let completed = false
  let harness: Harness | undefined
  try {
    await purgeUnreferencedTombstones({ db: database.db, dataDir, emitDiagnostic })
    store = new HelmxStore(database, {
      onError: (error) => dispatchFatalStorage('store', error),
      onDiagnostic: options.onDiagnostic,
      redact,
    })
    await store.load()

    const publishSlot: { current?: PlatformPublish } = {}
    const assertWritableSlot: { current: () => void } = {
      current: () => {
        throw new HelmxError('internal_error', 'platform write rejected: the kernel writability guard is not bound yet (host write before runtime assembly)', 500)
      },
    }
    const redactionSlot: { current?: (secret: string) => () => void } = {}
    const externalSkillRoots = options.externalSkillRoots ?? []
    const platform: PlatformServices = await options.platform({
      dataDir,
      externalSkillRoots,
      publish: (type: PlatformChangeEvent['type'], payload: PlatformChangeEvent) => {
        if (!publishSlot.current) throw new HelmxError('internal_error', `platform event '${type}' published before the kernel event bus was bound`, 500)
        return publishSlot.current(type, payload)
      },
      assertWritable: () => assertWritableSlot.current(),
      addRedaction: (secret: string) => {
        if (!redactionSlot.current) throw new HelmxError('internal_error', 'platform secret redaction requested before the kernel secret stash was bound (host write before runtime assembly)', 500)
        return redactionSlot.current(secret)
      },
    })
    redactionSlot.current = (secret) => stash.addRedaction(secret)

    const [encrypted] = store.encryptedSessionContexts()
    if (encrypted) {
      const { pluginId, name, conversationId, data } = encrypted
      // Prove the original key is available before a restored database can create any new encrypted rows.
      platform.encryption.open(data.ciphertext, encryptedSessionDocBinding(pluginId, name, conversationId, data.through, data.handoff))
    }
    await reconcileEncryptedSessionContexts(store, database.storage)
    const providerConfigs = await platform.modelSource.listProviderConfigs()
    const apiKeyCache = await platform.modelSource.listApiKeys()
    const modelsStore = createFileModelsStore(dataDir)
    const modelsInstance = options.models ?? buildModels({
      providers: providerConfigs,
      apiKeys: () => apiKeyCache,
      readApiKeys: () => platform.modelSource.listApiKeys(),
      modelsStore,
    })
    if (!options.models) await assertModelsStoreHealthyAtBoot(modelsInstance)

    const registry = createRegistry()
    const modelsSlot = { current: modelsInstance }
    const compactionSlot: { current: () => CompactionModelResolution } = { current: () => ({ model: undefined, isDisabled: () => false }) }
    const compactionSettingsSlot: { current: () => CompactionSettings } = { current: () => ({}) }
    const compactionCache = new WeakMap<Models, Models>()
    const streamObserverSlot: { current?: ModelStreamObserver } = {}
    const streamCache = new WeakMap<Models, Models>()
    const modelTaskScope = createModelTaskScope(() => harness)
    let getContentProtection: (() => ContentProtection | undefined) | undefined
    const modelContent = {
      get: () => getContentProtection?.(),
      resolveScope: modelTaskScope.resolve,
      redact,
    }
    const envResolverSlot: { current: (t: HarnessEnvTarget, c: Context) => ExecutionEnv | undefined | Promise<ExecutionEnv | undefined> } = { current: () => undefined }

    harness = await Harness.open(
      database.storage,
      {
        models: () =>
          wrapModelsForStreamObservation(
            wrapModelsForCompaction(modelsSlot.current, () => compactionSlot.current(), compactionCache, modelContent),
            () => streamObserverSlot.current,
            modelContent.redact,
            streamCache,
            modelContent,
          ),
        telemetry: modelTaskScope.telemetry,
        env: (target, context) => envResolverSlot.current(target, context),
        registry,
        settings: () => ({ followUpMode: 'all', steeringMode: 'all', compaction: compactionSettingsSlot.current() }),
        onReport: (report) => {
          const description =
            report.kind === 'extension_error' ? `extension_error(${report.extension ?? 'unknown'})`
              : report.kind === 'task_faulted' || report.kind === 'task_interrupted' ? `${report.kind}(${report.task.kind})`
                : report.kind
          const convId =
            'conversationId' in report && typeof report.conversationId === 'number' ? report.conversationId
              : 'task' in report && report.task && typeof report.task.conversationId === 'number' ? report.task.conversationId
                : undefined
          emitDiagnostic({
            level: 'error',
            source: 'durable',
            message: `durable report: ${description}`,
            error: (report as { error?: unknown }).error,
            ...(convId !== undefined ? { conversationId: convId } : {}),
          })
        },
      },
      BACKGROUND_CONTEXT,
    )

    const staged = store.encryptedSessionContexts().filter(doc => doc.staged)
    if (staged.length) {
      // The paused harness identifies which handoffs can still be applied after recovery.
      const { tasks, submissions } = await harness.inspect(BACKGROUND_CONTEXT)
      const pending = new Set([...tasks.map(task => Number(task.record.conversationId)), ...submissions.map(submission => Number(submission.conversationId))])
      for (const doc of staged) {
        if (!pending.has(doc.conversationId)) store.deletePluginSessionDoc(doc.pluginId, doc.storageName, doc.conversationId)
      }
      await store.flushPublic()
    }

    void harness.closed.then(
      (end: SessionEnd) => { if (end.kind !== 'closed' && !isClosingSlot.current()) dispatchFatalStorage('harness', end.error) },
      (error: unknown) => { if (!isClosingSlot.current()) dispatchFatalStorage('harness', error) },
    )

    completed = true
    return {
      dataDir,
      ...(normalizedPublicUrl !== undefined ? { publicUrl: normalizedPublicUrl } : {}),
      database,
      store,
      harness,
      registry,
      platform,
      modelsInstance,
      modelsStore,
      apiKeyCache,
      stash,
      onDiagnostic: options.onDiagnostic,
      emitDiagnostic,
      setModels: (m) => { modelsSlot.current = m },
      setCompactionModelResolver: (fn) => { compactionSlot.current = fn },
      setCompactionSettingsResolver: (fn) => { compactionSettingsSlot.current = fn },
      setStreamObserver: (o) => { streamObserverSlot.current = o },
      setContentProtection: (get) => { getContentProtection = get },
      setEnvResolver: (fn) => { envResolverSlot.current = fn },
      bindPlatformHost: (publish, assertWritable, addRedaction) => {
        publishSlot.current = publish
        assertWritableSlot.current = assertWritable
        redactionSlot.current = addRedaction
      },
      setFatalStorageHandler: (fn, isClosing) => {
        fatalHandlerSlot.current = fn
        isClosingSlot.current = isClosing
        while (pendingBootFailures.length > 0) {
          const next = pendingBootFailures.shift()!
          if (!isClosing()) fn(next.source, next.error)
        }
      },
    }
  } finally {
    if (!completed) {
      isClosingSlot.current = () => true
      await harness?.close(BACKGROUND_CONTEXT).catch(() => {})
      await store?.close().catch(() => {})
      await database.close().catch(() => {})
      stash.clear()
    }
  }
}

export async function ensureInitialConversation(deps: {
  initialize: () => ReturnType<PluginHost['initializeConversation']>
  harness: Harness
  store: HelmxStore
  tracker: ConversationTracker
  conversations: {
    resolveEffectiveThinkingLevel(levelOverride?: string, profileId?: string, modelRef?: { provider: string; modelId: string }, tierThinkingLevel?: string): Promise<string | undefined>
    resolveEffectiveModelDetails(modelOverride?: string, profileId?: string): Promise<ResolvedModelRef | undefined>
  }
  hasProvider?: (provider: string) => boolean
  cwd: string
}): Promise<boolean> {
  const id = ROOT_CONVERSATION_ID as number
  if (deps.store.isDeleted(id)) return false
  if (!deps.store.getConv(id)) {
    const existing = await getSdkConversation(deps.harness, id)
    const hasHistory = existing && (await scanSdkEntries(existing, 'ascending', 1, undefined)).items.length > 0
    if (hasHistory || await deps.store.hasPersistedConversationReferences(id)) {
      throw new HelmxError(
        'store_data_corrupted',
        `conversation #${id} has persisted data but its helmx_conversations metadata row is missing`,
        500, { conversationId: id },
      )
    }
  }
  let deferredTierAlignment = false
  let resolved: ResolvedModelRef | undefined
  try {
    resolved = await deps.conversations.resolveEffectiveModelDetails(undefined, DEFAULT_PROFILE_ID)
  } catch (err) {
    if (!(err instanceof HelmxError && err.code === 'model_tier_not_found')) throw err
    deferredTierAlignment = true
  }
  const modelRef = resolved ? { provider: resolved.provider, modelId: resolved.modelId } : undefined
  if (modelRef && deps.hasProvider?.(modelRef.provider) === false) deferredTierAlignment = true
  const thinking = await deps.conversations.resolveEffectiveThinkingLevel(undefined, DEFAULT_PROFILE_ID, modelRef, resolved?.tierThinkingLevel)
  const sdkThinking = asSdkThinkingLevel(thinking)
  await deps.harness.root(BACKGROUND_CONTEXT, {
    agent: {
      ...(modelRef ? { model: modelRef } : {}),
      ...(sdkThinking ? { thinkingLevel: sdkThinking } : {}),
    },
  })
  if (deps.store.isDeleted(id)) return false
  if (!deps.store.getConv(id)) {
    const plan = deps.initialize()
    const now = Date.now()
    await deps.store.registerConv({
      id,
      title: '',
      profileId: DEFAULT_PROFILE_ID,
      tags: [DEFAULT_PROFILE_ID],
      nodeId: 'local',
      cwd: deps.cwd,
      model: resolved?.canonicalRef ?? '',
      thinkingLevel: thinking ?? '',
      ...initialConversationState(now),
    }, undefined, plan)
    await deps.tracker.observe(id)
  }
  return deferredTierAlignment
}

export async function recoverExistingConversations(deps: {
  conversations: {
    recover(syncConv: (id: number, parentConversationId?: number, parentAt?: number) => Promise<void>): Promise<{ deferredTierAlignment: boolean; tombstonesWithLiveTasks?: number[] } | void>
  }
  harness: Harness
  store: HelmxStore
  defaultCwd: string
}): Promise<{ recoveredCount: number; deferredTierAlignment: boolean; tombstonesWithLiveTasks: number[] }> {
  const result = await deps.conversations.recover(async (id, _parentId, parentAt) => {
    const conv = await getSdkConversation(deps.harness, id, BACKGROUND_CONTEXT)
    const ownEntries = !conv
      ? { items: [] }
      : parentAt !== undefined
        ? await scanSdkEntriesSince(conv, parentAt + 1, 1, undefined, BACKGROUND_CONTEXT)
        : await scanSdkEntries(conv, 'ascending', 1, undefined, BACKGROUND_CONTEXT)
    if (ownEntries.items.length === 0) {
      deps.store.deleteConv(id)
      await deps.store.flushPublic()
      console.warn(`[runtime] Tombstoned empty unmirrored conversation #${id} during startup recovery instead of fabricating human/local defaults`)
      return
    }
    throw new HelmxError(
      'store_data_corrupted',
      `conversation #${id} exists in durable log with entries but its helmx_conversations metadata row is missing; refusing to fabricate human/local defaults`,
      500,
      { conversationId: id },
    )
  })
  return {
    recoveredCount: 0,
    deferredTierAlignment: result?.deferredTierAlignment === true,
    tombstonesWithLiveTasks: result?.tombstonesWithLiveTasks ?? [],
  }
}

export async function teardownKernelRuntime(deps: {
  models: { abortRefresh(err: Error): void; dispose(): Promise<void> }
  assetReloader: { stop(): void; waitForInflight(): Promise<void> }
  nodes: { dispose(): Promise<void> }
  settledInflight: () => Promise<void>
  store: HelmxStore
  harness: Harness
  tracker: ConversationTracker
  pluginHost?: { dispose(): Promise<void> }
  envFabric: { dispose(): Promise<void> }
  nodeForward?: { close(): Promise<void> }
  processTokenHandle?: { dispose(): void }
  database: HelmxDatabase
  events: { close(): void }
  sessionDocStreams: { close(): void }
  sessionDocLifecycleRelease?: () => void
  stashService: { clear(): void }
  emitDiagnostic?: KernelDiagnosticEmitter
}): Promise<void> {
  const emitDiagnostic = deps.emitDiagnostic ?? createDiagnosticEmitter()
  const failures: string[] = []
  const step = async (name: string, run: () => void | Promise<void>): Promise<void> => {
    try {
      await run()
    } catch (error) {
      failures.push(`${name}: ${String(error)}`)
      emitDiagnostic({ level: 'error', source: 'teardown', message: `Teardown step '${name}' failed (continuing to close remaining resources)`, error })
    }
  }
  deps.models.abortRefresh(new Error('kernel closing'))
  deps.assetReloader.stop()
  await step('nodes.dispose', () => deps.nodes.dispose())
  await step('assetReloader.waitForInflight', () => deps.assetReloader.waitForInflight())
  await step('models.dispose', () => deps.models.dispose())
  await step('harness.close', () => deps.harness.close(BACKGROUND_CONTEXT))
  await step('settledInflight', () => deps.settledInflight())
  deps.tracker.close()
  await step('pluginHost.dispose', () => deps.pluginHost?.dispose() ?? Promise.resolve())
  await step('settledInflight#2', () => deps.settledInflight())
  await step('nodeForward.close', () => deps.nodeForward?.close() ?? Promise.resolve())
  await step('envFabric.dispose', () => deps.envFabric.dispose())
  deps.processTokenHandle?.dispose()
  let storeError: unknown
  try {
    storeError = await deps.store.close()
  } catch (error) {
    storeError = error
    failures.push(`store.close: ${String(error)}`)
    emitDiagnostic({ level: 'error', source: 'teardown', message: `Teardown step 'store.close' failed (continuing to close remaining resources)`, error })
  }
  await step('database.close', () => deps.database.close())
  await step('events.close', () => deps.events.close())
  await step('sessionDocLifecycleRelease', () => deps.sessionDocLifecycleRelease?.())
  await step('sessionDocStreams.close', () => deps.sessionDocStreams.close())
  deps.stashService.clear()
  if (storeError !== undefined || failures.length > 0) {
    const detail = failures.join('; ')
    if (storeError !== undefined) {
      throw new HelmxError(
        'store_flush_failed',
        `Persistence flush failed on close: ${String(storeError)}${detail ? `; additional teardown failures: ${detail}` : ''}`,
        500,
        { error: String(storeError), ...(detail ? { failures: detail } : {}) },
      )
    }
    throw new HelmxError('teardown_failed', `Partial failure during shutdown teardown: ${detail}`, 500, { failures: detail })
  }
}

const DEFAULT_NODE_JOIN_GRACE_MS = 10_000

export function resolveNodeJoinGraceMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env['HELMX_NODE_JOIN_GRACE_MS']
  if (raw === undefined || raw === '') return DEFAULT_NODE_JOIN_GRACE_MS
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 0) {
    throw new HelmxError('config_corrupt', `HELMX_NODE_JOIN_GRACE_MS must be a non-negative integer (received '${raw}')`, 500, { value: raw })
  }
  return value
}
