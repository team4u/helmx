/**
 * Shared command-layer context and cross-command helpers (`statusDaemon`, `stopDaemon`, `resolveHubUrl`).
 */
import path from 'node:path';
import type { NodeInstallMode } from '@helmx/protocol';
import { isAliveOf, pidPath, readPidRecord, removePidFileIfMatch, UsageError, waitForExit, type NodeCliIo } from '../cli-context.js';
import {
  controlRequest,
  CONTROL_STOP_TIMEOUT_MS,
  CONTROL_TIMEOUT_MS,
  removeStaleControlEndpoint,
  STOP_EXIT_TIMEOUT_MS,
  type DaemonReadyState,
} from '../control.js';
import { readNodeIdentity } from '../daemon/index.js';

export interface ParsedCli {
  command: string;
  positional: string[];
  flags: Map<string, string | boolean>;
  json: boolean;
  help: boolean;
}

export interface CommandContext {
  io: NodeCliIo;
  parsed: ParsedCli;
  dataDir: string;
  emit: (value: unknown) => void;
}

export const flagString = (parsed: ParsedCli, name: string): string | undefined => {
  const value = parsed.flags.get(name);
  return typeof value === 'string' ? value : undefined;
};

export async function resolveHubUrl(io: NodeCliIo, parsed: ParsedCli, requireUrl: boolean): Promise<string> {
  const resolved = flagString(parsed, 'hub') || io.env?.['HELMX_HUB_URL'] || '';
  if (!resolved && requireUrl) throw new UsageError('missing Hub URL: pass positional <hubUrl>, --hub <url>, or HELMX_HUB_URL', 'missing_hub_url');
  return resolved;
}

export async function readNodeIdentityStrict(dataDir: string): Promise<{ nodeId: string; token: string; hubUrl?: string }> {
  const identity = await readNodeIdentity(dataDir);
  if (identity === null) {
    throw new UsageError(
      `node identity not found (${path.join(dataDir, 'node.json')}); bind one first with helmx-node service install --hub <hubUrl> --token <token> (or helmx-node start -d --hub <hubUrl> --token <token>)`,
      'missing_identity',
    );
  }
  return identity;
}

export async function statusDaemon(io: NodeCliIo, dataDir: string): Promise<{
  pid: number | null;
  pidAlive: boolean;
  state?: DaemonReadyState | 'unknown';
  pidStale?: boolean;
  version?: string;
  installMode?: NodeInstallMode;
  detail?: string;
}> {
  const record = await readPidRecord(dataDir);
  if (record === null) return { pid: null, pidAlive: false };
  const response = await controlRequest(record.endpoint, { type: 'status', instanceId: record.instanceId }, CONTROL_TIMEOUT_MS, { pid: record.pid, instanceId: record.instanceId });
  if (response?.ok === true) {
    const installMode: NodeInstallMode | undefined = response.installMode === 'source' || response.installMode === 'release' ? response.installMode : undefined;
    return {
      pid: record.pid,
      pidAlive: true,
      state: response.state === 'registered' ? 'registered' : 'starting',
      version: typeof response.version === 'string' && response.version !== '' ? response.version : undefined,
      ...(installMode !== undefined ? { installMode } : {}),
    };
  }
  if (isAliveOf(io)(record.pid)) {
    return { pid: record.pid, pidAlive: true, state: 'unknown', detail: `control channel unreachable (endpoint ${record.endpoint}): pid is alive but daemon state cannot be verified` };
  }
  return { pid: record.pid, pidAlive: false, pidStale: true, detail: 'stale pid file (process already exited) awaiting cleanup' };
}

export async function stopDaemon(io: NodeCliIo, dataDir: string): Promise<{ outcome: 'stopped' | 'stale'; pid: number }> {
  const isAlive = isAliveOf(io);
  const record = await readPidRecord(dataDir);
  if (record === null) throw new UsageError(`pid file not found (${pidPath(dataDir)}): background daemon is not running`, 'not_running');
  const response = await controlRequest(record.endpoint, { type: 'stop', instanceId: record.instanceId }, CONTROL_STOP_TIMEOUT_MS, { pid: record.pid, instanceId: record.instanceId });
  if (!response?.ok) {
    const reason = response === null
      ? `control channel unreachable (endpoint ${record.endpoint})`
      : `control endpoint rejected stop (${response.error ?? 'unknown'}, endpoint ${record.endpoint})`;
    if (isAlive(record.pid)) {
      throw new Error(`${reason}, and pid ${record.pid} is still alive: refusing to signal an unverified process; pid file preserved (${pidPath(dataDir)}) for diagnostics`);
    }
    if (await removePidFileIfMatch(dataDir, record)) await removeStaleControlEndpoint(record.endpoint);
    return { outcome: 'stale', pid: record.pid };
  }
  if (!(await waitForExit(record.pid, STOP_EXIT_TIMEOUT_MS, isAlive))) {
    throw new Error(`stop was accepted, but pid ${record.pid} did not exit within ${STOP_EXIT_TIMEOUT_MS}ms: preserving pid file (${pidPath(dataDir)}) for diagnostics`);
  }
  if (await removePidFileIfMatch(dataDir, record)) await removeStaleControlEndpoint(record.endpoint);
  return { outcome: 'stopped', pid: record.pid };
}
