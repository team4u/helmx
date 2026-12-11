/**
 * RuntimeBootstrap: startup environment bootstrapping for `KernelRuntime` (extracted from `KernelRuntime`).
 *
 * Responsibilities:
 * - Resolve and ensure the data directory (`dataDir`);
 * - Open the SQLite database (`HelmxDatabase`) and load global metadata (`HelmxStore`);
 * - Invoke the injected platform factory (profiles / templates / model gateways / credentials / node credentials)
 *   and warm the API key cache from the platform credential store;
 * - Construct the dynamic model catalog (`Models`) and cache store (`ModelsStore`);
 * - Open the underlying durable execution `Harness` and wire dynamic `models`/`redact` slots.
 */

import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context'
import type { Models, ModelsStore, Provider } from '@earendil-works/pi-ai'
import {
  Harness,
  ROOT_CONVERSATION_ID,
  createRegistry,
  type EnvTarget as HarnessEnvTarget,
  type Registry,
  type SessionEnd,
} from '@earendil-works/pi-durable'
import type { ExecutionEnv } from '@earendil-works/pi-durable/env'
import {
  DEFAULT_PROFILE_ID,
  HelmxError,
  type PluginBuildProvider,
  type PluginManagementProvider,
} from '@helmx/protocol'
import type { EnvFabric, EnvOptionsComposer } from '@helmx/envfabric'
import type { PlatformChangeEvent, PlatformFactory, PlatformServices } from '../platform-ports.js'
import { ensureDataDir, resolveDataDir } from '../services/index.js'
import {
  createDiagnosticEmitter,
  type KernelDiagnosticEmitter,
  type KernelDiagnosticSink,
} from './diagnostics.js'
import { buildModels, wrapModelsForCompaction, type CompactionModelResolution } from './models.js'
import { normalizePublicHubUrl } from './hub-access.js'
import { wrapModelsForStreamObservation, type ModelStreamObserver } from './stream-observer.js'
import { assertModelsStoreHealthyAtBoot, createFileModelsStore } from './models-store.js'
import { DEFAULT_CONVERSATION_TITLE } from './runtime-triggers.js'
import { openHelmxDatabase, type HelmxDatabase } from './sqlite.js'
import type { ResolvedModelRef } from './model-registry.js'
import { asSdkThinkingLevel, getSdkConversation, scanSdkEntries, scanSdkEntriesSince } from './sdk-ids.js'
import { HelmxStore } from './store.js'
import { purgeUnreferencedTombstones } from './store/pi-gc.js'
import type { ConversationTracker } from './conversations.js'

/**
 * Kernel-owned ports handed to the EnvFabric factory (all required — no optional fallback, no late binding).
 * The closures route the kernel's caller / cwd / secret semantics (`buildManagedEnv`, the platform node credential
 * digest lookup, CLI wrapper dir) through the kernel; the fabric itself never holds secrets or token tables.
 */
export interface EnvFabricFactoryPorts {
  /** Node token authenticator: fail-closed, reads the platform node credential port's digest table (sha256 per node). */
  authenticate: (nodeId: string, token: string) => boolean | Promise<boolean>
  /** Directory prepended to `PATH` for local exec (helmx CLI wrapper dir; `undefined` until installed). */
  cliBinDir: () => string | undefined
  /** Per-command env option composer (managed `HELMX_TOKEN` / `HELMX_CONVERSATION_ID` / SecretStash secrets). */
  envOptions: EnvOptionsComposer
  /** Hub host platform fact (`process.platform` format); `undefined` lets the mechanism default to the real host platform. */
  hubPlatform: () => string | undefined
}

/**
 * EnvFabric factory: creates exactly one fabric per kernel. The Hub composition root injects the default
 * `@helmx/envfabric` `createEnvFabric`; the kernel never imports or calls the concrete implementation.
 */
export type EnvFabricFactory = (ports: EnvFabricFactoryPorts) => EnvFabric

/** Kernel-owned facts handed to the `helmx` CLI wrapper installer (the installer itself is Hub product policy). */
export interface CliBinDirectoryHost {
  /** Resolved kernel data directory (the `<dataDir>/bin` wrapper layout is the Hub's choice, not the kernel's). */
  readonly dataDir: string
  /** Wrapper generation failure must not block kernel startup, but is always reported explicitly (never swallowed). */
  onWarning(title: string, body: string): void
}

