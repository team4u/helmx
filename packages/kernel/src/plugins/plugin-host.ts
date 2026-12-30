/**
 * PluginHost: generic plugin host — lifecycle, registry, hook, capability, action, tool,
 * route, UI, config, document, and task-tracking engine for `definePlugin(ctx)`.
 */
import { createKeyedMutex } from '@helmx/env-io';
import {
  errorMessageOf,
  CONVERSATION_ACTION_GUARD_CAPABILITY_ID,
  conversationResource, CORE_CONVERSATION_REF_PROVIDER, RECEIPT_GUARD_CAPABILITY_ID, type ReceiptGuard, type ReceiptRead,
  CONVERSATION_MEMBERSHIP_CAPABILITY_ID,
  type ConversationMembershipCapability,
  CONVERSATION_TOOL_POLICY_CAPABILITY_ID,
  type ConversationInit,
  CONTENT_PROTECTION_CAPABILITY_ID, type ContentProtection,
  HelmxError,
  compareCodeUnit,
  isBuiltinNamespace,
  isCoreNamespace,
  isPlainObject,
  isValidCoreOwnerId,
  ownValue,
  pluginConfigMetadata,
  pluginConfigProperties,
  resolveConversationToolPolicy,
  resolvePluginConfig,
  s,
  type ActionManifest,
  type ResourceRef,
  type ResourceTick,
  type ConversationActionGuardCapability,
  type ConversationSummary,
  type ConversationToolPolicy,
  type ConversationToolPolicyCapability,
  type HookName,
  type HookPayloadMap,
  type HookResult,
  type LocalizedText,
  type MaybePromise,
  type PluginActionContext,
  type PreparedPluginAction,
  type PluginActionSpec,
  type PluginBuildProvider,
  type PluginDoctorHost,
  type PluginChannelAuthContext,
  type PluginChannelTicketResult,
  type PluginClientBundle,
  type PluginConfigCatalogEntry,
  type JsonSchema,
  type PluginConfigSources,
  type PluginDefinition,
  type PluginDiagnosticError,
  type PluginManagementHost,
  type PluginMutationOptions,
  type PluginManifestProjection,
  type PluginPackageRecord,
  type PluginSummary,
  type PluginToolContext,
  type PluginUiContribution,
  type ProvidedCapability,
  type PublicPluginDoc,
  type PublicPluginSessionDoc,
} from '@helmx/protocol';
import { createDiagnosticEmitter, type KernelDiagnosticEmitter } from '../runtime/diagnostics.js';
import {
  CapabilityRegistry,
  allowsAction,
  assertActionPolicy,
  assertScopeAllows,
  parseQualifiedActionId,
  type ActionCallerIdentity,
  type CapabilityDescriptor,
  type PluginRouteEntry,
} from './capability-registry.js';
import { CapabilityServiceRegistry } from './capability-service-registry.js';
import { PluginChannelRegistry, type ConsumedChannelTicket, type PluginChannelConfig } from './channel-registry.js';
import { PluginDocRegistry } from './doc-registry.js';
import { HOOK_ALLOWED_ACTIONS, HookPipeline, type RegisteredHook } from './hooks.js';
import { PluginKvRegistry } from './kv-registry.js';
import { createPluginContext } from './plugin-context.js';
import { doctorHostOptions } from './plugin-doctor-host.js';
import { enabledStatesInDependencyOrder, enabledStatesInReconcileOrder, getActiveEnabledPluginIds, isPluginStateActive } from './plugin-host-deps.js';
import { buildPluginConfigCatalogEntry, buildPluginManifestProjection, buildPluginSummary, readPluginConfig } from './plugin-projections.js';
import { assertProviderAvailable } from './plugin-providers.js';
import { InvocationScope } from './invocation.js';
import { guardConversationAccess } from '../runtime/conversation-service/resource-access.js';
import { ConversationInventory } from '../runtime/conversation-visibility.js';
import { PluginHostGate } from './plugin-host-gate.js';
import {
  assertActive,
  assertPluginIdle,
  assertPluginOptional,
  disposePlugins,
  preparePluginDefinition,
  registerFailedPlaceholder,
  requirePlugin,
  rollbackIsolatedPlugin,
  deactivatePlugin,
  runEnableTransaction,
  runRegisterTransaction,
  runServiceBarrier,
  stopEnabledPluginServices,
  type PluginHostRegistries,
  type PluginLifecycleContext,
} from './plugin-lifecycle.js';
import { holdTask, PluginTaskTracker } from './tracking.js';
import type { PluginConfigStore, PluginHostOptions, PluginState } from './types.js';
import { UiRegistry } from './ui-registry.js';

export interface PluginRegisterOptions extends PluginMutationOptions {
  /** Composition-root policy. Never read from a plugin definition or persisted config. */
  required?: boolean;
  enabled?: boolean;
  isolateFailure?: boolean;
  tsRoot?: string;
  onManifestProjected?: (manifest: PluginManifestProjection) => void;
}

const SCHEMA_WITHOUT_CONFIG = s.object({});

export class PluginHost {
  readonly inventory = new ConversationInventory();
  protected plugins = new Map<string, PluginState>();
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
  private managedRecordOf?: (pluginId: string) => PluginPackageRecord | undefined;
  private managementHostPort?: PluginManagementHost;
  private releaseConversationDeletedListener?: () => void;
  private conversationProjectionVersion = 0;
  private membershipVersion = 0;
  get conversationMembershipRevision(): number { return this.membershipVersion; }
  get conversationProjectionRevision(): number { return this.conversationProjectionVersion; }
  private readonly fallbackEmitDiagnostic: KernelDiagnosticEmitter;
  private readonly invocation: InvocationScope;

  constructor(protected readonly options: PluginHostOptions) {
    this.configStore = options.config;
    this.invocation = new InvocationScope(options.host.resourceAccess);
    this.fallbackEmitDiagnostic = createDiagnosticEmitter({ redact: (text) => this.redactProjectionText(text) });
    this.uiRegistry = new UiRegistry(options.buildProvider, (id) => this.getPluginLifecycle(id));
    this.servicesStarted = options.deferServices !== true;
    this.servicesPrepared = this.servicesStarted;
    for (const name of Object.keys(HOOK_ALLOWED_ACTIONS) as HookName[]) this.pipelines.set(name, new HookPipeline(name));
    this.docRegistry = new PluginDocRegistry(
      options.docs,
      (pluginId, name, value) => {
        if (this.plugins.get(pluginId)?.conversationGroups?.some(group => group.doc === name) ||
            this.uiRegistry.usesConversationActivityDoc(pluginId, name)) this.conversationProjectionVersion += 1;
        options.host.emitEvent('plugin.doc.updated', { type: 'plugin.doc.updated', doc: { pluginId, name, value } satisfies PublicPluginDoc });
      },
      {
        sessionStore: options.sessionDocs,
        isPluginActive: pluginId => {
          const state = this.plugins.get(pluginId);
          return state !== undefined && isPluginStateActive(state);
        },
        encryption: options.encryption,
        contextId: options.sessionContextId,
        assertConversationExists: (id) => options.host.getConversation(id),
        assertSessionDocWritable: (pluginId, name, id) => {
          if (this.plugins.get(pluginId)?.conversationGroups?.some(group => group.membershipDoc === name)) {
            options.assertMembershipWritable?.(id);
          }
        },
        emitSessionDocUpdated: (doc) => {
          if (this.plugins.get(doc.pluginId)?.conversationGroups?.some(g => g.membershipDoc === doc.name)) {
            this.conversationProjectionVersion += 1;
            this.membershipVersion += 1;
            this.invocation.recordTransfer(doc.pluginId, doc.conversationId);
            options.host.emitEvent('conversation.upsert', options.host.getConversation(doc.conversationId));
          }
          options.host.emitEvent('plugin.session_doc.updated', { type: 'plugin.session_doc.updated', doc });
        },
        redactText: (text) => this.redactProjectionText(text),
      },
    );
    this.kvRegistry = new PluginKvRegistry(options.kv, (text) => this.redactProjectionText(text), { maxValueBytes: options.maxKvValueBytes });
    this.channelRegistry = new PluginChannelRegistry({
      ...(options.channelTicketTtlMs !== undefined ? { ticketTtlMs: options.channelTicketTtlMs } : {}),
      ...(options.channelNow !== undefined ? { now: options.channelNow } : {}),
    });
  }

