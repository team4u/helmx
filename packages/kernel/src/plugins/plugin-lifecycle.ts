import { mkdirSync } from 'node:fs';
import type { Provider } from '@earendil-works/pi-ai';
import { registerPluginTsRoot } from '@helmx/env-io';
import {
  HelmxError,
  MODEL_EXECUTION_MODES,
  PLUGIN_HOOK_NAMES,
  assertModuleRefShape,
  compareCodeUnit,
  isAbsoluteTargetPath,
  isBuiltinNamespace,
  isPlainObject,
  parseNonEmptyLocalizedText,
  redactJsonValue,
  type HelmxPluginContext,
  type HookName,
  type LocalizedText,
  type MaybePromise,
  type ModelExecutionMode,
  type ModelTurnTraceSource,
  type PluginBuildProvider,
  type PluginConfigCatalogEntry,
  pluginConfigMetadata,
  pluginConfigProperties,
  resolvePluginConfig,
  type JsonSchema,
  type PluginDefinition,
  type PluginDiagnosticError,
  type PluginManifestConfigField,
  type PluginManifestProjection,
  type PluginManifestRouteMethod,
  type PluginPackageRecord,
  type PluginProviderOptions,
  type PluginProviderTurnTraceOptions,
  type PluginSummary,
} from '@helmx/protocol';
import { emitDiagnostic, type KernelDiagnosticEmitter } from '../runtime/diagnostics.js';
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
  isPluginStateActive,
  markDependentsBroken,
  normalizeDependencies,
  topoSortByDependencies,
} from './plugin-host-deps.js';
import type { PluginRegisterOptions } from './plugin-host.js';
import { jsonClone, toJsonSafeError, type JsonSafeErrorInfo } from './shared.js';
import type { PluginTaskTracker } from './tracking.js';
import type { PluginConfigStore, PluginHostBackend, PluginInUseItem, PluginProviderPort, PluginState, ProviderEntry, ServiceEntry } from './types.js';
import type { ClientLifecycleLookup, UiRegistry } from './ui-registry.js';
import { assertUiCompleterActionBindings } from './ui-validation.js';

export { isPluginStateActive };

const VALID_EXECUTION_MODES: ReadonlySet<string> = new Set<string>(MODEL_EXECUTION_MODES);
const ERROR_CODE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function assertDefinition(def: PluginDefinition): void {
  if (!def || typeof def.id !== 'string' || !def.id) throw new HelmxError('invalid_plugin_definition', 'Plugin definition is missing id', 400);
  if (!/^[A-Za-z0-9:_-]+$/.test(def.id)) throw new HelmxError('invalid_plugin_definition', `Plugin id may only contain letters, digits, :, _, or -: ${def.id}`, 400);
  for (const field of ['name', 'description'] as const) {
    if (def[field] !== undefined && parseNonEmptyLocalizedText(def[field]) === undefined) {
      throw new HelmxError('invalid_plugin_definition', `Plugin ${def.id} ${field} must be display copy (non-empty string or { en, 'zh-CN' } map with non-blank values)`, 400, { pluginId: def.id, field });
    }
  }
  if (typeof def.definePlugin !== 'function') throw new HelmxError('invalid_plugin_definition', `plugin ${def.id} missing definePlugin function`, 400);
  normalizeDependencies(def);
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
}

export function requirePlugin(plugins: ReadonlyMap<string, PluginState>, pluginId: string): PluginState {
  const s = plugins.get(pluginId);
  if (!s) throw new HelmxError('unknown_plugin', `Unregistered plugin: ${pluginId}`, 404, { pluginId });
  return s;
}

export function getActiveEnabledPluginIds(plugins: Map<string, PluginState>): string[] {
  return [...plugins.entries()].filter(([, s]) => isPluginStateActive(s)).map(([id]) => id);
}

export function assertActive(state: PluginState): void {
  if (!state.enabled || state.phase !== 'idle') {
    throw new HelmxError('plugin_disabled', `Plugin ${state.definition.id} is disabled or transitioning`, 409, { pluginId: state.definition.id, phase: state.phase });
  }
  if (state.lastError !== undefined) {
    throw new HelmxError('plugin_disabled', `Plugin ${state.definition.id} is in failed state (${state.lastError.code})`, 409, { pluginId: state.definition.id, status: 'failed', error: state.lastError });
  }
}

export function isCurrentContext(state: PluginState, epoch: number, current: PluginState | undefined): boolean {
  return current === state && epoch === state.epoch && state.phase !== 'deactivating' && !state.servicesStopped && (state.phase === 'defining' || state.enabled);
}

export function assertContextUsable(state: PluginState, epoch: number, what: string, current: PluginState | undefined, isDisposed: boolean): void {
  if (isDisposed) throw new HelmxError('plugin_host_disposed', 'PluginHost has already been disposed', 409);
  if (!isCurrentContext(state, epoch, current)) {
    throw new HelmxError('plugin_context_expired', `Plugin ${state.definition.id} ${what} has expired (plugin disabled or cycled)`, 409);
  }
}

export function resolveEffectiveConfig(schema: JsonSchema | null, stored: Record<string, unknown>): Record<string, unknown> {
  return schema ? resolvePluginConfig(schema, stored) as Record<string, unknown> : {};
}

export function buildPublicConfig(state: PluginState, rawConfig: Record<string, unknown>, redactText?: (text: string) => string): Record<string, unknown> | undefined {
  if (!state.configSchema) return undefined;
  let hasPublic = false;
  const out: Record<string, unknown> = {};
  for (const [k, f] of Object.entries(pluginConfigProperties(state.configSchema) ?? {})) {
    if (pluginConfigMetadata(f)?.secret === true) continue;
    hasPublic = true;
    if (Object.hasOwn(rawConfig, k) && rawConfig[k] !== undefined) out[k] = jsonClone(rawConfig[k]);
  }
  if (!hasPublic) return undefined;
  return redactText ? (redactJsonValue(out, redactText) as Record<string, unknown>) : out;
}