/**
 * `helmx` CLI wrapper directory installer: returns the absolute directory the kernel prepends to `PATH` for
 * local exec, or `undefined` when no wrapper could be installed (reported through `onWarning`; the kernel then
 * leaves `PATH` untouched). Entrypoint resolution, shim formats, permissions and platform differences are Hub
 * product policy — the kernel carries no installer implementation and only consumes the directory fact.
 */
export type CliBinDirectoryPort = (host: CliBinDirectoryHost) => Promise<string | undefined>

export interface KernelBootOptions {
  /**
   * Platform service factory (profiles, templates, model gateways, credentials, node join-token credentials). The kernel never
   * constructs platform services itself: the composition root injects the default implementation
   * (`@helmx/platform` `createPlatform`) and tests inject the same real implementation. Required.
   */
  platform: PlatformFactory
  /**
   * EnvFabric factory (cross-platform execution substrate). The kernel calls it exactly once with kernel-owned
   * ports (`authenticate` / `cliBinDir` / `envOptions` / `hubPlatform`) and keeps only the resulting
   * `execution` / `control` ports; the Hub injects the default implementation (`@helmx/envfabric`
   * `createEnvFabric`) and the same fabric's `control` port backs the HTTP node gateways. Required.
   */
  execution: EnvFabricFactory
  /**
   * `helmx` CLI wrapper directory installer (`CliBinDirectoryPort`): the Hub composition root injects its
   * product policy (`<dataDir>/bin` shims + entrypoint resolution) in `createHelmx`; the kernel calls it once at
   * startup (`NodeManager.initialize`) and keeps only the resulting directory for its managed `PATH` (the
   * EnvFabric factory's `cliBinDir` port and `toolDeps.cliBinDir`). A bare kernel composition that has no
   * `helmx` CLI to wrap omits it: nothing is installed and no directory is prepended (no fabricated installer).
   */
  cliBin?: CliBinDirectoryPort
  /** Injected Hub platform fact (for tests; defaults to `process.platform`). */
  hubPlatform?: () => string | undefined
  dataDir?: string
  model?: string
  cwd?: string
  hubUrl?: string
  /** Optional externally advertised public Hub URL (`HELMX_PUBLIC_URL`), prioritized in `HubAccessInfo.endpoints`. */
  publicUrl?: string
  autoResume?: boolean
  /**
   * Startup node-join grace budget (ms), bounded wait before recovery for registered remote nodes the
   * startup recovery depends on; `0` disables the wait entirely. Defaults from `resolveNodeJoinGraceMs()`
   * (env `HELMX_NODE_JOIN_GRACE_MS`, default 10s). Only effective on the explicit `kernel.start()` path
   * (the composition root listens before starting); `autoResume` startup skips it (no socket can be open yet).
   */
  nodeJoinGraceMs?: number
  models?: Models
  /**
   * Initial runtime providers injected alongside built-in providers before plugin activation
   * (mutually exclusive with `models`).
   */
  providers?: ReadonlyArray<Provider>
  nodeUpgradeTimeoutMs?: number
  /** Machine-level shared skill roots the platform skill store scans read-only. The kernel carries no
   * `~/.agents/skills` policy of its own: omitted means `[]` (full isolation), and the Hub composition root
   * injects the product default (`@helmx/platform` `defaultExternalSkillRoots()`). */
  externalSkillRoots?: readonly string[]
  /**
   * Plugin build port (`client.tsx` bundling + external plugin TS transpilation): injected with default
   * implementation (`@helmx/plugin-build`) by the composition root (`hub`); kernel carries no bundler.
   * Rejects explicitly when missing (`unsupported_client_build` / `unsupported_backend_ts_build`).
   */
  buildProvider?: PluginBuildProvider
  /**
   * External plugin management provider (`<dataDir>/installed-plugins` scan / doctor / reload plus
   * `npm`/`git`/local install, update, remove): injected with the default implementation
   * (`@helmx/plugin-build` `createPluginManagement`) by the composition root (`hub`); the kernel host
   * carries no management policy. Management operations reject explicitly when missing
   * (`501 unsupported_plugin_management`).
   */
  pluginManagementProvider?: PluginManagementProvider
  /** Optional diagnostic sink (receives redacted internal errors/warnings; defaults to `console.error`). */
  onDiagnostic?: KernelDiagnosticSink
}

