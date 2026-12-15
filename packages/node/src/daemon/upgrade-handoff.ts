/**
 * `helmx-node` upgrade handoff over native Node stdio IPC (inside the old daemon):
 * 1) Spawns candidate via shared `spawnDetachedAndAwaitReady` requiring `state: 'registered'`;
 * 2) `commit()` writes `node.pid`, sends `helmx-node.activate`, awaits local `helmx-node.activated`;
 * 3) Unconfirmed post-write failures throw `UpgradeCommitUnconfirmedError` without killing or rolling back.
 */
import { randomBytes } from 'node:crypto';
import process from 'node:process';
import { readLogTailBounded, requireReleaseEntry } from '@helmx/env-io';
import {
  disconnectChildQuietly,
  formatFailureWithLogTail,
  killChildAndCleanEndpoint,
  NODE_CONTROL_PRODUCT,
  spawnDetachedAndAwaitReady,
} from '../control.js';
import { UpgradeCommitUnconfirmedError, type PreparedNodeReplacement, type StagedNodeRelease } from './upgrader.js';

export { readLogTailBounded };

export const CANDIDATE_READY_TIMEOUT_MS = 150_000;
export const ACTIVATE_ACK_TIMEOUT_MS = 30_000;
export const CANDIDATE_ACTIVATE_WAIT_MS = 10 * 60_000;

export interface UpgradeHandoffContext {
  attemptId: string;
  previousVersion: string;
  targetVersion: string;
}

export interface HandoffPidRecord {
  pid: number;
  instanceId: string;
  endpoint: string;
}

export interface PrepareNodeReplacementOptions {
  dataDir: string;
  hubUrl: string;
  logPath: string;
  controlEndpoint(dataDir: string, instanceId: string, product: string): string;
  readPidRecord(): Promise<HandoffPidRecord | null>;
  writePidRecord(record: HandoffPidRecord): Promise<void>;
  removePidFile(): Promise<void>;
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  readyTimeoutMs?: number;
  activateAckTimeoutMs?: number;
}

export interface ActivateMessage {
  type: 'helmx-node.activate';
  attemptId: string;
  version: string;
  previousVersion: string;
  pid: number;
}

export interface CandidateUpgradeHandoff {
  attemptId: string;
  previousVersion?: string;
  targetVersion?: string;
}

export function parseUpgradeHandoffEnv(env: NodeJS.ProcessEnv | undefined): CandidateUpgradeHandoff | undefined {
  const attemptId = env?.['HELMX_NODE_UPGRADE_ATTEMPT'];
  if (!attemptId) return undefined;
  const previousVersion = env?.['HELMX_NODE_UPGRADE_PREVIOUS_VERSION'];
  const targetVersion = env?.['HELMX_NODE_UPGRADE_TARGET_VERSION'];
  return { attemptId, ...(previousVersion ? { previousVersion } : {}), ...(targetVersion ? { targetVersion } : {}) };
}

export function parseActivateMessage(message: unknown): ActivateMessage | undefined {
  if (typeof message !== 'object' || message === null) return undefined;
  const r = message as Record<string, unknown>;
  if (r['type'] !== 'helmx-node.activate') return undefined;
  const { attemptId, version, previousVersion, pid } = r;
  if (typeof attemptId !== 'string' || !attemptId || typeof version !== 'string' || !version || typeof previousVersion !== 'string' || !previousVersion) return undefined;
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return undefined;
  return { type: 'helmx-node.activate', attemptId, version, previousVersion, pid };
}

