/**
 * Plugin service start & reconcile barriers (`prepare -> start -> reconcile`, with fault isolation for external plugins) and reverse-topology shutdown.
 */
import { HelmxError } from '@helmx/protocol';
import { assertDependenciesSatisfied } from './plugin-host-deps.js';
import {
  prepareServices,
  reconcileServices,
  rollbackStartedPluginServices,
  startServices,
  stopServicesQuietly,
} from './service-coordinator.js';
import { toJsonSafeError, type JsonSafeErrorInfo } from './shared.js';
import type { PluginState } from './types.js';

export async function activatePluginServices(
  state: PluginState,
  servicesStarted: boolean,
  servicesReconciled = false,
): Promise<void> {
  if (!servicesStarted) return;
  await prepareServices(state);
  await startServices(state);
  if (servicesReconciled) {
    await reconcileServices(state);
  }
}

/**
 * Global service prepare barrier: runs `prepare()` for all enabled plugins in dependency order,
 * re-checking hard dependencies before each plugin and isolating external-plugin failures.
 * Idempotent: `prepareServices` skips services whose `prepared` flag is already true.
 */
export async function runServicePrepareBarrier(
  plugins: ReadonlyMap<string, PluginState>,
  enabledInOrder: PluginState[],
  onIsolatedFailure: (state: PluginState, err: unknown) => Promise<void>,
): Promise<PluginState[]> {
  const prepared: PluginState[] = [];
  for (const state of enabledInOrder) {
    if (!state.enabled) continue;
    try {
      assertDependenciesSatisfied(plugins, state.definition.id, state.dependencies);
      await prepareServices(state);
      prepared.push(state);
    } catch (err) {
      if (state.isolateFailure !== true) {
        await rollbackStartedPluginServices(prepared, err);
      }
      await onIsolatedFailure(state, err);
    }
  }
  return prepared;
}

/**
 * Global service startup barrier: runs `prepare()` for all enabled plugins before `start()`,
 * re-checking hard dependencies before each step so an isolated dependency failure prevents
 * dependent plugins from running against a broken peer (`409 plugin_dependency_not_enabled`).
 */
export async function runServiceStartBarrier(
  plugins: ReadonlyMap<string, PluginState>,
  enabledInOrder: PluginState[],
  onIsolatedFailure: (state: PluginState, err: unknown) => Promise<void>,
): Promise<void> {
  const prepared = await runServicePrepareBarrier(plugins, enabledInOrder, onIsolatedFailure);
  const started: PluginState[] = [];
  for (const state of prepared) {
    if (!state.enabled) continue;
    try {
      assertDependenciesSatisfied(plugins, state.definition.id, state.dependencies);
      await startServices(state);
      started.push(state);
    } catch (err) {
      if (state.isolateFailure !== true) {
        await rollbackStartedPluginServices(started, err);
      }
      await onIsolatedFailure(state, err);
    }
  }
}

/**
 * Global post-startup reconciliation barrier: runs each active plugin's `reconcile()` in
 * topological order (`dependencies` + active soft `reconcileAfter`), re-checking hard
 * dependencies before each plugin.
 */
export async function runServiceReconcileBarrier(
  plugins: ReadonlyMap<string, PluginState>,
  enabledInReconcileOrder: PluginState[],
  onIsolatedFailure: (state: PluginState, err: unknown) => Promise<void>,
): Promise<void> {
  for (const state of enabledInReconcileOrder) {
    if (!state.enabled || state.lastError !== undefined) continue;
    try {
      assertDependenciesSatisfied(plugins, state.definition.id, state.dependencies);
      await reconcileServices(state);
    } catch (err) {
      if (state.isolateFailure !== true) {
        throw err;
      }
      await onIsolatedFailure(state, err);
    }
  }
}

/** Stops all enabled plugin services in reverse dependency order and aggregates any errors. */
export async function stopEnabledPluginServices(enabledInOrder: PluginState[]): Promise<void> {
  const errors: Array<{ pluginId: string; error: JsonSafeErrorInfo }> = [];
  for (const state of [...enabledInOrder].reverse()) {
    if (!state.enabled) continue;
    try {
      await stopServicesQuietly(state);
    } catch (err) {
      errors.push({ pluginId: state.definition.id, error: toJsonSafeError(err) });
    }
  }
  if (errors.length > 0) {
    throw new HelmxError(
      'plugin_service_stop_failed',
      `Failed to stop plugin services: ${errors.map((e) => e.pluginId).join(', ')}`,
      500,
      { errors },
    );
  }
}
