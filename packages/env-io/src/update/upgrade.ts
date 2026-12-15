/**
 * Update orchestration: check, lock, stage, drain, activate, commit/rollback, cooldown block.
 */
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { withCrossProcessFileLock } from '../process-utils.js';
import { UpgradeCommitUnconfirmedError, UpgradeCooldownError, UpgradeRejectedError } from './errors.js';
import { fetchLatestVersion, resolveRegistryUrl } from './registry.js';
import { assertStrictSemver, compareSemver, normalizeTargetVersion } from './semver.js';
import { stageRelease, type ReleaseLayout, type StageExtractor, type StagedRelease } from './staging.js';
import {
  clearBlockedRelease,
  deleteCurrentRelease,
  readBlockedRelease,
  readCurrentRelease,
  remainingBlockedCooldownMs,
  resolveBlockedCooldownMs,
  writeBlockedRelease,
  writeCurrentRelease,
  type BlockedReleaseRecord,
  type CurrentReleaseRecord,
} from './state.js';

const DRAIN_POLL_INTERVAL_MS = 50;
const DEFAULT_DRAIN_TIMEOUT_MS = 30_000;

export interface UpdateSource {
  packageName: string;
  getFallbackVersion?: () => string;
}

export interface UpdateSpec extends UpdateSource {
  layout: ReleaseLayout;
}

export interface CheckForUpdateOptions {
  registryUrl?: string;
  currentVersion?: string;
  fetchFn?: typeof fetch;
  tag?: string;
}

export interface UpdateCheckResult {
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
  blocked?: BlockedReleaseRecord;
}

export interface PreparedReplacement {
  pid: number;
  commit(): Promise<void>;
  abort(): Promise<void>;
}

export interface PerformUpdateOptions {
  targetVersion?: string;
  registryUrl?: string;
  force?: boolean;
  attemptId?: string;
  currentVersion?: string;
  fetchFn?: typeof fetch;
  tag?: string;
  npmInstallArgs?: string[];
  stageExtractor?: StageExtractor;
  prepareReplacement?: (
    release: StagedRelease,
    context: { attemptId: string; previousVersion: string; targetVersion: string },
  ) => Promise<PreparedReplacement>;
  getActiveExecCount?: () => number;
  setDraining?: (value: boolean) => void;
  drainTimeoutMs?: number;
  onScheduleShutdown?: (pid: number) => void;
}

export interface UpdateResult {
  ok: boolean;
  previousVersion: string;
  targetVersion: string;
  upgraded: boolean;
  pid?: number;
}

const msgOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

async function resolveCurrentVersion(stateDir: string, source: UpdateSource, explicit: string | undefined, label: string): Promise<string> {
  if (explicit) return explicit;
  const current = await readCurrentRelease(stateDir);
  if (current !== null) return current.version;
  if (source.getFallbackVersion !== undefined) return source.getFallbackVersion();
  throw new UpgradeRejectedError(
    `${label}: no current version resolvable (current.json is absent, no explicit currentVersion, and the update source provides no getFallbackVersion)`,
  );
}

/** Query the registry for the latest version and compare it against the current one. */
export async function checkForUpdate(
  stateDir: string,
  source: UpdateSource,
  options?: CheckForUpdateOptions,
): Promise<UpdateCheckResult> {
  const latestVersion = assertStrictSemver(
    await fetchLatestVersion(resolveRegistryUrl(options?.registryUrl), source.packageName, options?.fetchFn ?? fetch, options?.tag ?? 'latest'),
    'latest',
  );
  const currentVersion = await resolveCurrentVersion(stateDir, source, options?.currentVersion, 'checkForUpdate');
  const blocked = (await readBlockedRelease(stateDir)) || undefined;
  return {
    currentVersion,
    latestVersion,
    updateAvailable: compareSemver(latestVersion, currentVersion) > 0,
    ...(blocked ? { blocked } : {}),
  };
}

/** Cross-process exclusive update lock (`upgrade.lock`) backed by `withCrossProcessFileLock`. */
export function withUpdateLock<T>(
  stateDir: string,
  fn: () => Promise<T>,
  options?: { isAlive?: (pid: number) => boolean },
): Promise<T> {
  const busyError = (file: string, ownerPid?: number): Error =>
    new UpgradeRejectedError(`upgrade already in progress (${ownerPid !== undefined ? `held by pid ${ownerPid}, ` : ''}lock file exists: ${file})`);
  return withCrossProcessFileLock(path.join(stateDir, 'upgrade.lock'), fn, {
    waitMs: 0,
    ...(options?.isAlive !== undefined ? { isAlive: options.isAlive } : {}),
    onBusy: busyError,
    onCorrupt: (file) => busyError(file),
    onRecovering: (_file, markers) => new UpgradeRejectedError(
      `stale upgrade lock recovery is unresolved (${markers.join(', ')}): a recovery may still be in progress, or the marker was left behind by a crashed one; retry shortly; if no upgrade is running, remove the stale marker file(s)`,
    ),
    onError: (file, error, phase) => {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      const message = msgOf(error);
      const codePrefix = typeof code === 'string' && !message.startsWith(`${code}: `) ? `${code}: ` : '';
      return new Error(`failed to ${phase} upgrade lock (${file}): ${codePrefix}${message}`);
    },
  });
}

