/**
 * Cross-process newline-delimited JSON control channel shared by `@helmx/node` and the local Hub.
 */
import { createHash } from 'node:crypto';
import path from 'node:path';
import fsp from 'node:fs/promises';
import net from 'node:net';
import process from 'node:process';

export const CONTROL_TIMEOUT_MS = 5_000;
export const CONTROL_STOP_TIMEOUT_MS = 15_000;
export const CONTROL_MAX_LINE_BYTES = 64_096;
export const CONTROL_UPGRADE_TIMEOUT_MS = 11 * 60 * 1000;
export const STOP_EXIT_TIMEOUT_MS = 10_000;
export const HUB_CONTROL_PRODUCT = 'helmx-hub';

const MAX_UNIX_SOCKET_BYTES = process.platform === 'darwin' ? 103 : 107;

/** Deterministic control endpoint (`ctl-<12hex>.sock` on Unix, named pipe on Windows). */
export function controlEndpoint(dataDir: string, instanceId: string, product: string): string {
  const resolvedDataDir = path.resolve(dataDir);
  const safeProduct = product.replace(/[^A-Za-z0-9-]/g, '-');
  const hash = createHash('sha256').update(`${safeProduct}\0${resolvedDataDir}\0${instanceId}`).digest('hex');
  if (process.platform === 'win32') return `\\\\.\\pipe\\${safeProduct}-${hash.slice(0, 16)}`;
  const endpoint = path.join(resolvedDataDir, `ctl-${hash.slice(0, 12)}.sock`);
  const byteLength = Buffer.byteLength(endpoint, 'utf8');
  if (byteLength > MAX_UNIX_SOCKET_BYTES) {
    throw new Error(
      `control endpoint path "${endpoint}" is ${byteLength} UTF-8 bytes, exceeding the ${MAX_UNIX_SOCKET_BYTES}-byte Unix domain socket limit; use a shorter data directory (HELMX_DATA_DIR / --data-dir)`,
    );
  }
  return endpoint;
}

/** Unlink a stale Unix socket only if `lstat` confirms it is a socket (never follows symlinks). */
export async function removeStaleControlEndpoint(endpoint: string): Promise<void> {
  if (process.platform === 'win32' || endpoint === '') return;
  try {
    if ((await fsp.lstat(endpoint)).isSocket()) await fsp.unlink(endpoint);
  } catch { /* ignore ENOENT / permission errors */ }
}

export interface HubControlRecord {
  instanceId: string;
  endpoint: string;
  pid: number;
  version: string;
  port: number;
  startedAt: string;
}

export const hubControlRecordPath = (dataDir: string): string => path.join(dataDir, 'hub-control.json');

/** Strict reader for `<dataDir>/hub-control.json`: `null` only on ENOENT, corrupt records throw. */
export async function readHubControlRecord(dataDir: string): Promise<HubControlRecord | null> {
  let raw: string;
  try {
    raw = await fsp.readFile(hubControlRecordPath(dataDir), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`hub control record is corrupt (${hubControlRecordPath(dataDir)}); remove it and retry`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('expected JSON object');
  const rec = parsed as Record<string, unknown>;
  const str = (key: string): string => {
    const v = rec[key];
    if (typeof v !== 'string' || v === '') throw new Error(`expected field "${key}" to be a non-empty string`);
    return v;
  };
  const port = rec['port'];
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('expected field "port" to be an integer between 1 and 65535');
  }
  const pid = rec['pid'];
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
    throw new Error('expected field "pid" to be a positive integer');
  }
  return { instanceId: str('instanceId'), endpoint: str('endpoint'), pid, version: str('version'), port, startedAt: str('startedAt') };
}

export interface ControlResponse {
  ok: boolean;
  pid?: number;
  instanceId?: string;
  state?: string;
  version?: string;
  installMode?: 'source' | 'release';
  result?: unknown;
  error?: string;
}

export interface ControlRequest {
  type: 'status' | 'stop' | 'upgrade';
  instanceId: string;
  input?: unknown;
}

/** Send one JSON request line and await one validated response line (`null` on error/timeout/mismatch). */
export function controlRequest(
  endpoint: string,
  request: ControlRequest,
  timeoutMs: number = CONTROL_TIMEOUT_MS,
  expect?: { pid?: number; instanceId?: string },
): Promise<ControlResponse | null> {
  return new Promise((resolve) => {
    let settled = false;
    let buffer = '';
    const socket = net.connect(endpoint);
    socket.setEncoding('utf8');
    const finish = (value: ControlResponse | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    socket.on('connect', () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer, 'utf8') > CONTROL_MAX_LINE_BYTES) { finish(null); return; }
      const nl = buffer.indexOf('\n');
      if (nl === -1) return;
      const line = buffer.slice(0, nl).trim();
      if (line === '') return;
      try {
        const parsed = JSON.parse(line) as ControlResponse;
        if (typeof parsed !== 'object' || parsed === null || typeof parsed.ok !== 'boolean') { finish(null); return; }
        if (parsed.ok === true && expect !== undefined) {
          if ((expect.pid !== undefined && parsed.pid !== expect.pid) ||
              (expect.instanceId !== undefined && parsed.instanceId !== expect.instanceId)) {
            finish(null);
            return;
          }
        }
        finish(parsed);
      } catch {
        finish(null);
      }
    });
    for (const ev of ['end', 'close', 'error'] as const) socket.on(ev, () => finish(null));
  });
}

export interface ControlServer {
  listening: Promise<void>;
  close(): Promise<void>;
}

