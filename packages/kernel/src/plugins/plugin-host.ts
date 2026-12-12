/**
 * PluginHost: the generic plugin host — lifecycle, registry, hook, capability, action, tool,
 * route, UI, config, document, and task-tracking engine for `definePlugin(ctx)`.
 *
 * External plugin management (scan / load / doctor / reload / install / update / remove) lives in
 * `@helmx/plugin-build` and drives this host only through `managementHost()`; the host itself
 * carries no management policy (dependency direction: kernel never imports plugin-build).
 */
import {
  CONVERSATION_ACTION_GUARD_CAPABILITY_ID,
  HelmxError,
  compareCodeUnit,
  isBuiltinNamespace,
  isCoreNamespace,
  isValidCoreOwnerId,
  type ActionManifest,
  type ConversationActionGuardCapability,
  type ConversationSummary,
  type HookName,
  type HookPayloadMap,
  type HookResult,
  type LocalizedText,
  type MaybePromise,
  type PluginActionContext,
  type PluginBuildProvider,
  type PluginChannelAuthContext,
  type PluginChannelTicketResult,
  type PluginClientBundle,
  type PluginConfigCatalogEntry,
  type PluginConfigFieldSchema,
  type PluginConfigFieldSource,
  type PluginDefinition,
  type PluginDiagnosticError,
  type PluginManagementHost,
  type PluginManifestProjection,
  type PluginPackageRecord,
  type PluginSummary,
  type PluginToolContext,
  type PluginUiContribution,
  type ProvidedCapability,
  type PublicPluginDoc,
  type PublicPluginSessionDoc,
} from '@helmx/protocol';
import { createKeyedMutex } from '@helmx/env-io';
import { createDiagnosticEmitter, type KernelDiagnosticEmitter } from '../runtime/diagnostics.js';
import { createPluginDoctorHost } from './plugin-doctor-host.js';
import { HOOK_ALLOWED_ACTIONS, HookPipeline } from './hooks.js';
import { createPluginManagementHost, type PluginManagementHostDeps } from './plugin-management-host.js';
import { buildPluginConfigCatalogEntry, buildPluginManifestProjection } from './manifest-projection.js';
import { PluginTaskTracker } from './tracking.js';
import { PluginDocRegistry } from './doc-registry.js';
import { PluginKvRegistry } from './kv-registry.js';
import {
  PluginChannelRegistry,
  type ConsumedChannelTicket,
  type PluginChannelConfig,
} from './channel-registry.js';
import { CapabilityServiceRegistry } from './capability-service-registry.js';
import {
  CapabilityRegistry,
  type ActionCallerIdentity,
  type ActionDelegate,
  type CapabilityDescriptor,
  type PluginRouteEntry,
  type RegistrableActionSpec,
  parseQualifiedActionId,
} from './capability-registry.js';
import { UiRegistry } from './ui-registry.js';
import type {
  PluginConfigStore,
  PluginHostOptions,
  PluginState,
} from './types.js';
import { createPluginContext } from './plugin-context.js';
import { assertProviderAvailable } from './provider-coordinator.js';
import {
  assertActive,
  assertContextUsable,
  assertDefinition,
  buildPublicConfig,
  disposePlugins,
  getActiveEnabledPluginIds,
  getIdleActivePluginIds,
  isPluginStateActive,
  resolveEffectiveConfig,
} from './lifecycle-helpers.js';
import { PluginHostGate } from './plugin-host-gate.js';
import { enabledStatesInDependencyOrder, enabledStatesInReconcileOrder } from './plugin-host-deps.js';
import {
  runServicePrepareBarrier,
  runServiceReconcileBarrier,
  runServiceStartBarrier,
  stopEnabledPluginServices,
} from './plugin-host-barrier.js';
import {
  registerFailedPlaceholder,
  removePluginRegistries,
  requirePlugin,
  rollbackIsolatedPlugin,
  summaryWithManagedPackage,
  teardownPluginState,
  type PluginHostRegistries,
} from './plugin-host-transitions.js';
import {
  runDisableTransaction,
  runEnableTransaction,
  runRegisterTransaction,
  runUnregisterTransaction,
  type PluginLifecycleContext,
} from './plugin-host-lifecycle.js';

export interface PluginRegisterOptions {
  enabled?: boolean;
  isolateFailure?: boolean;
  /**
   * Backend TypeScript source root bound to the registered instance lifetime (released on
   * unregister / dispose); supplied by the external plugin loader for normalized directory plugins.
   */
  tsRoot?: string;
  /** Explicit dry-run manifest projection callback (used by `doctorPluginDir` prior to `enabled: false` teardown). */
  onManifestProjected?: (manifest: PluginManifestProjection) => void;
}

