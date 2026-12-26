/**
 * Node-daemon control channel surface, shared detached child spawn + stdio-IPC readiness helper,
 * and strict validation for control-channel upgrade results.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fsp from 'node:fs/promises';
import { once } from 'node:events';
import { errorMessageOf, isJsonObject } from '@helmx/protocol';
import {
  CONTROL_STOP_TIMEOUT_MS, CONTROL_TIMEOUT_MS, CONTROL_UPGRADE_TIMEOUT_MS, STOP_EXIT_TIMEOUT_MS, waitForPidExit,
  controlRequest, readLogTailBounded, removeStaleControlEndpoint, type ControlRequest,
} from '@helmx/env-io';
import { removePidFileIfMatch, UsageError, type PidRecord } from './cli-context.js';

const requestTimeout = {
  status: CONTROL_TIMEOUT_MS,
  stop: CONTROL_STOP_TIMEOUT_MS,
  upgrade: CONTROL_UPGRADE_TIMEOUT_MS,
};

/** Bind both the request and successful acknowledgement to the tracked daemon. */
export function requestTrackedDaemon(record: PidRecord, type: ControlRequest['type'], input?: unknown) {
  return controlRequest(record.endpoint, { type, instanceId: record.instanceId, input }, requestTimeout[type], record);
}

/** A stop acknowledgement is not proof of exit. Only retire a still-owned PID file. */
export async function stopTrackedDaemon(dataDir: string, record: PidRecord, isAlive: (pid: number) => boolean, allowStale = false) {
  const response = await requestTrackedDaemon(record, 'stop');
  if (!response?.ok && (!allowStale || isAlive(record.pid))) return { outcome: 'rejected', response } as const;
  if (response?.ok && !(await waitForPidExit(record.pid, STOP_EXIT_TIMEOUT_MS, isAlive))) return { outcome: 'timeout' } as const;
  if (await removePidFileIfMatch(dataDir, record)) await removeStaleControlEndpoint(record.endpoint);
  return { outcome: response?.ok ? 'stopped' : 'stale', pid: record.pid } as const;
}

export type DaemonReadyState = 'registered' | 'starting';
export const READY_TIMEOUT_MS = 45_000;
export const UPGRADE_EXIT_DELAY_MS = 100;
export const NODE_CONTROL_PRODUCT = 'helmx-node';

export const disconnectChildQuietly = (child: ChildProcess): void => {
  try { if (child.connected) child.disconnect(); } catch { /* already disconnected */ }
};

/** Force-kill a spawned child, wait briefly for exit so any in-flight `bind()` settles, and clean up its socket. */
async function killChildAndCleanEndpoint(child: ChildProcess, endpoint: string, timeoutMs = 2_000): Promise<void> {
  try { child.kill('SIGKILL'); } catch { /* already exited */ }
  disconnectChildQuietly(child);
  if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
    await once(child, 'exit', { signal: AbortSignal.timeout(timeoutMs) }).catch(() => undefined);
  }
  child.unref();
  await removeStaleControlEndpoint(endpoint);
}

/** Open daemon log for append, rejecting directories explicitly (Windows `open` allows dirs). */
async function openDaemonLog(logFile: string, label = 'log file'): Promise<fsp.FileHandle> {
  let handle: fsp.FileHandle | undefined;
  try {
    handle = await fsp.open(logFile, 'a');
    if ((await handle.stat()).isDirectory()) {
      throw Object.assign(new Error(`EISDIR: illegal operation on a directory, open '${logFile}'`), { code: 'EISDIR' });
    }
    return handle;
  } catch (error) {
    await handle?.close().catch(() => undefined);
    throw new Error(`failed to open ${label} (${logFile}): ${errorMessageOf(error)}`);
  }
}

type ReadyRaceOutcome =
  | { kind: 'ready'; state: DaemonReadyState }
  | { kind: 'rejected'; reason: string }
  | { kind: 'error'; error: Error }
  | { kind: 'exit'; code: number | null }
  | { kind: 'timeout' };

/**
 * Shared detached daemon spawn + stdio-IPC `helmx-node.ready` race used by both
 * `defaultSpawnDaemon` (`start -d`) and `prepareNodeReplacement` (upgrade candidate handoff).
 */
