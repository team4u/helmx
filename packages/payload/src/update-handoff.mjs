#!/usr/bin/env node
/**
 * Detached update handoff for a payload-managed Hub, delegating switch mechanics to @helmx/env-io.
 */
import { randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import {
  commitAndSwitchHubRelease,
  hubLifecycleLockPath,
  hubLogPath,
  isStrictSemver,
  killChildProcessTree,
  readCurrentRelease,
  readLaunchConfig,
  resolveEffectiveLaunchConfig,
  spawnDetachedHubRelease,
  stopHubViaControlChannel,
  withCrossProcessFileLock,
  writeHubPidRecord,
} from '@helmx/env-io';
import { clearUpdateReady, readUpdateReady } from '@helmx/env-io/hub-payload';

const env = process.env;
const ROOT = env.HELMX_HANDOFF_ROOT ?? '';
const TARGET = env.HELMX_HANDOFF_TARGET ?? '';
const ENTRY = env.HELMX_HANDOFF_ENTRY ?? '';
const RELEASE_DIR = env.HELMX_HANDOFF_RELEASE_DIR ?? '';
const DATA_DIR = env.HELMX_HANDOFF_DATA_DIR ?? '';
const CONTROL_ENDPOINT = env.HELMX_HANDOFF_CONTROL_ENDPOINT ?? '';
const CONTROL_INSTANCE_ID = env.HELMX_HANDOFF_CONTROL_INSTANCE_ID ?? '';
const LAUNCH_ID = env.HELMX_HANDOFF_LAUNCH_ID || randomUUID();
const posNum = (raw, fallback, allowZero = false) => {
  const n = Number(raw);
  return Number.isFinite(n) && (allowZero ? n >= 0 : n > 0) ? n : fallback;
};
const GRACE_MS = posNum(env.HELMX_HANDOFF_GRACE_MS ?? '2000', 2000, true);
const READY_TIMEOUT_MS = posNum(env.HELMX_HANDOFF_TEST_READY_TIMEOUT_MS ?? '60000', 60_000);
const STOP_TIMEOUT_MS = posNum(env.HELMX_HANDOFF_TEST_STOP_TIMEOUT_MS ?? '15000', 15_000);
const LOG = path.join(ROOT, 'logs', 'handoff.log');

function log(line) {
  const stamped = `[handoff ${new Date().toISOString()}] ${line}`;
  process.stderr.write(`${stamped}\n`);
  fsp.appendFile(LOG, `${stamped}\n`, 'utf8').catch(() => undefined);
}

const fail = (message) => {
  log(`FAILED: ${message}`);
  process.exit(1);
};

async function resolveEntryFile(version, rawEntry) {
  const resolved = path.isAbsolute(rawEntry) ? rawEntry : path.join(ROOT, 'releases', version, rawEntry);
  try { await fsp.access(resolved); } catch { throw new Error(`release entry missing: ${resolved}`); }
  return resolved;
}

async function main() {
  for (const [name, value] of [
    ['HELMX_HANDOFF_ROOT', ROOT],
    ['HELMX_HANDOFF_TARGET', TARGET],
    ['HELMX_HANDOFF_ENTRY', ENTRY],
    ['HELMX_HANDOFF_RELEASE_DIR', RELEASE_DIR],
    ['HELMX_HANDOFF_CONTROL_ENDPOINT', CONTROL_ENDPOINT],
    ['HELMX_HANDOFF_CONTROL_INSTANCE_ID', CONTROL_INSTANCE_ID],
  ]) {
    if (value === '') fail(`missing required environment variable ${name}`);
  }
  if (!isStrictSemver(TARGET)) fail(`HELMX_HANDOFF_TARGET is not strict SemVer: "${TARGET}"`);

  await fsp.mkdir(path.dirname(LOG), { recursive: true });
  log(`handoff started: target ${TARGET} (root ${ROOT})`);

  const ready = await readUpdateReady(ROOT).catch(() => null);
  if (ready === null || ready.version !== TARGET) {
    fail(`update-ready.json does not describe target ${TARGET} (found: ${ready === null ? 'none' : ready.version}); refusing to switch`);
  }
  if (GRACE_MS > 0) await new Promise((resolve) => setTimeout(resolve, GRACE_MS));

  await withCrossProcessFileLock(
    hubLifecycleLockPath(ROOT),
    async () => {
      const previous = await readCurrentRelease(ROOT);
      if (previous === null) throw new Error('no current release to roll back to; the CLI owns bootstrap installs');

      const stop = await stopHubViaControlChannel({
        dataDir: DATA_DIR,
        expectedControl: { endpoint: CONTROL_ENDPOINT, instanceId: CONTROL_INSTANCE_ID },
        stopTimeoutMs: STOP_TIMEOUT_MS,
        escalateOnTimeout: false,
      });
      if (!stop.stopped) throw new Error(`control-channel stop was not accepted (${stop.detail}); nothing was committed`);
      log(`stopped hub pid ${stop.pid} over the control channel`);

      const config = resolveEffectiveLaunchConfig({
        env,
        saved: await readLaunchConfig(ROOT),
        ...(DATA_DIR !== '' ? { flags: { dataDir: DATA_DIR } } : {}),
      });
      const effectiveTargetEntry = path.resolve(ENTRY);

      const { started } = await commitAndSwitchHubRelease({
        root: ROOT,
        targetVersion: TARGET,
        targetEntryPath: path.resolve(RELEASE_DIR, ready.entryPath),
        previousRecord: previous,
        shouldStart: true,
        restartPreviousOnRollback: true,
        blockedReasonPrefix: 'handoff',
        logPathHint: hubLogPath(ROOT),
        onLog: log,
        formatRestored: (restored, prev) => `rolled back to ${prev.version} (pid ${restored.pid})`,
        startRelease: async ({ version, entryPath }) => {
          const entry = version === TARGET ? effectiveTargetEntry : await resolveEntryFile(version, entryPath);
          const spawned = await spawnDetachedHubRelease({
            root: ROOT,
            entryPath: entry,
            config,
            env,
            launchId: version === TARGET ? LAUNCH_ID : randomUUID(),
            timeoutMs: READY_TIMEOUT_MS,
            pollMs: 250,
          });
          try {
            await writeHubPidRecord(ROOT, {
              pid: spawned.pid,
              launchId: spawned.launchId,
              version,
              entryPath: entry,
              port: config.port,
              host: config.host,
              ...(config.dataDir !== undefined ? { dataDir: config.dataDir } : {}),
              startedAt: new Date().toISOString(),
              ...(spawned.startTime !== null ? { startTime: spawned.startTime } : {}),
            });
          } catch (error) {
            // Confirm the kill through the process handle, not the pid: Windows recycles a dead pid
            // immediately, so a pid poll could report an unrelated process (or miss the exit) here.
            const exited = await killChildProcessTree(spawned.child, 5_000);
            const unconfirmed = `still alive 5000ms after its kill was issued (it may still hold port ${config.port})`;
            log(exited
              ? `writeHubPidRecord failed for ${version}; killed spawned hub pid ${spawned.pid} (exit confirmed) before rollback`
              : `writeHubPidRecord failed for ${version}; spawned hub pid ${spawned.pid} is ${unconfirmed}; rolling back anyway`);
            if (!exited && error instanceof Error) error.message += `; spawned hub pid ${spawned.pid} could not be confirmed dead before rollback (${unconfirmed})`;
            throw error;
          }
          return spawned;
        },
      });

      await clearUpdateReady(ROOT);
      log(`switch complete: ${previous.version} -> ${TARGET} (pid ${started.pid}, ${started.listenUrl})`);
    },
    {
      waitMs: 5_000,
      onBusy: (lockPath, ownerPid) =>
        new Error(
          `concurrent lifecycle operation conflict: ${lockPath} is held${ownerPid !== undefined ? ` by pid ${ownerPid}` : ''}; aborting handoff without modifying state`,
        ),
    },
  );
  process.exit(0);
}

main().catch((error) => fail(error instanceof Error ? error.stack ?? error.message : String(error)));
