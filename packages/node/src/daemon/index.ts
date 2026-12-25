/**
 * Managed node daemon facade composing identity persistence, upgrade RPC state machine,
 * and per-generation WS+birpc connection lifecycle.
 */
import type { NodeConnectInput, NodeInstallMode } from '@helmx/protocol';
import { detectNodeInstallMode } from '../service-entry.js';
import { createDaemonConnectionManager, type DaemonConnectionManager } from './connection.js';
import type { NodeEnvRpcServerOptions } from './env-rpc-server.js';
import { assertValidHubUrl, assertValidIdentity, resolveNodeDataDir, resolveRunIdentity, type NodeIdentity } from './identity.js';
import { createDaemonUpgradeController, type DaemonUpgradeController } from './upgrade-rpc.js';
import type { PerformNodeUpgradeOptions } from './upgrader.js';

export { collectNodeHealth, type HubSideFunctions } from './connection.js';
export {
  assertValidHubUrl,
  bindIdentityFromJoinToken,
  parseJoinToken,
  readNodeIdentity,
  resolveNodeDataDir,
  updateNodeIdentityHubUrl,
  validateJoinTokenBind,
  writeNodeIdentity,
  type NodeIdentity,
} from './identity.js';

export interface NodeDaemonOptions {
  hubUrl: string;
  identity: NodeIdentity;
  dataDir: string;
  envServer?: Omit<NodeEnvRpcServerOptions, 'defaultCwd' | 'onExecOutput' | 'onWatchEvent'>;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
  log?: (message: string) => void;
  prepareUpgradeReplacement?: PerformNodeUpgradeOptions['prepareReplacement'];
  onUpgradeReplaced?: (pid: number) => void;
  upgradeAttemptId?: string;
  pendingActivation?: boolean;
  installMode?: NodeInstallMode;
}

export interface NodeDaemon extends
  Pick<DaemonConnectionManager, 'isConnected' | 'lastRejectReason' | 'waitUntilRegistered' | 'close'>,
  Pick<DaemonUpgradeController, 'checkUpgrade' | 'upgrade' | 'confirmUpgrade' | 'isUpgrading'> {
  readonly identity: NodeIdentity;
  readonly hubUrl: string;
}

export async function createNodeDaemon(options: NodeDaemonOptions): Promise<NodeDaemon> {
  const {
    hubUrl, identity, dataDir, envServer = {},
    reconnectBaseDelayMs = 500, reconnectMaxDelayMs = 5_000,
    log: writeLog = (message) => console.error(`[helmx-node] ${message}`),
  } = options;
  assertValidIdentity(identity, 'invalid node identity');
  const log = (message: string): void => writeLog(message.replaceAll(identity.token, '[REDACTED]'));
  const hub = assertValidHubUrl(hubUrl);
  const installMode = options.installMode ?? detectNodeInstallMode();

  let connection!: DaemonConnectionManager;
  const upgrader = createDaemonUpgradeController({
    dataDir, installMode,
    prepareUpgradeReplacement: options.prepareUpgradeReplacement,
    onUpgradeReplaced: options.onUpgradeReplaced,
    upgradeAttemptId: options.upgradeAttemptId,
    pendingActivation: options.pendingActivation,
    isClosed: () => connection.isClosed(),
    getActiveWorkloadCount: () => connection.getActiveWorkloadCount(),
    applyDraining: (draining) => connection.applyDraining(draining),
    onResumeReconnect: () => connection.connect(),
  });

  connection = createDaemonConnectionManager({
    hub, hubUrl, identity, dataDir, installMode, envServer,
    reconnectBaseDelayMs, reconnectMaxDelayMs,
    upgradeAttemptId: options.upgradeAttemptId,
    initialDraining: options.pendingActivation === true,
    log,
    onCheckUpgrade: (input) => upgrader.checkUpgradeRpc(input, false),
    onUpgrade: (input) => upgrader.upgradeRpc(input, false),
    isReconnectSuspended: upgrader.isReconnectSuspended,
    getUpgradeCommit: upgrader.getUpgradeCommit,
  });
  connection.connect();

  return {
    identity,
    hubUrl,
    isConnected: connection.isConnected,
    lastRejectReason: connection.lastRejectReason,
    waitUntilRegistered: connection.waitUntilRegistered,
    close: connection.close,
    checkUpgrade: upgrader.checkUpgrade,
    upgrade: upgrader.upgrade,
    confirmUpgrade: upgrader.confirmUpgrade,
    isUpgrading: upgrader.isUpgrading,
  };
}

export async function runNodeDaemonHandle(
  input: NodeConnectInput,
  options: Partial<Pick<NodeDaemonOptions,
    'dataDir' | 'prepareUpgradeReplacement' | 'onUpgradeReplaced' | 'upgradeAttemptId' | 'pendingActivation' | 'installMode'
  >> & { signal?: AbortSignal } = {},
): Promise<NodeDaemon> {
  const dataDir = resolveNodeDataDir(options.dataDir);
  const identity = await resolveRunIdentity(dataDir, input);
  const daemon = await createNodeDaemon({
    hubUrl: input.hubUrl,
    identity,
    dataDir,
    prepareUpgradeReplacement: options.prepareUpgradeReplacement,
    onUpgradeReplaced: options.onUpgradeReplaced,
    upgradeAttemptId: options.upgradeAttemptId,
    pendingActivation: options.pendingActivation,
    installMode: options.installMode,
  });
  if (options.signal) {
    const signal = options.signal;
    const originalClose = daemon.close.bind(daemon);
    const stop = (): void => { void daemon.close().catch(() => console.error('[helmx-node] failed to close resources on abort signal')); };
    daemon.close = () => { signal.removeEventListener('abort', stop); return originalClose(); };
    if (signal.aborted) await daemon.close();
    else signal.addEventListener('abort', stop, { once: true });
  }
  return daemon;
}
