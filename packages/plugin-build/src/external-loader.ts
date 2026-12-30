/**
 * External plugin entrypoint resolution, dynamic import & definition validation, normalization,
 * source-directory lookup, and controlled hot reload with rollback.
 */
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  HelmxError,
  isBuiltinNamespace,
  isCoreNamespace,
  isReservedPluginNamespace,
  parseNonEmptyLocalizedText,
  pickDefinedFields,
  type PluginBuildProvider,
  type PluginDefinition,
  type PluginManagementHost,
  type PluginMutationOptions,
  type PluginRegisterFailedSpec,
  type PluginSummary,
} from '@helmx/protocol';
import {
  nextPluginGeneration,
  readPrebuiltClientManifest,
  registerPluginTsRoot,
  verifyPrebuiltClientDir,
  type BackendTsTransformFn,
} from '@helmx/env-io';
import { assertContainedInPluginDir, describeError } from './client-paths.js';
import { externalPluginsDir, installedPluginDirectories } from './installed-plugins-dir.js';
import {
  MANIFEST_PLUGIN_ID_PATTERN,
  PluginSdkError,
  dedupePreserveOrder,
  inspectPluginDirManifest,
  readLoaderManifestLists,
  readManifestStringField,
  resolveDeclaredPrebuiltClientPath,
  resolvePluginEntryFromManifest,
  type InspectedPluginDirManifest,
} from './plugin-manifest.js';

export interface ExternalPluginHost extends Pick<PluginManagementHost, 'register'> {
  list(): PluginSummary[] | Promise<PluginSummary[]>;
  registerFailed?(spec: PluginRegisterFailedSpec): void;
}

export type ReloadablePluginHost = ExternalPluginHost & Pick<PluginManagementHost, 'unregister'>;

export async function requirePluginSummary(
  host: Pick<ReloadablePluginHost, 'list'>,
  pluginId: string,
  error: { code: string; message: string; details?: Record<string, unknown> },
): Promise<PluginSummary> {
  const summary = (await host.list()).find((s) => s.id === pluginId);
  if (!summary) throw new HelmxError(error.code, error.message, 500, error.details);
  return summary;
}

export async function resolvePluginEntry(dirPath: string): Promise<string> {
  return resolvePluginEntryFromManifest(inspectPluginDirManifest(dirPath));
}

export async function importPluginDefinition(
  dirPath: string,
  expectedEntryPath?: string,
  options: { generation?: number } = {},
): Promise<PluginDefinition> {
  // A doctor result or an earlier resolution cannot authorize an import after a directory swap.
  const entryPath = resolvePluginEntryFromManifest(inspectPluginDirManifest(dirPath));
  if (expectedEntryPath !== undefined && entryPath !== expectedEntryPath) {
    throw new HelmxError('plugin_manifest_invalid', `External plugin entry no longer matches the manifest: ${dirPath}`, 409, { dirPath, entryPath, expectedEntryPath });
  }
  const href = pathToFileURL(entryPath).href;
  const entryUrl = options.generation === undefined ? href : `${href}?helmxgen=${options.generation}`;
  let mod: { default?: unknown; plugin?: unknown };
  try {
    mod = (await import(entryUrl)) as { default?: unknown; plugin?: unknown };
  } catch (err) {
    if (err instanceof HelmxError) throw err;
    throw new HelmxError(
      'plugin_load_failed',
      `Failed to load external plugin module: ${entryPath}${options.generation !== undefined ? ` (generation ${options.generation})` : ''} (${describeError(err)})`,
      500,
      { dirPath, entryPath, cause: err instanceof Error ? { message: err.message, stack: err.stack } : undefined },
    );
  }
  return assertExternalDefinition(mod.default ?? mod.plugin, dirPath);
}

