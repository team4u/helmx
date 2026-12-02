/**
 * Acceptance review tests for `helmx-node` CLI background control (portable control IPC contract).
 *
 * Exercises real multi-process lifecycles: detached daemon child processes (stdio IPC readiness +
 * persistent control UDS) and a real Hub fixture (`http.Server` + `WebSocketServer` + `birpc`).
 * Dedicated CLI subprocess cases verify cross-process control while in-process entry calls pinpoint
 * edge conditions.
 *
 * Covers:
 * 1. `start -d` / `stop` / `status` / `restart` end-to-end: `state=registered` originates strictly
 *    from a genuine Hub ACK, `stop` terminates the process and removes PID files, and `status`
 *    truthfully reports `unknown` with diagnostics;
 * 2. Security boundaries: no tokens in argv/env, unknown instance nonces rejected without killing
 *    processes, unreachable control channel with live PID fails explicitly while preserving PID files,
 *    and duplicate starts reject;
 * 3. Honest failures: spawn failure and immediate child exit never report false success; new `node.pid`
 *    schema validation;
 * 4. `service`: prefers compiled `dist/` entry and prompts `pnpm build` when missing.
 */
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { makeTempDir as tempDir, waitFor as kitWaitFor } from '@helmx/test-kit/node';
import { WebSocket, WebSocketServer } from 'ws';
import { createBirpc } from 'birpc';
import type { EnvExecOutputEvent } from '@helmx/protocol';
import { sanitizedHostEnv } from './helpers/sanitized-env.js';
import { controlEndpoint, controlRequest } from '../src/control.js';
import { bindIdentityFromJoinToken } from '../src/daemon/index.js';
import { getNodeVersion, writeCurrentRelease } from '../src/daemon/upgrader.js';
import {
  classifyFaultIsolation,
  defaultSpawnDaemon,
  extractDataDirArg,
  isDirectRun,
  runNodeCli,
  runNodeCliEntry,
  type NodeCliIo,
} from '../src/cli.js';
import {
  getNodeServiceStatus,
  installNodeService,
  renderServiceSpec,
  uninstallNodeService,
  type ServiceExec,
} from '../src/daemon/service.js';

interface Captured {
  out: string;
  err: string;
  code: number;
}

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const SRC_CLI_ENTRY = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const DIST_CLI_ENTRY = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const USE_DIST_CLI =
  existsSync(DIST_CLI_ENTRY) &&
  existsSync(path.join(REPO_ROOT, 'packages/protocol/dist/index.js')) &&
  existsSync(path.join(REPO_ROOT, 'packages/env-io/dist/index.js')) &&
  statSync(DIST_CLI_ENTRY).mtimeMs >= statSync(SRC_CLI_ENTRY).mtimeMs;

/**
 * When compiled `dist/cli.js` is built and fresh, spawn background daemons via plain Node instead
 * of tsx to eliminate ~1.5s tsx loader startup per daemon spawn; fall back to `src/cli.ts` + tsx
 * if dist is missing or older than `src/cli.ts`.
 */
const distAwareSpawnDaemon: NonNullable<NodeCliIo['spawnDaemon']> = (options) => {
  if (!USE_DIST_CLI || options.args[0] !== SRC_CLI_ENTRY) {
    return defaultSpawnDaemon(options);
  }
  return defaultSpawnDaemon({
    ...options,
    args: [DIST_CLI_ENTRY, ...options.args.slice(1)],
    execArgv: [],
  });
};

/** In-memory I/O entry; complements (and does not replace) standalone CLI child-process tests. */
async function runCli(argv: string[], io: Partial<NodeCliIo> = {}): Promise<Captured> {
  let out = '';
  let err = '';
  const code = await runNodeCli(argv, {
    // Strip host-managed HELMX_* variables so CLI startup reflects only test argv and node.json.
    env: sanitizedHostEnv(),
    out: (t) => (out += t),
    err: (t) => (err += t),
    ...(USE_DIST_CLI && io.spawnDaemon === undefined ? { spawnDaemon: distAwareSpawnDaemon } : {}),
    ...io,
  });
  return { out, err, code };
}

// ---------------------------------------------------------------------------
// Hub fixture: real http.Server + WebSocketServer + birpc
// ---------------------------------------------------------------------------

interface HubFixture {
  url: string;
  registrations: { nodeId: string; token: string }[];
  setExpectedToken(token: string): void;
  close(): Promise<void>;
}

async function startHubFixture(options: { expectedToken: string; reject?: boolean }): Promise<HubFixture> {
  const registrations: { nodeId: string; token: string }[] = [];
  let expectedToken = options.expectedToken;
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
      const local = {
        register(input: { nodeId: string; token: string }): { ok: boolean; heartbeatMs: number } {
          registrations.push({ nodeId: input.nodeId, token: input.token });
          if (options.reject || input.token !== expectedToken) {
            setTimeout(() => {
              if (ws.readyState === WebSocket.OPEN) {
                ws.close(4003, 'invalid token');
              }
            }, 30);
            return { ok: false, heartbeatMs: 0 };
          }
          return { ok: true, heartbeatMs: 60_000 };
        },
        heartbeat(): boolean {
          return true;
        },
        onEnvExecOutput(_event: EnvExecOutputEvent): void {
          // Env forwarding is not exercised in this suite.
        },
      };
      const rpc = createBirpc(local, {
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
      });
      void rpc;
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address !== null && typeof address === 'object');
  return {
    url: `http://127.0.0.1:${address.port}`,
    registrations,
    setExpectedToken(next: string) {
      expectedToken = next;
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const ws of sockets) ws.close();
        wss.close(() => undefined);
        server.close(() => resolve());
      }),
  };
}

const TSX_TSCONFIG_PATH = path.join(REPO_ROOT, 'tsconfig.dev.json');

/** Probe child liveness via `process.kill(pid, 0)`. */
const realIsAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Poll until condition holds (supports async predicates), failing explicitly on timeout. */
const waitFor = (condition: () => boolean | Promise<boolean>, timeoutMs: number, what: string): Promise<void> =>
  kitWaitFor(condition, { timeoutMs, intervalMs: 25, message: `wait timed out: ${what}` });

// ---------------------------------------------------------------------------
// 1. End-to-end: start -d / status / stop / restart (real multi-process + Hub)
// ---------------------------------------------------------------------------

describe('node-cli-review', { concurrency: 2, timeout: 60_000 }, () => {
/** Control endpoint shape per platform: `<resolvedDataDir>/ctl-<12hex>.sock` (`0600`) on Unix, Windows named pipe on win32. */
const assertControlEndpointShape = async (endpoint: string, dataDir: string): Promise<void> => {
  if (process.platform === 'win32') {
    assert.match(endpoint, /^\\\\\.\\pipe\\helmx-node-[0-9a-f]{16}$/);
    return;
  }
  assert.equal(path.dirname(endpoint), path.resolve(dataDir), 'Unix control socket must reside inside dataDir');
  assert.match(path.basename(endpoint), /^ctl-[0-9a-f]{12}\.sock$/);
  const sockStat = await fs.stat(endpoint);
  assert.equal(sockStat.mode & 0o777, 0o600, 'Unix control socket must have 0600 permissions');
};

/** Spawn a tiny process to bind a Unix socket and SIGKILL it so a genuine dead socket remains on disk. */
const createDeadUnixSocket = async (sockPath: string): Promise<number> => {
  await fs.mkdir(path.dirname(sockPath), { recursive: true });
  const child = spawn(
    process.execPath,
    [
      '-e',
      'const net = require("node:net"); const s = net.createServer(); s.listen(process.argv[1], () => { console.log("READY"); });',
      sockPath,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  await new Promise<void>((resolve, reject) => {
    let out = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
      if (out.includes('READY')) resolve();
    });
    child.once('error', reject);
    child.once('exit', (code) => {
      if (!out.includes('READY')) reject(new Error(`dead-socket helper exited early (code=${code})`));
    });
  });
  const pid = child.pid!;
  child.kill('SIGKILL');
  await new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else child.once('exit', () => resolve());
  });
  return pid;
};

/** The control endpoint must refuse connections once its daemon is gone (socket removed on Unix, pipe closed on Windows). */
const controlEndpointClosed = (record: { endpoint: string; instanceId: string }): (() => Promise<boolean>) =>
  async () => (await controlRequest(record.endpoint, { type: 'status', instanceId: record.instanceId })) === null;

test('three independent CLI child processes start -d / status / stop: registered comes from genuine ACK, 0600 pid & socket created (named pipe on Windows), stop cleans up cleanly', { timeout: 60_000 }, async (t) => {
  const dir = await tempDir('helmx-review-lifecycle-');
  const hub = await startHubFixture({ expectedToken: 'rev-lc:s3cret' });
  t.after(async () => {
    await runCli(['stop', '--data-dir', dir, '--json']).catch(() => undefined);
    await hub.close();
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }, { timeout: 60_000 });
  await bindIdentityFromJoinToken(dir, 'rev-lc:s3cret', hub.url);

  const tsxLoader = USE_DIST_CLI ? '' : import.meta.resolve('tsx');
  const childCli = (args: string[]): Promise<Captured> =>
    new Promise((resolve, reject) => {
      const cliArgs = USE_DIST_CLI
        ? [DIST_CLI_ENTRY, ...args, '--data-dir', dir, '--json']
        : ['--import', tsxLoader, SRC_CLI_ENTRY, ...args, '--data-dir', dir, '--json'];
      const child = spawn(
        process.execPath,
        cliArgs,
        {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...sanitizedHostEnv(), ...(USE_DIST_CLI ? {} : { TSX_TSCONFIG_PATH }), HELMX_HUB_URL: hub.url },
        },
      );
      let out = '';
      let err = '';
      child.stdout.on('data', (chunk) => { out += chunk.toString(); });
      child.stderr.on('data', (chunk) => { err += chunk.toString(); });
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error('CLI child process did not exit within budget'));
      }, 20_000);
      child.once('error', (error) => { clearTimeout(timer); reject(error); });
      child.once('close', (code) => { clearTimeout(timer); resolve({ code: code ?? 1, out, err }); });
    });

  // CLI process 1: background start
  const start = await childCli(['start', '-d']);
  assert.equal(start.code, 0, start.err);
  const payload = JSON.parse(start.out) as { ok: boolean; pid: number; state: string; logPath: string };
  assert.equal(payload.ok, true);
  assert.ok(payload.pid > 0);
  assert.equal(payload.state, 'registered', 'state must come from real registration ACK when Hub is reachable');

  // Hub received registration
  await waitFor(() => hub.registrations.length >= 1, 10_000, 'Hub receives registration');

  // node.pid new contract: pid + instanceId + endpoint, 0600
  const record = JSON.parse(await fs.readFile(path.join(dir, 'node.pid'), 'utf8')) as {
    pid: number;
    instanceId: string;
    endpoint: string;
  };
  assert.equal(record.pid, payload.pid);
  assert.match(record.instanceId, /^[0-9a-f]{32}$/);
  const pidStat = await fs.stat(path.join(dir, 'node.pid'));
  // Skip 0600 mode check on Windows (NTFS uses ACLs instead of POSIX modes).
  if (process.platform !== 'win32') assert.equal(pidStat.mode & 0o777, 0o600);
  assert.ok(realIsAlive(record.pid), 'daemon should genuinely be alive');

  // Control endpoint exists: a socket file inside dataDir on Unix (Windows named pipes have no filesystem entry; the
  // `status` round trip below proves the pipe is serving instead).
  if (process.platform !== 'win32') {
    await waitFor(() => fs.stat(record.endpoint).then(() => true, () => false), 5_000, 'control socket created');
  }
  await assertControlEndpointShape(record.endpoint, dir);

  // CLI process 2: status reports actual live running state
  const status = await childCli(['status']);
  assert.equal(status.code, 0, status.err);
  const statusPayload = JSON.parse(status.out) as { pid: number; pidAlive: boolean; state: string };
  assert.equal(statusPayload.pid, record.pid);
  assert.equal(statusPayload.pidAlive, true);
  assert.equal(statusPayload.state, 'registered');

  // CLI process 3: stop requests graceful cleanup via IPC and verifies pid/socket removal
  const stop = await childCli(['stop']);
  assert.equal(stop.code, 0, stop.err);
  assert.equal(JSON.parse(stop.out).outcome, 'stopped');
  assert.equal(realIsAlive(record.pid), false, 'process should actually exit via control-channel stop');
  await assert.rejects(fs.stat(path.join(dir, 'node.pid')), { code: 'ENOENT' });
  // Socket file removed on Unix; on every platform the endpoint itself must stop answering.
  if (process.platform !== 'win32') {
    await waitFor(() => fs.stat(record.endpoint).then(() => false, () => true), 5_000, 'control socket should be removed');
  }
  await waitFor(controlEndpointClosed(record), 5_000, 'control endpoint should be closed after stop');

  // status after stop shows no running background daemon
  const after = await runCli(['status', '--data-dir', dir, '--json']);
  const afterPayload = JSON.parse(after.out) as { pid: number | null; pidAlive: boolean };
  assert.equal(afterPayload.pid, null);
  assert.equal(afterPayload.pidAlive, false);
});

