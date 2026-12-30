import { mkdirSync } from 'node:fs';
import { registerPluginTsRoot } from '@helmx/env-io';
import {
  HelmxError,
  assertModuleRefShape, errorMessageOf, isAbsoluteTargetPath, isPlainObject,
  parseNonEmptyLocalizedText, parsePluginUiContribution,
  type HelmxPluginContext, type HookName, type LocalizedText,
  type PluginDefinition, type PluginDiagnosticError, type PluginInUseItem, type PluginMutationOptions,
} from '@helmx/protocol';
import { emitDiagnostic, type KernelDiagnosticEmitter } from '../runtime/diagnostics.js';
import { requireCompleteInventory } from '../runtime/conversation-visibility.js';
import type { CapabilityRegistry } from './capability-registry.js';
import type { CapabilityServiceRegistry } from './capability-service-registry.js';
import type { PluginChannelRegistry } from './channel-registry.js';
import type { PluginDocRegistry } from './doc-registry.js';
import type { HookPipeline } from './hooks.js';
import { pluginDataDir } from './plugin-dir-name.js';
import {
  assertDependenciesSatisfied,
  assertNoDependencyCycle,
  assertNoEnabledDependents,
  collectDependents,
  dependencyUsages,
  getActiveEnabledPluginIds,
  PLUGIN_ID_PATTERN,
  markDependentsBroken,
  normalizeDependencies,
  topoSortByDependencies,
} from './plugin-host-deps.js';
import type { PluginRegisterOptions } from './plugin-host.js';
import { buildPluginManifestProjection } from './plugin-projections.js';
import { registerProviders, unregisterProviders } from './plugin-providers.js';
import { toJsonSafeError, type JsonSafeErrorInfo } from './shared.js';
import type { PluginTaskTracker } from './tracking.js';
import type { PluginConfigStore, PluginHostOptions, PluginProviderPort, PluginState } from './types.js';
import type { ClientLifecycleLookup, UiRegistry } from './ui-registry.js';
import { assertUiCompleterActionBindings } from './ui-validation.js';

export function preparePluginDefinition(input: PluginDefinition): PluginDefinition {
  const id = input?.id;
  if (typeof id !== 'string' || !id) throw new HelmxError('invalid_plugin_definition', 'Plugin definition is missing id', 400);
  if (!PLUGIN_ID_PATTERN.test(id)) throw new HelmxError('invalid_plugin_definition', `Plugin id may only contain letters, digits, :, _, or -: ${id}`, 400);
  if (Object.hasOwn(input, 'required')) {
    throw new HelmxError('invalid_plugin_definition', `Plugin ${id} cannot declare required in its definition`, 400, { pluginId: id });
  }
  const definePlugin = input.definePlugin;
  if (typeof definePlugin !== 'function') throw new HelmxError('invalid_plugin_definition', `plugin ${id} missing definePlugin function`, 400);
  // Pin the queue key before registration yields. Class plugins still need their original receiver.
  const def: PluginDefinition = {
    protectsContent: input.protectsContent, enabledByDefault: input.enabledByDefault,
    id, name: input.name, description: input.description, icon: input.icon, version: input.version,
    dependencies: input.dependencies, clientRoot: input.clientRoot, prebuiltClientDir: input.prebuiltClientDir,
    clientEntries: input.clientEntries, npmDependencies: input.npmDependencies, definePlugin: definePlugin.bind(input),
  };
  for (const field of ['name', 'description'] as const) {
    if (def[field] !== undefined && parseNonEmptyLocalizedText(def[field]) === undefined) {
      throw new HelmxError('invalid_plugin_definition', `Plugin ${def.id} ${field} must be display copy (non-empty string or { en, 'zh-CN' } map with non-blank values)`, 400, { pluginId: def.id, field });
    }
  }
  if ((def.protectsContent !== undefined && def.protectsContent !== true) || (def.enabledByDefault !== undefined && def.enabledByDefault !== false)) {
    throw new HelmxError('invalid_plugin_definition', `Invalid content protection or activation declaration for ${id}`, 400);
  }
  def.dependencies = normalizeDependencies(def);
  if (def.clientEntries !== undefined) {
    if (!Array.isArray(def.clientEntries) || def.clientEntries.some((ref) =>
      !isPlainObject(ref) || typeof ref.module !== 'string' || typeof ref.export !== 'string' || !/^[A-Za-z0-9_$]+$/.test(ref.export))) {
      throw new HelmxError('invalid_plugin_definition', `Plugin ${def.id} clientEntries must be an array of { module, export } references`, 400, { pluginId: def.id });
    }
    for (const ref of def.clientEntries) assertModuleRefShape(def.id, ref.module);
  }
  for (const field of ['clientRoot', 'prebuiltClientDir'] as const) {
    const v = def[field];
    if (v !== undefined && (typeof v !== 'string' || !isAbsoluteTargetPath(v) || v.split(/[\\/]/).includes('..'))) {
      throw new HelmxError('invalid_plugin_definition', `Plugin ${def.id} ${field} must be a cross-platform absolute directory path without '..' segments (POSIX /, Windows drive, or UNC)`, 400, { pluginId: def.id, field });
    }
  }
  return def;
}

