/**
 * Disposable doctor host: ephemeral `PluginHost` over in-memory stores whose every runtime
 * `ctx.host.*` port rejects with 501 `unsupported`.
 */
import { HelmxError, compareCodeUnit, type PluginBuildProvider, type PluginDoctorHost } from '@helmx/protocol';
import type { PluginDocStore } from './doc-registry.js';
import { PluginHost } from './plugin-host.js';
import type { PluginHostBackend, PluginKvStore, PluginSessionDocStore } from './types.js';

function getOrCreateMap<K, V>(map: Map<K, V>, key: K, create: () => V): V {
  let v = map.get(key);
  if (!v) { v = create(); map.set(key, v); }
  return v;
}

class DoctorDocStore implements PluginDocStore {
  private values = new Map<string, unknown>();
  get<T>(key: string, initial: T): T { return this.values.has(key) ? (structuredClone(this.values.get(key)) as T) : initial; }
  set<T>(key: string, value: T): void { this.values.set(key, structuredClone(value)); }
  deletePlugin(pluginId: string): void {
    const prefix = `${pluginId}:`;
    for (const key of [...this.values.keys()]) if (key.startsWith(prefix) && !key.slice(prefix.length).includes(':')) this.values.delete(key);
  }
  async flush(): Promise<void> {}
}

class DoctorSessionDocStore implements PluginSessionDocStore {
  private values = new Map<string, Map<string, Map<number, string>>>();
  get(pluginId: string, name: string, conversationId: number): string | undefined { return this.values.get(pluginId)?.get(name)?.get(conversationId); }
  put(pluginId: string, name: string, conversationId: number, valueJson: string): void {
    getOrCreateMap(getOrCreateMap(this.values, pluginId, () => new Map()), name, () => new Map()).set(conversationId, valueJson);
  }
  delete(pluginId: string, name: string, conversationId: number): void {
    const byName = this.values.get(pluginId);
    const byConv = byName?.get(name);
    if (!byName || !byConv) return;
    byConv.delete(conversationId);
    if (byConv.size === 0) byName.delete(name);
    if (byName.size === 0) this.values.delete(pluginId);
  }
  deletePlugin(pluginId: string): void { this.values.delete(pluginId); }
  listConversationIds(pluginId: string, name: string): number[] {
    const byConv = this.values.get(pluginId)?.get(name);
    return byConv ? [...byConv.keys()].sort((a, b) => a - b) : [];
  }
  async flush(): Promise<void> {}
}

class DoctorKvStore implements PluginKvStore {
  private values = new Map<string, Map<string, Map<string, { valueJson: string; updatedAt: number }>>>();
  get(pluginId: string, namespace: string, key: string) {
    const entry = this.values.get(pluginId)?.get(namespace)?.get(key);
    return entry ? { ...entry } : undefined;
  }
  put(pluginId: string, namespace: string, key: string, valueJson: string): number {
    const updatedAt = Date.now();
    getOrCreateMap(getOrCreateMap(this.values, pluginId, () => new Map()), namespace, () => new Map()).set(key, { valueJson, updatedAt });
    return updatedAt;
  }
  delete(pluginId: string, namespace: string, key: string): boolean { return this.values.get(pluginId)?.get(namespace)?.delete(key) ?? false; }
  list(pluginId: string, namespace: string, opts?: { prefix?: string; limit?: number; cursor?: string }) {
    const byKey = this.values.get(pluginId)?.get(namespace);
    if (!byKey) return { items: [] };
    const keys = [...byKey.keys()]
      .filter((k) => (opts?.prefix === undefined || k.startsWith(opts.prefix)) && (opts?.cursor === undefined || compareCodeUnit(k, opts.cursor) > 0))
      .sort(compareCodeUnit);
    const hasMore = opts?.limit !== undefined && keys.length > opts.limit;
    const items = (hasMore ? keys.slice(0, opts.limit) : keys).flatMap((key) => {
      const e = byKey.get(key);
      return e ? [{ key, ...e }] : [];
    });
    const last = items[items.length - 1];
    return { items, ...(hasMore && last !== undefined ? { nextCursor: last.key } : {}) };
  }
  clearNamespace(pluginId: string, namespace: string): void { this.values.get(pluginId)?.delete(namespace); }
  deletePlugin(pluginId: string): void { this.values.delete(pluginId); }
  async flush(): Promise<void> {}
}

function unavailable(what: string): never {
  throw new HelmxError(
    'unsupported',
    `Doctor static check does not provide host runtime capability '${what}' (plugins must not invoke host ports at top level of definePlugin)`,
    501,
  );
}

function unavailableGroup(prefix: string): Record<string, () => never> {
  return new Proxy<Record<string, () => never>>({}, {
    get(_target, prop) {
      if (typeof prop !== 'string') return undefined;
      return () => unavailable(`${prefix}.${prop}`);
    },
  });
}

function doctorBackend(): PluginHostBackend {
  const fixed: Record<string, unknown> = {
    isClosing: () => false,
    redact: (text: string) => text,
    listActiveSpawnExecutions: () => [],
    onEvent: () => () => {},
    emitEvent: () => {},
    withFileLock: <T,>(_path: string, fn: () => Promise<T>): Promise<T> => fn(),
    nodeIpc: undefined,
    openTunnel: undefined,
    openPipeProcess: undefined,
    kitSync: undefined,
    profiles: unavailableGroup('host.profiles'),
    skills: unavailableGroup('host.skills'),
    secrets: unavailableGroup('host.secrets'),
    humanChannel: unavailableGroup('channel'),
    readOnlyGitHistory: unavailableGroup('host.readOnlyGitHistory'),
  };
  return new Proxy(fixed, {
    get(target, prop) {
      if (typeof prop !== 'string') return undefined;
      if (Object.hasOwn(target, prop)) return target[prop];
      return () => unavailable(`host.${prop}`);
    },
  }) as unknown as PluginHostBackend;
}

export function createPluginDoctorHost(dataDir: string, buildProvider?: PluginBuildProvider): PluginDoctorHost {
  return new PluginHost({
    dataDir,
    host: doctorBackend(),
    docs: new DoctorDocStore(),
    sessionDocs: new DoctorSessionDocStore(),
    kv: new DoctorKvStore(),
    deferServices: true,
    ...(buildProvider !== undefined ? { buildProvider } : {}),
  });
}