test('restart: old instance exits cleanly over control channel and new instance registers', { timeout: 60_000 }, async (t) => {
  const dir = await tempDir('helmx-review-restart-');
  t.after(async () => {
    await runCli(['stop', '--data-dir', dir, '--json']).catch(() => undefined);
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }, { timeout: 60_000 });
  const hub = await startHubFixture({ expectedToken: 'rev-rst:s' });
  t.after(async () => {
    await hub.close();
  }, { timeout: 60_000 });
  await bindIdentityFromJoinToken(dir, 'rev-rst:s', hub.url);

  const first = await runCli(['start', '-d', '--data-dir', dir, '--json']);
  assert.equal(first.code, 0, first.err);
  const firstPid = (JSON.parse(first.out) as { pid: number }).pid;

  const restarted = await runCli(['restart', '--data-dir', dir, '--json']);
  assert.equal(restarted.code, 0, restarted.err);
  const payload = JSON.parse(restarted.out) as { ok: boolean; pid: number; previousPid: number; state: string };
  assert.equal(payload.ok, true);
  assert.equal(payload.previousPid, firstPid);
  assert.notEqual(payload.pid, firstPid);
  assert.equal(payload.state, 'registered');
  assert.equal(realIsAlive(firstPid), false, 'old process should have exited');
  assert.ok(realIsAlive(payload.pid), 'new process should be alive');

  // After restart old socket is removed and new socket responds
  const status = await runCli(['status', '--data-dir', dir, '--json']);
  const statusPayload = JSON.parse(status.out) as { pid: number; state: string };
  assert.equal(statusPayload.pid, payload.pid);
  assert.equal(statusPayload.state, 'registered');
});

test('start -d --token and restart --token rotate credentials and replace verified running daemon', { timeout: 60_000 }, async (t) => {
  const dir = await tempDir('helmx-review-rotate-');
  t.after(async () => {
    await runCli(['stop', '--data-dir', dir, '--json']).catch(() => undefined);
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }, { timeout: 60_000 });
  const hub = await startHubFixture({ expectedToken: 'rot-node:tok-1' });
  t.after(async () => {
    await hub.close();
  }, { timeout: 60_000 });

  // 1. Initial start -d --hub --token binds and starts
  const first = await runCli(['start', '-d', '--hub', hub.url, '--token', 'rot-node:tok-1', '--data-dir', dir, '--json']);
  assert.equal(first.code, 0, first.err);
  const firstPayload = JSON.parse(first.out) as { ok: boolean; pid: number; state: string };
  assert.equal(firstPayload.ok, true);
  assert.equal(firstPayload.state, 'registered');

  // 2. Cross-nodeId token must fail before touching the live daemon
  const crossNode = await runCli(['start', '-d', '--hub', hub.url, '--token', 'other-node:tok-x', '--data-dir', dir, '--json']);
  assert.equal(crossNode.code, 1);
  assert.ok(realIsAlive(firstPayload.pid), 'rejected cross-nodeId token bind must leave running daemon intact');

  // 3. start -d --hub --token <newToken> replaces the running daemon seamlessly instead of failing with already_running
  hub.setExpectedToken('rot-node:tok-2');
  const rotatedStart = await runCli(['start', '-d', '--hub', hub.url, '--token', 'rot-node:tok-2', '--data-dir', dir, '--json']);
  assert.equal(rotatedStart.code, 0, rotatedStart.err);
  const rotatedStartPayload = JSON.parse(rotatedStart.out) as { ok: boolean; pid: number; previousPid?: number; state: string };
  assert.equal(rotatedStartPayload.ok, true);
  assert.equal(rotatedStartPayload.previousPid, firstPayload.pid);
  assert.notEqual(rotatedStartPayload.pid, firstPayload.pid);
  assert.equal(rotatedStartPayload.state, 'registered');
  assert.equal(realIsAlive(firstPayload.pid), false, 'previous daemon must stop when token is rotated via start -d --token');
  assert.ok(realIsAlive(rotatedStartPayload.pid));

  // 4. restart --token <newToken> also rotates token while reusing bound hubUrl
  hub.setExpectedToken('rot-node:tok-3');
  const rotatedRestart = await runCli(['restart', '--token', 'rot-node:tok-3', '--data-dir', dir, '--json']);
  assert.equal(rotatedRestart.code, 0, rotatedRestart.err);
  const rotatedRestartPayload = JSON.parse(rotatedRestart.out) as { ok: boolean; pid: number; previousPid?: number; state: string };
  assert.equal(rotatedRestartPayload.ok, true);
  assert.equal(rotatedRestartPayload.previousPid, rotatedStartPayload.pid);
  assert.notEqual(rotatedRestartPayload.pid, rotatedStartPayload.pid);
  assert.equal(rotatedRestartPayload.state, 'registered');
  assert.equal(realIsAlive(rotatedStartPayload.pid), false);
  assert.ok(realIsAlive(rotatedRestartPayload.pid));

  assert.deepEqual(
    hub.registrations.map((r) => r.token),
    ['rot-node:tok-1', 'rot-node:tok-2', 'rot-node:tok-3'],
  );
});

test('start -d reports state=starting truthfully when Hub is unreachable without claiming registered', { timeout: 60_000 }, async (t) => {
  const dir = await tempDir('helmx-review-startd-offline-');
  t.after(async () => {
    await runCli(['stop', '--data-dir', dir, '--json']).catch(() => undefined);
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }, { timeout: 60_000 });
  // Nothing listens on 127.0.0.1:1 (daemon keeps backing off and retrying)
  await bindIdentityFromJoinToken(dir, 'rev-off:s', 'http://127.0.0.1:1');

  const r = await runCli(['start', '-d', '--data-dir', dir, '--json'], { readyTimeoutMs: 2_000 });
  assert.equal(r.code, 0, r.err);
  const payload = JSON.parse(r.out) as { ok: boolean; pid: number; state: string; message: string };
  assert.equal(payload.ok, true);
  assert.equal(payload.state, 'starting');
  assert.match(payload.message, /not yet complete/);
  assert.ok(realIsAlive(payload.pid), 'daemon should remain alive and reconnect while offline');

  // status also reports starting
  const status = await runCli(['status', '--data-dir', dir, '--json']);
  const statusPayload = JSON.parse(status.out) as { state: string };
  assert.equal(statusPayload.state, 'starting');
});

// ---------------------------------------------------------------------------
// 2. Security boundaries: no token in argv/env, unknown nonce rejection, keep pid when unreachable, reject duplicate start
// ---------------------------------------------------------------------------

test('start -d passes no token in argv or env; child argv contains only start --data-dir [--hub]', { timeout: 60_000 }, async (t) => {
  const dir = await tempDir('helmx-review-notoken-');
  t.after(async () => {
    await runCli(['stop', '--data-dir', dir, '--json']).catch(() => undefined);
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }, { timeout: 60_000 });
  const hub = await startHubFixture({ expectedToken: 'rev-nt:s3cret' });
  t.after(async () => {
    await hub.close();
  }, { timeout: 60_000 });
  await bindIdentityFromJoinToken(dir, 'rev-nt:s3cret', hub.url);

  let capturedEnv: NodeJS.ProcessEnv | undefined;
  let capturedArgs: readonly string[] = [];
  const wrappedSpawn: NonNullable<NodeCliIo['spawnDaemon']> = async (options) => {
    capturedEnv = options.env;
    capturedArgs = options.args;
    return await distAwareSpawnDaemon(options);
  };

  const r = await runCli(['start', '-d', '--data-dir', dir, '--json'], { spawnDaemon: wrappedSpawn });
  assert.equal(r.code, 0, r.err);
  // No token in argv: only CLI entry + start --data-dir <dir> (token read from node.json)
  assert.ok(!JSON.stringify(capturedArgs).includes('s3cret'), 'argv must not contain token secret');
  assert.ok(!JSON.stringify(capturedArgs).includes('rev-nt:'), 'argv must not contain token prefix');
  assert.ok(capturedArgs.includes('start'));
  assert.ok(capturedArgs.includes(dir));
  // No token in env (instanceId/endpoint are local control metadata)
  assert.ok(!JSON.stringify(capturedEnv ?? {}).includes('s3cret'), 'env must not contain token secret');
  assert.ok((capturedEnv?.['HELMX_NODE_INSTANCE_ID'] ?? '').length >= 16, 'instanceId passed via env');
  assert.ok((capturedEnv?.['HELMX_NODE_CONTROL_ENDPOINT'] ?? '').length > 0, 'endpoint passed via env');
});

