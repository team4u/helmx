/**
 * Plugin dependency normalization, cycle detection, dependent lookup, and Kahn topological sorting.
 */
import { HelmxError, type PluginDefinition } from '@helmx/protocol';
import type { PluginState } from './types.js';

export const PLUGIN_ID_PATTERN = /^[A-Za-z0-9:_-]+$/;

export function isPluginStateActive(state: PluginState): boolean {
  return state.enabled && state.phase === 'idle' && state.lastError === undefined;
}

export function getActiveEnabledPluginIds(plugins: ReadonlyMap<string, PluginState>): string[] {
  const ids: string[] = [];
  for (const [id, state] of plugins) if (isPluginStateActive(state)) ids.push(id);
  return ids;
}

export function normalizeDependencies(definition: PluginDefinition): string[] {
  const deps = definition.dependencies;
  if (deps === undefined) return [];
  if (!Array.isArray(deps) || deps.some((d) => typeof d !== 'string' || !PLUGIN_ID_PATTERN.test(d))) {
    throw new HelmxError(
      'invalid_plugin_definition',
      `Plugin ${definition.id} dependencies must be an array of plugin IDs (letters, digits, :, _, - only; version specifiers not supported)`,
      400,
      { pluginId: definition.id, dependencies: Array.isArray(deps) ? deps.map((d) => String(d)) : String(deps) },
    );
  }
  if (deps.includes(definition.id)) {
    throw new HelmxError('plugin_dependency_cycle', `Plugin ${definition.id} declared a self-dependency cycle`, 409, {
      pluginId: definition.id,
      cycle: [definition.id, definition.id],
    });
  }
  return [...new Set(deps)];
}

export function findDependencyCycle(
  startPluginId: string,
  startDependencies: readonly string[],
  dependenciesOf: (pluginId: string) => string[] | undefined,
): string[] | undefined {
  const path = [startPluginId];
  const onPath = new Set([startPluginId]);
  const visited = new Set<string>();
  const walk = (deps: readonly string[]): string[] | undefined => {
    for (const dep of deps) {
      if (dep === startPluginId) return [...path, startPluginId];
      if (onPath.has(dep) || visited.has(dep)) continue;
      const depDeps = dependenciesOf(dep);
      if (depDeps === undefined) continue;
      path.push(dep); onPath.add(dep);
      const found = walk(depDeps);
      if (found !== undefined) return found;
      path.pop(); onPath.delete(dep); visited.add(dep);
    }
    return undefined;
  };
  return walk(startDependencies);
}

function indexDependents(states: Iterable<PluginState>, reconcile = false): Map<string, PluginState[]> {
  const dependents = new Map<string, PluginState[]>();
  for (const state of states) {
    const dependencies = new Set(state.dependencies);
    if (reconcile) {
      for (const service of state.services) for (const id of service.reconcileAfter ?? []) dependencies.add(id);
    }
    for (const id of dependencies) {
      const list = dependents.get(id);
      if (list) list.push(state);
      else dependents.set(id, [state]);
    }
  }
  return dependents;
}

export function topoSortByDependencies(states: PluginState[], reconcile = false): PluginState[] {
  const dependents = indexDependents(states, reconcile);
  const remaining = new Map<PluginState, number>();
  // Only edges from participating plugins count. Soft ordering may name absent or disabled plugins.
  for (const state of states) {
    for (const child of dependents.get(state.definition.id) ?? []) remaining.set(child, (remaining.get(child) ?? 0) + 1);
  }
  const ordered = states.filter(state => !remaining.has(state));
  for (let i = 0; i < ordered.length; i++) {
    for (const child of dependents.get(ordered[i]!.definition.id) ?? []) {
      const count = remaining.get(child)! - 1;
      remaining.set(child, count);
      if (count === 0) ordered.push(child);
    }
  }
  if (ordered.length !== states.length) {
    const stuck = states.filter(state => remaining.get(state)).map(state => state.definition.id);
    throw new HelmxError('plugin_dependency_cycle', `Plugin dependency graph contains a cycle and cannot be sorted: ${stuck.join(' -> ')}`, 409, { pluginIds: stuck });
  }
  return ordered;
}