  // --- register and lifecycle ---

  async register(input: PluginDefinition, options: PluginRegisterOptions = {}): Promise<void> {
    this.assertNotDisposed();
    const definition = preparePluginDefinition(input);
    if (isCoreNamespace(definition.id)) {
      throw new HelmxError('invalid_plugin_definition', `Plugin id '${definition.id}' cannot use reserved 'core:' namespace`, 400, { pluginId: definition.id });
    }
    const builtin = isBuiltinNamespace(definition.id);
    const required = Object.hasOwn(options, 'required') && options.required;
    if (required !== undefined && (typeof required !== 'boolean' || (required && !builtin))) {
      throw new HelmxError('invalid_plugin_definition', `Only built-in plugins can be required: ${definition.id}`, 400, { pluginId: definition.id });
    }
    const seq = ++this.registerSeq;
    const registration = { ...options, required: required === true, isolateFailure: !builtin && options.isolateFailure === true };
    return this.enqueue(definition.id, ctx => runRegisterTransaction(definition, registration, seq, ctx));
  }

  registerCoreAction<TIn, TOut>(ownerId: string, spec: PluginActionSpec<TIn, TOut>): void {
    this.assertNotDisposed();
    if (typeof ownerId !== 'string' || !isValidCoreOwnerId(ownerId)) {
      throw new HelmxError('invalid_core_action_owner', `Core action ownerId must start with 'core:' and match /^core:[A-Za-z0-9_-]+$/: ${String(ownerId)}`, 400, { ownerId });
    }
    this.capabilityRegistry.registerAction(ownerId, spec);
    this.coreOwnerIds.add(ownerId);
  }

  registerFailed(spec: { id: string; name?: LocalizedText; description?: LocalizedText; version?: string; error: PluginDiagnosticError }): void {
    this.assertNotDisposed();
    if (typeof spec.id === 'string' && isCoreNamespace(spec.id)) {
      throw new HelmxError('invalid_plugin_definition', `Plugin id '${spec.id}' cannot use reserved 'core:' namespace`, 400, { pluginId: spec.id });
    }
    registerFailedPlaceholder(spec, this.lifecycleContext());
  }

  private async enqueue(pluginId: string, operation: (ctx: PluginLifecycleContext) => Promise<void>): Promise<void> {
    this.assertNotDisposed();
    await this.gate.enqueue(pluginId, () => {
      this.assertNotDisposed();
      return operation(this.lifecycleContext());
    });
  }

  unregister(pluginId: string, options: PluginMutationOptions & { force?: boolean; skipInUse?: boolean } = {}): Promise<void> {
    return this.enqueue(pluginId, ctx => deactivatePlugin(pluginId, 'unregister', options, ctx));
  }

  enable(pluginId: string, options: PluginMutationOptions = {}): Promise<void> {
    return this.enqueue(pluginId, ctx => runEnableTransaction(pluginId, ctx, options.assertBeforeCommit));
  }

  disable(pluginId: string, options: PluginMutationOptions & { force?: boolean } = {}): Promise<void> {
    return this.enqueue(pluginId, ctx => deactivatePlugin(pluginId, 'disable', options, ctx));
  }

  prepare(): Promise<void> { return this.runBarrier('prepare'); }
  start(): Promise<void> { return this.runBarrier('start'); }
  reconcile(): Promise<void> { return this.runBarrier('reconcile'); }

  private async runBarrier(stage: 'prepare' | 'start' | 'reconcile'): Promise<void> {
    this.assertNotDisposed();
    const done = () => stage === 'prepare' ? this.servicesStarted || this.servicesPrepared
      : stage === 'start' ? this.servicesStarted : this.servicesReconciled;
    const pending = `${stage}Promise` as const;
    if (done()) return;
    if (this[pending]) return this[pending];
    const run = this.gate.withWriteLock(async () => {
      if (done()) return;
      if (stage === 'reconcile') {
        if (!this.servicesStarted) {
          throw new HelmxError('plugin_host_not_started', 'Cannot run PluginHost.reconcile() before PluginHost.start() has started services', 409);
        }
      } else {
        for (const state of this.plugins.values()) state.servicesStopped = false;
      }
      try {
        const order = stage === 'reconcile' ? enabledStatesInReconcileOrder : enabledStatesInDependencyOrder;
        await runServiceBarrier(stage, this.plugins, order(this.plugins), (s, err) => rollbackIsolatedPlugin(s, err, 'enable', this.lifecycleContext()));
      } catch (err) {
        if (stage === 'start') this.servicesPrepared = false;
        throw err;
      }
      if (stage === 'reconcile') this.servicesReconciled = true;
      else this.servicesPrepared = true;
      if (stage === 'start') this.servicesStarted = true;
    });
    this[pending] = run;
    try { await run; } finally { this[pending] = undefined; }
  }

