// @test-isolation: process
/**
 * Isolated self-signal tests for `helmx-node` (`SIGINT` Ctrl+C connect & `SIGTERM` launcher shutdown).
 * Kept in one process-isolated file because tests fire `process.kill(process.pid, ...)`.
 * POSIX only: Windows has no self-signalling (`process.kill(process.pid, ...)` terminates the process
 * immediately instead of emitting a signal event).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import process from 'node:process';
import { WebSocket, WebSocketServer } from 'ws';
import { createBirpc } from 'birpc';
import { makeTempDir as tempDir, waitFor } from '@helmx/test-kit/node';
import { bindIdentityFromJoinToken } from '../src/daemon/index.js';
import { runNodeCli } from '../src/cli.js';
import { sanitizedHostEnv } from './helpers/sanitized-env.js';
import { startFixtureControl } from './helpers/fixture-control.js';

async function startMinimalHub(expectedToken: string): Promise<{ url: string; close(): Promise<void> }> {
  const server = http.createServer((_req, res) => {
    res.writeHead(404).end();
  });
  const wss = new WebSocketServer({ noServer: true });
  const sockets = new Set<WebSocket>();
  server.on('upgrade', (req, socket, head) => {
    if (!(req.url ?? '').startsWith('/ws/node')) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.add(ws);
      ws.once('close', () => sockets.delete(ws));
      createBirpc(
        {
          register: (input: { nodeId: string; token: string }) =>
            input.token === expectedToken ? { ok: true, heartbeatMs: 60_000 } : { ok: false, heartbeatMs: 0 },
          heartbeat: () => true,
          onEnvExecOutput: () => {},
        },
        {
          post: (data) => {
            if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(data));
          },
          on: (callback) => {
            ws.on('message', (raw) => {
              const text = typeof raw === 'string' ? raw : Buffer.from(raw as ArrayBuffer).toString('utf8');
              try {
                const parsed: unknown = JSON.parse(text);
                if (parsed !== null && typeof parsed === 'object') callback(parsed);
              } catch {
                // Ignore non-JSON frames.
              }
            });
          },
          serialize: (data) => data,
          deserialize: (data) => data as never,
        },
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address !== null && typeof address === 'object');
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        for (const ws of sockets) ws.close();
        wss.close(() => undefined);
        server.close(() => resolve());
      }),
  };
}

test('connect foreground prints connecting before registration, ready state after, and exits cleanly on Ctrl+C', {
  timeout: 60_000,
  skip: process.platform === 'win32' ? 'Windows self-SIGINT terminates the process (no SIGINT event); Ctrl+C handler needs a real console signal' : false,
}, async (t) => {
  const dir = await tempDir('helmx-review-connect-');
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }, { timeout: 60_000 });
  const hub = await startMinimalHub('rev-conn:s');
  t.after(async () => {
    await hub.close();
  }, { timeout: 60_000 });
  const outputs: string[] = [];
  let out = '';
  let err = '';
  const code = await runNodeCli(['connect', hub.url, '--token', 'rev-conn:s', '--data-dir', dir], {
    env: sanitizedHostEnv(),
    out: (text) => {
      out += text;
      outputs.push(text);
      // After registered banner prints, simulate Ctrl+C (forwardSignals handles cleanup)
      if (text.includes('registered')) {
        setTimeout(() => process.kill(process.pid, 'SIGINT'), 50);
      }
    },
    err: (text) => {
      err += text;
    },
  });
  assert.equal(code, 0, `${err}\n${out}`);
  assert.match(outputs[0] ?? '', /connecting/, 'first line must say connecting rather than connected');
  assert.ok(outputs.some((text) => text.includes('registered and ready')));
  assert.ok(!outputs.some((text) => text.includes('connected ')), 'must not print bogus connected status');
});

test('launcher shutdown awaits slow stop replies (>200ms) before returning', {
  timeout: 60_000,
  // Self-signals the test process to drive the launcher's SIGTERM handler. Windows has no signal delivery:
  // `process.kill(process.pid, 'SIGTERM')` terminates the whole test process immediately instead of
  // emitting a `SIGTERM` event (it would also silently cancel every test after this one).
  skip: process.platform === 'win32' ? 'POSIX self-SIGTERM delivery; Windows kill() terminates the process without a signal event' : false,
}, async (t) => {
  const dir = await tempDir('helmx-handoff-slowstop-');
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }, { timeout: 60_000 });
  await bindIdentityFromJoinToken(dir, 'slow-stop:s', 'http://127.0.0.1:1');
  // Delay must exceed poll slack + old hardcoded 200ms timeout: use 700ms so fire-and-forget
  // would exit early around ~450ms while awaiting shutdown completes after >=700ms.
  const SLOW_MS = 700;
  let control: Awaited<ReturnType<typeof startFixtureControl>> | undefined;
  t.after(async () => {
    await control?.close();
  }, { timeout: 60_000 });

  let stdout = '';
  const launcherPromise = runNodeCli(['start', '--data-dir', dir], {
    // Strip host control/identity env so foreground start runs as launcher without bogus control env.
    env: sanitizedHostEnv(),
    launcherPollMs: 50,
    out: (text) => (stdout += text),
    // Current test process stands in for the daemon until fixture acknowledges stop.
    isAlive: (pid) => pid === process.pid && !(control?.stopped() ?? false),
    spawnDaemon: async (options) => {
      control = await startFixtureControl({
        dataDir: dir,
        instanceId: options.instanceId,
        endpointOverride: options.endpoint,
        slowStopMs: SLOW_MS,
      });
      return { pid: process.pid, readyState: 'registered', logPath: path.join(dir, 'node.log') };
    },
  });

  // Wait until launcher prints startup banner and registers signal handlers (non-json mode).
  await waitFor(() => stdout.includes('launcher'), { timeoutMs: 15_000, intervalMs: 50, message: 'launcher startup message' });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const sigtermAt = Date.now();
  process.kill(process.pid, 'SIGTERM');
  const code = await launcherPromise;
  const returnedAt = Date.now();

  assert.ok(control?.stopped(), 'fixture must have replied to stop');
  assert.ok(
    returnedAt - sigtermAt >= SLOW_MS - 200,
    `launcher exited before slow stop settled (${returnedAt - sigtermAt}ms < ${SLOW_MS - 200}ms)`,
  );
  assert.equal(code, 0);
  // Shutdown chain performs CAS cleanup removing pid file.
  assert.equal(await fs.stat(path.join(dir, 'node.pid')).then(() => true, () => false), false, 'pid file should be CAS-cleaned');
});