export class PluginHost {
  protected plugins = new Map<string, PluginState>();
  /** Reserved `core:*` action owners (kernel-owned; invisible in `list()` / Plugin Center). */
  protected coreOwnerIds = new Set<string>();
  protected pipelines = new Map<HookName, HookPipeline<HookName>>();
  protected tracker = new PluginTaskTracker();
  protected docRegistry: PluginDocRegistry;
  protected kvRegistry: PluginKvRegistry;
  protected channelRegistry: PluginChannelRegistry;
  protected capabilityRegistry = new CapabilityRegistry();
  protected capabilityServiceRegistry = new CapabilityServiceRegistry();
  protected uiRegistry: UiRegistry;
  protected configStore?: PluginConfigStore;
  private configWriteMutex = createKeyedMutex<string>();
  protected disposed = false;
  protected registerSeq = 0;
  protected servicesPrepared = false;
  protected servicesStarted: boolean;
  protected servicesReconciled = false;
  protected preparePromise?: Promise<void>;
  protected startPromise?: Promise<void>;
  protected reconcilePromise?: Promise<void>;
  protected gate = new PluginHostGate();
  /** Managed install record lookup attached by the runtime once the management port exists (decorates `PluginSummary.managed`). */
  private managedRecordOf?: (pluginId: string) => PluginPackageRecord | undefined;
  private managementHostPort?: PluginManagementHost;
  private releaseConversationDeletedListener?: () => void;
  private readonly fallbackEmitDiagnostic: KernelDiagnosticEmitter;

  constructor(protected readonly options: PluginHostOptions) {
    this.configStore = options.config;
    this.fallbackEmitDiagnostic = createDiagnosticEmitter({
      redact: (text) => this.redactProjectionText(text),
    });
    this.uiRegistry = new UiRegistry(options.buildProvider, (id) => this.getPluginLifecycle(id));
    this.servicesStarted = options.deferServices !== true;
    this.servicesPrepared = this.servicesStarted;
    for (const name of Object.keys(HOOK_ALLOWED_ACTIONS) as HookName[]) {
      this.pipelines.set(name, new HookPipeline(name));
    }
    this.docRegistry = new PluginDocRegistry(
      options.docs,
      (pluginId, name, val) => this.emitDocUpdated(pluginId, name, val),
      {
        sessionStore: options.sessionDocs,
        assertConversationExists: (conversationId) => options.host.getConversation(conversationId),
        emitSessionDocUpdated: (doc) => {
          options.host.emitEvent('plugin.session_doc.updated', {
            type: 'plugin.session_doc.updated',
            doc,
          });
        },
        redactText: (text) => this.redactProjectionText(text),
      },
    );
    this.kvRegistry = new PluginKvRegistry(
      options.kv,
      (text) => this.redactProjectionText(text),
      { maxValueBytes: options.maxKvValueBytes },
    );
    this.channelRegistry = new PluginChannelRegistry({
      ...(options.channelTicketTtlMs !== undefined ? { ticketTtlMs: options.channelTicketTtlMs } : {}),
      ...(options.channelNow !== undefined ? { now: options.channelNow } : {}),
    });
  }

  // --- register and lifecycle -------------------------------------------------------

  async register(
    definition: PluginDefinition,
    options: PluginRegisterOptions = {},
  ): Promise<void> {
    this.assertNotDisposed();
    assertDefinition(definition);
    if (isCoreNamespace(definition.id)) {
      throw new HelmxError(
        'invalid_plugin_definition',
        `Plugin id '${definition.id}' cannot use reserved 'core:' namespace`,
        400,
        { pluginId: definition.id },
      );
    }
    const seq = ++this.registerSeq;
    const pluginId = definition.id;
    const isolate = options.isolateFailure === true && !isBuiltinNamespace(pluginId);

    await this.gate.enqueue(pluginId, async () => {
      this.assertNotDisposed();
      await runRegisterTransaction(definition, options, seq, isolate, this.lifecycleContext());
    });
  }

  /**
   * Register a kernel-owned action under the reserved `core:*` namespace: either with a kernel `handler`, or
   * (when `delegate` is given and no handler) as a delegated identity whose execution is a plugin action. The
   * public contract (id / schemas / auth / CLI metadata) stays kernel-declared; availability follows the
   * delegate plugin's lifecycle (disabled -> gone from catalogs, `409 plugin_disabled` on invocation).
   */
  registerCoreAction<TIn, TOut>(
    ownerId: string,
    spec: RegistrableActionSpec<TIn, TOut>,
    options?: { delegate?: ActionDelegate },
  ): void {
    this.assertNotDisposed();
    if (typeof ownerId !== 'string' || !isValidCoreOwnerId(ownerId)) {
      throw new HelmxError(
        'invalid_core_action_owner',
        `Core action ownerId must start with 'core:' and match /^core:[A-Za-z0-9_-]+$/: ${String(ownerId)}`,
        400,
        { ownerId },
      );
    }
    this.capabilityRegistry.registerAction(ownerId, spec, options?.delegate);
    this.coreOwnerIds.add(ownerId);
  }

  registerFailed(spec: {
    id: string;
    name?: LocalizedText;
    description?: LocalizedText;
    version?: string;
    error: PluginDiagnosticError;
  }): void {
    this.assertNotDisposed();
    if (typeof spec.id === 'string' && isCoreNamespace(spec.id)) {
      throw new HelmxError(
        'invalid_plugin_definition',
        `Plugin id '${spec.id}' cannot use reserved 'core:' namespace`,
        400,
        { pluginId: spec.id },
      );
    }
    registerFailedPlaceholder(spec, this.lifecycleContext());
  }

  async unregister(
    pluginId: string,
    options: { force?: boolean; skipInUse?: boolean } = {},
  ): Promise<void> {
    this.assertNotDisposed();
    await this.gate.enqueue(pluginId, async () => {
      this.assertNotDisposed();
      await runUnregisterTransaction(pluginId, options, this.lifecycleContext());
    });
  }