export function assertValidProviderShape(pluginId: string, provider: Provider): void {
  function fail(detail: string): never { throw new HelmxError('invalid_provider_spec', `Plugin ${pluginId} declared provider ${detail}`, 400, { pluginId }); }
  if (!isPlainObject(provider)) fail('must be a plain object');
  const { id, name, auth } = provider as { id?: unknown; name?: unknown; auth?: unknown };
  if (typeof id !== 'string' || !id) fail('missing non-empty string id');
  if (typeof name !== 'string' || !name) fail(`(${id}) missing non-empty string name`);
  if (!isPlainObject(auth)) fail(`(${id}) auth must be a plain object`);
  if (auth['apiKey'] === undefined && auth['oauth'] === undefined) fail(`(${id}) auth must declare apiKey or oauth (pi-ai ProviderAuth contract)`);
  for (const fn of ['getModels', 'stream', 'streamSimple'] as const) {
    if (typeof (provider as Record<string, unknown>)[fn] !== 'function') fail(`(${id}) is missing ${fn} function`);
  }
}

export function normalizePluginProviderOptions(ownerLabel: string, providerId: string, options: PluginProviderOptions | undefined): PluginProviderOptions | undefined {
  if (options === undefined) return undefined;
  function fail(detail: string): never { throw new HelmxError('invalid_provider_spec', `${ownerLabel} declared provider (${providerId}) options ${detail}`, 400, { providerId }); }
  if (!isPlainObject(options)) fail('must be a plain object');
  const rec = options as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (rec['executionMode'] !== undefined) {
    if (typeof rec['executionMode'] !== 'string' || !VALID_EXECUTION_MODES.has(rec['executionMode'])) fail(`executionMode must be one of ${MODEL_EXECUTION_MODES.join(' | ')}`);
    out['executionMode'] = rec['executionMode'] as ModelExecutionMode;
  }
  if (rec['disableAutoCompaction'] !== undefined) {
    if (typeof rec['disableAutoCompaction'] !== 'boolean') fail('disableAutoCompaction must be a boolean');
    out['disableAutoCompaction'] = rec['disableAutoCompaction'];
  }
  if (rec['statelessCompletionErrorCode'] !== undefined) {
    if (typeof rec['statelessCompletionErrorCode'] !== 'string' || !ERROR_CODE_PATTERN.test(rec['statelessCompletionErrorCode'])) fail(`statelessCompletionErrorCode must match ${ERROR_CODE_PATTERN.source}`);
    out['statelessCompletionErrorCode'] = rec['statelessCompletionErrorCode'];
  }
  if (rec['turnTrace'] !== undefined) {
    if (!isPlainObject(rec['turnTrace'])) fail('turnTrace must be a plain object');
    const { liveDoc, archiveDoc } = rec['turnTrace'];
    if (typeof liveDoc !== 'string' || !liveDoc.trim()) fail('turnTrace.liveDoc must be a non-empty string');
    if (typeof archiveDoc !== 'string' || !archiveDoc.trim()) fail('turnTrace.archiveDoc must be a non-empty string');
    out['turnTrace'] = Object.freeze({ liveDoc: liveDoc.trim(), archiveDoc: archiveDoc.trim() });
  }
  return Object.keys(out).length > 0 ? Object.freeze(out as PluginProviderOptions) : undefined;
}

export function stampProviderTurnTrace(pluginId: string | undefined, providerId: string, turnTrace: PluginProviderTurnTraceOptions | undefined): ModelTurnTraceSource | undefined {
  if (!turnTrace) return undefined;
  if (typeof pluginId !== 'string' || !pluginId.trim()) {
    throw new HelmxError('invalid_provider_spec', `Runtime provider (${providerId}) declared options.turnTrace without an owning pluginId`, 400, { providerId });
  }
  return Object.freeze({ pluginId: pluginId.trim(), liveDoc: turnTrace.liveDoc, archiveDoc: turnTrace.archiveDoc });
}

async function unregisterReverse(entries: readonly ProviderEntry[]): Promise<Array<{ providerId: string; error: JsonSafeErrorInfo }>> {
  const errors: Array<{ providerId: string; error: JsonSafeErrorInfo }> = [];
  for (const entry of [...entries].reverse()) {
    const unreg = entry.unregister;
    entry.unregister = null;
    if (!unreg) continue;
    try { await unreg(); } catch (err) { errors.push({ providerId: entry.provider.id, error: toJsonSafeError(err) }); }
  }
  return errors;
}

async function registerProviders(state: PluginState, port?: PluginProviderPort): Promise<void> {
  if (state.providers.length === 0) return;
  const pluginId = state.definition.id;
  if (!port) {
    throw new HelmxError('provider_port_unavailable', `Plugin ${pluginId} declared providers, but PluginHost has no provider mount port wired (runtime missing)`, 501, {
      pluginId, providers: state.providers.map((p) => p.provider.id),
    });
  }
  const mounted: ProviderEntry[] = [];
  try {
    for (const e of state.providers) { e.unregister = await port.register(e.provider, pluginId, e.options); mounted.push(e); }
  } catch (err) {
    const unregisterErrors = await unregisterReverse(mounted);
    if (err instanceof HelmxError) {
      throw unregisterErrors.length > 0 ? new HelmxError(err.code, err.message, err.status, { ...((err.details as object) ?? {}), unregisterErrors }) : err;
    }
    throw new HelmxError('plugin_provider_register_failed', `Plugin ${pluginId} failed to register provider: ${errMsg(err)}`, 500, { pluginId, unregisterErrors });
  }
}

