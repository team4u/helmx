/**
 * Per-generation Hub WebSocket + birpc connection lifecycle, registration, heartbeat, and reconnect loop.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import process from 'node:process';
import { WebSocket } from 'ws';
import { createBirpc } from 'birpc';
import { withinRpcDeadline } from '@helmx/env-io';
import { errorMessageOf, isNodeProtocol, MANUAL_NODE_UPGRADE, NODE_RPC_OFFER, nodeProtocolDiagnostic, nodeRpcAllowed, omitUndefined } from '@helmx/protocol';
import type {
  NodeProtocol,
  NodeRegisterInput,
  NodeUpgradeProbe,
  EnvExecOutputEvent,
  EnvWatchEvent,
  NodeEnvRpcFunctions,
  NodeHealthSnapshot,
  NodeHeartbeatInput,
  NodeInstallMode,
  NodeRegisterResult,
  NodeUpgradeCheckInput,
  NodeUpgradeCheckResult,
  NodeUpgradeCommit,
  NodeUpgradeResult,
  NodeUpgradeRpcInput,
  RpcResult,
} from '@helmx/protocol';
import { createSocketBirpcEvents } from '@helmx/env-io/internal/ws';
import { createNodeEnvRpcServer, type NodeEnvRpcServer, type NodeEnvRpcServerOptions } from './env-rpc-server.js';
import type { NodeIdentity } from './identity.js';
import { openNodeWsStream } from './ws-stream-client.js';
import { getNodeVersion } from './upgrader.js';

export interface HubSideFunctions {
  register(input: NodeRegisterInput): Promise<NodeRegisterResult>;
  heartbeat(nodeId: string, input?: NodeHeartbeatInput): Promise<boolean>;
  onEnvWatchEvent(event: EnvWatchEvent): Promise<void> | void;
  onEnvExecOutput(event: EnvExecOutputEvent): Promise<void> | void;
}

const CONNECT_TIMEOUT_MS = 10_000;
const REGISTER_TIMEOUT_MS = 15_000;
const CLOSE_SETTLE_TIMEOUT_MS = 10_000;

interface ConnectionGeneration {
  server: NodeEnvRpcServer;
  isConnected(): boolean;
  currentProtocol(): NodeProtocol | undefined;
  sendHeartbeat(): void;
  retire(reason?: string): void;
}

const TIMEOUT = Symbol('timeout');
const deadline = <T>(promise: Promise<T>, ms: number) =>
  withinRpcDeadline<T | typeof TIMEOUT>(promise, ms, () => TIMEOUT);

export async function collectNodeHealth(targetDir?: string): Promise<NodeHealthSnapshot> {
  const load = os.loadavg();
  const snapshot: NodeHealthSnapshot = {
    collectedAt: Date.now(),
    uptimeSec: os.uptime(),
    loadAvg: [load[0] ?? 0, load[1] ?? 0, load[2] ?? 0],
    memFreeBytes: os.freemem(),
    memTotalBytes: os.totalmem(),
  };
  try {
    const stats = await fs.statfs(targetDir ?? os.homedir()).catch(() => fs.statfs(os.homedir()));
    snapshot.diskFreeBytes = Number(stats.bavail) * Number(stats.bsize);
    snapshot.diskTotalBytes = Number(stats.blocks) * Number(stats.bsize);
  } catch { /* statfs unavailable */ }
  return snapshot;
}

export interface DaemonConnectionManagerDeps {
  hub: URL;
  hubUrl: string;
  identity: NodeIdentity;
  dataDir: string;
  installMode: NodeInstallMode;
  envServer: Omit<NodeEnvRpcServerOptions, 'defaultCwd' | 'onExecOutput' | 'onWatchEvent'>;
  reconnectBaseDelayMs: number;
  reconnectMaxDelayMs: number;
  upgradeAttemptId?: string;
  initialDraining: boolean;
  log: (message: string) => void;
  onCheckUpgrade: (input: NodeUpgradeCheckInput) => Promise<RpcResult<NodeUpgradeCheckResult>>;
  onUpgrade: (input: NodeUpgradeRpcInput) => Promise<RpcResult<NodeUpgradeResult>>;
  isReconnectSuspended: () => boolean;
  getUpgradeCommit: () => NodeUpgradeCommit | undefined;
}

export interface DaemonConnectionManager {
  connect(): void;
  isClosed(): boolean;
  isConnected(): boolean;
  currentProtocol(): NodeProtocol | undefined;
  lastRejectReason(): string | undefined;
  waitUntilRegistered(timeoutMs?: number): Promise<boolean>;
  applyDraining(value: boolean): void;
  getActiveWorkloadCount(): number;
  close(): Promise<void>;
}