/** Perform a full update: resolve target, stage, drain, prepare/commit replacement (or rollback + block). */
export function performUpdate(
  stateDir: string,
  spec: UpdateSpec,
  options?: PerformUpdateOptions,
): Promise<UpdateResult> {
  return withUpdateLock(stateDir, async () => {
    const prepareReplacement = options?.prepareReplacement;
    if (!prepareReplacement) {
      throw new UpgradeRejectedError(
        'upgrade rejected: prepareReplacement was not provided (an injected replacement lifecycle is required to register and commit activation; refusing to fabricate a PID)',
      );
    }
    const previousVersion = await resolveCurrentVersion(stateDir, spec, options.currentVersion, 'performUpdate');
    const targetVersion = options.targetVersion
      ? normalizeTargetVersion(options.targetVersion)
      : (await checkForUpdate(stateDir, spec, { registryUrl: options.registryUrl, currentVersion: previousVersion, fetchFn: options.fetchFn, tag: options.tag })).latestVersion;
    if (!options.force && targetVersion === previousVersion) {
      return { ok: true, previousVersion, targetVersion, upgraded: false };
    }
    if (!options.force && compareSemver(targetVersion, previousVersion) < 0) {
      throw new UpgradeRejectedError(`refusing downgrade from ${previousVersion} to ${targetVersion} (pass force=true to downgrade)`);
    }
    const blocked = await readBlockedRelease(stateDir);
    const remainingMs = remainingBlockedCooldownMs(blocked, targetVersion, new Date(), resolveBlockedCooldownMs());
    if (!options.force && remainingMs > 0) {
      throw new UpgradeCooldownError(
        `version ${targetVersion} is in failure cooldown, rejecting retry: ${blocked!.reason} (blocked at ${blocked!.at})`,
        { version: targetVersion, blockedAt: blocked!.at, retryAfterMs: remainingMs },
      );
    }

    const attemptId = options.attemptId ?? randomUUID();
    const previousRelease: CurrentReleaseRecord | null = await readCurrentRelease(stateDir);
    const recordBlocked = async (reason: string): Promise<string> => {
      try {
        await writeBlockedRelease(stateDir, { version: targetVersion, reason, at: new Date().toISOString() });
        return `recorded blocked release for ${targetVersion}`;
      } catch (e) {
        return `write blocked record failed (manual cleanup required): ${msgOf(e)}`;
      }
    };

    let reopenGate = true;
    try {
      const staged = await stageRelease(stateDir, targetVersion, spec.layout, {
        registryUrl: options.registryUrl,
        fetchFn: options.fetchFn,
        npmInstallArgs: options.npmInstallArgs,
        force: options.force,
        stageExtractor: options.stageExtractor,
      });

      options.setDraining?.(true);
      const getActive = options.getActiveExecCount ?? (() => 0);
      const drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
      const drainStart = Date.now();
      while (getActive() > 0) {
        if (Date.now() - drainStart > drainTimeoutMs) {
          throw new Error(`timed out draining in-flight operations (${drainTimeoutMs}ms, ${getActive()} remaining); upgrade aborted with no changes`);
        }
        await new Promise((r) => setTimeout(r, DRAIN_POLL_INTERVAL_MS));
      }

      let replacement: PreparedReplacement;
      try {
        replacement = await prepareReplacement(staged, { attemptId, previousVersion, targetVersion });
      } catch (error) {
        const reason = msgOf(error);
        const blockedNote = await recordBlocked(reason);
        throw new Error(`failed to prepare replacement (upgrade to ${targetVersion} aborted; current unchanged, previous process remains active): ${reason}; ${blockedNote}`);
      }

      let unconfirmed: UpgradeCommitUnconfirmedError | undefined;
      try {
        await writeCurrentRelease(stateDir, { version: targetVersion, entries: staged.entries, updatedAt: new Date().toISOString() });
        await clearBlockedRelease(stateDir);
        await replacement.commit();
      } catch (error) {
        if (error instanceof UpgradeCommitUnconfirmedError) {
          unconfirmed = error;
        } else {
          const reason = msgOf(error);
          const notes: string[] = [];
          try { await replacement.abort(); notes.push('replacement aborted'); } catch (e) { notes.push(`replacement abort failed: ${msgOf(e)}`); }
          try {
            if (previousRelease) { await writeCurrentRelease(stateDir, previousRelease); notes.push(`current.json restored to ${previousRelease.version}`); }
            else { await deleteCurrentRelease(stateDir); notes.push('current.json deleted (was absent)'); }
          } catch (e) { notes.push(`current.json restore failed: ${msgOf(e)}`); }
          notes.push(await recordBlocked(reason));
          throw new Error(`upgrade to ${targetVersion} commit failed and rolled back to ${previousVersion}: ${reason}; rollback details: ${notes.join('; ')}`);
        }
      }

      reopenGate = false;
      options.onScheduleShutdown?.(replacement.pid);
      if (unconfirmed !== undefined) {
        throw new Error(
          `upgrade to ${targetVersion}: replacement was activated, but confirmation was unconfirmed (${unconfirmed.message}); not rolling back (current.json points to ${targetVersion}, candidate will retry commit idempotently, previous process scheduled to exit)`,
          { cause: unconfirmed },
        );
      }
      return { ok: true, previousVersion, targetVersion, upgraded: true, pid: replacement.pid };
    } finally {
      if (reopenGate) await options.setDraining?.(false);
    }
  });
}
