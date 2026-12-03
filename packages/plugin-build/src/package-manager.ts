/**
 * External plugin package management: install / update / remove transactions.
 *
 * Follows pi's source model (npm / git / local), with helmx semantics:
 * staging copy + full doctor preflight + atomic move into managed directory +
 * persisted record + registration into the generic host (`PluginManagementHost`).
 * No marketplace DB, versioned pool, or migration scripts.
 */
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  HelmxError,
  isCoreNamespace,
  isReservedPluginNamespace,
  type PluginBuildProvider,
  type PluginDoctorReport,
  type PluginInstallResult,
  type PluginManagementHost,
  type PluginPackageRecord,
  type PluginPackageSource,
  type PluginRemoveResult,
  type PluginSummary,
  type PluginUpdateResult,
} from '@helmx/protocol';
import { registerPluginTsRoot } from '@helmx/env-io';
import { externalPluginsDir } from './installed-plugins-dir.js';
import {
  importPluginDefinition,
  normalizeDefinition,
  requirePluginSummary,
  resolvePluginEntry,
} from './external-loader.js';
import { doctorPluginDir } from './plugin-doctor.js';
import {
  commandError,
  defaultPackageRunner,
  type PackageRunner,
  type RunResult,
} from './package-runner.js';
import {
  assertInsideDataDir,
  canonicalLocalPath,
  computeDirectoryDigest,
  fetchIntoStaging,
  installRuntimeDeps,
  isDirectoryPath,
  pathExists,
  readDeclaredPluginId,
  safeDirName,
  samePackageSource,
  type PackageStage,
} from './package-fs.js';
import { PluginPackageManagerStore } from './package-store.js';
import { parsePluginSource } from './package-source.js';

export {
  createPackageRunner,
  defaultPackageRunner,
  tailLines,
  type PackageRunner,
  type PackageRunnerOptions,
  type RunResult,
} from './package-runner.js';

export interface PluginPackageManagerOptions {
  dataDir: string;
  /** Hub working directory (base directory for resolving relative local paths). */
  cwd: string;
  store: PluginPackageManagerStore;
  /** Generic host port (registry ops, in-flight guard, persistent-data purge, dry-run doctor host). */
  host: PluginManagementHost;
  /**
   * Reload the already-installed plugin `pluginId` from its managed directory after a directory
   * swap (rollback / update commit): no doctor preflight, enabled state preserved by the host.
   */
  reloadInstalledPlugin: (pluginId: string) => Promise<PluginSummary>;
  runner?: PackageRunner;
  /** Per-command timeout in ms (defaults to 120s). */
  commandTimeoutMs?: number;
  /** Build port used during doctor preflight for client module compilation and backend TS transpilation. */
  buildProvider?: PluginBuildProvider;
  /** Test seam for injecting filesystem rename failures during atomic swap/rollback tests. */
  rename?: (oldPath: string, newPath: string) => Promise<void>;
}

interface SwapBackupState {
  backupPreserved: boolean;
}