test('control channel rejects unknown instance nonce without harming unrelated processes and preserves pid file', { timeout: 60_000 }, async (t) => {
  const dir = await tempDir('helmx-review-nonce-');
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }, { timeout: 60_000 });
  const hub = await startHubFixture({ expectedToken: 'rev-nonce:s' });
  t.after(async () => {
    await hub.close();
  }, { timeout: 60_000 });
  await bindIdentityFromJoinToken(dir, 'rev-nonce:s', hub.url);

  const start = await runCli(['start', '-d', '--data-dir', dir, '--json']);
  assert.equal(start.code, 0, start.err);
  const pid = (JSON.parse(start.out) as { pid: number }).pid;
  const record = JSON.parse(await fs.readFile(path.join(dir, 'node.pid'), 'utf8')) as {
    pid: number;
    instanceId: string;
    endpoint: string;
  };

  // Stop sent directly to real control endpoint with wrong nonce must reject with instance_mismatch without harming process
  const hostile = await new Promise<{ ok: boolean; error?: string } | null>((resolve) => {
    let buffer = '';
    const socket = net.connect(record.endpoint);
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(null);
    }, 5_000);
    socket.on('connect', () => socket.write(`${JSON.stringify({ type: 'stop', instanceId: 'deadbeef'.repeat(4) })}\n`));
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const nl = buffer.indexOf('\n');
      if (nl === -1) return;
      clearTimeout(timer);
      try {
        resolve(JSON.parse(buffer.slice(0, nl)) as { ok: boolean; error?: string });
      } catch {
        resolve(null);
      }
      socket.destroy();
    });
    socket.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
  });
  assert.ok(hostile !== null, 'control endpoint should respond');
  assert.equal(hostile!.ok, false);
  assert.equal(hostile!.error, 'instance_mismatch');
  await waitFor(() => realIsAlive(pid), 2_000, 'process must stay alive on wrong nonce');

  // pid file remains intact and legitimate stop still works
  const stop = await runCli(['stop', '--data-dir', dir, '--json']);
  assert.equal(stop.code, 0, stop.err);
  assert.equal(realIsAlive(pid), false);
});

test('duplicate start is rejected after control channel verification (already_running)', { timeout: 60_000 }, async (t) => {
  const dir = await tempDir('helmx-review-dup-');
  t.after(async () => {
    await runCli(['stop', '--data-dir', dir, '--json']).catch(() => undefined);
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }, { timeout: 60_000 });
  const hub = await startHubFixture({ expectedToken: 'rev-dup:s' });
  t.after(async () => {
    await hub.close();
  }, { timeout: 60_000 });
  await bindIdentityFromJoinToken(dir, 'rev-dup:s', hub.url);

  const first = await runCli(['start', '-d', '--data-dir', dir, '--json']);
  assert.equal(first.code, 0, first.err);
  const pid = (JSON.parse(first.out) as { pid: number }).pid;

  const dup = await runCli(['start', '-d', '--data-dir', dir, '--json']);
  assert.equal(dup.code, 1);
  assert.equal(JSON.parse(dup.err).error.code, 'already_running');
  assert.ok(realIsAlive(pid), 'duplicate start attempt must not disrupt running instance');

  // Lock is released (subsequent stop works normally)
  const stop = await runCli(['stop', '--data-dir', dir, '--json']);
  assert.equal(stop.code, 0, stop.err);
});

test('unreachable control channel with live pid rejects both stop and start while keeping pid file', { timeout: 60_000 }, async (t) => {
  const dir = await tempDir('helmx-review-unreach-');
  t.after(async () => {
    // Cleanup removes dir since pid points to this live test process
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }, { timeout: 60_000 });
  await bindIdentityFromJoinToken(dir, 'rev-unreach:s', 'http://127.0.0.1:1');
  // Placeholder pid targeting current live test process with nonexistent socket endpoint
  const fakeEndpoint = path.join(dir, 'no-such.sock');
  await fs.writeFile(
    path.join(dir, 'node.pid'),
    JSON.stringify({ pid: process.pid, instanceId: 'a'.repeat(32), endpoint: fakeEndpoint }) + '\n',
    'utf8',
  );

  const stop = await runCli(['stop', '--data-dir', dir, '--json']);
  assert.equal(stop.code, 1);
  const stopEnvelope = JSON.parse(stop.err) as { error: { message: string } };
  assert.match(stopEnvelope.error.message, /control channel unreachable/);
  assert.match(stopEnvelope.error.message, /refusing to signal an unverified process/);
  assert.equal(await fs.stat(path.join(dir, 'node.pid')).then(() => true, () => false), true, 'pid file must be preserved');

  const start = await runCli(['start', '-d', '--data-dir', dir, '--json']);
  assert.equal(start.code, 1);
  const startEnvelope = JSON.parse(start.err) as { error: { message: string } };
  assert.match(startEnvelope.error.message, /control channel is unreachable|cannot verify identity safely/);
  assert.equal(await fs.stat(path.join(dir, 'node.pid')).then(() => true, () => false), true, 'pid file must be preserved');
});

test('dead pid: stop cleans up as stale and start recovers normally', { timeout: 60_000 }, async (t) => {
  const dir = await tempDir('helmx-review-stale-');
  t.after(async () => {
    await runCli(['stop', '--data-dir', dir, '--json']).catch(() => undefined);
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }, { timeout: 60_000 });
  // Obtain an exited pid via a short-lived child process
  const dead = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  const deadPid = await new Promise<number>((resolve) => {
    dead.once('exit', () => resolve(dead.pid ?? 0));
  });
  assert.ok(deadPid > 0);
  const fakeEndpoint = path.join(dir, 'no-such.sock');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, 'node.pid'),
    JSON.stringify({ pid: deadPid, instanceId: 'b'.repeat(32), endpoint: fakeEndpoint }) + '\n',
    'utf8',
  );

  const stop = await runCli(['stop', '--data-dir', dir, '--json']);
  assert.equal(stop.code, 0, stop.err);
  assert.equal(JSON.parse(stop.out).outcome, 'stale');
  assert.equal(await fs.stat(path.join(dir, 'node.pid')).then(() => true, () => false), false);
});

test('corrupt pid file and leftover start lock fail explicitly without silent removal', { timeout: 60_000 }, async (t) => {
  const dir = await tempDir('helmx-review-badpid-');
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }, { timeout: 60_000 });
  // Legacy plain-numeric pid file: invalid schema errors explicitly
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'node.pid'), '999999998\n', 'utf8');
  const legacy = await runCli(['stop', '--data-dir', dir, '--json']);
  assert.equal(legacy.code, 1);
  assert.match(JSON.parse(legacy.err).error.message, /invalid|corrupt/);
  assert.equal(await fs.stat(path.join(dir, 'node.pid')).then(() => true, () => false), true, 'must not silently remove');

  // Corrupt JSON
  await fs.writeFile(path.join(dir, 'node.pid'), '{broken', 'utf8');
  const broken = await runCli(['stop', '--data-dir', dir, '--json']);
  assert.equal(broken.code, 1);
  assert.match(JSON.parse(broken.err).error.message, /corrupt/);

  // Leftover start lock: explicit diagnostic without silent deletion; stop still respects existing corrupt pid
  await fs.writeFile(path.join(dir, 'node.start.lock'), '', 'utf8');
  const lockStop = await runCli(['stop', '--data-dir', dir, '--json']);
  assert.equal(lockStop.code, 1); // Corrupt pid file still causes explicit failure
  const hub = await startHubFixture({ expectedToken: 'rev-lock:s' });
  t.after(async () => {
    await hub.close();
  }, { timeout: 60_000 });
  await fs.rm(path.join(dir, 'node.pid'), { force: true });
  await bindIdentityFromJoinToken(dir, 'rev-lock:s', hub.url);
  const lockStart = await runCli(['start', '-d', '--data-dir', dir, '--json']);
  assert.equal(lockStart.code, 1);
  assert.match(JSON.parse(lockStart.err).error.message, /concurrent start conflict|node\.start\.lock/);
  assert.equal(await fs.stat(path.join(dir, 'node.start.lock')).then(() => true, () => false), true, 'leftover lock must not be silently removed');
});

// ---------------------------------------------------------------------------
// 3. Honest failures: spawn failure / immediate child exit / ready timeout
// ---------------------------------------------------------------------------

test('start -d fails explicitly on missing node binary without fake success', { timeout: 60_000 }, async (t) => {
  const dir = await tempDir('helmx-review-spawn-err-');
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }, { timeout: 60_000 });
  await bindIdentityFromJoinToken(dir, 'rev-spawn:s', 'http://127.0.0.1:1');
  const badSpawn: NonNullable<NodeCliIo['spawnDaemon']> = async (options) => {
    const { spawn } = await import('node:child_process');
    // Replace the real binary name (`node` or `node.exe`) with a missing sibling so spawn fails with ENOENT.
    const child = spawn(options.nodePath.replace(/node(\.exe)?$/, 'node-no-such-bin$1'), options.args, {
      detached: true,
      stdio: 'ignore',
    });
    const pid = await new Promise<number>((resolve, reject) => {
      child.once('error', (error) => reject(error));
      if (child.pid !== undefined) resolve(child.pid);
    });
    return { pid, readyState: 'starting', logPath: path.join(options.dataDir, 'node.log') };
  };
  const r = await runCli(['start', '-d', '--data-dir', dir, '--json'], { spawnDaemon: badSpawn });
  assert.equal(r.code, 1);
  assert.match(JSON.parse(r.err).error.message, /spawn|failed to start|ENOENT/);
  // No pid file written on failure
  assert.equal(await fs.stat(path.join(dir, 'node.pid')).then(() => true, () => false), false);
});

test('start -d fails with log tail on immediate child exit without writing pid', { timeout: 60_000 }, async (t) => {
  const dir = await tempDir('helmx-review-exit-');
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }, { timeout: 60_000 });
  await bindIdentityFromJoinToken(dir, 'rev-exit:s', 'http://127.0.0.1:1');
  // Use real defaultSpawnDaemon pointing to missing entry: child exits immediately before ready report
  const badEntry: NonNullable<NodeCliIo['spawnDaemon']> = async (options) => {
    const args = [...options.args];
    args[0] = path.join(options.dataDir, 'no-such-entry.js');
    return await defaultSpawnDaemon({
      ...options,
      args,
      execArgv: USE_DIST_CLI ? [] : options.execArgv,
      readyTimeoutMs: 5_000,
    });
  };
  const r = await runCli(['start', '-d', '--data-dir', dir, '--json'], {
    spawnDaemon: badEntry,
    readyTimeoutMs: 5_000,
  });
  assert.equal(r.code, 1);
  const message = JSON.parse(r.err).error.message as string;
  assert.ok(/exited immediately|did not report ready/.test(message), `should report immediate exit or ready timeout: ${message}`);
  assert.equal(await fs.stat(path.join(dir, 'node.pid')).then(() => true, () => false), false, 'immediate exit must not write pid');
});