export function assertNoDependencyCycle(plugins: ReadonlyMap<string, PluginState>, pluginId: string, dependencies: readonly string[]): void {
  const cycle = findDependencyCycle(pluginId, dependencies, (id) => plugins.get(id)?.dependencies);
  if (cycle !== undefined) {
    throw new HelmxError('plugin_dependency_cycle', `Plugin ${pluginId} declared a dependency cycle: ${cycle.join(' -> ')}`, 409, { pluginId, cycle });
  }
}

export function assertDependenciesSatisfied(plugins: ReadonlyMap<string, PluginState>, pluginId: string, dependencies: readonly string[]): void {
  for (const dep of dependencies) {
    const depState = plugins.get(dep);
    if (depState === undefined) {
      throw new HelmxError('plugin_dependency_missing', `Plugin ${pluginId} depends on ${dep}, which is not registered (install/register and enable it first)`, 409, { pluginId, dependency: dep });
    }
    if (!isPluginStateActive(depState)) {
      throw new HelmxError(
        'plugin_dependency_not_enabled',
        `Plugin ${pluginId} depends on ${dep}, which is not active (dependencies must be registered, enabled, and error-free)`,
        409,
        {
          pluginId,
          dependency: dep,
          dependencyEnabled: depState.enabled,
          dependencyPhase: depState.phase,
          ...(depState.lastError !== undefined ? { dependencyStatus: 'failed' } : {}),
        },
      );
    }
  }
}

export function collectDependents(plugins: ReadonlyMap<string, PluginState>, pluginId: string): PluginState[] {
  const dependents = indexDependents(plugins.values());
  const out: PluginState[] = [];
  const seen = new Set([pluginId]);
  // Set iteration visits newly added IDs in insertion order, preserving breadth-first notifications.
  for (const parent of seen) {
    for (const state of dependents.get(parent) ?? []) {
      if (seen.has(state.definition.id) || (!state.enabled && state.phase !== 'defining')) continue;
      seen.add(state.definition.id);
      out.push(state);
    }
  }
  return out;
}

export function dependencyUsages(plugins: ReadonlyMap<string, PluginState>, pluginId: string) {
  return collectDependents(plugins, pluginId).map(({ definition, enabled }) => ({
    kind: 'plugin_dependency', id: definition.id,
    label: `Plugin ${definition.id} depends on ${pluginId} (${enabled ? 'enabled' : 'enabling'})`,
  }));
}

export function assertNoEnabledDependents(plugins: ReadonlyMap<string, PluginState>, pluginId: string): void {
  const usages = dependencyUsages(plugins, pluginId);
  if (!usages.length) return;
  throw new HelmxError('plugin_in_use',
    `Plugin ${pluginId} is required by ${usages.length} plugin(s) (${usages.map(u => u.id).join(', ')}); disable or remove dependents first`,
    409, { pluginId, usages });
}

export function markDependentsBroken(plugins: ReadonlyMap<string, PluginState>, pluginId: string, emitChanged: (dep: PluginState) => void): void {
  for (const dep of collectDependents(plugins, pluginId)) {
    if (!dep.enabled) continue;
    dep.lastError = {
      code: 'plugin_dependency_not_enabled',
      message: `Dependency ${pluginId} was force-disabled; disable this plugin, re-enable ${pluginId}, then re-enable this plugin`,
      stage: 'enable',
      details: { pluginId: dep.definition.id, dependency: pluginId, forced: true },
    };
    emitChanged(dep);
  }
}

export function enabledStatesInDependencyOrder(plugins: ReadonlyMap<string, PluginState>): PluginState[] {
  return topoSortByDependencies([...plugins.values()].filter((s) => s.enabled));
}

export function enabledStatesInReconcileOrder(plugins: ReadonlyMap<string, PluginState>): PluginState[] {
  return topoSortByDependencies([...plugins.values()].filter(isPluginStateActive), true);
}
