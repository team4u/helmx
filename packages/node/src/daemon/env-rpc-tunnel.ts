/**
 * Node-side passthrough tunnel handler (`nodeTunnelOpen` / `nodeTunnelAbort`): opens a local TCP
 * socket (`host:port`, default `127.0.0.1`) and pipes it bidirectionally to `/ws/node-tunnel`.
 */
import net from 'node:net';
import type { Duplex } from 'node:stream';
import type { RpcEnvError, RpcResult } from '@helmx/protocol';
import {
  createBudgetedRpcOp,
  drainingRejection,
  invalidInput,
  isRecord,
  raceStreamHandshake,
  rpcFail,
  safeDestroyDuplex,
} from './env-rpc-shared.js';

const TUNNEL_OPEN_DEFAULT_MS = 15_000;
const TUNNEL_DEFAULT_HOST = '127.0.0.1';
const TUNNEL_HOST_MAX_CHARS = 255;

const assertValidTunnelHost = (raw: unknown): string | undefined => {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > TUNNEL_HOST_MAX_CHARS) {
    throw Object.assign(new Error(`nodeTunnelOpen host must be a non-empty string of 1..${TUNNEL_HOST_MAX_CHARS} characters`), { code: 'invalid' });
  }
  if (/[\s\x00-\x1f\x7f]/.test(raw)) {
    throw Object.assign(new Error('nodeTunnelOpen host must not contain control or whitespace characters'), { code: 'invalid' });
  }
  return raw;
};

interface ActiveTunnel {
  tunnelId: string;
  tcp: net.Socket;
  duplex?: Duplex;
  controller: AbortController;
  lifecycle: Promise<void>;
  settle(): void;
}

export interface TunnelHandlerOptions {
  openTunnelStream?: (tunnelId: string, signal?: AbortSignal) => Promise<Duplex>;
  isDisposed(): boolean;
  isDraining(): boolean;
}

export interface TunnelHandler {
  nodeTunnelOpen(raw: unknown): Promise<RpcResult<null>>;
  nodeTunnelAbort(tunnelId: string): Promise<void>;
  destroyAllTunnels(): void;
  getActiveTunnelCount(): number;
  getTunnelWaiters(): Set<Promise<void>>;
}

