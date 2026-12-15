/**
 * Plugin dependency normalization, cycle detection, dependent lookup, and Kahn topological sorting.
 */
import { HelmxError, type PluginDefinition } from '@helmx/protocol';
import type { PluginState } from './types.js';

const PLUGIN_DEPENDENCY_ID_PATTERN = /^[A-Za-z0-9:_-]+$/;

export function isPluginStateActive(state: PluginState): boolean {
  return state.enabled && state.phase === 'idle' && state.lastError === undefined;
}

export function normalizeDependencies(definition: PluginDefinition): string[] {
  const deps = definition.dependencies;
  if (deps === undefined) return [];
  if (!Array.isArray(deps) || deps.some((d) => typeof d !== 'string' || !PLUGIN_DEPENDENCY_ID_PATTERN.test(d))) {
    throw new HelmxError(
      'invalid_plugin_definition',
      `Plugin ${definition.id} dependencies must be an array of plugin IDs (letters, digits, :, _, - only; version specifiers not supported)`,
      400,
      { pluginId: definition.id, dependencies: Array.isArray(deps) ? deps.map((d) => String(d)) : String(deps) },
    );
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const dep of deps) {
    if (dep === definition.id) {
      throw new HelmxError('plugin_dependency_cycle', `Plugin ${definition.id} declared a self-dependency cycle`, 409, {
        pluginId: definition.id,
        cycle: [definition.id, definition.id],
      });
    }
    if (!seen.has(dep)) { seen.add(dep); out.push(dep); }
  }
  return out;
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

export function topoSortByDependencies<T>(
  items: T[],
  idOf: (item: T) => string,
  dependenciesOf: (item: T) => readonly string[],
): T[] {
  const inSet = new Set(items.map(idOf));
  const depsOf = new Map<string, Set<string>>();
  const dependentsOf = new Map<string, string[]>();
  for (const item of items) {
    const id = idOf(item);
    const deps = new Set(dependenciesOf(item).filter((d) => inSet.has(d) && d !== id));
    depsOf.set(id, deps);
    for (const dep of deps) {
      const list = dependentsOf.get(dep) ?? [];
      list.push(id);
      dependentsOf.set(dep, list);
    }
  }
  const pending = items.filter((item) => (depsOf.get(idOf(item))?.size ?? 0) === 0);
  const queued = new Set(pending.map(idOf));
  const out: T[] = [];
  while (pending.length > 0) {
    const item = pending.shift()!;
    out.push(item);
    const id = idOf(item);
    for (const depId of dependentsOf.get(id) ?? []) {
      const deps = depsOf.get(depId)!;
      deps.delete(id);
      if (deps.size === 0 && !queued.has(depId)) {
        queued.add(depId);
        pending.push(items.find((i) => idOf(i) === depId)!);
      }
    }
  }
  if (out.length !== items.length) {
    const stuck = items.filter((i) => !out.includes(i)).map(idOf);
    throw new HelmxError('plugin_dependency_cycle', `Plugin dependency graph contains a cycle and cannot be sorted: ${stuck.join(' -> ')}`, 409, { pluginIds: stuck });
  }
  return out;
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
  const out: PluginState[] = [];
  const seen = new Set([pluginId]);
  const queue = [pluginId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const [id, s] of plugins) {
      if (seen.has(id) || (!s.enabled && s.phase !== 'defining') || !s.dependencies.includes(current)) continue;
      seen.add(id); out.push(s); queue.push(id);
    }
  }
  return out;
}

export function assertNoEnabledDependents(plugins: ReadonlyMap<string, PluginState>, pluginId: string): void {
  const dependents = collectDependents(plugins, pluginId);
  if (dependents.length === 0) return;
  throw new HelmxError(
    'plugin_in_use',
    `Plugin ${pluginId} is required by ${dependents.length} plugin(s) (${dependents.map((s) => s.definition.id).join(', ')}); disable or remove dependents first`,
    409,
    {
      pluginId,
      usages: dependents.map((s) => ({
        kind: 'plugin_dependency',
        id: s.definition.id,
        label: `Plugin ${s.definition.id} depends on ${pluginId} (${s.enabled ? 'enabled' : 'enabling'})`,
      })),
    },
  );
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
  return topoSortByDependencies([...plugins.values()].filter((s) => s.enabled), (s) => s.definition.id, (s) => s.dependencies);
}

export function enabledStatesInReconcileOrder(plugins: ReadonlyMap<string, PluginState>): PluginState[] {
  return topoSortByDependencies(
    [...plugins.values()].filter(isPluginStateActive),
    (s) => s.definition.id,
    (s) => {
      const edges = new Set(s.dependencies);
      for (const svc of s.services) for (const target of svc.reconcileAfter ?? []) edges.add(target);
      return [...edges];
    },
  );
}