  async stop(): Promise<void> {
    this.assertNotDisposed();
    await this.gate.withWriteLock(async () => {
      if (!this.servicesStarted) { this.servicesPrepared = false; return; }
      const stopping = enabledStatesInDependencyOrder(this.plugins);
      for (const state of stopping) {
        if (state.enabled) { state.phase = 'deactivating'; this.channelRegistry.closePluginSessions(state.definition.id); }
      }
      try { await stopEnabledPluginServices(stopping); } finally {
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

  // --- queries & manifests ---

  list(): PluginSummary[] { this.assertNotDisposed(); return [...this.plugins.values()].map((s) => this.summaryOf(s)); }
  get(pluginId: string): PluginSummary | undefined { this.assertNotDisposed(); const s = this.plugins.get(pluginId); return s ? this.summaryOf(s) : undefined; }
  getManifest(pluginId: string): PluginManifestProjection { this.assertNotDisposed(); return this.manifestOf(requirePlugin(this.plugins, pluginId)); }
  listManifests(): PluginManifestProjection[] {
    this.assertNotDisposed();
    return [...this.plugins.values()].map((s) => this.manifestOf(s)).sort((a, b) => compareCodeUnit(a.id, b.id));
  }
  listConfigCatalog(): PluginConfigCatalogEntry[] {
    this.assertNotDisposed();
    const redact = (t: string) => this.redactProjectionText(t);
    const out: PluginConfigCatalogEntry[] = [];
    for (const s of this.plugins.values()) { const entry = buildPluginConfigCatalogEntry(s, redact); if (entry) out.push(entry); }
    return out.sort((a, b) => compareCodeUnit(a.pluginId, b.pluginId));
  }
  assertProviderAvailable(pluginId: string): void { assertProviderAvailable(this.plugins.get(pluginId), pluginId); }
  contentProtection(): ContentProtection | undefined {
    this.assertNotDisposed();
    let owner: string | undefined;
    for (const state of this.plugins.values()) {
      if (!state.definition.protectsContent || !state.enabled) continue;
      if (owner || !isPluginStateActive(state) || state.servicesStopped) {
        throw new HelmxError('content_protection_unavailable', 'Content protection needs one active provider. Nothing was sent.', 503);
      }
      owner = state.definition.id;
    }
    if (!owner) return undefined;
    const providers = this.consumeCapability<ContentProtection>(CONTENT_PROTECTION_CAPABILITY_ID);
    const provider = providers[0];
    if (providers.length !== 1 || provider?.pluginId !== owner || typeof provider.impl.capture !== 'function' ||
        typeof provider.impl.request !== 'function' || typeof provider.impl.authorize !== 'function') {
      throw new HelmxError('content_protection_unavailable', 'Content protection is unavailable. Nothing was sent.', 503);
    }
    return provider.impl;
  }
  requiresHostTools(conversationId: number): boolean {
    return this.capabilityServiceRegistry.some<ConversationToolPolicyCapability>(CONVERSATION_TOOL_POLICY_CAPABILITY_ID, ({ pluginId, impl }) => {
      const state = this.plugins.get(pluginId);
      return state !== undefined && isPluginStateActive(state) && impl.appliesTo(conversationId);
    });
  }
  toolPolicy(conversationId: number): ConversationToolPolicy | undefined {
    const providers = this.consumeCapability<ConversationToolPolicyCapability>(CONVERSATION_TOOL_POLICY_CAPABILITY_ID);
    return resolveConversationToolPolicy(providers, conversationId);
  }
  listTools(conversation?: ConversationSummary): CapabilityDescriptor[] {
    this.assertNotDisposed();
    return this.capabilityRegistry.listTools(getActiveEnabledPluginIds(this.plugins), conversation, conversation && this.toolPolicy(conversation.id));
  }
  listRoutes(): PluginRouteEntry[] { this.assertNotDisposed(); return this.capabilityRegistry.listRoutes(getActiveEnabledPluginIds(this.plugins)); }
  getActionPresentation(pluginId: string, actionId: string) {
    this.assertNotDisposed();
    const state = this.plugins.get(pluginId);
    if (this.coreOwnerIds.has(pluginId) || (state && isPluginStateActive(state))) return this.capabilityRegistry.getActionPresentation(pluginId, actionId);
  }
  listActions(conversationId?: number): ActionManifest[] {
    this.assertNotDisposed();
    const activeIds = getActiveEnabledPluginIds(this.plugins);
    const actions = this.capabilityRegistry.listActions(this.coreOwnerIds.size === 0 ? activeIds : [...activeIds, ...this.coreOwnerIds]);
    const policy = conversationId === undefined ? undefined : this.toolPolicy(conversationId);
    return actions.filter(action => this.invocation.permits(action.pluginId, action.id) && (!policy || allowsAction(policy, action)));
  }
  activePluginIds(): string[] { this.assertNotDisposed(); return getActiveEnabledPluginIds(this.plugins); }
  listUi(): PluginUiContribution[] { return this.uiRegistry.listUi(this.activePluginIds()); }

  private channelLifecycleOf(pluginId: string) {
    if (this.disposed) return undefined;
    const current = this.plugins.get(pluginId);
    return current ? { active: isPluginStateActive(current) && current.servicesStopped !== true, epoch: current.epoch } : undefined;
  }

  async issueChannelTicket(pluginId: string, channelId: string, rawScope: unknown, authCtx: PluginChannelAuthContext): Promise<PluginChannelTicketResult> {
    this.assertNotDisposed();
    assertActive(requirePlugin(this.plugins, pluginId));
    return this.channelRegistry.issueTicket({ pluginId, channelId, rawScope, authCtx, getLifecycle: () => this.channelLifecycleOf(pluginId), tracker: this.tracker });
  }

  consumeChannelTicket(pluginId: string, channelId: string, ticket: string): ConsumedChannelTicket {
    this.assertNotDisposed();
    return this.channelRegistry.consumeTicket({ pluginId, channelId, ticket, getLifecycle: () => this.channelLifecycleOf(pluginId) });
  }

  getChannelConfig(pluginId: string, channelId: string): PluginChannelConfig | undefined {
    this.assertNotDisposed();
    const state = this.plugins.get(pluginId);
    return this.channelRegistry.getChannelConfig(pluginId, channelId, state !== undefined && isPluginStateActive(state) && state.servicesStopped !== true);
  }

  describeNodeBusy(nodeId: string): string | undefined {
    this.assertNotDisposed();
    const emit = this.options.emitDiagnostic ?? this.fallbackEmitDiagnostic;
    const reasons: string[] = [];
    for (const [pluginId, state] of this.plugins) {
      if (!isPluginStateActive(state) || state.servicesStopped === true) continue;
      for (const svc of state.services) {
        if (!svc.started || svc.nodeBusyReason === undefined) continue;
        try {
          const reason = svc.nodeBusyReason(nodeId);
          if (reason === undefined) continue;
          if (typeof reason !== 'string') {
            const msg = `Plugin ${pluginId} service ${svc.id} returned invalid nodeBusyReason (${typeof reason})`;
            emit({ level: 'error', source: 'plugins.node_busy', message: msg });
            reasons.push(msg);
            continue;
          }
          const trimmed = reason.trim();
          if (trimmed.length > 0) reasons.push(this.redactProjectionText(trimmed));
        } catch (err) {
          const msg = `Plugin ${pluginId} service ${svc.id} nodeBusyReason check failed: ${errorMessageOf(err)}`;
          emit({ level: 'error', source: 'plugins.node_busy', message: msg, error: err });
          reasons.push(this.redactProjectionText(msg));
        }
      }
    }
    return reasons.length > 0 ? reasons.join('; ') : undefined;
  }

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
          if (raw === null || raw === undefined || typeof raw === 'string' || typeof (raw as { [Symbol.iterator]?: unknown })[Symbol.iterator] !== 'function') {
            emit({ level: 'error', source: 'plugins.recovery_nodes', message: this.redactProjectionText(`Plugin ${pluginId} service ${svc.id} returned invalid recoveryNodeIds (${raw === null ? 'null' : typeof raw})`) });
            continue;
          }
          let invalid = false;
          const collected: string[] = [];
          for (const item of raw) {
            if (typeof item !== 'string') {
              invalid = true;
              emit({ level: 'error', source: 'plugins.recovery_nodes', message: this.redactProjectionText(`Plugin ${pluginId} service ${svc.id} returned non-string element in recoveryNodeIds (${typeof item})`) });
              break;
            }
            if (item.trim()) collected.push(item.trim());
          }
          if (!invalid) for (const id of collected) out.add(id);
        } catch (err) {
          emit({ level: 'error', source: 'plugins.recovery_nodes', message: this.redactProjectionText(`Plugin ${pluginId} service ${svc.id} recoveryNodeIds check failed: ${errorMessageOf(err)}`), error: err });
        }
      }
    }
    return out;
  }