export function requirePlugin(plugins: ReadonlyMap<string, PluginState>, pluginId: string): PluginState {
  const s = plugins.get(pluginId);
  if (!s) throw new HelmxError('unknown_plugin', `Unregistered plugin: ${pluginId}`, 404, { pluginId });
  return s;
}

export function assertActive(state: PluginState): void {
  if (!state.enabled || state.phase !== 'idle') {
    throw new HelmxError('plugin_disabled', `Plugin ${state.definition.id} is disabled or transitioning`, 409, { pluginId: state.definition.id, phase: state.phase });
  }
  if (state.lastError !== undefined) {
    throw new HelmxError('plugin_disabled', `Plugin ${state.definition.id} is in failed state (${state.lastError.code})`, 409, { pluginId: state.definition.id, status: 'failed', error: state.lastError });
  }
}

export function assertPluginIdle(state: PluginState, tracker: PluginTaskTracker, port?: PluginProviderPort): void {
  const pluginId = state.definition.id;
  assertNoLiveTasks(pluginId, state, tracker);
  if (state.providers.length === 0) return;
  try { port?.assertIdle?.(pluginId); } catch (err) {
    if (err instanceof HelmxError) throw err;
    throw new HelmxError('plugin_has_live_tasks', `Plugin ${pluginId} provider port reported active in-flight tasks: ${errorMessageOf(err)}`, 409, { pluginId, providerIdleCheckError: toJsonSafeError(err) });
  }
}

type ServiceStage = 'prepare' | 'start' | 'reconcile';

function initializationError(state: PluginState, stage: 'define' | 'enable' | ServiceStage, err: unknown): unknown {
  if (!state.required) return err;
  const pluginId = state.definition.id;
  const cause = toJsonSafeError(err);
  return new HelmxError('required_plugin_failed', `Required plugin ${pluginId} failed during ${stage}: ${cause.message}`, 500,
    { pluginId, stage, cause });
}

async function runServiceStage(state: PluginState, stage: ServiceStage): Promise<void> {
  if (stage === 'start') return startServices(state);
  for (const svc of state.services) {
    const fn = svc[stage];
    if (!fn || (stage === 'prepare' ? svc.prepared : !svc.started || svc.reconciled)) continue;
    try {
      await requireCompleteInventory(fn);
      if (stage === 'prepare') svc.prepared = true; else svc.reconciled = true;
    } catch (err) {
      throw err instanceof HelmxError ? err : new HelmxError(`plugin_service_${stage}_failed`, `Plugin ${state.definition.id} service ${svc.id} ${stage} failed: ${errorMessageOf(err)}`, 500, { pluginId: state.definition.id, serviceId: svc.id });
    }
  }
}

async function stopServices(state: PluginState): Promise<Array<{ serviceId: string; error: JsonSafeErrorInfo }>> {
  const errors: Array<{ serviceId: string; error: JsonSafeErrorInfo }> = [];
  for (const svc of state.services.toReversed()) {
    if (!svc.started) continue;
    state.stopWindow = true;
    try { await requireCompleteInventory(() => svc.stop()); }
    catch (err) { errors.push({ serviceId: svc.id, error: toJsonSafeError(err) }); }
    finally { state.stopWindow = false; svc.started = false; svc.reconciled = false; }
  }
  return errors;
}

async function startServices(state: PluginState): Promise<void> {
  try {
    for (const svc of state.services) {
      state.startWindow = true;
      try { await requireCompleteInventory(() => svc.start()); }
      finally { state.startWindow = false; }
      svc.started = true;
    }
  } catch (err) {
    const stopErrors = await stopServices(state);
    if (err instanceof HelmxError) throw stopErrors.length > 0 ? new HelmxError(err.code, err.message, err.status, { ...(err.details as object), stopErrors }) : err;
    throw new HelmxError('plugin_service_start_failed', `Plugin ${state.definition.id} service failed to start: ${errorMessageOf(err)}`, 500, { pluginId: state.definition.id, stopErrors });
  }
}

async function rollbackStartedPlugins(started: PluginState[], err: unknown): Promise<never> {
  const rollbackStopErrors: Array<{ pluginId: string; stopErrors: Array<{ serviceId: string; error: JsonSafeErrorInfo }> }> = [];
  for (const prev of [...started].reverse()) {
    const stopErrors = await stopServices(prev);
    if (stopErrors.length > 0) rollbackStopErrors.push({ pluginId: prev.definition.id, stopErrors });
  }
  if (rollbackStopErrors.length > 0) {
    if (err instanceof HelmxError) throw new HelmxError(err.code, err.message, err.status, { ...((err.details as object) ?? {}), rollbackStopErrors });
    throw new HelmxError('plugin_service_start_failed', `Plugin service failed to start: ${errorMessageOf(err)}`, 500, { rollbackStopErrors });
  }
  throw err;
}