export function assertExternalDefinition(candidate: unknown, dirPath: string): PluginDefinition {
  const fail = (detail: string) => new HelmxError('invalid_plugin_definition', `Invalid external plugin export in ${dirPath}: ${detail}`, 400, { dirPath });
  if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) throw fail('did not export a default or plugin definition object');
  const def = candidate as Record<string, unknown>;
  if (typeof def.id !== 'string' || !def.id) throw fail('missing non-empty string id');
  if (def.name !== undefined && parseNonEmptyLocalizedText(def.name) === undefined) {
    throw fail(`name must be display copy (non-empty string or { en, 'zh-CN' } map with non-blank values) when provided`);
  }
  if (def.icon !== undefined && (typeof def.icon !== 'string' || !def.icon.trim())) throw fail('icon must be a non-empty string when provided');
  if (isReservedPluginNamespace(def.id)) {
    throw new HelmxError('invalid_plugin_definition', `External plugin ${dirPath} id cannot start with '${isCoreNamespace(def.id) ? 'core:' : 'builtin:'}': ${def.id}`, 400, {
      dirPath,
      id: def.id,
    });
  }
  if (def.id.includes(':')) {
    throw new HelmxError('invalid_plugin_definition', `External plugin ${dirPath} id cannot contain ':' (colons are reserved for builtin: and core: namespaces): ${def.id}`, 400, {
      dirPath,
      id: def.id,
    });
  }
  if (typeof def.definePlugin !== 'function') throw fail('missing definePlugin function (external plugins must implement PluginDefinition)');
  return def as unknown as PluginDefinition;
}

function resolveExternalPrebuiltClientDir(
  dirPath: string,
  inspected: InspectedPluginDirManifest,
  pluginId: string,
  codePrebuiltDir: unknown,
): string | undefined {
  if (codePrebuiltDir !== undefined && codePrebuiltDir !== '') {
    if (typeof codePrebuiltDir !== 'string') {
      throw new HelmxError('invalid_plugin_definition', `External plugin ${dirPath} prebuiltClientDir must be a non-empty string`, 400, {
        dirPath,
        prebuiltClientDir: String(codePrebuiltDir),
      });
    }
    const resolvedPrebuilt = resolve(dirPath, codePrebuiltDir);
    assertContainedInPluginDir(dirPath, inspected.dirAbs, inspected.dirReal, codePrebuiltDir, resolvedPrebuilt, 'prebuiltClientDir');
    return readPrebuiltClientManifest(resolvedPrebuilt, pluginId).rootReal;
  }
  const declaredDist = resolveDeclaredPrebuiltClientPath(inspected, { validateHelmxFallback: true });
  return declaredDist !== undefined ? readPrebuiltClientManifest(declaredDist, pluginId).rootReal : undefined;
}

export function verifyDeclaredPrebuiltDir(dirPath: string, inspected: InspectedPluginDirManifest = inspectPluginDirManifest(dirPath)): string | undefined {
  const prebuiltRoot = resolveExternalPrebuiltClientDir(dirPath, inspected, dirPath, undefined);
  return prebuiltRoot !== undefined ? verifyPrebuiltClientDir(prebuiltRoot, dirPath).rootReal : undefined;
}

