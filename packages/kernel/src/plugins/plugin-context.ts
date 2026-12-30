import {
  HelmxError,
  KNOWN_PLUGIN_UI_SURFACES,
  UI_SURFACES,
  normalizePluginConfigSchema,
  type HelmxPluginContext,
  type HookHandler,
  type HookName,
  type HookOptions,
  type PluginDocProjection,
  type PluginSessionDocOptions,
  type PluginProviderOptions,
  type PluginServiceSpec,
  type UiSurfaceMethodName,
} from '@helmx/protocol';
import type { Provider } from '@earendil-works/pi-ai';
import { PLUGIN_ID_PATTERN, isPluginStateActive } from './plugin-host-deps.js';
import type { HookPipeline } from './hooks.js';
import type { PluginKvRegistry } from './kv-registry.js';
import { assertValidId, trackHostRelease } from './shared.js';
import type { PluginHostRegistries } from './plugin-lifecycle.js';
import { assertValidProviderShape, normalizePluginProviderOptions } from './plugin-providers.js';
import { readPluginConfig } from './plugin-projections.js';
import { wrapHostApi, type HostApiDependencies } from './host-api.js';
import { createHumanChannelHandle, normalizeHumanChannelSpec } from './human-channel.js';
import type { PluginConfigStore, PluginState, ServiceEntry } from './types.js';

interface CreatePluginContextOptions extends PluginHostRegistries {
  state: PluginState;
  epoch: number;
  kvRegistry: PluginKvRegistry;
  configStore?: PluginConfigStore;
  hostDeps: HostApiDependencies;
  getActivePluginIds: () => ReadonlySet<string>;
  assertNotDisposed: () => void;
}

// Bind the registered methods once. Spreading the spec drops prototype methods and changes `this`.
function normalizeService(pluginId: string, spec: PluginServiceSpec, inventory: PluginHostRegistries['inventory']): ServiceEntry {
  const id = spec?.id;
  assertValidId('service', id);
  const { start, stop, prepare, reconcile, liveTasks, inUse, nodeBusyReason, recoveryNodeIds } = spec;
  const callbacks = { start, stop, prepare, reconcile, liveTasks, inUse, nodeBusyReason, recoveryNodeIds };
  for (const [field, fn] of Object.entries(callbacks)) {
    if (fn === undefined && field !== 'start' && field !== 'stop') continue;
    if (typeof fn !== 'function') {
      throw new HelmxError('invalid_service_spec', `Plugin ${pluginId} service ${id} ${field} must be a function`, 400, { pluginId, serviceId: id });
    }
  }
  const maintenance = <T,>(fn: () => T | Promise<T>) => () => inventory.run(() => fn.call(spec));
  return {
    id, pluginId, started: false, prepared: false, reconciled: false,
    reconcileAfter: normalizeServiceReconcileAfter(pluginId, id, spec.reconcileAfter),
    start: maintenance(start), stop: maintenance(stop), prepare: prepare && maintenance(prepare), reconcile: reconcile && maintenance(reconcile),
    liveTasks: liveTasks?.bind(spec), inUse: inUse && maintenance(inUse),
    nodeBusyReason: nodeBusyReason?.bind(spec), recoveryNodeIds: recoveryNodeIds?.bind(spec),
  };
}

function normalizeServiceReconcileAfter(pluginId: string, serviceId: string, targets: readonly string[] | undefined): string[] | undefined {
  if (targets === undefined) return undefined;
  if (!Array.isArray(targets) || targets.some((t) => typeof t !== 'string' || !PLUGIN_ID_PATTERN.test(t))) {
    throw new HelmxError('invalid_service_spec', `Plugin ${pluginId} service ${serviceId} reconcileAfter must be an array of valid plugin IDs`, 400, { pluginId, serviceId });
  }
  if (targets.includes(pluginId)) {
    throw new HelmxError('plugin_dependency_cycle', `Plugin ${pluginId} service ${serviceId} reconcileAfter cannot reference itself`, 409, { pluginId, serviceId, cycle: [pluginId, pluginId] });
  }
  return targets.length > 0 ? [...new Set(targets)] : undefined;
}