export async function runServiceBarrier(
  stage: ServiceStage,
  plugins: ReadonlyMap<string, PluginState>,
  ordered: PluginState[],
  onIsolatedFailure: (state: PluginState, err: unknown) => Promise<void>,
): Promise<PluginState[]> {
  // Start must prepare the entire set before the first service starts, even without an explicit prepare().
  const states = stage === 'start' ? await runServiceBarrier('prepare', plugins, ordered, onIsolatedFailure) : ordered;
  const completed: PluginState[] = [];
  for (const state of states) {
    if (!state.enabled || (stage === 'reconcile' && state.lastError !== undefined)) continue;
    try {
      assertDependenciesSatisfied(plugins, state.definition.id, state.dependencies);
      await runServiceStage(state, stage);
      completed.push(state);
    } catch (err) {
      if (state.isolateFailure) {
        await onIsolatedFailure(state, err);
        continue;
      }
      const failure = initializationError(state, stage, err);
      if (stage === 'reconcile') throw failure;
      await rollbackStartedPlugins(completed, failure);
    }
  }
  return completed;
}

export async function stopEnabledPluginServices(enabledInOrder: PluginState[]): Promise<void> {
  const errors: Array<{ pluginId: string; error: JsonSafeErrorInfo }> = [];
  for (const state of [...enabledInOrder].reverse()) {
    if (!state.enabled) continue;
    const stopErrors = await stopServices(state);
    if (stopErrors.length > 0) {
      errors.push({
        pluginId: state.definition.id,
        error: toJsonSafeError(new HelmxError('plugin_service_stop_failed', `Failed to stop plugin ${state.definition.id} services during rollback: ${stopErrors.map((e) => e.serviceId).join(', ')}`, 500, { pluginId: state.definition.id, stopErrors })),
      });
    }
  }
  if (errors.length > 0) throw new HelmxError('plugin_service_stop_failed', `Failed to stop plugin services: ${errors.map((e) => e.pluginId).join(', ')}`, 500, { errors });
}

function assertNoLiveTasks(pluginId: string, state: PluginState, tracker: PluginTaskTracker): void {
  const labels: string[] = [];
  for (const svc of state.services) {
    if (!svc.started || !svc.liveTasks) continue;
    let declared: string[];
    try { declared = svc.liveTasks(); } catch (err) {
      throw new HelmxError('plugin_live_tasks_check_failed', `Plugin ${pluginId} service ${svc.id} liveTasks check threw an error; refusing disable/unregister`, 500, { pluginId, serviceId: svc.id, error: toJsonSafeError(err) });
    }
    if (!Array.isArray(declared) || declared.some((i) => typeof i !== 'string')) {
      throw new HelmxError('plugin_live_tasks_check_failed', `Plugin ${pluginId} service ${svc.id} liveTasks must return a string array, got ${Object.prototype.toString.call(declared)}`, 500, { pluginId, serviceId: svc.id, returned: String(declared) });
    }
    labels.push(...declared);
  }
  labels.push(...tracker.activeLabels(pluginId));
  if (labels.length > 0) {
    throw new HelmxError('plugin_has_live_tasks', `Plugin ${pluginId} still has ${labels.length} live task(s) (${labels.join(', ')}); refusing disable/unregister`, 409, { pluginId, activeTasks: labels });
  }
}

export interface PluginHostRegistries {
  pipelines: ReadonlyMap<HookName, HookPipeline<HookName>>;
  capabilityRegistry: CapabilityRegistry;
  capabilityServiceRegistry: CapabilityServiceRegistry;
  uiRegistry: UiRegistry;
  docRegistry: PluginDocRegistry;
  channelRegistry: PluginChannelRegistry;
}

export interface PluginLifecycleContext extends PluginHostRegistries, ClientLifecycleLookup, Pick<PluginHostOptions, 'host' | 'providers' | 'buildProvider' | 'sessionDocs'> {
  plugins: Map<string, PluginState>;
  tracker: PluginTaskTracker;
  configStore?: PluginConfigStore;
  servicesStarted: boolean;
  servicesReconciled: boolean;
  redactText?: (text: string) => string;
  emitPluginChanged: (state: PluginState) => void;
  emitDiagnostic?: KernelDiagnosticEmitter;
  createPluginContext: (state: PluginState, epoch: number) => HelmxPluginContext;
  ensureTransientSessionDocListener?: (pluginId: string) => void;
}

function removePluginRegistries(pluginId: string, r: PluginHostRegistries, notifyCapabilities = true): void {
  r.capabilityRegistry.removePlugin(pluginId);
  const affected = r.capabilityServiceRegistry.removePlugin(pluginId);
  r.uiRegistry.removePlugin(pluginId);
  r.docRegistry.removePlugin(pluginId);
  r.channelRegistry.removePlugin(pluginId);
  if (notifyCapabilities && affected.length > 0) r.capabilityServiceRegistry.notifyChanged(affected);
}