  async enable(pluginId: string): Promise<void> {
    this.assertNotDisposed();
    await this.gate.enqueue(pluginId, async () => {
      this.assertNotDisposed();
      await runEnableTransaction(pluginId, this.lifecycleContext());
    });
  }

  async disable(pluginId: string, options: { force?: boolean } = {}): Promise<void> {
    this.assertNotDisposed();
    await this.gate.enqueue(pluginId, async () => {
      this.assertNotDisposed();
      await runDisableTransaction(pluginId, options, this.lifecycleContext());
    });
  }

  async prepare(): Promise<void> {
    this.assertNotDisposed();
    if (this.servicesStarted || this.servicesPrepared) return;
    if (this.preparePromise) return this.preparePromise;
    const run = this.gate.withWriteLock(async () => {
      if (this.servicesStarted || this.servicesPrepared) return;
      for (const state of this.plugins.values()) {
        state.servicesStopped = false;
      }
      await runServicePrepareBarrier(
        this.plugins,
        enabledStatesInDependencyOrder(this.plugins),
        (state, err) => rollbackIsolatedPlugin(state, err, 'enable', this.lifecycleContext()),
      );
      this.servicesPrepared = true;
    });
    this.preparePromise = run;
    try {
      await run;
    } finally {
      this.preparePromise = undefined;
    }
  }

  async start(): Promise<void> {
    this.assertNotDisposed();
    if (this.servicesStarted) return;
    if (this.startPromise) return this.startPromise;
    const run = this.gate.withWriteLock(async () => {
      if (this.servicesStarted) return;
      for (const state of this.plugins.values()) {
        state.servicesStopped = false;
      }
      try {
        await runServiceStartBarrier(
          this.plugins,
          enabledStatesInDependencyOrder(this.plugins),
          (state, err) => rollbackIsolatedPlugin(state, err, 'enable', this.lifecycleContext()),
        );
      } catch (err) {
        this.servicesPrepared = false;
        throw err;
      }
      this.servicesPrepared = true;
      this.servicesStarted = true;
    });
    this.startPromise = run;
    try {
      await run;
    } finally {
      this.startPromise = undefined;
    }
  }

  async reconcile(): Promise<void> {
    this.assertNotDisposed();
    if (this.servicesReconciled) return;
    if (this.reconcilePromise) return this.reconcilePromise;
    const run = this.gate.withWriteLock(async () => {
      if (this.servicesReconciled) return;
      if (!this.servicesStarted) {
        throw new HelmxError(
          'plugin_host_not_started',
          'Cannot run PluginHost.reconcile() before PluginHost.start() has started services',
          409,
        );
      }
      await runServiceReconcileBarrier(
        this.plugins,
        enabledStatesInReconcileOrder(this.plugins),
        (state, err) => rollbackIsolatedPlugin(state, err, 'enable', this.lifecycleContext()),
      );
      this.servicesReconciled = true;
    });
    this.reconcilePromise = run;
    try {
      await run;
    } finally {
      this.reconcilePromise = undefined;
    }
  }

  async stop(): Promise<void> {
    this.assertNotDisposed();
    await this.gate.withWriteLock(async () => {
      if (!this.servicesStarted) {
        this.servicesPrepared = false;
        return;
      }
      const stopping = enabledStatesInDependencyOrder(this.plugins);
      for (const state of stopping) {
        if (state.enabled) {
          state.phase = 'deactivating';
          this.channelRegistry.closePluginSessions(state.definition.id);
        }
      }
      try {
        await stopEnabledPluginServices(stopping);
      } finally {
        for (const state of stopping) {
          if (state.phase === 'deactivating') state.phase = 'idle';
          state.servicesStopped = true;
        }
        this.servicesPrepared = false;
        this.servicesStarted = false;
        this.servicesReconciled = false;
      }
    });
  }

  // --- query and capability manifest -------------------------------------------------------

  list(): PluginSummary[] {
    this.assertNotDisposed();
    return [...this.plugins.values()].map((s) => this.summaryOf(s));
  }

  get(pluginId: string): PluginSummary | undefined {
    this.assertNotDisposed();
    const s = this.plugins.get(pluginId);
    return s ? this.summaryOf(s) : undefined;
  }

  getManifest(pluginId: string): PluginManifestProjection {
    this.assertNotDisposed();
    const s = requirePlugin(this.plugins, pluginId);
    return this.manifestOf(s);
  }

  listManifests(): PluginManifestProjection[] {
    this.assertNotDisposed();
    return [...this.plugins.values()]
      .map((s) => this.manifestOf(s))
      .sort((a, b) => compareCodeUnit(a.id, b.id));
  }

  /** Stably sorted, secret-stripped static config schema catalog for all loaded plugins declaring configSchema. */
  listConfigCatalog(): PluginConfigCatalogEntry[] {
    this.assertNotDisposed();
    const redact = (text: string) => this.redactProjectionText(text);
    const out: PluginConfigCatalogEntry[] = [];
    for (const state of this.plugins.values()) {
      const entry = buildPluginConfigCatalogEntry(state, redact);
      if (entry !== undefined) out.push(entry);
    }
    return out.sort((a, b) => compareCodeUnit(a.pluginId, b.pluginId));
  }

  assertProviderAvailable(pluginId: string): void {
    assertProviderAvailable(this.plugins.get(pluginId), pluginId);
  }

