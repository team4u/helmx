/**
 * Daemon runtime loop shared by foreground `connect`, controlled background `start`,
 * and upgrade-candidate handoffs (`HELMX_NODE_PENDING_ACTIVATION`).
 */
import { errorMessageOf } from '@helmx/protocol';
import process from 'node:process';
import type { NodeInstallMode } from '@helmx/protocol';
import { logPathOf, readPidRecord, removePidFile, writePidRecord, type NodeCliIo } from './cli-context.js';
import { controlEndpoint, createControlServer, type ControlServer } from '@helmx/env-io';
import { UPGRADE_EXIT_DELAY_MS, type DaemonReadyState } from './control.js';
import {
  CANDIDATE_ACTIVATE_WAIT_MS,
  parseActivateMessage,
  parseUpgradeHandoffEnv,
  prepareNodeReplacement,
  type ActivateMessage,
  type CandidateUpgradeHandoff,
} from './daemon/upgrade-handoff.js';
import { detectNodeInstallMode } from './service-entry.js';

type DaemonHandle = Awaited<ReturnType<(typeof import('./daemon/index.js'))['runNodeDaemonHandle']>>;

const disconnectParentQuietly = (): void => {
  try { if (process.connected && process.disconnect !== undefined) process.disconnect(); } catch { /* already disconnected */ }
};

function reportReady(
  control: { instanceId: string } | undefined,
  pendingActivation: boolean,
  state: DaemonReadyState | 'rejected',
  reason?: string,
): void {
  if (control === undefined || process.send === undefined) return;
  try {
    process.send({ type: 'helmx-node.ready', pid: process.pid, instanceId: control.instanceId, state, ...(reason !== undefined ? { reason } : {}) });
  } catch { /* parent IPC already closed */ }
  if (!pendingActivation || state === 'rejected') disconnectParentQuietly();
}

function sendRejected(attemptId: string, reason: string): void {
  try { process.send?.({ type: 'helmx-node.activate-rejected', attemptId, reason }); } catch { /* parent disconnected */ }
}

async function confirmAndDetach(handle: DaemonHandle | undefined, activate: ActivateMessage, abort: () => void): Promise<void> {
  try {
    await handle?.confirmUpgrade({ attemptId: activate.attemptId, version: activate.version, previousVersion: activate.previousVersion, pid: activate.pid });
    try { process.send?.({ type: 'helmx-node.activated', attemptId: activate.attemptId }); } catch { /* parent lost ACK; candidate stays alive */ }
    disconnectParentQuietly();
  } catch (error) {
    sendRejected(activate.attemptId, errorMessageOf(error));
    abort();
  }
}

function awaitActivate(handle: DaemonHandle | undefined, handoff: CandidateUpgradeHandoff, controller: AbortController): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      clearTimeout(timer);
      process.removeListener('message', onMessage);
      process.removeListener('disconnect', onDisconnect);
    };
    const fail = (reason: string): void => {
      cleanup();
      reject(new Error(`candidate failed waiting for activation: ${reason} (unactivated candidate exiting)`));
    };
    const onMessage = (message: unknown): void => {
      const activate = parseActivateMessage(message);
      if (activate === undefined) return;
      cleanup();
      if (activate.pid !== process.pid || (handoff.attemptId !== undefined && activate.attemptId !== handoff.attemptId)) {
        sendRejected(activate.attemptId, 'activate context does not match this candidate process');
        resolve();
        return;
      }
      if (!handoff.previousVersion || !handoff.targetVersion || activate.previousVersion !== handoff.previousVersion || activate.version !== handoff.targetVersion) {
        sendRejected(
          activate.attemptId,
          `upgrade context mismatch: activate previousVersion=${activate.previousVersion} version=${activate.version}, candidate env previousVersion=${handoff.previousVersion ?? '(missing)'} targetVersion=${handoff.targetVersion ?? '(missing)'}`,
        );
        controller.abort();
        resolve();
        return;
      }
      void confirmAndDetach(handle, activate, () => controller.abort());
      resolve();
    };
    const onDisconnect = (): void => fail('parent IPC channel disconnected');
    const timer = setTimeout(() => fail(`activation wait timed out (${CANDIDATE_ACTIVATE_WAIT_MS}ms)`), CANDIDATE_ACTIVATE_WAIT_MS);
    process.on('message', onMessage);
    process.on('disconnect', onDisconnect);
  });
}

