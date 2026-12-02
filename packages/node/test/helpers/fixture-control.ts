import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import process from 'node:process';
import { controlEndpoint } from '../../src/control.js';

/**
 * Fixture control endpoint: derived with the product's own per-platform naming (Unix socket file
 * `<resolvedDataDir>/ctl-<12hex>.sock`, Windows named pipe `\\.\pipe\<product>-<16hex>`) under a
 * fixture-only product prefix. A filesystem path such as `<dir>/ctl-<id>.sock` is only a listenable
 * endpoint on Unix; on Windows it becomes an invalid pipe name (`listen EACCES`).
 */
export const fixtureEndpoint = (dataDir: string, instanceId: string): string =>
  controlEndpoint(dataDir, instanceId, 'helmx-node-fixture');

/**
 * Control server fixture: supports `status`, delayed `stop` (`slowStopMs` >200ms), and `upgrade`
 * replies to verify launcher shutdown awaiting and upgrade/status control contracts.
 */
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
  const server = net.createServer((socket) => {
    let buffer = '';
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const nl = buffer.indexOf('\n');
      if (nl === -1) return;
      const line = buffer.slice(0, nl).trim();
      buffer = '';
      let request: { type?: unknown; instanceId?: unknown };
      try {
        request = JSON.parse(line) as { type?: unknown; instanceId?: unknown };
      } catch {
        socket.end('{"ok":false,"error":"bad_request"}\n');
        return;
      }
      if (request.instanceId !== options.instanceId) {
        socket.end('{"ok":false,"error":"instance_mismatch"}\n');
        return;
      }
      if (request.type === 'status') {
        socket.end(
          `${JSON.stringify({
            ok: true,
            pid: process.pid,
            instanceId: options.instanceId,
            state: 'registered',
            ...(options.statusVersion !== undefined ? { version: options.statusVersion } : {}),
          })}\n`,
        );
        return;
      }
      if (request.type === 'stop') {
        setTimeout(
          () => {
            stoppedFlag = true;
            socket.end(`${JSON.stringify({ ok: true, pid: process.pid, instanceId: options.instanceId, state: 'stopping' })}\n`, () => {
              socket.destroy();
              server.close(() => undefined);
            });
          },
          options.slowStopMs ?? 0,
        );
        return;
      }
      if (request.type === 'upgrade') {
        socket.end(
          `${JSON.stringify({
            ok: true,
            pid: process.pid,
            instanceId: options.instanceId,
            state: 'starting',
            ...(options.upgradeResult === null ? {} : { result: options.upgradeResult ?? { foo: 'bar' } }),
          })}\n`,
        );
        return;
      }
      socket.end('{"ok":false,"error":"unknown_command"}\n');
    });
    socket.on('error', () => socket.destroy());
  });
  if (process.platform !== 'win32') {
    await fs.mkdir(path.dirname(endpoint), { recursive: true });
  }
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(endpoint, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  return {
    endpoint,
    stopped: () => stoppedFlag,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        if (!server.listening) resolve();
      });
      if (process.platform !== 'win32') {
        await fs.rm(endpoint, { force: true }).catch(() => undefined);
      }
    },
  };
}