function clearPluginRegistrations(state: PluginState, r: PluginHostRegistries & Pick<PluginLifecycleContext, 'host'>): void {
  const pluginId = state.definition.id;
  if (r.host.skills && Object.hasOwn(r.host.skills, 'forgetManagedOwner')) r.host.skills.forgetManagedOwner?.(pluginId);
  for (const p of r.pipelines.values()) p.removeByPlugin(pluginId);
  state.hooks.clear(); state.services.length = 0; state.providers.length = 0; state.hostReleases.clear();
  removePluginRegistries(pluginId, r, state.enabled);
}

async function teardownPluginState(state: PluginState, r: PluginLifecycleContext): Promise<void> {
  const pluginId = state.definition.id;
  r.channelRegistry.closePluginSessions(pluginId);
  const stopErrors = await stopServices(state);
  const providerErrors = await unregisterProviders(state.providers);
  const releaseErrors: Array<{ error: JsonSafeErrorInfo }> = [];
  try {
    for (const release of [...state.hostReleases]) {
      state.hostReleases.delete(release);
      try { release(); } catch (err) { releaseErrors.push({ error: toJsonSafeError(err) }); }
    }
  } finally { clearPluginRegistrations(state, r); }
  if (stopErrors.length > 0) {
    throw new HelmxError('plugin_service_stop_failed', `Plugin ${pluginId} failed to stop services during cleanup: ${stopErrors.map((e) => e.serviceId).join(', ')}`, 500, {
      pluginId, stopErrors, ...(releaseErrors.length ? { releaseErrors } : {}), ...(providerErrors.length ? { providerErrors } : {}),
    });
  }
  if (providerErrors.length > 0) {
    throw new HelmxError('plugin_provider_unregister_failed', `Plugin ${pluginId} failed to unregister providers during cleanup: ${providerErrors.map((e) => e.providerId).join(', ')}`, 500, { pluginId, providerErrors });
  }
  if (releaseErrors.length > 0) {
    throw new HelmxError('plugin_resource_release_failed', `Plugin ${pluginId} failed to release host resources during cleanup (guards/listeners may remain; check kernel logs)`, 500, { pluginId, releaseErrors });
  }
}

const toDiagError = (err: unknown, stage: PluginDiagnosticError['stage']): PluginDiagnosticError =>
  err instanceof HelmxError
    ? { code: err.code, message: err.message, stage, ...(err.details !== undefined ? { details: err.details as Record<string, unknown> } : {}) }
    : { code: 'plugin_execution_failed', message: errorMessageOf(err), stage };

const attachRollbackError = (err: unknown, rollbackError?: JsonSafeErrorInfo): HelmxError | undefined =>
  err instanceof HelmxError
    ? (rollbackError ? new HelmxError(err.code, err.message, err.status, { ...((err.details as object) ?? {}), rollbackError }) : err)
    : undefined;

function purgePluginEntries(pluginId: string, ctx: PluginLifecycleContext): void {
  const existing = ctx.plugins.get(pluginId);
  const wasEnabled = existing?.enabled === true;
  if (existing?.releaseTsRoot) { const rel = existing.releaseTsRoot; existing.releaseTsRoot = undefined; rel(); }
  ctx.plugins.delete(pluginId);
  ctx.tracker.removePlugin(pluginId);
  removePluginRegistries(pluginId, ctx, wasEnabled);
}

export async function rollbackIsolatedPlugin(state: PluginState, err: unknown, stage: PluginDiagnosticError['stage'], ctx: PluginLifecycleContext): Promise<void> {
  state.phase = 'deactivating';
  try { await teardownPluginState(state, ctx); } catch (rollbackErr) {
    const diag = { level: 'error' as const, source: 'plugins.rollback', message: `isolated teardown failed for ${state.definition.id}`, error: rollbackErr };
    if (ctx.emitDiagnostic) ctx.emitDiagnostic(diag); else emitDiagnostic(undefined, undefined, diag);
  }
  state.enabled = false; state.epoch += 1; state.phase = 'idle'; state.lastError = toDiagError(err, stage);
  ctx.emitPluginChanged(state);
}

async function persistEnabled(store: PluginConfigStore | undefined, state: PluginState, enabled: boolean, assertBeforeCommit?: () => void): Promise<void> {
  assertBeforeCommit?.();
  if (!store?.setEnabled) return;
  try { await store.setEnabled(state.definition.id, enabled, assertBeforeCommit); } catch (err) {
    if (err instanceof HelmxError && err.code === 'resource_forbidden') throw err;
    throw new HelmxError('plugin_enabled_persist_failed', `Failed to persist enablement state for plugin ${state.definition.id}: ${errorMessageOf(err)}`, 500, {
      pluginId: state.definition.id, enabled, persistError: toJsonSafeError(err),
    });
  }
}