export function normalizeDefinition(definition: PluginDefinition, dirPath: string): PluginDefinition {
  const normalized = { ...definition };
  const inspected = inspectPluginDirManifest(dirPath);
  const { dirAbs, dirReal } = inspected;
  const { clientDependencies: clientDeps, dependencies: manifestDeps } = readLoaderManifestLists(inspected);

  delete normalized.npmDependencies;
  if (clientDeps.length) normalized.npmDependencies = Object.fromEntries(clientDeps.map((spec) => [spec, dirPath]));

  const rawDeps = definition.dependencies;
  if (rawDeps !== undefined && (!Array.isArray(rawDeps) || rawDeps.some((v) => typeof v !== 'string' || !MANIFEST_PLUGIN_ID_PATTERN.test(v)))) {
    throw new HelmxError(
      'invalid_plugin_definition',
      `External plugin ${dirPath} definition ${definition.id}.dependencies must be an array of plugin IDs (letters, digits, :, _, - only)`,
      400,
      { dirPath, pluginId: definition.id, dependencies: Array.isArray(rawDeps) ? rawDeps.map(String) : String(rawDeps) },
    );
  }
  const mergedDeps = dedupePreserveOrder([...(rawDeps ?? []), ...manifestDeps]);
  if (mergedDeps.length) normalized.dependencies = mergedDeps;
  else delete normalized.dependencies;

  const resolvedPrebuilt = resolveExternalPrebuiltClientDir(dirPath, inspected, definition.id, normalized.prebuiltClientDir);
  if (resolvedPrebuilt !== undefined) normalized.prebuiltClientDir = resolvedPrebuilt;
  else delete normalized.prebuiltClientDir;

  const clientRoot = normalized.clientRoot;
  if (clientRoot === undefined || clientRoot === '') {
    const manifestRoot = readManifestStringField(inspected, 'clientRoot');
    if (manifestRoot !== undefined) {
      const resolvedRoot = resolve(dirPath, manifestRoot);
      assertContainedInPluginDir(dirPath, dirAbs, dirReal, manifestRoot, resolvedRoot, 'clientRoot');
      normalized.clientRoot = resolvedRoot;
    } else if (normalized.prebuiltClientDir === undefined) {
      normalized.clientRoot = dirPath;
    } else {
      delete normalized.clientRoot;
    }
    return normalized;
  }
  if (typeof clientRoot !== 'string') {
    throw new HelmxError('invalid_plugin_definition', `External plugin ${dirPath} clientRoot must be a non-empty string`, 400, { dirPath, clientRoot: String(clientRoot) });
  }
  if (!isAbsolute(clientRoot)) {
    const resolvedRoot = resolve(dirPath, clientRoot);
    assertContainedInPluginDir(dirPath, dirAbs, dirReal, clientRoot, resolvedRoot, 'clientRoot');
    normalized.clientRoot = resolvedRoot;
  }
  return normalized;
}

export function failedPluginMeta(dirPath: string, dirName: string) {
  let meta: Record<string, unknown> = {};
  try {
    const inspected = inspectPluginDirManifest(dirPath);
    meta = inspected.pluginJson ?? inspected.helmxField ?? {};
  } catch {
    // The scan error carries the original manifest diagnostic even when no identity is readable.
  }
  const safeName = dirName.replace(/[^A-Za-z0-9_-]/g, '_') || 'external';
  const id = typeof meta['id'] === 'string' && /^[A-Za-z0-9_-]+$/.test(meta['id']) ? meta['id'] : safeName;
  return { id, safeName, meta };
}

type PluginSource = { dir: string; definition: PluginDefinition } | { dir: string; error: PluginSdkError };

async function findPluginSource(
  dataDir: string,
  pluginId: string,
  options: { transform?: BackendTsTransformFn } = {},
): Promise<PluginSource | undefined> {
  const matches: PluginSource[] = [];
  const failures: PluginSource[] = [];
  for (const { name, dir: dirPath } of installedPluginDirectories(dataDir)) {
    const releaseTsRoot = registerPluginTsRoot(dirPath, { transform: options.transform });
    try {
      const definition = await importPluginDefinition(dirPath);
      if (definition.id === pluginId) matches.push({ dir: dirPath, definition });
    } catch (error) {
      if (error instanceof PluginSdkError && failedPluginMeta(dirPath, name).id === pluginId) failures.push({ dir: dirPath, error });
    } finally {
      releaseTsRoot();
    }
  }
  // Keep rejected sources addressable by doctor and reload without shadowing a healthy plugin.
  const hits = matches.length ? matches : failures;
  if (hits.length > 1) {
    throw new HelmxError(
      'plugin_reload_ambiguous',
      `multiple plugin directories declare id ${pluginId}: ${hits.map((h) => h.dir).join(', ')}; cannot determine reload source`,
      409,
      { pluginId, dirs: hits.map((h) => h.dir) },
    );
  }
  return hits[0];
}

export async function findSourceDirByPluginId(
  dataDir: string,
  pluginId: string,
  options: { transform?: BackendTsTransformFn } = {},
): Promise<string | undefined> {
  return (await findPluginSource(dataDir, pluginId, options))?.dir;
}

