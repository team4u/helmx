#!/usr/bin/env node
/**
 * Detached update handoff for a payload-managed Hub, delegating switch mechanics to @helmx/env-io.
 */
import { setTimeout as delay } from 'node:timers/promises';
import fsp from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import {
  commitAndSwitchHubRelease,
  hubLifecycleLockPath,
  compareSemver,
  withUpdateLock,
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
import { assertInstallIsolation, clearUpdateReady, readUpdateReady } from '@helmx/env-io/hub-payload';

const env = process.env;
const ROOT = env.HELMX_HANDOFF_ROOT ?? '';
const DATA_DIR = env.HELMX_HANDOFF_DATA_DIR ?? '';
const posNum = (raw, fallback, allowZero = false) => {
  const n = Number(raw);
  return Number.isFinite(n) && (allowZero ? n >= 0 : n > 0) ? n : fallback;
};
const GRACE_MS = posNum(env.HELMX_HANDOFF_GRACE_MS, 2000, true);
const READY_TIMEOUT_MS = posNum(env.HELMX_HANDOFF_TEST_READY_TIMEOUT_MS, 60_000);
const STOP_TIMEOUT_MS = posNum(env.HELMX_HANDOFF_TEST_STOP_TIMEOUT_MS, 15_000);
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

async function startRelease({ version, entryPath, phase }, config) {
  const spawned = await spawnDetachedHubRelease({
    root: ROOT, entryPath, config, env,
    launchId: phase === 'target' ? env.HELMX_HANDOFF_LAUNCH_ID : undefined,
    timeoutMs: READY_TIMEOUT_MS,
    pollMs: 250,
  });
  try {
    await writeHubPidRecord(ROOT, {
      pid: spawned.pid,
      launchId: spawned.launchId,
      version,
      entryPath,
      port: config.port,
      host: config.host,
      dataDir: config.dataDir,
      startedAt: new Date().toISOString(),
      ...(spawned.startTime !== null ? { startTime: spawned.startTime } : {}),
    });
  } catch (error) {
    // Confirm the kill through the process handle, not the pid: Windows recycles a dead pid
    // immediately, so a pid poll could report an unrelated process (or miss the exit) here.
    const exited = await killChildProcessTree(spawned.child, 5_000);
    const unconfirmed = `still alive 5000ms after its kill was issued (it may still hold port ${config.port})`;
    log(exited
      ? `writeHubPidRecord failed for ${version}; killed spawned hub pid ${spawned.pid} (exit confirmed)`
      : `writeHubPidRecord failed for ${version}; spawned hub pid ${spawned.pid} is ${unconfirmed}. Check process state manually`);
    if (!exited && error instanceof Error) error.message += `; spawned hub pid ${spawned.pid} could not be confirmed dead (${unconfirmed})`;
    throw error;
  }
  return spawned;
}

function required(name) {
  const key = `HELMX_HANDOFF_${name}`;
  if (!env[key]) fail(`missing required environment variable ${key}`);
  return env[key];
}

async function main() {
  required('ROOT');
  required('DATA_DIR');
  assertInstallIsolation(ROOT, DATA_DIR, env);
  const TARGET = required('TARGET');
  const ENTRY = required('ENTRY');
  const RELEASE_DIR = required('RELEASE_DIR');
  const CONTROL_ENDPOINT = required('CONTROL_ENDPOINT');
  const CONTROL_INSTANCE_ID = required('CONTROL_INSTANCE_ID');
  if (!isStrictSemver(TARGET)) fail(`HELMX_HANDOFF_TARGET is not strict SemVer: "${TARGET}"`);

  await fsp.mkdir(path.dirname(LOG), { recursive: true });
  log(`handoff started: target ${TARGET} (root ${ROOT})`);

  if (GRACE_MS > 0) await delay(GRACE_MS);

  await withUpdateLock(ROOT, () => withCrossProcessFileLock(
    hubLifecycleLockPath(ROOT),
    async () => {
      const previous = await readCurrentRelease(ROOT);
      if (previous === null) throw new Error('no current release to roll back to; the CLI owns bootstrap installs');

      const ready = await readUpdateReady(ROOT);
      if (!ready || ready.version !== TARGET || ready.releaseDir !== RELEASE_DIR || compareSemver(TARGET, previous.version) <= 0 ||
          path.resolve(RELEASE_DIR, ready.entryPath) !== ENTRY || ENTRY !== path.resolve(RELEASE_DIR, 'start.mjs')) {
        throw new Error(`update-ready.json does not describe a newer matching target ${TARGET}. Refusing to switch.`);
      }

      const config = resolveEffectiveLaunchConfig({
        env,
        saved: await readLaunchConfig(ROOT),
        flags: { dataDir: DATA_DIR },
      });

      const { started } = await commitAndSwitchHubRelease({
        root: ROOT,
        targetVersion: TARGET,
        targetEntryPath: ENTRY,
        dataDir: DATA_DIR, env,
        previousRecord: previous,
        shouldStart: true,
        stopPrevious: async () => {
          const stop = await stopHubViaControlChannel({
            dataDir: DATA_DIR,
            expectedControl: { endpoint: CONTROL_ENDPOINT, instanceId: CONTROL_INSTANCE_ID },
            stopTimeoutMs: STOP_TIMEOUT_MS,
            escalateOnTimeout: false,
          });
          if (!stop.stopped) throw new Error(`control-channel stop was not accepted (${stop.detail}); nothing was committed`);
          log(`stopped hub pid ${stop.pid} over the control channel`);
        },
        onLog: log,
        startRelease: release => startRelease(release, config),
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
  ));
  process.exit(0);
}

main().catch((error) => fail(error instanceof Error ? error.stack ?? error.message : String(error)));