function settleLifecycleChanged(state: PluginState, stopError: { err: unknown } | undefined, persistError: { err: unknown } | undefined, emitChanged: () => void): void {
  if (!stopError && !persistError) { emitChanged(); return; }
  let eventError: JsonSafeErrorInfo | undefined;
  try { emitChanged(); } catch (err) { eventError = toJsonSafeError(err); }
  const primary = (stopError ?? persistError)!.err;
  const extras = { ...(stopError && persistError ? { persistError: toJsonSafeError(persistError.err) } : {}), ...(eventError ? { eventError } : {}) };
  if (primary instanceof HelmxError) throw new HelmxError(primary.code, primary.message, primary.status, { ...((primary.details as Record<string, unknown>) ?? {}), ...extras });
  if (persistError && !stopError) {
    throw new HelmxError('plugin_enabled_persist_failed', `Plugin ${state.definition.id} was disabled, but persisting enablement state failed: ${errorMessageOf(persistError.err)}`, 500, {
      pluginId: state.definition.id, persistError: toJsonSafeError(persistError.err), ...(eventError ? { eventError } : {}),
    });
  }
  if (eventError) {
    throw new HelmxError('plugin_changed_emit_failed', `Plugin ${state.definition.id} completed disable/removal, but both service stop and plugin.changed emission failed`, 500, {
      pluginId: state.definition.id, stopError: toJsonSafeError(stopError!.err), ...extras,
    });
  }
  throw primary;
}

export function registerFailedPlaceholder(
  spec: { id: string; name?: LocalizedText; description?: LocalizedText; version?: string; error: PluginDiagnosticError },
  ctx: PluginLifecycleContext,
): void {
  const existing = ctx.plugins.get(spec.id);
  if (existing && !existing.loadFailed) {
    throw new HelmxError('plugin_already_registered', `Plugin ${spec.id} is already registered (conflict with failed placeholder); refusing to overwrite`, 409, { pluginId: spec.id });
  }
  const definition: PluginDefinition = {
    id: spec.id, name: spec.name ?? spec.id,
    ...(spec.description !== undefined ? { description: spec.description } : {}),
    ...(spec.version !== undefined ? { version: spec.version } : {}),
    definePlugin() {},
  };
  const state: PluginState = existing ?? {
    definition, required: false, dependencies: [], enabled: false, phase: 'idle', epoch: 1, dataDir: pluginDataDir(ctx.dataDir, spec.id),
    hooks: new Set(), services: [], providers: [], configSchema: null, humanChannel: null, hostReleases: new Set(), stopWindow: false,
  };
  Object.assign(state, { definition, dependencies: [], enabled: false, phase: 'idle', epoch: state.epoch + 1, humanChannel: null, loadFailed: true, lastError: spec.error });
  clearPluginRegistrations(state, ctx);
  ctx.plugins.set(spec.id, state);
  ctx.emitPluginChanged(state);
}

function checkActivation(state: PluginState, ctx: PluginLifecycleContext, bindings = true): void {
  const pluginId = state.definition.id, activeIds = getActiveEnabledPluginIds(ctx.plugins);
  ctx.uiRegistry.assertCrossPluginUnique(pluginId, activeIds);
  ctx.capabilityRegistry.assertCrossPluginUnique(pluginId, activeIds);
  ctx.capabilityRegistry.assertInterfaceBindings(pluginId, state.dependencies);
  if (!bindings) return;
  assertUiCompleterActionBindings(pluginId, ctx.uiRegistry, ctx.capabilityRegistry, ctx.plugins, true);
  assertDependenciesSatisfied(ctx.plugins, pluginId, state.dependencies);
}

function notifyProvided(state: PluginState, ctx: PluginLifecycleContext): void {
  const provided = ctx.capabilityServiceRegistry.getProvidedCapabilityIds(state.definition.id);
  if (provided.length > 0) ctx.capabilityServiceRegistry.notifyChanged(provided);
}

