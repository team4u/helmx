/**
 * `helmx-node` upgrade handoff over native Node stdio IPC (inside the old daemon):
 * 1) Spawns candidate via shared `spawnDetachedAndAwaitReady` requiring `state: 'registered'`;
 * 2) `commit()` writes `node.pid`, sends `helmx-node.activate`, awaits local `helmx-node.activated`;
 * 3) Unconfirmed post-write failures throw `UpgradeCommitUnconfirmedError` without killing or rolling back.
 */
import { randomBytes } from 'node:crypto';
import process from 'node:process';
import { errorMessageOf, isJsonObject, type NodeUpgradeCommit } from '@helmx/protocol';
import { UpgradeCommitUnconfirmedError, requireReleaseEntry } from '@helmx/env-io';
import {
  disconnectChildQuietly,
  NODE_CONTROL_PRODUCT,
  spawnDetachedAndAwaitReady,
} from '../control.js';
import type { PreparedNodeReplacement, StagedNodeRelease } from './upgrader.js';

export const CANDIDATE_READY_TIMEOUT_MS = 150_000;
export const ACTIVATE_ACK_TIMEOUT_MS = 30_000;
export const CANDIDATE_ACTIVATE_WAIT_MS = 10 * 60_000;

export interface UpgradeHandoffContext {
  attemptId: string;
  previousVersion: string;
  targetVersion: string;
}

export type HandoffPidRecord = import('../cli-context.js').PidRecord;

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

export interface ActivateMessage extends NodeUpgradeCommit {
  type: 'helmx-node.activate';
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
  const { child, pid: candidatePid, abort: killChild } = await spawnDetachedAndAwaitReady({
    execPath: options.execPath ?? process.execPath,
    args: [entryPath, 'start', '--data-dir', options.dataDir, '--hub', options.hubUrl],
    dataDir: options.dataDir,
    logFile: options.logPath,
    endpoint,
    candidateAttempt: context.attemptId,
    env: childEnv,
    instanceId,
    readyTimeoutMs,
  });

  type Ack = 'activated' | 'rejected' | 'unsent' | 'lost' | 'dead';
  let phase: 'ready' | 'activating' | Ack = 'ready';
  let written = false;
  let exited = false;
  let activateSent = false;
  let oldRecord: HandoffPidRecord | null | undefined;
  let detail = '';
  let settle: (ack: Ack) => void;

  function finish(ack: Ack, reason = '') {
    if (phase !== 'activating') return;
    phase = ack;
    detail = reason;
    settle(ack);
  }
  child.on('message', message => {
    if (!isJsonObject(message) || message.attemptId !== context.attemptId) return;
    if (message.type === 'helmx-node.activated') finish('activated');
    if (message.type === 'helmx-node.activate-rejected') finish('rejected', typeof message.reason === 'string' ? message.reason : 'unknown');
  });
  child.once('exit', () => {
    exited = true;
    if (phase === 'ready') phase = 'dead';
    else if (written) finish('dead');
  });

  function requireConnectedCandidate() {
    if (exited || !child.connected) {
      phase = 'dead';
      throw new Error('candidate exited or IPC channel disconnected before activate was sent; rolling back safely');
    }
  }

  const commit = async (): Promise<void> => {
    if (phase === 'activated') return;
    if (phase !== 'ready') {
      throw new Error(`candidate is not ready to commit (${phase}${phase === 'dead' ? ': candidate exited or IPC disconnected' : ''}); activate not sent`);
    }
    requireConnectedCandidate();
    const previous = await options.readPidRecord();
    await options.writePidRecord({ pid: candidatePid, instanceId, endpoint });
    oldRecord = previous;
    // IPC can close during PID I/O. Only before send can we prove activation was never attempted.
    requireConnectedCandidate();
    phase = 'activating';
    const activate: ActivateMessage = {
      type: 'helmx-node.activate',
      attemptId: context.attemptId,
      version: context.targetVersion,
      previousVersion: context.previousVersion,
      pid: candidatePid,
    };
    // Exit before the IPC callback is ambiguous until we know whether the write succeeded.
    const ack = await new Promise<Ack>(resolve => {
      const timer = setTimeout(() => finish('lost'), activateAckTimeoutMs);
      settle = value => { clearTimeout(timer); resolve(value); };
      activateSent = true;
      try {
        child.send(activate, error => {
          if (error) return finish('unsent', error.message);
          written = true;
          if (exited) finish('dead');
        });
      } catch (error) { finish('unsent', errorMessageOf(error)); }
    });
    if (ack === 'activated') { disconnectChildQuietly(child); child.unref(); return; }
    if (ack === 'rejected') throw new Error(`candidate rejected activation: ${detail} (uncommitted; rolling back safely)`);
    if (ack === 'unsent') throw new Error(`failed to write activate message to candidate IPC (${detail}; guaranteed undelivered); rolling back safely`);
    if (ack === 'dead') throw new UpgradeCommitUnconfirmedError('candidate exited before confirming activation (activate was written and may have committed locally); refusing rollback');
    throw new UpgradeCommitUnconfirmedError(`timed out waiting for activated confirmation (${activateAckTimeoutMs}ms; activate was written); refusing rollback`);
  };

  const abort = async (): Promise<void> => {
    if (phase === 'activated') throw new Error('candidate already activated: refusing abort (must not roll back committed replacement)');
    if (activateSent && phase !== 'rejected') {
      throw new Error('activate was sent without an explicit rejection: refusing abort (must not kill candidate or roll back pid)');
    }
    await killChild();
    if (oldRecord !== undefined) {
      const current = await options.readPidRecord().catch(() => null);
      if (current?.pid === candidatePid && current.instanceId === instanceId) {
        if (oldRecord !== null) await options.writePidRecord(oldRecord);
        else await options.removePidFile();
      }
    }
  };

  return { pid: candidatePid, commit, abort };
}
