/**
 * Cross-process newline-delimited JSON control channel shared by `@helmx/node` and the local Hub.
 */
import { errorMessageOf } from '@helmx/protocol';
import { requiredText, stateObject } from './update/records.js';
import { FileParseError, readJsonFileOptional } from './file-io.js';
import { createHash } from 'node:crypto';
import path from 'node:path';
import fsp from 'node:fs/promises';
import net from 'node:net';
import { once } from 'node:events';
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
  const file = hubControlRecordPath(dataDir);
  const raw = await readJsonFileOptional(file).catch((error: unknown) => {
    if (error instanceof FileParseError) throw new Error(`hub control record is corrupt (${file}); remove it and retry`);
    throw error;
  });
  if (raw === undefined) return null;
  const rec = stateObject(raw);
  const str = (key: string) => requiredText(rec, key);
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
  /** Parent of the serving process: the only cross-platform proof that it is a launcher's direct child. */
  ppid?: number;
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

/** Read only the first control line. Socket decoding preserves partial UTF-8 sequences. */
function readControlLine(socket: net.Socket, overflow: () => void, accept: (line: string) => void) {
  let buffer = '';
  let bytes = 0;
  let handled = false;
  socket.setEncoding('utf8').on('data', (chunk: string) => {
    bytes += Buffer.byteLength(chunk);
    if (bytes > CONTROL_MAX_LINE_BYTES) return overflow();
    if (handled) return;
    buffer += chunk;
    const end = buffer.indexOf('\n');
    if (end < 0) return;
    handled = true;
    accept(buffer.slice(0, end).trim());
  });
}

/** Send one JSON request line and await one validated response line (`null` on error/timeout/mismatch). */
export function controlRequest(
  endpoint: string,
  request: ControlRequest,
  timeoutMs: number = CONTROL_TIMEOUT_MS,
  expect?: { pid?: number; instanceId?: string },
): Promise<ControlResponse | null> {
  return new Promise((resolve) => {
    const socket = net.connect(endpoint);
    const finish = (value: ControlResponse | null = null) => {
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(finish, timeoutMs);
    socket.once('connect', () => socket.write(`${JSON.stringify(request)}\n`));
    readControlLine(socket, finish, line => {
      if (!line) return;
      let parsed: ControlResponse;
      try { parsed = JSON.parse(line); } catch { return finish(); }
      if (typeof parsed?.ok !== 'boolean') return finish();
      if (parsed.ok && ((expect?.pid !== undefined && parsed.pid !== expect.pid) ||
          (expect?.instanceId !== undefined && parsed.instanceId !== expect.instanceId))) return finish();
      finish(parsed);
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
  onStatus: () => { pid: number; ppid?: number; state: string; version?: string; installMode?: 'source' | 'release' };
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
    const idle = setTimeout(() => socket.destroy(), CONTROL_TIMEOUT_MS);
    socket.once('close', () => { clearTimeout(idle); sockets.delete(socket); });
    socket.on('error', () => { clearTimeout(idle); socket.destroy(); });
    const reply = (payload: Record<string, unknown>): void => {
      try { socket.end(`${JSON.stringify(payload)}\n`); } catch { socket.destroy(); }
    };

    readControlLine(socket, () => socket.destroy(), line => {
      clearTimeout(idle);
      let req: { type?: unknown; instanceId?: unknown; input?: unknown };
      try {
        req = JSON.parse(line) as typeof req;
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
          ok: true, pid: snap.pid, ...(snap.ppid !== undefined ? { ppid: snap.ppid } : {}), instanceId, state: snap.state,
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
            await replyAndWait(socket, { ok: false, error: `stop cleanup failed: ${errorMessageOf(error)}` }).catch(() => undefined);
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
            await replyAndWait(socket, { ok: false, pid: process.pid, instanceId, error: errorMessageOf(error) }).catch(() => undefined);
          }
          socket.destroy();
        })();
      } else {
        reply({ ok: false, error: 'unknown_command' });
      }
    });
  });

  const listening = (async (): Promise<void> => {
    const closedError = () => new Error('control server closed before listening');
    if (socketFile !== undefined) {
      await fsp.mkdir(path.dirname(socketFile), { recursive: true });
      if (closed) throw closedError();
    }
    const ready = once(server, 'listening');
    server.listen(endpoint);
    await ready;
    if (socketFile === undefined) return;
    ownsSocket = true;
    try {
      if (closed) throw closedError();
      await fsp.chmod(socketFile, 0o600);
      if (closed) throw closedError();
    } catch (error) {
      await closeNetServer();
      await removeStaleControlEndpoint(socketFile);
      throw error;
    }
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