export async function runRegisterTransaction(definition: PluginDefinition, options: PluginRegisterOptions, seq: number, ctx: PluginLifecycleContext): Promise<void> {
  const pluginId = definition.id;
  if (ctx.plugins.has(pluginId)) throw new HelmxError('plugin_already_registered', `Plugin is already registered: ${pluginId}`, 409, { pluginId });
  const dependencies = [...(definition.dependencies ?? [])];
  assertNoDependencyCycle(ctx.plugins, pluginId, dependencies);

  let persisted: boolean | undefined;
  try { persisted = ctx.configStore?.getEnabled?.(pluginId); } catch (err) {
    if (err instanceof HelmxError) throw err;
    throw new HelmxError('plugin_registration_failed', `Plugin ${pluginId} registration failed while reading persisted enablement state: ${errorMessageOf(err)}`, 500, { pluginId });
  }
  if (persisted !== undefined && typeof persisted !== 'boolean') {
    throw new HelmxError('plugin_enabled_state_invalid', `Plugin ${pluginId} has invalid persisted enablement state (expected boolean, got ${typeof persisted})`, 500, { pluginId, persisted: String(persisted) });
  }
  const required = options.required === true;
  const wantsEnabled = required || (persisted ?? options.enabled ?? definition.enabledByDefault ?? true);
  if (wantsEnabled) assertDependenciesSatisfied(ctx.plugins, pluginId, dependencies);

  options.assertBeforeCommit?.();
  const dataDir = pluginDataDir(ctx.dataDir, pluginId);
  mkdirSync(dataDir, { recursive: true });
  const releaseTsRoot = options.tsRoot !== undefined ? registerPluginTsRoot(options.tsRoot, { transform: ctx.buildProvider?.transformBackendTs }) : undefined;
  const state: PluginState = {
    definition, required, dependencies, enabled: false, phase: 'defining', epoch: 1, dataDir,
    hooks: new Set(), services: [], providers: [], configSchema: null, humanChannel: null,
    hostReleases: new Set(), ...(releaseTsRoot ? { releaseTsRoot } : {}), stopWindow: false, ...(options.isolateFailure ? { isolateFailure: true } : {}),
  };
  ctx.plugins.set(pluginId, state);

  return defineAndActivate(state, ctx, { options, seq, wantsEnabled });
}

export async function runEnableTransaction(pluginId: string, ctx: PluginLifecycleContext, assertBeforeCommit?: () => void): Promise<void> {
  assertBeforeCommit?.();
  const state = requirePlugin(ctx.plugins, pluginId);
  if (state.enabled) return;
  if (state.loadFailed === true) {
    throw new HelmxError('plugin_load_failed', `Plugin ${pluginId} failed to load (${state.lastError?.message ?? 'unknown error'}); fix plugin source and reload or restart Hub`, 409, { pluginId, error: state.lastError });
  }
  assertDependenciesSatisfied(ctx.plugins, pluginId, state.dependencies);
  return defineAndActivate(state, ctx, undefined, assertBeforeCommit);
}

function resolveConversationGroups(pluginId: string, ctx: PluginHostRegistries): PluginState['conversationGroups'] {
  const groups = ctx.uiRegistry.getUiByPlugin(pluginId).flatMap(item => {
    const ui = parsePluginUiContribution(item);
    if (ui?.surface !== 'sidebar.item' || !ui.spec.conversationGroups) return [];
    const { doc, membershipDoc, membershipField } = ui.spec.conversationGroups;
    if (membershipDoc && !ctx.docRegistry.listPublicDocDescriptors(pluginId).some(d =>
      d.kind === 'sessionDoc' && d.name === membershipDoc && d.durable)) {
      throw new HelmxError('invalid_ui_spec', `${pluginId} conversationGroups.membershipDoc must name a public durable sessionDoc: ${membershipDoc}`, 400);
    }
    return [{ doc, membershipDoc, membershipField }];
  });
  return groups.length ? groups : undefined;
}

// Until activation commits, both the old and candidate directories contribute membership projections.
// Refresh only memberships that can disappear when the commit or rollback drops a directory.
function settleConversationGroups(state: PluginState, groups: PluginState['conversationGroups'], ctx: PluginLifecycleContext): void {
  const previous = state.conversationGroups;
  state.conversationGroups = groups;
  if (previous === groups || !previous || !ctx.sessionDocs) return;
  const affected = new Set<number>();
  for (const { membershipDoc } of previous) {
    if (!membershipDoc || groups?.some(g => g.membershipDoc === membershipDoc)) continue;
    for (const id of ctx.sessionDocs.listConversationIds(state.definition.id, membershipDoc)) affected.add(id);
  }
  for (const id of affected) {
    try { ctx.host.emitEvent('conversation.upsert', ctx.host.getConversation(id)); }
    catch (error) { ctx.emitDiagnostic?.({ source: 'plugins.membership', message: 'Failed to refresh conversation membership', conversationId: id, error }); }
  }
}

