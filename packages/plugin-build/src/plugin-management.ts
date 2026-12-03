/**
 * External plugin management orchestrator: startup scan, static doctor, controlled hot reload,
 * and npm / git / local package transactions over `<dataDir>/installed-plugins`, exposed to
 * `KernelRuntime` as `PluginManagementPort`.
 *
 * Boundary: the live host is reached ONLY through `PluginManagementHost` (registry ops, in-flight
 * guard, persistent-data purge, dry-run doctor host). No kernel import; no fallback when a
 * capability is unwired (TS / client compilation reject explicitly inside the loader / doctor).
 */
import type {
  PluginBuildProvider,
  PluginDoctorHostFactory,
  PluginDoctorReport,
  PluginDoctorTarget,
  PluginInstallResult,
  PluginManagementHost,
  PluginManagementPort,
  PluginPackagesConfigPort,
  PluginPackageRecord,
  PluginReloadResult,
  PluginRemoveResult,
  PluginRescanResult,
  PluginUpdateResult,
} from '@helmx/protocol';
import { assertDoctorTargetDir, HelmxError } from '@helmx/protocol';
import { findSourceDirByPluginId, reloadExternalPlugin, requirePluginSummary } from './external-loader.js';
import { externalPluginsDir } from './installed-plugins-dir.js';
import { doctorPluginDir, type PluginDoctorOptions } from './plugin-doctor.js';
import { PluginPackageManager, type PluginPackageManagerOptions } from './package-manager.js';
import { PluginPackageManagerStore } from './package-store.js';
import { rescanExternalPlugins, scanExternalPlugins, type ExternalPluginScanOptions } from './scan-visitor.js';

export interface CreatePluginManagementOptions {
  dataDir: string;
  cwd: string;
  /** Install record store backing (`config.json` `pluginPackages`); structurally satisfied by the `@helmx/env-io` `JsonConfigFile` mechanism. */
  config: PluginPackagesConfigPort;
  host: PluginManagementHost;
  buildProvider?: PluginBuildProvider;
  /** Test seams of the package manager (runner / command timeout). */
  runner?: PluginPackageManagerOptions['runner'];
  commandTimeoutMs?: number;
  rename?: PluginPackageManagerOptions['rename'];
}

interface ManagementDeps {
  dataDir: string;
  host: PluginManagementHost;
  buildProvider?: PluginBuildProvider;
}

function doctorOptionsOf(deps: ManagementDeps): PluginDoctorOptions {
  return {
    ...(deps.buildProvider !== undefined ? { buildProvider: deps.buildProvider } : {}),
    createDoctorHost: deps.host.createDoctorHost,
  };
}

/** Doctor preflight used by reload: a failing report rejects with 422 so the live instance stays untouched. */
async function reloadPreflight(deps: ManagementDeps, pluginId: string, dir: string): Promise<void> {
  const report = await doctorPluginDir(dir, doctorOptionsOf(deps));
  if (!report.ok) {
    const first = report.checks.find((c) => c.error !== undefined);
    throw new HelmxError(
      'plugin_reload_preflight_failed',
      `Plugin ${pluginId} reload preflight failed (${first ? `${first.label}: ${first.error!.message}` : 'unknown check failed'}); keeping existing instance`,
      422,
      { pluginId, dir, report },
    );
  }
}

/** Resolves a doctor target (`dir` or registered `id`) and runs the static 4-stage check. */
export async function doctorExternalPlugin(
  options: { dataDir: string; buildProvider?: PluginBuildProvider; createDoctorHost: PluginDoctorHostFactory },
  target: { dir?: string; id?: string },
): Promise<PluginDoctorReport> {
  let dir: string;
  let requestedId: string | undefined;
  if (target.id !== undefined) {
    if (target.dir !== undefined) {
      throw new HelmxError('validation_error', 'doctor target.id and target.dir/path are mutually exclusive (provide only one)', 400);
    }
    if (target.id.trim().length === 0) {
      throw new HelmxError('validation_error', 'doctor target id must be a non-empty string', 400);
    }
    const source = await findSourceDirByPluginId(options.dataDir, target.id, {
      transform: options.buildProvider?.transformBackendTs,
    });
    if (source === undefined) {
      const codeRoot = externalPluginsDir(options.dataDir);
      throw new HelmxError(
        'plugin_source_missing',
        `External plugin source directory for id '${target.id}' not found under ${codeRoot}`,
        404,
        { pluginId: target.id, pluginsDir: codeRoot },
      );
    }
    dir = source;
    requestedId = target.id;
  } else if (target.dir !== undefined && target.dir.length > 0) {
    assertDoctorTargetDir(target.dir, 'dir');
    dir = target.dir;
  } else {
    throw new HelmxError('validation_error', 'doctor target must specify either dir/path (absolute directory path) or id (registered plugin)', 400);
  }
  const report = await doctorPluginDir(dir, options);
  return requestedId === undefined ? report : { ...report, requestedId };
}

