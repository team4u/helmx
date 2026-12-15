import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { test, type TestContext } from 'vitest';
import { deferred, sleep as delay } from '@helmx/test-kit';
import { sanitizedHostEnv, useTempDir as makeDir } from '@helmx/test-kit/node';
import { collectNodeHealth, createNodeDaemon, writeNodeIdentity } from '../src/daemon/index.js';
import { runNodeDoctor } from '../src/daemon/doctor.js';
import { writeCurrentRelease } from '../src/daemon/upgrader.js';
import { assertRpcErr, openEnvRpcServer, openTokenHub, runCli as runBaseCli, waitFor } from './helpers/node-cli-helpers.js';

const nonRoot = async () => ({ isRoot: false, passwordlessSudo: false });
const runCli = (argv: string[], env: NodeJS.ProcessEnv = {}) => runBaseCli(argv, { env: { ...sanitizedHostEnv(), ...env } });

async function makeDoctorEnv(t: TestContext, prefix: string, nodeId: string) {
  const dir = makeDir(t, prefix);
  const token = `${nodeId}:secret-1`;
  const hub = await openTokenHub(t, { expectedToken: token, heartbeatMs: 100 });
  await writeNodeIdentity(dir, { nodeId, token, hubUrl: hub.url });
  return { dir, token, hub, env: { ...sanitizedHostEnv(), HERDR_SOCKET_PATH: path.join(dir, 'no.sock') } };
}

const makeOrphanProgram = (pidFile: string) =>
  `const fs=require('node:fs'),cp=require('node:child_process');const c=cp.spawn(process.execPath,['-e','const t0=Date.now();setInterval(()=>{if(Date.now()-t0>5000)process.exit(0);process.stdout.write(String(Date.now()%10));},20);'],{stdio:['ignore','inherit','inherit'],detached:true});if(c.pid)fs.writeFileSync(${JSON.stringify(pidFile)},String(c.pid));c.unref();setTimeout(()=>{},3000);`;

async function killOrphan(pidFile: string): Promise<void> {
  const pid = Number((await fs.readFile(pidFile, 'utf8').catch(() => '')).trim());
  if (Number.isInteger(pid) && pid > 0) try { process.kill(pid, 'SIGKILL'); } catch { /* exited */ }
}