  consumeCapability<T>(capabilityId: string): ReadonlyArray<ProvidedCapability<T>> {
    this.assertNotDisposed();
    return this.capabilityServiceRegistry.consume<T>(capabilityId, new Set(getActiveEnabledPluginIds(this.plugins)));
  }

  onCapabilityChanged(capabilityId: string, listener: () => void): () => void {
    this.assertNotDisposed();
    return this.capabilityServiceRegistry.onCapabilityChanged(capabilityId, listener);
  }

  getBuildProvider(): PluginBuildProvider | undefined { return this.options.buildProvider; }
  attachManagedPackages(lookup: (pluginId: string) => PluginPackageRecord | undefined): void { this.managedRecordOf = lookup; }

  managementHost(): PluginManagementHost {
    this.assertNotDisposed();
    return (this.managementHostPort ??= {
      register: async (definition, options = {}) => {
        if (Object.hasOwn(options, 'required') || (typeof definition?.id === 'string' && isBuiltinNamespace(definition.id))) {
          throw new HelmxError('invalid_plugin_definition', 'External registration cannot declare a required or built-in plugin', 400, { pluginId: definition.id });
        }
        const { enabled, isolateFailure, tsRoot, assertBeforeCommit } = options;
        await this.register(definition, { enabled, isolateFailure, tsRoot, assertBeforeCommit });
      },
      registerFailed: (spec) => this.registerFailed(spec),
      unregister: (pluginId, options) => this.unregister(pluginId, options),
      enable: (pluginId) => this.enable(pluginId),
      list: () => this.list(),
      notifyPluginChanged: (pluginId) => this.notifyPluginChanged(pluginId),
      assertPluginUpdateIdle: (pluginId) => {
        const state = requirePlugin(this.plugins, pluginId);
        assertPluginIdle(state, this.tracker, this.options.providers);
      },
      purgePluginPersistentData: async (pluginId) => {
        assertPluginOptional(pluginId, this.plugins.get(pluginId), 'unregister');
        await Promise.all([this.docRegistry.purgePlugin(pluginId), this.kvRegistry.purgePlugin(pluginId)]);
      },
      createDoctorHost: (dataDir) => createPluginDoctorHost(dataDir, this.options.buildProvider),
    });
  }

  notifyPluginChanged(pluginId: string): void {
    if (this.disposed) return;
    const state = this.plugins.get(pluginId);
    if (state !== undefined) this.emitPluginChanged(state);
  }

  // --- client modules & docs ---

  private getPluginLifecycle = (id: string) => {
    const s = this.plugins.get(id);
    return s
      ? { identity: s, enabled: isPluginStateActive(s), phase: s.phase, epoch: s.epoch, clientRoot: s.definition.clientRoot, prebuiltClientDir: s.definition.prebuiltClientDir, clientEntries: s.definition.clientEntries, npmDependencies: s.definition.npmDependencies }
      : undefined;
  };

  getClientModule(pluginId: string, moduleRef: string, options?: { chunk?: string; hash?: string; metadataOnly?: boolean }): Promise<PluginClientBundle> {
    this.assertNotDisposed();
    return this.uiRegistry.getClientModule(pluginId, moduleRef, {
      chunk: options?.chunk, hash: options?.hash, metadataOnly: options?.metadataOnly,
      getPluginLifecycle: this.getPluginLifecycle, dataDir: this.options.dataDir, isDisposed: () => this.disposed,
    });
  }

  capturePublicDoc(doc: PublicPluginDoc): () => boolean {
    return this.docRegistry.capturePublicDoc(doc);
  }

  projectPublicDoc<T extends PublicPluginDoc>(doc: T): T {
    this.assertNotDisposed();
    assertActive(requirePlugin(this.plugins, doc.pluginId));
    return this.docRegistry.projectPublicDoc(doc);
  }

  getPublicDoc(pluginId: string, name: string): PublicPluginDoc {
    this.assertNotDisposed();
    const s = this.plugins.get(pluginId);
    return this.docRegistry.getPublicDoc(pluginId, name, s !== undefined && isPluginStateActive(s));
  }

  getPublicSessionDoc(pluginId: string, name: string, conversationId: number, options?: { snapshot?: boolean }): PublicPluginSessionDoc {
    this.assertNotDisposed();
    const s = this.plugins.get(pluginId);
    const doc = this.docRegistry.getPublicSessionDoc(pluginId, name, conversationId, s !== undefined && isPluginStateActive(s), options?.snapshot);
    if (!options?.snapshot) this.assertConversationAccess(conversationId, 'read');
    return doc;
  }

  listPublicDocs(): PublicPluginDoc[] { this.assertNotDisposed(); return this.docRegistry.listPublicDocs(getActiveEnabledPluginIds(this.plugins)); }

  // --- hooks, actions, tools ---

  hasGroupMembership(conversationId: number): boolean {
    for (const [pluginId, state] of this.plugins) {
      if (!state.conversationGroups) continue;
      for (const { membershipDoc } of state.conversationGroups) {
        // Registration requires a durable session store. Never invoke a disabled plugin to read it.
        if (membershipDoc && this.options.sessionDocs!.get(pluginId, membershipDoc, conversationId) !== undefined) return true;
      }
    }
    return false;
  }

  conversationGroupMembershipReader(pluginId: string, name: string, view: 'authoritative' | 'public' = 'authoritative'): ((id: number) => string | null) | undefined {
    const state = this.plugins.get(pluginId);
    const group = state && isPluginStateActive(state) && state.conversationGroups?.find(g => g.doc === name);
    if (!group || !group.membershipDoc || !group.membershipField) return;
    const { membershipDoc, membershipField } = group;
    const store = this.options.sessionDocs!;
    return id => {
      const raw = store.get(pluginId, membershipDoc, id);
      if (raw === undefined) return null;
      const invalid = () => new HelmxError('conversation_directory_unavailable', `Invalid membership for ${pluginId}/${name} at conversation #${id}`, 409, { pluginId, name, conversationId: id });
      let record: unknown;
      try { record = JSON.parse(raw); }
      catch { throw invalid(); }
      if (view === 'public') {
        record = this.projectPublicDoc({ pluginId, name: membershipDoc, conversationId: id, value: record }).value;
        if (record === null) return null;
      }
      const value = isPlainObject(record) && ownValue(record, membershipField);
      if (typeof value !== 'string' || !value.trim()) throw invalid();
      return value;
    };
  }

  readConversationGroupMemberships(pluginId: string, name: string, conversationIds: readonly number[]) {
    const read = this.conversationGroupMembershipReader(pluginId, name, 'public');
    if (!read) throw new HelmxError('conversation_directory_unavailable', `Point membership reads are unavailable for ${pluginId}/${name}`, 409, { pluginId, name });
    return { items: conversationIds.map(conversationId => {
      let conversation: ConversationSummary;
      try { conversation = this.options.host.getConversation(conversationId); }
      catch (error) {
        if (!(error instanceof HelmxError) || error.code !== 'not_found') throw error;
        return { conversationId, status: 'missing' as const };
      }
      this.assertConversationAccess(conversationId, 'read');
      if (conversation.parentConversationId !== undefined) return { conversationId, status: 'child' as const };
      return { conversationId, status: 'known' as const, groupId: read(conversationId) };
    }) };
  }

