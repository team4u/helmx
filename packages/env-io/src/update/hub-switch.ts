/**
 * Shared Hub release-switch and lifecycle primitives (tar-free): `hub.pid`/`launch.json` records,
 * `Helmx Hub: <url>` readiness gating, detached release spawning, verified control-channel shutdown,
 * and atomic commit -> start -> rollback -> blocked transaction.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { atomicWriteJson } from '../atomic-write.js';
import { controlRequest, CONTROL_STOP_TIMEOUT_MS, readHubControlRecord } from '../control.js';
import { killChildProcessTree, killProcessTree } from '../node-shell-config-io.js';
import { isProcessAlive, readLogFrom, readLogTailBounded, readProcessPpid, readProcessStartTime, waitForPidExit } from '../process-utils.js';
import { assertStrictSemver } from './semver.js';
import { clearBlockedRelease, deleteCurrentRelease, readStateJson, requireReleaseEntry, writeBlockedRelease, writeCurrentRelease, type CurrentReleaseRecord } from './state.js';

const LOG_TAIL_LINES = 40;
const EXIT_DETAIL_WAIT_MS = 1_000;
export const HUB_LISTEN_LINE_PATTERN = /^Helmx Hub: (\S+)\s*$/gm;

export const hubPidPath = (root: string): string => path.join(root, 'hub.pid');
export const hubLaunchConfigPath = (root: string): string => path.join(root, 'launch.json');
export const hubLogPath = (root: string): string => path.join(root, 'logs', 'hub.log');
export const hubLifecycleLockPath = (root: string): string => path.join(root, 'lifecycle.lock');

const msgOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function requireString(rec: Record<string, unknown>, key: string): string {
  const value = rec[key];
  if (typeof value !== 'string' || value === '') throw new Error(`expected field "${key}" to be a non-empty string`);
  return value;
}

function requirePort(rec: Record<string, unknown>, key: string): number {
  const value = rec[key];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`expected field "${key}" to be an integer port between 1 and 65535`);
  }
  return value;
}

export interface HubPidRecord {
  pid: number;
  launchId?: string;
  version: string;
  entryPath: string;
  port: number;
  host?: string;
  dataDir?: string;
  startedAt: string;
  startTime?: number;
}

function validateHubPidRecord(raw: unknown): HubPidRecord {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('expected JSON object');
  const rec = raw as Record<string, unknown>;
  const pid = rec['pid'];
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) throw new Error('expected field "pid" to be a positive integer');
  const record: HubPidRecord = {
    pid,
    version: requireString(rec, 'version'),
    entryPath: requireString(rec, 'entryPath'),
    port: requirePort(rec, 'port'),
    startedAt: requireString(rec, 'startedAt'),
  };
  assertStrictSemver(record.version);
  for (const key of ['launchId', 'host', 'dataDir'] as const) {
    if (rec[key] !== undefined) record[key] = requireString(rec, key);
  }
  if (rec['startTime'] !== undefined) {
    const startTime = rec['startTime'];
    if (typeof startTime !== 'number' || !Number.isInteger(startTime) || startTime < 0) {
      throw new Error('expected field "startTime" to be a non-negative integer');
    }
    record.startTime = startTime;
  }
  return record;
}

export const readHubPidRecord = (root: string): Promise<HubPidRecord | null> =>
  readStateJson(hubPidPath(root), validateHubPidRecord, 'hub.pid');

export async function writeHubPidRecord(root: string, record: HubPidRecord): Promise<void> {
  validateHubPidRecord(record);
  await atomicWriteJson(hubPidPath(root), record, { mode: 0o600 });
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

export async function removeHubPidRecordIfMatch(root: string, record: HubPidRecord): Promise<boolean> {
  const current = await readHubPidRecord(root);
  if (current === null || stableStringify(current) !== stableStringify(record)) return false;
  await fsp.rm(hubPidPath(root), { force: true });
  return true;
}

export interface LaunchConfig {
  port?: number;
  host?: string;
  dataDir?: string;
  model?: string;
  webDistDir?: string;
}

export interface EffectiveLaunchConfig {
  port: number;
  host: string;
  dataDir?: string;
  model?: string;
  webDistDir?: string;
}

function validateLaunchConfig(raw: unknown): LaunchConfig {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('expected JSON object');
  const rec = raw as Record<string, unknown>;
  const config: LaunchConfig = {};
  if (rec['port'] !== undefined) config.port = requirePort(rec, 'port');
  for (const key of ['host', 'dataDir', 'model', 'webDistDir'] as const) {
    if (rec[key] !== undefined) config[key] = requireString(rec, key);
  }
  return config;
}

export const readLaunchConfig = (root: string): Promise<LaunchConfig | null> =>
  readStateJson(hubLaunchConfigPath(root), validateLaunchConfig, 'launch.json');

export async function writeLaunchConfig(root: string, config: LaunchConfig): Promise<void> {
  validateLaunchConfig(config);
  await atomicWriteJson(hubLaunchConfigPath(root), config, { mode: 0o600 });
}

function parsePortEnv(value: string | undefined, label: string): number | undefined {
  if (!value) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`${label} must be an integer between 1 and 65535 (got "${value}")`);
  }
  return parsed;
}

export function resolveEffectiveLaunchConfig(input: {
  flags?: LaunchConfig;
  env: NodeJS.ProcessEnv;
  saved?: LaunchConfig | null;
}): EffectiveLaunchConfig {
  const flags = input.flags ?? {};
  const saved = input.saved ?? {};
  const nonEmpty = (v: string | undefined) => (v ? v : undefined);
  const port = flags.port ?? parsePortEnv(input.env.HELMX_PORT, 'HELMX_PORT') ?? saved.port ?? 3202;
  const host = flags.host ?? nonEmpty(input.env.HELMX_HOST) ?? saved.host ?? '127.0.0.1';
  const dataDir = flags.dataDir ?? nonEmpty(input.env.HELMX_DATA_DIR) ?? saved.dataDir;
  const model = flags.model ?? nonEmpty(input.env.HELMX_MODEL) ?? saved.model;
  const webDistRaw = flags.webDistDir ?? nonEmpty(input.env.HELMX_WEB_DIST_DIR) ?? saved.webDistDir;
  const webDistDir = webDistRaw === undefined ? undefined : (webDistRaw === 'false' || webDistRaw === '0' ? 'false' : webDistRaw);
  return {
    port, host,
    ...(dataDir !== undefined ? { dataDir } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(webDistDir !== undefined ? { webDistDir } : {}),
  };
}

export function persistableLaunchConfig(config: EffectiveLaunchConfig): LaunchConfig {
  return {
    port: config.port,
    host: config.host,
    ...(config.dataDir !== undefined ? { dataDir: config.dataDir } : {}),
    ...(config.model !== undefined ? { model: config.model } : {}),
    ...(config.webDistDir !== undefined ? { webDistDir: config.webDistDir } : {}),
  };
}

export function assertListenUrlMatches(listenUrl: string, expected: Pick<EffectiveLaunchConfig, 'host' | 'port'>): void {
  let parsed: URL;
  try { parsed = new URL(listenUrl); } catch { throw new Error(`startup listen line URL is not parseable: "${listenUrl}"`); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error(`startup listen line URL is not http(s): "${listenUrl}"`);
  const expectedHost = expected.host === '0.0.0.0' || expected.host === '::' ? '127.0.0.1' : expected.host;
  const stripBrackets = (h: string) => h.replace(/^\[|\]$/g, '');
  if (parsed.port !== String(expected.port) || stripBrackets(parsed.hostname) !== stripBrackets(expectedHost)) {
    throw new Error(`startup listen line reports ${listenUrl} but the launch configuration expects http://${expectedHost}:${expected.port}`);
  }
}

export async function waitForHubListenLine(
  logFile: string,
  startOffset: number,
  pid: number,
  isAlive: (pid: number) => boolean,
  options: { timeoutMs: number; pollMs: number; expectedPort: number; exitDetail?: () => string | null; exitDetailWaitMs?: number },
): Promise<string> {
  const deadline = Date.now() + options.timeoutMs;
  let offset = startOffset;
  let scanned = '';
  for (;;) {
    if (!isAlive(pid)) {
      let detail = options.exitDetail?.() ?? null;
      if (options.exitDetail && detail === null) {
        const waitDeadline = Date.now() + (options.exitDetailWaitMs ?? EXIT_DETAIL_WAIT_MS);
        while (detail === null && Date.now() < waitDeadline) {
          await new Promise((r) => setTimeout(r, options.pollMs));
          detail = options.exitDetail();
        }
      }
      const tail = await readLogTailBounded(logFile, LOG_TAIL_LINES);
      throw new Error(
        `hub process exited before reporting readiness${detail !== null ? ` ${detail}` : ''} (no "Helmx Hub: " listen line)${tail !== '' ? `\n--- ${logFile} last ${LOG_TAIL_LINES} lines ---\n${tail}` : ''}`,
      );
    }
    const chunk = await readLogFrom(logFile, offset);
    offset = chunk.offset;
    if (chunk.text !== '') {
      scanned += chunk.text;
      if (scanned.length > 200_000) scanned = scanned.slice(-100_000);
      for (const match of scanned.matchAll(HUB_LISTEN_LINE_PATTERN)) {
        const candidateUrl = match[1]!;
        const parsed = /^https?:\/\/\[?([^\]]+)\]?:([0-9]+)$/.exec(candidateUrl);
        if (parsed !== null && Number(parsed[2]) === options.expectedPort) return candidateUrl;
      }
    }
    if (Date.now() >= deadline) {
      const tail = await readLogTailBounded(logFile, LOG_TAIL_LINES);
      throw new Error(
        `hub readiness timed out after ${options.timeoutMs}ms: no "Helmx Hub: " listen line in ${logFile}${tail !== '' ? `\n--- last ${LOG_TAIL_LINES} lines ---\n${tail}` : ''}`,
      );
    }
    await new Promise((r) => setTimeout(r, options.pollMs));
  }
}

export interface SpawnDetachedHubOptions {
  root: string;
  entryPath: string;
  config: EffectiveLaunchConfig;
  env: NodeJS.ProcessEnv;
  launchId?: string;
  timeoutMs?: number;
  pollMs?: number;
  isAlive?: (pid: number) => boolean;
  onSpawn?: (child: ChildProcess) => void;
}

export interface SpawnedDetachedHub {
  pid: number;
  /** Handle of the spawned (unref'd) process — the exact identity for kill/exit confirmation, unlike the reusable pid. */
  child: ChildProcess;
  launchId: string;
  listenUrl: string;
  logPath: string;
  logStartOffset: number;
  startTime: number | null;
}