function errorDetail(err: unknown): { message: string; stack?: string } | undefined {
  return err instanceof Error ? { message: err.message, stack: err.stack } : undefined;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Best-effort recursive directory removal; resolves to the failure message (undefined on success) so callers fold it into rollback diagnostics. */
async function removeDirectoryOrReport(target: string): Promise<string | undefined> {
  try {
    await rm(target, { recursive: true, force: true });
    return undefined;
  } catch (err) {
    return errorMessage(err);
  }
}

/**
 * Plugin package manager: all install/update/remove operations are serialized through a manager-level queue,
 * while PluginHost maintains its own per-plugin lifecycle queue.
 */
export class PluginPackageManager {
  private readonly dataDir: string;
  private readonly cwd: string;
  private readonly store: PluginPackageManagerStore;
  private readonly host: PluginManagementHost;
  private readonly reloadInstalledPlugin: (pluginId: string) => Promise<PluginSummary>;
  private readonly runner: PackageRunner;
  private readonly timeoutMs: number;
  private readonly buildProvider?: PluginBuildProvider;
  private readonly renameDir: (oldPath: string, newPath: string) => Promise<void>;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(options: PluginPackageManagerOptions) {
    this.dataDir = options.dataDir;
    this.cwd = options.cwd;
    this.store = options.store;
    this.host = options.host;
    this.reloadInstalledPlugin = options.reloadInstalledPlugin;
    this.runner = options.runner ?? defaultPackageRunner;
    this.timeoutMs = options.commandTimeoutMs ?? 120_000;
    this.buildProvider = options.buildProvider;
    this.renameDir = options.rename ?? rename;
  }

  async load(): Promise<void> {
    await this.store.load();
  }

  getRecord(pluginId: string): PluginPackageRecord | undefined {
    return this.store.getRecord(pluginId);
  }

  listRecords(): PluginPackageRecord[] {
    return this.store.listRecords();
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.chain.then(fn, fn);
    this.chain = task.catch(() => undefined);
    return task;
  }

  private pluginsDir(): string {
    return externalPluginsDir(this.dataDir);
  }

  private stagingRoot(): string {
    return join(this.pluginsDir(), '.staging');
  }

  private async ensureStagingRoot(): Promise<string> {
    const root = this.stagingRoot();
    await mkdir(root, { recursive: true });
    return root;
  }

  private run = async (
    cmd: string,
    args: string[],
    opts?: { cwd?: string; stage?: PackageStage },
  ): Promise<RunResult> => {
    const stage = opts?.stage ?? 'install';
    const workDir = opts?.cwd ?? (await this.ensureStagingRoot());
    const result = await this.runner(cmd, args, { cwd: workDir, timeoutMs: this.timeoutMs });
    // npm pack non-zero exits are handled by callers for tarball-specific diagnostics.
    const isNpmPack = cmd === 'npm' && args[0] === 'pack';
    if (result.code !== 0 && !isNpmPack) {
      throw commandError(stage, cmd, args, result);
    }
    return result;
  };

  /** Prepare staged payload, install runtime deps, and run doctor once. */
  private async stageAndInspect(
    source: PluginPackageSource,
    staging: string,
    stage: PackageStage,
  ): Promise<{ payloadDir: string; pluginId: string; dirName: string; report: PluginDoctorReport }> {
    const payloadDir = await fetchIntoStaging(source, staging, this.pluginsDir(), this.run, stage);
    await installRuntimeDeps(payloadDir, this.run, stage);
    const identified = await this.identifyPlugin(payloadDir, source);
    return { payloadDir, ...identified };
  }

  private assertDoctorPassed(
    report: PluginDoctorReport,
    source: PluginPackageSource,
    payloadDir: string,
    stage: PackageStage,
  ): void {
    if (report.ok) return;
    const first = report.checks.find((c) => c.error !== undefined);
    const detail = first ? `${first.label}: ${first.error!.message}` : 'unknown check failed';
    const suffix = stage === 'install' ? 'aborting install' : 'keeping existing installation';
    throw new HelmxError(
      'plugin_package_doctor_failed',
      `plugin package ${stage} preflight failed (${detail}); ${suffix}`,
      422,
      { source, staging: payloadDir, report },
    );
  }

  private async tryEnablePlugin(
    pluginId: string,
    currentSummary: PluginSummary,
  ): Promise<{ summary: PluginSummary; enableError?: { message: string; code: string } }> {
    try {
      return { summary: await this.enableInstalledPlugin(pluginId) };
    } catch (err) {
      const fallback = this.host.list().find((s) => s.id === pluginId);
      return {
        summary: { ...currentSummary, ...(fallback !== undefined ? { enabled: fallback.enabled } : {}) },
        enableError: {
          message: errorMessage(err),
          code: err instanceof HelmxError ? err.code : 'plugin_enable_failed',
        },
      };
    }
  }

  /**
   * Atomically swap `target` with `payloadDir`, run `commitTransaction`, and roll back both directory
   * and plugin instance if `commitTransaction` throws. Reports rollback failures honestly and sets
   * `backupState.backupPreserved` across the backup window so `finally` never deletes an un-restored backup.
   */
  private async atomicSwapAndCommit<T>(params: {
    pluginId: string;
    target: string;
    payloadDir: string;
    staging: string;
    restoreOldInstance: boolean;
    operationLabel: string;
    backupState: SwapBackupState;
    commitTransaction: () => Promise<T>;
  }): Promise<T> {
    const { pluginId, target, payloadDir, staging, restoreOldInstance, operationLabel, backupState, commitTransaction } = params;
    assertInsideDataDir(this.pluginsDir(), target);
    const backup = join(staging, 'backup');
    if (await pathExists(target)) {
      await this.renameDir(target, backup);
      backupState.backupPreserved = true;
    }
    try {
      await this.renameDir(payloadDir, target);
    } catch (swapErr) {
      let restoreError: { message: string } | undefined;
      if (backupState.backupPreserved || (await pathExists(backup))) {
        try {
          await this.renameDir(backup, target);
          backupState.backupPreserved = false;
        } catch (err) {
          restoreError = { message: errorMessage(err) };
        }
      }
      if (restoreError !== undefined) {
        throw new HelmxError(
          'plugin_package_update_failed',
          `plugin ${pluginId} directory swap failed (${errorMessage(swapErr)}) and backup restore failed (${restoreError.message}); previous directory preserved at ${backup}`,
          500,
          {
            pluginId,
            installPath: target,
            backupPath: backup,
            rolledBack: false,
            rollbackError: restoreError,
            cause: errorDetail(swapErr),
          },
        );
      }
      throw swapErr;
    }

    try {
      const result = await commitTransaction();
      backupState.backupPreserved = false;
      return result;
    } catch (commitErr) {
      let rollbackError: { message: string } | undefined;
      try {
        await this.renameDir(target, join(staging, 'failed-new'));
        if (backupState.backupPreserved || (await pathExists(backup))) {
          await this.renameDir(backup, target);
          backupState.backupPreserved = false;
        }
      } catch (rollbackErr) {
        rollbackError = {
          message: `directory restore failed: ${errorMessage(rollbackErr)}; manual inspection of managed directory required`,
        };
      }
      if (rollbackError === undefined && restoreOldInstance) {
        try {
          await this.reloadInstalledPlugin(pluginId);
        } catch (restoreErr) {
          rollbackError = {
            message: `previous directory restored, but reloading the previous plugin instance failed: ${errorMessage(restoreErr)}; plugin may be unregistered and require manual recovery`,
          };
        }
      }
      const preservedSuffix = backupState.backupPreserved ? `; previous directory preserved at ${backup}` : '';
      throw new HelmxError(
        'plugin_package_update_failed',
        `plugin ${pluginId} ${operationLabel} failed (${rollbackError === undefined ? 'rolled back to previous directory and instance' : `incomplete rollback: ${rollbackError.message}`}${preservedSuffix}): ${errorMessage(commitErr)}`,
        500,
        {
          pluginId,
          installPath: target,
          ...(backupState.backupPreserved ? { backupPath: backup } : {}),
          rolledBack: rollbackError === undefined,
          ...(rollbackError !== undefined ? { rollbackError } : {}),
          cause: errorDetail(commitErr),
        },
      );
    }
  }

  // --- host integration (registry ops on the generic host) ------------------------------

  /**
   * Register a moved-in directory disabled (TS root bound to the instance lifetime by the host);
   * a registration that leaves no summary is an inconsistent host state.
   */
  private async registerDirectoryDisabled(target: string): Promise<{ summary: PluginSummary; pluginId: string }> {
    const releaseTsRoot = registerPluginTsRoot(target, {
      transform: this.buildProvider?.transformBackendTs,
    });
    try {
      const entryPath = await resolvePluginEntry(target);
      const definition = normalizeDefinition(await importPluginDefinition(target, entryPath), target);
      await this.host.register(definition, { enabled: false, tsRoot: target });
      const summary = await requirePluginSummary(this.host, definition.id, {
        code: 'plugin_package_install_failed',
        message: `Plugin ${definition.id} missing from host summary list after managed install registration`,
        details: { pluginId: definition.id, dir: target },
      });
      return { summary, pluginId: definition.id };
    } finally {
      releaseTsRoot();
    }
  }

  private async enableInstalledPlugin(pluginId: string): Promise<PluginSummary> {
    await this.host.enable(pluginId);
    return requirePluginSummary(this.host, pluginId, {
      code: 'plugin_enable_failed',
      message: `Plugin ${pluginId} missing from host summary list after enable`,
      details: { pluginId },
    });
  }

  /** Unregister when present; reports the prior enabled state for the caller's result. */
  private async unregisterInstalledPlugin(pluginId: string): Promise<{ wasEnabled: boolean }> {
    const current = this.host.list().find((s) => s.id === pluginId);
    if (current === undefined) return { wasEnabled: false };
    await this.host.unregister(pluginId);
    return { wasEnabled: current.enabled === true };
  }

  /** Doctor preflight on a staged payload (real load + registration dry-run + client compile). */
  private doctorStagedDir(dir: string): Promise<PluginDoctorReport> {
    return doctorPluginDir(dir, {
      ...(this.buildProvider !== undefined ? { buildProvider: this.buildProvider } : {}),
      createDoctorHost: this.host.createDoctorHost,
    });
  }

  // --- install -------------------------------------------------------------

  /**
   * Install a plugin package: parse source -> fetch into staging -> install runtime deps ->
   * doctor preflight -> atomic move into managed directory -> persist record -> register.
   */
  async install(source: string, options: { enable?: boolean } = {}): Promise<PluginInstallResult> {
    const parsed = parsePluginSource(source, this.cwd);
    return this.enqueue(async () => {
      await this.ensureStagingRoot();
      const staging = await mkdtemp(join(this.stagingRoot(), 'pkg-'));
      const backupState: SwapBackupState = { backupPreserved: false };
      try {
        const { payloadDir, pluginId, dirName, report } = await this.stageAndInspect(parsed, staging, 'install');
        this.assertDoctorPassed(report, parsed, payloadDir, 'install');

        const existingRecord = this.store.getRecord(pluginId);
        if (existingRecord !== undefined) {
          const sameLocalSource =
            parsed.kind === 'local' &&
            existingRecord.source.kind === 'local' &&
            (await canonicalLocalPath(parsed.path)) === (await canonicalLocalPath(existingRecord.source.path));
          if (sameLocalSource) {
            return await this.reinstallSameLocalSource(existingRecord, parsed, payloadDir, staging, backupState, options);
          }
          throw new HelmxError(
            'plugin_package_already_installed',
            `plugin ${pluginId} is already installed via package manager (run update or remove before reinstalling)`,
            409,
            { pluginId },
          );
        }
        if (this.host.list().some((s) => s.id === pluginId)) {
          throw new HelmxError(
            'plugin_package_already_installed',
            `plugin ${pluginId} is already registered (possibly manually placed in plugins directory); refusing duplicate install`,
            409,
            { pluginId },
          );
        }
        const target = join(this.pluginsDir(), safeDirName(dirName));
        assertInsideDataDir(this.pluginsDir(), target);
        if (await pathExists(target)) {
          throw new HelmxError(
            'plugin_package_target_occupied',
            `install target directory already exists (untracked leftover; inspect and clean up manually): ${target}`,
            409,
            { pluginId, target },
          );
        }
        await mkdir(dirname(target), { recursive: true });
        await this.renameDir(payloadDir, target);
        return await this.registerAndPersistInstall(pluginId, parsed, target, options);
      } finally {
        if (!backupState.backupPreserved) {
          await rm(staging, { recursive: true, force: true }).catch(() => undefined);
        }
      }
    });
  }

  private async registerAndPersistInstall(
    pluginId: string,
    parsed: PluginPackageSource,
    target: string,
    options: { enable?: boolean },
  ): Promise<PluginInstallResult> {
    const registered = await this.registerInstalledPlugin(pluginId, target);
    let summary = registered.summary;
    let enableError: { message: string; code: string } | undefined;
    if (options.enable === true) {
      ({ summary, enableError } = await this.tryEnablePlugin(registered.pluginId, summary));
    }

    const record = await this.persistInstallRecord(pluginId, parsed, target, registered.pluginId, summary);
    this.host.notifyPluginChanged(registered.pluginId);
    return {
      record,
      summary: this.attachManaged(summary, record),
      ...(enableError !== undefined ? { enableError } : {}),
    };
  }

  /** Register the moved-in directory disabled; a failed registration rolls the directory back before surfacing. */
  private async registerInstalledPlugin(
    pluginId: string,
    target: string,
  ): Promise<{ summary: PluginSummary; pluginId: string }> {
    try {
      return await this.registerDirectoryDisabled(target);
    } catch (err) {
      throw await this.rollbackFailedRegistration(err, pluginId, target);
    }
  }

  /**
   * Rollback after a failed registration and build the resulting error. A same-name plugin registered
   * concurrently is the one case that keeps the directory (it is that instance's home); otherwise the
   * directory is deleted and a failed deletion is reported instead of hidden.
   */
  private async rollbackFailedRegistration(err: unknown, pluginId: string, target: string): Promise<HelmxError> {
    if (this.host.list().some((s) => s.id === pluginId)) {
      return new HelmxError(
        'plugin_package_install_failed',
        `Plugin ${pluginId} registration failed after install: same name plugin registered concurrently; keeping existing directory and instance without managed record: ${errorMessage(err)}`,
        500,
        { pluginId, target, rolledBack: false, cause: errorDetail(err) },
      );
    }
    const rmErrorMessage = await removeDirectoryOrReport(target);
    if (rmErrorMessage !== undefined) {
      return new HelmxError(
        'plugin_package_install_failed',
        `Plugin ${pluginId} registration failed and rollback directory removal failed (${rmErrorMessage}): ${errorMessage(err)}`,
        500,
        {
          pluginId,
          target,
          rolledBack: false,
          rollbackError: { message: rmErrorMessage },
          cause: errorDetail(err),
        },
      );
    }
    return new HelmxError(
      'plugin_package_install_failed',
      `Plugin ${pluginId} registration failed after install; rolled back and deleted directory: ${errorMessage(err)}`,
      500,
      { pluginId, target, rolledBack: true, cause: errorDetail(err) },
    );
  }

  /** Persist the install record; a failed save rolls the instance and directory back before surfacing. */
  private async persistInstallRecord(
    pluginId: string,
    parsed: PluginPackageSource,
    target: string,
    registeredId: string,
    summary: PluginSummary,
  ): Promise<PluginPackageRecord> {
    try {
      return await this.store.save({
        pluginId: registeredId,
        source: parsed,
        installPath: target,
        version: summary.version ?? '',
        installedAt: Date.now(),
        updatedAt: Date.now(),
      });
    } catch (err) {
      throw await this.rollbackFailedRecordPersistence(err, pluginId, target, registeredId);
    }
  }

  /**
   * Rollback after a failed record persistence, unwinding in install order: unregister the instance,
   * then delete the directory. Each step that fails is reported in the resulting error so the operator
   * knows exactly what state the managed directory is in.
   */
  private async rollbackFailedRecordPersistence(
    err: unknown,
    pluginId: string,
    target: string,
    registeredId: string,
  ): Promise<HelmxError> {
    const unregisterError = await this.unregisterQuietly(registeredId);
    if (unregisterError !== undefined) {
      return new HelmxError(
        'plugin_package_install_failed',
        `Plugin ${pluginId} failed to persist install record, and rollback unregister failed (${errorMessage(unregisterError)}); directory and instance preserved for manual recovery`,
        500,
        {
          pluginId,
          target,
          rolledBack: false,
          cause: errorDetail(err),
          rollbackError: {
            message: errorMessage(unregisterError),
            ...(unregisterError instanceof Error && unregisterError.stack !== undefined
              ? { stack: unregisterError.stack }
              : {}),
          },
        },
      );
    }
    const rmErrorMessage = await removeDirectoryOrReport(target);
    if (rmErrorMessage !== undefined) {
      return new HelmxError(
        'plugin_package_install_failed',
        `Plugin ${pluginId} failed to persist install record, unregistered instance, but failed to delete directory (${rmErrorMessage}): ${errorMessage(err)}`,
        500,
        {
          pluginId,
          target,
          rolledBack: false,
          rollbackError: { message: rmErrorMessage },
          cause: errorDetail(err),
        },
      );
    }
    return new HelmxError(
      'plugin_package_install_failed',
      `Plugin ${pluginId} failed to persist install record; rolled back (unregistered and deleted directory): ${errorMessage(err)}`,
      500,
      { pluginId, target, rolledBack: true, cause: errorDetail(err) },
    );
  }

  /** Unregister a freshly registered instance; resolves to the raw failure (undefined on success) so callers can attach its stack. */
  private async unregisterQuietly(pluginId: string): Promise<unknown> {
    try {
      await this.host.unregister(pluginId);
      return undefined;
    } catch (err) {
      return err;
    }
  }

  /** Idempotent hot update/reinstall for an already-installed plugin from the same canonical local directory. */
  private async reinstallSameLocalSource(
    existingRecord: PluginPackageRecord,
    parsed: Extract<PluginPackageSource, { kind: 'local' }>,
    payloadDir: string,
    staging: string,
    backupState: SwapBackupState,
    options: { enable?: boolean },
  ): Promise<PluginInstallResult> {
    const pluginId = existingRecord.pluginId;
    const isRegistered = this.host.list().some((s) => s.id === pluginId);
    if (isRegistered) {
      await this.host.assertPluginUpdateIdle(pluginId);
    }
    const target = existingRecord.installPath;
    return await this.atomicSwapAndCommit({
      pluginId,
      target,
      payloadDir,
      staging,
      restoreOldInstance: isRegistered,
      operationLabel: 'reinstall reload',
      backupState,
      commitTransaction: async () => {
        let { summary } = isRegistered
          ? { summary: await this.reloadInstalledPlugin(pluginId) }
          : await this.registerDirectoryDisabled(target);
        let enableError: { message: string; code: string } | undefined;
        if (options.enable !== false && !summary.enabled) {
          ({ summary, enableError } = await this.tryEnablePlugin(pluginId, summary));
        }
        const updated = await this.store.save({
          pluginId,
          source: parsed,
          installPath: target,
          version: summary.version ?? '',
          installedAt: existingRecord.installedAt,
          updatedAt: Date.now(),
        });
        this.host.notifyPluginChanged(pluginId);
        return {
          record: updated,
          summary: this.attachManaged(summary, updated),
          ...(enableError !== undefined ? { enableError } : {}),
        };
      },
    });
  }

  /** Attach managed package metadata (`PluginSummary.managed`). */
  private attachManaged(summary: PluginSummary, record: PluginPackageRecord): PluginSummary {
    return {
      ...summary,
      managed: {
        source: record.source,
        installId: record.id,
        installedVersion: record.version,
        installedAt: record.updatedAt,
      },
    };
  }

  // --- update -------------------------------------------------------------

  /**
   * Atomically update an installed plugin package with digest short-circuit and rollback on failure.
   */
  async update(pluginId: string, options: { source?: string } = {}): Promise<PluginUpdateResult> {
    const overrideSource = options.source !== undefined ? parsePluginSource(options.source, this.cwd) : undefined;
    return this.enqueue(async () => {
      const record = this.store.getRecord(pluginId);
      if (record === undefined) {
        throw new HelmxError('unknown_plugin_package', `plugin ${pluginId} has no managed install record (only managed packages can be updated)`, 404, { pluginId });
      }
      const targetSource = overrideSource ?? record.source;
      await this.host.assertPluginUpdateIdle(pluginId);
      await this.ensureStagingRoot();
      const staging = await mkdtemp(join(this.stagingRoot(), 'pkg-'));
      const backupState: SwapBackupState = { backupPreserved: false };
      try {
        const { payloadDir, pluginId: identifiedId, report } = await this.stageAndInspect(targetSource, staging, 'update');
        if (identifiedId !== pluginId) {
          throw new HelmxError(
            'plugin_package_id_changed',
            `plugin id changed during update (expected ${pluginId}, actual ${identifiedId}); rejecting replacement`,
            409,
            { pluginId, actualId: identifiedId },
          );
        }
        this.assertDoctorPassed(report, targetSource, payloadDir, 'update');

        const target = record.installPath;
        assertInsideDataDir(this.pluginsDir(), target);
        const previousVersion = record.version;
        const currentSummary = this.host.list().find((s) => s.id === pluginId);
        const targetIsHealthy =
          currentSummary !== undefined &&
          currentSummary.error === undefined &&
          currentSummary.status !== 'failed';
        if (targetIsHealthy && (await isDirectoryPath(target))) {
          const [currentDigest, nextDigest] = await Promise.all([
            computeDirectoryDigest(target),
            computeDirectoryDigest(payloadDir),
          ]);
          if (currentDigest === nextDigest) {
            if (samePackageSource(record.source, targetSource)) {
              return {
                record,
                summary: this.attachManaged(currentSummary, record),
                changed: false,
                previousVersion,
              };
            }
            const updated = await this.store.save({
              pluginId,
              source: targetSource,
              installPath: target,
              version: currentSummary.version ?? record.version,
              installedAt: record.installedAt,
              updatedAt: Date.now(),
            });
            this.host.notifyPluginChanged(pluginId);
            return {
              record: updated,
              summary: this.attachManaged(currentSummary, updated),
              changed: false,
              previousVersion,
            };
          }
        }

        return await this.atomicSwapAndCommit({
          pluginId,
          target,
          payloadDir,
          staging,
          restoreOldInstance: true,
          operationLabel: 'update reload',
          backupState,
          commitTransaction: async () => {
            const summary = await this.reloadInstalledPlugin(pluginId);
            const updated = await this.store.save({
              pluginId,
              source: targetSource,
              installPath: target,
              version: summary.version ?? '',
              installedAt: record.installedAt,
              updatedAt: Date.now(),
            });
            this.host.notifyPluginChanged(pluginId);
            return {
              record: updated,
              summary: this.attachManaged(summary, updated),
              changed: true,
              previousVersion,
            };
          },
        });
      } finally {
        if (!backupState.backupPreserved) {
          await rm(staging, { recursive: true, force: true }).catch(() => undefined);
        }
      }
    });
  }

  // --- remove -------------------------------------------------------------

  /**
   * Remove a managed plugin installation: unregister -> purge persistent docs -> delete managed dir -> delete record.
   */
  async remove(pluginId: string): Promise<PluginRemoveResult> {
    return this.enqueue(async () => {
      if (isReservedPluginNamespace(pluginId)) {
        const kind = isCoreNamespace(pluginId) ? 'core capability namespace' : 'built-in plugin';
        throw new HelmxError('plugin_locked', `${kind} ${pluginId} cannot be removed`, 403, { pluginId });
      }
      const record = this.store.getRecord(pluginId);
      if (record === undefined) {
        throw new HelmxError('unknown_plugin_package', `plugin ${pluginId} has no managed install record (delete manually placed plugin directories directly)`, 404, { pluginId });
      }
      const { wasEnabled } = await this.unregisterInstalledPlugin(pluginId);
      await this.host.purgePluginPersistentData(pluginId);
      const target = record.installPath;
      assertInsideDataDir(this.pluginsDir(), target);
      await rm(target, { recursive: true, force: true });
      await this.store.delete(pluginId);
      return { pluginId, installPath: target, wasEnabled, installId: record.id };
    });
  }

  /** Identify plugin id and run full doctor preflight once on the staged payload. */
  private async identifyPlugin(
    payloadDir: string,
    source: PluginPackageSource,
  ): Promise<{ pluginId: string; dirName: string; report: PluginDoctorReport }> {
    const report = await this.doctorStagedDir(payloadDir);
    if (report.ok && report.pluginId !== undefined) {
      return { pluginId: report.pluginId, dirName: report.pluginId, report };
    }
    const declared = await readDeclaredPluginId(payloadDir);
    if (declared !== undefined) {
      return { pluginId: declared, dirName: declared, report };
    }
    throw new HelmxError(
      'plugin_package_doctor_failed',
      `cannot determine plugin id (doctor failed and manifest declares no id): ${source.raw}`,
      422,
      { source, report },
    );
  }
}