  private matchesGroup(pluginId: string, name: string, conversationId: number, scopeId: string): boolean {
    const read = this.conversationGroupMembershipReader(pluginId, name);
    if (read) return read(conversationId) === scopeId;
    const doc = this.getPublicDoc(pluginId, name).value;
    if (!isPlainObject(doc) || !isPlainObject(doc.byConversation)) {
      throw new HelmxError('input_blocked', `Invalid conversation group directory ${pluginId}/${name}. Refresh before sending.`, 409);
    }
    const actual = ownValue(doc.byConversation, String(conversationId));
    return actual === scopeId;
  }

  private conversationInitializer() {
    const owner = this.capabilityServiceRegistry.conversationInitializer();
    if (!owner) return;
    const state = this.plugins.get(owner.pluginId);
    if (state && isPluginStateActive(state)) return owner;
  }

  inDefaultGroup(conversationId: number): boolean {
    const owner = this.conversationInitializer();
    if (!owner) return false;
    const { pluginId, impl } = owner;
    return !!this.plugins.get(pluginId)?.conversationGroups?.some(({ doc, membershipDoc }) =>
      membershipDoc && this.conversationGroupMembershipReader(pluginId, doc)?.(conversationId) === impl.defaultGroupId);
  }

  initializeConversation(init: ConversationInit, sourceConversationId?: number) {
    const owner = this.conversationInitializer();
    if (init.scope !== undefined && (!init.scope?.id || !init.scope.pluginId)) {
      throw new HelmxError('validation_error', 'A conversation scope requires pluginId and id', 400);
    }
    if (init.workspaceId !== undefined && (init.cwd !== undefined || init.nodeId !== undefined)) {
      throw new HelmxError('validation_error', 'workspaceId is mutually exclusive with nodeId and cwd', 400);
    }
    if (!owner) {
      if (init.scope !== undefined || init.workspaceId !== undefined) throw new HelmxError('conversation_directory_unavailable', 'No conversation initializer is available', 409);
      return;
    }
    const { pluginId, impl } = owner;
    if (init.scope && init.scope.pluginId !== pluginId) throw new HelmxError('conversation_directory_unavailable', `Unknown conversation scope provider ${init.scope.pluginId}`, 409);
    const state = this.getPluginLifecycle(pluginId);
    const plan = impl.resolve({ init, sourceConversationId });
    const name = plan?.membership?.name;
    const field = state?.identity.conversationGroups?.find(group => group.membershipDoc === name)?.membershipField;
    const invalid = () => new HelmxError('invalid_conversation_initializer', `Invalid root membership from ${pluginId}`, 500);
    if (!state?.enabled || !name || !field || !isPlainObject(plan.membership.value) ||
      typeof plan.reserve !== 'function') throw invalid();
    const json = this.docRegistry.encodeMembership(pluginId, name, plan.membership.value);
    const id = JSON.parse(json)[field];
    if (typeof id !== 'string' || !id.trim() || id !== plan.membership.value[field] ||
      (sourceConversationId === undefined && id !== (init.scope?.id ?? impl.defaultGroupId))) throw invalid();
    return {
      profileId: plan.profileId, nodeId: plan.nodeId, cwd: plan.cwd,
      membership: { pluginId, name, json },
      reserve: (conversationId: number) => {
        const current = this.getPluginLifecycle(pluginId);
        if (!current?.enabled || current.identity !== state.identity || current.epoch !== state.epoch || owner !== this.conversationInitializer()) {
          throw new HelmxError('conversation_directory_unavailable', `Conversation initializer ${pluginId} changed during creation`, 409);
        }
        const settle = plan.reserve(conversationId);
        if (typeof settle !== 'function') {
          void Promise.resolve(settle).catch(() => {});
          throw invalid();
        }
        return (committed: boolean) => {
          const emit = this.options.emitDiagnostic ?? this.fallbackEmitDiagnostic;
          const failed = (error: unknown) => emit({ level: 'error', source: 'plugins.conversation_initializer', message: `Failed to settle ${pluginId} registration for #${conversationId}`, error });
          try {
            const result: unknown = settle(committed);
            if (result instanceof Promise) void result.catch(failed);
          } catch (error) { failed(error); }
        };
      },
    };
  }

  private conversationRoot(id: number): number {
    const visited = new Set<number>();
    let root = this.options.host.getConversation(id);
    while (root.parentConversationId !== undefined) {
      if (visited.has(root.id)) throw new HelmxError('conversation_parent_cycle', `Parent cycle at conversation #${id}`, 409);
      visited.add(root.id);
      root = this.options.host.getConversation(root.parentConversationId);
    }
    return root.id;
  }

  assertConversationGroupScope(id: number, scope: string): number {
    const conflict = () => new HelmxError('conversation_scope_changed', `Conversation #${id} is outside the requested scope`, 409, { conversationId: id, scope });
    const rootId = this.conversationRoot(id);
    for (const [pluginId, state] of this.plugins) {
      if (!isPluginStateActive(state)) continue;
      for (const { doc } of state.conversationGroups ?? []) {
        const prefix = `${this.redactProjectionText(`groups:${pluginId}/${doc}`)}/`;
        if (!scope.startsWith(prefix)) continue;
        const groupId = scope.slice(prefix.length);
        const read = this.conversationGroupMembershipReader(pluginId, doc);
        if (read) {
          if (read(rootId) === (groupId || null)) return rootId;
          throw conflict();
        }
        const catalog = this.getPublicDoc(pluginId, doc).value;
        if (!isPlainObject(catalog) || !Array.isArray(catalog.groups) || !isPlainObject(catalog.byConversation)) throw conflict();
        const membership = ownValue(catalog.byConversation, String(rootId));
        if (groupId ? membership === groupId && catalog.groups.some(group => isPlainObject(group) && group.id === groupId) : membership === undefined) return rootId;
        throw conflict();
      }
    }
    throw conflict();
  }

  /** Check the draft scope before any hook can consume the input and again at admission. */
  guardInputScopes(conversationId: number, meta: Record<string, unknown>): (() => void) | undefined {
    const checks: Array<() => void> = [];
    let rootId: number | undefined;
    // A tool or a channel can send without a draft. Pin its current root across async input hooks too.
    const owner = this.conversationInitializer();
    const expected = owner && meta[owner.pluginId];
    if (owner && !(isPlainObject(expected) && Object.hasOwn(expected, 'scopeId'))) {
      const { pluginId } = owner;
      rootId ??= this.conversationRoot(conversationId);
      const group = this.plugins.get(pluginId)?.conversationGroups?.find(g => g.membershipField);
      const read = group && this.conversationGroupMembershipReader(pluginId, group.doc);
      const scopeId = read?.(rootId);
      if (!scopeId) throw new HelmxError('conversation_directory_unavailable', `Missing root membership for ${pluginId}`, 409);
      meta = { ...meta, [pluginId]: { scopeId } };
    }
    for (const [pluginId, value] of Object.entries(meta)) {
      if (!isPlainObject(value) || !Object.hasOwn(value, 'scopeId')) continue;
      const { scopeId } = value;
      if (typeof scopeId !== 'string' || !scopeId.trim()) {
        throw new HelmxError('input_blocked', `Invalid scopeId for ${pluginId}`, 400);
      }
      const provider = this.getPluginLifecycle(pluginId);
      const docs = provider?.identity.conversationGroups;
      const unavailable = () => new HelmxError('input_blocked', `Conversation groups unavailable for ${pluginId}. Refresh before sending.`, 409);
      if (!provider?.enabled || !docs?.length) throw unavailable();
      rootId ??= this.conversationRoot(conversationId);
      const id = rootId;
      checks.push(() => {
        const current = this.getPluginLifecycle(pluginId);
        if (!current?.enabled || current.identity !== provider.identity || current.epoch !== provider.epoch ||
          owner && pluginId === owner.pluginId && owner !== this.conversationInitializer()) throw unavailable();
        const matches = ({ doc }: { doc: string }) => this.matchesGroup(pluginId, doc, id, scopeId);
        const confirmed = docs.some(matches);
        if (!confirmed) throw new HelmxError('input_blocked', `Conversation ${conversationId} does not belong to the requested group for ${pluginId}. Refresh before sending.`, 409);
      });
    }
    if (!checks.length) return;
    const validate = () => { for (const check of checks) check(); };
    validate();
    return validate;
  }