test('start -d fails explicitly when node.log cannot be opened (blocked by directory)', { timeout: 60_000 }, async (t) => {
  const dir = await tempDir('helmx-review-logfail-');
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }, { timeout: 60_000 });
  const dataDir = path.join(dir, 'data');
  await fs.mkdir(dataDir, { recursive: true });
  // A directory named node.log blocks the log: POSIX fails at `open` (EISDIR) while Windows would open the
  // directory handle successfully, so the spawner must reject it explicitly before launching the daemon.
  await fs.mkdir(path.join(dataDir, 'node.log'), { recursive: true });
  await bindIdentityFromJoinToken(dataDir, 'rev-log:s', 'http://127.0.0.1:1');
  const r = await runCli(['start', '-d', '--data-dir', dataDir, '--json']);
  assert.equal(r.code, 1);
  assert.match(JSON.parse(r.err).error.message, /failed to open log file/);
});

// ---------------------------------------------------------------------------
// 4. Clean child IPC exit after startup (no orphan control socket or token leaks)
// ---------------------------------------------------------------------------

test('start -d clean start/stop leaves no orphan control socket and leaks no token into node.log', { timeout: 60_000 }, async (t) => {
  const dir = await tempDir('helmx-review-clean-');
  t.after(async () => {
    await runCli(['stop', '--data-dir', dir, '--json']).catch(() => undefined);
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }, { timeout: 60_000 });
  const hub = await startHubFixture({ expectedToken: 'rev-clean:s3cret-value' });
  t.after(async () => {
    await hub.close();
  }, { timeout: 60_000 });
  await bindIdentityFromJoinToken(dir, 'rev-clean:s3cret-value', hub.url);

  const start = await runCli(['start', '-d', '--data-dir', dir, '--json']);
  assert.equal(start.code, 0, start.err);
  const record = JSON.parse(await fs.readFile(path.join(dir, 'node.pid'), 'utf8')) as { endpoint: string; instanceId: string };
  const stop = await runCli(['stop', '--data-dir', dir, '--json']);
  assert.equal(stop.code, 0, stop.err);
  // Control socket for this instance is cleaned up (scoped so parallel tests do not interfere): the
  // socket file disappears on Unix and the endpoint refuses connections on every platform.
  if (process.platform !== 'win32') {
    await waitFor(() => fs.stat(record.endpoint).then(() => false, () => true), 5_000, 'control socket should be removed');
  }
  await waitFor(controlEndpointClosed(record), 5_000, 'control endpoint should be closed after stop');
  // Log must not leak token
  const log = await fs.readFile(path.join(dir, 'node.log'), 'utf8').catch(() => '');
  assert.ok(!log.includes('s3cret-value'), 'node.log must not contain token secret');
});

// ---------------------------------------------------------------------------
// 5. Service entry selection: compiled dist takes precedence; prompts pnpm build when missing
// ---------------------------------------------------------------------------

test('service install entry prefers dist and prompts pnpm build when running from source without dist', { timeout: 60_000 }, async (t) => {
  const dir = await tempDir('helmx-review-svc-entry-');
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }, { timeout: 60_000 });
  const { resolveServiceEntry } = await import('../src/cli.js');
  // Source entry without dist artifact in isolated temp dir -> explicit pnpm build prompt
  const pkgSrc = path.join(dir, 'pkg', 'src', 'cli.ts');
  await fs.mkdir(path.dirname(pkgSrc), { recursive: true });
  await fs.writeFile(pkgSrc, '', 'utf8');
  assert.throws(() => resolveServiceEntry(pkgSrc), /pnpm build|compiled artifact/);
  // Fabricated dist artifact exists -> returns dist path
  const distDir = path.join(dir, 'pkg', 'dist');
  await fs.mkdir(distDir, { recursive: true });
  const fakeDist = path.join(distDir, 'cli.js');
  await fs.writeFile(fakeDist, '', 'utf8');
  const resolved = resolveServiceEntry(pkgSrc);
  // resolveServiceEntry returns the native realpath, which expands 8.3 short names on Windows (CI TEMP is short-form).
  assert.equal(resolved, realpathSync.native(fakeDist));
  // serviceEntry override (CLI trusts injected path without existence probe)
  const r = await runCli(['service', 'status', '--data-dir', dir, '--json'], { serviceEntry: fakeDist });
  assert.equal(r.code, 0, r.err);
});

test('connect --once exits after single attempt and reports auth rejection truthfully', { timeout: 60_000 }, async (t) => {
  const dir = await tempDir('helmx-review-once-');
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }, { timeout: 60_000 });
  const hub = await startHubFixture({ expectedToken: 'right:s', reject: true });
  t.after(async () => {
    await hub.close();
  }, { timeout: 60_000 });
  const r = await runCli(['connect', hub.url, '--token', 'wrong:s', '--data-dir', dir, '--once', '--json']);
  assert.equal(r.code, 1);
  const payload = JSON.parse(r.out) as { ok: boolean; registered: boolean };
  assert.equal(payload.ok, false);
  assert.equal(payload.registered, false);
});

// ---------------------------------------------------------------------------
// 6. service: step-by-step verification with injected executor (zero host side effects via temp serviceHome)
// ---------------------------------------------------------------------------

const okExec: ServiceExec = {
  run: async () => ({ code: 0, stdout: 'active', stderr: '' }),
};
const failExec: ServiceExec = {
  run: async () => ({ code: 1, stdout: '', stderr: 'permission denied' }),
};

test('install places targetPath under temp serviceHome with zero host side effects', { timeout: 60_000 }, async (t) => {
  const dir = await tempDir('helmx-review-svc-');
  const home = await tempDir('helmx-review-svc-home-');
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(home, { recursive: true, force: true });
  }, { timeout: 60_000 });
  const cliEntry = path.join(dir, 'cli.js');
  const installed = await installNodeService(cliEntry, dir, {
    execCommand: okExec,
    platform: 'linux',
    serviceHome: home,
  });
  assert.equal(installed.ok, true, installed.message);
  assert.ok(installed.targetPath!.startsWith(home), `targetPath must fall inside serviceHome: ${installed.targetPath}`);
  assert.equal(
    await fs.stat(installed.targetPath!).then(() => true, () => false),
    true,
    'active platform unit file should be written',
  );

  const status = await getNodeServiceStatus(cliEntry, dir, { execCommand: okExec, platform: 'linux', serviceHome: home });
  assert.equal(status.installed, true);
  assert.equal(status.running, 'running');

  const uninstalled = await uninstallNodeService(cliEntry, dir, {
    execCommand: okExec,
    platform: 'linux',
    serviceHome: home,
  });
  assert.equal(uninstalled.ok, true, uninstalled.message);
  assert.equal(
    await fs.stat(installed.targetPath!).then(() => true, () => false),
    false,
    'active platform unit file should be deleted after uninstall',
  );
});

test('install fails explicitly when daemon-reload or registration fails and preserves config', { timeout: 60_000 }, async (t) => {
  const dir = await tempDir('helmx-review-svc-cmdfail-');
  const home = await tempDir('helmx-review-svc-cmdfail-home-');
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(home, { recursive: true, force: true });
  }, { timeout: 60_000 });
  const cliEntry = path.join(dir, 'cli.js');

  // daemon-reload failure (systemctl command fails)
  const reloadFail: ServiceExec = {
    run: async (_cmd, args) => {
      if (args.includes('daemon-reload')) return { code: 1, stdout: '', stderr: 'reload failed' };
      return { code: 0, stdout: 'active', stderr: '' };
    },
  };
  await assert.rejects(
    installNodeService(cliEntry, dir, { execCommand: reloadFail, platform: 'linux', serviceHome: home }),
    /daemon-reload|reload failed/,
  );
  // Staged config copy preserved for diagnosis and retry
  assert.equal(
    await fs.stat(path.join(dir, 'service', 'helmx-node.service')).then(() => true, () => false),
    true,
  );

  // Registration command failure
  await assert.rejects(
    installNodeService(cliEntry, dir, { execCommand: failExec, platform: 'linux', serviceHome: home }),
    /service registration|permission denied/,
  );
});

test('uninstall preserves configs and throws when deregistration fails instead of pretending uninstalled', { timeout: 60_000 }, async (t) => {
  const dir = await tempDir('helmx-review-svc-unfail-');
  const home = await tempDir('helmx-review-svc-unfail-home-');
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(home, { recursive: true, force: true });
  }, { timeout: 60_000 });
  const cliEntry = path.join(dir, 'cli.js');
  // Install cleanly first
  await installNodeService(cliEntry, dir, { execCommand: okExec, platform: 'linux', serviceHome: home });
  // Deregistration fails
  await assert.rejects(
    uninstallNodeService(cliEntry, dir, { execCommand: failExec, platform: 'linux', serviceHome: home }),
    /platform deregistration failed|permission denied/,
  );
  // Config files preserved (including active platform file)
  assert.equal(
    await fs.stat(path.join(home, '.config/systemd/user/helmx-node.service')).then(() => true, () => false),
    true,
  );
  assert.equal(
    await fs.stat(path.join(dir, 'service', 'helmx-node.service')).then(() => true, () => false),
    true,
  );
});

test('status distinguishes installed/running/unknown and diagnoses query failures explicitly', { timeout: 60_000 }, async (t) => {
  const dir = await tempDir('helmx-review-svc-status-');
  const home = await tempDir('helmx-review-svc-status-home-');
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(home, { recursive: true, force: true });
  }, { timeout: 60_000 });
  const cliEntry = path.join(dir, 'cli.js');

  // Not installed: installed=false even if status command says active
  const notInstalled = await getNodeServiceStatus(cliEntry, dir, {
    execCommand: okExec,
    platform: 'linux',
    serviceHome: home,
  });
  assert.equal(notInstalled.installed, false);
  assert.match(notInstalled.detail ?? '', /active unit file is missing/);

  // Installed + active -> running
  await installNodeService(cliEntry, dir, { execCommand: okExec, platform: 'linux', serviceHome: home });
  const running = await getNodeServiceStatus(cliEntry, dir, { execCommand: okExec, platform: 'linux', serviceHome: home });
  assert.equal(running.installed, true);
  assert.equal(running.running, 'running');

  // Installed + inactive -> stopped
  const inactiveExec: ServiceExec = {
    run: async () => ({ code: 3, stdout: 'inactive', stderr: '' }),
  };
  const stoppedStatus = await getNodeServiceStatus(cliEntry, dir, {
    execCommand: inactiveExec,
    platform: 'linux',
    serviceHome: home,
  });
  assert.equal(stoppedStatus.installed, true);
  assert.equal(stoppedStatus.running, 'stopped');

  // Query command fails -> unknown + explicit diagnostic
  const brokenExec: ServiceExec = {
    run: async () => ({ code: null, stdout: '', stderr: 'systemctl: command not found' }),
  };
  const unknownStatus = await getNodeServiceStatus(cliEntry, dir, {
    execCommand: brokenExec,
    platform: 'linux',
    serviceHome: home,
  });
  assert.equal(unknownStatus.installed, true);
  assert.equal(unknownStatus.running, 'unknown');
  assert.match(unknownStatus.detail ?? '', /status query command failed/);
});