  listTools(conversation?: ConversationSummary): CapabilityDescriptor[] {
    this.assertNotDisposed();
    return this.capabilityRegistry.listTools(getActiveEnabledPluginIds(this.plugins), conversation);
  }

  listRoutes(): PluginRouteEntry[] {
    this.assertNotDisposed();
    return this.capabilityRegistry.listRoutes(getActiveEnabledPluginIds(this.plugins));
  }

  listActions(): ActionManifest[] {
    this.assertNotDisposed();
    const activeIds = getActiveEnabledPluginIds(this.plugins);
    if (this.coreOwnerIds.size === 0) {
      return this.capabilityRegistry.listActions(activeIds);
    }
    return this.capabilityRegistry.listActions([...activeIds, ...this.coreOwnerIds]);
  }

  listUi(): PluginUiContribution[] {
    this.assertNotDisposed();
    return this.uiRegistry.listUi(getActiveEnabledPluginIds(this.plugins));
  }

  /**
   * Issues a resource-bound one-time channel ticket for an active plugin channel after running
   * the plugin's `authorizeTicket(rawScope, authCtx)` callback.
   */
  async issueChannelTicket(
    pluginId: string,
    channelId: string,
    rawScope: unknown,
    authCtx: PluginChannelAuthContext,
  ): Promise<PluginChannelTicketResult> {
    this.assertNotDisposed();
    const state = requirePlugin(this.plugins, pluginId);
    assertActive(state);
    return this.channelRegistry.issueTicket({
      pluginId,
      channelId,
      rawScope,
      authCtx,
      getLifecycle: () => {
        if (this.disposed) return undefined;
        const current = this.plugins.get(pluginId);
        if (current === undefined) return undefined;
        return {
          active: isPluginStateActive(current) && current.servicesStopped !== true,
          epoch: current.epoch,
        };
      },
      tracker: this.tracker,
    });
  }

  /**
   * Atomically consumes a one-time channel ticket, verifying target `(pluginId, channelId)`,
   * expiration, active plugin state, and matching epoch before returning the attachable grant.
   */
  consumeChannelTicket(
    pluginId: string,
    channelId: string,
    ticket: string,
  ): ConsumedChannelTicket {
    this.assertNotDisposed();
    return this.channelRegistry.consumeTicket({
      pluginId,
      channelId,
      ticket,
      getLifecycle: () => {
        if (this.disposed) return undefined;
        const current = this.plugins.get(pluginId);
        if (current === undefined) return undefined;
        return {
          active: isPluginStateActive(current) && current.servicesStopped !== true,
          epoch: current.epoch,
        };
      },
    });
  }

  /** Returns transport-relevant channel configuration (`maxPayloadBytes`) for an active channel, if registered. */
  getChannelConfig(pluginId: string, channelId: string): PluginChannelConfig | undefined {
    this.assertNotDisposed();
    const state = this.plugins.get(pluginId);
    const active = state !== undefined && isPluginStateActive(state) && state.servicesStopped !== true;
    return this.channelRegistry.getChannelConfig(pluginId, channelId, active);
  }

  /**
   * Aggregates optional `nodeBusyReason(nodeId)` hooks across all active plugins' started services
   * (zero plugin-ID hardcoding). Isolates thrown errors or invalid return values per service by
   * emitting a redacted diagnostic and reporting an honest fail-closed busy reason.
   */
  describeNodeBusy(nodeId: string): string | undefined {
    this.assertNotDisposed();
    const reasons: string[] = [];
    for (const [pluginId, state] of this.plugins) {
      if (!isPluginStateActive(state) || state.servicesStopped === true) continue;
      for (const svc of state.services) {
        if (!svc.started || svc.nodeBusyReason === undefined) continue;
        try {
          const reason = svc.nodeBusyReason(nodeId);
          if (reason === undefined) continue;
          if (typeof reason !== 'string') {
            const diagMessage = `Plugin ${pluginId} service ${svc.id} returned invalid nodeBusyReason (${typeof reason})`;
            (this.options.emitDiagnostic ?? this.fallbackEmitDiagnostic)({
              level: 'error',
              source: 'plugins.node_busy',
              message: diagMessage,
            });
            reasons.push(diagMessage);
            continue;
          }
          const trimmed = reason.trim();
          if (trimmed.length > 0) {
            reasons.push(this.redactProjectionText(trimmed));
          }
        } catch (err) {
          const errMessage = err instanceof Error ? err.message : String(err);
          const diagMessage = `Plugin ${pluginId} service ${svc.id} nodeBusyReason check failed: ${errMessage}`;
          (this.options.emitDiagnostic ?? this.fallbackEmitDiagnostic)({
            level: 'error',
            source: 'plugins.node_busy',
            message: diagMessage,
            error: err,
          });
          reasons.push(this.redactProjectionText(diagMessage));
        }
      }
    }
    return reasons.length > 0 ? reasons.join('; ') : undefined;
  }

