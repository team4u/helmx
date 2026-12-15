/**
 * Shared CLI primitives: I/O injection (`NodeCliIo`), `UsageError`, and PID/log file helpers.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { NodeInstallMode } from '@helmx/protocol';
import { atomicWriteJson, isProcessAlive, waitForPidExit, type OsServiceProfile, type ServiceExec, type ServiceSpec } from '@helmx/env-io';

export interface NodeCliIo {
  env?: NodeJS.ProcessEnv;
  out: (text: string) => void;
  err: (text: string) => void;
  spawnDaemon?: (options: {
    nodePath: string;
    args: readonly string[];
    execArgv: readonly string[];
    dataDir: string;
    env: NodeJS.ProcessEnv;
    instanceId: string;
    endpoint: string;
    readyTimeoutMs?: number;
  }) => Promise<{ pid: number; readyState: import('./control.js').DaemonReadyState; logPath: string }>;
  isAlive?: (pid: number) => boolean;
  readyTimeoutMs?: number;
  launcherPollMs?: number;
  serviceEntry?: string;
  serviceOptions?: Partial<import('./daemon/service.js').NodeServiceSpecOptions>;
  probeRegistration?: (input: { hubUrl: string; token: string; nodeId: string; dataDir: string }) => Promise<{ registered: boolean; rejectReason?: string }>;
  probeTimeoutMs?: number;
  installMode?: NodeInstallMode;
  launcherEntry?: string;
  launcherVersion?: string;
  verifyServiceStarted?: (context: {
    exec: ServiceExec;
    desc: ServiceSpec;
    profile: OsServiceProfile;
    started: boolean;
    previousInstanceId?: string;
  }) => Promise<{ pid?: number; state?: import('./control.js').DaemonReadyState } | void>;
}

export class UsageError extends Error {
  constructor(message: string, readonly code = 'usage_error') {
    super(message);
  }
}

export const pidPath = (dataDir: string): string => path.join(dataDir, 'node.pid');
export const startLockPath = (dataDir: string): string => path.join(dataDir, 'node.start.lock');
export const logPathOf = (dataDir: string): string => path.join(dataDir, 'node.log');
export const isAliveOf = (io: NodeCliIo): ((pid: number) => boolean) => io.isAlive ?? isProcessAlive;

export interface PidRecord {
  pid: number;
  instanceId: string;
  endpoint: string;
}

export async function readPidRecord(dataDir: string): Promise<PidRecord | null> {
  const file = pidPath(dataDir);
  let raw: string;
  try {
    raw = await fsp.readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`failed to read pid file (${file}): ${error instanceof Error ? error.message : String(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`pid file is corrupt (${file}): ${error instanceof Error ? error.message : String(error)}; confirm no stray process remains before removing it`);
  }
  const r = parsed as Partial<PidRecord>;
  if (typeof r.pid !== 'number' || !Number.isInteger(r.pid) || r.pid <= 0 || typeof r.instanceId !== 'string' || !r.instanceId || typeof r.endpoint !== 'string' || !r.endpoint) {
    throw new Error(`pid file has invalid contents (${file}): expected { pid, instanceId, endpoint }; confirm no stray process remains before removing it`);
  }
  return { pid: r.pid, instanceId: r.instanceId, endpoint: r.endpoint };
}

export async function writePidRecord(dataDir: string, record: PidRecord): Promise<void> {
  const target = pidPath(dataDir);
  try {
    await atomicWriteJson(target, record, { mode: 0o600 });
  } catch (error) {
    throw new Error(`failed to write pid file (${target}): ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function removePidFile(dataDir: string): Promise<void> {
  try {
    await fsp.rm(pidPath(dataDir), { force: true });
  } catch (error) {
    throw new Error(`failed to remove pid file (${pidPath(dataDir)}): ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function removePidFileIfMatch(dataDir: string, expected: PidRecord | undefined | null): Promise<boolean> {
  if (!expected) return false;
  const current = await readPidRecord(dataDir).catch(() => null);
  if (!current || current.pid !== expected.pid || current.instanceId !== expected.instanceId) return false;
  await removePidFile(dataDir);
  return true;
}

export const waitForExit = (pid: number, timeoutMs: number, isAlive: (pid: number) => boolean): Promise<boolean> =>
  waitForPidExit(pid, timeoutMs, isAlive);
