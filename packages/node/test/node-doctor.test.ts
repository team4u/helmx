/**
 * Tests for `helmx-node doctor`, health snapshots, and hard stdio drain timeout protection:
 * - `collectNodeHealth`: valid base metrics and disk fields, with homedir fallback when target dir is missing;
 * - `createNodeDaemon`: `register` and `heartbeat` include real health snapshots;
 * - `NodeEnvRpcServer`: when a detached descendant continuously writes to inherited stdout,
 *   `envAbortExec` / timeout forces `execOnce` to settle within `abortDrainGraceMs` so `dispose()` never hangs;
 * - `helmx-node doctor [--json]`: unbound identity / 0644 permissions / root warning / read-only
 *   WS Hub probe `rttMs` and zero secret leakage.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import process from 'node:process';
import { sleep as delay } from '@helmx/test-kit';
import { makeTempDir as tempDir, waitFor as kitWaitFor } from '@helmx/test-kit/node';
import { WebSocket, WebSocketServer } from 'ws';
import { createBirpc } from 'birpc';
import type {
  EnvExecOutputEvent,
  NodeHeartbeatInput,
  NodeRegisterInput,
  NodeRegisterResult,
} from '@helmx/protocol';
import { createNodeEnvRpcServer } from '../src/daemon/env-rpc-server.js';
import { collectNodeHealth, createNodeDaemon, writeNodeIdentity } from '../src/daemon/index.js';
import { runNodeDoctor } from '../src/daemon/doctor.js';
import { writeCurrentRelease } from '../src/daemon/upgrader.js';
import { runNodeCli } from '../src/cli.js';
import { sanitizedHostEnv } from './helpers/sanitized-env.js';

/** Poll until an observable condition holds (instead of fixed sleeps), failing explicitly on timeout. */
const waitFor = (condition: () => boolean | Promise<boolean>, timeoutMs: number, what: string): Promise<void> =>
  kitWaitFor(condition, { timeoutMs, message: `wait timed out: ${what}` });

// ---------------------------------------------------------------------------
// 1. collectNodeHealth
// ---------------------------------------------------------------------------