export async function spawnDetachedHubRelease(options: SpawnDetachedHubOptions): Promise<SpawnedDetachedHub> {
  const logFile = hubLogPath(options.root);
  const isAlive = options.isAlive ?? isProcessAlive;
  const launchId = options.launchId || randomUUID();
  await fsp.mkdir(path.dirname(logFile), { recursive: true });
  const logHandle = await fsp.open(logFile, 'a');
  const startOffset = (await logHandle.stat()).size;

  const childEnv: NodeJS.ProcessEnv = { ...options.env };
  for (const key of Object.keys(childEnv)) if (key.startsWith('HELMX_HANDOFF_')) delete childEnv[key];
  Object.assign(childEnv, {
    HELMX_PORT: String(options.config.port),
    HELMX_HOST: options.config.host,
    HELMX_HUB_ACTIVITY_LAUNCH_ID: launchId,
    HELMX_HUB_INSTALL_ROOT: options.root,
    ...(options.config.dataDir !== undefined ? { HELMX_DATA_DIR: options.config.dataDir } : {}),
    ...(options.config.model !== undefined ? { HELMX_MODEL: options.config.model } : {}),
    ...(options.config.webDistDir !== undefined ? { HELMX_WEB_DIST_DIR: options.config.webDistDir } : {}),
  });

  let child: ChildProcess;
  try {
    child = spawn(process.execPath, [options.entryPath, 'start'], {
      detached: true, stdio: ['ignore', logHandle.fd, logHandle.fd], env: childEnv,
    });
  } catch (error) {
    await logHandle.close().catch(() => undefined);
    throw new Error(`failed to spawn hub process: ${msgOf(error)}`);
  }
  if (child.pid === undefined) {
    await logHandle.close().catch(() => undefined);
    throw new Error('hub process pid unavailable after spawn (internal error)');
  }
  const pid = child.pid;
  let exitDetail: string | null = null;
  child.once('exit', (code, signal) => { exitDetail = `(code=${code ?? 'null'} signal=${signal ?? 'null'})`; });
  child.unref();
  options.onSpawn?.(child);
  const startTime = await readProcessStartTime(pid);
  await logHandle.close().catch(() => undefined);

  try {
    const listenUrl = await waitForHubListenLine(logFile, startOffset, pid, isAlive, {
      timeoutMs: options.timeoutMs ?? 60_000, pollMs: options.pollMs ?? 500, expectedPort: options.config.port, exitDetail: () => exitDetail,
    });
    assertListenUrlMatches(listenUrl, options.config);
    return { pid, child, launchId, listenUrl, logPath: logFile, logStartOffset: startOffset, startTime };
  } catch (error) {
    const exited = await killChildProcessTree(child, 5_000);
    const reason = msgOf(error) + (exited ? '' : `; spawned hub pid ${pid} is still alive 5000ms after its kill was issued (it may still hold port ${options.config.port})`);
    const tail = await readLogTailBounded(logFile, LOG_TAIL_LINES);
    throw new Error(`hub failed to become ready: ${reason}${tail !== '' && !reason.includes('---') ? `\n--- ${logFile} last ${LOG_TAIL_LINES} lines ---\n${tail}` : ''}`);
  }
}