  private async withHooks<K extends HookName, T>(
    name: K,
    run: (pipeline: HookPipeline<K>, snapshot: ReadonlySet<RegisteredHook<K>>) => Promise<T>,
  ): Promise<T> {
    this.assertNotDisposed();
    const pipeline = this.pipelines.get(name) as HookPipeline<K> | undefined;
    if (!pipeline) throw new HelmxError('unknown_hook', `Unknown hook mount point: ${name}`, 400, { hook: name });
    // Pin hook identities and their owners before awaiting even a lazy payload.
    const participants = pipeline.entries().filter(({ pluginId }) => {
      const state = this.plugins.get(pluginId);
      return state && isPluginStateActive(state);
    });
    const releases = participants.map(h => holdTask(this.tracker, h.pluginId, `hook:${name}`));
    try { return await run(pipeline, new Set(participants)); }
    finally { for (const release of releases) release(); }
  }

  runHook<K extends HookName>(name: K, payload: HookPayloadMap[K] | (() => MaybePromise<HookPayloadMap[K]>)): Promise<HookResult<HookPayloadMap[K]>> {
    return this.withHooks<K, HookResult<HookPayloadMap[K]>>(name, async (pipeline, snapshot) => {
      const resolvedPayload = typeof payload === 'function' ? await payload() : payload;
      if (!snapshot.size) return { action: 'continue' };
      const r = await pipeline.run(resolvedPayload, h => snapshot.has(h));
      if (r.isolatedErrors?.length) {
        const redact = this.options.redactText ?? ((t: string) => t);
        for (const { pluginId, error } of r.isolatedErrors) {
          this.options.host.emitEvent('notification', { type: 'notification', level: 'warning', title: `plugin ${pluginId} turn compute hook exception`, body: redact(error.message) });
        }
      }
      if (r.shortCircuit) {
        return r.shortCircuit.action === 'handled' ? { action: 'handled', result: r.shortCircuit.result } : { action: 'block', reason: r.shortCircuit.reason };
      }
      return { action: 'transform', value: r.finalPayload };
    });
  }

  runHookAround(
    name: 'agent_spawn',
    payload: HookPayloadMap['agent_spawn'],
    defaultRun: (finalPayload: HookPayloadMap['agent_spawn']) => Promise<unknown>,
  ): Promise<unknown> {
    return this.withHooks(name, (pipeline, snapshot) => pipeline.runAround(payload, defaultRun, h => snapshot.has(h)));
  }

  static parseQualifiedActionId(qualified: string): { pluginId: string; actionId: string } { return parseQualifiedActionId(qualified); }

  withInvocation<T>(caller: ActionCallerIdentity, conversationId: number | undefined, operation: () => T): T {
    this.assertNotDisposed();
    return this.invocation.run(caller, conversationId, operation);
  }

  conversationQuerySubjects(): readonly string[] {
    return this.invocation.readSubjects();
  }

  conversationQueryRecorder() {
    return this.invocation.readRecorder();
  }

  resolveConversationMembership(id: number) {
    const owner = this.conversationInitializer();
    if (!owner) return;
    const matches = this.consumeCapability<ConversationMembershipCapability>(CONVERSATION_MEMBERSHIP_CAPABILITY_ID)
      .filter(p => p.pluginId === owner.pluginId);
    if (matches.length !== 1) throw new HelmxError('conversation_directory_unavailable', 'Missing or ambiguous membership provider', 409);
    const provider = matches[0]!.impl;
    // Parent traversal must use the internal projection: the public summary is itself authorized here.
    const rootConversationId = this.conversationRoot(id);
    const record = provider.resolveRootMembership(rootConversationId);
    if (record?.owner?.provider !== owner.pluginId || !Number.isSafeInteger(record.generation) || record.generation < 1) {
      throw new HelmxError('invalid_conversation_membership', `Invalid membership for conversation #${id}`, 500);
    }
    return { ...record, rootConversationId, provider };
  }

  assertConversationAccess(id: number, tick: ResourceTick, conversationId?: number): void {
    const chain = [conversationResource(id)];
    const membership = this.resolveConversationMembership(id);
    if (membership) chain.push(membership.owner);
    this.assertResourceAccess(chain, tick, conversationId);
  }

  assertResourceAccess(chain: readonly ResourceRef[], tick: ResourceTick, conversationId?: number): void {
    this.assertNotDisposed();
    this.invocation.assertAccess(chain, tick, conversationId);
  }

  private receiptGuard(provider: string) {
    return this.consumeCapability<ReceiptGuard>(RECEIPT_GUARD_CAPABILITY_ID).find(p => p.pluginId === provider)?.impl;
  }

  private describeRead(chain: readonly ResourceRef[], subjects: readonly string[]): ReceiptRead {
    const first = chain[0]!;
    const membership = first.provider === CORE_CONVERSATION_REF_PROVIDER && first.kind === 'conversation'
      ? this.resolveConversationMembership(Number(first.id)) : undefined;
    return {
      chain: chain.map(({ provider, kind, id }) => ({ provider, kind, id })), subjects,
      ...(membership && { membership: { root: membership.rootConversationId, generation: membership.generation } }),
      ...(this.receiptGuard(first.provider) && { guarded: true as const }),
    };
  }

  // Only a membership write by this journaled action can advance its preflight reads.
  // Concurrent moves and round trips must still invalidate the old evidence.
  private afterTransfer(pluginId: string, read: ReceiptRead): ReceiptRead {
    const before = read.membership!;
    const current = this.resolveConversationMembership(before.root);
    if (current?.owner.provider !== pluginId || current.generation !== before.generation + 1 || current.rootConversationId !== before.root) return read;
    return this.describeRead([read.chain[0]!, current.owner], read.subjects);
  }