/** Platform change-event publish bound to the kernel EventHub once runtime assembly creates it. */
export type PlatformPublish = (type: PlatformChangeEvent['type'], payload: PlatformChangeEvent) => unknown

export interface BootstrappedKernelContext {
  dataDir: string
  publicUrl?: string
  database: HelmxDatabase
  store: HelmxStore
  harness: Harness
  registry: Registry
  /** Platform services assembled by the injected factory; destructured into narrow consumer ports at assembly. */
  platform: PlatformServices
  /** Resolved machine-level shared skill roots (`KernelBootOptions.externalSkillRoots ?? []`), handed to the factory and KitSync alike. */
  externalSkillRoots: readonly string[]
  modelsInstance: Models
  modelsStore: ModelsStore
  apiKeyCache: Record<string, string>
  onDiagnostic?: KernelDiagnosticSink
  emitDiagnostic: KernelDiagnosticEmitter
  setModels(m: Models): void
  setCompactionModelResolver(fn: () => CompactionModelResolution): void
  setAutoCompactionDisabledModelsResolver(fn: () => readonly string[]): void
  setStreamObserver(observer: ModelStreamObserver): void
  setEnvResolver(
    fn: (target: HarnessEnvTarget, context: Context) => ExecutionEnv | undefined | Promise<ExecutionEnv | undefined>,
  ): void
  redactReport(fn: (text: string) => string): void
  /** Bind the platform factory's event publish, writability guard and secret redaction registry to the assembled kernel core. */
  bindPlatformHost(publish: PlatformPublish, assertWritable: () => void, addRedaction: (secret: string) => () => void): void
  setFatalStorageHandler(
    fn: (source: 'harness' | 'store', error: unknown) => void,
    isClosing: () => boolean,
  ): void
}

/**
 * Bootstrap durable kernel storage and the `Harness` execution engine.
 */
