/**
 * Shared `<dataDir>/installed-plugins/` directory visitor for startup scan (`scanExternalPlugins`)
 * and incremental discovery (`rescanExternalPlugins`).
 */
import {
  HelmxError,
  parseNonEmptyLocalizedText,
  type PluginBuildProvider,
  type PluginDiagnosticError,
  type PluginMutationOptions,
} from '@helmx/protocol';
import { nextPluginGeneration, registerPluginTsRoot, type BackendTsTransformFn } from '@helmx/env-io';
import { describeError } from './client-paths.js';
import { installedPluginDirectories } from './installed-plugins-dir.js';
import { failedPluginMeta, importPluginDefinition, normalizeDefinition, type ExternalPluginHost } from './external-loader.js';

export interface ExternalPluginScanOptions extends PluginMutationOptions {
  dataDir: string;
  host: ExternalPluginHost;
  buildProvider?: PluginBuildProvider;
}

function resolveFailedPluginId(dirPath: string, dirName: string, existingIds: Set<string>) {
  const { id: declaredId, safeName, meta } = failedPluginMeta(dirPath, dirName);
  let id = existingIds.has(declaredId) ? safeName : declaredId;
  for (let n = 1; existingIds.has(id); n += 1) id = `${safeName}-${dirName.length}-${n}`;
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
  const { dataDir, host: plugins, buildProvider, assertBeforeCommit } = options;
  const transform: BackendTsTransformFn | undefined = buildProvider?.transformBackendTs;
  const registered: string[] = [];
  let skipped = 0;
  const summaries = await plugins.list();
  const existingIds = new Set(summaries.map((s) => s.id));
  // Failed entries have no executable identity, and their manifest ID can differ from the directory name.
  const failedDirs = new Set(summaries.filter(s => s.error?.stage === 'scan').map(s => s.error?.details?.['dirPath']));
  for (const { name, dir: dirPath } of installedPluginDirectories(dataDir)) {
    if (incremental && (existingIds.has(name) || failedDirs.has(dirPath))) {
      skipped += 1;
      continue;
    }
    assertBeforeCommit?.();
    const releaseTsRoot = registerPluginTsRoot(dirPath, { transform });
    try {
      let definition = await importPluginDefinition(dirPath);
      if (existingIds.has(definition.id)) {
        definition = await importPluginDefinition(dirPath, undefined, { generation: nextPluginGeneration(dirPath) });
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
      await plugins.register(normalized, { enabled: false, isolateFailure: true, tsRoot: dirPath, assertBeforeCommit });
      registered.push(normalized.id);
    } catch (err) {
      // A denied registration must not create a failed plugin placeholder either.
      assertBeforeCommit?.();
      registerScanFailure(plugins, dirPath, name, existingIds, err);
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
