/**
 * External plugin package management: serialized install / update / remove transactions with
 * staging, doctor preflight, atomic directory swap, rollback, and persisted records.
 */
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  HelmxError,
  errorMessageOf,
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
import { importPluginDefinition, normalizeDefinition, requirePluginSummary, resolvePluginEntry } from './external-loader.js';
import { doctorPluginDir } from './plugin-doctor.js';
import { commandError, defaultPackageRunner, type PackageRunner, type RunResult } from './package-runner.js';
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

export { createPackageRunner, defaultPackageRunner, tailLines, type PackageRunner, type PackageRunnerOptions, type RunResult } from './package-runner.js';

export interface PluginPackageManagerOptions {
  dataDir: string;
  cwd: string;
  store: PluginPackageManagerStore;
  host: PluginManagementHost;
  reloadInstalledPlugin: (pluginId: string) => Promise<PluginSummary>;
  runner?: PackageRunner;
  commandTimeoutMs?: number;
  buildProvider?: PluginBuildProvider;
  rename?: (oldPath: string, newPath: string) => Promise<void>;
}

const errorDetail = (err: unknown) => (err instanceof Error ? { message: err.message, stack: err.stack } : undefined);
const removeDirOrMsg = (target: string) => rm(target, { recursive: true, force: true }).then(() => undefined, errorMessageOf);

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

  load = () => this.store.load();
  getRecord = (pluginId: string) => this.store.getRecord(pluginId);
  listRecords = () => this.store.listRecords();

  private pluginsDir = () => externalPluginsDir(this.dataDir);
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.chain.then(fn, fn);
    this.chain = task.catch(() => undefined);
    return task;
  }

  private async withStaging<T>(fn: (staging: string, backupState: { backupPreserved: boolean }) => Promise<T>): Promise<T> {
    const root = join(this.pluginsDir(), '.staging');
    await mkdir(root, { recursive: true });
    const staging = await mkdtemp(join(root, 'pkg-'));
    const backupState = { backupPreserved: false };
    try {
      return await fn(staging, backupState);
    } finally {
      if (!backupState.backupPreserved) await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private run = async (cmd: string, args: string[], opts?: { cwd?: string; stage?: PackageStage }): Promise<RunResult> => {
    const stage = opts?.stage ?? 'install';
    const root = join(this.pluginsDir(), '.staging');
    const cwd = opts?.cwd ?? (await mkdir(root, { recursive: true }), root);
    const result = await this.runner(cmd, args, { cwd, timeoutMs: this.timeoutMs });
    if (result.code !== 0 && !(cmd === 'npm' && args[0] === 'pack')) throw commandError(stage, cmd, args, result);
    return result;
  };

  private async stageAndInspect(source: PluginPackageSource, staging: string, stage: PackageStage) {
    const payloadDir = await fetchIntoStaging(source, staging, this.pluginsDir(), this.run, stage);
    await installRuntimeDeps(payloadDir, this.run, stage);
    const report = await doctorPluginDir(payloadDir, {
      ...(this.buildProvider !== undefined ? { buildProvider: this.buildProvider } : {}),
      createDoctorHost: this.host.createDoctorHost,
    });
    const pluginId = report.ok && report.pluginId ? report.pluginId : await readDeclaredPluginId(payloadDir);
    if (!pluginId) {
      throw new HelmxError('plugin_package_doctor_failed', `cannot determine plugin id (doctor failed and manifest declares no id): ${source.raw}`, 422, { source, report });
    }
    return { payloadDir, pluginId, report };
  }

  private assertDoctorPassed(report: PluginDoctorReport, source: PluginPackageSource, payloadDir: string, stage: PackageStage): void {
    if (report.ok) return;
    const first = report.checks.find((c) => c.error !== undefined);
    throw new HelmxError(
      'plugin_package_doctor_failed',
      `plugin package ${stage} preflight failed (${first ? `${first.label}: ${first.error!.message}` : 'unknown check failed'}); ${stage === 'install' ? 'aborting install' : 'keeping existing installation'}`,
      422,
      { source, staging: payloadDir, report },
    );
  }

  private attachManaged = (summary: PluginSummary, record: PluginPackageRecord): PluginSummary => ({
    ...summary,
    managed: { source: record.source, installId: record.id, installedVersion: record.version, installedAt: record.updatedAt },
  });

  private async saveAndNotify(pluginId: string, source: PluginPackageSource, installPath: string, summary: PluginSummary, installedAt?: number, fallbackVersion = '') {
    const now = Date.now();
    const record = await this.store.save({
      pluginId,
      source,
      installPath,
      version: summary.version ?? fallbackVersion,
      installedAt: installedAt ?? now,
      updatedAt: now,
    });
    this.host.notifyPluginChanged(pluginId);
    return { record, summary: this.attachManaged(summary, record) };
  }

  private async tryEnablePlugin(pluginId: string, current: PluginSummary) {
    try {
      await this.host.enable(pluginId);
      const summary = await requirePluginSummary(this.host, pluginId, {
        code: 'plugin_enable_failed',
        message: `Plugin ${pluginId} missing from host summary list after enable`,
        details: { pluginId },
      });
      return { summary };
    } catch (err) {
      const fallback = this.host.list().find((s) => s.id === pluginId);
      return {
        summary: { ...current, ...(fallback ? { enabled: fallback.enabled } : {}) },
        enableError: { message: errorMessageOf(err), code: err instanceof HelmxError ? err.code : 'plugin_enable_failed' },
      };
    }
  }

  private async registerDirectoryDisabled(target: string): Promise<{ summary: PluginSummary; pluginId: string }> {
    const releaseTsRoot = registerPluginTsRoot(target, { transform: this.buildProvider?.transformBackendTs });
    try {
      const definition = normalizeDefinition(await importPluginDefinition(target, await resolvePluginEntry(target)), target);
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

  private async restoreBackup(backup: string, target: string, backupState: { backupPreserved: boolean }): Promise<void> {
    if (backupState.backupPreserved || (await pathExists(backup))) {
      await this.renameDir(backup, target);
      backupState.backupPreserved = false;
    }
  }

  private async atomicSwapAndCommit<T>(params: {
    pluginId: string;
    target: string;
    payloadDir: string;
    staging: string;
    restoreOldInstance: boolean;
    operationLabel: string;
    backupState: { backupPreserved: boolean };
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
      try {
        await this.restoreBackup(backup, target, backupState);
      } catch (err) {
        const restoreError = { message: errorMessageOf(err) };
        throw new HelmxError(
          'plugin_package_update_failed',
          `plugin ${pluginId} directory swap failed (${errorMessageOf(swapErr)}) and backup restore failed (${restoreError.message}); previous directory preserved at ${backup}`,
          500,
          { pluginId, installPath: target, backupPath: backup, rolledBack: false, rollbackError: restoreError, cause: errorDetail(swapErr) },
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
        await this.restoreBackup(backup, target, backupState);
      } catch (e) {
        rollbackError = { message: `directory restore failed: ${errorMessageOf(e)}; manual inspection of managed directory required` };
      }
      if (!rollbackError && restoreOldInstance) {
        try {
          await this.reloadInstalledPlugin(pluginId);
        } catch (e) {
          rollbackError = {
            message: `previous directory restored, but reloading the previous plugin instance failed: ${errorMessageOf(e)}; plugin may be unregistered and require manual recovery`,
          };
        }
      }
      const suffix = backupState.backupPreserved ? `; previous directory preserved at ${backup}` : '';
      throw new HelmxError(
        'plugin_package_update_failed',
        `plugin ${pluginId} ${operationLabel} failed (${!rollbackError ? 'rolled back to previous directory and instance' : `incomplete rollback: ${rollbackError.message}`}${suffix}): ${errorMessageOf(commitErr)}`,
        500,
        {
          pluginId,
          installPath: target,
          ...(backupState.backupPreserved ? { backupPath: backup } : {}),
          rolledBack: !rollbackError,
          ...(rollbackError ? { rollbackError } : {}),
          cause: errorDetail(commitErr),
        },
      );
    }
  }

  async install(source: string, options: { enable?: boolean } = {}): Promise<PluginInstallResult> {
    const parsed = parsePluginSource(source, this.cwd);
    return this.enqueue(() =>
      this.withStaging(async (staging, backupState) => {
        const { payloadDir, pluginId, report } = await this.stageAndInspect(parsed, staging, 'install');
        this.assertDoctorPassed(report, parsed, payloadDir, 'install');

        const existing = this.store.getRecord(pluginId);
        if (existing) {
          if (parsed.kind === 'local' && existing.source.kind === 'local' && (await canonicalLocalPath(parsed.path)) === (await canonicalLocalPath(existing.source.path))) {
            const isRegistered = this.host.list().some((s) => s.id === pluginId);
            if (isRegistered) await this.host.assertPluginUpdateIdle(pluginId);
            return await this.atomicSwapAndCommit({
              pluginId,
              target: existing.installPath,
              payloadDir,
              staging,
              restoreOldInstance: isRegistered,
              operationLabel: 'reinstall reload',
              backupState,
              commitTransaction: async () => {
                let { summary } = isRegistered ? { summary: await this.reloadInstalledPlugin(pluginId) } : await this.registerDirectoryDisabled(existing.installPath);
                let enableError: { message: string; code: string } | undefined;
                if (options.enable !== false && !summary.enabled) ({ summary, enableError } = await this.tryEnablePlugin(pluginId, summary));
                return { ...(await this.saveAndNotify(pluginId, parsed, existing.installPath, summary, existing.installedAt)), ...(enableError ? { enableError } : {}) };
              },
            });
          }
          throw new HelmxError('plugin_package_already_installed', `plugin ${pluginId} is already installed via package manager (run update or remove before reinstalling)`, 409, { pluginId });
        }
        if (this.host.list().some((s) => s.id === pluginId)) {
          throw new HelmxError('plugin_package_already_installed', `plugin ${pluginId} is already registered (possibly manually placed in plugins directory); refusing duplicate install`, 409, {
            pluginId,
          });
        }
        const target = join(this.pluginsDir(), safeDirName(pluginId));
        assertInsideDataDir(this.pluginsDir(), target);
        if (await pathExists(target)) {
          throw new HelmxError('plugin_package_target_occupied', `install target directory already exists (untracked leftover; inspect and clean up manually): ${target}`, 409, { pluginId, target });
        }
        await mkdir(dirname(target), { recursive: true });
        await this.renameDir(payloadDir, target);
        return await this.registerAndPersistInstall(pluginId, parsed, target, options);
      }),
    );
  }

  private async registerAndPersistInstall(pluginId: string, parsed: PluginPackageSource, target: string, options: { enable?: boolean }): Promise<PluginInstallResult> {
    const failInstall = (msg: string, err: unknown, rolledBack: boolean, rollbackError?: { message: string; stack?: string }) =>
      new HelmxError('plugin_package_install_failed', msg, 500, { pluginId, target, rolledBack, ...(rollbackError ? { rollbackError } : {}), cause: errorDetail(err) });

    let registered: { summary: PluginSummary; pluginId: string };
    try {
      registered = await this.registerDirectoryDisabled(target);
    } catch (err) {
      if (this.host.list().some((s) => s.id === pluginId)) {
        throw failInstall(
          `Plugin ${pluginId} registration failed after install: same name plugin registered concurrently; keeping existing directory and instance without managed record: ${errorMessageOf(err)}`,
          err,
          false,
        );
      }
      const rmErr = await removeDirOrMsg(target);
      throw failInstall(
        rmErr
          ? `Plugin ${pluginId} registration failed and rollback directory removal failed (${rmErr}): ${errorMessageOf(err)}`
          : `Plugin ${pluginId} registration failed after install; rolled back and deleted directory: ${errorMessageOf(err)}`,
        err,
        !rmErr,
        rmErr ? { message: rmErr } : undefined,
      );
    }

    let summary = registered.summary;
    let enableError: { message: string; code: string } | undefined;
    if (options.enable === true) ({ summary, enableError } = await this.tryEnablePlugin(registered.pluginId, summary));

    try {
      return { ...(await this.saveAndNotify(registered.pluginId, parsed, target, summary)), ...(enableError ? { enableError } : {}) };
    } catch (err) {
      let unregErr: unknown;
      try {
        await this.host.unregister(registered.pluginId);
      } catch (e) {
        unregErr = e;
      }
      if (unregErr !== undefined) {
        throw failInstall(
          `Plugin ${pluginId} failed to persist install record, and rollback unregister failed (${errorMessageOf(unregErr)}); directory and instance preserved for manual recovery`,
          err,
          false,
          { message: errorMessageOf(unregErr), ...(unregErr instanceof Error && unregErr.stack ? { stack: unregErr.stack } : {}) },
        );
      }
      const rmErr = await removeDirOrMsg(target);
      throw failInstall(
        rmErr
          ? `Plugin ${pluginId} failed to persist install record, unregistered instance, but failed to delete directory (${rmErr}): ${errorMessageOf(err)}`
          : `Plugin ${pluginId} failed to persist install record; rolled back (unregistered and deleted directory): ${errorMessageOf(err)}`,
        err,
        !rmErr,
        rmErr ? { message: rmErr } : undefined,
      );
    }
  }

  async update(pluginId: string, options: { source?: string } = {}): Promise<PluginUpdateResult> {
    const overrideSource = options.source !== undefined ? parsePluginSource(options.source, this.cwd) : undefined;
    return this.enqueue(async () => {
      const record = this.store.getRecord(pluginId);
      if (!record) throw new HelmxError('unknown_plugin_package', `plugin ${pluginId} has no managed install record (only managed packages can be updated)`, 404, { pluginId });
      const targetSource = overrideSource ?? record.source;
      await this.host.assertPluginUpdateIdle(pluginId);
      return await this.withStaging(async (staging, backupState) => {
        const { payloadDir, pluginId: identifiedId, report } = await this.stageAndInspect(targetSource, staging, 'update');
        if (identifiedId !== pluginId) {
          throw new HelmxError('plugin_package_id_changed', `plugin id changed during update (expected ${pluginId}, actual ${identifiedId}); rejecting replacement`, 409, {
            pluginId,
            actualId: identifiedId,
          });
        }
        this.assertDoctorPassed(report, targetSource, payloadDir, 'update');

        const target = record.installPath;
        assertInsideDataDir(this.pluginsDir(), target);
        const currentSummary = this.host.list().find((s) => s.id === pluginId);
        if (currentSummary && currentSummary.error === undefined && currentSummary.status !== 'failed' && (await isDirectoryPath(target))) {
          const [curDigest, nextDigest] = await Promise.all([computeDirectoryDigest(target), computeDirectoryDigest(payloadDir)]);
          if (curDigest === nextDigest) {
            if (samePackageSource(record.source, targetSource)) {
              return { record, summary: this.attachManaged(currentSummary, record), changed: false, previousVersion: record.version };
            }
            return { ...(await this.saveAndNotify(pluginId, targetSource, target, currentSummary, record.installedAt, record.version)), changed: false, previousVersion: record.version };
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
          commitTransaction: async () => ({
            ...(await this.saveAndNotify(pluginId, targetSource, target, await this.reloadInstalledPlugin(pluginId), record.installedAt)),
            changed: true,
            previousVersion: record.version,
          }),
        });
      });
    });
  }

  async remove(pluginId: string): Promise<PluginRemoveResult> {
    return this.enqueue(async () => {
      if (isReservedPluginNamespace(pluginId)) {
        throw new HelmxError('plugin_locked', `${isCoreNamespace(pluginId) ? 'core capability namespace' : 'built-in plugin'} ${pluginId} cannot be removed`, 403, { pluginId });
      }
      const record = this.store.getRecord(pluginId);
      if (!record) {
        throw new HelmxError('unknown_plugin_package', `plugin ${pluginId} has no managed install record (delete manually placed plugin directories directly)`, 404, { pluginId });
      }
      const current = this.host.list().find((s) => s.id === pluginId);
      if (current) await this.host.unregister(pluginId);
      await this.host.purgePluginPersistentData(pluginId);
      assertInsideDataDir(this.pluginsDir(), record.installPath);
      await rm(record.installPath, { recursive: true, force: true });
      await this.store.delete(pluginId);
      return { pluginId, installPath: record.installPath, wasEnabled: current?.enabled === true, installId: record.id };
    });
  }
}