test('installNodeService snapshots caller PATH and getNodeServiceStatus reads it back from disk', { timeout: 60_000 }, async (t) => {
  const dir = await tempDir('helmx-review-svc-path-');
  const home = await tempDir('helmx-review-svc-path-home-');
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(home, { recursive: true, force: true });
  }, { timeout: 60_000 });
  const cliEntry = path.join(dir, 'cli.js');
  const customPath = '/opt/custom tools/bin:/usr/local/bin:/usr/bin';

  const installed = await installNodeService(cliEntry, dir, {
    execCommand: okExec,
    platform: 'linux',
    nodePath: '/usr/bin/node',
    env: { PATH: customPath },
    serviceHome: home,
  });
  assert.equal(installed.ok, true);
  assert.equal(installed.nodePath, '/usr/bin/node');
  assert.equal(installed.envPath, customPath);
  assert.ok(installed.content.includes(`Environment="PATH=${customPath}"`));

  const status = await getNodeServiceStatus(cliEntry, dir, {
    execCommand: okExec,
    platform: 'linux',
    serviceHome: home,
    env: { PATH: '/ignored\nbad' },
  });
  assert.equal(status.installed, true);
  assert.equal(status.envPath, customPath);
});

test('service install requires bound identity unless --token is passed, and rejects --token/--hub on uninstall/status', { timeout: 60_000 }, async (t) => {
  const dir = await tempDir('helmx-review-svc-unbound-');
  const home = await tempDir('helmx-review-svc-unbound-home-');
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(home, { recursive: true, force: true });
  }, { timeout: 60_000 });
  const cliEntry = path.join(dir, 'cli.js');
  await fs.writeFile(cliEntry, '', 'utf8');
  let execCalls = 0;
  const execCommand: ServiceExec = {
    run: async () => {
      execCalls += 1;
      return { code: 0, stdout: '', stderr: '' };
    },
  };

  const missing = await runCli(['service', 'install', '--data-dir', dir, '--json'], {
    serviceEntry: cliEntry,
    serviceOptions: { platform: 'linux', serviceHome: home, execCommand },
  });
  assert.equal(missing.code, 1);
  assert.equal(JSON.parse(missing.err).error.code, 'missing_identity');
  assert.equal(execCalls, 0, 'must not invoke OS service commands when identity is unbound');

  for (const sub of ['uninstall', 'status']) {
    for (const flag of ['--token', '--hub']) {
      const bad = await runCli(['service', sub, flag, 'val', '--data-dir', dir, '--json'], { serviceEntry: cliEntry });
      assert.equal(bad.code, 1);
      assert.equal(JSON.parse(bad.err).error.code, 'usage_error');
    }
  }
});

test('service install --hub --token performs one-step preflight registration, omits secrets/--hub from unit, and preserves state on reject', { timeout: 60_000 }, async (t) => {
  const dir = await tempDir('helmx-review-svc-onestep-');
  const home = await tempDir('helmx-review-svc-onestep-home-');
  const lingerDir = path.join(dir, 'linger');
  await fs.mkdir(lingerDir, { recursive: true });
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(home, { recursive: true, force: true });
  }, { timeout: 60_000 });
  const cliEntry = path.join(dir, 'cli.js');
  await fs.writeFile(cliEntry, '', 'utf8');
  const execTrace: string[] = [];
  const execCommand: ServiceExec = {
    run: async (cmd, args) => {
      execTrace.push(`${cmd} ${args.join(' ')}`);
      if (args.includes('is-active')) return { code: 3, stdout: 'inactive', stderr: '' };
      if (cmd === 'loginctl') return { code: 1, stdout: '', stderr: 'not allowed' };
      return { code: 0, stdout: '', stderr: '' };
    },
  };

  // 1. Rejected token fails BEFORE touching node.json or OS service
  const rejected = await runCli(
    ['service', 'install', '--hub', 'https://hub.example.com', '--token', 'edge-1:bad', '--data-dir', dir, '--json'],
    {
      serviceEntry: cliEntry,
      serviceOptions: { platform: 'linux', nodePath: '/usr/bin/node', serviceHome: home, execCommand, lingerDir, lingerUsername: 'alice' },
      probeRegistration: async () => ({ registered: false, rejectReason: 'invalid token' }),
    },
  );
  assert.equal(rejected.code, 1);
  assert.equal(JSON.parse(rejected.err).error.code, 'registration_rejected');
  assert.equal(await fs.stat(path.join(dir, 'node.json')).then(() => true, () => false), false);
  assert.equal(execTrace.length, 0);

  // 2. Registered token writes 0600 node.json and installs clean unit without --token or --hub
  const okRes = await runCli(
    ['service', 'install', '--hub', 'https://hub.example.com', '--token', 'edge-1:good-secret', '--data-dir', dir, '--json'],
    {
      serviceEntry: cliEntry,
      serviceOptions: { platform: 'linux', nodePath: '/usr/bin/node', serviceHome: home, execCommand, lingerDir, lingerUsername: 'alice' },
      probeRegistration: async () => ({ registered: true }),
      verifyServiceStarted: async () => undefined,
    },
  );
  assert.equal(okRes.code, 0, okRes.err);
  const okPayload = JSON.parse(okRes.out) as {
    ok: boolean;
    nodeId: string;
    hubUrl: string;
    registration: string;
    lingerEnabled: boolean;
    lingerWarning?: string;
    content: string;
  };
  assert.equal(okPayload.ok, true);
  assert.equal(okPayload.nodeId, 'edge-1');
  assert.equal(okPayload.hubUrl, 'https://hub.example.com');
  assert.equal(okPayload.registration, 'registered');
  assert.equal(okPayload.lingerEnabled, false);
  assert.match(okPayload.lingerWarning ?? '', /enable-linger alice/);
  assert.equal(okPayload.content.includes('--token'), false, 'service file must never contain token');
  assert.equal(okPayload.content.includes('--hub'), false, 'service file must keep node.json as single hubUrl source');
  assert.equal(okPayload.content.includes('good-secret'), false, 'service file must never contain secret');
  const saved = JSON.parse(await fs.readFile(path.join(dir, 'node.json'), 'utf8')) as { nodeId: string; token: string; hubUrl: string };
  assert.deepEqual(saved, { nodeId: 'edge-1', token: 'edge-1:good-secret', hubUrl: 'https://hub.example.com' });
  if (process.platform !== 'win32') {
    assert.equal((await fs.stat(path.join(dir, 'node.json'))).mode & 0o777, 0o600);
  }

  // 3. Cross-nodeId conflict rejects before probing or modifying existing identity
  let probed = false;
  const mismatch = await runCli(
    ['service', 'install', '--hub', 'https://hub.example.com', '--token', 'edge-2:other', '--data-dir', dir, '--json'],
    {
      serviceEntry: cliEntry,
      serviceOptions: { platform: 'linux', nodePath: '/usr/bin/node', serviceHome: home, execCommand, lingerDir, lingerUsername: 'alice' },
      probeRegistration: async () => {
        probed = true;
        return { registered: true };
      },
    },
  );
  assert.equal(mismatch.code, 1);
  assert.equal(probed, false);
  assert.equal((JSON.parse(await fs.readFile(path.join(dir, 'node.json'), 'utf8')) as { nodeId: string }).nodeId, 'edge-1');

  // 4. Unreachable Hub during preflight (registered=false, no rejectReason) succeeds with registration=pending
  const dirPending = await tempDir('helmx-review-svc-pending-');
  t.after(async () => {
    await fs.rm(dirPending, { recursive: true, force: true });
  }, { timeout: 60_000 });
  const pendingRes = await runCli(
    ['service', 'install', '--hub', 'https://hub.example.com', '--token', 'edge-p:sec', '--data-dir', dirPending, '--json'],
    {
      serviceEntry: cliEntry,
      serviceOptions: { platform: 'linux', nodePath: '/usr/bin/node', serviceHome: home, execCommand, lingerDir, lingerUsername: 'alice' },
      probeRegistration: async () => ({ registered: false }),
      verifyServiceStarted: async () => undefined,
    },
  );
  assert.equal(pendingRes.code, 0, pendingRes.err);
  assert.equal((JSON.parse(pendingRes.out) as { registration: string }).registration, 'pending');
});

