import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import process from 'node:process';
import { controlEndpoint } from '../../src/control.js';

export const fixtureEndpoint = (dataDir: string, instanceId: string): string =>
  controlEndpoint(dataDir, instanceId, 'helmx-node-fixture');

export async function startFixtureControl(options: {
  dataDir: string;
  instanceId: string;
  statusVersion?: string;
  slowStopMs?: number;
  upgradeResult?: Record<string, unknown> | null;
  endpointOverride?: string;
}): Promise<{ endpoint: string; stopped(): boolean; close(): Promise<void> }> {
  const endpoint = options.endpointOverride ?? fixtureEndpoint(options.dataDir, options.instanceId);
  let stoppedFlag = false;
  const reply = (socket: net.Socket, payload: Record<string, unknown>, cb?: () => void) =>
    socket.end(`${JSON.stringify(payload)}\n`, cb);

  const server = net.createServer((socket) => {
    let buffer = '';
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const nl = buffer.indexOf('\n');
      if (nl === -1) return;
      const line = buffer.slice(0, nl).trim();
      buffer = '';
      let req: { type?: unknown; instanceId?: unknown };
      try { req = JSON.parse(line) as { type?: unknown; instanceId?: unknown }; }
      catch { reply(socket, { ok: false, error: 'bad_request' }); return; }
      if (req.instanceId !== options.instanceId) { reply(socket, { ok: false, error: 'instance_mismatch' }); return; }
      const base = { ok: true, pid: process.pid, instanceId: options.instanceId };
      if (req.type === 'status') reply(socket, { ...base, state: 'registered', ...(options.statusVersion !== undefined ? { version: options.statusVersion } : {}) });
      else if (req.type === 'stop') {
        setTimeout(() => {
          stoppedFlag = true;
          reply(socket, { ...base, state: 'stopping' }, () => { socket.destroy(); server.close(() => undefined); });
        }, options.slowStopMs ?? 0);
      } else if (req.type === 'upgrade') {
        reply(socket, { ...base, state: 'starting', ...(options.upgradeResult === null ? {} : { result: options.upgradeResult ?? { foo: 'bar' } }) });
      } else reply(socket, { ok: false, error: 'unknown_command' });
    });
    socket.on('error', () => socket.destroy());
  });
  if (process.platform !== 'win32') await fs.mkdir(path.dirname(endpoint), { recursive: true });
  await new Promise<void>((res, rej) => { server.once('error', rej); server.listen(endpoint, () => { server.removeListener('error', rej); res(); }); });
  return {
    endpoint,
    stopped: () => stoppedFlag,
    close: async () => {
      await new Promise<void>((res) => { server.close(() => res()); if (!server.listening) res(); });
      if (process.platform !== 'win32') await fs.rm(endpoint, { force: true }).catch(() => undefined);
    },
  };
}
