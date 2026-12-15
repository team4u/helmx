/**
 * Background daemon spawning and foreground launcher loop (systemd/launchd).
 */
import { randomBytes } from 'node:crypto';
import fsp from 'node:fs/promises';
import { createRequire } from 'node:module';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import type { NodeInstallMode } from '@helmx/protocol';
import { readCurrentRelease, requireReleaseEntry, withCrossProcessFileLock } from '@helmx/env-io';
import {
  isAliveOf,
  logPathOf,
  pidPath,
  readPidRecord,
  removePidFileIfMatch,
  startLockPath,
  UsageError,
  waitForExit,
  writePidRecord,
  type NodeCliIo,
  type PidRecord,
} from './cli-context.js';
import {
  controlEndpoint,
  controlRequest,
  CONTROL_STOP_TIMEOUT_MS,
  CONTROL_TIMEOUT_MS,
  disconnectChildQuietly,
  formatFailureWithLogTail,
  killChildAndCleanEndpoint,
  NODE_CONTROL_PRODUCT,
  READY_TIMEOUT_MS,
  removeStaleControlEndpoint,
  spawnDetachedAndAwaitReady,
  STOP_EXIT_TIMEOUT_MS,
  type DaemonReadyState,
} from './control.js';
import { cliSelfEntry, detectNodeInstallMode } from './service-entry.js';

const LAUNCHER_POLL_MS = 2_000;

export async function defaultSpawnDaemon(options: {
  nodePath: string;
  args: readonly string[];
  execArgv: readonly string[];
  dataDir: string;
  env: NodeJS.ProcessEnv;
  instanceId: string;
  endpoint: string;
  readyTimeoutMs?: number;
}): Promise<{ pid: number; readyState: DaemonReadyState; logPath: string }> {
  const { nodePath, args, execArgv, dataDir, env, instanceId, endpoint } = options;
  const readyTimeoutMs = options.readyTimeoutMs ?? READY_TIMEOUT_MS;
  const logFile = logPathOf(dataDir);
  const { child, logHandle, outcome } = await spawnDetachedAndAwaitReady({
    execPath: nodePath,
    args: [...execArgv, ...args],
    dataDir,
    logFile,
    spawnLabel: 'background process',
    env,
    instanceId,
    readyTimeoutMs,
    unrefTimer: true,
  });

  if (outcome.kind === 'ready') {
    disconnectChildQuietly(child);
    child.unref();
    await logHandle.close().catch(() => undefined);
    if (child.pid === undefined) throw new Error('background process pid unavailable after ready report (internal error)');
    return { pid: child.pid, readyState: outcome.state, logPath: logFile };
  }

  await killChildAndCleanEndpoint(child, endpoint);
  await logHandle.close().catch(() => undefined);
  if (outcome.kind === 'rejected') {
    throw new UsageError(
      `Hub rejected node registration: ${outcome.reason} (check token or re-issue with "helmx nodes issue <nodeId>"; log: ${logFile})`,
      'registration_rejected',
    );
  }
  const reason =
    outcome.kind === 'error'
      ? `background process failed to start (spawn error): ${outcome.error.message}`
      : outcome.kind === 'exit'
        ? `background process exited immediately after startup (code=${outcome.code ?? 'null'})`
        : `background process did not report ready (helmx-node.ready) within ${readyTimeoutMs}ms`;
  throw new Error(await formatFailureWithLogTail(reason, logFile));
}

function withStartLock<T>(dataDir: string, fn: () => Promise<T>): Promise<T> {
  const busyError = (file: string, ownerPid?: number): Error =>
    new Error(`concurrent start conflict: ${file} already exists${ownerPid !== undefined ? ` (held by pid ${ownerPid})` : ''} (another helmx-node start is in progress, or a previous start crashed); confirm no start is running and remove the lock file before retrying`);
  return withCrossProcessFileLock(startLockPath(dataDir), fn, {
    waitMs: 0,
    onBusy: busyError,
    onCorrupt: (file) => busyError(file),
    onRecovering: (_file, markers) =>
      new Error(`stale start lock recovery is unresolved (${markers.join(', ')}): a recovery may still be in progress, or the marker was left behind by a crashed one; retry shortly; if no start is running, remove the stale marker file(s)`),
  });
}