test('service install/uninstall seamlessly stops standalone daemon, refuses unreachable PID, preserves/updates node.json hubUrl, and surfaces linger status', { timeout: 60_000 }, async (t) => {
  const dir = await tempDir('helmx-review-svc-takeover-');
  const home = await tempDir('helmx-review-svc-takeover-home-');
  const lingerDir = path.join(dir, 'linger');
  await fs.mkdir(lingerDir, { recursive: true });
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(home, { recursive: true, force: true });
  }, { timeout: 60_000 });
  const cliEntry = path.join(dir, 'cli.js');
  await fs.writeFile(cliEntry, '', 'utf8');
  await bindIdentityFromJoinToken(dir, 'takeover-1:sec', 'https://bound.example.com');

  const { controlEndpoint, createControlServer } = await import('../src/control.js');
  const instanceId = 'deadbeef'.repeat(4);
  const endpoint = controlEndpoint(dir, instanceId, 'helmx-node');
  let stopCalled = 0;
  let mockAlive = true;
  const controlServer = createControlServer({
    endpoint,
    instanceId,
    onStatus: () => ({ pid: process.pid, state: 'registered', installMode: 'source' }),
    onStop: async () => {
      stopCalled += 1;
      mockAlive = false;
    },
  });
  await controlServer.listening;
  t.after(() => controlServer.close(), { timeout: 60_000 });
  await fs.writeFile(path.join(dir, 'node.pid'), JSON.stringify({ pid: process.pid, instanceId, endpoint }), 'utf8');

  const execCommand: ServiceExec = {
    run: async (cmd, args) => {
      if (args.includes('is-active')) return { code: 3, stdout: 'inactive', stderr: '' };
      if (cmd === 'loginctl') return { code: 1, stdout: '', stderr: 'not allowed' };
      return { code: 0, stdout: '', stderr: '' };
    },
  };

  // 1. Install without --token stops standalone daemon, ignores ambient HELMX_HUB_URL, and keeps unit clean
  const installRes = await runCli(
    ['service', 'install', '--data-dir', dir, '--json'],
    {
      env: { ...sanitizedHostEnv(), HELMX_HUB_URL: 'https://ambient-ignored.example.com' },
      isAlive: () => mockAlive,
      serviceEntry: cliEntry,
      verifyServiceStarted: async () => undefined,
      serviceOptions: {
        platform: 'linux',
        nodePath: '/usr/bin/node',
        serviceHome: home,
        lingerDir,
        lingerUsername: 'alice',
        execCommand,
      },
    },
  );
  assert.equal(installRes.code, 0, installRes.err);
  const installJson = JSON.parse(installRes.out) as {
    ok: boolean;
    hubUrl: string;
    stoppedPreviousPid?: number;
    content: string;
    lingerEnabled?: boolean;
  };
  assert.equal(installJson.ok, true);
  assert.equal(installJson.hubUrl, 'https://bound.example.com');
  assert.equal(installJson.stoppedPreviousPid, process.pid);
  assert.equal(installJson.lingerEnabled, false);
  assert.equal(installJson.content.includes('--hub'), false);
  assert.equal(stopCalled, 1);
  assert.equal(await fs.stat(path.join(dir, 'node.pid')).then(() => true, () => false), false);

  // 2. Explicit --hub without --token updates node.json (not the service unit)
  const updateHubRes = await runCli(
    ['service', 'install', '--hub', 'https://rebound.example.com', '--data-dir', dir, '--json'],
    {
      serviceEntry: cliEntry,
      verifyServiceStarted: async () => undefined,
      serviceOptions: {
        platform: 'linux',
        nodePath: '/usr/bin/node',
        serviceHome: home,
        lingerDir,
        lingerUsername: 'alice',
        execCommand,
      },
    },
  );
  assert.equal(updateHubRes.code, 0, updateHubRes.err);
  const updateHubJson = JSON.parse(updateHubRes.out) as { hubUrl: string; content: string };
  assert.equal(updateHubJson.hubUrl, 'https://rebound.example.com');
  assert.equal(updateHubJson.content.includes('--hub'), false);
  assert.equal(
    (JSON.parse(await fs.readFile(path.join(dir, 'node.json'), 'utf8')) as { hubUrl: string }).hubUrl,
    'https://rebound.example.com',
  );

  // 3. service status prints Linux linger warning in human output and lingerEnabled=false in --json
  const statusHuman = await runCli(['service', 'status', '--data-dir', dir], {
    serviceEntry: cliEntry,
    serviceOptions: {
      platform: 'linux',
      serviceHome: home,
      lingerDir,
      lingerUsername: 'alice',
      execCommand: { run: async () => ({ code: 0, stdout: 'active', stderr: '' }) },
    },
  });
  assert.equal(statusHuman.code, 0, statusHuman.err);
  assert.match(statusHuman.out, /warn:\s+systemd user lingering is disabled for alice/);

  // 4. service uninstall stops lingering daemon (e.g. Windows orphan) and clears node.pid
  const orphanEndpoint = controlEndpoint(dir, 'cafebabe'.repeat(4), 'helmx-node');
  let orphanAlive = true;
  const orphanServer = createControlServer({
    endpoint: orphanEndpoint,
    instanceId: 'cafebabe'.repeat(4),
    onStatus: () => ({ pid: process.pid, state: 'registered', installMode: 'source' }),
    onStop: async () => {
      orphanAlive = false;
    },
  });
  await orphanServer.listening;
  t.after(() => orphanServer.close(), { timeout: 60_000 });
  await fs.writeFile(
    path.join(dir, 'node.pid'),
    JSON.stringify({ pid: process.pid, instanceId: 'cafebabe'.repeat(4), endpoint: orphanEndpoint }),
    'utf8',
  );
  const uninstallRes = await runCli(['service', 'uninstall', '--data-dir', dir, '--json'], {
    isAlive: () => orphanAlive,
    serviceEntry: cliEntry,
    serviceOptions: { platform: 'linux', serviceHome: home, execCommand },
  });
  assert.equal(uninstallRes.code, 0, uninstallRes.err);
  assert.equal((JSON.parse(uninstallRes.out) as { stoppedPreviousPid?: number }).stoppedPreviousPid, process.pid);
  assert.equal(await fs.stat(path.join(dir, 'node.pid')).then(() => true, () => false), false);

  // 5. Unreachable control channel with live PID aborts install before writing service files
  const deadHome = await tempDir('helmx-review-svc-refuse-home-');
  t.after(async () => {
    await fs.rm(deadHome, { recursive: true, force: true });
  }, { timeout: 60_000 });
  await fs.writeFile(
    path.join(dir, 'node.pid'),
    JSON.stringify({ pid: 777_777, instanceId: '00112233'.repeat(4), endpoint: path.join(dir, 'missing.sock') }),
    'utf8',
  );
  const refused = await runCli(['service', 'install', '--data-dir', dir, '--json'], {
    isAlive: (pid) => pid === 777_777,
    serviceEntry: cliEntry,
    serviceOptions: { platform: 'linux', serviceHome: deadHome, execCommand },
  });
  assert.equal(refused.code, 1);
  assert.match(JSON.parse(refused.err).error.message, /refusing to signal an unverified process/);
  assert.equal(
    await fs.stat(path.join(deadHome, '.config/systemd/user/helmx-node.service')).then(() => true, () => false),
    false,
  );
});

test('isDirectRun resolves real path when invoked via pnpm symlink (bin smoke)', { timeout: 60_000 }, async () => {
  const selfPath = new URL(import.meta.url).pathname;
  assert.equal(isDirectRun(selfPath), false, 'test file is not the CLI entry');
  assert.equal(isDirectRun('/definitely/not/this/file.js'), false);
  assert.equal(isDirectRun(undefined), false);
});

test('service install post-start verification validates new instanceId, catches Linux crash loops, avoids false positives and slow-boot kills, and surfaces stale/linger', { timeout: 60_000 }, async (t) => {
  const dir = await tempDir('helmx-review-svc-verify-');
  const home = await tempDir('helmx-review-svc-verify-home-');
  const lingerDir = path.join(dir, 'linger');
  await fs.mkdir(lingerDir, { recursive: true });
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(home, { recursive: true, force: true });
  }, { timeout: 60_000 });
  const cliEntry = path.join(dir, 'cli.js');
  await fs.writeFile(cliEntry, '', 'utf8');
  await bindIdentityFromJoinToken(dir, 'verify-1:sec', 'https://bound.example.com');

  const { controlEndpoint, createControlServer } = await import('../src/control.js');

  // 1. False-positive protection: lingering previousInstanceId answering status must NOT pass as new service readiness
  const oldId = '11111111'.repeat(4);
  const oldEndpoint = controlEndpoint(dir, oldId, 'helmx-node');
  const oldServer = createControlServer({
    endpoint: oldEndpoint,
    instanceId: oldId,
    onStatus: () => ({ pid: process.pid, state: 'registered', installMode: 'release' }),
    onStop: async () => undefined,
  });
  await oldServer.listening;
  t.after(() => oldServer.close(), { timeout: 60_000 });
  await fs.writeFile(path.join(dir, 'node.pid'), JSON.stringify({ pid: process.pid, instanceId: oldId, endpoint: oldEndpoint }), 'utf8');

  const slowTimeoutCalls: string[] = [];

  // Test false-positive guard directly: active unit stays active(running) while old node.pid keeps answering
  const fpExec: ServiceExec = {
    run: async (cmd, args) => {
      slowTimeoutCalls.push(`${cmd} ${args.join(' ')}`);
      if (args.includes('is-active')) return { code: 3, stdout: 'inactive', stderr: '' };
      if (cmd === 'systemctl' && args.includes('show')) {
        return { code: 0, stdout: 'ActiveState=active\nSubState=running\nResult=success\nExecMainStatus=0\n', stderr: '' };
      }
      if (cmd === 'journalctl') return { code: 0, stdout: 'booting slowly...', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    },
  };
  const fpInstall = await runCli(['service', 'install', '--data-dir', dir, '--json'], {
    readyTimeoutMs: 350,
    isAlive: () => false, // causes stopDaemon to classify oldId as stale and remove node.pid, then we re-seed oldId inside afterStart
    serviceEntry: cliEntry,
    serviceOptions: {
      platform: 'linux',
      nodePath: '/usr/bin/node',
      serviceHome: home,
      lingerDir,
      lingerUsername: 'root',
      execCommand: fpExec,
      afterStart: async () => {
        await fs.writeFile(path.join(dir, 'node.pid'), JSON.stringify({ pid: process.pid, instanceId: oldId, endpoint: oldEndpoint }), 'utf8');
      },
    },
  });
  assert.equal(fpInstall.code, 1);
  assert.match(JSON.parse(fpInstall.err).error.message, /did not become ready within 350ms/);
  assert.match(JSON.parse(fpInstall.err).error.message, /booting slowly/);
  assert.equal(
    slowTimeoutCalls.some((c) => c === 'systemctl --user stop helmx-node.service'),
    false,
    'slow active(running) timeout must NOT kill the service with systemctl stop',
  );

  // 2. Crash-loop fast failure: Linux activating(auto-restart) captures journal BEFORE stopping unit, then stops it
  await fs.rm(path.join(dir, 'node.pid'), { force: true });
  await fs.writeFile(path.join(dir, 'node.log'), 'fatal boot line\n', 'utf8');
  const crashTrace: string[] = [];
  const crashRes = await runCli(['service', 'install', '--data-dir', dir, '--json'], {
    readyTimeoutMs: 10_000,
    serviceEntry: cliEntry,
    serviceOptions: {
      platform: 'linux',
      nodePath: '/usr/bin/node',
      serviceHome: home,
      lingerDir,
      lingerUsername: 'root',
      execCommand: {
        run: async (cmd, args) => {
          crashTrace.push(`${cmd} ${args.join(' ')}`);
          if (args.includes('is-active')) return { code: 3, stdout: 'activating', stderr: '' };
          if (cmd === 'systemctl' && args.includes('show')) {
            return { code: 0, stdout: 'ActiveState=activating\nSubState=auto-restart\nResult=exit-code\nExecMainStatus=1\n', stderr: '' };
          }
          if (cmd === 'journalctl') {
            return { code: 0, stdout: 'error [already_running]: daemon is already running', stderr: '' };
          }
          return { code: 0, stdout: '', stderr: '' };
        },
      },
    },
  });
  assert.equal(crashRes.code, 1);
  const crashErr = JSON.parse(crashRes.err).error.message as string;
  assert.match(crashErr, /failed immediately after startup.*activating \(auto-restart\).*status=1/);
  assert.match(crashErr, /stopped crash-looping unit/);
  assert.match(crashErr, /already_running/);
  assert.match(crashErr, /fatal boot line/);
  const journalIdx = crashTrace.findIndex((c) => c.startsWith('journalctl '));
  const stopAfterRestartIdx = crashTrace.lastIndexOf('systemctl --user stop helmx-node.service');
  assert.ok(journalIdx !== -1 && stopAfterRestartIdx > journalIdx, 'logs must be collected BEFORE stopping crash-looping unit');

  // 3. Real readiness verification succeeds when new instanceId answers status (accepts starting + registered) and reports linger auto-enable + stale cleanup
  await fs.writeFile(
    path.join(dir, 'node.pid'),
    JSON.stringify({ pid: 999_999_991, instanceId: '99999999'.repeat(4), endpoint: path.join(dir, 'dead.sock') }),
    'utf8',
  );
  const newId = '22222222'.repeat(4);
  const newEndpoint = controlEndpoint(dir, newId, 'helmx-node');
  const newServer = createControlServer({
    endpoint: newEndpoint,
    instanceId: newId,
    onStatus: () => ({ pid: process.pid, state: 'starting', installMode: 'release' }),
    onStop: async () => undefined,
  });
  await newServer.listening;
  t.after(() => newServer.close(), { timeout: 60_000 });

  const readyHuman = await runCli(['service', 'install', '--data-dir', dir], {
    readyTimeoutMs: 5_000,
    isAlive: () => false,
    serviceEntry: cliEntry,
    serviceOptions: {
      platform: 'linux',
      nodePath: '/usr/bin/node',
      serviceHome: home,
      lingerDir,
      lingerUsername: 'root',
      execCommand: {
        run: async (cmd, args) => {
          if (args.includes('is-active')) return { code: 3, stdout: 'inactive', stderr: '' };
          if (cmd === 'loginctl') return { code: 0, stdout: '', stderr: '' };
          if (cmd === 'systemctl' && args.includes('show')) {
            return { code: 0, stdout: 'ActiveState=active\nSubState=running\nResult=success\nExecMainStatus=0\n', stderr: '' };
          }
          return { code: 0, stdout: '', stderr: '' };
        },
      },
      afterStart: async () => {
        setTimeout(() => {
          void fs.writeFile(path.join(dir, 'node.pid'), JSON.stringify({ pid: process.pid, instanceId: newId, endpoint: newEndpoint }), 'utf8');
        }, 30);
      },
    },
  });
  assert.equal(readyHuman.code, 0, readyHuman.err);
  assert.match(readyHuman.out, /removed stale pid file \(pid 999999991\)/);
  assert.match(readyHuman.out, new RegExp(`pid:\\s+${process.pid} \\(starting\\)`));
  assert.match(readyHuman.out, /linger:\s+enabled \(auto-enabled\)/);

  // 4. Non-auto-enabled linger failure renders prominent standalone WARNING at bottom; uninstall reports cleanedStalePid
  await fs.writeFile(
    path.join(dir, 'node.pid'),
    JSON.stringify({ pid: 999_999_992, instanceId: '88888888'.repeat(4), endpoint: path.join(dir, 'dead2.sock') }),
    'utf8',
  );
  const warnHuman = await runCli(['service', 'install', '--data-dir', dir], {
    readyTimeoutMs: 5_000,
    isAlive: () => false,
    serviceEntry: cliEntry,
    verifyServiceStarted: async () => ({ pid: process.pid, state: 'registered' }),
    serviceOptions: {
      platform: 'linux',
      nodePath: '/usr/bin/node',
      serviceHome: home,
      lingerDir,
      lingerUsername: 'root',
      execCommand: {
        run: async (cmd, args) => {
          if (args.includes('is-active')) return { code: 3, stdout: 'inactive', stderr: '' };
          if (cmd === 'loginctl') return { code: 1, stdout: '', stderr: 'Access denied' };
          return { code: 0, stdout: '', stderr: '' };
        },
      },
    },
  });
  assert.equal(warnHuman.code, 0, warnHuman.err);
  assert.match(warnHuman.out, /linger:\s+disabled \(service will stop on SSH logout\)/);
  assert.match(warnHuman.out, /\n\nWARNING: systemd user lingering is disabled for root/);
  assert.equal(warnHuman.out.includes('sudo loginctl enable-linger root'), false);

  await fs.writeFile(
    path.join(dir, 'node.pid'),
    JSON.stringify({ pid: 999_999_993, instanceId: '77777777'.repeat(4), endpoint: path.join(dir, 'dead3.sock') }),
    'utf8',
  );
  const uninst = await runCli(['service', 'uninstall', '--data-dir', dir, '--json'], {
    isAlive: () => false,
    serviceEntry: cliEntry,
    serviceOptions: {
      platform: 'linux',
      serviceHome: home,
      execCommand: { run: async () => ({ code: 0, stdout: '', stderr: '' }) },
    },
  });
  assert.equal(uninst.code, 0, uninst.err);
  assert.equal((JSON.parse(uninst.out) as { cleanedStalePid?: number }).cleanedStalePid, 999_999_993);
});