export interface StopHubViaControlOptions {
  dataDir: string;
  pid?: number;
  expectedStartTime?: number;
  expectedControl?: { endpoint: string; instanceId: string };
  stopTimeoutMs?: number;
  escalationWaitMs?: number;
  escalateOnTimeout?: boolean;
  isAlive?: (pid: number) => boolean;
  readStartTime?: (pid: number) => Promise<number | null>;
  readParentPid?: (pid: number) => Promise<number | null>;
  killTree?: (pid: number) => void;
}

export type StopHubViaControlOutcome =
  | { stopped: true; pid: number; escalated: boolean }
  | { stopped: false; reason: 'no_control_record' | 'control_rejected'; detail: string };

const unverifiableIdentityError = (message: string): Error => Object.assign(new Error(message), { code: 'hub_identity_unverifiable' });

export async function stopHubViaControlChannel(options: StopHubViaControlOptions): Promise<StopHubViaControlOutcome> {
  if (!options.dataDir) return { stopped: false, reason: 'no_control_record', detail: 'no data directory provided' };
  const control = await readHubControlRecord(options.dataDir);
  if (control === null) return { stopped: false, reason: 'no_control_record', detail: `no hub control record in data directory "${options.dataDir}"` };
  if (options.expectedControl && (control.instanceId !== options.expectedControl.instanceId || control.endpoint !== options.expectedControl.endpoint)) {
    return { stopped: false, reason: 'no_control_record', detail: `hub control record in "${options.dataDir}" does not match the expected instance` };
  }
  const readStartTime = options.readStartTime ?? readProcessStartTime;
  const readParentPid = options.readParentPid ?? readProcessPpid;
  const killTree = options.killTree ?? killProcessTree;
  const targetPid = options.pid ?? control.pid;

  if (options.pid !== undefined) {
    if (options.pid !== control.pid) {
      const controlPpid = await readParentPid(control.pid);
      if (controlPpid !== options.pid) {
        return {
          stopped: false,
          reason: 'control_rejected',
          detail: `hub control record pid ${control.pid} (ppid ${controlPpid ?? 'unavailable'}) does not match expected pid ${options.pid} or act as its direct child`,
        };
      }
    }
    if (options.expectedStartTime !== undefined) {
      const currentStartTime = await readStartTime(targetPid);
      if (currentStartTime === null || currentStartTime !== options.expectedStartTime) {
        return {
          stopped: false,
          reason: 'control_rejected',
          detail: `recorded hub pid ${targetPid} fails process start-time proof (expected ${options.expectedStartTime}, got ${currentStartTime ?? 'unavailable'})`,
        };
      }
    }
  }

  const stopTimeoutMs = options.stopTimeoutMs ?? CONTROL_STOP_TIMEOUT_MS;
  const reply = await controlRequest(
    control.endpoint,
    { type: 'stop', instanceId: control.instanceId },
    Math.max(stopTimeoutMs, CONTROL_STOP_TIMEOUT_MS),
    { pid: control.pid, instanceId: control.instanceId },
  );
  if (reply === null || reply.ok !== true) {
    return { stopped: false, reason: 'control_rejected', detail: reply === null ? 'no reply' : `error: ${reply.error ?? 'unknown'}` };
  }
  const isAlive = options.isAlive ?? isProcessAlive;
  let escalated = false;
  if (!(await waitForPidExit(targetPid, stopTimeoutMs, isAlive))) {
    if (options.escalateOnTimeout !== true) throw new Error(`hub pid ${targetPid} accepted the stop but did not exit within ${stopTimeoutMs}ms`);
    if (options.expectedStartTime === undefined) {
      throw unverifiableIdentityError(
        `hub pid ${targetPid} accepted the control-channel stop but did not exit within ${stopTimeoutMs}ms, and carries no /proc start-time proof to verify identity before force-killing (refusing to signal potentially reused pid)`,
      );
    }
    const verifiedStartTime = await readStartTime(targetPid);
    if (verifiedStartTime === null) {
      if (!isAlive(targetPid)) return { stopped: true, pid: targetPid, escalated: false };
      throw unverifiableIdentityError(
        `hub pid ${targetPid} accepted the control-channel stop but did not exit within ${stopTimeoutMs}ms, and /proc start-time proof is unavailable to verify identity before force-killing (refusing to signal potentially reused pid)`,
      );
    }
    if (verifiedStartTime !== options.expectedStartTime) {
      throw unverifiableIdentityError(
        `hub pid ${targetPid} accepted the control-channel stop but did not exit within ${stopTimeoutMs}ms, and its current start time (${verifiedStartTime}) no longer matches the recorded start time (${options.expectedStartTime}): pid was likely reused; refusing to signal it`,
      );
    }
    killTree(targetPid);
    const escalationWaitMs = options.escalationWaitMs ?? 10_000;
    if (!(await waitForPidExit(targetPid, escalationWaitMs, isAlive))) {
      throw new Error(`hub pid ${targetPid} accepted the control-channel stop but did not exit within ${stopTimeoutMs}ms graceful budget plus ${escalationWaitMs}ms after escalation`);
    }
    escalated = true;
  }
  return { stopped: true, pid: targetPid, escalated };
}