async function defineAndActivate(
  state: PluginState, ctx: PluginLifecycleContext,
  registration?: { options: PluginRegisterOptions; seq: number; wantsEnabled: boolean },
  assertBeforeCommit?: () => void,
): Promise<void> {
  const pluginId = state.definition.id;
  const { configSchema, humanChannel, conversationGroups } = state;
  if (!registration) {
    state.epoch += 1;
    state.servicesStopped = false;
    clearPluginRegistrations(state, ctx);
    state.configSchema = null;
    state.humanChannel = null;
    state.phase = 'defining';
  }
  let stage: 'define' | 'enable' | ServiceStage = registration ? 'define' : 'enable';
  let persisted = false;
  try {
    await state.definition.definePlugin(ctx.createPluginContext(state, state.epoch));
    const groups = resolveConversationGroups(pluginId, ctx);
    state.conversationGroups = conversationGroups ? [...conversationGroups, ...(groups ?? [])] : groups;
    assertUiCompleterActionBindings(pluginId, ctx.uiRegistry, ctx.capabilityRegistry, ctx.plugins, false);
    registration?.options.onManifestProjected?.(buildPluginManifestProjection({ ...ctx, state, includeCurrentRegistrations: true }));
    if (registration?.wantsEnabled === false) {
      await teardownPluginState(state, ctx);
      state.epoch += 1;
      state.phase = 'idle';
    } else {
      stage = 'enable';
      // A hot enable checks external bindings at commit. Initial registration also checks before mounting.
      checkActivation(state, ctx, !!registration);
      ctx.ensureTransientSessionDocListener?.(pluginId);
      await ctx.uiRegistry.precompileClientModules(pluginId, ctx);
      assertBeforeCommit?.();
      await registerProviders(state, ctx.providers);
      if (ctx.servicesStarted) {
        for (stage of ['prepare', 'start', 'reconcile'] as const) {
          if (stage === 'reconcile' && !ctx.servicesReconciled) break;
          assertBeforeCommit?.();
          await runServiceStage(state, stage);
        }
        stage = 'enable';
      }
      if (!registration) {
        await persistEnabled(ctx.configStore, state, true, assertBeforeCommit);
        persisted = true;
      }
      checkActivation(state, ctx);
      settleConversationGroups(state, groups, ctx);
      state.lastError = undefined;
      state.enabled = true;
      state.phase = 'idle';
      notifyProvided(state, ctx);
    }
  } catch (err) {
    if (registration && state.isolateFailure) return rollbackIsolatedPlugin(state, err, stage === 'define' ? 'define' : 'enable', ctx);
    let rollbackError: JsonSafeErrorInfo | undefined;
    try { await teardownPluginState(state, ctx); } catch (e) { rollbackError = toJsonSafeError(e); }
    state.enabled = false;
    if (registration) {
      purgePluginEntries(pluginId, ctx);
      throw attachRollbackError(initializationError(state, stage, err), rollbackError) ??
        new HelmxError('plugin_registration_failed', `Plugin ${pluginId} registration failed: ${errorMessageOf(err)}`, 500, { pluginId, registerSeq: registration.seq, ...(rollbackError ? { rollbackError } : {}) });
    }
    state.configSchema = configSchema;
    state.humanChannel = humanChannel;
    try { settleConversationGroups(state, conversationGroups, ctx); } catch (e) { rollbackError ??= toJsonSafeError(e); }
    state.epoch += 1;
    state.phase = 'idle';
    if (persisted && ctx.configStore?.setEnabled) {
      try { await persistEnabled(ctx.configStore, state, false); } catch (e) { rollbackError ??= toJsonSafeError(e); }
    }
    if (!rollbackError && assertBeforeCommit && err instanceof HelmxError && err.code === 'resource_forbidden') throw err;
    state.lastError = toDiagError(err, 'enable');
    ctx.emitPluginChanged(state);
    throw attachRollbackError(err, rollbackError) ??
      new HelmxError('plugin_enable_failed', `Failed to enable plugin ${pluginId}: ${errorMessageOf(err)}`, 500, { pluginId, ...(rollbackError ? { rollbackError } : {}) });
  }
  ctx.emitPluginChanged(state);
  if (state.enabled) ctx.docRegistry.publishPendingDocs(pluginId);
}

async function collectPluginInUse(pluginId: string, state: PluginState, ctx: PluginLifecycleContext): Promise<PluginInUseItem[]> {
  const usages: PluginInUseItem[] = [];
  for (const svc of state.services) {
    if (!svc.started || !svc.inUse) continue;
    let declared: PluginInUseItem[];
    try { declared = await requireCompleteInventory(() => svc.inUse!()); } catch (err) {
      throw new HelmxError('plugin_in_use_check_failed', `Plugin ${pluginId} service ${svc.id} inUse check threw an error; refusing disable`, 500, { pluginId, serviceId: svc.id, error: toJsonSafeError(err) });
    }
    if (!Array.isArray(declared) || declared.some((i) => !isPlainObject(i) || typeof i['kind'] !== 'string' || !i['kind'] || typeof i['id'] !== 'string' || !i['id'] || typeof i['label'] !== 'string' || !i['label'])) {
      throw new HelmxError('plugin_in_use_check_failed', `Plugin ${pluginId} service ${svc.id} inUse must return an array of { kind, id, label } non-empty strings`, 500, { pluginId, serviceId: svc.id, returned: String(declared) });
    }
    usages.push(...declared);
  }
  const appendDeps = () => {
    const known = new Set(usages.filter((u) => u.kind === 'plugin_dependency').map((u) => u.id));
    usages.unshift(...dependencyUsages(ctx.plugins, pluginId).filter(d => !known.has(d.id)));
  };
  appendDeps();
  if (state.providers.length === 0) return usages;
  const prefixes = state.providers.map(({ provider }) => `${provider.id}/`);
  const usesProvider = (model: string | undefined) => typeof model === 'string' && prefixes.some(prefix => model.startsWith(prefix));
  const ignoreUnsupported = <T>(fn: () => Promise<T> | T, fallback: T): Promise<T> =>
    Promise.resolve().then(fn).catch((err: unknown) => { if (err instanceof HelmxError && err.code === 'unsupported') return fallback; throw err; });
  const profiles = ctx.host.profiles?.list ? await ignoreUnsupported(() => ctx.host.profiles.list(), []) : [];
  for (const p of profiles) {
    if (usesProvider(p.model)) {
      usages.push({ kind: 'profile_model', id: p.id, label: `profile "${p.name || p.id}" uses default model ${p.model}` });
    }
  }
  for (const c of await ignoreUnsupported(() => requireCompleteInventory(() => ctx.host.listConversations()), [])) {
    if (usesProvider(c.model)) {
      usages.push({ kind: 'conversation_model', id: String(c.id), label: `conversation #${c.id} uses model ${c.model}` });
    }
  }
  appendDeps();
  return usages;
}