export function createControlServer(options: {
  endpoint: string;
  instanceId: string;
  onStatus: () => { pid: number; state: string; version?: string; installMode?: 'source' | 'release' };
  onStop: () => Promise<void>;
  onUpgrade?: (input: unknown) => Promise<unknown>;
  isUpgrading?: () => boolean;
}): ControlServer {
  const { endpoint, instanceId, onStatus, onStop, onUpgrade, isUpgrading } = options;
  const sockets = new Set<net.Socket>();
  let stopping = false;
  let closed = false;
  let ownsSocket = false;
  let closePromise: Promise<void> | undefined;
  let stopChain: Promise<void> | undefined;
  const socketFile = process.platform === 'win32' ? undefined : endpoint;

  const closeNetServer = () => new Promise<void>((resolve) => {
    server.close(() => resolve());
    if (!server.listening) resolve();
  });

  const closeSelf = (): Promise<void> => {
    closed = true;
    stopping = true;
    for (const s of sockets) s.destroy();
    sockets.clear();
    return (closePromise ??= (async () => {
      await listening.catch(() => undefined);
      await closeNetServer();
      if (socketFile !== undefined && ownsSocket) await removeStaleControlEndpoint(socketFile);
    })());
  };

  const replyAndWait = (socket: net.Socket, payload: Record<string, unknown>): Promise<void> =>
    new Promise((resolve) => {
      const done = (): void => { clearTimeout(fb); resolve(); };
      const fb = setTimeout(done, 1_000);
      fb.unref?.();
      try { socket.end(`${JSON.stringify(payload)}\n`, done); } catch { done(); }
    });

  const server = net.createServer((socket) => {
    if (stopping) { socket.destroy(); return; }
    sockets.add(socket);
    socket.setEncoding('utf8');
    const idle = setTimeout(() => socket.destroy(), CONTROL_TIMEOUT_MS);
    socket.once('close', () => { clearTimeout(idle); sockets.delete(socket); });
    socket.on('error', () => { clearTimeout(idle); socket.destroy(); });
    let buffer = '';
    let handled = false;
    const reply = (payload: Record<string, unknown>): void => {
      try { socket.end(`${JSON.stringify(payload)}\n`); } catch { socket.destroy(); }
    };

    socket.on('data', (chunk: string) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer, 'utf8') > CONTROL_MAX_LINE_BYTES) { clearTimeout(idle); socket.destroy(); return; }
      const nl = buffer.indexOf('\n');
      if (nl === -1 || handled) return;
      handled = true;
      clearTimeout(idle);
      let req: { type?: unknown; instanceId?: unknown; input?: unknown };
      try {
        req = JSON.parse(buffer.slice(0, nl).trim()) as typeof req;
      } catch {
        reply({ ok: false, error: 'bad_request' });
        return;
      }
      if (req === null || typeof req !== 'object' || req.instanceId !== instanceId) {
        reply({ ok: false, error: 'instance_mismatch' });
        return;
      }
      if (req.type === 'status') {
        const snap = onStatus();
        reply({
          ok: true, pid: snap.pid, instanceId, state: snap.state,
          ...(snap.version !== undefined ? { version: snap.version } : {}),
          ...(snap.installMode !== undefined ? { installMode: snap.installMode } : {}),
        });
      } else if (req.type === 'stop') {
        if (stopping) { reply({ ok: false, error: 'stopping' }); return; }
        if (isUpgrading?.() === true) { reply({ ok: false, error: 'upgrade_in_progress' }); return; }
        stopping = true;
        server.close(() => undefined);
        stopChain = (async () => {
          try {
            const stopPid = onStatus().pid;
            await onStop();
            await replyAndWait(socket, { ok: true, pid: stopPid, instanceId, state: 'stopping' });
          } catch (error) {
            await replyAndWait(socket, { ok: false, error: `stop cleanup failed: ${error instanceof Error ? error.message : String(error)}` }).catch(() => undefined);
          }
          socket.destroy();
          await closeSelf();
        })();
      } else if (req.type === 'upgrade') {
        if (onUpgrade === undefined) { reply({ ok: false, error: 'upgrade_not_supported' }); return; }
        if (stopping) { reply({ ok: false, error: 'stopping' }); return; }
        void (async () => {
          try {
            const result = await onUpgrade(req.input);
            await replyAndWait(socket, { ok: true, pid: process.pid, instanceId, state: onStatus().state, result });
          } catch (error) {
            await replyAndWait(socket, { ok: false, pid: process.pid, instanceId, error: error instanceof Error ? error.message : String(error) }).catch(() => undefined);
          }
          socket.destroy();
        })();
      } else {
        reply({ ok: false, error: 'unknown_command' });
      }
    });
  });

  const listenSocket = () => new Promise<void>((resolve, reject) => {
    const onError = (e: Error) => reject(e);
    server.once('error', onError);
    server.listen(endpoint, () => { server.removeListener('error', onError); resolve(); });
  });

  const listening = (async (): Promise<void> => {
    if (socketFile === undefined) { await listenSocket(); return; }
    await fsp.mkdir(path.dirname(socketFile), { recursive: true });
    if (closed) throw new Error('control server closed before listening');
    await listenSocket();
    ownsSocket = true;
    const abortListening = async (): Promise<never> => {
      await closeNetServer();
      await removeStaleControlEndpoint(socketFile);
      throw new Error('control server closed before listening');
    };
    if (closed) await abortListening();
    try {
      await fsp.chmod(socketFile, 0o600);
    } catch (error) {
      await closeNetServer();
      await removeStaleControlEndpoint(socketFile);
      throw error;
    }
    if (closed) await abortListening();
  })();

  return {
    listening,
    close: async (): Promise<void> => {
      void listening.catch(() => undefined);
      if (stopChain !== undefined) await stopChain.catch(() => undefined);
      await closeSelf();
    },
  };
}
