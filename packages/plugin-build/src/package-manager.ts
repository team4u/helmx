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
  type PluginInstallResult,
  type PluginManagementHost,
  type PluginMutationOptions,
  type PluginPackageRecord,
  type PluginPackageSource,
  type PluginRemoveResult,
  type PluginSummary,
  type PluginUpdateResult,
} from '@helmx/protocol';
import { registerPluginTsRoot } from '@helmx/env-io';
import { externalPluginsDir } from './installed-plugins-dir.js';
import { importPluginDefinition, normalizeDefinition, requirePluginSummary } from './external-loader.js';
import { doctorPluginDir, doctorOptionsOf, firstDoctorFailure } from './plugin-doctor.js';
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

interface StagedPackage {
  staging: string;
  payloadDir: string;
  pluginId: string;
  backupPreserved: boolean;
}

export class PluginPackageManager {
  private readonly options: Readonly<PluginPackageManagerOptions>;
  private readonly pluginsDir: string;
  private readonly stagingRoot: string;
  private readonly renameDir: NonNullable<PluginPackageManagerOptions['rename']>;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(options: PluginPackageManagerOptions) {
    this.options = { ...options };
    this.pluginsDir = externalPluginsDir(options.dataDir);
    this.stagingRoot = join(this.pluginsDir, '.staging');
    this.renameDir = options.rename ?? rename;
  }

  load = () => this.options.store.load();
  getRecord = (pluginId: string) => this.options.store.getRecord(pluginId);
  listRecords = () => this.options.store.listRecords();

  private enqueue<T>({ assertBeforeCommit }: PluginMutationOptions, fn: () => Promise<T>): Promise<T> {
    const task = this.chain.then(() => {
      assertBeforeCommit?.();
      return fn();
    });
    this.chain = task.catch(() => undefined);
    return task;
  }