async function setupControlServer(args: {
  control: { instanceId: string; endpoint: string };
  installMode: NodeInstallMode;
  handle: () => DaemonHandle | undefined;
  daemonState: () => DaemonReadyState;
  controller: AbortController;
  detachSignals: () => void;
  isUpgrading: () => boolean;
}): Promise<ControlServer> {
  let reportedVersion: string | undefined;
  const server = createControlServer({
    endpoint: args.control.endpoint,
    instanceId: args.control.instanceId,
    onStatus: () => ({ pid: process.pid, state: args.daemonState(), ...(reportedVersion !== undefined ? { version: reportedVersion } : {}), installMode: args.installMode }),
    onStop: async () => { args.controller.abort(); await args.handle()?.close(); },
    onUpgrade: (input) => {
      const handle = args.handle();
      if (handle === undefined) return Promise.reject(new Error('daemon not ready; rejecting upgrade request'));
      const rec = (input ?? {}) as Record<string, unknown>;
      return handle.upgrade({
        ...(typeof rec['targetVersion'] === 'string' ? { targetVersion: rec['targetVersion'] } : {}),
        ...(typeof rec['registryUrl'] === 'string' ? { registryUrl: rec['registryUrl'] } : {}),
        ...(rec['force'] === true ? { force: true } : {}),
      }, true);
    },
    isUpgrading: args.isUpgrading,
  });
  reportedVersion = await import('./daemon/upgrader.js').then(({ getNodeVersion }) => getNodeVersion()).catch(() => undefined);
  try {
    await server.listening;
  } catch (error) {
    args.detachSignals();
    throw new Error(`control channel failed to listen (${args.control.endpoint}): ${errorMessageOf(error)}`);
  }
  return server;
}

export async function runDaemonProcess(options: {
  io: NodeCliIo;
  json: boolean;
  dataDir: string;
  hubUrl: string;
  token: string;
  nodeId: string;
  control?: { instanceId: string; endpoint: string };
}): Promise<number> {
  const { io, json, dataDir, hubUrl, token, nodeId, control } = options;
  const { runNodeDaemonHandle } = await import('./daemon/index.js');
  const controller = new AbortController();
  const stop = (): void => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const detachSignals = (): void => {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  };

  let handle: DaemonHandle | undefined;
  let stopFailure: string | undefined;
  const handoff = parseUpgradeHandoffEnv(io.env);
  const pendingActivation = io.env?.['HELMX_NODE_PENDING_ACTIVATION'] === '1' && handoff !== undefined;
  const installMode = io.installMode ?? detectNodeInstallMode();
  let upgradeReplaced = false;

  let controlServer: ControlServer | undefined;
  if (control !== undefined) {
    controlServer = await setupControlServer({
      control,
      installMode,
      handle: () => handle,
      daemonState: () => (handle?.isConnected() ? 'registered' : 'starting'),
      controller,
      detachSignals,
      isUpgrading: () => handle?.isUpgrading() === true || upgradeReplaced,
    });
  }

  if (!json && control === undefined) {
    io.out(`helmx-node connecting to ${hubUrl} (nodeId=${nodeId}); will begin serving once registration completes (Ctrl+C to exit)\n`);
  }

  try {
    handle = await runNodeDaemonHandle(
      { hubUrl, token },
      {
        dataDir,
        installMode,
        ...(control !== undefined && installMode !== 'source'
          ? {
              prepareUpgradeReplacement: (release, context) =>
                prepareNodeReplacement(release, context, {
                  dataDir,
                  hubUrl,
                  logPath: logPathOf(dataDir),
                  controlEndpoint,
                  readPidRecord: () => readPidRecord(dataDir),
                  writePidRecord: (record) => writePidRecord(dataDir, record),
                  removePidFile: () => removePidFile(dataDir),
                }),
              onUpgradeReplaced: () => {
                upgradeReplaced = true;
                setTimeout(() => controller.abort(), UPGRADE_EXIT_DELAY_MS).unref?.();
              },
            }
          : {}),
        ...(handoff !== undefined ? { upgradeAttemptId: handoff.attemptId } : {}),
        ...(pendingActivation ? { pendingActivation: true } : {}),
      },
    );
    const registered = await handle.waitUntilRegistered(10_000);
    const rejectReason = registered ? undefined : handle.lastRejectReason();
    if (!registered && rejectReason !== undefined) {
      if (control !== undefined) { reportReady(control, false, 'rejected', rejectReason); return 1; }
      if (!json) io.err(`registration rejected by Hub: ${rejectReason} (check token or re-issue with "helmx nodes issue ${nodeId}")\n`);
    } else if (control !== undefined) {
      reportReady(control, pendingActivation, registered ? 'registered' : 'starting');
    } else if (!json) {
      io.out(
        registered
          ? (handle.currentProtocol()?.rpcVersion ? `registered and ready (${hubUrl})\n` : `registered for control only (${hubUrl})\n`)
          : 'registration pending (daemon will keep reconnecting with backoff if Hub is unreachable); see stderr logs\n',
      );
    }
    if (pendingActivation) {
      if (!registered) throw new Error('upgrade candidate did not complete Hub registration (state=starting); refusing to await activation');
      await awaitActivate(handle, handoff!, controller);
    }
    if (!controller.signal.aborted) {
      await new Promise<void>((r) => controller.signal.addEventListener('abort', () => r(), { once: true }));
    }
  } finally {
    if (handle !== undefined) {
      try { await handle.close(); } catch (error) { stopFailure = errorMessageOf(error); }
    }
    await controlServer?.close();
    detachSignals();
  }
  return stopFailure === undefined ? 0 : 1;
}
