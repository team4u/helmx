import {
  COMPOSER_INTENT_META_KEY,
  HelmxError,
  isPlainObject,
  KNOWN_PLUGIN_UI_SURFACES,
  UI_SURFACES,
  normalizePluginConfigSchema,
  type ComposerIntentBlock,
  type ComposerIntentSpec,
  type HelmxPluginContext,
  type HookHandler,
  type HookName,
  type HookOptions,
  type PluginProviderOptions,
  type PluginServiceSpec,
  type UiSurfaceMethodName,
} from '@helmx/protocol';
import type { Provider } from '@earendil-works/pi-ai';
import type { HookPipeline } from './hooks.js';
import type { CapabilityRegistry } from './capability-registry.js';
import type { CapabilityServiceRegistry } from './capability-service-registry.js';
import type { UiRegistry } from './ui-registry.js';
import type { PluginDocRegistry } from './doc-registry.js';
import type { PluginKvRegistry } from './kv-registry.js';
import type { PluginChannelRegistry } from './channel-registry.js';
import { assertValidId, idempotentRelease } from './shared.js';
import { assertValidProviderShape, isPluginStateActive, normalizePluginProviderOptions, resolveEffectiveConfig } from './plugin-lifecycle.js';
import { wrapHostApi, type HostApiDependencies } from './host-api.js';
import { createHumanChannelHandle, normalizeHumanChannelSpec } from './human-channel.js';
import type { PluginConfigStore, PluginState } from './types.js';

interface CreatePluginContextOptions {
  state: PluginState;
  epoch: number;
  pipelines: Map<HookName, HookPipeline<HookName>>;
  capabilityRegistry: CapabilityRegistry;
  capabilityServiceRegistry: CapabilityServiceRegistry;
  uiRegistry: UiRegistry;
  docRegistry: PluginDocRegistry;
  kvRegistry: PluginKvRegistry;
  channelRegistry: PluginChannelRegistry;
  configStore?: PluginConfigStore;
  hostDeps: HostApiDependencies;
  getActivePluginIds: () => ReadonlySet<string>;
  assertNotDisposed: () => void;
  assertContextUsable: (state: PluginState, epoch: number, what: string) => void;
  isRegisteredState: (state: PluginState) => boolean;
}

const PLUGIN_ID_PATTERN = /^[A-Za-z0-9:_-]+$/;
const SERVICE_FN_FIELDS: ReadonlyArray<readonly [keyof PluginServiceSpec, string]> = [
  ['liveTasks', 'a function returning a string array'],
  ['prepare', 'a function'],
  ['reconcile', 'a function'],
  ['nodeBusyReason', 'a function'],
  ['recoveryNodeIds', 'a function'],
];

function normalizeServiceReconcileAfter(pluginId: string, serviceId: string, targets: readonly string[] | undefined): string[] | undefined {
  if (targets === undefined) return undefined;
  if (!Array.isArray(targets) || targets.some((t) => typeof t !== 'string' || !PLUGIN_ID_PATTERN.test(t))) {
    throw new HelmxError('invalid_service_spec', `Plugin ${pluginId} service ${serviceId} reconcileAfter must be an array of valid plugin IDs`, 400, { pluginId, serviceId });
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const target of targets) {
    if (target === pluginId) {
      throw new HelmxError('plugin_dependency_cycle', `Plugin ${pluginId} service ${serviceId} reconcileAfter cannot reference itself`, 409, { pluginId, serviceId, cycle: [pluginId, pluginId] });
    }
    if (!seen.has(target)) { seen.add(target); out.push(target); }
  }
  return out.length > 0 ? out : undefined;
}