  private checkReceiptRead(read: ReceiptRead, verified: Map<string, Set<string>>) {
    const { chain, subjects, membership } = read;
    this.invocation.run({ surface: 'plugin' }, undefined, () => {
      this.assertResourceAccess(chain, 'read');
      const first = chain[0]!;
      if (first.provider === CORE_CONVERSATION_REF_PROVIDER && first.kind === 'conversation') {
        const current = this.resolveConversationMembership(Number(first.id));
        if (current?.generation !== membership?.generation || current?.rootConversationId !== membership?.root) {
          throw new HelmxError('project_membership_conflict', 'Receipt conversation has moved', 409);
        }
      }
      if (read.guarded) {
        const guard = this.receiptGuard(first.provider);
        const key = JSON.stringify([first.provider, subjects]);
        const checked = verified.get(key) ?? new Set<string>();
        verified.set(key, checked);
        if (!guard || guard.assertCurrent(chain, checked) !== undefined) throw new HelmxError('resource_changed', 'Resource guard unavailable', 409);
      }
    }, { subjects, query: true });
  }

  private capabilityExecOpts() {
    return {
      assertActive: (pluginId: string) => {
        this.assertNotDisposed();
        if (!this.coreOwnerIds.has(pluginId)) assertActive(requirePlugin(this.plugins, pluginId));
      },
      getConversation: (id: number) => this.options.host.getConversation(id),
      isCoreOperation: (id: string) => this.coreOwnerIds.has(id),
      tracker: this.tracker,
      assertResourceAccess: (chain: readonly ResourceRef[], tick: ResourceTick) => this.assertResourceAccess(chain, tick),
      isPluginRegistered: (pluginId: string) => this.plugins.has(pluginId) || this.coreOwnerIds.has(pluginId),
      toolPolicy: (id: number) => this.toolPolicy(id),
      assertConversationActionGuard: (input: Parameters<ConversationActionGuardCapability['assertActionAllowed']>[0]) =>
        this.assertConversationActionGuard(input),
    };
  }

  assertConversationActionGuard(input: Parameters<ConversationActionGuardCapability['assertActionAllowed']>[0]): void {
    // Process routes can check discovery and admission without invoking the action registry.
    const binding = this.capabilityRegistry.getActionBinding(input.pluginId, input.actionId);
    const qualifiedId = `${input.pluginId}.${input.actionId}`;
    assertScopeAllows(input.pluginId, `Action ${qualifiedId}`, binding?.scope, input.conversationId, id => this.options.host.getConversation(id));
    for (const p of this.consumeCapability<ConversationActionGuardCapability>(CONVERSATION_ACTION_GUARD_CAPABILITY_ID)) {
      if (p.impl && typeof p.impl.assertActionAllowed === 'function') p.impl.assertActionAllowed(input);
    }
    const policy = this.toolPolicy(input.conversationId);
    if (policy) assertActionPolicy(policy, binding ?? input, input.conversationId, qualifiedId);
  }

  prepareAction(pluginId: string, actionId: string, input: unknown, context: PluginActionContext = {}, caller: ActionCallerIdentity = { surface: 'http' }): PreparedPluginAction {
    this.assertNotDisposed();
    return this.invocation.run(caller, context.conversationId, (identity, conversationId) => {
      this.invocation.assertAction(pluginId, actionId);
      return this.capabilityRegistry.prepareAction(pluginId, actionId, input, { ...context, conversationId }, { ...this.capabilityExecOpts(), caller: identity });
    }, context.delegation);
  }

  private turnContext(conversationId?: number) {
    const turn = conversationId === undefined ? undefined : this.options.currentTurn?.(conversationId);
    const inputs = turn?.inputs;
    const turnInputs = inputs?.length ? inputs.map(({ id, origin, references }) => ({
      id, origin, ...(references?.length ? { references: structuredClone(references) } : {}),
    })) : undefined;
    const human = turnInputs?.flatMap(input => input.origin === 'human' ? input.references ?? [] : []);
    return { turnInputs, turnReferences: human?.length ? human : undefined, publishTurnReply: turn?.publishTurnReply };
  }

  async invokeAction(pluginId: string, actionId: string, input: unknown, context: PluginActionContext = {}, caller: ActionCallerIdentity = { surface: 'http' }): Promise<unknown> {
    this.assertNotDisposed();
    const modelCall = caller.surface === 'run_action' || caller.authKind === 'process';
    return this.invocation.run(caller, context.conversationId, (identity, conversationId) => {
      this.invocation.assertAction(pluginId, actionId);
      const stamped = { ...context, conversationId, ...this.turnContext(modelCall ? conversationId : undefined) };
      const invoke = (takeReceiptReads?: () => readonly ReceiptRead[]) =>
        this.capabilityRegistry.invokeAction(pluginId, actionId, input, stamped, { ...this.capabilityExecOpts(), caller: identity, takeReceiptReads });
      return context.onCommitted ? this.invocation.journal(pluginId, (chain, subjects) => this.describeRead(chain, subjects), invoke,
        read => this.afterTransfer(pluginId, read)) : invoke();
    }, context.delegation);
  }

  executeTool(name: string, input: unknown, context: PluginToolContext & Pick<PluginActionContext, 'expectedContract'>): Promise<unknown> {
    this.assertNotDisposed();
    const stamped = { ...context, ...this.turnContext(context.conversationId) };
    return this.invocation.run({ surface: 'tool' }, context.conversationId, () =>
      this.capabilityRegistry.executeTool(name, input, stamped, this.capabilityExecOpts()));
  }

  // --- config ---

  getConfig(pluginId: string): Record<string, unknown> {
    this.assertNotDisposed();
    const state = this.plugins.get(pluginId);
    return state ? readPluginConfig(state, this.configStore) : {};
  }

  getConfigSchema(pluginId: string): JsonSchema {
    this.assertNotDisposed();
    return structuredClone(requirePlugin(this.plugins, pluginId).configSchema ?? SCHEMA_WITHOUT_CONFIG);
  }

  getConfigSources(pluginId: string): PluginConfigSources {
    this.assertNotDisposed();
    const schema = requirePlugin(this.plugins, pluginId).configSchema;
    if (!schema) return {};
    const stored = this.configStore?.get(pluginId, schema) ?? {};
    const effective = resolvePluginConfig(schema, stored);
    function sourceTree(group: JsonSchema, raw: unknown, resolved: unknown): PluginConfigSources {
      const sources: PluginConfigSources = {};
      for (const [key, field] of Object.entries(pluginConfigProperties(group) ?? {})) {
        const saved = ownValue(raw, key);
        const value = ownValue(resolved, key);
        if (pluginConfigProperties(field)) {
          sources[key] = sourceTree(field, saved, value);
        } else if (pluginConfigMetadata(field)?.secret === true) {
          sources[key] = typeof saved === 'string' && saved.length > 0 ? 'configured' : 'unset';
        } else {
          sources[key] = saved !== undefined ? 'configured' : value !== undefined ? 'default' : 'unset';
        }
      }
      return sources;
    }
    return sourceTree(schema, stored, effective);
  }

  async setConfig(pluginId: string, value: Record<string, unknown>, { assertBeforeCommit }: PluginMutationOptions = {}): Promise<void> {
    this.assertNotDisposed();
    requirePlugin(this.plugins, pluginId);
    const store = this.configStore;
    if (!store) {
      throw new HelmxError('config_store_unavailable', 'PluginHost has no persistent PluginConfigStore wired; modifying plugin config is not supported', 501, { pluginId });
    }
    return this.configWriteMutex.run(pluginId, async () => {
      this.assertNotDisposed();
      const state = requirePlugin(this.plugins, pluginId);
      assertBeforeCommit?.();
      await store.set(pluginId, value, state.configSchema ?? SCHEMA_WITHOUT_CONFIG, assertBeforeCommit);
      if (!this.disposed && this.plugins.get(pluginId) === state) this.emitPluginChanged(state);
    });
  }