  /**
   * Collects optional `recoveryNodeIds()` declarations across all active enabled plugins' services
   * (zero plugin-ID hardcoding). Queried after `prepare()` and before the startup `node-join-grace`
   * wait; isolates thrown errors or invalid return shapes per service by emitting a redacted
   * diagnostic (`source: 'plugins.recovery_nodes'`) without crashing startup.
   */
  collectRecoveryNodeIds(): Set<string> {
    this.assertNotDisposed();
    const out = new Set<string>();
    const emit = this.options.emitDiagnostic ?? this.fallbackEmitDiagnostic;
    for (const [pluginId, state] of this.plugins) {
      if (!isPluginStateActive(state) || state.servicesStopped === true) continue;
      for (const svc of state.services) {
        if (svc.recoveryNodeIds === undefined) continue;
        try {
          const raw = svc.recoveryNodeIds();
          if (
            raw === null ||
            raw === undefined ||
            typeof raw === 'string' ||
            typeof (raw as { [Symbol.iterator]?: unknown })[Symbol.iterator] !== 'function'
          ) {
            emit({
              level: 'error',
              source: 'plugins.recovery_nodes',
              message: this.redactProjectionText(
                `Plugin ${pluginId} service ${svc.id} returned invalid recoveryNodeIds (${raw === null ? 'null' : typeof raw})`,
              ),
            });
            continue;
          }
          let invalidElement = false;
          const collected: string[] = [];
          for (const item of raw) {
            if (typeof item !== 'string') {
              invalidElement = true;
              emit({
                level: 'error',
                source: 'plugins.recovery_nodes',
                message: this.redactProjectionText(
                  `Plugin ${pluginId} service ${svc.id} returned non-string element in recoveryNodeIds (${typeof item})`,
                ),
              });
              break;
            }
            const trimmed = item.trim();
            if (trimmed.length > 0) {
              collected.push(trimmed);
            }
          }
          if (!invalidElement) {
            for (const id of collected) out.add(id);
          }
        } catch (err) {
          const errMessage = err instanceof Error ? err.message : String(err);
          emit({
            level: 'error',
            source: 'plugins.recovery_nodes',
            message: this.redactProjectionText(
              `Plugin ${pluginId} service ${svc.id} recoveryNodeIds check failed: ${errMessage}`,
            ),
            error: err,
          });
        }
      }
    }
    return out;
  }

  consumeCapability<T>(capabilityId: string): ReadonlyArray<ProvidedCapability<T>> {
    this.assertNotDisposed();
    return this.capabilityServiceRegistry.consume<T>(
      capabilityId,
      new Set(getActiveEnabledPluginIds(this.plugins)),
    );
  }

  onCapabilityChanged(capabilityId: string, listener: () => void): () => void {
    this.assertNotDisposed();
    return this.capabilityServiceRegistry.onCapabilityChanged(capabilityId, listener);
  }

  getBuildProvider(): PluginBuildProvider | undefined {
    return this.options.buildProvider;
  }

  /**
   * Attach the managed install record lookup of the external plugin management port so summaries
   * and `plugin.changed` events carry `managed` metadata for managed packages.
   */
  attachManagedPackages(lookup: (pluginId: string) => PluginPackageRecord | undefined): void {
    this.managedRecordOf = lookup;
  }

  /**
   * Generic host integration port for external plugin management (`@helmx/plugin-build`): registry
   * operations, in-flight guards, persistent-data purge, and the dry-run doctor host. Mechanism
   * only — management policy never enters this class.
   */
  managementHost(): PluginManagementHost {
    this.assertNotDisposed();
    if (this.managementHostPort === undefined) {
      this.managementHostPort = createPluginManagementHost(this.managementHostDeps());
    }
    return this.managementHostPort;
  }

  private managementHostDeps(): PluginManagementHostDeps {
    return {
      plugins: this.plugins,
      tracker: this.tracker,
      providers: this.options.providers,
      docRegistry: this.docRegistry,
      kvRegistry: this.kvRegistry,
      createDoctorHost: (dataDir) => createPluginDoctorHost(dataDir, this.options.buildProvider),
      host: {
        register: (definition, options) => this.register(definition, options),
        registerFailed: (spec) => this.registerFailed(spec),
        unregister: (pluginId, options) => this.unregister(pluginId, options),
        enable: (pluginId) => this.enable(pluginId),
        list: () => this.list(),
        notifyPluginChanged: (pluginId) => this.notifyPluginChanged(pluginId),
      },
    };
  }

  notifyPluginChanged(pluginId: string): void {
    if (this.disposed) return;
    const state = this.plugins.get(pluginId);
    if (state !== undefined) this.emitPluginChanged(state);
  }

  // --- client.tsx compile artifact and public document ----------------------------------------

  private getPluginLifecycle = (id: string) => {
    const s = this.plugins.get(id);
    if (!s) return undefined;
    return {
      identity: s,
      enabled: isPluginStateActive(s),
      phase: s.phase,
      epoch: s.epoch,
      clientRoot: s.definition.clientRoot,
      prebuiltClientDir: s.definition.prebuiltClientDir,
      npmDependencies: s.definition.npmDependencies,
    };
  };

  async getClientModule(
    pluginId: string,
    moduleRef: string,
    options?: { chunk?: string; hash?: string; metadataOnly?: boolean },
  ): Promise<PluginClientBundle> {
    this.assertNotDisposed();
    return this.uiRegistry.getClientModule(pluginId, moduleRef, {
      chunk: options?.chunk,
      hash: options?.hash,
      metadataOnly: options?.metadataOnly,
      getPluginLifecycle: this.getPluginLifecycle,
      dataDir: this.options.dataDir,
      isDisposed: () => this.disposed,
    });
  }

