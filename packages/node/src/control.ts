/**
 * Node-daemon control channel surface, shared detached child spawn + stdio-IPC readiness helper,
 * and strict validation for control-channel upgrade results.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fsp from 'node:fs/promises';
import {
  CONTROL_STOP_TIMEOUT_MS, CONTROL_TIMEOUT_MS, CONTROL_UPGRADE_TIMEOUT_MS,
  controlRequest, readLogTailBounded, removeStaleControlEndpoint, type ControlRequest,
} from '@helmx/env-io';
import { UsageError, type PidRecord } from './cli-context.js';

const requestTimeout = {
  status: CONTROL_TIMEOUT_MS,
  stop: CONTROL_STOP_TIMEOUT_MS,
  upgrade: CONTROL_UPGRADE_TIMEOUT_MS,
};

/** Bind both the request and successful acknowledgement to the tracked daemon. */
export function requestTrackedDaemon(record: PidRecord, type: ControlRequest['type'], input?: unknown) {
  return controlRequest(record.endpoint, { type, instanceId: record.instanceId, input }, requestTimeout[type], record);
}

export type DaemonReadyState = 'registered' | 'starting';
export const READY_TIMEOUT_MS = 45_000;
export const UPGRADE_EXIT_DELAY_MS = 100;
export const NODE_CONTROL_PRODUCT = 'helmx-node';

export const disconnectChildQuietly = (child: ChildProcess): void => {
  try { if (child.connected) child.disconnect(); } catch { /* already disconnected */ }
};

/** Force-kill a spawned child, wait briefly for exit so any in-flight `bind()` settles, and clean up its socket. */
export async function killChildAndCleanEndpoint(child: ChildProcess, endpoint: string, timeoutMs = 2_000): Promise<void> {
  try { child.kill('SIGKILL'); } catch { /* already exited */ }
  disconnectChildQuietly(child);
  if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
    await new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        child.off('exit', done);
        child.off('error', done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      timer.unref?.();
      child.once('exit', done);
      child.once('error', done);
    });
  }
  child.unref();
  await removeStaleControlEndpoint(endpoint);
}

/** Open daemon log for append, rejecting directories explicitly (Windows `open` allows dirs). */
export async function openDaemonLog(logFile: string, label = 'log file'): Promise<fsp.FileHandle> {
  let handle: fsp.FileHandle | undefined;
  try {
    handle = await fsp.open(logFile, 'a');
    if ((await handle.stat()).isDirectory()) {
      throw Object.assign(new Error(`EISDIR: illegal operation on a directory, open '${logFile}'`), { code: 'EISDIR' });
    }
    return handle;
  } catch (error) {
    await handle?.close().catch(() => undefined);
    throw new Error(`failed to open ${label} (${logFile}): ${error instanceof Error ? error.message : String(error)}`);
  }
}

export type ReadyRaceOutcome =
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
  logLabel?: string;
  spawnLabel: string;
  env: NodeJS.ProcessEnv;
  instanceId: string;
  readyTimeoutMs: number;
  requirePidMatch?: boolean;
  unrefTimer?: boolean;
}): Promise<{ child: ChildProcess; logHandle: fsp.FileHandle; outcome: ReadyRaceOutcome }> {
  await fsp.mkdir(options.dataDir, { recursive: true });
  const logHandle = await openDaemonLog(options.logFile, options.logLabel);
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
    throw new Error(`failed to spawn ${options.spawnLabel}: ${error instanceof Error ? error.message : String(error)}`);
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
      if (typeof message !== 'object' || message === null || Array.isArray(message)) return;
      const rec = message as Record<string, unknown>;
      if (rec['type'] !== 'helmx-node.ready' || rec['instanceId'] !== options.instanceId) return;
      if (options.requirePidMatch && rec['pid'] !== child.pid) return;
      if (rec['state'] === 'rejected') {
        const reason = typeof rec['reason'] === 'string' && rec['reason'].trim() !== '' ? rec['reason'].trim() : 'rejected by Hub';
        finish({ kind: 'rejected', reason });
      } else if (rec['state'] === 'registered' || rec['state'] === 'starting') {
        finish({ kind: 'ready', state: rec['state'] });
      } else if (!options.requirePidMatch) {
        finish({ kind: 'ready', state: 'starting' });
      }
    };
    const onError = (error: Error): void => finish({ kind: 'error', error });
    const onExit = (code: number | null): void => finish({ kind: 'exit', code });
    const timer = setTimeout(() => finish({ kind: 'timeout' }), options.readyTimeoutMs);
    if (options.unrefTimer) timer.unref?.();
    child.on('message', onMessage);
    child.on('error', onError);
    child.on('exit', onExit);
  });

  return { child, logHandle, outcome };
}

export async function formatFailureWithLogTail(reason: string, logPath: string): Promise<string> {
  const tail = await readLogTailBounded(logPath, 40);
  return `${reason}${tail !== '' ? `\n--- ${logPath} last 40 lines ---\n${tail}` : ''}`;
}

export function validateUpgradeResult(
  raw: unknown,
): { previousVersion: string; targetVersion: string; upgraded: boolean; pid?: number } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new UsageError('upgrade response is not a valid object (refusing to assume success; check actual state with helmx-node status)', 'invalid_upgrade_result');
  }
  const r = raw as Record<string, unknown>;
  if (r['ok'] !== true) {
    throw new UsageError(`upgrade response ok is not true (${JSON.stringify(r['ok'] ?? '(missing)')}; refusing to assume success)`, 'invalid_upgrade_result');
  }
  if (typeof r['upgraded'] !== 'boolean') {
    throw new UsageError('upgrade response is missing boolean field upgraded (refusing to assume success)', 'invalid_upgrade_result');
  }
  for (const key of ['previousVersion', 'targetVersion'] as const) {
    if (typeof r[key] !== 'string' || (r[key] as string) === '') {
      throw new UsageError(`upgrade response is missing non-empty string ${key} (refusing to assume success)`, 'invalid_upgrade_result');
    }
  }
  const pid = r['pid'];
  if ((r['upgraded'] || pid !== undefined) && (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0)) {
    throw new UsageError('upgrade response is missing positive integer pid for replacement instance (refusing to assume success)', 'invalid_upgrade_result');
  }
  return {
    previousVersion: r['previousVersion'] as string,
    targetVersion: r['targetVersion'] as string,
    upgraded: r['upgraded'] as boolean,
    ...(typeof pid === 'number' ? { pid } : {}),
  };
}