  // --- disposal & tracking ---

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const releaseConvDeleted = this.releaseConversationDeletedListener;
    this.releaseConversationDeletedListener = undefined;
    releaseConvDeleted?.();
    await this.gate.drain();
    const statesSnapshot = [...this.plugins.values()];
    try {
      await disposePlugins(this.lifecycleContext());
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
      for (const state of statesSnapshot) { const r = state.releaseTsRoot; state.releaseTsRoot = undefined; r?.(); }
    }
  }

  beginSpawnTask(pluginId: string, spawnId: string): void { this.tracker.begin(pluginId, `spawn:${spawnId}`); }
  endSpawnTask(pluginId: string, spawnId: string): void { this.tracker.end(pluginId, `spawn:${spawnId}`); }
  beginTask(pluginId: string, label: string): void { this.tracker.begin(pluginId, label); }
  endTask(pluginId: string, label: string): void { this.tracker.end(pluginId, label); }
  withTask<T>(pluginId: string, label: string, fn: () => Promise<T>): Promise<T> { return this.tracker.withTask(pluginId, label, fn); }
  activeTaskCount(pluginId: string): number { this.assertNotDisposed(); return this.tracker.activeCount(pluginId); }

  // --- protected helpers ---

  protected registries(): PluginHostRegistries {
    return {
      pipelines: this.pipelines,
      inventory: this.inventory,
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
      sessionDocs: this.options.sessionDocs,
      dataDir: this.options.dataDir,
      host: this.options.host,
      providers: this.options.providers,
      buildProvider: this.options.buildProvider,
      servicesStarted: this.servicesStarted,
      servicesReconciled: this.servicesReconciled,
      redactText: (t) => this.redactProjectionText(t),
      emitPluginChanged: (s) => this.emitPluginChanged(s),
      emitDiagnostic: this.options.emitDiagnostic ?? this.fallbackEmitDiagnostic,
      createPluginContext: (s, ep) => this.createContext(s, ep),
      getPluginLifecycle: this.getPluginLifecycle,
      ensureTransientSessionDocListener: (id) => this.ensureTransientSessionDocCleanupListener(id),
      isDisposed: () => this.disposed,
    };
  }

  private createContext(state: PluginState, epoch: number) {
    const pluginId = state.definition.id;
    const caller = { surface: 'plugin', callerPluginId: pluginId } as const;
    const sameEpoch = () => this.plugins.get(pluginId) === state && state.epoch === epoch;
    const isCurrent = () => !this.disposed && sameEpoch() && state.phase !== 'deactivating' && !state.servicesStopped && (state.phase === 'defining' || state.enabled);
    return createPluginContext({
      ...this.registries(), state, epoch, kvRegistry: this.kvRegistry,
      configStore: this.configStore, getActivePluginIds: () => new Set(getActiveEnabledPluginIds(this.plugins)),
      hostDeps: {
        isCurrent,
        inStopWindow: () => state.stopWindow && sameEpoch(),
        assertContextUsable: what => {
          this.assertNotDisposed();
          if (!isCurrent()) throw new HelmxError('plugin_context_expired', `Plugin ${pluginId} ${what} has expired (plugin disabled or cycled)`, 409);
        },
        backend: this.options.host, tracker: this.tracker, options: this.options,
        list: () => this.list(), listUi: () => this.listUi(), listActions: () => this.listActions(),
        withConversationQuery: operation => this.invocation.run(caller, undefined, operation),
        captureDelegation: () => this.invocation.capture(pluginId),
        withDelegation: (limit, operation) => this.invocation.run(caller, undefined, operation, limit),
        guardConversationAccess: (id, tick, limit) => this.invocation.run(caller, undefined, () => {
          const captured = this.invocation.capture(pluginId);
          const recheck = guardConversationAccess(this, id, [tick]);
          return () => this.invocation.run(caller, undefined, recheck, captured);
        }, limit),
        assertConversationRead: id => this.invocation.run(caller, undefined, () => this.assertConversationAccess(id, 'read')),
        assertReceiptAccess: (pin, resources, target, id, limit, reads) => this.invocation.run(caller, id, () => {
          this.invocation.assertAction(pin.pluginId, pin.actionId);
          this.options.host.resourceAccess.withReadSnapshot(() => {
            this.capabilityRegistry.assertReceiptAccess(pin, resources, target, this.capabilityExecOpts());
            const verified = new Map<string, Set<string>>();
            for (const read of reads ?? []) this.checkReceiptRead(read, verified);
          });
        }, limit),
        assertResourceAccess: (chain, tick, id, limit) => this.invocation.run(caller, id, () => this.assertResourceAccess(chain, tick, id), limit),
        invokeAction: (t, a, i, c) => this.invokeAction(t, a, i, c, caller),
        prepareAction: (t, a, i, c) => this.prepareAction(t, a, i, c, caller),
      },
      assertNotDisposed: () => this.assertNotDisposed(),
    });
  }

  private redactProjectionText(text: string): string {
    const r = this.options.host.redact(text);
    return this.options.redactText ? this.options.redactText(r) : r;
  }

  private manifestOf(state: PluginState): PluginManifestProjection {
    return buildPluginManifestProjection({
      state, capabilityRegistry: this.capabilityRegistry, uiRegistry: this.uiRegistry,
      docRegistry: this.docRegistry, redactText: (t) => this.redactProjectionText(t),
    });
  }

  private summaryOf(state: PluginState): PluginSummary {
    return buildPluginSummary(state, this.capabilityRegistry, this.uiRegistry, this.configStore, t => this.redactProjectionText(t), this.managedRecordOf);
  }

  private ensureTransientSessionDocCleanupListener(pluginId: string): void {
    if (this.disposed || this.releaseConversationDeletedListener !== undefined || !this.docRegistry.hasTransientSessionDocs(pluginId)) return;
    this.releaseConversationDeletedListener = this.options.host.onEvent('conversation.deleted', (event) => {
      if (this.disposed) return;
      const conversationId = (event as { conversationId?: unknown } | undefined)?.conversationId;
      if (typeof conversationId === 'number' && Number.isSafeInteger(conversationId)) this.docRegistry.deleteConversation(conversationId);
    });
  }

  protected emitPluginChanged(state: PluginState): void {
    this.options.host.emitEvent('plugin.changed', {
      type: 'plugin.changed',
      plugin: this.summaryOf(state),
      ui: isPluginStateActive(state) ? this.uiRegistry.getUiByPlugin(state.definition.id) : [],
    });
  }

  protected assertNotDisposed(): void {
    if (this.disposed) throw new HelmxError('plugin_host_disposed', 'PluginHost has already been disposed', 409);
  }
}

export function createPluginDoctorHost(dataDir: string, buildProvider?: PluginBuildProvider): PluginDoctorHost {
  const host = new PluginHost(doctorHostOptions(dataDir, buildProvider));
  return {
    register: (definition, { onManifestProjected }) => host.register(definition, { enabled: false, onManifestProjected }),
    list: () => host.list(),
    dispose: () => host.dispose(),
  };
}