export function createPluginContext(options: CreatePluginContextOptions): HelmxPluginContext {
  const {
    state, epoch, pipelines, capabilityRegistry, capabilityServiceRegistry,
    uiRegistry, docRegistry, kvRegistry, channelRegistry, configStore,
    hostDeps, getActivePluginIds, assertNotDisposed,
  } = options;
  const { assertContextUsable, inStopWindow } = hostDeps;
  const pluginId = state.definition.id;

  function projected<T>(opts?: PluginSessionDocOptions & PluginDocProjection<T>) {
    const project = opts?.project;
    if (typeof project !== 'function') return opts;
    return { ...opts, project: (value: T, id?: number) => hostDeps.backend.resourceAccess.withReadSnapshot(() => project(value, id)) };
  }

  const assertOpen = (what: string) => {
    assertNotDisposed();
    if (epoch !== state.epoch || state.phase !== 'defining') {
      throw new HelmxError('plugin_context_closed', `Plugin ${pluginId} definePlugin context has closed (disabled or entered a new enablement cycle); cannot ${what}`, 409);
    }
  };
  const assertHandleUsable = (what: string) => { if (!inStopWindow()) assertContextUsable(what); };
  const assertConfigUsable = () => {
    if (inStopWindow()) return;
    assertNotDisposed();
    if (!hostDeps.isCurrent()) {
      throw new HelmxError('plugin_context_closed', `Plugin ${pluginId} context has closed (disabled or entered a new enablement cycle); cannot read config`, 409);
    }
  };
  const addHook = <N extends HookName>(name: N, fn: HookHandler<N>, opts?: HookOptions) => {
    assertOpen(`add ${name} hook`);
    (pipelines.get(name) as unknown as HookPipeline<N>).add(pluginId, fn, opts?.priority ?? 0);
    state.hooks.add(name);
  };
  const trackRelease = (cleanup: () => void) => trackHostRelease(state.hostReleases, cleanup);

  const ui = {} as Record<UiSurfaceMethodName, (spec: unknown) => void>;
  for (const surface of KNOWN_PLUGIN_UI_SURFACES) {
    const method = UI_SURFACES[surface].method;
    ui[method] = (spec: unknown) => {
      assertOpen(`declare ui.${method}`);
      uiRegistry.registerUi(pluginId, surface, spec, state.definition.clientRoot);
    };
  }

  return {
    pluginId,
    dataDir: state.dataDir,
    getConfig: () => { assertConfigUsable(); return readPluginConfig(state, configStore); },
    configSchema: (schema) => {
      assertOpen('declare configSchema');
      if (state.configSchema) throw new HelmxError('duplicate_config_schema', `Plugin ${pluginId} declared duplicate configSchema`, 409);
      state.configSchema = normalizePluginConfigSchema(pluginId, schema);
    },
    hook: {
      onInput: (fn, o) => addHook('input', fn, o),
      onBeforeTurn: (fn, o) => addHook('before_turn', fn, o),
      onAgentSpawn: (fn, o) => addHook('agent_spawn', fn, o),
      onTurnSettled: (fn, o) => addHook('turn_settled', fn, o),
    },
    action: (spec) => { assertOpen(`declare action ${spec.id}`); capabilityRegistry.registerAction(pluginId, spec); },
    resourceInterface: spec => { assertOpen('declare resource interface'); capabilityRegistry.registerInterface(pluginId, spec); },
    resourceReceipt: spec => { assertOpen('declare receipt locator'); capabilityRegistry.registerReceipt(pluginId, spec); },
    tool: (spec) => { assertOpen(`declare tool ${spec.name}`); capabilityRegistry.registerTool(pluginId, spec); },
    route: (spec) => { assertOpen(`declare route ${spec.path}`); capabilityRegistry.registerRoute(pluginId, spec); },
    channel: (spec) => { assertOpen(`declare channel ${(spec as { id?: unknown })?.id ?? '<unknown>'}`); channelRegistry.registerChannel(pluginId, spec); },
    doc: (name, initial, opts) => { assertOpen(`declare doc ${name}`); return docRegistry.registerDoc(pluginId, name, initial, projected(opts), () => assertHandleUsable(`doc ${name} handle`)); },
    sessionDoc: (name, initial, opts) => { assertOpen(`declare sessionDoc ${name}`); return docRegistry.registerSessionDoc(pluginId, name, initial, projected(opts), () => assertHandleUsable(`doc ${name} handle`)); },
    kv: <T = unknown>(namespace: string) => { assertHandleUsable(`kv ${namespace} handle`); return kvRegistry.createHandle<T>(pluginId, namespace, () => assertHandleUsable(`kv ${namespace} handle`)); },
    provide: <T,>(capabilityId: string, impl: T): (() => void) => {
      assertContextUsable(`provide ${capabilityId}`);
      const removeEntry = capabilityServiceRegistry.provide(pluginId, capabilityId, impl);
      const release = trackRelease(() => { if (removeEntry() && state.enabled) capabilityServiceRegistry.notifyChanged([capabilityId]); });
      if (isPluginStateActive(state)) capabilityServiceRegistry.notifyChanged([capabilityId]);
      return release;
    },
    consume: <T,>(capabilityId: string) => { assertContextUsable(`consume ${capabilityId}`); return capabilityServiceRegistry.consume<T>(capabilityId, getActivePluginIds()); },
    onCapabilityChanged: (capabilityId: string, listener: () => void): (() => void) => {
      assertContextUsable(`onCapabilityChanged ${capabilityId}`);
      return trackRelease(capabilityServiceRegistry.onCapabilityChanged(capabilityId, listener));
    },
    service: (spec: PluginServiceSpec) => {
      assertOpen('declare service');
      const service = normalizeService(pluginId, spec, options.inventory);
      if (state.services.some((s) => s.id === service.id)) {
        throw new HelmxError('duplicate_service', `Plugin ${pluginId} declared duplicate service ${service.id}`, 409);
      }
      state.services.push(service);
    },
    provider: (provider: Provider, providerOpts?: PluginProviderOptions) => {
      assertOpen(`declare provider ${(provider as { id?: unknown })?.id ?? '<unknown>'}`);
      assertValidProviderShape(pluginId, provider);
      const normalizedOptions = normalizePluginProviderOptions(`Plugin ${pluginId}`, provider.id, providerOpts);
      if (state.providers.some((p) => p.provider.id === provider.id)) {
        throw new HelmxError('duplicate_provider', `Plugin ${pluginId} declared duplicate provider ${provider.id}`, 409);
      }
      state.providers.push({ provider, ...(normalizedOptions !== undefined ? { options: normalizedOptions } : {}), unregister: null });
    },
    ui,
    humanChannel: (spec) => {
      assertOpen('declare humanChannel');
      if (state.humanChannel !== null) throw new HelmxError('duplicate_human_channel', `Plugin ${pluginId} declared duplicate humanChannel`, 409, { pluginId });
      state.humanChannel = normalizeHumanChannelSpec(pluginId, spec);
      return createHumanChannelHandle(pluginId, hostDeps);
    },
    host: wrapHostApi(state, hostDeps),
  };
}
