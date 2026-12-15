/**
 * Shared `<dataDir>/installed-plugins/` directory visitor for startup scan (`scanExternalPlugins`)
 * and incremental discovery (`rescanExternalPlugins`).
 */
import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  HelmxError,
  parseNonEmptyLocalizedText,
  type PluginBuildProvider,
  type PluginDiagnosticError,
} from '@helmx/protocol';
import { nextPluginGeneration, registerPluginTsRoot, type BackendTsTransformFn } from '@helmx/env-io';
import { describeError } from './client-paths.js';
import { externalPluginsDir } from './installed-plugins-dir.js';
import { importPluginDefinition, normalizeDefinition, resolvePluginEntry, type ExternalPluginHost } from './external-loader.js';
import { readManifestMeta } from './plugin-manifest.js';

export interface ExternalPluginScanOptions {
  dataDir: string;
  host: ExternalPluginHost;
  buildProvider?: PluginBuildProvider;
}

function resolveFailedPluginId(dirPath: string, dirName: string, existingIds: Set<string>) {
  const meta = readManifestMeta(dirPath);
  const manifestId = meta['id'];
  if (typeof manifestId === 'string' && /^[A-Za-z0-9_-]+$/.test(manifestId) && !existingIds.has(manifestId)) {
    return { id: manifestId, meta };
  }
  const safe = dirName.replace(/[^A-Za-z0-9_-]/g, '_') || 'external';
  let id = safe;
  for (let n = 1; existingIds.has(id); n += 1) id = `${safe}-${dirName.length}-${n}`;
  return { id, meta };
}

function registerScanFailure(
  plugins: ExternalPluginHost,
  dirPath: string,
  dirName: string,
  existingIds: Set<string>,
  err: unknown,
): void {
  if (!plugins.registerFailed) throw err;
  const error: PluginDiagnosticError =
    err instanceof HelmxError
      ? {
          code: err.code,
          message: err.message,
          stage: 'scan',
          ...(err.details !== undefined ? { details: err.details as Record<string, unknown> } : {}),
        }
      : { code: 'plugin_scan_failed', message: describeError(err), stage: 'scan' };
  const { id, meta } = resolveFailedPluginId(dirPath, dirName, existingIds);
  const name = parseNonEmptyLocalizedText(meta['name']);
  plugins.registerFailed({ id, ...(name !== undefined ? { name } : {}), error: { ...error, details: { ...(error.details ?? {}), dirPath } } });
  existingIds.add(id);
}

async function visitExternalPluginDirs(
  options: ExternalPluginScanOptions,
  incremental: boolean,
): Promise<{ registered: string[]; skipped: number }> {
  const { dataDir, host: plugins, buildProvider } = options;
  const transform: BackendTsTransformFn | undefined = buildProvider?.transformBackendTs;
  const registered: string[] = [];
  let skipped = 0;
  const existingIds = new Set((await plugins.list()).map((s) => s.id));
  const pluginsDir = externalPluginsDir(dataDir);

  let entries;
  try {
    entries = readdirSync(pluginsDir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { registered, skipped };
    throw err;
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const dirPath = resolve(pluginsDir, entry.name);
    if (incremental && existingIds.has(entry.name)) {
      skipped += 1;
      continue;
    }
    const releaseTsRoot = registerPluginTsRoot(dirPath, { transform });
    try {
      const entryPath = await resolvePluginEntry(dirPath);
      let definition = await importPluginDefinition(dirPath, entryPath);
      if (existingIds.has(definition.id)) {
        definition = await importPluginDefinition(dirPath, entryPath, { generation: nextPluginGeneration(dirPath) });
      }
      if (existingIds.has(definition.id)) {
        if (incremental) {
          skipped += 1;
          continue;
        }
        throw new HelmxError(
          'plugin_already_registered',
          `External plugin ${dirPath} id collides with an already registered plugin: ${definition.id}`,
          409,
          { dirPath, id: definition.id },
        );
      }
      const normalized = normalizeDefinition(definition, dirPath);
      existingIds.add(normalized.id);
      await plugins.register(normalized, { enabled: false, isolateFailure: true, tsRoot: dirPath });
      registered.push(normalized.id);
    } catch (err) {
      registerScanFailure(plugins, dirPath, entry.name, existingIds, err);
    } finally {
      releaseTsRoot();
    }
  }
  return { registered, skipped };
}

export async function scanExternalPlugins(options: ExternalPluginScanOptions): Promise<string[]> {
  return (await visitExternalPluginDirs(options, false)).registered;
}

export function rescanExternalPlugins(options: ExternalPluginScanOptions): Promise<{ registered: string[]; skipped: number }> {
  return visitExternalPluginDirs(options, true);
}
