/**
 * Persistent storage for managed plugin package install records (`config.json` `pluginPackages` key),
 * backed by `PluginPackagesConfigPort` with a synchronized in-memory mirror.
 */
import {
  HelmxError,
  isJsonObject,
  type PluginPackageRecord,
  type PluginPackageSource,
  type PluginPackagesConfigPort,
} from '@helmx/protocol';

const corrupt = (detail: string) => new HelmxError('config_corrupt', `Invalid config.json pluginPackages structure (${detail})`, 500);
const corruptSource = (pluginId: string, detail: string) =>
  new HelmxError('config_corrupt', `Invalid config.json pluginPackages.${pluginId}.source (${detail})`, 500);

function optionalStr(pluginId: string, field: string, value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value) throw corruptSource(pluginId, `${field} must be a non-empty string`);
  return value;
}

function assertSourceShape(pluginId: string, v: unknown): PluginPackageSource {
  if (!isJsonObject(v)) throw corruptSource(pluginId, 'must be an object');
  const raw = optionalStr(pluginId, 'raw', v['raw']);
  if (v['kind'] === 'npm') {
    if (typeof v['spec'] !== 'string' || !v['spec']) throw corruptSource(pluginId, 'npm source missing spec');
    return { kind: 'npm', raw: raw ?? `npm:${v['spec']}`, spec: v['spec'] };
  }
  if (v['kind'] === 'git') {
    if (typeof v['repo'] !== 'string' || !v['repo']) throw corruptSource(pluginId, 'git source missing repo');
    const ref = optionalStr(pluginId, 'ref', v['ref']);
    const subdirectory = optionalStr(pluginId, 'subdirectory', v['subdirectory']);
    return { kind: 'git', raw: raw ?? v['repo'], repo: v['repo'], ...(ref ? { ref } : {}), ...(subdirectory ? { subdirectory } : {}) };
  }
  if (v['kind'] === 'local') {
    if (typeof v['path'] !== 'string' || !v['path']) throw corruptSource(pluginId, 'local source missing path');
    return { kind: 'local', raw: raw ?? v['path'], path: v['path'] };
  }
  throw corruptSource(pluginId, `unknown kind: ${String(v['kind'])}`);
}

function parseRecord(pluginId: string, v: unknown): PluginPackageRecord {
  if (!isJsonObject(v)) throw corrupt(`${pluginId} must be a PluginPackageRecord object`);
  for (const key of ['id', 'installPath'] as const) {
    if (typeof v[key] !== 'string' || !v[key]) throw corrupt(`${pluginId}.${key} must be a non-empty string`);
  }
  if (typeof v['version'] !== 'string') throw corrupt(`${pluginId}.version must be a string`);
  for (const key of ['installedAt', 'updatedAt'] as const) {
    if (typeof v[key] !== 'number' || !Number.isFinite(v[key])) throw corrupt(`${pluginId}.${key} must be a number`);
  }
  return {
    id: v['id'] as string,
    pluginId,
    source: assertSourceShape(pluginId, v['source']),
    installPath: v['installPath'] as string,
    version: v['version'] as string,
    installedAt: v['installedAt'] as number,
    updatedAt: v['updatedAt'] as number,
  };
}

function readPackageMap(current: Record<string, unknown>): Record<string, unknown> {
  const existing = current['pluginPackages'];
  if (existing === undefined) return {};
  if (!isJsonObject(existing)) throw corrupt(`expected pluginId -> record map, got ${typeof existing}`);
  return existing;
}

export class PluginPackageManagerStore {
  private readonly config: PluginPackagesConfigPort;
  private mirror = new Map<string, PluginPackageRecord>();

  constructor(config: PluginPackagesConfigPort) {
    this.config = config;
  }

  async load(): Promise<void> {
    const map = readPackageMap(await this.config.get());
    this.mirror = new Map(Object.entries(map).map(([pid, v]) => [pid, parseRecord(pid, v)]));
  }

  getRecord(pluginId: string): PluginPackageRecord | undefined {
    return this.mirror.get(pluginId);
  }

  listRecords(): PluginPackageRecord[] {
    return [...this.mirror.values()];
  }

  async save(record: Omit<PluginPackageRecord, 'id'> & { id?: string }, assertBeforeCommit?: () => void): Promise<PluginPackageRecord> {
    let stored!: PluginPackageRecord;
    await this.config.updateBy((current) => {
      const map = readPackageMap(current);
      for (const [pid, v] of Object.entries(map)) parseRecord(pid, v);
      const prevId = isJsonObject(map[record.pluginId]) ? (map[record.pluginId] as Record<string, unknown>)['id'] : undefined;
      const id = record.id ?? (typeof prevId === 'string' && prevId ? prevId : `plugpkg-${record.pluginId}`);
      stored = { ...record, id } as PluginPackageRecord;
      return { ...current, pluginPackages: { ...map, [record.pluginId]: stored } };
    }, { beforeRename: assertBeforeCommit });
    this.mirror.set(stored.pluginId, stored);
    return stored;
  }

  async delete(pluginId: string): Promise<PluginPackageRecord> {
    let removed: PluginPackageRecord | undefined;
    await this.config.updateBy((current) => {
      const map = readPackageMap(current);
      if (map[pluginId] === undefined) return current;
      removed = parseRecord(pluginId, map[pluginId]);
      const next = { ...map };
      delete next[pluginId];
      return { ...current, pluginPackages: next };
    });
    if (!removed) throw new HelmxError('unknown_plugin_package', `Plugin ${pluginId} has no managed install record`, 404, { pluginId });
    this.mirror.delete(pluginId);
    return removed;
  }
}