export async function prepareNodeReplacement(
  release: StagedNodeRelease,
  context: UpgradeHandoffContext,
  options: PrepareNodeReplacementOptions,
): Promise<PreparedNodeReplacement> {
  if (options.hubUrl === '') throw new Error('upgrade handoff requires a Hub URL so the candidate daemon can register');
  const readyTimeoutMs = options.readyTimeoutMs ?? CANDIDATE_READY_TIMEOUT_MS;
  const activateAckTimeoutMs = options.activateAckTimeoutMs ?? ACTIVATE_ACK_TIMEOUT_MS;
  const instanceId = randomBytes(16).toString('hex');
  const endpoint = options.controlEndpoint(options.dataDir, instanceId, NODE_CONTROL_PRODUCT);

  const childEnv: NodeJS.ProcessEnv = { ...(options.env ?? process.env) };
  for (const k of ['HELMX_NODE_INSTANCE_ID', 'HELMX_NODE_CONTROL_ENDPOINT', 'HELMX_NODE_PENDING_ACTIVATION', 'HELMX_VERSION_OVERRIDE', 'NODE_OPTIONS']) {
    delete childEnv[k];
  }
  Object.assign(childEnv, {
    HELMX_NODE_UPGRADE_ATTEMPT: context.attemptId,
    HELMX_NODE_UPGRADE_PREVIOUS_VERSION: context.previousVersion,
    HELMX_NODE_UPGRADE_TARGET_VERSION: context.targetVersion,
    HELMX_NODE_PENDING_ACTIVATION: '1',
    HELMX_NODE_INSTANCE_ID: instanceId,
    HELMX_NODE_CONTROL_ENDPOINT: endpoint,
  });

  const entryPath = requireReleaseEntry(release, 'entryPath', 'staged release');
  const { child, logHandle, outcome } = await spawnDetachedAndAwaitReady({
    execPath: options.execPath ?? process.execPath,
    args: [entryPath, 'start', '--data-dir', options.dataDir, '--hub', options.hubUrl],
    dataDir: options.dataDir,
    logFile: options.logPath,
    logLabel: 'candidate log file',
    spawnLabel: 'candidate daemon',
    env: childEnv,
    instanceId,
    readyTimeoutMs,
    requirePidMatch: true,
  });

  const killChild = (): Promise<void> => killChildAndCleanEndpoint(child, endpoint);

  if (outcome.kind !== 'ready' || outcome.state !== 'registered') {
    await killChild();
    await logHandle.close().catch(() => undefined);
    const reason =
      outcome.kind === 'ready'
        ? `candidate reported state=starting: upgrade requires state=registered (attemptId ${context.attemptId})`
        : outcome.kind === 'error'
          ? `candidate daemon failed to start (spawn error): ${outcome.error.message}`
          : outcome.kind === 'exit'
            ? `candidate daemon exited immediately after startup (code=${outcome.code ?? 'null'})`
            : `candidate did not report registered readiness within ${readyTimeoutMs}ms`;
    throw new Error(await formatFailureWithLogTail(reason, options.logPath));
  }
  if (child.pid === undefined) {
    await killChild();
    await logHandle.close().catch(() => undefined);
    throw new Error('candidate pid unavailable after reporting ready (internal error)');
  }
  const candidatePid = child.pid;
  await logHandle.close().catch(() => undefined);
  child.unref();

  type Phase = 'ready' | 'activating' | 'activated' | 'rejected' | 'unsent' | 'lost' | 'dead';
  type AckOutcome = 'activated' | 'rejected' | 'unsent' | 'lost' | 'dead' | 'timeout';
  let phase: Phase = 'ready';
  let activateSent = false;
  let activateWritten: boolean | undefined;
  let exitWhileWritePending = false;
  let pidWritten = false;
  let oldRecord: HandoffPidRecord | null = null;
  let rejectReason = '';
  let unsentReason = '';
  let settleAck: ((outcome: AckOutcome) => void) | undefined;

  const finishAck = (ack: AckOutcome): void => {
    if (phase !== 'activating') return;
    phase = ack === 'timeout' ? 'lost' : ack;
    settleAck?.(ack);
    settleAck = undefined;
  };
  child.on('message', (message: unknown) => {
    if (typeof message !== 'object' || message === null || Array.isArray(message)) return;
    const r = message as Record<string, unknown>;
    if (r['attemptId'] !== context.attemptId) return;
    if (r['type'] === 'helmx-node.activated') finishAck('activated');
    else if (r['type'] === 'helmx-node.activate-rejected') {
      rejectReason = typeof r['reason'] === 'string' ? r['reason'] : 'unknown';
      finishAck('rejected');
    }
  });
  child.once('exit', () => {
    if (phase === 'activating') {
      if (activateWritten === true) finishAck('dead');
      else exitWhileWritePending = true;
    } else if (phase === 'ready') phase = 'dead';
  });

  const commit = async (): Promise<void> => {
    if (phase === 'activated') return;
    if (phase !== 'ready') {
      throw new Error(`candidate is not ready to commit (${phase}${phase === 'dead' ? ': candidate exited or IPC disconnected' : ''}); activate not sent`);
    }
    if (!child.connected) {
      phase = 'dead';
      throw new Error('candidate IPC channel disconnected before activate was sent; rolling back safely');
    }
    oldRecord = await options.readPidRecord();
    await options.writePidRecord({ pid: candidatePid, instanceId, endpoint });
    pidWritten = true;
    phase = 'activating';

    const activate: ActivateMessage = {
      type: 'helmx-node.activate',
      attemptId: context.attemptId,
      version: context.targetVersion,
      previousVersion: context.previousVersion,
      pid: candidatePid,
    };
    const ack = await new Promise<AckOutcome>((resolve) => {
      const timer = setTimeout(() => finishAck('timeout'), activateAckTimeoutMs);
      settleAck = (v) => { clearTimeout(timer); resolve(v); };
      activateSent = true;
      try {
        child.send(activate, (error) => {
          if (error) { unsentReason = error.message; finishAck('unsent'); return; }
          activateWritten = true;
          if (exitWhileWritePending) finishAck('dead');
        });
      } catch (error) {
        unsentReason = error instanceof Error ? error.message : String(error);
        finishAck('unsent');
      }
    });
    if (ack === 'activated') { disconnectChildQuietly(child); child.unref(); return; }
    if (ack === 'rejected') throw new Error(`candidate rejected activation: ${rejectReason} (uncommitted; rolling back safely)`);
    if (ack === 'unsent') throw new Error(`failed to write activate message to candidate IPC (${unsentReason}; guaranteed undelivered); rolling back safely`);
    if (ack === 'dead') throw new UpgradeCommitUnconfirmedError('candidate exited before confirming activation (activate was written and may have committed locally); refusing rollback');
    if (ack === 'timeout') throw new UpgradeCommitUnconfirmedError(`timed out waiting for activated confirmation (${activateAckTimeoutMs}ms; activate was written); refusing rollback`);
    throw new UpgradeCommitUnconfirmedError('activate was written, but local IPC confirmation was lost (channel disconnected); refusing rollback');
  };

  const abort = async (): Promise<void> => {
    if (phase === 'activated') throw new Error('candidate already activated: refusing abort (must not roll back committed replacement)');
    if (activateSent && activateWritten !== false && phase !== 'rejected') {
      throw new Error('activate was sent without an explicit rejection: refusing abort (must not kill candidate or roll back pid)');
    }
    await killChild();
    if (pidWritten) {
      const current = await options.readPidRecord().catch(() => null);
      if (current !== null && current.instanceId === instanceId) {
        if (oldRecord !== null) await options.writePidRecord(oldRecord);
        else await options.removePidFile();
      }
    }
  };

  return { pid: candidatePid, commit, abort };
}
