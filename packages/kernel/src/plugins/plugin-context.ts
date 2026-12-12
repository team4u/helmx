/**
 * Builds the `HelmxPluginContext` passed to `definePlugin` (hook, action, tool, route, doc, sessionDoc, service, provider, ui, and host).
 */
import {
  HelmxError,
  KNOWN_PLUGIN_UI_SURFACES,
  UI_SURFACES,
  validatePluginConfigFieldSchema,
  type HelmxPluginContext,
  type HookHandler,
  type HookName,
  type HookOptions,
  type PluginConfigFieldSchema,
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
import { assertValidId, idempotentRelease, jsonClone } from './shared.js';
import { isPluginStateActive, resolveEffectiveConfig } from './lifecycle-helpers.js';
import { assertValidProviderShape, normalizePluginProviderOptions } from './provider-coordinator.js';
import { wrapHostApi, type HostApiDependencies } from './host-api.js';
import { createHumanChannelHandle, normalizeHumanChannelSpec } from './human-channel.js';
import type {
  PluginConfigStore,
  PluginState,
} from './types.js';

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

const UNSAFE_CONFIG_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const PLUGIN_ID_PATTERN = /^[A-Za-z0-9:_-]+$/;

/**
 * Declaration boundary guard for `ctx.configSchema`: validates field keys, types (`string | number |
 * boolean | string[]`), display copy (`label` / `description`), `format`, `enum`, numeric bounds,
 * `secret` / `required` flags, and `default` via the single shared protocol validator.
 */
function assertValidConfigSchema(
  pluginId: string,
  schema: Record<string, PluginConfigFieldSchema>,
): void {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    throw new HelmxError('invalid_config_schema', `plugin ${pluginId} configSchema must be object`, 400, { pluginId });
  }
  for (const [key, field] of Object.entries(schema)) {
    if (key.length === 0 || UNSAFE_CONFIG_KEYS.has(key)) {
      throw new HelmxError(
        'invalid_config_schema',
        `Plugin ${pluginId} config field key ${JSON.stringify(key)} is invalid`,
        400,
        { pluginId, field: key },
      );
    }
    const reason = validatePluginConfigFieldSchema(field, {
      allowSecretDefault: true,
      requireBooleanFlags: false,
    });
    if (reason !== undefined) {
      throw new HelmxError(
        'invalid_config_schema',
        `Plugin ${pluginId} config field ${key} ${reason}`,
        400,
        { pluginId, field: key },
      );
    }
  }
}

/** Validates and deduplicates optional `service.reconcileAfter` soft-ordering plugin IDs. */
function normalizeServiceReconcileAfter(
  pluginId: string,
  serviceId: string,
  targets: readonly string[] | undefined,
): string[] | undefined {
  if (targets === undefined) return undefined;
  if (!Array.isArray(targets) || targets.some((t) => typeof t !== 'string' || !PLUGIN_ID_PATTERN.test(t))) {
    throw new HelmxError(
      'invalid_service_spec',
      `Plugin ${pluginId} service ${serviceId} reconcileAfter must be an array of valid plugin IDs`,
      400,
      { pluginId, serviceId },
    );
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const target of targets) {
    if (target === pluginId) {
      throw new HelmxError(
        'plugin_dependency_cycle',
        `Plugin ${pluginId} service ${serviceId} reconcileAfter cannot reference itself`,
        409,
        { pluginId, serviceId, cycle: [pluginId, pluginId] },
      );
    }
    if (seen.has(target)) continue;
    seen.add(target);
    out.push(target);
  }
  return out.length > 0 ? out : undefined;
}