export function createDaemonConnectionManager(deps: DaemonConnectionManagerDeps): DaemonConnectionManager {
  const { hub, hubUrl, identity, dataDir, envServer, reconnectBaseDelayMs, reconnectMaxDelayMs, log } = deps;
  const wsBase = `${hub.protocol === 'https:' ? 'wss' : 'ws'}://${hub.host}${hub.pathname.replace(/\/+$/, '')}`;
  const nodeWsUrl = `${wsBase}/ws/node?nodeId=${encodeURIComponent(identity.nodeId)}`;
  const baseShellEnv: Record<string, string | undefined> = { HELMX_HUB_URL: hubUrl, HELMX_DATA_DIR: dataDir, ...(envServer.shellEnv ?? {}) };

  let closed = false;
  let generation: ConnectionGeneration | undefined;
  let connectTimer: NodeJS.Timeout | undefined;
  let reconnectDelay = reconnectBaseDelayMs;
  const settlingDisposes = new Set<Promise<void>>();
  const cleanupErrors: unknown[] = [];
  let lastRejectReason: string | undefined;
  let drainingGlobally = deps.initialDraining;
  let closePromise: Promise<void> | undefined;
  const registerWaiters = new Set<(ok: boolean) => void>();

  const resolveRegisterWaiters = (ok: boolean) => {
    for (const waiter of registerWaiters) waiter(ok);
  };

  const startConnect = (): void => {
    // Process the registration reply before dispatching a request in the same TCP read.
    const socket = new WebSocket(nodeWsUrl, { allowSynchronousEvents: false });
    let protocol: NodeProtocol | undefined;
    let probedVersion: number | null = null;
    let heartbeatTimer: NodeJS.Timeout | undefined;
    const current = () => generation === gen && !closed;
    const registered = () => current() && heartbeatTimer !== undefined;
    const isConnected = (): boolean => registered() && socket.readyState === WebSocket.OPEN;
    const dial = (label: 'pipe' | 'tunnel') => (id: string, signal?: AbortSignal) => openNodeWsStream({
      label, wsUrl: `${wsBase}/ws/node-${label}`, id, signal, nodeId: identity.nodeId, token: identity.token,
      isGenerationActive: registered,
    });
    const server = createNodeEnvRpcServer({
      defaultCwd: dataDir,
      ...envServer,
      shellEnv: baseShellEnv,
      onWatchEvent: (event) => {
        if (!current()) return;
        try {
          void Promise.resolve(hubRpc.onEnvWatchEvent.asEvent(event)).catch(() => onGone('watch send failed'));
        } catch { onGone('watch send failed'); }
      },
      onExecOutput: (event) => {
        if (!current()) return;
        const fn = hubRpc.onEnvExecOutput;
        if (!fn) { onGone('stream callback unavailable'); throw new Error('Hub does not support node streaming callback'); }
        try {
          void Promise.resolve(fn.asEvent(event)).catch((error: unknown) => {
            log(`stream event send failed: ${errorMessageOf(error)}`);
            onGone('stream send failed');
          });
        } catch (error) { onGone('stream send failed'); throw error; }
      },
      openTunnelStream: dial('tunnel'),
      openPipeStream: dial('pipe'),
    });
    if (drainingGlobally) server.setDraining(true);

    const hubRpc = createBirpc<HubSideFunctions, NodeEnvRpcFunctions>(
      // Mount upgrade RPCs outside env server's `pendingOperations` guard to prevent self-deadlock on dispose.
      Object.assign(Object.create(null), server, {
        nodeProbeUpgrade({ version, nonce }: NodeUpgradeProbe) {
          const range = NODE_RPC_OFFER.upgradeRange;
          if (!Number.isSafeInteger(version) || version < range.min || version > range.max || typeof nonce !== 'string' || !nonce) throw new Error('invalid upgrade probe');
          probedVersion = version;
          return { version, nonce };
        },
        nodeCheckUpgrade: deps.onCheckUpgrade, nodeUpgrade: deps.onUpgrade,
      }),
      {
        resolver(method, fn) {
          if (!current()) return undefined;
          if (method === 'nodeProbeUpgrade') return !registered() && probedVersion === null ? fn : undefined;
          return registered() && protocol && nodeRpcAllowed(protocol, method) ? fn : undefined;
        },
        post: (data) => {
          if (socket.readyState !== WebSocket.OPEN) throw new Error(`[birpc] cannot send on non-OPEN WS (readyState=${socket.readyState})`);
          socket.send(JSON.stringify(data));
        },
        onGeneralError: (error, fn) => {
          log(`RPC send failed (${fn ?? 'unknown'}): ${errorMessageOf(error)}`);
          // Defer teardown off birpc's synchronous catch frame so birpc clears _rpcPromiseMap before $close().
          queueMicrotask(() => onGone('RPC transport failed'));
          return true;
        },
        ...createSocketBirpcEvents(socket, (message) => { log(`${message}; terminating connection`); onGone('invalid frame'); }),
        serialize: (d: unknown) => d,
        deserialize: (d: unknown) => d,
        timeout: 35 * 60 * 1000,
      },
    );

    // Clear ownership before terminating the socket. Close/error callbacks may reenter synchronously.
    function onGone(reason?: string) {
      if (generation !== gen) return;
      generation = undefined;
      clearTimeout(connectTimeout);
      clearInterval(heartbeatTimer);
      try { hubRpc.$close(); } catch { /* already closed */ }
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
        try { socket.terminate(); } catch { /* already closed */ }
      }
      const dispose = server.dispose().catch((error: unknown) => {
        cleanupErrors.push(error);
        log('failed to clean up node connection resources');
      }).finally(() => settlingDisposes.delete(dispose));
      settlingDisposes.add(dispose);
      resolveRegisterWaiters(false);
      if (reason) log(`connection closed (${reason}), ${closed ? 'stopped' : 'reconnecting'}`);
      if (closed || connectTimer !== undefined) return;
      connectTimer = setTimeout(() => { connectTimer = undefined; connect(); }, reconnectDelay);
      reconnectDelay = Math.min(reconnectMaxDelayMs, reconnectDelay * 2);
    }

    let commitAcked = false;
    let misses = 0;
    let budget: number;
    let inFlight = false;
    let queued = false;
    async function beat() {
      const upgradeCommit = commitAcked || protocol?.upgradeVersion === null || protocol?.rpcVersion === null ? undefined : deps.getUpgradeCommit();
      const request = async () => {
        const health = await collectNodeHealth(dataDir).catch(() => undefined);
        if (!registered()) return false;
        return (await hubRpc.heartbeat(identity.nodeId, omitUndefined({ health, upgradeCommit }))) === true;
      };
      try {
        const ack = await deadline(request(), budget);
        if (!registered()) return;
        if (ack === TIMEOUT) {
          if (++misses < 2) return;
          log('consecutive heartbeat timeouts; reconnecting');
          return onGone('heartbeat timeout');
        }
        if (!ack) {
          log('heartbeat rejected (registration expired); reconnecting');
          return onGone('heartbeat rejected');
        }
        misses = 0;
        if (upgradeCommit !== undefined) commitAcked = true;
      } catch (error) {
        log(`heartbeat failed: ${errorMessageOf(error)}`);
        onGone('heartbeat failed');
      }
    }
    function sendHeartbeat() {
      if (!registered()) return;
      if (inFlight) { queued = true; return; }
      inFlight = true;
      void beat().finally(() => {
        inFlight = false;
        if (queued) { queued = false; sendHeartbeat(); }
      });
    }

    const gen: ConnectionGeneration = { server, isConnected, currentProtocol: () => isConnected() ? protocol : undefined, sendHeartbeat, retire: onGone };
    generation = gen;
    const connectTimeout = setTimeout(() => onGone('connect timeout'), CONNECT_TIMEOUT_MS);
    async function register() {
      if (!current()) return;
      clearTimeout(connectTimeout);
      const health = await collectNodeHealth(dataDir).catch(() => undefined);
      if (!current()) return;
      const pendingActivation = deps.initialDraining && !deps.getUpgradeCommit();
      const registration = hubRpc.register({
        nodeId: identity.nodeId, token: identity.token, hostname: os.hostname(), platform: process.platform,
        hubUrl, version: getNodeVersion(), installMode: deps.installMode, ...NODE_RPC_OFFER,
        ...omitUndefined({ upgradeAttemptId: deps.upgradeAttemptId, health }),
        ...(pendingActivation ? { pendingActivation: true } : {}),
      });
      const failed = Symbol('registration failed');
      const result = await deadline(registration, REGISTER_TIMEOUT_MS).catch(() => failed);
      if (!current()) return;
      if (typeof result === 'symbol') {
        log(result === TIMEOUT ? 'registration timed out' : 'registration failed (connection interrupted)');
        return onGone(result === TIMEOUT ? 'register timeout' : 'register failed');
      }
      if (result?.ok !== true || !Number.isFinite(result.heartbeatMs) || result.heartbeatMs <= 0 || result.heartbeatMs > 300_000) {
        lastRejectReason = result?.ok !== true
          ? (typeof result?.reason === 'string' && result.reason.trim() !== '' ? result.reason.trim() : 'rejected by Hub')
          : `invalid heartbeatMs (${String(result.heartbeatMs)})`;
        log(`registration rejected: ${lastRejectReason}`);
        return onGone(`register rejected (${lastRejectReason})`);
      }
      if (!isNodeProtocol(result.protocol, NODE_RPC_OFFER, probedVersion) ||
          (pendingActivation && (result.protocol.rpcVersion === null || result.protocol.upgradeVersion === null))) {
        lastRejectReason = `invalid negotiated node protocol. ${MANUAL_NODE_UPGRADE}`;
        return onGone(lastRejectReason);
      }
      protocol = Object.freeze({ ...result.protocol, capabilities: Object.freeze(result.protocol.capabilities) });
      const diagnostic = nodeProtocolDiagnostic(protocol);
      if (diagnostic) log(diagnostic);
      lastRejectReason = undefined;
      reconnectDelay = reconnectBaseDelayMs;
      budget = Math.min(Math.max(Math.floor(result.heartbeatMs * 3 / 4), 1_000), 30_000);
      heartbeatTimer = setInterval(sendHeartbeat, result.heartbeatMs);
      resolveRegisterWaiters(true);
    }
    socket.on('open', () => {
      void register().catch(error => {
        if (!current()) return;
        log(`registration error: ${errorMessageOf(error)}`);
        onGone('register error');
      });
    });

    socket.on('close', () => onGone('closed'));
    socket.on('error', (err) => { log(`WS error: ${errorMessageOf(err)}`); onGone('error'); });
    socket.on('unexpected-response', (_req, res) => {
      if (!current()) { res.resume(); return; }
      const status = res.statusCode ?? 'unknown';
      lastRejectReason = `HTTP ${status}`;
      log(`WS rejected: HTTP ${status}`);
      if (res.statusCode === 401 || res.statusCode === 403) resolveRegisterWaiters(false);
      try { res.resume(); } catch { /* ignore */ }
      onGone(`rejected (HTTP ${status})`);
    });
  };

  const connect = (): void => {
    if (!closed && !deps.isReconnectSuspended() && generation === undefined) startConnect();
  };

  return {
    connect,
    isClosed: () => closed,
    isConnected: () => generation?.isConnected() === true,
    currentProtocol: () => generation?.currentProtocol(),
    lastRejectReason: () => lastRejectReason,
    waitUntilRegistered(timeoutMs = 10_000): Promise<boolean> {
      if (closed) return Promise.resolve(false);
      if (generation?.isConnected() === true) return Promise.resolve(true);
      return new Promise<boolean>((resolve) => {
        const waiter = (ok: boolean): void => { clearTimeout(timer); registerWaiters.delete(waiter); resolve(ok); };
        const timer = setTimeout(() => { registerWaiters.delete(waiter); resolve(false); }, timeoutMs);
        registerWaiters.add(waiter);
      });
    },
    applyDraining(value) {
      drainingGlobally = value;
      generation?.server.setDraining(value);
      if (!value) generation?.sendHeartbeat();
    },
    getActiveWorkloadCount: () =>
      (generation?.server.getActiveExecCount() ?? 0) +
      (generation?.server.getActiveTunnelCount() ?? 0) +
      (generation?.server.getBlockingPipeCount() ?? 0),
    close(): Promise<void> {
      if (closePromise === undefined) {
        closed = true;
        closePromise = (async () => {
          if (connectTimer !== undefined) { clearTimeout(connectTimer); connectTimer = undefined; }
          generation?.retire();
          resolveRegisterWaiters(false);
          const drained = await withinRpcDeadline(Promise.all([...settlingDisposes]).then(() => true), CLOSE_SETTLE_TIMEOUT_MS, () => false);
          if (!drained) throw new Error('timed out cleaning up node connection resources; in-flight resources remain open');
          if (cleanupErrors.length > 0) throw new AggregateError(cleanupErrors, 'failed to clean up node connection resources');
        })();
      }
      return closePromise;
    },
  };
}