test('launcher entrypoint delegates release commands, guards upgrade candidates, fault-isolates recovery commands, and reports version skew', { timeout: 60_000 }, async (t) => {
  // 1. extractDataDirArg & classifyFaultIsolation edge cases
  assert.equal(extractDataDirArg(['status']), undefined);
  assert.equal(extractDataDirArg(['status', '--data-dir=/first', '--data-dir', '/second']), '/second');
  assert.equal(extractDataDirArg(['future-cmd', '--future-flag', '--data-dir', '/d', '--', '--data-dir', '/ignored']), '/d');
  assert.throws(() => extractDataDirArg(['status', '--data-dir']), /--data-dir requires a value/);
  assert.throws(() => extractDataDirArg(['status', '--data-dir=', '--json']), /--data-dir requires a value/);
  assert.equal(classifyFaultIsolation(['--data-dir', '/tmp/d', 'doctor']), 'doctor');
  assert.equal(classifyFaultIsolation(['--json', 'service', 'status', '--data-dir', '/tmp/d']), 'recovery');
  assert.equal(classifyFaultIsolation(['service', 'uninstall', '--data-dir', '/tmp/d']), 'recovery');
  assert.equal(classifyFaultIsolation(['service', 'install', '--data-dir', '/tmp/d']), null);
  assert.equal(classifyFaultIsolation(['--data-dir', '/tmp/d', 'status']), null);
  assert.equal(classifyFaultIsolation(['status', '--help']), 'help');

  const dir = await tempDir('helmx-review-delegate-');
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  }, { timeout: 60_000 });
  const launcherEntry = path.join(dir, 'launcher', 'dist', 'cli.js');
  const releaseEntry = path.join(dir, 'releases', '0.8.0', 'dist', 'cli.js');
  await fs.mkdir(path.dirname(launcherEntry), { recursive: true });
  await fs.mkdir(path.dirname(releaseEntry), { recursive: true });
  await fs.writeFile(launcherEntry, '#!/usr/bin/env node\n', 'utf8');
  await fs.writeFile(releaseEntry, '#!/usr/bin/env node\n', 'utf8');
  await writeCurrentRelease(dir, {
    version: '0.8.0',
    updatedAt: new Date().toISOString(),
    entries: { entryPath: releaseEntry },
  });

  // 2. Release mode delegates to current.json, keeping launcherEntry/launcherVersion purely in memory (zero env leak)
  let seenIo: Partial<NodeCliIo> | undefined;
  let seenArgs: readonly string[] = [];
  const delegatedCode = await runNodeCliEntry(['service', 'install', '--data-dir', dir, '--future-flag'], {
    env: { HELMX_DATA_DIR: dir },
    installMode: 'release',
    selfEntry: launcherEntry,
    selfVersion: '0.7.2',
    out: () => undefined,
    err: () => undefined,
    importRelease: async (target) => {
      assert.equal(target, releaseEntry);
      return {
        runNodeCli: async (argv: readonly string[], io: Partial<NodeCliIo>) => {
          seenArgs = argv;
          seenIo = io;
          return 0;
        },
      };
    },
  });
  assert.equal(delegatedCode, 0);
  assert.deepEqual(seenArgs, ['service', 'install', '--data-dir', dir, '--future-flag']);
  assert.equal(seenIo?.launcherEntry, launcherEntry);
  assert.equal(seenIo?.launcherVersion, '0.7.2');
  assert.equal(seenIo?.serviceEntry, undefined, 'must NOT hijack serviceEntry test override');
  assert.equal(seenIo?.env?.['HELMX_NODE_LAUNCHER_ENTRY'], undefined, 'must NOT leak launcher path into env');
  assert.equal(seenIo?.env?.['HELMX_NODE_LAUNCHER_VERSION'], undefined, 'must NOT leak launcher version into env');

  // Delegated service install uses launcherEntry (not releaseEntry) in rendered unit ExecStart
  await bindIdentityFromJoinToken(dir, 'delegated-svc:sec', 'https://bound.example.com');
  const svcHome = path.join(dir, 'svc-home');
  const svcInstall = await runCli(['service', 'install', '--data-dir', dir, '--json'], {
    launcherEntry,
    launcherVersion: '0.7.2',
    verifyServiceStarted: async () => undefined,
    serviceOptions: {
      platform: 'linux',
      nodePath: '/usr/bin/node',
      serviceHome: svcHome,
      lingerDir: path.join(dir, 'svc-linger'),
      lingerUsername: 'root',
      execCommand: {
        run: async (_cmd, args) => {
          if (args.includes('is-active')) return { code: 3, stdout: 'inactive', stderr: '' };
          return { code: 0, stdout: '', stderr: '' };
        },
      },
    },
  });
  assert.equal(svcInstall.code, 0, svcInstall.err);
  const svcPayload = JSON.parse(svcInstall.out) as { content: string };
  // ExecStart renders resolveServiceEntry(launcherEntry) through quoteSystemdArg: native realpath (expands 8.3 short
  // names on Windows) with backslashes doubled inside quotes. Compare the unescaped line against canonical paths.
  const canonicalLauncher = realpathSync.native(launcherEntry);
  const canonicalRelease = realpathSync.native(releaseEntry);
  const unescapeSystemd = (line: string): string => line.replaceAll('\\\\', '\\');
  const execStartLine = svcPayload.content.split('\n').find((line) => line.startsWith('ExecStart=')) ?? '';
  assert.ok(unescapeSystemd(execStartLine).includes(canonicalLauncher), `ExecStart must reference stable launcherEntry: ${execStartLine}`);
  assert.equal(unescapeSystemd(execStartLine).includes(canonicalRelease), false, 'ExecStart must NOT pin staged release path');

  // 3. Controlled child / upgrade candidate MUST NOT delegate back to old current.json
  let importedInCandidate = false;
  const candidateOut = { out: '', err: '' };
  const candidateCode = await runNodeCliEntry(['--help'], {
    env: {
      HELMX_DATA_DIR: dir,
      HELMX_NODE_INSTANCE_ID: 'cand-1',
      HELMX_NODE_CONTROL_ENDPOINT: path.join(dir, 'cand.sock'),
    },
    installMode: 'release',
    selfEntry: launcherEntry,
    out: (s) => (candidateOut.out += s),
    err: (s) => (candidateOut.err += s),
    importRelease: async () => {
      importedInCandidate = true;
      return {};
    },
  });
  assert.equal(candidateCode, 0);
  assert.equal(importedInCandidate, false, 'controlled candidate must never delegate');

  // 4. Source mode skips delegation
  let importedInSource = false;
  let srcOut = '';
  const srcCode = await runNodeCliEntry(['--help'], {
    env: { HELMX_DATA_DIR: dir },
    installMode: 'source',
    selfEntry: launcherEntry,
    out: (s) => (srcOut += s),
    err: () => undefined,
    importRelease: async () => {
      importedInSource = true;
      return {};
    },
  });
  assert.equal(srcCode, 0);
  assert.equal(importedInSource, false);
  assert.match(srcOut, /Usage: helmx-node/);

  // 5. status reports launcherVersion cleanly: quiet when launcher < release, warns when launcher > release or un-delegated
  const upgradedStatus = await runCli(['status', '--data-dir', dir, '--json'], {
    installMode: 'release',
    launcherVersion: '0.5.0',
  });
  assert.equal(upgradedStatus.code, 0, upgradedStatus.err);
  const upgradedPayload = JSON.parse(upgradedStatus.out) as { version: string; launcherVersion: string; launcherWarning?: string };
  assert.equal(upgradedPayload.version, '0.8.0');
  assert.equal(upgradedPayload.launcherVersion, '0.5.0');
  assert.equal(upgradedPayload.launcherWarning, undefined, 'normal older launcher after delegation must not warn');

  const newerLauncherStatus = await runCli(['status', '--data-dir', dir, '--json'], {
    installMode: 'release',
    launcherVersion: '9.9.9',
  });
  assert.equal(newerLauncherStatus.code, 0, newerLauncherStatus.err);
  const newerPayload = JSON.parse(newerLauncherStatus.out) as { launcherWarning?: string };
  assert.match(newerPayload.launcherWarning ?? '', /global launcher \(9\.9\.9\) is newer than active release/);

  // 6. Corrupt/missing staged release fault isolation
  await fs.rm(releaseEntry);
  const blockedStatus = { out: '', err: '' };
  const blockedCode = await runNodeCliEntry(['status', '--data-dir', dir, '--json'], {
    env: sanitizedHostEnv(),
    installMode: 'release',
    selfEntry: launcherEntry,
    out: (s) => (blockedStatus.out += s),
    err: (s) => (blockedStatus.err += s),
  });
  assert.equal(blockedCode, 1);
  assert.equal(blockedStatus.out, '');
  assert.equal(JSON.parse(blockedStatus.err).error.code, 'corrupt_release');

  const helpOut = { out: '', err: '' };
  const helpCode = await runNodeCliEntry(['--help'], {
    env: { HELMX_DATA_DIR: dir },
    installMode: 'release',
    selfEntry: launcherEntry,
    out: (s) => (helpOut.out += s),
    err: (s) => (helpOut.err += s),
  });
  assert.equal(helpCode, 0);
  assert.match(helpOut.err, /active release unavailable/);
  assert.match(helpOut.out, /Usage: helmx-node/);

  await bindIdentityFromJoinToken(dir, 'delegated-svc:sec-fault', 'http://127.0.0.1:1');
  const doctorOut = { out: '', err: '' };
  const doctorCode = await runNodeCliEntry(['doctor', '--data-dir', dir, '--json'], {
    env: sanitizedHostEnv(),
    installMode: 'release',
    selfEntry: launcherEntry,
    out: (s) => (doctorOut.out += s),
    err: (s) => (doctorOut.err += s),
  });
  assert.equal(doctorCode, 1);
  const docReport = JSON.parse(doctorOut.out) as { checks: Array<{ id: string; status: string }> };
  assert.equal(docReport.checks.find((c) => c.id === 'release')?.status, 'error');

  // stop under corrupt current.json runs locally and emits JSON warning on stderr without polluting stdout
  await fs.writeFile(
    path.join(dir, 'node.pid'),
    JSON.stringify({ pid: 999_999_994, instanceId: '66666666'.repeat(4), endpoint: path.join(dir, 'dead4.sock') }),
    'utf8',
  );
  const stopOut = { out: '', err: '' };
  const stopCode = await runNodeCliEntry(['stop', '--data-dir', dir, '--json'], {
    env: sanitizedHostEnv(),
    installMode: 'release',
    selfEntry: launcherEntry,
    out: (s) => (stopOut.out += s),
    err: (s) => (stopOut.err += s),
  });
  assert.equal(stopCode, 0, stopOut.err);
  assert.equal(JSON.parse(stopOut.err.trim()).warning.code, 'corrupt_release');
  assert.equal(JSON.parse(stopOut.out).outcome, 'stale');

  // service status also fault-isolates cleanly
  const svcOut = { out: '', err: '' };
  const svcCode = await runNodeCliEntry(['service', 'status', '--data-dir', dir, '--json'], {
    env: sanitizedHostEnv(),
    installMode: 'release',
    selfEntry: launcherEntry,
    out: (s) => (svcOut.out += s),
    err: (s) => (svcOut.err += s),
  });
  // `service status` may return 0 regardless of platform; verify warning on stderr and valid JSON on stdout
  assert.equal(svcCode, 0, svcOut.err);
  assert.equal(JSON.parse(svcOut.err.trim()).warning.code, 'corrupt_release');
  assert.ok('installed' in JSON.parse(svcOut.out));
  void getNodeVersion;
});