export function assertPluginOptional(pluginId: string, plugin: { required?: boolean } | undefined, operation: 'disable' | 'unregister'): void {
  if (plugin?.required) {
    throw new HelmxError('plugin_required', `Required plugin ${pluginId} cannot be disabled or removed`, 409, { pluginId, operation });
  }
}

export async function deactivatePlugin(
  pluginId: string, operation: 'disable' | 'unregister', options: PluginMutationOptions & { force?: boolean; skipInUse?: boolean }, ctx: PluginLifecycleContext,
): Promise<void> {
  options.assertBeforeCommit?.();
  const state = requirePlugin(ctx.plugins, pluginId);
  assertPluginOptional(pluginId, state, operation);
  const remove = operation === 'unregister';
  if (remove) assertNoEnabledDependents(ctx.plugins, pluginId);
  if (!state.enabled) {
    if (!remove) return;
    await teardownPluginState(state, ctx);
    purgePluginEntries(pluginId, ctx);
    return ctx.emitPluginChanged(state);
  }
  assertPluginIdle(state, ctx.tracker, ctx.providers);
  if (options.force !== true && !(remove && options.skipInUse === true)) {
    const usages = await collectPluginInUse(pluginId, state, ctx);
    options.assertBeforeCommit?.();
    if (usages.length > 0) {
      const verb = remove ? 'unregistering' : 'disabling';
      throw new HelmxError('plugin_in_use', `Plugin ${pluginId} has ${usages.length} active resource usage(s); ${verb} may break dependent features (pass force to override)`, 409, { pluginId, usages });
    }
  }
  // A required dependent may have registered while the occupancy checks yielded.
  const dependent = collectDependents(ctx.plugins, pluginId).find(dep => dep.required);
  if (dependent) {
    throw new HelmxError('plugin_required', `Required plugin ${dependent.definition.id} depends on ${pluginId}`, 409,
      { pluginId, operation, requiredBy: dependent.definition.id });
  }
  // No await between the last occupancy check and closing admission.
  assertPluginIdle(state, ctx.tracker, ctx.providers);
  state.phase = 'deactivating';
  if (!remove && options.force === true) {
    markDependentsBroken(ctx.plugins, pluginId, dep => {
      notifyProvided(dep, ctx);
      ctx.emitPluginChanged(dep);
    });
  }
  let stopError: { err: unknown } | undefined;
  let persistError: { err: unknown } | undefined;
  try { await teardownPluginState(state, ctx); } catch (err) { stopError = { err }; }
  state.enabled = false;
  if (remove) purgePluginEntries(pluginId, ctx);
  else {
    state.epoch += 1;
    state.phase = 'idle';
    state.lastError = undefined;
    try { await persistEnabled(ctx.configStore, state, false); } catch (err) { persistError = { err }; }
  }
  settleLifecycleChanged(state, stopError, persistError, () => ctx.emitPluginChanged(state));
}

export async function disposePlugins(ctx: PluginLifecycleContext): Promise<void> {
  const { plugins, tracker } = ctx;
  const errors: Array<{ pluginId: string; error: JsonSafeErrorInfo }> = [];
  for (const state of topoSortByDependencies([...plugins.values()]).reverse()) {
    state.phase = 'deactivating';
    try { await teardownPluginState(state, ctx); state.enabled = false; }
    catch (err) { errors.push({ pluginId: state.definition.id, error: toJsonSafeError(err) }); }
    finally {
      const rel = state.releaseTsRoot; state.releaseTsRoot = undefined; rel?.();
      state.phase = 'idle'; tracker.removePlugin(state.definition.id); removePluginRegistries(state.definition.id, ctx);
    }
  }
  plugins.clear();
  if (errors.length > 0) throw new HelmxError('plugin_dispose_failed', `Failed to clean up some plugins during dispose: ${errors.map((e) => e.pluginId).join(', ')}`, 500, { errors });
}