test('collectNodeHealth returns valid base metrics and disk space fields', { timeout: 60_000 }, async () => {
  const snapshot = await collectNodeHealth();
  assert.equal(typeof snapshot.collectedAt, 'number');
  assert.ok(snapshot.collectedAt > 0);
  assert.ok(snapshot.uptimeSec >= 0);
  assert.ok(Array.isArray(snapshot.loadAvg));
  assert.equal(snapshot.loadAvg.length, 3);
  for (const value of snapshot.loadAvg) {
    assert.equal(typeof value, 'number');
    assert.ok(Number.isFinite(value));
    assert.ok(value >= 0);
  }
  assert.ok(snapshot.memFreeBytes > 0);
  assert.ok(snapshot.memTotalBytes > 0);
  assert.ok(snapshot.memFreeBytes <= snapshot.memTotalBytes);
  // statfs available on Linux/macOS: disk fields should be collected and consistent
  if (snapshot.diskFreeBytes !== undefined && snapshot.diskTotalBytes !== undefined) {
    assert.ok(snapshot.diskFreeBytes > 0);
    assert.ok(snapshot.diskTotalBytes > 0);
    assert.ok(snapshot.diskFreeBytes <= snapshot.diskTotalBytes);
  }
  // Target directory exists: collect from its mount point
  const dir = await tempDir('helmx-node-health-');
  try {
    const targeted = await collectNodeHealth(dir);
    assert.ok(targeted.collectedAt > 0);
    if (targeted.diskFreeBytes !== undefined) assert.ok(targeted.diskFreeBytes > 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
  // Target directory missing: fall back to homedir without throwing
  const fallback = await collectNodeHealth(path.join(dir, 'no-such-dir'));
  assert.ok(fallback.uptimeSec >= 0);
  if (fallback.diskFreeBytes !== undefined) assert.ok(fallback.diskFreeBytes > 0);
});

// ---------------------------------------------------------------------------
// 2. createNodeDaemon: register / heartbeat carry health snapshot (real WS Hub mock)
// ---------------------------------------------------------------------------

interface DoctorHubFixture {
  url: string;
  registrations: NodeRegisterInput[];
  heartbeats: { nodeId: string; input?: NodeHeartbeatInput }[];
  close(): Promise<void>;
}

/** Real http.Server + WebSocketServer simulating Hub /ws/node to record register and heartbeat messages. */
async function startDoctorHub(expectedToken: string): Promise<DoctorHubFixture> {
  const registrations: NodeRegisterInput[] = [];
  const heartbeats: { nodeId: string; input?: NodeHeartbeatInput }[] = [];
  const server = http.createServer((_req, res) => {
    res.writeHead(404).end();
  });
  const wss = new WebSocketServer({ noServer: true });
  let pendingSocket: WebSocket | undefined;
  server.on('upgrade', (req, socket, head) => {
    if (!(req.url ?? '').startsWith('/ws/node')) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      pendingSocket = ws;
      let hubRpc: ReturnType<typeof createBirpc> | undefined;
      const local = {
        register: async (input: NodeRegisterInput): Promise<NodeRegisterResult> => {
          registrations.push(input);
          if (input.token !== expectedToken) return { ok: false, heartbeatMs: 0, reason: 'invalid token' };
          return { ok: true, heartbeatMs: 100 };
        },
        heartbeat: async (nodeId: string, input?: NodeHeartbeatInput): Promise<boolean> => {
          heartbeats.push({ nodeId, input });
          return true;
        },
        onEnvExecOutput: (_event: EnvExecOutputEvent) => undefined,
      };
      hubRpc = createBirpc(local, {
        post: (data) => {
          if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(data));
        },
        on: (callback) => {
          ws.on('message', (raw) => {
            const text = typeof raw === 'string' ? raw : Buffer.from(raw as ArrayBuffer).toString('utf8');
            try {
              callback(JSON.parse(text) as never);
            } catch {
              // Ignore malformed frames.
            }
          });
        },
        off: (callback) => {
          ws.off('message', callback as never);
        },
        serialize: (data) => data,
        deserialize: (data) => data as never,
        timeout: 30_000,
      });
      wss.emit('connection', ws, req);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address !== null && typeof address === 'object');
  return {
    url: `http://127.0.0.1:${address.port}`,
    registrations,
    heartbeats,
    close: () =>
      new Promise<void>((resolve) => {
        if (pendingSocket !== undefined) pendingSocket.close();
        wss.close(() => undefined);
        server.close(() => resolve());
      }),
  };
}

test('createNodeDaemon: register and heartbeat include real health snapshots', { timeout: 60_000 }, async () => {
  const dir = await tempDir('helmx-node-daemon-health-');
  const token = 'health-node:secret-1';
  const hub = await startDoctorHub(token);
  const daemon = await createNodeDaemon({
    hubUrl: hub.url,
    identity: { nodeId: 'health-node', token },
    dataDir: dir,
  });
  try {
    assert.equal(await daemon.waitUntilRegistered(10_000), true, 'should complete registration');
    assert.equal(hub.registrations.length, 1);
    const registerHealth = hub.registrations[0]?.health;
    assert.ok(registerHealth !== undefined, 'register should carry health snapshot');
    assert.ok(registerHealth!.uptimeSec >= 0);
    assert.ok(Number.isFinite(registerHealth!.memTotalBytes) && registerHealth!.memTotalBytes > 0);
    if (registerHealth!.diskTotalBytes !== undefined) assert.ok(registerHealth!.diskTotalBytes > 0);
    assert.ok(Math.abs(registerHealth!.collectedAt - Date.now()) < 60_000);

    // Wait for at least one heartbeat (heartbeatMs = 100ms)
    await waitFor(() => hub.heartbeats.length >= 1, 10_000, 'at least one heartbeat');
    assert.ok(hub.heartbeats.length >= 1, 'should receive heartbeat');
    for (const beat of hub.heartbeats) {
      assert.equal(beat.nodeId, 'health-node');
      assert.ok(beat.input?.health !== undefined, 'heartbeat should carry health snapshot');
      assert.ok(beat.input!.health!.uptimeSec >= 0);
      assert.ok(beat.input!.health!.memFreeBytes > 0);
    }
  } finally {
    await daemon.close();
    await hub.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. Hard stdio drain timeout guard: detached grandchild continuously writes to stdout
// ---------------------------------------------------------------------------

/**
 * Spawn a detached grandchild that writes to inherited stdout every 20ms and exits after 5s
 * (self-bounded so no orphan processes leak across test runs, yet long enough to outlast
 * abort/timeout kill windows while the runner waits on pipe drain). The parent stays alive for
 * 3s, i.e. past the kill windows, so the kill always targets a live tree root (on Windows
 * `taskkill /T` needs the root alive to walk to descendants).
 */
function makeOrphanProgram(pidFile: string): string {
  return [
    "const fs = require('node:fs');",
    "const cp = require('node:child_process');",
    "const childCode = 'const t0 = Date.now(); setInterval(() => { if (Date.now() - t0 > 5000) process.exit(0); process.stdout.write(String(Date.now() % 10)); }, 20);';",
    "const child = cp.spawn(process.execPath, ['-e', childCode], { stdio: ['ignore', 'inherit', 'inherit'], detached: true });",
    `if (child.pid) fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
    'child.unref();',
    'setTimeout(() => {}, 3000);',
  ].join(' ');
}

async function killOrphanGrandchild(pidFile: string): Promise<void> {
  const raw = await fs.readFile(pidFile, 'utf8').catch(() => '');
  const pid = Number(raw.trim());
  if (Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already exited
    }
  }
}

test('envAbortExec 500ms drain guard does not hang when grandchild holds stdout open', { timeout: 60_000 }, async () => {
  const dir = await tempDir('helmx-node-drain-abort-');
  const pidFile = path.join(dir, 'grandchild.pid');
  let markFirstOutput: (() => void) | undefined;
  const firstOutput = new Promise<void>((resolve) => {
    markFirstOutput = resolve;
  });
  const server = createNodeEnvRpcServer({
    defaultCwd: dir,
    abortDrainGraceMs: 200,
    onExecOutput: (ev) => {
      if (ev.text.length > 0) markFirstOutput?.();
    },
  });
  try {
    const start = Date.now();
    const pending = server.envExec({
      execId: 'drain-abort',
      command: [process.execPath, '-e', makeOrphanProgram(pidFile)],
      timeout: 60,
    });
    // Wait until detached grandchild starts writing to the pipe while still holding stdout open.
    await firstOutput;
    assert.equal(server.getActiveExecCount(), 1, 'exec should still be active while grandchild holds pipe open');
    await server.envAbortExec('drain-abort');
    const result = await pending;
    const elapsed = Date.now() - start;
    assert.equal(result.ok, false, 'should settle with failure');
    assert.equal(!result.ok && result.error.code, 'aborted', 'error code should be aborted');
    if (!result.ok) {
      assert.match(result.error.message, /aborted|drain/i);
    }
    assert.ok(elapsed < 10_000, `abort should settle within drain grace period (actual ${elapsed}ms)`);
    // dispose must not hang while grandchild still holds pipe open
    const disposeStart = Date.now();
    await server.dispose();
    assert.ok(Date.now() - disposeStart < 10_000, 'dispose must not hang');
  } finally {
    await server.dispose();
    await killOrphanGrandchild(pidFile);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('command timeout drain guard forces timeout settlement without hanging dispose', { timeout: 60_000 }, async () => {
  const dir = await tempDir('helmx-node-drain-timeout-');
  const pidFile = path.join(dir, 'grandchild.pid');
  const server = createNodeEnvRpcServer({ defaultCwd: dir, abortDrainGraceMs: 200 });
  try {
    const start = Date.now();
    const result = await server.envExec({
      execId: 'drain-timeout',
      command: [process.execPath, '-e', makeOrphanProgram(pidFile)],
      timeout: 1, // 1s timeout + 200ms drain grace
    });
    const elapsed = Date.now() - start;
    assert.equal(result.ok, false, 'should settle with failure');
    assert.equal(!result.ok && result.error.code, 'timeout', 'error code should be timeout');
    if (!result.ok) {
      // POSIX: the detached grandchild (own session) survives the process-group kill and keeps the inherited
      // stdout open, so the node-side drain guard settles the call with its own message. Windows:
      // `taskkill /T` terminates the whole tree including that grandchild, the pipes close at once, and the
      // SDK's own timeout settles first (`timeout:1`). Both are explicit timeout failures.
      if (process.platform === 'win32') assert.match(result.error.message, /^timeout:1$/);
      else assert.match(result.error.message, /timed out after 1 seconds/);
    }
    assert.ok(elapsed < 10_000, `timeout should settle within drain grace period (actual ${elapsed}ms)`);
    const disposeStart = Date.now();
    await server.dispose();
    assert.ok(Date.now() - disposeStart < 10_000, 'dispose must not hang');
  } finally {
    await server.dispose();
    await killOrphanGrandchild(pidFile);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. helmx-node doctor [--json]
// ---------------------------------------------------------------------------

interface Captured {
  out: string;
  err: string;
  code: number;
}

async function runCli(argv: string[], env: NodeJS.ProcessEnv = {}): Promise<Captured> {
  let out = '';
  let err = '';
  const code = await runNodeCli(argv, {
    // Strip host-managed HELMX_* variables so doctor's Hub target (HELMX_HUB_URL overrides
    // identity file) and token come strictly from the test fixture.
    env: { ...sanitizedHostEnv(), ...env },
    out: (t) => (out += t),
    err: (t) => (err += t),
  });
  return { out, err, code };
}

test('doctor reports ok=false with exit code 1 when identity is unbound', { timeout: 60_000 }, async () => {
  const dir = await tempDir('helmx-node-doctor-none-');
  try {
    // Point Herdr IPC probe to an isolated path instead of real ~/.config/herdr
    const result = await runCli(['doctor', '--data-dir', dir, '--json'], { HERDR_SOCKET_PATH: path.join(dir, 'no.sock') });
    assert.equal(result.code, 1, `expected exit code 1, got ${result.code} (out=${result.out})`);
    const report = JSON.parse(result.out) as { ok: boolean; checks: { id: string; status: string }[] };
    assert.equal(report.ok, false);
    const identity = report.checks.find((c) => c.id === 'identity');
    assert.equal(identity?.status, 'error');
    assert.equal(report.checks.find((c) => c.id === 'hub')?.status, 'error');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('doctor reports error when node.json has 0644 permissions (exit code 1; skipped on Windows without POSIX modes)', { timeout: 60_000 }, async () => {
  if (process.platform === 'win32') return; // NTFS uses ACLs rather than stat.mode 0644; production check exempts win32
  const dir = await tempDir('helmx-node-doctor-mode-');
  try {
    await writeNodeIdentity(dir, { nodeId: 'mode-node', token: 'mode-node:secret-1', hubUrl: 'http://127.0.0.1:3202' });
    await fs.chmod(path.join(dir, 'node.json'), 0o644);
    const result = await runCli(['doctor', '--data-dir', dir, '--json'], { HERDR_SOCKET_PATH: path.join(dir, 'no.sock') });
    assert.equal(result.code, 1);
    const report = JSON.parse(result.out) as { ok: boolean; checks: { id: string; status: string; message: string }[] };
    assert.equal(report.ok, false);
    const identity = report.checks.find((c) => c.id === 'identity');
    assert.equal(identity?.status, 'error');
    assert.match(identity?.message ?? '', /0600|0644/);
    // Non-JSON mode also works
    const textResult = await runCli(['doctor', '--data-dir', dir], { HERDR_SOCKET_PATH: path.join(dir, 'no.sock') });
    assert.equal(textResult.code, 1);
    assert.match(textResult.out, /identity/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('doctor warns on root privilege while remaining ok=true (exit code 0) when identity and Hub pass', { timeout: 60_000 }, async () => {
  const dir = await tempDir('helmx-node-doctor-root-');
  const token = 'doctor-ok-node:secret-1';
  const hub = await startDoctorHub(token);
  try {
    await writeNodeIdentity(dir, { nodeId: 'doctor-ok-node', token, hubUrl: hub.url });
    const report = await runNodeDoctor({
      dataDir: dir,
      env: { ...sanitizedHostEnv(), HERDR_SOCKET_PATH: path.join(dir, 'no.sock') },
      checkPrivilege: async () => ({ isRoot: true, passwordlessSudo: false }),
    });
    const privilege = report.checks.find((c) => c.id === 'privilege');
    assert.equal(privilege?.status, 'warn');
    assert.match(privilege?.message ?? '', /root or passwordless sudo/);
    assert.equal(report.checks.find((c) => c.id === 'identity')?.status, 'ok');
    assert.equal(report.checks.find((c) => c.id === 'hub')?.status, 'ok');
    assert.equal(report.ok, true, 'warning must not mark overall health as failed');

    const result = await runCli(
      ['doctor', '--data-dir', dir, '--json'],
      { HERDR_SOCKET_PATH: path.join(dir, 'no.sock'), HELMX_DOCTOR_TEST: '1' },
    );
    // CLI cannot mock checkPrivilege: hub check uses a real WS probe with valid identity and Hub.
    // This verifies the CLI exit code matches overall ok even with warnings.
    assert.equal(result.code, report.ok ? 0 : 1);
  } finally {
    await hub.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('doctor performs read-only WS Hub probe (zero register calls, zero eviction) and never leaks token', { timeout: 60_000 }, async (t) => {
  const dir = await tempDir('helmx-node-doctor-hub-');
  const token = 'doctor-hub-node:secret-1';
  // Same nodeId is online: sending register would evict it, so read-only probe must never send register.
  const hub = await startDoctorHub(token);
  t.after(async () => {
    await hub.close();
    await fs.rm(dir, { recursive: true, force: true });
  }, { timeout: 60_000 });
  await writeNodeIdentity(dir, { nodeId: 'doctor-hub-node', token, hubUrl: hub.url });
  const report = await runNodeDoctor({
    dataDir: dir,
    env: { ...sanitizedHostEnv(), HERDR_SOCKET_PATH: path.join(dir, 'no.sock') },
    checkPrivilege: async () => ({ isRoot: false, passwordlessSudo: false }),
  });
  assert.equal(report.ok, true, JSON.stringify(report.checks));
  const hubCheck = report.checks.find((c) => c.id === 'hub');
  assert.equal(hubCheck?.status, 'ok');
  assert.match(hubCheck?.message ?? '', /token not validated/);
  const details = (hubCheck?.details ?? {}) as { rttMs?: number; hubUrl?: string };
  assert.equal(typeof details.rttMs, 'number');
  assert.ok(details.rttMs! >= 0);
  assert.equal(details.hubUrl, hub.url);
  // Read-only invariant: Hub must never receive register (registering with same nodeId evicts active daemon)
  assert.equal(hub.registrations.length, 0, 'doctor must never send register');
  // Report JSON must never expose token or secret
  const serialized = JSON.stringify(report);
  assert.equal(serialized.includes(token), false, 'report must not expose token');
  assert.equal(serialized.includes('secret-1'), false);
  // CLI --json output must not leak token either
  const cli = await runCli(['doctor', '--data-dir', dir, '--json'], { HERDR_SOCKET_PATH: path.join(dir, 'no.sock') });
  assert.equal(cli.code, 0, cli.out + cli.err);
  assert.equal(cli.out.includes(token), false, 'CLI output must not expose token');
  const cliReport = JSON.parse(cli.out) as { ok: boolean; hubUrl: string };
  assert.equal(cliReport.ok, true);
  assert.equal(cliReport.hubUrl, hub.url);
});

test('doctor probe does not disrupt an online daemon with the same nodeId', { timeout: 60_000 }, async (t) => {
  const dir = await tempDir('helmx-node-doctor-live-');
  const token = 'doctor-live-node:secret-1';
  const hub = await startDoctorHub(token);
  t.after(async () => {
    await hub.close();
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }, { timeout: 60_000 });
  const daemon = await createNodeDaemon({
    hubUrl: hub.url,
    identity: { nodeId: 'doctor-live-node', token },
    dataDir: dir,
  });
  try {
    assert.equal(await daemon.waitUntilRegistered(10_000), true);
    // Write node.json so doctor reads identity from disk (daemon path does not write it).
    await writeNodeIdentity(dir, { nodeId: 'doctor-live-node', token, hubUrl: hub.url });
    const registrationsBefore = hub.registrations.length;

    // Run doctor while daemon is online: read-only probe must not trigger disconnect/reconnect
    // (old implementation re-registered the same nodeId, evicting the live daemon and killing execs).
    const report = await runNodeDoctor({
      dataDir: dir,
      env: { ...sanitizedHostEnv(), HERDR_SOCKET_PATH: path.join(dir, 'no.sock') },
      checkPrivilege: async () => ({ isRoot: false, passwordlessSudo: false }),
    });
    assert.equal(report.ok, true, JSON.stringify(report.checks));
    assert.equal(daemon.isConnected(), true, 'doctor must not disrupt live daemon connection');
    assert.equal(hub.registrations.length, registrationsBefore, 'doctor must not trigger re-registration');
    await delay(300);
    assert.equal(daemon.isConnected(), true, 'connection should remain stable after probe');
  } finally {
    // Fixture hub.close only closes latest socket: close daemon first so server.close does not hang.
    await daemon.close().catch(() => undefined);
  }
});

test('doctor reports hub error truthfully when Hub is unreachable', { timeout: 60_000 }, async () => {
  const dir = await tempDir('helmx-node-doctor-dead-');
  try {
    // Nothing listens on port 1: handshake fails immediately with connection refused
    await writeNodeIdentity(dir, { nodeId: 'doctor-dead-node', token: 'doctor-dead-node:secret-1', hubUrl: 'http://127.0.0.1:1' });
    const report = await runNodeDoctor({
      dataDir: dir,
      env: sanitizedHostEnv(),
      connectTimeoutMs: 2_000,
      checkPrivilege: async () => ({ isRoot: false, passwordlessSudo: false }),
    });
    assert.equal(report.ok, false);
    const hubCheck = report.checks.find((c) => c.id === 'hub');
    assert.equal(hubCheck?.status, 'error');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('doctor reports Linux systemd user linger status only when helmx-node.service exists', { timeout: 60_000 }, async (t) => {
  const dir = await tempDir('helmx-node-doctor-linger-');
  const home = path.join(dir, 'home');
  const lingerDir = path.join(dir, 'linger');
  const token = 'doctor-linger:secret-1';
  const hub = await startDoctorHub(token);
  t.after(async () => {
    await hub.close();
    await fs.rm(dir, { recursive: true, force: true });
  }, { timeout: 60_000 });

  await writeNodeIdentity(dir, { nodeId: 'doctor-linger', token, hubUrl: hub.url });
  await fs.mkdir(lingerDir, { recursive: true });

  // No unit installed -> no service check
  const noService = await runNodeDoctor({
    dataDir: dir,
    platform: 'linux',
    serviceHome: home,
    lingerDir,
    lingerUsername: 'alice',
    checkPrivilege: async () => ({ isRoot: false, passwordlessSudo: false }),
  });
  assert.equal(noService.checks.some((c) => c.id === 'service'), false);

  // Unit exists + linger disabled -> warn, overall ok=true
  const unitDir = path.join(home, '.config', 'systemd', 'user');
  await fs.mkdir(unitDir, { recursive: true });
  await fs.writeFile(path.join(unitDir, 'helmx-node.service'), '[Service]\nExecStart=/usr/bin/node /opt/cli.js start\n', 'utf8');
  const disabled = await runNodeDoctor({
    dataDir: dir,
    platform: 'linux',
    serviceHome: home,
    lingerDir,
    lingerUsername: 'alice',
    checkPrivilege: async () => ({ isRoot: false, passwordlessSudo: false }),
  });
  assert.equal(disabled.ok, true);
  const warnCheck = disabled.checks.find((c) => c.id === 'service');
  assert.equal(warnCheck?.status, 'warn');
  assert.match(warnCheck?.message ?? '', /sudo loginctl enable-linger alice/);

  // Linger enabled -> ok
  await fs.writeFile(path.join(lingerDir, 'alice'), '', 'utf8');
  const enabled = await runNodeDoctor({
    dataDir: dir,
    platform: 'linux',
    serviceHome: home,
    lingerDir,
    lingerUsername: 'alice',
    checkPrivilege: async () => ({ isRoot: false, passwordlessSudo: false }),
  });
  assert.equal(enabled.ok, true);
  assert.equal(enabled.checks.find((c) => c.id === 'service')?.status, 'ok');

  // Root user linger disabled warning omits sudo prefix
  const rootWarn = await runNodeDoctor({
    dataDir: dir,
    platform: 'linux',
    serviceHome: home,
    lingerDir,
    lingerUsername: 'root',
    checkPrivilege: async () => ({ isRoot: true, passwordlessSudo: false }),
  });
  const rootSvc = rootWarn.checks.find((c) => c.id === 'service');
  assert.equal(rootSvc?.status, 'warn');
  assert.match(rootSvc?.message ?? '', /run: loginctl enable-linger root$/);
  assert.equal((rootSvc?.message ?? '').includes('sudo loginctl enable-linger root'), false);
});

test('doctor release check validates current.json integrity and skew in release mode only', { timeout: 60_000 }, async (t) => {
  const dir = await tempDir('helmx-node-doctor-release-');
  const token = 'doctor-rel:secret-1';
  const hub = await startDoctorHub(token);
  t.after(async () => {
    await hub.close();
    await fs.rm(dir, { recursive: true, force: true });
  }, { timeout: 60_000 });
  await writeNodeIdentity(dir, { nodeId: 'doctor-rel', token, hubUrl: hub.url });

  // Source mode omits release check even if current.json is corrupt
  await fs.writeFile(path.join(dir, 'current.json'), '{bad', 'utf8');
  const sourceReport = await runNodeDoctor({
    dataDir: dir,
    installMode: 'source',
    checkPrivilege: async () => ({ isRoot: false, passwordlessSudo: false }),
  });
  assert.equal(sourceReport.ok, true);
  assert.equal(sourceReport.checks.some((c) => c.id === 'release'), false);

  // Release mode with corrupt current.json -> error
  const corruptReport = await runNodeDoctor({
    dataDir: dir,
    installMode: 'release',
    checkPrivilege: async () => ({ isRoot: false, passwordlessSudo: false }),
  });
  assert.equal(corruptReport.ok, false);
  assert.equal(corruptReport.checks.find((c) => c.id === 'release')?.status, 'error');

  // Missing staged entryPath -> error
  const missingEntry = path.join(dir, 'releases', '0.8.0', 'dist', 'cli.js');
  await writeCurrentRelease(dir, {
    version: '0.8.0',
    updatedAt: new Date().toISOString(),
    entries: { entryPath: missingEntry },
  });
  const missingReport = await runNodeDoctor({
    dataDir: dir,
    installMode: 'release',
    checkPrivilege: async () => ({ isRoot: false, passwordlessSudo: false }),
  });
  assert.equal(missingReport.ok, false);
  assert.equal(missingReport.checks.find((c) => c.id === 'release')?.status, 'error');

  // Valid staged entry with older launcher -> ok; newer launcher -> warn
  await fs.mkdir(path.dirname(missingEntry), { recursive: true });
  await fs.writeFile(missingEntry, '#!/usr/bin/env node\n', 'utf8');
  const okReport = await runNodeDoctor({
    dataDir: dir,
    installMode: 'release',
    launcherVersion: '0.7.2',
    checkPrivilege: async () => ({ isRoot: false, passwordlessSudo: false }),
  });
  assert.equal(okReport.ok, true);
  assert.equal(okReport.checks.find((c) => c.id === 'release')?.status, 'ok');

  const skewReport = await runNodeDoctor({
    dataDir: dir,
    installMode: 'release',
    launcherVersion: '9.0.0',
    checkPrivilege: async () => ({ isRoot: false, passwordlessSudo: false }),
  });
  assert.equal(skewReport.ok, true);
  assert.equal(skewReport.checks.find((c) => c.id === 'release')?.status, 'warn');
});