test('collectNodeHealth returns valid base metrics and disk space fields; daemon register & heartbeat carry health snapshots', async (t) => {
  const snap = await collectNodeHealth();
  assert.ok(snap.collectedAt > 0 && snap.uptimeSec >= 0 && snap.loadAvg.length === 3 && snap.loadAvg.every((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0));
  assert.ok(snap.memFreeBytes > 0 && snap.memTotalBytes > 0 && snap.memFreeBytes <= snap.memTotalBytes);
  if (snap.diskFreeBytes !== undefined && snap.diskTotalBytes !== undefined) assert.ok(snap.diskFreeBytes > 0 && snap.diskTotalBytes > 0 && snap.diskFreeBytes <= snap.diskTotalBytes);

  const { dir, token, hub } = await makeDoctorEnv(t, 'helmx-node-health-', 'health-node');
  const targeted = await collectNodeHealth(dir), fallback = await collectNodeHealth(path.join(dir, 'no-such-dir'));
  assert.ok(targeted.collectedAt > 0 && fallback.uptimeSec >= 0);
  if (targeted.diskFreeBytes !== undefined) assert.ok(targeted.diskFreeBytes > 0);
  if (fallback.diskFreeBytes !== undefined) assert.ok(fallback.diskFreeBytes > 0);

  const daemon = await createNodeDaemon({ hubUrl: hub.url, identity: { nodeId: 'health-node', token }, dataDir: dir });
  t.onTestFinished(() => daemon.close());
  assert.equal(await daemon.waitUntilRegistered(10_000), true);
  const rh = hub.registrations[0]?.health;
  assert.ok(rh && rh.uptimeSec >= 0 && Number.isFinite(rh.memTotalBytes) && rh.memTotalBytes > 0 && Math.abs(rh.collectedAt - Date.now()) < 60_000);
  if (rh.diskTotalBytes !== undefined) assert.ok(rh.diskTotalBytes > 0);
  await waitFor(() => hub.heartbeats.length >= 1, 10_000, 'heartbeat');
  for (const beat of hub.heartbeats) assert.ok(beat.nodeId === 'health-node' && beat.input?.health && beat.input.health.uptimeSec >= 0 && beat.input.health.memFreeBytes > 0);
});

test('envAbortExec and command timeout drain guards settle without hanging when grandchild holds stdout open', async (t) => {
  const firstOut = deferred<void>();
  const { dir: d1, server: s1 } = openEnvRpcServer(t, 'helmx-node-drain-abort-', {
    abortDrainGraceMs: 200, onExecOutput: (ev) => { if (ev.text.length > 0) firstOut.resolve(); },
  });
  const pf1 = path.join(d1, 'grandchild.pid');
  t.onTestFinished(() => killOrphan(pf1));
  const t0 = Date.now();
  const pending = s1.envExec({ execId: 'drain-abort', command: [process.execPath, '-e', makeOrphanProgram(pf1)], timeout: 60 });
  await firstOut.promise;
  assert.equal(s1.getActiveExecCount(), 1);
  await s1.envAbortExec('drain-abort');
  assertRpcErr(await pending, 'aborted', /aborted|drain/i);
  assert.ok(Date.now() - t0 < 10_000);
  const ds1 = Date.now();
  await s1.dispose();
  assert.ok(Date.now() - ds1 < 10_000);

  const { dir: d2, server: s2 } = openEnvRpcServer(t, 'helmx-node-drain-timeout-', { abortDrainGraceMs: 200 });
  const pf2 = path.join(d2, 'grandchild.pid');
  t.onTestFinished(() => killOrphan(pf2));
  const t1 = Date.now();
  assertRpcErr(await s2.envExec({ execId: 'drain-timeout', command: [process.execPath, '-e', makeOrphanProgram(pf2)], timeout: 1 }), 'timeout', process.platform === 'win32' ? /^timeout:1$/ : /timed out after 1 seconds/);
  assert.ok(Date.now() - t1 < 10_000);
  const ds2 = Date.now();
  await s2.dispose();
  assert.ok(Date.now() - ds2 < 10_000);
});

test('doctor: unbound identity, 0644 permissions, unreachable hub, and root privilege warning', async (t) => {
  const dir = makeDir(t, 'helmx-node-doctor-none-');
  const herdrEnv = { HERDR_SOCKET_PATH: path.join(dir, 'no.sock') };
  const unbound = await runCli(['doctor', '--data-dir', dir, '--json'], herdrEnv);
  assert.equal(unbound.code, 1);
  const repU = JSON.parse(unbound.out) as { ok: boolean; checks: { id: string; status: string }[] };
  assert.deepEqual([repU.ok, repU.checks.find((c) => c.id === 'identity')?.status, repU.checks.find((c) => c.id === 'hub')?.status], [false, 'error', 'error']);

  if (process.platform !== 'win32') {
    await writeNodeIdentity(dir, { nodeId: 'mode-node', token: 'mode-node:secret-1', hubUrl: 'http://127.0.0.1:3202' });
    await fs.chmod(path.join(dir, 'node.json'), 0o644);
    const r = await runCli(['doctor', '--data-dir', dir, '--json'], herdrEnv);
    const rep = JSON.parse(r.out) as { ok: boolean; checks: { id: string; status: string; message: string }[] };
    const idCheck = rep.checks.find((c) => c.id === 'identity');
    assert.deepEqual([r.code, rep.ok, idCheck?.status], [1, false, 'error']);
    assert.match(idCheck?.message ?? '', /0600|0644/);
    const txt = await runCli(['doctor', '--data-dir', dir], herdrEnv);
    assert.equal(txt.code, 1);
    assert.match(txt.out, /identity/);
  }

  const deadDir = makeDir(t, 'helmx-node-doctor-dead-');
  await writeNodeIdentity(deadDir, { nodeId: 'doctor-dead-node', token: 'doctor-dead-node:secret-1', hubUrl: 'http://127.0.0.1:1' });
  const deadRep = await runNodeDoctor({ dataDir: deadDir, env: sanitizedHostEnv(), connectTimeoutMs: 2_000, checkPrivilege: nonRoot });
  assert.deepEqual([deadRep.ok, deadRep.checks.find((c) => c.id === 'hub')?.status], [false, 'error']);

  const root = await makeDoctorEnv(t, 'helmx-node-doctor-root-', 'doctor-ok-node');
  const rootRep = await runNodeDoctor({ dataDir: root.dir, env: root.env, checkPrivilege: async () => ({ isRoot: true, passwordlessSudo: false }) });
  const priv = rootRep.checks.find((c) => c.id === 'privilege');
  assert.deepEqual([priv?.status, rootRep.ok, rootRep.checks.find((c) => c.id === 'identity')?.status, rootRep.checks.find((c) => c.id === 'hub')?.status], ['warn', true, 'ok', 'ok']);
  assert.match(priv?.message ?? '', /root or passwordless sudo/);
  const rootCli = await runCli(['doctor', '--data-dir', root.dir, '--json'], { HERDR_SOCKET_PATH: path.join(root.dir, 'no.sock'), HELMX_DOCTOR_TEST: '1' });
  assert.equal(rootCli.code, rootRep.ok ? 0 : 1);
});

test('doctor read-only WS Hub probe leaks no token and does not disrupt an online daemon', async (t) => {
  const { dir, token, hub, env } = await makeDoctorEnv(t, 'helmx-node-doctor-hub-', 'doctor-hub-node');
  const rep = await runNodeDoctor({ dataDir: dir, env, checkPrivilege: nonRoot });
  assert.equal(rep.ok, true, JSON.stringify(rep.checks));
  const hubCheck = rep.checks.find((c) => c.id === 'hub');
  const details = (hubCheck?.details ?? {}) as { rttMs?: number; hubUrl?: string };
  assert.ok(hubCheck?.status === 'ok' && /token not validated/.test(hubCheck.message) && typeof details.rttMs === 'number' && details.rttMs >= 0 && details.hubUrl === hub.url && hub.registrations.length === 0);
  assert.equal(JSON.stringify(rep).includes(token) || JSON.stringify(rep).includes('secret-1'), false);

  const cli = await runCli(['doctor', '--data-dir', dir, '--json'], { HERDR_SOCKET_PATH: path.join(dir, 'no.sock') });
  assert.equal(cli.code, 0, cli.out + cli.err);
  assert.equal(cli.out.includes(token), false);
  const cliRep = JSON.parse(cli.out) as { ok: boolean; hubUrl: string };
  assert.deepEqual([cliRep.ok, cliRep.hubUrl], [true, hub.url]);

  const daemon = await createNodeDaemon({ hubUrl: hub.url, identity: { nodeId: 'doctor-hub-node', token }, dataDir: dir });
  t.onTestFinished(() => daemon.close().catch(() => undefined));
  assert.equal(await daemon.waitUntilRegistered(10_000), true);
  const regBefore = hub.registrations.length;
  assert.equal((await runNodeDoctor({ dataDir: dir, env, checkPrivilege: nonRoot })).ok, true);
  assert.deepEqual([daemon.isConnected(), hub.registrations.length], [true, regBefore]);
  await delay(300);
  assert.equal(daemon.isConnected(), true);
});

test('doctor Linux systemd linger status and release-mode current.json integrity/skew checks', async (t) => {
  const { dir } = await makeDoctorEnv(t, 'helmx-node-doctor-linger-', 'doctor-linger');
  const home = path.join(dir, 'home'), lingerDir = path.join(dir, 'linger');
  await fs.mkdir(lingerDir, { recursive: true });
  const base = { dataDir: dir, platform: 'linux' as const, serviceHome: home, lingerDir, lingerUsername: 'alice', checkPrivilege: nonRoot };

  assert.equal((await runNodeDoctor(base)).checks.some((c) => c.id === 'service'), false);
  const unitDir = path.join(home, '.config', 'systemd', 'user');
  await fs.mkdir(unitDir, { recursive: true });
  await fs.writeFile(path.join(unitDir, 'helmx-node.service'), '[Service]\nExecStart=/usr/bin/node /opt/cli.js start\n', 'utf8');
  const dis = await runNodeDoctor(base);
  assert.deepEqual([dis.ok, dis.checks.find((c) => c.id === 'service')?.status], [true, 'warn']);
  assert.match(dis.checks.find((c) => c.id === 'service')?.message ?? '', /sudo loginctl enable-linger alice/);

  await fs.writeFile(path.join(lingerDir, 'alice'), '', 'utf8');
  assert.equal((await runNodeDoctor(base)).checks.find((c) => c.id === 'service')?.status, 'ok');

  const rootSvc = (await runNodeDoctor({ ...base, lingerUsername: 'root', checkPrivilege: async () => ({ isRoot: true, passwordlessSudo: false }) })).checks.find((c) => c.id === 'service');
  assert.equal(rootSvc?.status, 'warn');
  assert.match(rootSvc?.message ?? '', /run: loginctl enable-linger root$/);
  assert.equal((rootSvc?.message ?? '').includes('sudo loginctl enable-linger root'), false);

  const checkRel = (extra: Partial<Parameters<typeof runNodeDoctor>[0]> = {}) => runNodeDoctor({ dataDir: dir, installMode: 'release', checkPrivilege: nonRoot, ...extra });
  await fs.writeFile(path.join(dir, 'current.json'), '{bad', 'utf8');
  assert.deepEqual([await checkRel({ installMode: 'source' }).then((r) => [r.ok, r.checks.some((c) => c.id === 'release')]), await checkRel().then((r) => [r.ok, r.checks.find((c) => c.id === 'release')?.status])], [[true, false], [false, 'error']]);

  const entry = path.join(dir, 'releases', '0.8.0', 'dist', 'cli.js');
  await writeCurrentRelease(dir, { version: '0.8.0', updatedAt: new Date().toISOString(), entries: { entryPath: entry } });
  const missRep = await checkRel();
  assert.deepEqual([missRep.ok, missRep.checks.find((c) => c.id === 'release')?.status], [false, 'error']);

  await fs.mkdir(path.dirname(entry), { recursive: true });
  await fs.writeFile(entry, '#!/usr/bin/env node\n', 'utf8');
  assert.deepEqual([(await checkRel({ launcherVersion: '0.7.2' })).checks.find((c) => c.id === 'release')?.status, (await checkRel({ launcherVersion: '9.0.0' })).checks.find((c) => c.id === 'release')?.status], ['ok', 'warn']);
});