  private async withStaging<T>(source: PluginPackageSource, expectedId: string | undefined, commit: (stage: StagedPackage) => Promise<T>): Promise<T> {
    const operation = expectedId === undefined ? 'install' : 'update';
    const root = this.stagingRoot;
    await mkdir(root, { recursive: true });
    const staging = await mkdtemp(join(root, 'pkg-'));
    let stage: StagedPackage | undefined;
    try {
      const payloadDir = await fetchIntoStaging(source, staging, this.pluginsDir, this.run, operation);
      await installRuntimeDeps(payloadDir, this.run, operation);
      const report = await doctorPluginDir(payloadDir, doctorOptionsOf(this.options));
      const pluginId = report.ok && report.pluginId ? report.pluginId : await readDeclaredPluginId(payloadDir);
      if (!pluginId) {
        throw new HelmxError('plugin_package_doctor_failed', `cannot determine plugin id (doctor failed and manifest declares no id): ${source.raw}`, 422, { source, report });
      }
      if (expectedId !== undefined && expectedId !== pluginId) {
        throw new HelmxError('plugin_package_id_changed', `plugin id changed during update (expected ${expectedId}, actual ${pluginId}); rejecting replacement`, 409, {
          pluginId: expectedId,
          actualId: pluginId,
        });
      }
      if (!report.ok) {
        const detail = operation === 'install' ? 'aborting install' : 'keeping existing installation';
        throw new HelmxError('plugin_package_doctor_failed', `plugin package ${operation} preflight failed (${firstDoctorFailure(report)}); ${detail}`, 422, {
          source, staging: payloadDir, report,
        });
      }
      stage = { staging, payloadDir, pluginId, backupPreserved: false };
      return await commit(stage);
    } finally {
      if (!stage?.backupPreserved) await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private run = async (cmd: string, args: string[], opts?: { cwd?: string; stage?: PackageStage }): Promise<RunResult> => {
    const stage = opts?.stage ?? 'install';
    const root = this.stagingRoot;
    const cwd = opts?.cwd ?? (await mkdir(root, { recursive: true }), root);
    const { runner = defaultPackageRunner, commandTimeoutMs = 120_000 } = this.options;
    const result = await runner(cmd, args, { cwd, timeoutMs: commandTimeoutMs });
    if (result.code !== 0 && !(cmd === 'npm' && args[0] === 'pack')) throw commandError(stage, cmd, args, result);
    return result;
  };

  private attachManaged = (summary: PluginSummary, record: PluginPackageRecord): PluginSummary => ({
    ...summary,
    managed: { source: record.source, installId: record.id, installedVersion: record.version, installedAt: record.updatedAt },
  });

  private async saveAndNotify(
    pluginId: string, source: PluginPackageSource, installPath: string, summary: PluginSummary,
    { installedAt, fallbackVersion = '', assertBeforeCommit }: PluginMutationOptions & { installedAt?: number; fallbackVersion?: string } = {},
  ) {
    const now = Date.now();
    const record = await this.options.store.save({
      pluginId,
      source,
      installPath,
      version: summary.version ?? fallbackVersion,
      installedAt: installedAt ?? now,
      updatedAt: now,
    }, assertBeforeCommit);
    this.options.host.notifyPluginChanged(pluginId);
    return { record, summary: this.attachManaged(summary, record) };
  }

  private async tryEnablePlugin(pluginId: string, current: PluginSummary) {
    try {
      await this.options.host.enable(pluginId);
      const summary = await requirePluginSummary(this.options.host, pluginId, {
        code: 'plugin_enable_failed',
        message: `Plugin ${pluginId} missing from host summary list after enable`,
        details: { pluginId },
      });
      return { summary };
    } catch (err) {
      const fallback = this.options.host.list().find((s) => s.id === pluginId);
      return {
        summary: { ...current, ...(fallback ? { enabled: fallback.enabled } : {}) },
        enableError: { message: errorMessageOf(err), code: err instanceof HelmxError ? err.code : 'plugin_enable_failed' },
      };
    }
  }

  private async registerDirectoryDisabled(target: string): Promise<{ summary: PluginSummary; pluginId: string }> {
    const releaseTsRoot = registerPluginTsRoot(target, { transform: this.options.buildProvider?.transformBackendTs });
    try {
      const definition = normalizeDefinition(await importPluginDefinition(target), target);
      await this.options.host.register(definition, { enabled: false, tsRoot: target });
      const summary = await requirePluginSummary(this.options.host, definition.id, {
        code: 'plugin_package_install_failed',
        message: `Plugin ${definition.id} missing from host summary list after managed install registration`,
        details: { pluginId: definition.id, dir: target },
      });
      return { summary, pluginId: definition.id };
    } finally {
      releaseTsRoot();
    }
  }

  private async atomicSwapAndCommit<T>(
    stage: StagedPackage,
    target: string,
    options: PluginMutationOptions & { operationLabel: 'reinstall reload' | 'update reload'; restoreOldInstance: boolean },
    commitTransaction: () => Promise<T>,
  ): Promise<T> {
    const { pluginId, payloadDir, staging } = stage;
    const { operationLabel, restoreOldInstance } = options;
    assertInsideDataDir(this.pluginsDir, target);
    const backup = join(staging, 'backup');
    const restoreBackup = async () => {
      if (stage.backupPreserved || (await pathExists(backup))) {
        await this.renameDir(backup, target);
        stage.backupPreserved = false;
      }
    };
    const exists = await pathExists(target);
    // The first rename starts the swap. Finish or restore it even if the policy changes later.
    options.assertBeforeCommit?.();
    if (exists) {
      await this.renameDir(target, backup);
      stage.backupPreserved = true;
    }
    try {
      await this.renameDir(payloadDir, target);
    } catch (swapErr) {
      try {
        await restoreBackup();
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
      stage.backupPreserved = false;
      return result;
    } catch (commitErr) {
      let rollbackError: { message: string } | undefined;
      try {
        await this.renameDir(target, join(staging, 'failed-new'));
        await restoreBackup();
      } catch (e) {
        rollbackError = { message: `directory restore failed: ${errorMessageOf(e)}; manual inspection of managed directory required` };
      }
      if (!rollbackError && restoreOldInstance) {
        try {
          await this.options.reloadInstalledPlugin(pluginId);
        } catch (e) {
          rollbackError = {
            message: `previous directory restored, but reloading the previous plugin instance failed: ${errorMessageOf(e)}; plugin may be unregistered and require manual recovery`,
          };
        }
      }
      const suffix = stage.backupPreserved ? `; previous directory preserved at ${backup}` : '';
      throw new HelmxError(
        'plugin_package_update_failed',
        `plugin ${pluginId} ${operationLabel} failed (${!rollbackError ? 'rolled back to previous directory and instance' : `incomplete rollback: ${rollbackError.message}`}${suffix}): ${errorMessageOf(commitErr)}`,
        500,
        {
          pluginId,
          installPath: target,
          ...(stage.backupPreserved ? { backupPath: backup } : {}),
          rolledBack: !rollbackError,
          ...(rollbackError ? { rollbackError } : {}),
          cause: errorDetail(commitErr),
        },
      );
    }
  }

  async install(source: string, options: PluginMutationOptions & { enable?: boolean } = {}): Promise<PluginInstallResult> {
    const parsed = parsePluginSource(source, this.options.cwd);
    return this.enqueue(options, () =>
      this.withStaging(parsed, undefined, async (stage) => {
        const { payloadDir, pluginId } = stage;
        const existing = this.options.store.getRecord(pluginId);
        if (existing) {
          if (parsed.kind === 'local' && existing.source.kind === 'local' && (await canonicalLocalPath(parsed.path)) === (await canonicalLocalPath(existing.source.path))) {
            const isRegistered = this.options.host.list().some((s) => s.id === pluginId);
            if (isRegistered) await this.options.host.assertPluginUpdateIdle(pluginId);
            return this.atomicSwapAndCommit(stage, existing.installPath, {
              operationLabel: 'reinstall reload', restoreOldInstance: isRegistered, assertBeforeCommit: options.assertBeforeCommit,
            }, async () => {
              let { summary } = isRegistered ? { summary: await this.options.reloadInstalledPlugin(pluginId) } : await this.registerDirectoryDisabled(existing.installPath);
              let enableError: { message: string; code: string } | undefined;
              if (options.enable !== false && !summary.enabled) ({ summary, enableError } = await this.tryEnablePlugin(pluginId, summary));
              const saved = await this.saveAndNotify(pluginId, parsed, existing.installPath, summary, { installedAt: existing.installedAt });
              return { ...saved, ...(enableError ? { enableError } : {}) };
            });
          }
          throw new HelmxError('plugin_package_already_installed', `plugin ${pluginId} is already installed via package manager (run update or remove before reinstalling)`, 409, { pluginId });
        }
        if (this.options.host.list().some((s) => s.id === pluginId)) {
          throw new HelmxError('plugin_package_already_installed', `plugin ${pluginId} is already registered (possibly manually placed in plugins directory); refusing duplicate install`, 409, {
            pluginId,
          });
        }
        const target = join(this.pluginsDir, safeDirName(pluginId));
        assertInsideDataDir(this.pluginsDir, target);
        if (await pathExists(target)) {
          throw new HelmxError('plugin_package_target_occupied', `install target directory already exists (untracked leftover; inspect and clean up manually): ${target}`, 409, { pluginId, target });
        }
        await mkdir(dirname(target), { recursive: true });
        options.assertBeforeCommit?.();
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
      if (this.options.host.list().some((s) => s.id === pluginId)) {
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
        await this.options.host.unregister(registered.pluginId);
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

  async update(pluginId: string, options: PluginMutationOptions & { source?: string } = {}): Promise<PluginUpdateResult> {
    const overrideSource = options.source !== undefined ? parsePluginSource(options.source, this.options.cwd) : undefined;
    return this.enqueue(options, async () => {
      const record = this.options.store.getRecord(pluginId);
      if (!record) throw new HelmxError('unknown_plugin_package', `plugin ${pluginId} has no managed install record (only managed packages can be updated)`, 404, { pluginId });
      const targetSource = overrideSource ?? record.source;
      await this.options.host.assertPluginUpdateIdle(pluginId);
      return this.withStaging(targetSource, pluginId, async (stage) => {
        const { payloadDir } = stage;
        const target = record.installPath;
        assertInsideDataDir(this.pluginsDir, target);
        const currentSummary = this.options.host.list().find((s) => s.id === pluginId);
        if (currentSummary && currentSummary.error === undefined && currentSummary.status !== 'failed' && (await isDirectoryPath(target))) {
          const [curDigest, nextDigest] = await Promise.all([computeDirectoryDigest(target), computeDirectoryDigest(payloadDir)]);
          if (curDigest === nextDigest) {
            if (samePackageSource(record.source, targetSource)) {
              return { record, summary: this.attachManaged(currentSummary, record), changed: false, previousVersion: record.version };
            }
            const saved = await this.saveAndNotify(pluginId, targetSource, target, currentSummary, {
              installedAt: record.installedAt, fallbackVersion: record.version, assertBeforeCommit: options.assertBeforeCommit,
            });
            return { ...saved, changed: false, previousVersion: record.version };
          }
        }

        return this.atomicSwapAndCommit(stage, target, {
          operationLabel: 'update reload', restoreOldInstance: true, assertBeforeCommit: options.assertBeforeCommit,
        }, async () => ({
          ...(await this.saveAndNotify(pluginId, targetSource, target, await this.options.reloadInstalledPlugin(pluginId), { installedAt: record.installedAt })),
          changed: true,
          previousVersion: record.version,
        }));
      });
    });
  }

  async remove(pluginId: string, options: PluginMutationOptions = {}): Promise<PluginRemoveResult> {
    return this.enqueue(options, async () => {
      if (isReservedPluginNamespace(pluginId)) {
        throw new HelmxError('plugin_locked', `${isCoreNamespace(pluginId) ? 'core capability namespace' : 'built-in plugin'} ${pluginId} cannot be removed`, 403, { pluginId });
      }
      const record = this.options.store.getRecord(pluginId);
      if (!record) {
        throw new HelmxError('unknown_plugin_package', `plugin ${pluginId} has no managed install record (delete manually placed plugin directories directly)`, 404, { pluginId });
      }
      const current = this.options.host.list().find((s) => s.id === pluginId);
      if (current) await this.options.host.unregister(pluginId, { assertBeforeCommit: options.assertBeforeCommit });
      await this.options.host.purgePluginPersistentData(pluginId);
      assertInsideDataDir(this.pluginsDir, record.installPath);
      await rm(record.installPath, { recursive: true, force: true });
      await this.options.store.delete(pluginId);
      return { pluginId, installPath: record.installPath, wasEnabled: current?.enabled === true, installId: record.id };
    });
  }
}