export function createPluginContext(options: CreatePluginContextOptions): HelmxPluginContext {
  const {
    state, epoch, pipelines, capabilityRegistry, capabilityServiceRegistry,
    uiRegistry, docRegistry, kvRegistry, channelRegistry, configStore,
    hostDeps, getActivePluginIds, assertNotDisposed, assertContextUsable, isRegisteredState,
  } = options;
  const pluginId = state.definition.id;
  const inStopWindow = () => state.stopWindow && isRegisteredState(state) && state.epoch === epoch;

  const assertOpen = (what: string) => {
    assertNotDisposed();
    if (epoch !== state.epoch || state.phase !== 'defining') {
      throw new HelmxError('plugin_context_closed', `Plugin ${pluginId} definePlugin context has closed (disabled or entered a new enablement cycle); cannot ${what}`, 409);
    }
  };
  const assertHandleUsable = (what: string) => { if (!inStopWindow()) assertContextUsable(state, epoch, what); };
  const assertConfigUsable = () => {
    if (inStopWindow()) return;
    assertNotDisposed();
    if (!isRegisteredState(state) || epoch !== state.epoch || state.phase === 'deactivating' || state.servicesStopped === true || !(state.phase === 'defining' || state.enabled)) {
      throw new HelmxError('plugin_context_closed', `Plugin ${pluginId} context has closed (disabled or entered a new enablement cycle); cannot read config`, 409);
    }
  };
  const addHook = <N extends HookName>(name: N, fn: HookHandler<N>, opts?: HookOptions) => {
    assertOpen(`add ${name} hook`);
    (pipelines.get(name) as unknown as HookPipeline<N>).add(pluginId, fn, opts?.priority ?? 0);
    state.hooks.add(name);
  };
  const trackRelease = (cleanup: () => void): (() => void) => {
    const release = idempotentRelease(cleanup);
    state.hostReleases.add(release);
    return () => { state.hostReleases.delete(release); release(); };
  };

  const ui = {} as Record<UiSurfaceMethodName, (spec: unknown) => void>;
  for (const surface of KNOWN_PLUGIN_UI_SURFACES) {
    const method = UI_SURFACES[surface].method;
    ui[method] = (spec: unknown) => {
      assertOpen(`declare ui.${method}`);
      uiRegistry.registerUi(pluginId, surface, spec, state.definition.clientRoot);
    };
  }

  const composerIntentIds = new Set<string>()
  const composerIntentMetaKeys = new Set<string>()
  const registerComposerIntent = (spec: ComposerIntentSpec): void => {
    assertOpen(`declare composer intent ${spec.id}`)
    if (typeof spec.id !== 'string' || spec.id.trim() === '' || typeof spec.metaKey !== 'string' || spec.metaKey.trim() === '' ||
      spec.metaKey === COMPOSER_INTENT_META_KEY || !spec.metaKey.startsWith(`${pluginId}.`)) {
      throw new HelmxError('invalid_composer_intent', `Plugin ${pluginId} composer intent metaKey must be namespaced as ${pluginId}.<name>`, 400, { pluginId })
    }
    if (typeof spec.match !== 'function' || typeof spec.resolve !== 'function') {
      throw new HelmxError('invalid_composer_intent', `Plugin ${pluginId} composer intent ${spec.id} requires match and resolve functions`, 400, { pluginId, id: spec.id })
    }
    if (composerIntentIds.has(spec.id)) {
      throw new HelmxError('duplicate_composer_intent', `Plugin ${pluginId} already declared composer intent ${spec.id}`, 409, { pluginId, id: spec.id })
    }
    if (composerIntentMetaKeys.has(spec.metaKey)) {
      throw new HelmxError('duplicate_composer_intent', `Plugin ${pluginId} already uses composer intent metaKey ${spec.metaKey}`, 409, { pluginId, metaKey: spec.metaKey })
    }
    composerIntentIds.add(spec.id)
    composerIntentMetaKeys.add(spec.metaKey)
    const registrationId = `${pluginId}:${spec.id}`
    const sectionId = `composer.intent.${registrationId}`
    const isJsonSafe = (value: unknown, depth = 0): boolean => {
      if (depth > 8) return false
      if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
      if (typeof value === 'number') return Number.isFinite(value)
      if (Array.isArray(value)) return value.length <= 1024 && value.every((item) => isJsonSafe(item, depth + 1))
      if (typeof value !== 'object') return false
      const proto = Object.getPrototypeOf(value)
      return (proto === Object.prototype || proto === null) && Object.keys(value).length <= 64 && Object.values(value).every((item) => item !== undefined && isJsonSafe(item, depth + 1))
    }
    type IntentEnvelopeEntry = { name: string; sectionId: string; section?: string }
    const readEnvelope = (meta: Record<string, unknown> | undefined): Record<string, IntentEnvelopeEntry> => {
      const raw = meta?.[COMPOSER_INTENT_META_KEY]
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
      const out: Record<string, IntentEnvelopeEntry> = {}
      for (const [key, value] of Object.entries(raw)) {
        if (value === null || typeof value !== 'object' || Array.isArray(value)) continue
        const entry = value as Record<string, unknown>
        if (typeof entry['name'] !== 'string' || typeof entry['sectionId'] !== 'string') continue
        if (entry['section'] !== undefined && typeof entry['section'] !== 'string') continue
        out[key] = { name: entry['name'], sectionId: entry['sectionId'], ...(entry['section'] !== undefined ? { section: entry['section'] } : {}) }
      }
      return out
    }
    const updateIntentMeta = (input: { meta?: Record<string, unknown> }, entry?: IntentEnvelopeEntry): Record<string, unknown> => {
      const nextMeta = { ...(input.meta ?? {}) } as Record<string, unknown>
      const envelope = readEnvelope(input.meta)
      if (entry === undefined) delete envelope[registrationId]
      else envelope[registrationId] = entry
      if (Object.keys(envelope).length === 0) delete nextMeta[COMPOSER_INTENT_META_KEY]
      else nextMeta[COMPOSER_INTENT_META_KEY] = envelope
      return nextMeta
    }
    addHook('input', async (payload) => {
      if (payload.input.origin !== 'human') return { action: 'continue' as const }
      const match = spec.match(payload.input)
      if (match === undefined) {
        await spec.clear?.(payload.conversationId)
        const nextMeta = updateIntentMeta(payload.input)
        delete nextMeta[spec.metaKey]
        if (nextMeta[COMPOSER_INTENT_META_KEY] === undefined && nextMeta[spec.metaKey] === undefined && payload.input.meta?.[COMPOSER_INTENT_META_KEY] === undefined && payload.input.meta?.[spec.metaKey] === undefined) return { action: 'continue' as const }
        return { action: 'transform' as const, value: { ...payload, input: { ...payload.input, meta: nextMeta } } }
      }
      if (typeof match !== 'object' || match === null || Array.isArray(match) || typeof match.name !== 'string' || match.name.trim() === '' ||
        (match.context !== undefined && typeof match.context !== 'string')) {
        throw new HelmxError('invalid_composer_intent', `Plugin ${pluginId} composer intent ${spec.id} returned an invalid match`, 500, { pluginId, id: spec.id })
      }
      const resolution = await spec.resolve({ conversationId: payload.conversationId, input: payload.input, match })
      if (resolution === undefined) {
        const nextMeta = updateIntentMeta(payload.input)
        return { action: 'transform' as const, value: { ...payload, input: { ...payload.input, meta: nextMeta } } }
      }
      if (typeof resolution !== 'object' || resolution === null || Array.isArray(resolution)) {
        throw new HelmxError('invalid_composer_intent', `Plugin ${pluginId} composer intent ${spec.id} returned an invalid resolution`, 500, { pluginId, id: spec.id })
      }
      if ('blockReason' in resolution) {
        const blocked = resolution as ComposerIntentBlock
        if (typeof blocked.blockReason !== 'string' || blocked.blockReason.trim() === '') {
          throw new HelmxError('invalid_composer_intent', `Plugin ${pluginId} composer intent ${spec.id} returned an empty block reason`, 500, { pluginId, id: spec.id })
        }
        return { action: 'block' as const, reason: blocked.blockReason }
      }
      if (resolution.data !== undefined && (!isPlainObject(resolution.data) || !isJsonSafe(resolution.data))) {
        throw new HelmxError('invalid_composer_intent', `Plugin ${pluginId} composer intent ${spec.id} returned non-JSON-safe data`, 500, { pluginId, id: spec.id })
      }
      if (resolution.section !== undefined && (typeof resolution.section !== 'string' || resolution.section.length > 65_536)) {
        throw new HelmxError('invalid_composer_intent', `Plugin ${pluginId} composer intent ${spec.id} returned an invalid section`, 500, { pluginId, id: spec.id })
      }
      const nextMeta = updateIntentMeta(payload.input, {
        name: match.name,
        sectionId,
        ...(resolution.section !== undefined ? { section: resolution.section } : {}),
      })
      if (resolution.data === undefined) delete nextMeta[spec.metaKey]
      else nextMeta[spec.metaKey] = resolution.data
      return { action: 'transform' as const, value: { ...payload, input: { ...payload.input, meta: nextMeta } } }
    }, { priority: -40 })
    addHook('before_turn', (turn) => {
      const latestHumanInput = [...turn.inputs].reverse().find((input) => input.origin === 'human')
      const matched = latestHumanInput === undefined ? undefined : spec.match(latestHumanInput)
      const entry = readEnvelope(latestHumanInput?.meta)[registrationId]
      const section = matched !== undefined && entry !== undefined && matched.name === entry.name && entry.sectionId === sectionId && entry.section !== undefined
        ? { id: sectionId, text: entry.section }
        : undefined
      const withoutOwnSection = turn.sections.filter((item) => item.id !== sectionId)
      const existing = turn.sections.find((item) => item.id === sectionId)
      if (section === undefined) {
        if (existing === undefined) return
        return { action: 'transform' as const, value: { ...turn, sections: withoutOwnSection } }
      }
      if (existing?.text === section.text && existing.id === section.id) return
      return { action: 'transform' as const, value: { ...turn, sections: [...withoutOwnSection, section] } }
    }, { priority: -40 })
  }

  return {
    pluginId,
    dataDir: state.dataDir,
    getConfig: () => { assertConfigUsable(); return resolveEffectiveConfig(state.configSchema, configStore ? configStore.get(pluginId, state.configSchema ?? undefined) : {}) as never; },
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
    tool: (spec) => { assertOpen(`declare tool ${spec.name}`); capabilityRegistry.registerTool(pluginId, spec); },
    route: (spec) => { assertOpen(`declare route ${spec.path}`); capabilityRegistry.registerRoute(pluginId, spec); },
    channel: (spec) => { assertOpen(`declare channel ${(spec as { id?: unknown })?.id ?? '<unknown>'}`); channelRegistry.registerChannel(pluginId, spec); },
    doc: (name, initial, opts) => { assertOpen(`declare doc ${name}`); return docRegistry.registerDoc(pluginId, name, initial, opts, () => assertHandleUsable(`doc ${name} handle`)); },
    sessionDoc: (name, initial, opts) => { assertOpen(`declare sessionDoc ${name}`); return docRegistry.registerSessionDoc(pluginId, name, initial, opts, () => assertHandleUsable(`doc ${name} handle`)); },
    kv: <T = unknown>(namespace: string) => { assertHandleUsable(`kv ${namespace} handle`); return kvRegistry.createHandle<T>(pluginId, namespace, () => assertHandleUsable(`kv ${namespace} handle`)); },
    provide: <T,>(capabilityId: string, impl: T): (() => void) => {
      assertContextUsable(state, epoch, `provide ${capabilityId}`);
      const removeEntry = capabilityServiceRegistry.provide(pluginId, capabilityId, impl);
      const release = trackRelease(() => { if (removeEntry() && state.enabled) capabilityServiceRegistry.notifyChanged([capabilityId]); });
      if (isPluginStateActive(state)) capabilityServiceRegistry.notifyChanged([capabilityId]);
      return release;
    },
    consume: <T,>(capabilityId: string) => { assertContextUsable(state, epoch, `consume ${capabilityId}`); return capabilityServiceRegistry.consume<T>(capabilityId, getActivePluginIds()); },
    onCapabilityChanged: (capabilityId: string, listener: () => void): (() => void) => {
      assertContextUsable(state, epoch, `onCapabilityChanged ${capabilityId}`);
      return trackRelease(capabilityServiceRegistry.onCapabilityChanged(capabilityId, listener));
    },
    composerIntent: registerComposerIntent,
    service: (spec: PluginServiceSpec) => {
      assertOpen(`declare service ${spec.id}`);
      assertValidId('service', spec.id);
      for (const [field, desc] of SERVICE_FN_FIELDS) {
        if (spec[field] !== undefined && typeof spec[field] !== 'function') {
          throw new HelmxError('invalid_service_spec', `Plugin ${pluginId} service ${spec.id} ${String(field)} must be ${desc}`, 400, { pluginId, serviceId: spec.id });
        }
      }
      const reconcileAfter = normalizeServiceReconcileAfter(pluginId, spec.id, spec.reconcileAfter);
      if (state.services.some((s) => s.id === spec.id)) {
        throw new HelmxError('duplicate_service', `Plugin ${pluginId} declared duplicate service ${spec.id}`, 409);
      }
      state.services.push({ ...spec, ...(reconcileAfter !== undefined ? { reconcileAfter } : {}), pluginId, started: false, prepared: false, reconciled: false });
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
      return createHumanChannelHandle(state, epoch, hostDeps);
    },
    host: wrapHostApi(state, epoch, hostDeps),
  };
}