export function createTunnelHandler({ openTunnelStream, isDisposed, isDraining }: TunnelHandlerOptions): TunnelHandler {
  const activeTunnels = new Map<string, ActiveTunnel>();
  const tunnelWaiters = new Set<Promise<void>>();

  const teardownTunnel = (tunnel: ActiveTunnel): void => {
    if (activeTunnels.get(tunnel.tunnelId) !== tunnel) return;
    activeTunnels.delete(tunnel.tunnelId);
    tunnel.controller.abort(new Error('tunnel aborted'));
    try { tunnel.tcp.destroy(); } catch { /* already destroyed */ }
    safeDestroyDuplex(tunnel.duplex);
    tunnelWaiters.delete(tunnel.lifecycle);
    tunnel.settle();
  };

  const nodeTunnelOpen = async (raw: unknown): Promise<RpcResult<null>> => {
    if (!isRecord(raw) || Array.isArray(raw)) return invalidInput('nodeTunnelOpen input must be a plain object');
    const unknownFields = Object.keys(raw).filter((k) => k !== 'tunnelId' && k !== 'port' && k !== 'timeoutMs' && k !== 'host');
    if (unknownFields.length > 0) return invalidInput(`nodeTunnelOpen rejects unknown field(s): ${unknownFields.join(', ')}`);
    const tunnelId = raw['tunnelId'];
    if (typeof tunnelId !== 'string' || tunnelId.length === 0 || tunnelId.length > 128) {
      return invalidInput('nodeTunnelOpen tunnelId must be a string of 1..128 characters');
    }
    const port = raw['port'];
    if (typeof port !== 'number' || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
      return invalidInput('nodeTunnelOpen port must be a safe integer within 1..65535');
    }
    let host: string;
    try { host = assertValidTunnelHost(raw['host']) ?? TUNNEL_DEFAULT_HOST; } catch (error) { return rpcFail(error); }
    const rawTimeout = raw['timeoutMs'];
    if (rawTimeout !== undefined && (typeof rawTimeout !== 'number' || !Number.isFinite(rawTimeout) || rawTimeout <= 0)) {
      return invalidInput('nodeTunnelOpen timeoutMs must be a positive finite number when present');
    }
    if (typeof openTunnelStream !== 'function') {
      return { ok: false, error: { code: 'not_supported', message: 'node daemon has no tunnel transport configured (openTunnelStream missing); refusing nodeTunnelOpen' } };
    }
    if (activeTunnels.has(tunnelId)) return invalidInput(`nodeTunnelOpen tunnelId is already active: ${JSON.stringify(tunnelId)}`);
    if (isDisposed()) return { ok: false, error: { code: 'aborted', message: 'server disposed' } };
    if (isDraining()) return { ok: false, error: drainingRejection('tunnels') };

    const budgetMs = typeof rawTimeout === 'number' ? Math.floor(rawTimeout) : TUNNEL_OPEN_DEFAULT_MS;
    const target = `${host}:${port}`;
    const tcp = net.connect({ host, port });
    let settle!: () => void;
    const lifecycle = new Promise<void>((r) => { settle = r; });
    const tunnel: ActiveTunnel = { tunnelId, tcp, controller: new AbortController(), lifecycle, settle };
    tunnelWaiters.add(lifecycle);
    activeTunnels.set(tunnelId, tunnel);

    const connectFailed = (detail: string): RpcEnvError => ({ code: 'connect_failed', message: `tunnel TCP connect to ${target} failed: ${detail}` });
    const op = createBudgetedRpcOp(budgetMs, () => {
      op.settleOnce({ ok: false, error: { code: 'timeout', message: `tunnel open timed out after ${budgetMs}ms (${target})` } });
      teardownTunnel(tunnel);
    });

    tcp.on('error', (error: Error) => {
      if (activeTunnels.get(tunnelId) !== tunnel) return;
      op.settleOnce({ ok: false, error: connectFailed(error.message) });
      teardownTunnel(tunnel);
    });

    let onConnectAbort: (() => void) | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        onConnectAbort = () => reject(Object.assign(new Error('tunnel aborted'), { code: 'aborted' }));
        if (tunnel.controller.signal.aborted) { onConnectAbort(); return; }
        tcp.once('connect', () => resolve());
        tcp.once('error', (error) => reject(connectFailed(error.message)));
        tunnel.controller.signal.addEventListener('abort', onConnectAbort, { once: true });
      });
    } catch {
      if (!op.isSettled()) {
        op.settleOnce(tunnel.controller.signal.aborted ? { ok: false, error: { code: 'aborted', message: 'tunnel aborted' } } : { ok: false, error: connectFailed('connection failed') });
      }
      teardownTunnel(tunnel);
      return op.promise;
    } finally {
      if (onConnectAbort !== undefined) tunnel.controller.signal.removeEventListener('abort', onConnectAbort);
    }

    // Pause TCP while WS handshake runs so early banners buffer; no-op readable listener lets libuv detect EOF/RST.
    tcp.pause();
    const keepPollingForEof = (): void => {};
    let handshakeDone = false;
    const cleanupHandshakeListeners = (): void => {
      tcp.off('readable', keepPollingForEof);
      tcp.off('end', onHandshakePeerClosed);
      tcp.off('close', onHandshakePeerClosed);
    };
    const onHandshakePeerClosed = (): void => {
      if (handshakeDone || activeTunnels.get(tunnelId) !== tunnel) return;
      cleanupHandshakeListeners();
      op.settleOnce({ ok: false, error: connectFailed('peer closed connection during tunnel handshake') });
      teardownTunnel(tunnel);
    };
    tcp.on('readable', keepPollingForEof);
    tcp.once('end', onHandshakePeerClosed);
    tcp.once('close', onHandshakePeerClosed);
    if (tcp.destroyed || tcp.readableEnded) { onHandshakePeerClosed(); return op.promise; }

    let duplex: Duplex;
    try {
      duplex = await raceStreamHandshake(
        () => openTunnelStream(tunnelId, tunnel.controller.signal),
        tunnel.controller.signal,
        'tunnel aborted',
        () => activeTunnels.get(tunnelId) !== tunnel,
      );
    } catch (error) {
      handshakeDone = true;
      cleanupHandshakeListeners();
      op.settleOnce(rpcFail(error));
      teardownTunnel(tunnel);
      return op.promise;
    }
    handshakeDone = true;
    cleanupHandshakeListeners();
    if (op.isSettled() || activeTunnels.get(tunnelId) !== tunnel) { duplex.destroy(); return op.promise; }

    tunnel.duplex = duplex;
    op.settleOnce({ ok: true, value: null });
    const teardown = (): void => teardownTunnel(tunnel);
    tcp.once('close', teardown);
    duplex.once('error', teardown);
    duplex.once('close', teardown);
    duplex.once('aborted', teardown);
    tcp.pipe(duplex);
    duplex.pipe(tcp);
    return op.promise;
  };

  return {
    nodeTunnelOpen,
    nodeTunnelAbort: async (tunnelId) => { const t = activeTunnels.get(tunnelId); if (t) teardownTunnel(t); },
    destroyAllTunnels: () => { for (const t of [...activeTunnels.values()]) teardownTunnel(t); },
    getActiveTunnelCount: () => activeTunnels.size,
    getTunnelWaiters: () => tunnelWaiters,
  };
}