/** Controlled hot reload: in-flight guard -> doctor preflight (unless disabled) -> atomic swap with rollback. */
export async function reloadExternalPluginFlow(
  deps: ManagementDeps,
  pluginId: string,
  options: { doctor?: boolean } = {},
): Promise<PluginReloadResult> {
  // Check in-flight tasks before running doctor so the active instance stays untouched.
  deps.host.assertPluginUpdateIdle(pluginId);
  const result = await reloadExternalPlugin(deps.dataDir, pluginId, deps.host, {
    ...(deps.buildProvider !== undefined ? { buildProvider: deps.buildProvider } : {}),
    doctor: options.doctor === false ? undefined : (dir) => reloadPreflight(deps, pluginId, dir),
  });
  const summary = await requirePluginSummary(deps.host, pluginId, {
    code: 'plugin_reload_failed',
    message: `Plugin ${pluginId} missing from host summary list after reload (inconsistent internal state)`,
    details: { pluginId },
  });
  return { pluginId, wasEnabled: result.wasEnabled, generation: result.generation, summary };
}

class PluginManagement implements PluginManagementPort {
  private readonly deps: ManagementDeps;
  private readonly packages: PluginPackageManager;

  constructor(options: CreatePluginManagementOptions) {
    this.deps = {
      dataDir: options.dataDir,
      host: options.host,
      ...(options.buildProvider !== undefined ? { buildProvider: options.buildProvider } : {}),
    };
    this.packages = new PluginPackageManager({
      dataDir: options.dataDir,
      cwd: options.cwd,
      store: new PluginPackageManagerStore(options.config),
      host: options.host,
      reloadInstalledPlugin: async (pluginId) => (await this.reload(pluginId, { doctor: false })).summary,
      ...(options.buildProvider !== undefined ? { buildProvider: options.buildProvider } : {}),
      ...(options.runner !== undefined ? { runner: options.runner } : {}),
      ...(options.commandTimeoutMs !== undefined ? { commandTimeoutMs: options.commandTimeoutMs } : {}),
      ...(options.rename !== undefined ? { rename: options.rename } : {}),
    });
  }

  load(): Promise<void> {
    return this.packages.load();
  }

  scan(): Promise<string[]> {
    return scanExternalPlugins(this.scanOptions());
  }

  async rescan(): Promise<PluginRescanResult> {
    const result = await rescanExternalPlugins(this.scanOptions());
    return { registered: result.registered, skipped: result.skipped, plugins: this.deps.host.list() };
  }

  reload(pluginId: string, options?: { doctor?: boolean }): Promise<PluginReloadResult> {
    return reloadExternalPluginFlow(this.deps, pluginId, options);
  }

  doctor(target: PluginDoctorTarget): Promise<PluginDoctorReport> {
    return doctorExternalPlugin({ dataDir: this.deps.dataDir, ...doctorOptionsOf(this.deps) }, target);
  }

  install(source: string, options?: { enable?: boolean }): Promise<PluginInstallResult> {
    return this.packages.install(source, options);
  }

  update(pluginId: string, options?: { source?: string }): Promise<PluginUpdateResult> {
    return this.packages.update(pluginId, options);
  }

  remove(pluginId: string): Promise<PluginRemoveResult> {
    return this.packages.remove(pluginId);
  }

  getRecord(pluginId: string): PluginPackageRecord | undefined {
    return this.packages.getRecord(pluginId);
  }

  listRecords(): PluginPackageRecord[] {
    return this.packages.listRecords();
  }

  findSourceDir(pluginId: string): Promise<string | undefined> {
    return findSourceDirByPluginId(this.deps.dataDir, pluginId, {
      transform: this.deps.buildProvider?.transformBackendTs,
    });
  }

  private scanOptions(): ExternalPluginScanOptions {
    return {
      dataDir: this.deps.dataDir,
      host: this.deps.host,
      ...(this.deps.buildProvider !== undefined ? { buildProvider: this.deps.buildProvider } : {}),
    };
  }
}

/** Creates the `@helmx/plugin-build` management port over a generic `PluginManagementHost`. */
export function createPluginManagement(options: CreatePluginManagementOptions): PluginManagementPort {
  return new PluginManagement(options);
}