  getPublicDoc(pluginId: string, name: string): PublicPluginDoc {
    this.assertNotDisposed();
    const state = this.plugins.get(pluginId);
    return this.docRegistry.getPublicDoc(pluginId, name, state !== undefined && isPluginStateActive(state));
  }

  getPublicSessionDoc(pluginId: string, name: string, conversationId: number): PublicPluginSessionDoc {
    this.assertNotDisposed();
    const state = this.plugins.get(pluginId);
    return this.docRegistry.getPublicSessionDoc(pluginId, name, conversationId, state !== undefined && isPluginStateActive(state));
  }

  listPublicDocs(): PublicPluginDoc[] {
    this.assertNotDisposed();
    return this.docRegistry.listPublicDocs(getIdleActivePluginIds(this.plugins));
  }

  // --- Hook / Action / Tool execute --------------------------------------------

  private activeHookParticipants(name: HookName) {
    const pipeline = this.pipelines.get(name);
    if (!pipeline) {
      throw new HelmxError('unknown_hook', `Unknown hook mount point: ${name}`, 400, { hook: name });
    }
    const participants = pipeline.entries().filter((h) => {
      const state = this.plugins.get(h.pluginId);
      return state !== undefined && isPluginStateActive(state);
    });
    return { pipeline, participants };
  }

  async runHook<K extends HookName>(
    name: K,
    payload: HookPayloadMap[K] | (() => MaybePromise<HookPayloadMap[K]>),
  ): Promise<HookResult<HookPayloadMap[K]>> {
    this.assertNotDisposed();
    const { pipeline, participants } = this.activeHookParticipants(name);
    if (participants.length === 0) {
      if (typeof payload === 'function') await payload();
      return { action: 'continue' };
    }
    const snapshot = new Set(participants);
    const label = `hook:${name}`;
    for (const h of participants) this.tracker.begin(h.pluginId, label);
    try {
      const resolvedPayload = typeof payload === 'function' ? await payload() : payload;
      const r = await pipeline.run(resolvedPayload, (h) => snapshot.has(h));
      if (r.isolatedErrors !== undefined && r.isolatedErrors.length > 0) {
        const redact = this.options.redactText ?? ((t: string) => t);
        for (const { pluginId, error } of r.isolatedErrors) {
          this.options.host.emitEvent('notification', {
            type: 'notification',
            level: 'warning',
            title: `plugin ${pluginId} turn compute hook exception`,
            body: redact(error.message),
          });
        }
      }
      if (r.shortCircuit) {
        return r.shortCircuit.action === 'handled'
          ? { action: 'handled', result: r.shortCircuit.result }
          : { action: 'block', reason: r.shortCircuit.reason };
      }
      return { action: 'transform', value: r.finalPayload } as HookResult<HookPayloadMap[K]>;
    } finally {
      for (const h of participants) this.tracker.end(h.pluginId, label);
    }
  }

  async runHookAround(
    name: 'agent_spawn',
    payload: HookPayloadMap['agent_spawn'],
    defaultRun: (finalPayload: HookPayloadMap['agent_spawn']) => Promise<unknown>,
  ): Promise<unknown> {
    this.assertNotDisposed();
    const { pipeline, participants } = this.activeHookParticipants(name);
    const snapshot = new Set(participants);
    const label = `hook:${name}`;
    for (const h of participants) this.tracker.begin(h.pluginId, label);
    try {
      const spawnPipeline = pipeline as unknown as HookPipeline<'agent_spawn'>;
      return await spawnPipeline.runAround(
        payload,
        defaultRun,
        (h: { pluginId: string }) => snapshot.has(h as never),
      );
    } finally {
      for (const h of participants) this.tracker.end(h.pluginId, label);
    }
  }

  static parseQualifiedActionId(qualified: string): { pluginId: string; actionId: string } {
    return parseQualifiedActionId(qualified);
  }

  private getCapabilityExecutionOptions() {
    return {
      assertActive: (pluginId: string) => {
        this.assertNotDisposed();
        if (this.coreOwnerIds.has(pluginId)) return;
        assertActive(requirePlugin(this.plugins, pluginId));
      },
      getConversation: (id: number) => this.options.host.getConversation(id),
      tracker: this.tracker,
      isPluginRegistered: (pluginId: string) => this.plugins.has(pluginId) || this.coreOwnerIds.has(pluginId),
      assertConversationActionGuard: (input: {
        conversationId: number;
        pluginId: string;
        actionId: string;
        idempotent: boolean;
        surface: 'run_action' | 'plugin';
      }) => this.assertConversationActionGuard(input),
    };
  }

  assertConversationActionGuard(input: {
    conversationId: number;
    pluginId: string;
    actionId: string;
    idempotent: boolean;
    surface: 'run_action' | 'plugin';
  }): void {
    this.assertNotDisposed();
    const guards = this.capabilityServiceRegistry.consume<ConversationActionGuardCapability>(
      CONVERSATION_ACTION_GUARD_CAPABILITY_ID,
      new Set(getActiveEnabledPluginIds(this.plugins)),
    );
    for (const provider of guards) {
      if (provider.impl && typeof provider.impl.assertActionAllowed === 'function') {
        provider.impl.assertActionAllowed(input);
      }
    }
  }