function inheritExecArgv(entryPath: string): string[] {
  const inherited = process.execArgv.filter((arg) => !/^-{1,2}(inspect|debug|cpu-prof|heap-prof)(-brk)?(-[a-z-]+)?(=.*)?$/.test(arg));
  if (entryPath.endsWith('.ts') && !inherited.some((arg) => arg.includes('tsx'))) {
    try { inherited.push('--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href); } catch { /* tsx unavailable */ }
  }
  return inherited;
}

export async function resolveDaemonLaunchTarget(
  dataDir: string,
  selfEntry: string,
  installMode: NodeInstallMode = detectNodeInstallMode(),
): Promise<{ entryPath: string }> {
  if (installMode === 'source') return { entryPath: selfEntry };
  const current = await readCurrentRelease(dataDir);
  if (current === null) return { entryPath: selfEntry };
  const entryPath = requireReleaseEntry(current, 'entryPath');
  try {
    await fsp.access(entryPath);
  } catch {
    throw new Error(`current.json points to a missing entry (${entryPath}, version ${current.version}): staged release may be corrupted; fix current.json or re-upgrade instead of falling back to an older entry`);
  }
  return { entryPath };
}

async function assertNoLiveInstance(io: NodeCliIo, dataDir: string): Promise<void> {
  const isAlive = isAliveOf(io);
  const existing = await readPidRecord(dataDir);
  if (existing === null) return;
  const response = await controlRequest(existing.endpoint, { type: 'status', instanceId: existing.instanceId });
  if (response?.ok === true) {
    throw new UsageError(`daemon is already running (pid ${response.pid}, state ${response.state ?? 'unknown'}, pid file ${pidPath(dataDir)}); use helmx-node restart instead`, 'already_running');
  }
  if (isAlive(existing.pid)) {
    throw new UsageError(`pid ${existing.pid} is alive, but control channel is unreachable (endpoint ${existing.endpoint}): cannot verify identity safely; run helmx-node stop or verify the process manually and remove ${pidPath(dataDir)}`, 'control_unreachable');
  }
  if (await removePidFileIfMatch(dataDir, existing)) {
    await removeStaleControlEndpoint(existing.endpoint);
    return;
  }
  const replacement = await readPidRecord(dataDir);
  if (replacement !== null) {
    throw new UsageError(`pid file changed concurrently while clearing stale pid ${existing.pid} (now pid ${replacement.pid}, ${pidPath(dataDir)}); retry or inspect with helmx-node status`, 'already_running');
  }
}

export async function startDaemon(
  io: NodeCliIo,
  dataDir: string,
  effectiveHub: string,
): Promise<{ pid: number; logPath: string; readyState: DaemonReadyState }> {
  const isAlive = isAliveOf(io);
  return withStartLock(dataDir, async () => {
    await assertNoLiveInstance(io, dataDir);
    const instanceId = randomBytes(16).toString('hex');
    const endpoint = controlEndpoint(dataDir, instanceId, NODE_CONTROL_PRODUCT);
    const selfEntry = cliSelfEntry();
    const target = await resolveDaemonLaunchTarget(dataDir, selfEntry, io.installMode ?? detectNodeInstallMode());
    const args = [target.entryPath, 'start', '--data-dir', dataDir, ...(effectiveHub !== '' ? ['--hub', effectiveHub] : [])];
    const { pid, readyState, logPath } = await (io.spawnDaemon ?? defaultSpawnDaemon)({
      nodePath: process.execPath,
      args,
      execArgv: target.entryPath === selfEntry ? inheritExecArgv(target.entryPath) : [],
      dataDir,
      env: { ...process.env, ...(io.env ?? {}), HELMX_NODE_INSTANCE_ID: instanceId, HELMX_NODE_CONTROL_ENDPOINT: endpoint },
      instanceId,
      endpoint,
      ...(io.readyTimeoutMs !== undefined ? { readyTimeoutMs: io.readyTimeoutMs } : {}),
    });
    try {
      await writePidRecord(dataDir, { pid, instanceId, endpoint });
    } catch (error) {
      const stopped = await controlRequest(endpoint, { type: 'stop', instanceId }, CONTROL_STOP_TIMEOUT_MS, { pid, instanceId });
      if (!stopped?.ok || !(await waitForExit(pid, STOP_EXIT_TIMEOUT_MS, isAlive))) {
        throw new AggregateError([error], `failed to write PID record and could not confirm background process ${pid} stopped; manual cleanup required`);
      }
      await removePidFileIfMatch(dataDir, { pid, instanceId, endpoint });
      await removeStaleControlEndpoint(endpoint);
      throw error;
    }
    return { pid, logPath, readyState };
  });
}

async function stopTrackedInstance(io: NodeCliIo, dataDir: string, record: PidRecord): Promise<string | undefined> {
  const response = await controlRequest(record.endpoint, { type: 'stop', instanceId: record.instanceId }, CONTROL_STOP_TIMEOUT_MS, { pid: record.pid, instanceId: record.instanceId });
  if (!response?.ok) {
    return `failed to stop daemon (pid ${record.pid}, endpoint ${record.endpoint}): ${response === null ? 'control channel unreachable' : response.error ?? 'unknown'}; daemon may still be running — use helmx-node stop`;
  }
  if (!(await waitForExit(record.pid, STOP_EXIT_TIMEOUT_MS, isAliveOf(io)))) {
    return `pid ${record.pid} did not exit within ${STOP_EXIT_TIMEOUT_MS}ms; pid file retained for diagnostics`;
  }
  if (await removePidFileIfMatch(dataDir, record)) await removeStaleControlEndpoint(record.endpoint);
  return undefined;
}

export async function runForegroundLauncher(io: NodeCliIo, dataDir: string, effectiveHub: string, json: boolean): Promise<number> {
  const isAlive = isAliveOf(io);
  const envPollMs = Number(io.env?.HELMX_NODE_LAUNCHER_POLL_MS ?? '');
  const pollMs = Number.isFinite(envPollMs) && envPollMs > 0 ? envPollMs : (io.launcherPollMs ?? LAUNCHER_POLL_MS);
  let stopError: string | undefined;
  let shutdownPromise: Promise<void> | undefined;
  let wakePoll: (() => void) | undefined;
  let startPromise: Promise<{ pid: number; logPath: string; readyState: DaemonReadyState }> | undefined;

  const shutdown = (reason: string): void => {
    if (shutdownPromise !== undefined) return;
    wakePoll?.();
    shutdownPromise = (async () => {
      if (startPromise !== undefined) await startPromise.catch(() => undefined);
      try {
        const record = await readPidRecord(dataDir);
        if (record !== null && isAlive(record.pid)) {
          const error = await stopTrackedInstance(io, dataDir, record);
          if (error !== undefined) stopError = `launcher received ${reason}, but ${error}`;
        }
      } catch (error) {
        stopError = `launcher shutdown error: ${error instanceof Error ? error.message : String(error)}`;
      }
    })();
  };
  const onSigint = (): void => shutdown('SIGINT');
  const onSigterm = (): void => shutdown('SIGTERM');
  process.once('SIGINT', onSigint);
  process.once('SIGTERM', onSigterm);

  try {
    startPromise = startDaemon(io, dataDir, effectiveHub);
    const started = await startPromise;
    startPromise = undefined;
    if (!json) io.out(`helmx-node launcher: daemon pid ${started.pid}; tracking instance (Ctrl+C to stop)\n`);
    for (;;) {
      if (shutdownPromise !== undefined) break;
      let record: PidRecord | null;
      try { record = await readPidRecord(dataDir); } catch (error) {
        stopError = `launcher failed to read pid record: ${error instanceof Error ? error.message : String(error)}`;
        break;
      }
      if (record === null) break;
      if (!isAlive(record.pid)) {
        const response = await controlRequest(record.endpoint, { type: 'status', instanceId: record.instanceId }, CONTROL_TIMEOUT_MS, { pid: record.pid, instanceId: record.instanceId }).catch(() => null);
        if (!response?.ok) {
          stopError = `daemon pid ${record.pid} exited and control channel could not be verified; launcher exiting (run helmx-node start to restart)`;
          break;
        }
      }
      if (shutdownPromise !== undefined) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => { wakePoll = undefined; resolve(); }, pollMs);
        wakePoll = () => { wakePoll = undefined; clearTimeout(timer); resolve(); };
      });
    }
  } finally {
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
  }
  if (shutdownPromise !== undefined) await shutdownPromise;
  if (stopError !== undefined) io.err(`error: ${stopError}\n`);
  return stopError === undefined ? 0 : 1;
}
