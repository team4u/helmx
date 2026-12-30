/**
 * External plugin management orchestrator (`PluginManagementPort`): startup scan, static doctor,
 * controlled hot reload, and npm/git/local package transactions over `<dataDir>/installed-plugins`.
 */
import type {
  PluginDoctorReport,
  PluginManagementPort,
  PluginMutationOptions,
  PluginPackagesConfigPort,
  PluginReloadResult,
} from '@helmx/protocol';
import { assertDoctorTargetDir, HelmxError } from '@helmx/protocol';
import { findSourceDirByPluginId, reloadExternalPlugin, requirePluginSummary } from './external-loader.js';
import { externalPluginsDir } from './installed-plugins-dir.js';
import { doctorPluginDir, doctorOptionsOf, firstDoctorFailure, type PluginDoctorOptions } from './plugin-doctor.js';
import { PluginPackageManager, type PluginPackageManagerOptions } from './package-manager.js';
import { PluginPackageManagerStore } from './package-store.js';
import { rescanExternalPlugins, scanExternalPlugins } from './scan-visitor.js';

export interface CreatePluginManagementOptions extends Omit<PluginPackageManagerOptions, 'store' | 'reloadInstalledPlugin'> {
  config: PluginPackagesConfigPort;
}

type ManagementDeps = Pick<CreatePluginManagementOptions, 'dataDir' | 'host' | 'buildProvider'>;

export async function doctorExternalPlugin(
  options: PluginDoctorOptions & { dataDir: string },
  target: { dir?: string; id?: string },
): Promise<PluginDoctorReport> {
  let dir: string;
  let requestedId: string | undefined;
  if (target.id !== undefined) {
    if (target.dir !== undefined) {
      throw new HelmxError('validation_error', 'doctor target.id and target.dir/path are mutually exclusive (provide only one)', 400);
    }
    if (!target.id.trim()) throw new HelmxError('validation_error', 'doctor target id must be a non-empty string', 400);
    const source = await findSourceDirByPluginId(options.dataDir, target.id, { transform: options.buildProvider?.transformBackendTs });
    if (!source) {
      const codeRoot = externalPluginsDir(options.dataDir);
      throw new HelmxError('plugin_source_missing', `External plugin source directory for id '${target.id}' not found under ${codeRoot}`, 404, {
        pluginId: target.id,
        pluginsDir: codeRoot,
      });
    }
    dir = source;
    requestedId = target.id;
  } else if (target.dir) {
    assertDoctorTargetDir(target.dir, 'dir');
    dir = target.dir;
  } else {
    throw new HelmxError('validation_error', 'doctor target must specify either dir/path (absolute directory path) or id (registered plugin)', 400);
  }
  const report = await doctorPluginDir(dir, options);
  return requestedId === undefined ? report : { ...report, requestedId };
}

export async function reloadExternalPluginFlow(
  deps: ManagementDeps,
  pluginId: string,
  options: PluginMutationOptions & { doctor?: boolean } = {},
): Promise<PluginReloadResult> {
  deps.host.assertPluginUpdateIdle(pluginId);
  const preflight = async (dir: string) => {
    const report = await doctorPluginDir(dir, doctorOptionsOf(deps));
    if (!report.ok) throw new HelmxError(
      'plugin_reload_preflight_failed',
      `Plugin ${pluginId} reload preflight failed (${firstDoctorFailure(report)}); keeping existing instance`,
      422,
      { pluginId, dir, report },
    );
  };
  const result = await reloadExternalPlugin(deps.dataDir, pluginId, deps.host, {
    buildProvider: deps.buildProvider, doctor: options.doctor === false ? undefined : preflight,
    assertBeforeCommit: options.assertBeforeCommit,
  });
  const summary = await requirePluginSummary(deps.host, pluginId, {
    code: 'plugin_reload_failed',
    message: `Plugin ${pluginId} missing from host summary list after reload (inconsistent internal state)`,
    details: { pluginId },
  });
  return { ...result, summary };
}

export function createPluginManagement(options: CreatePluginManagementOptions): PluginManagementPort {
  const { dataDir, host, buildProvider, config, cwd, runner, commandTimeoutMs, rename } = options;
  const deps = { dataDir, host, buildProvider };
  const reload: PluginManagementPort['reload'] = (pluginId, opts) => reloadExternalPluginFlow(deps, pluginId, opts);
  const packages = new PluginPackageManager({
    ...deps, cwd, runner, commandTimeoutMs, rename,
    store: new PluginPackageManagerStore(config),
    reloadInstalledPlugin: async (pluginId) => (await reload(pluginId, { doctor: false })).summary,
  });

  return {
    load: packages.load,
    scan: () => scanExternalPlugins(deps),
    rescan: async (opts) => {
      const { registered, skipped } = await rescanExternalPlugins({ ...deps, assertBeforeCommit: opts?.assertBeforeCommit });
      return { registered, skipped, plugins: deps.host.list() };
    },
    reload,
    doctor: (target) => doctorExternalPlugin({ dataDir: deps.dataDir, ...doctorOptionsOf(deps) }, target),
    install: (source, opts) => packages.install(source, opts),
    update: (pluginId, opts) => packages.update(pluginId, opts),
    remove: (pluginId, opts) => packages.remove(pluginId, opts),
    getRecord: packages.getRecord,
    listRecords: packages.listRecords,
    findSourceDir: (pluginId) =>
      findSourceDirByPluginId(deps.dataDir, pluginId, { transform: deps.buildProvider?.transformBackendTs }),
  };
}
