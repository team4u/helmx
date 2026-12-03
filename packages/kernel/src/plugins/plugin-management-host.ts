/**
 * `PluginManagementHost` adapter: exposes the `PluginHost` registry surface plus the two host-only
 * mechanics the external plugin management (`@helmx/plugin-build`) needs but must not reimplement —
 * the in-flight guard (live tasks + busy providers) and durable persistent-data purge — and the
 * dry-run doctor host factory. Pure mechanism over host internals; no management policy here.
 */
import type { PluginDoctorHostFactory, PluginManagementHost } from '@helmx/protocol';
import type { PluginDocRegistry } from './doc-registry.js';
import type { PluginKvRegistry } from './kv-registry.js';
import { requirePlugin } from './plugin-host-transitions.js';
import { assertProvidersIdle } from './provider-coordinator.js';
import { assertNoLiveTasks } from './service-coordinator.js';
import type { PluginTaskTracker } from './tracking.js';
import type { PluginProviderPort, PluginState } from './types.js';

export interface PluginManagementHostDeps {
  plugins: ReadonlyMap<string, PluginState>;
  tracker: PluginTaskTracker;
  providers?: PluginProviderPort;
  docRegistry: PluginDocRegistry;
  kvRegistry: PluginKvRegistry;
  createDoctorHost: PluginDoctorHostFactory;
  host: Pick<
    PluginManagementHost,
    'register' | 'registerFailed' | 'unregister' | 'enable' | 'list' | 'notifyPluginChanged'
  >;
}

export function createPluginManagementHost(deps: PluginManagementHostDeps): PluginManagementHost {
  return {
    register: (definition, options) => deps.host.register(definition, options),
    registerFailed: (spec) => deps.host.registerFailed(spec),
    unregister: (pluginId, options) => deps.host.unregister(pluginId, options),
    enable: (pluginId) => deps.host.enable(pluginId),
    list: () => deps.host.list(),
    notifyPluginChanged: (pluginId) => deps.host.notifyPluginChanged(pluginId),
    assertPluginUpdateIdle: (pluginId) => {
      const state = requirePlugin(deps.plugins, pluginId);
      assertNoLiveTasks(pluginId, state, deps.tracker);
      assertProvidersIdle(pluginId, state, deps.providers);
    },
    purgePluginPersistentData: async (pluginId) => {
      // Await durable DELETE flush for docs, sessionDocs, and KV; failures reject so directory/install record stay intact for retry.
      await Promise.all([deps.docRegistry.purgePlugin(pluginId), deps.kvRegistry.purgePlugin(pluginId)]);
    },
    createDoctorHost: deps.createDoctorHost,
  };
}