export async function reloadExternalPlugin(
  dataDir: string,
  pluginId: string,
  plugins: ReloadablePluginHost,
  options: PluginMutationOptions & { doctor?: (dir: string) => Promise<void>; buildProvider?: PluginBuildProvider } = {},
): Promise<{ pluginId: string; wasEnabled: boolean; generation: number }> {
  const transform = options.buildProvider?.transformBackendTs;
  if (isBuiltinNamespace(pluginId)) {
    throw new HelmxError('plugin_locked', `built-in plugin ${pluginId} cannot be hot-reloaded (restart Hub to apply built-in plugin changes)`, 403, { pluginId });
  }
  const current = (await plugins.list()).find((s) => s.id === pluginId);
  if (!current) throw new HelmxError('unknown_plugin', `unregistered plugin: ${pluginId}`, 404, { pluginId });
  const wasEnabled = current.enabled;
  const source = await findPluginSource(dataDir, pluginId, { transform });
  if (!source) {
    const codeRoot = externalPluginsDir(dataDir);
    throw new HelmxError('plugin_source_missing', `no external plugin source directory with id ${pluginId} found under ${codeRoot}`, 404, { pluginId, pluginsDir: codeRoot });
  }
  const sourceDir = source.dir;
  await options.doctor?.(sourceDir);
  options.assertBeforeCommit?.();
  if ('error' in source) throw source.error;
  const rollbackDefinition = source.definition;

  let entryPath: string;
  try {
    entryPath = await resolvePluginEntry(sourceDir);
  } catch (err) {
    if (err instanceof PluginSdkError) throw err;
    throw new HelmxError(
      'plugin_reload_failed',
      `plugin entrypoint became unavailable during reload (source changed between preflight and swap): ${sourceDir} (${describeError(err)})`,
      500,
      { pluginId, sourceDir },
    );
  }

  const rollback = async (): Promise<unknown> => {
    try {
      await plugins.register(normalizeDefinition(rollbackDefinition, sourceDir), { enabled: wasEnabled, tsRoot: sourceDir });
      return undefined;
    } catch (rollbackErr) {
      return rollbackErr;
    }
  };

  const releaseTsRoot = registerPluginTsRoot(sourceDir, { transform });
  try {
    const generation = nextPluginGeneration(sourceDir);
    const definition = normalizeDefinition(await importPluginDefinition(sourceDir, entryPath, { generation }), sourceDir);
    if (definition.id !== pluginId) {
      throw new HelmxError('plugin_reload_failed', `plugin id changed during reload (preflight ${pluginId} -> actual ${definition.id}); aborting swap`, 409, {
        pluginId,
        actualId: definition.id,
        sourceDir,
      });
    }
    try {
      await plugins.unregister(pluginId, { skipInUse: true, ...pickDefinedFields(options, 'assertBeforeCommit') });
    } catch (err) {
      if (!(await plugins.list()).some((s) => s.id === pluginId)) await rollback();
      throw err;
    }
    try {
      await plugins.register(definition, { enabled: wasEnabled, tsRoot: sourceDir });
    } catch (err) {
      const rollbackError = await rollback();
      throw new HelmxError(
        'plugin_reload_failed',
        `re-registration failed during reload ${rollbackError === undefined ? '(rolled back to pre-reload instance; previous definition remains active)' : '(rollback also failed; plugin is currently unregistered — fix manually and retry)'}: ${describeError(err)}`,
        500,
        {
          pluginId,
          sourceDir,
          generation,
          rolledBack: rollbackError === undefined,
          ...(rollbackError !== undefined
            ? { rollbackError: rollbackError instanceof Error ? { message: rollbackError.message, stack: rollbackError.stack } : String(rollbackError) }
            : {}),
          cause: err instanceof Error ? { message: err.message, stack: err.stack } : undefined,
        },
      );
    }
    await requirePluginSummary(plugins, pluginId, {
      code: 'plugin_reload_failed',
      message: `plugin ${pluginId} missing from host list after reload (inconsistent internal state)`,
      details: { pluginId },
    });
    return { pluginId, wasEnabled, generation };
  } finally {
    releaseTsRoot();
  }
}