  prepareAction(
    pluginId: string,
    actionId: string,
    input: unknown,
    context: PluginActionContext = {},
    caller: ActionCallerIdentity = { surface: 'http' },
  ): { idempotent: boolean } {
    this.assertNotDisposed();
    return this.capabilityRegistry.prepareAction(
      pluginId,
      actionId,
      input,
      context,
      { ...this.getCapabilityExecutionOptions(), caller },
    );
  }

  async invokeAction(
    pluginId: string,
    actionId: string,
    input: unknown,
    context: PluginActionContext = {},
    caller: ActionCallerIdentity = { surface: 'http' },
  ): Promise<unknown> {
    this.assertNotDisposed();
    return this.capabilityRegistry.invokeAction(
      pluginId,
      actionId,
      input,
      context,
      { ...this.getCapabilityExecutionOptions(), caller },
    );
  }

  async executeTool(name: string, input: unknown, context: PluginToolContext): Promise<unknown> {
    this.assertNotDisposed();
    return this.capabilityRegistry.executeTool(
      name,
      input,
      context,
      this.getCapabilityExecutionOptions(),
    );
  }

  // --- config ----------------------------------------------------------------

  getConfig(pluginId: string): Record<string, unknown> {
    this.assertNotDisposed();
    const state = this.plugins.get(pluginId);
    const stored = this.configStore ? this.configStore.get(pluginId) : {};
    if (!state) return { ...stored };
    return this.effectiveConfigOf(state, stored);
  }

  getConfigSchema(pluginId: string): Record<string, PluginConfigFieldSchema> {
    this.assertNotDisposed();
    const state = requirePlugin(this.plugins, pluginId);
    return state.configSchema ? { ...state.configSchema } : {};
  }

  /** config field source mapping: configured (disk explicit) / default (schema fallback) / unset. */
  getConfigSources(pluginId: string): Record<string, PluginConfigFieldSource> {
    this.assertNotDisposed();
    const schema = requirePlugin(this.plugins, pluginId).configSchema ?? {};
    const stored = this.configStore ? this.configStore.get(pluginId) : {};
    const sources: Record<string, PluginConfigFieldSource> = {};
    for (const [key, field] of Object.entries(schema)) {
      const has = Object.hasOwn(stored, key) && stored[key] !== undefined;
      const configured =
        field.secret === true
          ? has && typeof stored[key] === 'string' && (stored[key] as string).length > 0
          : has;
      if (configured) sources[key] = 'configured';
      else if (field.default !== undefined) sources[key] = 'default';
      else sources[key] = 'unset';
    }
    return sources;
  }

  async setConfig(pluginId: string, value: Record<string, unknown>): Promise<void> {
    this.assertNotDisposed();
    requirePlugin(this.plugins, pluginId);
    const store = this.configStore;
    if (!store) {
      throw new HelmxError(
        'config_store_unavailable',
        'PluginHost has no persistent PluginConfigStore wired; modifying plugin config is not supported',
        501,
        { pluginId },
      );
    }
    return this.configWriteMutex.run(pluginId, async () => {
      this.assertNotDisposed();
      const state = requirePlugin(this.plugins, pluginId);
      const schema = state.configSchema ?? {};
      await store.set(pluginId, value, schema);
      if (!this.disposed && this.plugins.get(pluginId) === state) {
        this.emitPluginChanged(state);
      }
    });
  }