export function createPluginContext(options: CreatePluginContextOptions): HelmxPluginContext {
  const {
    state,
    epoch,
    pipelines,
    capabilityRegistry,
    capabilityServiceRegistry,
    uiRegistry,
    docRegistry,
    kvRegistry,
    channelRegistry,
    configStore,
    hostDeps,
    getActivePluginIds,
    assertNotDisposed,
    assertContextUsable,
    isRegisteredState,
  } = options;
  const pluginId = state.definition.id;

  /** Registration methods are only valid during `definePlugin` execution for this enablement cycle. */
  const assertOpen = (what: string) => {
    assertNotDisposed();
    if (epoch !== state.epoch || state.phase !== 'defining') {
      throw new HelmxError(
        'plugin_context_closed',
        `Plugin ${pluginId} definePlugin context has closed (disabled or entered a new enablement cycle); cannot ${what}`,
        409,
      );
    }
  };

  /**
   * Doc handles remain writable throughout the active cycle and invalidate on disable or cycle advance.
   * Exception: during a controlled service shutdown window (`PluginState.stopWindow`), handles of matching
   * epoch may still flush final state.
   */
  const assertDocUsable = (name: string) => {
    if (state.stopWindow && isRegisteredState(state) && state.epoch === epoch) {
      return;
    }
    assertContextUsable(state, epoch, `doc ${name} handle`);
  };

  const assertKvUsable = (namespace: string) => {
    if (state.stopWindow && isRegisteredState(state) && state.epoch === epoch) {
      return;
    }
    assertContextUsable(state, epoch, `kv ${namespace} handle`);
  };

  /**
   * Config reads remain valid during `defining`, active `idle`, and the controlled `stopWindow`
   * (plugins read config during define, runtime, and service stop), and reject with
   * `409 plugin_context_closed` once disabled or after epoch advance.
   */
  const assertConfigUsable = () => {
    if (state.stopWindow && isRegisteredState(state) && state.epoch === epoch) {
      return;
    }
    assertNotDisposed();
    if (
      !isRegisteredState(state) ||
      epoch !== state.epoch ||
      state.phase === 'deactivating' ||
      state.servicesStopped === true ||
      !(state.phase === 'defining' || state.enabled)
    ) {
      throw new HelmxError(
        'plugin_context_closed',
        `Plugin ${pluginId} context has closed (disabled or entered a new enablement cycle); cannot read config`,
        409,
      );
    }
  };

  const addHook = <N extends HookName>(name: N, fn: HookHandler<N>, opts?: HookOptions) => {
    assertOpen(`add ${name} hook`);
    (pipelines.get(name) as unknown as HookPipeline<N>).add(pluginId, fn, opts?.priority ?? 0);
    state.hooks.add(name);
  };

  const host = wrapHostApi(state, epoch, hostDeps);

  // ctx.ui: one registration method per protocol UI_SURFACES entry. PluginUiRegistry itself is
  // derived from that descriptor, so the loop assigns every method; the empty seed cast is the
  // only one (each registrar accepts unknown and is structurally assignable to PluginUiRegistry).
  const ui = {} as Record<UiSurfaceMethodName, (spec: unknown) => void>;
  for (const surface of KNOWN_PLUGIN_UI_SURFACES) {
    const method = UI_SURFACES[surface].method;
    ui[method] = (spec: unknown) => {
      assertOpen(`declare ui.${method}`);
      uiRegistry.registerUi(pluginId, surface, spec, state.definition.clientRoot);
    };
  }

  const ctx: HelmxPluginContext = {
    pluginId,
    dataDir: state.dataDir,
    getConfig: () => {
      assertConfigUsable();
      const stored = configStore ? configStore.get(pluginId) : {};
      return resolveEffectiveConfig(state.configSchema, stored) as never;
    },
    configSchema: (schema) => {
      assertOpen('declare configSchema');
      if (state.configSchema) {
        throw new HelmxError('duplicate_config_schema', `Plugin ${pluginId} declared duplicate configSchema`, 409);
      }
      assertValidConfigSchema(pluginId, schema);
      state.configSchema = jsonClone(schema);
    },

    hook: {
      onInput: (fn, o) => addHook('input', fn, o),
      onBeforeTurn: (fn, o) => addHook('before_turn', fn, o),
      onAgentSpawn: (fn, o) => addHook('agent_spawn', fn, o),
      onTurnSettled: (fn, o) => addHook('turn_settled', fn, o),
    },

    action: (spec) => {
      assertOpen(`declare action ${spec.id}`);
      capabilityRegistry.registerAction(pluginId, spec);
    },

    tool: (spec) => {
      assertOpen(`declare tool ${spec.name}`);
      capabilityRegistry.registerTool(pluginId, spec);
    },

    route: (spec) => {
      assertOpen(`declare route ${spec.path}`);
      capabilityRegistry.registerRoute(pluginId, spec);
    },

    channel: (spec) => {
      assertOpen(`declare channel ${(spec as { id?: unknown })?.id ?? '<unknown>'}`);
      channelRegistry.registerChannel(pluginId, spec);
    },

    doc: (name, initial, opts) => {
      assertOpen(`declare doc ${name}`);
      return docRegistry.registerDoc(pluginId, name, initial, opts, () => assertDocUsable(name));
    },

    sessionDoc: (name, initial, opts) => {
      assertOpen(`declare sessionDoc ${name}`);
      return docRegistry.registerSessionDoc(pluginId, name, initial, opts, () => assertDocUsable(name));
    },

    kv: <T = unknown>(namespace: string) => {
      assertKvUsable(namespace);
      return kvRegistry.createHandle<T>(pluginId, namespace, () => assertKvUsable(namespace));
    },

    provide: <T,>(capabilityId: string, impl: T): (() => void) => {
      assertContextUsable(state, epoch, `provide ${capabilityId}`);
      const removeEntry = capabilityServiceRegistry.provide(pluginId, capabilityId, impl);
      const release = idempotentRelease(() => {
        const removed = removeEntry();
        if (removed && state.enabled) {
          capabilityServiceRegistry.notifyChanged([capabilityId]);
        }
      });
      state.hostReleases.add(release);
      if (isPluginStateActive(state)) {
        capabilityServiceRegistry.notifyChanged([capabilityId]);
      }
      return () => {
        state.hostReleases.delete(release);
        release();
      };
    },

    consume: <T,>(capabilityId: string) => {
      assertContextUsable(state, epoch, `consume ${capabilityId}`);
      return capabilityServiceRegistry.consume<T>(capabilityId, getActivePluginIds());
    },

    onCapabilityChanged: (capabilityId: string, listener: () => void): (() => void) => {
      assertContextUsable(state, epoch, `onCapabilityChanged ${capabilityId}`);
      const unsubscribe = capabilityServiceRegistry.onCapabilityChanged(capabilityId, listener);
      const release = idempotentRelease(unsubscribe);
      state.hostReleases.add(release);
      return () => {
        state.hostReleases.delete(release);
        release();
      };
    },

    service: (spec: PluginServiceSpec) => {
      assertOpen(`declare service ${spec.id}`);
      assertValidId('service', spec.id);
      if (spec.liveTasks !== undefined && typeof spec.liveTasks !== 'function') {
        throw new HelmxError(
          'invalid_service_spec',
          `Plugin ${pluginId} service ${spec.id} liveTasks must be a function returning a string array`,
          400,
          { pluginId, serviceId: spec.id },
        );
      }
      if (spec.prepare !== undefined && typeof spec.prepare !== 'function') {
        throw new HelmxError(
          'invalid_service_spec',
          `Plugin ${pluginId} service ${spec.id} prepare must be a function`,
          400,
          { pluginId, serviceId: spec.id },
        );
      }
      if (spec.reconcile !== undefined && typeof spec.reconcile !== 'function') {
        throw new HelmxError(
          'invalid_service_spec',
          `Plugin ${pluginId} service ${spec.id} reconcile must be a function`,
          400,
          { pluginId, serviceId: spec.id },
        );
      }
      if (spec.nodeBusyReason !== undefined && typeof spec.nodeBusyReason !== 'function') {
        throw new HelmxError(
          'invalid_service_spec',
          `Plugin ${pluginId} service ${spec.id} nodeBusyReason must be a function`,
          400,
          { pluginId, serviceId: spec.id },
        );
      }
      if (spec.recoveryNodeIds !== undefined && typeof spec.recoveryNodeIds !== 'function') {
        throw new HelmxError(
          'invalid_service_spec',
          `Plugin ${pluginId} service ${spec.id} recoveryNodeIds must be a function`,
          400,
          { pluginId, serviceId: spec.id },
        );
      }
      const reconcileAfter = normalizeServiceReconcileAfter(pluginId, spec.id, spec.reconcileAfter);
      if (state.services.some((s) => s.id === spec.id)) {
        throw new HelmxError('duplicate_service', `Plugin ${pluginId} declared duplicate service ${spec.id}`, 409);
      }
      state.services.push({
        ...spec,
        ...(reconcileAfter !== undefined ? { reconcileAfter } : {}),
        pluginId,
        started: false,
        prepared: false,
        reconciled: false,
      });
    },

    provider: (provider: Provider, options?: PluginProviderOptions) => {
      assertOpen(`declare provider ${(provider as { id?: unknown })?.id ?? '<unknown>'}`);
      assertValidProviderShape(pluginId, provider);
      const normalizedOptions = normalizePluginProviderOptions(`Plugin ${pluginId}`, provider.id, options);
      if (state.providers.some((p) => p.provider.id === provider.id)) {
        throw new HelmxError('duplicate_provider', `Plugin ${pluginId} declared duplicate provider ${provider.id}`, 409);
      }
      state.providers.push({
        provider,
        ...(normalizedOptions !== undefined ? { options: normalizedOptions } : {}),
        unregister: null,
      });
    },

    ui,

    humanChannel: (spec) => {
      assertOpen('declare humanChannel');
      if (state.humanChannel !== null) {
        throw new HelmxError(
          'duplicate_human_channel',
          `Plugin ${pluginId} declared duplicate humanChannel`,
          409,
          { pluginId },
        );
      }
      state.humanChannel = normalizeHumanChannelSpec(pluginId, spec);
      return createHumanChannelHandle(state, epoch, hostDeps);
    },

    host,
  };

  return ctx;
}