test('dead pid: stop and start -d clean recorded stale socket only (no globbing, no non-socket removal)', { timeout: 60_000 }, async (t) => {
  const dir = await tempDir('helmx-rev-stale-sock-');
  const hub = await startHubFixture({ expectedToken: 'rev-stale-sock:s' });
  t.after(async () => {
    await runCli(['stop', '--data-dir', dir, '--json']).catch(() => undefined);
    await hub.close();
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }, { timeout: 60_000 });
  await bindIdentityFromJoinToken(dir, 'rev-stale-sock:s', hub.url);

  if (process.platform !== 'win32') {
    const regularFile = path.join(dir, 'keep-regular.sock');
    await fs.writeFile(regularFile, 'not-a-socket', 'utf8');
    const siblingSock = path.join(dir, 'sibling.sock');
    await createDeadUnixSocket(siblingSock);

    // 1. stopDaemon stale branch never deletes a regular file masquerading as endpoint
    const dead1 = await createDeadUnixSocket(controlEndpoint(dir, '1'.repeat(32), 'helmx-node'));
    await fs.writeFile(
      path.join(dir, 'node.pid'),
      JSON.stringify({ pid: dead1, instanceId: '1'.repeat(32), endpoint: regularFile }) + '\n',
      'utf8',
    );
    const stopReg = await runCli(['stop', '--data-dir', dir, '--json']);
    assert.equal(stopReg.code, 0, stopReg.err);
    assert.equal(await fs.readFile(regularFile, 'utf8'), 'not-a-socket', 'regular file must never be unlinked');

    // 2. stopDaemon stale branch removes only the recorded dead socket, preserving siblings
    const staleSock1 = controlEndpoint(dir, '2'.repeat(32), 'helmx-node');
    const dead2 = await createDeadUnixSocket(staleSock1);
    await fs.writeFile(
      path.join(dir, 'node.pid'),
      JSON.stringify({ pid: dead2, instanceId: '2'.repeat(32), endpoint: staleSock1 }) + '\n',
      'utf8',
    );
    const stopStale = await runCli(['stop', '--data-dir', dir, '--json']);
    assert.equal(stopStale.code, 0, stopStale.err);
    assert.equal(JSON.parse(stopStale.out).outcome, 'stale');
    await assert.rejects(fs.lstat(staleSock1), { code: 'ENOENT' }, 'stop must clean stale socket');
    assert.equal((await fs.lstat(siblingSock)).isSocket(), true, 'stop must not glob sibling sockets');

    // 3. start -d (assertNoLiveInstance) removes only the recorded stale socket and leaves siblings intact
    const staleSock2 = controlEndpoint(dir, '3'.repeat(32), 'helmx-node');
    const dead3 = await createDeadUnixSocket(staleSock2);
    await fs.writeFile(
      path.join(dir, 'node.pid'),
      JSON.stringify({ pid: dead3, instanceId: '3'.repeat(32), endpoint: staleSock2 }) + '\n',
      'utf8',
    );
    const start = await runCli(['start', '-d', '--data-dir', dir, '--json']);
    assert.equal(start.code, 0, start.err);
    await assert.rejects(fs.lstat(staleSock2), { code: 'ENOENT' }, 'start -d must clean stale socket before respawn');
    assert.equal((await fs.lstat(siblingSock)).isSocket(), true, 'start -d must not glob sibling sockets');
  } else {
    const start = await runCli(['start', '-d', '--data-dir', dir, '--json']);
    assert.equal(start.code, 0, start.err);
  }
  const stopFinal = await runCli(['stop', '--data-dir', dir, '--json']);
  assert.equal(stopFinal.code, 0, stopFinal.err);
});

test('defaultSpawnDaemon failure removes child control socket after SIGKILL exit', { timeout: 60_000 }, async (t) => {
  if (process.platform === 'win32') return;
  const dir = await tempDir('helmx-rev-spawn-sock-');
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }, { timeout: 60_000 });
  const instanceId = '4'.repeat(32);
  const endpoint = controlEndpoint(dir, instanceId, 'helmx-node');
  const script = [
    'const net = require("node:net");',
    'const srv = net.createServer();',
    'srv.listen(process.env.HELMX_NODE_CONTROL_ENDPOINT, () => {',
    '  process.send({ type: "helmx-node.ready", instanceId: process.env.HELMX_NODE_INSTANCE_ID, state: "rejected", reason: "bad_token" });',
    '});',
    'setInterval(() => {}, 60000);',
  ].join(' ');

  await assert.rejects(
    () =>
      defaultSpawnDaemon({
        nodePath: process.execPath,
        args: ['-e', script],
        execArgv: [],
        dataDir: dir,
        env: {
          ...sanitizedHostEnv(),
          HELMX_NODE_INSTANCE_ID: instanceId,
          HELMX_NODE_CONTROL_ENDPOINT: endpoint,
        },
        instanceId,
        endpoint,
        readyTimeoutMs: 5_000,
      }),
    /Hub rejected node registration: bad_token/,
  );
  await assert.rejects(fs.lstat(endpoint), { code: 'ENOENT' }, 'failed daemon spawn must clean up its control socket');
});
});
