/**
 * Tests for `helmx-node doctor`, health snapshots, and hard stdio drain timeout protection:
 * - `collectNodeHealth`: valid base metrics and disk fields, with homedir fallback when target dir is missing;
 * - `createNodeDaemon`: `register` and `heartbeat` include real health snapshots;
 * - `NodeEnvRpcServer`: when a detached descendant continuously writes to inherited stdout,
 *   `envAbortExec` / timeout forces `execOnce` to settle within `abortDrainGraceMs` so `dispose()` never hangs;
 * - `helmx-node doctor [--json]`: unbound identity / 0644 permissions / root warning / read-only
 *   WS Hub probe `rttMs` and zero secret leakage.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { test } from 'vitest';
import { deferred, sleep as delay } from '@helmx/test-kit';
import { sanitizedHostEnv, useTempDir } from '@helmx/test-kit/node';
import { collectNodeHealth, createNodeDaemon, writeNodeIdentity } from '../src/daemon/index.js';
import { runNodeDoctor } from '../src/daemon/doctor.js';
import { writeCurrentRelease } from '../src/daemon/upgrader.js';
import {
  openEnvRpcServer,
  openTokenHub,
  runCli as runBaseCli,
  waitFor,
} from './helpers/node-cli-helpers.js';

const nonRootPrivilege = async () => ({ isRoot: false, passwordlessSudo: false });
const runCli = (argv: string[], env: NodeJS.ProcessEnv = {}) =>
  runBaseCli(argv, { env: { ...sanitizedHostEnv(), ...env } });

test('collectNodeHealth returns valid base metrics and disk space fields', async (t) => {
  const snapshot = await collectNodeHealth();
  assert.equal(typeof snapshot.collectedAt, 'number');
  assert.ok(snapshot.collectedAt > 0);
  assert.ok(snapshot.uptimeSec >= 0);
  assert.ok(Array.isArray(snapshot.loadAvg) && snapshot.loadAvg.length === 3);
  for (const value of snapshot.loadAvg) assert.ok(typeof value === 'number' && Number.isFinite(value) && value >= 0);
  assert.ok(snapshot.memFreeBytes > 0 && snapshot.memTotalBytes > 0 && snapshot.memFreeBytes <= snapshot.memTotalBytes);
  if (snapshot.diskFreeBytes !== undefined && snapshot.diskTotalBytes !== undefined) {
    assert.ok(snapshot.diskFreeBytes > 0 && snapshot.diskTotalBytes > 0 && snapshot.diskFreeBytes <= snapshot.diskTotalBytes);
  }
  const dir = useTempDir(t, 'helmx-node-health-');
  const targeted = await collectNodeHealth(dir);
  assert.ok(targeted.collectedAt > 0);
  if (targeted.diskFreeBytes !== undefined) assert.ok(targeted.diskFreeBytes > 0);
  const fallback = await collectNodeHealth(path.join(dir, 'no-such-dir'));
  assert.ok(fallback.uptimeSec >= 0);
  if (fallback.diskFreeBytes !== undefined) assert.ok(fallback.diskFreeBytes > 0);
});

test('createNodeDaemon: register and heartbeat include real health snapshots', async (t) => {
  const dir = useTempDir(t, 'helmx-node-daemon-health-');
  const token = 'health-node:secret-1';
  const hub = await openTokenHub(t, { expectedToken: token, heartbeatMs: 100 });
  const daemon = await createNodeDaemon({ hubUrl: hub.url, identity: { nodeId: 'health-node', token }, dataDir: dir });
  t.onTestFinished(() => daemon.close());

  assert.equal(await daemon.waitUntilRegistered(10_000), true, 'should complete registration');
  assert.equal(hub.registrations.length, 1);
  const registerHealth = hub.registrations[0]?.health;
  assert.ok(registerHealth !== undefined, 'register should carry health snapshot');
  assert.ok(registerHealth!.uptimeSec >= 0);
  assert.ok(Number.isFinite(registerHealth!.memTotalBytes) && registerHealth!.memTotalBytes > 0);
  if (registerHealth!.diskTotalBytes !== undefined) assert.ok(registerHealth!.diskTotalBytes > 0);
  assert.ok(Math.abs(registerHealth!.collectedAt - Date.now()) < 60_000);

  await waitFor(() => hub.heartbeats.length >= 1, 10_000, 'at least one heartbeat');
  for (const beat of hub.heartbeats) {
    assert.equal(beat.nodeId, 'health-node');
    assert.ok(beat.input?.health !== undefined, 'heartbeat should carry health snapshot');
    assert.ok(beat.input!.health!.uptimeSec >= 0);
    assert.ok(beat.input!.health!.memFreeBytes > 0);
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

test('envAbortExec 500ms drain guard does not hang when grandchild holds stdout open', async (t) => {
  const firstOutput = deferred<void>();
  const { dir, server } = openEnvRpcServer(t, 'helmx-node-drain-abort-', {
    abortDrainGraceMs: 200,
    onExecOutput: (ev) => {
      if (ev.text.length > 0) firstOutput.resolve();
    },
  });
  const pidFile = path.join(dir, 'grandchild.pid');
  t.onTestFinished(() => killOrphanGrandchild(pidFile));
  const start = Date.now();
  const pending = server.envExec({
    execId: 'drain-abort',
    command: [process.execPath, '-e', makeOrphanProgram(pidFile)],
    timeout: 60,
  });
  await firstOutput.promise;
  assert.equal(server.getActiveExecCount(), 1, 'exec should still be active while grandchild holds pipe open');
  await server.envAbortExec('drain-abort');
  const result = await pending;
  assert.equal(!result.ok && result.error.code, 'aborted', 'error code should be aborted');
  if (!result.ok) assert.match(result.error.message, /aborted|drain/i);
  assert.ok(Date.now() - start < 10_000, 'abort should settle within drain grace period');
  const disposeStart = Date.now();
  await server.dispose();
  assert.ok(Date.now() - disposeStart < 10_000, 'dispose must not hang');
});

test('command timeout drain guard forces timeout settlement without hanging dispose', async (t) => {
  const { dir, server } = openEnvRpcServer(t, 'helmx-node-drain-timeout-', { abortDrainGraceMs: 200 });
  const pidFile = path.join(dir, 'grandchild.pid');
  t.onTestFinished(() => killOrphanGrandchild(pidFile));
  const start = Date.now();
  const result = await server.envExec({
    execId: 'drain-timeout',
    command: [process.execPath, '-e', makeOrphanProgram(pidFile)],
    timeout: 1,
  });
  assert.equal(!result.ok && result.error.code, 'timeout', 'error code should be timeout');
  if (!result.ok) {
    assert.match(result.error.message, process.platform === 'win32' ? /^timeout:1$/ : /timed out after 1 seconds/);
  }
  assert.ok(Date.now() - start < 10_000, 'timeout should settle within drain grace period');
  const disposeStart = Date.now();
  await server.dispose();
  assert.ok(Date.now() - disposeStart < 10_000, 'dispose must not hang');
});

test('doctor reports ok=false with exit code 1 when identity is unbound', async (t) => {
  const dir = useTempDir(t, 'helmx-node-doctor-none-')
  // Point Herdr IPC probe to an isolated path instead of real ~/.config/herdr
  const result = await runCli(['doctor', '--data-dir', dir, '--json'], { HERDR_SOCKET_PATH: path.join(dir, 'no.sock') });
  assert.equal(result.code, 1, `expected exit code 1, got ${result.code} (out=${result.out})`);
  const report = JSON.parse(result.out) as { ok: boolean; checks: { id: string; status: string }[] };
  assert.equal(report.ok, false);
  const identity = report.checks.find((c) => c.id === 'identity');
  assert.equal(identity?.status, 'error');
  assert.equal(report.checks.find((c) => c.id === 'hub')?.status, 'error');
});

test('doctor reports error when node.json has 0644 permissions (exit code 1; skipped on Windows without POSIX modes)', async (t) => {
  if (process.platform === 'win32') return; // NTFS uses ACLs rather than stat.mode 0644; production check exempts win32
  const dir = useTempDir(t, 'helmx-node-doctor-mode-')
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
});

test('doctor warns on root privilege while remaining ok=true (exit code 0) when identity and Hub pass', async (t) => {
  const dir = useTempDir(t, 'helmx-node-doctor-root-');
  const token = 'doctor-ok-node:secret-1';
  const hub = await openTokenHub(t, { expectedToken: token, heartbeatMs: 100 });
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
  assert.equal(result.code, report.ok ? 0 : 1);
});

test('doctor performs read-only WS Hub probe (zero register calls, zero eviction) and never leaks token', async (t) => {
  const dir = useTempDir(t, 'helmx-node-doctor-hub-');
  const token = 'doctor-hub-node:secret-1';
  const hub = await openTokenHub(t, { expectedToken: token, heartbeatMs: 100 });
  await writeNodeIdentity(dir, { nodeId: 'doctor-hub-node', token, hubUrl: hub.url });
  const report = await runNodeDoctor({
    dataDir: dir,
    env: { ...sanitizedHostEnv(), HERDR_SOCKET_PATH: path.join(dir, 'no.sock') },
    checkPrivilege: nonRootPrivilege,
  });
  assert.equal(report.ok, true, JSON.stringify(report.checks));
  const hubCheck = report.checks.find((c) => c.id === 'hub');
  assert.equal(hubCheck?.status, 'ok');
  assert.match(hubCheck?.message ?? '', /token not validated/);
  const details = (hubCheck?.details ?? {}) as { rttMs?: number; hubUrl?: string };
  assert.ok(typeof details.rttMs === 'number' && details.rttMs >= 0);
  assert.equal(details.hubUrl, hub.url);
  assert.equal(hub.registrations.length, 0, 'doctor must never send register');
  const serialized = JSON.stringify(report);
  assert.equal(serialized.includes(token), false, 'report must not expose token');
  assert.equal(serialized.includes('secret-1'), false);

  const cli = await runCli(['doctor', '--data-dir', dir, '--json'], { HERDR_SOCKET_PATH: path.join(dir, 'no.sock') });
  assert.equal(cli.code, 0, cli.out + cli.err);
  assert.equal(cli.out.includes(token), false, 'CLI output must not expose token');
  const cliReport = JSON.parse(cli.out) as { ok: boolean; hubUrl: string };
  assert.equal(cliReport.ok, true);
  assert.equal(cliReport.hubUrl, hub.url);
});

test('doctor probe does not disrupt an online daemon with the same nodeId', async (t) => {
  const dir = useTempDir(t, 'helmx-node-doctor-live-');
  const token = 'doctor-live-node:secret-1';
  const hub = await openTokenHub(t, { expectedToken: token, heartbeatMs: 100 });
  const daemon = await createNodeDaemon({ hubUrl: hub.url, identity: { nodeId: 'doctor-live-node', token }, dataDir: dir });
  t.onTestFinished(() => daemon.close().catch(() => undefined));

  assert.equal(await daemon.waitUntilRegistered(10_000), true);
  await writeNodeIdentity(dir, { nodeId: 'doctor-live-node', token, hubUrl: hub.url });
  const registrationsBefore = hub.registrations.length;

  const report = await runNodeDoctor({
    dataDir: dir,
    env: { ...sanitizedHostEnv(), HERDR_SOCKET_PATH: path.join(dir, 'no.sock') },
    checkPrivilege: nonRootPrivilege,
  });
  assert.equal(report.ok, true, JSON.stringify(report.checks));
  assert.equal(daemon.isConnected(), true, 'doctor must not disrupt live daemon connection');
  assert.equal(hub.registrations.length, registrationsBefore, 'doctor must not trigger re-registration');
  await delay(300);
  assert.equal(daemon.isConnected(), true, 'connection should remain stable after probe');
});

test('doctor reports hub error truthfully when Hub is unreachable', async (t) => {
  const dir = useTempDir(t, 'helmx-node-doctor-dead-');
  await writeNodeIdentity(dir, { nodeId: 'doctor-dead-node', token: 'doctor-dead-node:secret-1', hubUrl: 'http://127.0.0.1:1' });
  const report = await runNodeDoctor({
    dataDir: dir,
    env: sanitizedHostEnv(),
    connectTimeoutMs: 2_000,
    checkPrivilege: nonRootPrivilege,
  });
  assert.equal(report.ok, false);
  assert.equal(report.checks.find((c) => c.id === 'hub')?.status, 'error');
});

test('doctor reports Linux systemd user linger status only when helmx-node.service exists', async (t) => {
  const dir = useTempDir(t, 'helmx-node-doctor-linger-');
  const home = path.join(dir, 'home');
  const lingerDir = path.join(dir, 'linger');
  const token = 'doctor-linger:secret-1';
  const hub = await openTokenHub(t, { expectedToken: token, heartbeatMs: 100 });
  await writeNodeIdentity(dir, { nodeId: 'doctor-linger', token, hubUrl: hub.url });
  await fs.mkdir(lingerDir, { recursive: true });
  const baseOpts = { dataDir: dir, platform: 'linux' as const, serviceHome: home, lingerDir, lingerUsername: 'alice', checkPrivilege: nonRootPrivilege };

  const noService = await runNodeDoctor(baseOpts);
  assert.equal(noService.checks.some((c) => c.id === 'service'), false);

  const unitDir = path.join(home, '.config', 'systemd', 'user');
  await fs.mkdir(unitDir, { recursive: true });
  await fs.writeFile(path.join(unitDir, 'helmx-node.service'), '[Service]\nExecStart=/usr/bin/node /opt/cli.js start\n', 'utf8');
  const disabled = await runNodeDoctor(baseOpts);
  assert.equal(disabled.ok, true);
  const warnCheck = disabled.checks.find((c) => c.id === 'service');
  assert.equal(warnCheck?.status, 'warn');
  assert.match(warnCheck?.message ?? '', /sudo loginctl enable-linger alice/);

  await fs.writeFile(path.join(lingerDir, 'alice'), '', 'utf8');
  const enabled = await runNodeDoctor(baseOpts);
  assert.equal(enabled.ok, true);
  assert.equal(enabled.checks.find((c) => c.id === 'service')?.status, 'ok');

  const rootWarn = await runNodeDoctor({
    ...baseOpts,
    lingerUsername: 'root',
    checkPrivilege: async () => ({ isRoot: true, passwordlessSudo: false }),
  });
  const rootSvc = rootWarn.checks.find((c) => c.id === 'service');
  assert.equal(rootSvc?.status, 'warn');
  assert.match(rootSvc?.message ?? '', /run: loginctl enable-linger root$/);
  assert.equal((rootSvc?.message ?? '').includes('sudo loginctl enable-linger root'), false);
});

test('doctor release check validates current.json integrity and skew in release mode only', async (t) => {
  const dir = useTempDir(t, 'helmx-node-doctor-release-');
  const token = 'doctor-rel:secret-1';
  const hub = await openTokenHub(t, { expectedToken: token, heartbeatMs: 100 });
  await writeNodeIdentity(dir, { nodeId: 'doctor-rel', token, hubUrl: hub.url });
  const checkRel = (extra: Partial<Parameters<typeof runNodeDoctor>[0]> = {}) =>
    runNodeDoctor({ dataDir: dir, installMode: 'release', checkPrivilege: nonRootPrivilege, ...extra });

  await fs.writeFile(path.join(dir, 'current.json'), '{bad', 'utf8');
  const sourceReport = await checkRel({ installMode: 'source' });
  assert.equal(sourceReport.ok, true);
  assert.equal(sourceReport.checks.some((c) => c.id === 'release'), false);

  const corruptReport = await checkRel();
  assert.equal(corruptReport.ok, false);
  assert.equal(corruptReport.checks.find((c) => c.id === 'release')?.status, 'error');

  const missingEntry = path.join(dir, 'releases', '0.8.0', 'dist', 'cli.js');
  await writeCurrentRelease(dir, { version: '0.8.0', updatedAt: new Date().toISOString(), entries: { entryPath: missingEntry } });
  const missingReport = await checkRel();
  assert.equal(missingReport.ok, false);
  assert.equal(missingReport.checks.find((c) => c.id === 'release')?.status, 'error');

  await fs.mkdir(path.dirname(missingEntry), { recursive: true });
  await fs.writeFile(missingEntry, '#!/usr/bin/env node\n', 'utf8');
  const okReport = await checkRel({ launcherVersion: '0.7.2' });
  assert.equal(okReport.ok, true);
  assert.equal(okReport.checks.find((c) => c.id === 'release')?.status, 'ok');

  const skewReport = await checkRel({ launcherVersion: '9.0.0' });
  assert.equal(skewReport.ok, true);
  assert.equal(skewReport.checks.find((c) => c.id === 'release')?.status, 'warn');
});