export async function spawnDetachedAndAwaitReady(options: {
  execPath: string;
  args: readonly string[];
  dataDir: string;
  logFile: string;
  endpoint: string;
  candidateAttempt?: string;
  env: NodeJS.ProcessEnv;
  instanceId: string;
  readyTimeoutMs: number;
}) {
  const { candidateAttempt, logFile, readyTimeoutMs } = options;
  const candidate = candidateAttempt !== undefined;
  const label = candidate ? 'candidate daemon' : 'background process';
  await fsp.mkdir(options.dataDir, { recursive: true });
  const logHandle = await openDaemonLog(logFile, candidate ? 'candidate log file' : 'log file');
  const childEnv: NodeJS.ProcessEnv = { ...options.env };
  for (const key of Object.keys(childEnv)) if (key.toUpperCase() === 'HELMX_TOKEN') delete childEnv[key];

  let child: ChildProcess;
  try {
    child = spawn(options.execPath, [...options.args], {
      detached: true,
      stdio: ['ignore', logHandle.fd, logHandle.fd, 'ipc'],
      env: childEnv,
    });
  } catch (error) {
    await logHandle.close().catch(() => undefined);
    throw new Error(`failed to spawn ${label}: ${errorMessageOf(error)}`);
  }

  const outcome = await new Promise<ReadyRaceOutcome>((resolve) => {
    let settled = false;
    const finish = (value: ReadyRaceOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('message', onMessage);
      child.off('error', onError);
      child.off('exit', onExit);
      resolve(value);
    };
    const onMessage = (message: unknown): void => {
      if (!isJsonObject(message) || message.type !== 'helmx-node.ready' || message.instanceId !== options.instanceId) return;
      if (candidate && message.pid !== child.pid) return;
      const { state, reason } = message;
      if (state === 'rejected') {
        finish({ kind: 'rejected', reason: typeof reason === 'string' && reason.trim() ? reason.trim() : 'rejected by Hub' });
      } else if (state === 'registered' || state === 'starting') {
        finish({ kind: 'ready', state });
      } else if (!candidate) {
        finish({ kind: 'ready', state: 'starting' });
      }
    };
    const onError = (error: Error): void => finish({ kind: 'error', error });
    const onExit = (code: number | null): void => finish({ kind: 'exit', code });
    const timer = setTimeout(() => finish({ kind: 'timeout' }), options.readyTimeoutMs);
    if (!candidate) timer.unref();
    child.on('message', onMessage);
    child.on('error', onError);
    child.on('exit', onExit);
  });

  const abort = () => killChildAndCleanEndpoint(child, options.endpoint);
  if (outcome.kind === 'ready' && (!candidate || outcome.state === 'registered')) {
    if (!candidate) disconnectChildQuietly(child);
    if (candidate && child.pid === undefined) await abort();
    if (!candidate) child.unref();
    await logHandle.close().catch(() => undefined);
    if (child.pid === undefined) throw new Error(candidate
      ? 'candidate pid unavailable after reporting ready (internal error)'
      : 'background process pid unavailable after ready report (internal error)');
    if (candidate) child.unref();
    return { child, pid: child.pid, readyState: outcome.state, abort };
  }

  await abort();
  await logHandle.close().catch(() => undefined);
  if (outcome.kind === 'rejected' && !candidate) {
    throw new UsageError(
      `Hub rejected node registration: ${outcome.reason} (check token or re-issue with "helmx nodes issue <nodeId>"; log: ${logFile})`,
      'registration_rejected',
    );
  }
  const failure = () => {
    switch (outcome.kind) {
      case 'ready': return `candidate reported state=starting: upgrade requires state=registered (attemptId ${candidateAttempt})`;
      case 'error': return `${label} failed to start (spawn error): ${outcome.error.message}`;
      case 'exit': return `${label} exited immediately after startup (code=${outcome.code ?? 'null'})`;
      default: return candidate
        ? `candidate did not report registered readiness within ${readyTimeoutMs}ms`
        : `background process did not report ready (helmx-node.ready) within ${readyTimeoutMs}ms`;
    }
  };
  const tail = await readLogTailBounded(logFile, 40);
  throw new Error(`${failure()}${tail !== '' ? `\n--- ${logFile} last 40 lines ---\n${tail}` : ''}`);
}

export function validateUpgradeResult(
  raw: unknown,
): { previousVersion: string; targetVersion: string; upgraded: boolean; pid?: number } {
  const invalid = (reason: string) => new UsageError(`upgrade response ${reason} (refusing to assume success)`, 'invalid_upgrade_result');
  if (!isJsonObject(raw)) {
    throw new UsageError('upgrade response is not a valid object (refusing to assume success; check actual state with helmx-node status)', 'invalid_upgrade_result');
  }
  const { ok, upgraded, previousVersion, targetVersion, pid } = raw;
  if (ok !== true) throw new UsageError(`upgrade response ok is not true (${JSON.stringify(ok ?? '(missing)')}; refusing to assume success)`, 'invalid_upgrade_result');
  if (typeof upgraded !== 'boolean') throw invalid('is missing boolean field upgraded');
  if (typeof previousVersion !== 'string' || !previousVersion) throw invalid('is missing non-empty string previousVersion');
  if (typeof targetVersion !== 'string' || !targetVersion) throw invalid('is missing non-empty string targetVersion');
  if ((upgraded || pid !== undefined) && (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0)) {
    throw invalid('is missing positive integer pid for replacement instance');
  }
  return { previousVersion, targetVersion, upgraded, ...(typeof pid === 'number' ? { pid } : {}) };
}