export interface CommitHubSwitchOptions<TStarted> {
  root: string;
  targetVersion: string;
  targetEntryPath: string;
  previousRecord: CurrentReleaseRecord | null;
  shouldStart: boolean;
  restartPreviousOnRollback: boolean;
  startRelease: (release: { version: string; entryPath: string; record: CurrentReleaseRecord; phase: 'target' | 'rollback' }) => Promise<TStarted>;
  onStartError?: (error: unknown) => Promise<'rollback' | 'keep_committed' | Error> | 'rollback' | 'keep_committed' | Error;
  formatRestored?: (started: TStarted, previous: CurrentReleaseRecord) => string;
  blockedReasonPrefix?: string;
  logPathHint?: string;
  onLog?: (message: string) => void;
}

export async function commitAndSwitchHubRelease<TStarted>(
  options: CommitHubSwitchOptions<TStarted>,
): Promise<{ started: TStarted | undefined }> {
  const { root, targetVersion, targetEntryPath, previousRecord } = options;
  const nextRecord: CurrentReleaseRecord = { version: targetVersion, updatedAt: new Date().toISOString(), entries: { entryPath: targetEntryPath } };
  await writeCurrentRelease(root, nextRecord);
  options.onLog?.(`committed current.json -> ${targetVersion}`);
  if (!options.shouldStart) {
    await clearBlockedRelease(root);
    return { started: undefined };
  }

  let started: TStarted;
  try {
    started = await options.startRelease({ version: targetVersion, entryPath: targetEntryPath, record: nextRecord, phase: 'target' });
  } catch (startError) {
    if (options.onStartError !== undefined) {
      const action = await options.onStartError(startError);
      if (action !== 'rollback') {
        try { await clearBlockedRelease(root); } catch (e) { options.onLog?.(`warning: failed to clear update-blocked.json after keeping ${targetVersion}: ${msgOf(e)}`); }
        throw action === 'keep_committed' ? startError : action;
      }
    }
    const reason = msgOf(startError);
    options.onLog?.(`target ${targetVersion} failed to become ready: ${reason}`);
    const rollbackNotes: string[] = [`candidate ${targetVersion} failed to become ready: ${reason}`];
    if (previousRecord !== null) await writeCurrentRelease(root, previousRecord);
    else await deleteCurrentRelease(root);

    if (options.restartPreviousOnRollback && previousRecord !== null) {
      try {
        const restored = await options.startRelease({
          version: previousRecord.version, entryPath: requireReleaseEntry(previousRecord, 'entryPath'), record: previousRecord, phase: 'rollback',
        });
        const note = options.formatRestored ? options.formatRestored(restored, previousRecord) : `rolled back to ${previousRecord.version}`;
        rollbackNotes.push(note);
        options.onLog?.(note);
      } catch (rollbackError) {
        const note = `ROLLBACK INCOMPLETE: previous release ${previousRecord.version} failed to restart: ${msgOf(rollbackError)} (current.json restored to ${previousRecord.version}; start it manually after investigating ${options.logPathHint ?? hubLogPath(root)})`;
        rollbackNotes.push(note);
        options.onLog?.(note);
      }
    }
    await writeBlockedRelease(root, {
      version: targetVersion, reason: `${options.blockedReasonPrefix ?? 'candidate readiness failed'}: ${reason.slice(0, 500)}`, at: new Date().toISOString(),
    });
    throw new Error(rollbackNotes.join('\n'));
  }

  try { await clearBlockedRelease(root); } catch (e) { options.onLog?.(`warning: hub ${targetVersion} started, but failed to clear update-blocked.json: ${msgOf(e)}`); }
  return { started };
}