export async function bootstrapKernelRuntime(options: KernelBootOptions): Promise<BootstrappedKernelContext> {
  // Explicit failure for callers without compile-time checking: the kernel never fabricates platform
  // services itself, so a missing factory is a composition error, not something to default away.
  if (typeof options.platform !== 'function') {
    throw new HelmxError(
      'platform_unavailable',
      'KernelRuntime requires a platform factory (KernelRuntimeOptions.platform); inject the default implementation from @helmx/platform (createPlatform)',
      501,
    )
  }
  // Same discipline for the execution substrate: the kernel never constructs an EnvFabric itself, so a missing
  // factory is a composition error reported before any storage is created (never a local-only default).
  if (typeof options.execution !== 'function') {
    throw new HelmxError(
      'env_fabric_unavailable',
      'KernelRuntime requires an EnvFabric factory (KernelRuntimeOptions.execution); inject the default implementation from @helmx/envfabric (createEnvFabric)',
      501,
    )
  }
  if (options.models !== undefined && options.providers !== undefined) {
    throw new HelmxError(
      'validation_error',
      'KernelRuntimeOptions.models and KernelRuntimeOptions.providers are mutually exclusive',
      400,
    )
  }
  const normalizedPublicUrl = normalizePublicHubUrl(options.publicUrl)?.url
  const dataDir = resolveDataDir(options.dataDir)
  await ensureDataDir(dataDir)
  const database = await openHelmxDatabase(dataDir)

  const redactSlot: { current: (text: string) => string } = { current: (t) => t }
  const emitDiagnostic = createDiagnosticEmitter({
    sink: options.onDiagnostic,
    redact: (text) => redactSlot.current(text),
  })
  const fatalHandlerSlot: { current: ((source: 'harness' | 'store', error: unknown) => void) | undefined } = {
    current: undefined,
  }
  const isClosingSlot: { current: () => boolean } = { current: () => false }
  const pendingBootFailures: Array<{ source: 'harness' | 'store'; error: unknown }> = []

  const dispatchFatalStorage = (source: 'harness' | 'store', error: unknown): void => {
    if (isClosingSlot.current()) return
    if (fatalHandlerSlot.current !== undefined) {
      fatalHandlerSlot.current(source, error)
      return
    }
    pendingBootFailures.push({ source, error })
    emitDiagnostic({
      level: 'error',
      source,
      message: source === 'store' ? 'HelmxStore persistence failed' : 'Harness closed due to fatal storage fault',
      error,
    })
  }

  let completed = false
  let store: HelmxStore | undefined
  let harness: Harness | undefined
  try {
    // Boot-time physical GC of unreferenced tombstoned conversations MUST run before `store.load()` and
    // `Harness.open()` so pi-durable has zero in-memory caches/tasks and `store` mirrors load the pruned state.
    await purgeUnreferencedTombstones({
      db: database.db,
      dataDir,
      emitDiagnostic,
    })
    store = new HelmxStore(database, {
      onError: (error) => dispatchFatalStorage('store', error),
      onDiagnostic: options.onDiagnostic,
      redact: (text) => redactSlot.current(text),
    })
    await store.load()

    // Platform services are assembled after the data directory exists and before the model catalog:
    // the catalog is built from the gateway manifest and the credential store. Change events published by
    // platform services are forwarded to the kernel EventHub, and writes to the runtime writability guard —
    // both created later during runtime assembly. A publish or write before that binding is an ordering bug
    // and fails loudly instead of being dropped or silently permitted (no pre-bind writes exist by design:
    // boot only reads the model source and the default Profile bootstrap runs after binding).
    const publishSlot: { current: PlatformPublish | undefined } = { current: undefined }
    // Contract: a missing factory is `platform_unavailable` (composition error), but a host write attempted
    // before the guard is bound is a kernel assembly ordering error -> `internal_error`, fail-closed.
    const assertWritableSlot: { current: () => void } = {
      current: () => {
        throw new HelmxError(
          'internal_error',
          'platform write rejected: the kernel writability guard is not bound yet (host write before runtime assembly)',
          500,
        )
      },
    }
    // Plaintext secrets the platform mints (node join tokens) are redacted through the kernel's global stash;
    // it is bound together with the guard, so a registration before assembly is the same ordering error.
    const redactionSlot: { current: ((secret: string) => () => void) | undefined } = { current: undefined }
    // The factory is awaited before anything else is assembled: it may be async, and nothing binds the
    // guard or publishes events until it resolves (deterministic unbound window). The shared skill roots are
    // resolved once here so the platform skill store and the kernel's KitSync adapter see the same list.
    const externalSkillRoots = options.externalSkillRoots ?? []
    const platform: PlatformServices = await options.platform({
      dataDir,
      externalSkillRoots,
      publish: (type: PlatformChangeEvent['type'], payload: PlatformChangeEvent) => {
        if (publishSlot.current === undefined) {
          throw new HelmxError(
            'internal_error',
            `platform event '${type}' published before the kernel event bus was bound`,
            500,
          )
        }
        return publishSlot.current(type, payload)
      },
      assertWritable: () => assertWritableSlot.current(),
      addRedaction: (secret: string) => {
        if (redactionSlot.current === undefined) {
          throw new HelmxError(
            'internal_error',
            'platform secret redaction requested before the kernel secret stash was bound (host write before runtime assembly)',
            500,
          )
        }
        return redactionSlot.current(secret)
      },
    })

    const providerConfigs = await platform.modelSource.listProviderConfigs()
    const apiKeyCache: Record<string, string> = await platform.modelSource.listApiKeys()

    const modelsExternal = options.models
    const modelsStore = createFileModelsStore(dataDir)
    const modelsInstance =
      modelsExternal ??
      buildModels({
        providers: providerConfigs,
        apiKeys: () => apiKeyCache,
        modelsStore,
      })

    if (!modelsExternal) {
      await assertModelsStoreHealthyAtBoot(modelsInstance)
    }

    const registry = createRegistry()
    const modelsSlot = { current: modelsInstance }
    const compactionResolverSlot: { current: () => CompactionModelResolution } = {
      current: () => ({ model: undefined, isDisabled: () => false }),
    }
    const autoCompactionDisabledModelsSlot: { current: () => readonly string[] } = {
      current: () => [],
    }
    const compactionWrappedCache = new WeakMap<Models, Models>()
    const streamObserverSlot: { current: ModelStreamObserver | undefined } = { current: undefined }
    const streamWrappedCache = new WeakMap<Models, Models>()
    const envResolverSlot: {
      current: (target: HarnessEnvTarget, context: Context) => ExecutionEnv | undefined | Promise<ExecutionEnv | undefined>
    } = {
      current: () => undefined,
    }

    harness = await Harness.open(
      database.storage,
      {
        models: () =>
          wrapModelsForStreamObservation(
            wrapModelsForCompaction(
              modelsSlot.current,
              () => compactionResolverSlot.current(),
              compactionWrappedCache,
            ),
            () => streamObserverSlot.current,
            streamWrappedCache,
          ),
        env: (target, context) => envResolverSlot.current(target, context),
        registry,
        settings: () => {
          const disabledRefs = autoCompactionDisabledModelsSlot.current()
          if (disabledRefs.length === 0) {
            return {
              followUpMode: 'all',
              steeringMode: 'all',
            }
          }
          const modelOverrides: Record<string, { readonly enabled: false }> = {}
          for (const ref of disabledRefs) {
            modelOverrides[ref] = { enabled: false }
          }
          return {
            followUpMode: 'all',
            steeringMode: 'all',
            compaction: { modelOverrides },
          }
        },
        onReport: (report) => {
          const description =
            report.kind === 'extension_error'
              ? `extension_error(${report.extension ?? 'unknown'})`
              : report.kind === 'task_faulted' || report.kind === 'task_interrupted'
                ? `${report.kind}(${report.task.kind})`
                : report.kind
          const convId =
            'conversationId' in report && typeof report.conversationId === 'number'
              ? (report.conversationId as number)
              : 'task' in report && report.task !== undefined && typeof report.task.conversationId === 'number'
                ? (report.task.conversationId as number)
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

    void harness.closed.then(
      (end: SessionEnd) => {
        if (end.kind === 'closed' || isClosingSlot.current()) return
        dispatchFatalStorage('harness', end.error)
      },
      (error: unknown) => {
        if (isClosingSlot.current()) return
        dispatchFatalStorage('harness', error)
      },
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
      externalSkillRoots,
      modelsInstance,
      modelsStore,
      apiKeyCache,
      onDiagnostic: options.onDiagnostic,
      emitDiagnostic,
      setModels: (m: Models) => {
        modelsSlot.current = m
      },
      setCompactionModelResolver: (fn: () => CompactionModelResolution) => {
        compactionResolverSlot.current = fn
      },
      setAutoCompactionDisabledModelsResolver: (fn: () => readonly string[]) => {
        autoCompactionDisabledModelsSlot.current = fn
      },
      setStreamObserver: (observer: ModelStreamObserver) => {
        streamObserverSlot.current = observer
      },
      setEnvResolver: (fn) => {
        envResolverSlot.current = fn
      },
      redactReport: (fn: (text: string) => string) => {
        redactSlot.current = fn
      },
      bindPlatformHost: (publish: PlatformPublish, assertWritable: () => void, addRedaction: (secret: string) => () => void) => {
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
    }
  }
}

/**
 * Ensure the initial entry conversation (`#1` host assistant) is created and registered for tracking
 * under the shared default conversation title (also used by the implicit trigger target).
 */
export async function ensureInitialConversation(deps: {
  harness: Harness
  store: HelmxStore
  tracker: ConversationTracker
  conversations: {
    resolveEffectiveThinkingLevel(
      levelOverride?: string,
      profileId?: string,
      modelRef?: { provider: string; modelId: string },
      tierThinkingLevel?: string,
    ): Promise<string | undefined>
    resolveEffectiveModelDetails(modelOverride?: string, profileId?: string): Promise<ResolvedModelRef | undefined>
  }
  hasProvider?: (provider: string) => boolean
  cwd: string
}): Promise<boolean> {
  if (deps.store.isDeleted(ROOT_CONVERSATION_ID as number)) return false
  let deferredTierAlignment = false
  let resolved: ResolvedModelRef | undefined
  try {
    resolved = await deps.conversations.resolveEffectiveModelDetails(undefined, DEFAULT_PROFILE_ID)
  } catch (err) {
    // Cold boot runs before plugins register/prepare (e.g. `builtin:tiers` mounts `tier/*` in `prepare()`),
    // and force-disabled tiers may leave dangling defaults. Defer unresolved tiers to `KernelRuntime.start()`
    // post-plugin alignment so boot never crash-loops; active submissions still reject with 404.
    if (!(err instanceof HelmxError && err.code === 'model_tier_not_found')) throw err
    deferredTierAlignment = true
  }
  const effective = resolved?.canonicalRef
  const modelRef = resolved ? { provider: resolved.provider, modelId: resolved.modelId } : undefined
  if (modelRef !== undefined && deps.hasProvider?.(modelRef.provider) === false) {
    deferredTierAlignment = true
  }
  const thinking = await deps.conversations.resolveEffectiveThinkingLevel(
    undefined,
    DEFAULT_PROFILE_ID,
    modelRef,
    resolved?.tierThinkingLevel,
  )
  const sdkThinking = asSdkThinkingLevel(thinking)
  const root = await deps.harness.root(BACKGROUND_CONTEXT, {
    agent: {
      ...(modelRef ? { model: { provider: modelRef.provider, modelId: modelRef.modelId } } : {}),
      ...(sdkThinking ? { thinkingLevel: sdkThinking } : {}),
    },
  })
  const id = root.id as number
  if (deps.store.isDeleted(id)) return false
  if (!deps.store.getConv(id)) {
    deps.store.upsertConv({
      id,
      title: DEFAULT_CONVERSATION_TITLE,
      profileId: DEFAULT_PROFILE_ID,
      tags: [DEFAULT_PROFILE_ID],
      nodeId: 'local',
      cwd: deps.cwd,
      model: effective ?? '',
      thinkingLevel: thinking ?? '',
      unread: false,
      pinned: false,
      stateChangeSeq: 1,
      completionSeq: 0,
      runDurationMs: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    await deps.store.flushPublic()
  }
  await deps.tracker.observe(id)
  return deferredTierAlignment
}

/**
 * Recover and align metadata for incomplete conversations on startup.
 */
export async function recoverExistingConversations(deps: {
  conversations: {
    recover(
      syncConv: (id: number, parentConversationId?: number, parentAt?: number) => Promise<void>,
    ): Promise<{ deferredTierAlignment: boolean; tombstonesWithLiveTasks?: number[] } | void>
  }
  harness: Harness
  store: HelmxStore
  defaultCwd: string
}): Promise<{ recoveredCount: number; deferredTierAlignment: boolean; tombstonesWithLiveTasks: number[] }> {
  const recoveredCount = 0
  const result = await deps.conversations.recover(async (id, _parentConversationId, parentAt) => {
    const conversation = await getSdkConversation(deps.harness, id, BACKGROUND_CONTEXT)
    const ownEntries =
      conversation === undefined
        ? { items: [] }
        : parentAt !== undefined
          ? await scanSdkEntriesSince(conversation, parentAt + 1, 1, undefined, BACKGROUND_CONTEXT)
          : await scanSdkEntries(conversation, 'ascending', 1, undefined, BACKGROUND_CONTEXT)
    if (ownEntries.items.length === 0) {
      deps.store.deleteConv(id)
      await deps.store.flushPublic()
      console.warn(
        `[runtime] Tombstoned empty unmirrored conversation #${id} during startup recovery instead of fabricating human/local defaults`,
      )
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
    recoveredCount,
    deferredTierAlignment: result?.deferredTierAlignment === true,
    tombstonesWithLiveTasks: result?.tombstonesWithLiveTasks ?? [],
  }
}

/**
 * Shutdown resource cleanup and persistence flush pipeline.
 */
export async function teardownKernelRuntime(deps: {
  models: {
    abortRefresh(err: Error): void
    dispose(): Promise<void>
  }
  assetReloader: {
    stop(): void
    waitForInflight(): Promise<void>
  }
  nodes: {
    dispose(): Promise<void>
  }
  settledInflight: () => Promise<void>
  store: HelmxStore
  harness: Harness
  tracker: ConversationTracker
  pluginHost?: {
    dispose(): Promise<void>
  }
  envFabric: {
    dispose(): Promise<void>
  }
  nodeForward?: {
    close(): Promise<void>
  }
  processTokenHandle?: {
    dispose(): void
  }
  database: HelmxDatabase
  events: {
    close(): void
  }
  sessionDocStreams: {
    close(): void
  }
  sessionDocLifecycleRelease?: () => void
  stashService: {
    clear(): void
  }
  emitDiagnostic?: KernelDiagnosticEmitter
}): Promise<void> {
  // Each step is isolated: a failure in one step is recorded while teardown continues closing remaining
  // resources (preventing skipped harness/store/database/events closes and SQLite handle leaks). All failures
  // surface together at the end so shutdown never silently claims success.
  const emitDiagnostic = deps.emitDiagnostic ?? createDiagnosticEmitter()
  const failures: string[] = []
  const step = async (name: string, run: () => Promise<void>): Promise<void> => {
    try {
      await run()
    } catch (error) {
      failures.push(`${name}: ${String(error)}`)
      emitDiagnostic({
        level: 'error',
        source: 'teardown',
        message: `Teardown step '${name}' failed (continuing to close remaining resources)`,
        error,
      })
    }
  }

  deps.models.abortRefresh(new Error('kernel closing'))
  deps.assetReloader.stop()
  await step('nodes.dispose', () => deps.nodes.dispose())
  await step('assetReloader.waitForInflight', () => deps.assetReloader.waitForInflight())
  await step('models.dispose', () => deps.models.dispose())
  // Close Harness first while pluginHost, envFabric, HelmxStore, and managed tokens are still online:
  // in-flight GenerationTask/ToolTask revert cleanly to pending via writeAtClose() (not marked aborted,
  // and not counted toward restarts) so they resume cleanly on next startup.
  await step('harness.close', () => deps.harness.close(BACKGROUND_CONTEXT))
  await step('settledInflight', () => deps.settledInflight())
  deps.tracker.close()
  await step('pluginHost.dispose', () => deps.pluginHost?.dispose() ?? Promise.resolve())
  // Drain callbacks scheduled during the pluginHost stop window to avoid racing store.close.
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
    emitDiagnostic({
      level: 'error',
      source: 'teardown',
      message: `Teardown step 'store.close' failed (continuing to close remaining resources)`,
      error,
    })
  }
  await step('database.close', () => deps.database.close())
  deps.events.close()
  deps.sessionDocLifecycleRelease?.()
  deps.sessionDocStreams.close()
  deps.stashService.clear()
  if (storeError !== undefined || failures.length > 0) {
    const detail = failures.join('; ')
    if (storeError !== undefined) {
      throw new HelmxError(
        'store_flush_failed',
        `Persistence flush failed on close: ${String(storeError)}` + (detail === '' ? '' : `; additional teardown failures: ${detail}`),
        500,
        { error: String(storeError), ...(detail === '' ? {} : { failures: detail }) },
      )
    }
    throw new HelmxError('teardown_failed', `Partial failure during shutdown teardown: ${detail}`, 500, { failures: detail })
  }
}


/**
 * Default startup node-join grace budget (ms): bounded wait before recovery for registered remote nodes
 * that startup recovery depends on (0 disables). Sourced from `HELMX_NODE_JOIN_GRACE_MS`; invalid values
 * (non-numeric / negative) fail startup explicitly rather than being silently coerced.
 */
const DEFAULT_NODE_JOIN_GRACE_MS = 10_000

export function resolveNodeJoinGraceMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env['HELMX_NODE_JOIN_GRACE_MS']
  if (raw === undefined || raw === '') return DEFAULT_NODE_JOIN_GRACE_MS
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 0) {
    throw new HelmxError(
      'config_corrupt',
      `HELMX_NODE_JOIN_GRACE_MS must be a non-negative integer (received '${raw}')`,
      500,
      { value: raw },
    )
  }
  return value
}