export function assertProvidersIdle(pluginId: string, state: PluginState | undefined, port?: PluginProviderPort): void {
  if (!state || state.providers.length === 0) return;
  try { port?.assertIdle?.(pluginId); } catch (err) {
    if (err instanceof HelmxError) throw err;
    throw new HelmxError('plugin_has_live_tasks', `Plugin ${pluginId} provider port reported active in-flight tasks: ${errMsg(err)}`, 409, { pluginId, providerIdleCheckError: toJsonSafeError(err) });
  }
}

export function assertProviderAvailable(state: PluginState | undefined, pluginId: string): void {
  if (state && (state.phase === 'deactivating' || (!state.enabled && state.phase === 'idle'))) {
    throw new HelmxError('plugin_disabled', `Plugin ${pluginId} is deactivating or disabled`, 409);
  }
}

async function runControlledStop(state: PluginState, stop: () => MaybePromise<void>): Promise<void> {
  state.stopWindow = true;
  try { await stop(); } finally { state.stopWindow = false; }
}

async function runServiceHook(state: PluginState, stage: 'prepare' | 'reconcile'): Promise<void> {
  for (const svc of state.services) {
    const fn = svc[stage];
    if (!fn || (stage === 'prepare' ? svc.prepared : !svc.started || svc.reconciled)) continue;
    try {
      await fn();
      if (stage === 'prepare') svc.prepared = true; else svc.reconciled = true;
    } catch (err) {
      throw err instanceof HelmxError ? err : new HelmxError(`plugin_service_${stage}_failed`, `Plugin ${state.definition.id} service ${svc.id} ${stage} failed: ${errMsg(err)}`, 500, { pluginId: state.definition.id, serviceId: svc.id });
    }
  }
}

async function stopServiceList(state: PluginState, list: readonly ServiceEntry[]): Promise<Array<{ serviceId: string; error: JsonSafeErrorInfo }>> {
  const errors: Array<{ serviceId: string; error: JsonSafeErrorInfo }> = [];
  for (const svc of [...list].reverse()) {
    if (!svc.started) continue;
    try { await runControlledStop(state, () => svc.stop()); }
    catch (err) { errors.push({ serviceId: svc.id, error: toJsonSafeError(err) }); }
    finally { svc.started = false; svc.reconciled = false; }
  }
  return errors;
}

async function startServices(state: PluginState): Promise<void> {
  const started: ServiceEntry[] = [];
  try {
    for (const svc of state.services) { await svc.start(); svc.started = true; started.push(svc); }
  } catch (err) {
    const stopErrors = await stopServiceList(state, started);
    if (err instanceof HelmxError) throw stopErrors.length > 0 ? new HelmxError(err.code, err.message, err.status, { ...(err.details as object), stopErrors }) : err;
    throw new HelmxError('plugin_service_start_failed', `Plugin ${state.definition.id} service failed to start: ${errMsg(err)}`, 500, { pluginId: state.definition.id, stopErrors });
  }
}

async function rollbackStartedPlugins(started: PluginState[], err: unknown): Promise<never> {
  const rollbackStopErrors: Array<{ pluginId: string; stopErrors: Array<{ serviceId: string; error: JsonSafeErrorInfo }> }> = [];
  for (const prev of [...started].reverse()) {
    const stopErrors = await stopServiceList(prev, prev.services);
    if (stopErrors.length > 0) rollbackStopErrors.push({ pluginId: prev.definition.id, stopErrors });
  }
  if (rollbackStopErrors.length > 0) {
    if (err instanceof HelmxError) throw new HelmxError(err.code, err.message, err.status, { ...((err.details as object) ?? {}), rollbackStopErrors });
    throw new HelmxError('plugin_service_start_failed', `Plugin service failed to start: ${errMsg(err)}`, 500, { rollbackStopErrors });
  }
  throw err;
}

export async function runServicePrepareBarrier(
  plugins: ReadonlyMap<string, PluginState>, enabledInOrder: PluginState[],
  onIsolatedFailure: (state: PluginState, err: unknown) => Promise<void>,
): Promise<PluginState[]> {
  const prepared: PluginState[] = [];
  for (const state of enabledInOrder) {
    if (!state.enabled) continue;
    try { assertDependenciesSatisfied(plugins, state.definition.id, state.dependencies); await runServiceHook(state, 'prepare'); prepared.push(state); }
    catch (err) { if (state.isolateFailure !== true) await rollbackStartedPlugins(prepared, err); await onIsolatedFailure(state, err); }
  }
  return prepared;
}

export async function runServiceStartBarrier(
  plugins: ReadonlyMap<string, PluginState>, enabledInOrder: PluginState[],
  onIsolatedFailure: (state: PluginState, err: unknown) => Promise<void>,
): Promise<void> {
  const prepared = await runServicePrepareBarrier(plugins, enabledInOrder, onIsolatedFailure);
  const started: PluginState[] = [];
  for (const state of prepared) {
    if (!state.enabled) continue;
    try { assertDependenciesSatisfied(plugins, state.definition.id, state.dependencies); await startServices(state); started.push(state); }
    catch (err) { if (state.isolateFailure !== true) await rollbackStartedPlugins(started, err); await onIsolatedFailure(state, err); }
  }
}

export async function runServiceReconcileBarrier(
  plugins: ReadonlyMap<string, PluginState>, enabledInReconcileOrder: PluginState[],
  onIsolatedFailure: (state: PluginState, err: unknown) => Promise<void>,
): Promise<void> {
  for (const state of enabledInReconcileOrder) {
    if (!state.enabled || state.lastError !== undefined) continue;
    try { assertDependenciesSatisfied(plugins, state.definition.id, state.dependencies); await runServiceHook(state, 'reconcile'); }
    catch (err) { if (state.isolateFailure !== true) throw err; await onIsolatedFailure(state, err); }
  }
}