  // --- disposal and in-flight task tracking ---------------------------------------------------

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const releaseConvDeleted = this.releaseConversationDeletedListener;
    this.releaseConversationDeletedListener = undefined;
    releaseConvDeleted?.();
    await this.gate.drain();
    const statesSnapshot = [...this.plugins.values()];
    try {
      await disposePlugins(
        this.plugins,
        (state) => teardownPluginState(state, { stopServices: true }, this.registries()),
        this.tracker,
        (id) => removePluginRegistries(id, this.registries()),
      );
    } finally {
      this.servicesPrepared = false;
      this.servicesStarted = false;
      this.servicesReconciled = false;
      for (const coreOwnerId of this.coreOwnerIds) {
        this.tracker.removePlugin(coreOwnerId);
        this.capabilityRegistry.removePlugin(coreOwnerId);
      }
      this.coreOwnerIds.clear();
      this.channelRegistry.dispose();
      for (const state of statesSnapshot) {
        const release = state.releaseTsRoot;
        state.releaseTsRoot = undefined;
        release?.();
      }
    }
  }

  beginSpawnTask(pluginId: string, spawnId: string): void { this.tracker.begin(pluginId, `spawn:${spawnId}`); }
  endSpawnTask(pluginId: string, spawnId: string): void { this.tracker.end(pluginId, `spawn:${spawnId}`); }
  beginTask(pluginId: string, label: string): void { this.tracker.begin(pluginId, label); }
  endTask(pluginId: string, label: string): void { this.tracker.end(pluginId, label); }
  withTask<T>(pluginId: string, label: string, fn: () => Promise<T>): Promise<T> { return this.tracker.withTask(pluginId, label, fn); }
  activeTaskCount(pluginId: string): number { this.assertNotDisposed(); return this.tracker.activeCount(pluginId); }

  // --- protected helpers ----------------------------------------------------------------------

  protected registries(): PluginHostRegistries {
    return {
      pipelines: this.pipelines,
      capabilityRegistry: this.capabilityRegistry,
      capabilityServiceRegistry: this.capabilityServiceRegistry,
      uiRegistry: this.uiRegistry,
      docRegistry: this.docRegistry,
      channelRegistry: this.channelRegistry,
    };
  }

  protected lifecycleContext(): PluginLifecycleContext {
    return {
      ...this.registries(),
      plugins: this.plugins,
      tracker: this.tracker,
      configStore: this.configStore,
      dataDir: this.options.dataDir,
      host: this.options.host,
      providers: this.options.providers,
      buildProvider: this.options.buildProvider,
      servicesStarted: this.servicesStarted,
      servicesReconciled: this.servicesReconciled,
      redactText: (text) => this.redactProjectionText(text),
      emitPluginChanged: (state) => this.emitPluginChanged(state),
      emitDiagnostic: this.options.emitDiagnostic ?? this.fallbackEmitDiagnostic,
      createPluginContext: (state, epoch) => this.createContext(state, epoch),
      getPluginLifecycle: this.getPluginLifecycle,
      ensureTransientSessionDocListener: (pluginId) => this.ensureTransientSessionDocCleanupListener(pluginId),
      isDisposed: () => this.disposed,
    };
  }

  private createContext(state: PluginState, epoch: number) {
    return createPluginContext({
      state,
      epoch,
      pipelines: this.pipelines,
      capabilityRegistry: this.capabilityRegistry,
      capabilityServiceRegistry: this.capabilityServiceRegistry,
      uiRegistry: this.uiRegistry,
      docRegistry: this.docRegistry,
      kvRegistry: this.kvRegistry,
      channelRegistry: this.channelRegistry,
      configStore: this.configStore,
      getActivePluginIds: () => new Set(getActiveEnabledPluginIds(this.plugins)),
      hostDeps: {
        backend: this.options.host,
        tracker: this.tracker,
        options: this.options,
        plugins: this.plugins,
        list: () => this.list(),
        listUi: () => this.listUi(),
        listActions: () => this.listActions(),
        invokeAction: (target, action, input, ctx) =>
          this.invokeAction(target, action, input, ctx, { surface: 'plugin', callerPluginId: state.definition.id }),
        prepareAction: (target, action, input, ctx) =>
          this.prepareAction(target, action, input, ctx, { surface: 'plugin', callerPluginId: state.definition.id }),
        assertContextUsable: (s, ep, what) => this.assertContextUsable(s, ep, what),
      },
      assertNotDisposed: () => this.assertNotDisposed(),
      assertContextUsable: (s, ep, what) => this.assertContextUsable(s, ep, what),
      isRegisteredState: (s) => this.plugins.get(s.definition.id) === s,
    });
  }

  private assertContextUsable(state: PluginState, epoch: number, what: string): void {
    assertContextUsable(state, epoch, what, this.plugins.get(state.definition.id), this.disposed);
  }

  private emitDocUpdated(pluginId: string, name: string, value: unknown): void {
    const doc: PublicPluginDoc = { pluginId, name, value };
    this.options.host.emitEvent('plugin.doc.updated', { type: 'plugin.doc.updated', doc });
  }

  private effectiveConfigOf(
    state: PluginState,
    stored: Record<string, unknown> = this.configStore ? this.configStore.get(state.definition.id) : {},
  ): Record<string, unknown> {
    return resolveEffectiveConfig(state.configSchema, stored);
  }

  private redactProjectionText(text: string): string {
    const redactedByHost = this.options.host.redact(text);
    return this.options.redactText ? this.options.redactText(redactedByHost) : redactedByHost;
  }

  private manifestOf(state: PluginState): PluginManifestProjection {
    return buildPluginManifestProjection({
      state,
      capabilityRegistry: this.capabilityRegistry,
      uiRegistry: this.uiRegistry,
      docRegistry: this.docRegistry,
      redactText: (text) => this.redactProjectionText(text),
    });
  }

  private summaryOf(state: PluginState): PluginSummary {
    const publicConfig = buildPublicConfig(
      state,
      this.effectiveConfigOf(state),
      (text) => this.redactProjectionText(text),
    );
    return summaryWithManagedPackage(
      state,
      this.capabilityRegistry,
      this.uiRegistry,
      this.managedRecordOf,
      publicConfig,
    );
  }

  private ensureTransientSessionDocCleanupListener(pluginId: string): void {
    if (this.disposed || this.releaseConversationDeletedListener !== undefined) return;
    if (!this.docRegistry.hasTransientSessionDocs(pluginId)) return;
    this.releaseConversationDeletedListener = this.options.host.onEvent(
      'conversation.deleted',
      (event) => {
        if (this.disposed) return;
        const conversationId = (event as { conversationId?: unknown } | undefined)?.conversationId;
        if (typeof conversationId === 'number' && Number.isSafeInteger(conversationId)) {
          this.docRegistry.deleteConversation(conversationId);
        }
      },
    );
  }

  protected emitPluginChanged(state: PluginState): void {
    this.options.host.emitEvent('plugin.changed', {
      type: 'plugin.changed',
      plugin: this.summaryOf(state),
      ui: isPluginStateActive(state) ? this.uiRegistry.getUiByPlugin(state.definition.id) : [],
    });
  }

  protected assertNotDisposed(): void {
    if (this.disposed) {
      throw new HelmxError('plugin_host_disposed', 'PluginHost has already been disposed', 409);
    }
  }
}