export async function stopEnabledPluginServices(enabledInOrder: PluginState[]): Promise<void> {
  const errors: Array<{ pluginId: string; error: JsonSafeErrorInfo }> = [];
  for (const state of [...enabledInOrder].reverse()) {
    if (!state.enabled) continue;
    const stopErrors = await stopServiceList(state, state.services);
    if (stopErrors.length > 0) {
      errors.push({
        pluginId: state.definition.id,
        error: toJsonSafeError(new HelmxError('plugin_service_stop_failed', `Failed to stop plugin ${state.definition.id} services during rollback: ${stopErrors.map((e) => e.serviceId).join(', ')}`, 500, { pluginId: state.definition.id, stopErrors })),
      });
    }
  }
  if (errors.length > 0) throw new HelmxError('plugin_service_stop_failed', `Failed to stop plugin services: ${errors.map((e) => e.pluginId).join(', ')}`, 500, { errors });
}

export function assertNoLiveTasks(pluginId: string, state: PluginState | undefined, tracker: PluginTaskTracker): void {
  const labels: string[] = [];
  for (const svc of state?.services ?? []) {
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

export interface PluginLifecycleContext extends PluginHostRegistries {
  plugins: Map<string, PluginState>;
  tracker: PluginTaskTracker;
  configStore?: PluginConfigStore;
  dataDir: string;
  host: PluginHostBackend;
  providers?: PluginProviderPort;
  buildProvider?: PluginBuildProvider;
  servicesStarted: boolean;
  servicesReconciled: boolean;
  redactText?: (text: string) => string;
  emitPluginChanged: (state: PluginState) => void;
  emitDiagnostic?: KernelDiagnosticEmitter;
  createPluginContext: (state: PluginState, epoch: number) => HelmxPluginContext;
  getPluginLifecycle: ClientLifecycleLookup['getPluginLifecycle'];
  ensureTransientSessionDocListener?: (pluginId: string) => void;
  isDisposed: () => boolean;
}

export function removePluginRegistries(
  pluginId: string,
  r: Pick<PluginHostRegistries, 'capabilityRegistry' | 'capabilityServiceRegistry' | 'uiRegistry' | 'docRegistry' | 'channelRegistry'>,
  notifyCapabilities = true,
): void {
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

export async function teardownPluginState(state: PluginState, opts: { stopServices: boolean }, r: PluginHostRegistries & Pick<PluginLifecycleContext, 'host'>): Promise<void> {
  const pluginId = state.definition.id;
  r.channelRegistry.closePluginSessions(pluginId);
  const stopErrors = opts.stopServices ? await stopServiceList(state, state.services) : [];
  const providerErrors = await unregisterReverse(state.providers);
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
    : { code: 'plugin_execution_failed', message: errMsg(err), stage };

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
  try { await teardownPluginState(state, { stopServices: stage === 'enable' }, ctx); } catch (rollbackErr) {
    const diag = { level: 'error' as const, source: 'plugins.rollback', message: `isolated teardown failed for ${state.definition.id}`, error: rollbackErr };
    if (ctx.emitDiagnostic) ctx.emitDiagnostic(diag); else emitDiagnostic(undefined, undefined, diag);
  }
  state.enabled = false; state.epoch += 1; state.phase = 'idle'; state.lastError = toDiagError(err, stage);
  ctx.emitPluginChanged(state);
}

async function persistEnabled(store: PluginConfigStore | undefined, state: PluginState, enabled: boolean): Promise<void> {
  if (!store?.setEnabled) return;
  try { await store.setEnabled(state.definition.id, enabled); } catch (err) {
    throw new HelmxError('plugin_enabled_persist_failed', `Failed to persist enablement state for plugin ${state.definition.id}: ${errMsg(err)}`, 500, {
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
    throw new HelmxError('plugin_enabled_persist_failed', `Plugin ${state.definition.id} was disabled, but persisting enablement state failed: ${errMsg(persistError.err)}`, 500, {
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
    definition, dependencies: [], enabled: false, phase: 'idle', epoch: 1, dataDir: pluginDataDir(ctx.dataDir, spec.id),
    hooks: new Set(), services: [], providers: [], configSchema: null, humanChannel: null, hostReleases: new Set(), stopWindow: false,
  };
  Object.assign(state, { definition, dependencies: [], enabled: false, phase: 'idle', epoch: state.epoch + 1, humanChannel: null, loadFailed: true, lastError: spec.error });
  clearPluginRegistrations(state, ctx);
  ctx.plugins.set(spec.id, state);
  ctx.emitPluginChanged(state);
}

function assertEnableCommitChecks(state: PluginState, ctx: PluginLifecycleContext): void {
  const pluginId = state.definition.id, activeIds = getActiveEnabledPluginIds(ctx.plugins);
  ctx.uiRegistry.assertCrossPluginUnique(pluginId, activeIds);
  ctx.capabilityRegistry.assertCrossPluginUnique(pluginId, activeIds);
  assertUiCompleterActionBindings(pluginId, ctx.uiRegistry, ctx.capabilityRegistry, ctx.plugins, true);
  assertDependenciesSatisfied(ctx.plugins, pluginId, state.dependencies);
}

async function activateServicesAndProviders(state: PluginState, ctx: PluginLifecycleContext): Promise<void> {
  const pluginId = state.definition.id;
  ctx.ensureTransientSessionDocListener?.(pluginId);
  await ctx.uiRegistry.precompileClientModules(pluginId, { getPluginLifecycle: ctx.getPluginLifecycle, dataDir: ctx.dataDir, isDisposed: ctx.isDisposed });
  await registerProviders(state, ctx.providers);
  if (!ctx.servicesStarted) return;
  await runServiceHook(state, 'prepare');
  await startServices(state);
  if (ctx.servicesReconciled) await runServiceHook(state, 'reconcile');
}

function commitEnabled(state: PluginState, ctx: PluginLifecycleContext): void {
  state.enabled = true; state.phase = 'idle';
  const provided = ctx.capabilityServiceRegistry.getProvidedCapabilityIds(state.definition.id);
  if (provided.length > 0) ctx.capabilityServiceRegistry.notifyChanged(provided);
}

export async function runRegisterTransaction(definition: PluginDefinition, options: PluginRegisterOptions, seq: number, isolate: boolean, ctx: PluginLifecycleContext): Promise<void> {
  const pluginId = definition.id;
  if (ctx.plugins.has(pluginId)) throw new HelmxError('plugin_already_registered', `Plugin is already registered: ${pluginId}`, 409, { pluginId });
  const dependencies = normalizeDependencies(definition);
  assertNoDependencyCycle(ctx.plugins, pluginId, dependencies);

  let persisted: boolean | undefined;
  try { persisted = ctx.configStore?.getEnabled?.(pluginId); } catch (err) {
    if (err instanceof HelmxError) throw err;
    throw new HelmxError('plugin_registration_failed', `Plugin ${pluginId} registration failed while reading persisted enablement state: ${errMsg(err)}`, 500, { pluginId });
  }
  if (persisted !== undefined && typeof persisted !== 'boolean') {
    throw new HelmxError('plugin_enabled_state_invalid', `Plugin ${pluginId} has invalid persisted enablement state (expected boolean, got ${typeof persisted})`, 500, { pluginId, persisted: String(persisted) });
  }
  const wantsEnabled = persisted ?? (options.enabled !== false);
  if (wantsEnabled) assertDependenciesSatisfied(ctx.plugins, pluginId, dependencies);

  const dataDir = pluginDataDir(ctx.dataDir, pluginId);
  mkdirSync(dataDir, { recursive: true });
  const releaseTsRoot = options.tsRoot !== undefined ? registerPluginTsRoot(options.tsRoot, { transform: ctx.buildProvider?.transformBackendTs }) : undefined;
  const state: PluginState = {
    definition, dependencies, enabled: false, phase: 'defining', epoch: 1, dataDir,
    hooks: new Set(), services: [], providers: [], configSchema: null, humanChannel: null,
    hostReleases: new Set(), ...(releaseTsRoot ? { releaseTsRoot } : {}), stopWindow: false, ...(isolate ? { isolateFailure: true } : {}),
  };
  ctx.plugins.set(pluginId, state);

  const onFail = async (err: unknown, stage: 'define' | 'enable', stopServices: boolean): Promise<void> => {
    if (isolate) return rollbackIsolatedPlugin(state, err, stage, ctx);
    let rollbackError: JsonSafeErrorInfo | undefined;
    try { await teardownPluginState(state, { stopServices }, ctx); } catch (e) { rollbackError = toJsonSafeError(e); }
    state.enabled = false;
    purgePluginEntries(pluginId, ctx);
    throw attachRollbackError(err, rollbackError) ??
      new HelmxError('plugin_registration_failed', `Plugin ${pluginId} registration failed: ${errMsg(err)}`, 500, { pluginId, registerSeq: seq, ...(rollbackError ? { rollbackError } : {}) });
  };

  try {
    await state.definition.definePlugin(ctx.createPluginContext(state, state.epoch));
    assertUiCompleterActionBindings(pluginId, ctx.uiRegistry, ctx.capabilityRegistry, ctx.plugins, false);
    if (options.onManifestProjected) {
      options.onManifestProjected(buildPluginManifestProjection({ state, capabilityRegistry: ctx.capabilityRegistry, uiRegistry: ctx.uiRegistry, docRegistry: ctx.docRegistry, redactText: ctx.redactText, includeCurrentRegistrations: true }));
    }
  } catch (err) { await onFail(err, 'define', false); return; }

  if (wantsEnabled) {
    try {
      assertEnableCommitChecks(state, ctx);
      await activateServicesAndProviders(state, ctx);
      assertEnableCommitChecks(state, ctx);
      commitEnabled(state, ctx);
    } catch (err) { await onFail(err, 'enable', true); return; }
  } else {
    try { await teardownPluginState(state, { stopServices: false }, ctx); } catch (err) { await onFail(err, 'define', false); return; }
    state.epoch += 1; state.phase = 'idle';
  }
  ctx.emitPluginChanged(state);
}

async function collectPluginInUse(pluginId: string, state: PluginState, ctx: PluginLifecycleContext): Promise<PluginInUseItem[]> {
  const usages: PluginInUseItem[] = [];
  for (const svc of state.services) {
    if (!svc.started || !svc.inUse) continue;
    let declared: PluginInUseItem[];
    try { declared = (await svc.inUse()) as PluginInUseItem[]; } catch (err) {
      throw new HelmxError('plugin_in_use_check_failed', `Plugin ${pluginId} service ${svc.id} inUse check threw an error; refusing disable`, 500, { pluginId, serviceId: svc.id, error: toJsonSafeError(err) });
    }
    if (!Array.isArray(declared) || declared.some((i) => !isPlainObject(i) || typeof i['kind'] !== 'string' || !i['kind'] || typeof i['id'] !== 'string' || !i['id'] || typeof i['label'] !== 'string' || !i['label'])) {
      throw new HelmxError('plugin_in_use_check_failed', `Plugin ${pluginId} service ${svc.id} inUse must return an array of { kind, id, label } non-empty strings`, 500, { pluginId, serviceId: svc.id, returned: String(declared) });
    }
    usages.push(...declared);
  }
  const appendDeps = () => {
    const known = new Set(usages.filter((u) => u.kind === 'plugin_dependency').map((u) => u.id));
    const adds = collectDependents(ctx.plugins, pluginId).filter((d) => !known.has(d.definition.id))
      .map((d): PluginInUseItem => ({ kind: 'plugin_dependency', id: d.definition.id, label: `Plugin ${d.definition.id} depends on ${pluginId} (${d.enabled ? 'enabled' : 'enabling'})` }));
    if (adds.length > 0) usages.unshift(...adds);
  };
  appendDeps();
  const providerIds = state.providers.map((p) => p.provider.id);
  if (providerIds.length === 0) return usages;
  const ignoreUnsupported = <T>(fn: () => Promise<T> | T, fallback: T): Promise<T> =>
    Promise.resolve().then(fn).catch((err: unknown) => { if (err instanceof HelmxError && err.code === 'unsupported') return fallback; throw err; });
  for (const p of (ctx.host.profiles?.list ? await ignoreUnsupported(() => ctx.host.profiles.list(), []) : []) as Array<{ id: string; name?: string; model?: string }>) {
    if (typeof p.model === 'string' && providerIds.some((pid) => p.model!.startsWith(`${pid}/`))) {
      usages.push({ kind: 'profile_model', id: p.id, label: `profile "${p.name || p.id}" uses default model ${p.model}` });
    }
  }
  for (const c of (await ignoreUnsupported(() => ctx.host.listConversations(), [])) as Array<{ id: number; model?: string }>) {
    if (typeof c.model === 'string' && c.model && providerIds.some((pid) => c.model!.startsWith(`${pid}/`))) {
      usages.push({ kind: 'conversation_model', id: String(c.id), label: `conversation #${c.id} uses model ${c.model}` });
    }
  }
  appendDeps();
  return usages;
}

async function preflightDeactivate(pluginId: string, state: PluginState, skipInUse: boolean, verb: 'unregistering' | 'disabling', ctx: PluginLifecycleContext): Promise<void> {
  assertNoLiveTasks(pluginId, state, ctx.tracker);
  assertProvidersIdle(pluginId, state, ctx.providers);
  if (!skipInUse) {
    const usages = await collectPluginInUse(pluginId, state, ctx);
    if (usages.length > 0) {
      throw new HelmxError('plugin_in_use', `Plugin ${pluginId} has ${usages.length} active resource usage(s); ${verb} may break dependent features (pass force to override)`, 409, { pluginId, usages });
    }
  }
  assertNoLiveTasks(pluginId, state, ctx.tracker);
  assertProvidersIdle(pluginId, state, ctx.providers);
}

export async function runUnregisterTransaction(pluginId: string, options: { force?: boolean; skipInUse?: boolean }, ctx: PluginLifecycleContext): Promise<void> {
  const state = requirePlugin(ctx.plugins, pluginId);
  assertNoEnabledDependents(ctx.plugins, pluginId);
  if (!state.enabled) { await teardownPluginState(state, { stopServices: false }, ctx); purgePluginEntries(pluginId, ctx); ctx.emitPluginChanged(state); return; }
  await preflightDeactivate(pluginId, state, options.force === true || options.skipInUse === true, 'unregistering', ctx);
  state.phase = 'deactivating';
  let stopError: { err: unknown } | undefined;
  try { await teardownPluginState(state, { stopServices: true }, ctx); } catch (err) { stopError = { err }; }
  state.enabled = false;
  purgePluginEntries(pluginId, ctx);
  settleLifecycleChanged(state, stopError, undefined, () => ctx.emitPluginChanged(state));
}

export async function runEnableTransaction(pluginId: string, ctx: PluginLifecycleContext): Promise<void> {
  const state = requirePlugin(ctx.plugins, pluginId);
  if (state.enabled) return;
  if (state.loadFailed === true) {
    throw new HelmxError('plugin_load_failed', `Plugin ${pluginId} failed to load (${state.lastError?.message ?? 'unknown error'}); fix plugin source and reload or restart Hub`, 409, { pluginId, error: state.lastError });
  }
  assertDependenciesSatisfied(ctx.plugins, pluginId, state.dependencies);
  const prevSchema = state.configSchema, prevChannel = state.humanChannel;
  state.epoch += 1; state.servicesStopped = false;
  clearPluginRegistrations(state, ctx);
  state.configSchema = null; state.humanChannel = null; state.phase = 'defining';
  let persistedEnabled = false;
  try {
    await state.definition.definePlugin(ctx.createPluginContext(state, state.epoch));
    assertUiCompleterActionBindings(pluginId, ctx.uiRegistry, ctx.capabilityRegistry, ctx.plugins, false);
    const activeIds = getActiveEnabledPluginIds(ctx.plugins);
    ctx.uiRegistry.assertCrossPluginUnique(pluginId, activeIds);
    ctx.capabilityRegistry.assertCrossPluginUnique(pluginId, activeIds);
    await activateServicesAndProviders(state, ctx);
    await persistEnabled(ctx.configStore, state, true);
    persistedEnabled = true;
    assertEnableCommitChecks(state, ctx);
    state.lastError = undefined;
    commitEnabled(state, ctx);
  } catch (err) {
    let rollbackError: JsonSafeErrorInfo | undefined;
    try { await teardownPluginState(state, { stopServices: true }, ctx); } catch (e) { rollbackError = toJsonSafeError(e); }
    state.configSchema = prevSchema; state.humanChannel = prevChannel; state.enabled = false; state.epoch += 1; state.phase = 'idle';
    if (persistedEnabled && ctx.configStore?.setEnabled) {
      try { await persistEnabled(ctx.configStore, state, false); } catch (e) { rollbackError ??= toJsonSafeError(e); }
    }
    state.lastError = toDiagError(err, 'enable');
    ctx.emitPluginChanged(state);
    throw attachRollbackError(err, rollbackError) ??
      new HelmxError('plugin_enable_failed', `Failed to enable plugin ${pluginId}: ${errMsg(err)}`, 500, { pluginId, ...(rollbackError ? { rollbackError } : {}) });
  }
  ctx.emitPluginChanged(state);
}

export async function runDisableTransaction(pluginId: string, options: { force?: boolean }, ctx: PluginLifecycleContext): Promise<void> {
  const state = requirePlugin(ctx.plugins, pluginId);
  if (!state.enabled) return;
  await preflightDeactivate(pluginId, state, options.force === true, 'disabling', ctx);
  state.phase = 'deactivating';
  let stopError: { err: unknown } | undefined;
  try { await teardownPluginState(state, { stopServices: true }, ctx); } catch (err) { stopError = { err }; }
  state.enabled = false; state.epoch += 1; state.phase = 'idle'; state.lastError = undefined;
  if (options.force === true) {
    markDependentsBroken(ctx.plugins, pluginId, (dep) => {
      const provided = ctx.capabilityServiceRegistry.getProvidedCapabilityIds(dep.definition.id);
      if (provided.length > 0) ctx.capabilityServiceRegistry.notifyChanged(provided);
      ctx.emitPluginChanged(dep);
    });
  }
  let persistError: { err: unknown } | undefined;
  try { await persistEnabled(ctx.configStore, state, false); } catch (err) { persistError = { err }; }
  settleLifecycleChanged(state, stopError, persistError, () => ctx.emitPluginChanged(state));
}

export async function disposePlugins(
  plugins: Map<string, PluginState>, teardown: (state: PluginState) => Promise<void>,
  tracker: PluginTaskTracker, removeRegistries: (pluginId: string) => void,
): Promise<void> {
  const errors: Array<{ pluginId: string; error: JsonSafeErrorInfo }> = [];
  for (const state of topoSortByDependencies([...plugins.values()], (s) => s.definition.id, (s) => s.dependencies).reverse()) {
    state.phase = 'deactivating';
    try { await teardown(state); state.enabled = false; }
    catch (err) { errors.push({ pluginId: state.definition.id, error: toJsonSafeError(err) }); }
    finally {
      const rel = state.releaseTsRoot; state.releaseTsRoot = undefined; rel?.();
      state.phase = 'idle'; tracker.removePlugin(state.definition.id); removeRegistries(state.definition.id);
    }
  }
  plugins.clear();
  if (errors.length > 0) throw new HelmxError('plugin_dispose_failed', `Failed to clean up some plugins during dispose: ${errors.map((e) => e.pluginId).join(', ')}`, 500, { errors });
}

function cloneDiagnosticValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value !== 'object') return String(value);
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((i) => (i === undefined ? null : cloneDiagnosticValue(i, seen)));
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) if (v !== undefined) out[k] = cloneDiagnosticValue(v, seen);
    return out;
  } finally { seen.delete(value); }
}

function projectPluginConfigFields(schema: JsonSchema | null): PluginManifestConfigField[] {
  const fields: PluginManifestConfigField[] = [];
  function visit(group: JsonSchema, prefix: string[]): void {
    for (const [name, field] of Object.entries(pluginConfigProperties(group) ?? {}).sort(([a], [b]) => compareCodeUnit(a, b))) {
      const path = [...prefix, name];
      if (pluginConfigProperties(field)) {
        visit(field, path);
        continue;
      }
      const { title, description, secret, ...metadata } = pluginConfigMetadata(field) ?? {};
      const label = title ?? field['title'] as string | undefined;
      const copy = description ?? field['description'] as string | undefined;
      const enumValues = field['enum'] ?? (field['items'] as JsonSchema | undefined)?.['enum'];
      const required = (group['required'] as string[] | undefined)?.includes(name) ?? false;
      fields.push({
        key: path.map((part) => part.replaceAll('\\', '\\\\').replaceAll('.', '\\.')).join('.'), path,
        type: field['type'] as string, secret: secret === true, required,
        ...(Array.isArray(enumValues) ? { enum: jsonClone(enumValues) } : {}),
        ...(typeof field['format'] === 'string' ? { format: field['format'] } : {}),
        ...(label !== undefined ? { label: jsonClone(label) } : {}),
        ...(copy !== undefined ? { description: jsonClone(copy) } : {}),
        ...(secret !== true && field['default'] !== undefined ? { default: jsonClone(field['default']) } : {}),
        ...(typeof field['minimum'] === 'number' ? { minimum: field['minimum'] } : {}),
        ...(typeof field['maximum'] === 'number' ? { maximum: field['maximum'] } : {}),
        ...(Object.keys(metadata).length > 0 ? { metadata: jsonClone(metadata) } : {}),
      });
    }
  }
  if (schema) visit(schema, []);
  return fields;
}

export function buildPluginConfigCatalogEntry(state: PluginState, redactText?: (text: string) => string): PluginConfigCatalogEntry | undefined {
  const fields = projectPluginConfigFields(state.configSchema);
  if (fields.length === 0) return undefined;
  const raw: PluginConfigCatalogEntry = {
    pluginId: state.definition.id, pluginName: jsonClone(state.definition.name ?? state.definition.id),
    ...(state.definition.icon ? { pluginIcon: state.definition.icon } : {}), enabled: state.enabled, fields,
  };
  return (redactText ? redactJsonValue(raw, redactText) : raw) as PluginConfigCatalogEntry;
}

export function buildPluginManifestProjection(options: {
  state: PluginState; capabilityRegistry: CapabilityRegistry; uiRegistry: UiRegistry; docRegistry: PluginDocRegistry
  redactText?: (text: string) => string; includeCurrentRegistrations?: boolean;
}): PluginManifestProjection {
  const { state, capabilityRegistry, uiRegistry, docRegistry, redactText } = options;
  const pluginId = state.definition.id, failed = state.lastError !== undefined, active = isPluginStateActive(state);
  const inc = options.includeCurrentRegistrations === true || active;
  const hashes = active ? uiRegistry.getClientHashes(pluginId) : undefined;
  const raw: PluginManifestProjection = {
    id: pluginId, name: jsonClone(state.definition.name ?? pluginId),
    ...(state.definition.description !== undefined ? { description: jsonClone(state.definition.description) } : {}),
    ...(state.definition.icon ? { icon: state.definition.icon } : {}),
    ...(state.definition.version !== undefined ? { version: state.definition.version } : {}),
    enabled: state.enabled, status: failed ? 'failed' : active ? 'active' : 'disabled',
    ...(failed && state.lastError ? { error: { code: state.lastError.code, message: state.lastError.message, stage: state.lastError.stage, ...(state.lastError.details !== undefined ? { details: cloneDiagnosticValue(state.lastError.details) as Record<string, unknown> } : {}) } } : {}),
    dependencies: [...state.dependencies].sort(compareCodeUnit),
    ...(state.humanChannel !== null ? { humanChannel: jsonClone(state.humanChannel) } : {}),
    hooks: inc ? PLUGIN_HOOK_NAMES.filter((h) => state.hooks.has(h)) : [],
    actions: inc ? capabilityRegistry.listActions([pluginId]).map(jsonClone).sort((a, b) => compareCodeUnit(a.id, b.id)) : [],
    tools: inc ? capabilityRegistry.listTools([pluginId]).map((s) => ({
      name: s.name, description: s.description, inputSchema: jsonClone(s.inputSchema), sourceKind: s.sourceKind,
      ...(s.structuredOutputSchema !== undefined ? { structuredOutputSchema: jsonClone(s.structuredOutputSchema) } : {}),
      ...(s.presentationMetaSchema !== undefined ? { presentationMetaSchema: jsonClone(s.presentationMetaSchema) } : {}),
      ...(s.replay !== undefined ? { replay: s.replay } : {}),
      ...(s.scope !== undefined ? { scope: jsonClone(s.scope) } : {}),
      ...(s.promptSnippet !== undefined ? { promptSnippet: s.promptSnippet } : {}),
      ...(s.promptGuidelines !== undefined ? { promptGuidelines: [...s.promptGuidelines] } : {}),
      ...(s.qualifiedId !== undefined ? { qualifiedId: s.qualifiedId } : {}),
    })).sort((a, b) => compareCodeUnit(a.name, b.name)) : [],
    ui: inc ? uiRegistry.getUiByPlugin(pluginId).map((c) => { const spec = jsonClone(c.spec) as Record<string, unknown>; return { surface: c.surface, id: String(spec['id']), spec }; }).sort((a, b) => compareCodeUnit(a.surface, b.surface) || compareCodeUnit(a.id, b.id)) : [],
    routes: inc ? capabilityRegistry.listRoutes([pluginId]).map((r) => ({ method: r.method as PluginManifestRouteMethod, path: r.path, public: r.public === true })).sort((a, b) => compareCodeUnit(a.path, b.path) || compareCodeUnit(a.method, b.method)) : [],
    docs: inc ? docRegistry.listPublicDocDescriptors(pluginId) : [],
    configFields: projectPluginConfigFields(state.configSchema),
    providers: inc ? state.providers.map((e) => ({ id: e.provider.id, name: e.provider.name })).sort((a, b) => compareCodeUnit(a.id, b.id)) : [],
    services: inc ? state.services.map((s) => s.id).sort(compareCodeUnit) : [],
    clientModules: inc ? uiRegistry.getDeclaredClientModules(pluginId).map((m) => ({ module: m, ...(hashes?.[m] !== undefined ? { contentHash: hashes[m] } : {}) })).sort((a, b) => compareCodeUnit(a.module, b.module)) : [],
  };
  return (redactText ? redactJsonValue(raw, redactText) : raw) as PluginManifestProjection;
}

export function summaryWithManagedPackage(
  state: PluginState, capabilityRegistry: CapabilityRegistry, uiRegistry: UiRegistry,
  managedRecordOf?: (pluginId: string) => PluginPackageRecord | undefined, publicConfig?: Record<string, unknown>,
): PluginSummary {
  const failed = state.lastError !== undefined, active = isPluginStateActive(state);
  const clientHashes = active ? uiRegistry.getClientHashes(state.definition.id) : undefined;
  const base: PluginSummary = {
    id: state.definition.id, name: state.definition.name ?? state.definition.id, description: state.definition.description,
    ...(state.definition.icon ? { icon: state.definition.icon } : {}), version: state.definition.version,
    ...(state.dependencies.length > 0 ? { dependencies: [...state.dependencies] } : {}),
    ...(state.humanChannel !== null ? { humanChannel: jsonClone(state.humanChannel) } : {}),
    enabled: state.enabled, status: failed ? 'failed' : active ? 'active' : 'disabled',
    ...(failed ? { error: state.lastError } : {}),
    hooks: active ? [...state.hooks] : [],
    actions: active ? capabilityRegistry.getActionIds(state.definition.id) : [],
    tools: active ? capabilityRegistry.getToolNames(state.definition.id) : [],
    ...(clientHashes !== undefined ? { clientHashes } : {}),
    ...(publicConfig !== undefined ? { publicConfig } : {}),
  };
  const record = managedRecordOf?.(base.id);
  return record && !isBuiltinNamespace(base.id)
    ? { ...base, managed: { source: record.source, installId: record.id, installedVersion: record.version, installedAt: record.updatedAt } }
    : base;
}
