import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { describe, test, type TestContext } from 'vitest';
import { sanitizedHostEnv, useTempDir as makeDir } from '@helmx/test-kit/node';
import { controlEndpoint, controlRequest, createControlServer } from '../src/control.js';
import { bindIdentityFromJoinToken } from '../src/daemon/index.js';
import { getNodeVersion, writeCurrentRelease } from '../src/daemon/upgrader.js';
import {
  classifyFaultIsolation,
  defaultSpawnDaemon,
  extractDataDirArg,
  isDirectRun,
  resolveServiceEntry,
  type NodeCliIo,
} from '../src/cli.js';
import { getNodeServiceStatus, installNodeService, uninstallNodeService, type ServiceExec } from '../src/daemon/service.js';
import {
  DIST_CLI_ENTRY,
  SRC_CLI_ENTRY,
  TSX_TSCONFIG_PATH,
  USE_DIST_CLI,
  cliFail,
  cliOk,
  distAwareSpawnDaemon,
  openDaemonDir,
  openTokenHub,
  realIsAlive,
  runCli,
  runCliEntry,
  sendRawControl,
  waitFor,
  writePidFile,
  type Captured,
  type PidRecord,
} from './helpers/node-cli-helpers.js';

const openSvcEnv = (t: TestContext, prefix: string) => {
  const dir = makeDir(t, `${prefix}-`), home = makeDir(t, `${prefix}-home-`);
  return { dir, home, cliEntry: path.join(dir, 'cli.js') };
};
const okExec: ServiceExec = { run: async () => ({ code: 0, stdout: 'active', stderr: '' }) };
const failExec: ServiceExec = { run: async () => ({ code: 1, stdout: '', stderr: 'permission denied' }) };
const readPid = async (dir: string) => JSON.parse(await fs.readFile(path.join(dir, 'node.pid'), 'utf8')) as PidRecord;

function makeSvcExec(opts: {
  isActive?: { code: number; stdout: string };
  show?: string;
  journal?: string;
  loginctlFail?: string;
  trace?: string[];
} = {}): ServiceExec {
  return {
    run: async (cmd, args) => {
      opts.trace?.push(`${cmd} ${args.join(' ')}`);
      if (args.includes('is-active')) return { ...(opts.isActive ?? { code: 3, stdout: 'inactive' }), stderr: '' };
      if (cmd === 'systemctl' && args.includes('show') && opts.show !== undefined) return { code: 0, stdout: opts.show, stderr: '' };
      if (cmd === 'journalctl' && opts.journal !== undefined) return { code: 0, stdout: opts.journal, stderr: '' };
      if (cmd === 'loginctl' && opts.loginctlFail !== undefined) return { code: 1, stdout: '', stderr: opts.loginctlFail };
      return { code: 0, stdout: '', stderr: '' };
    },
  };
}

const createDeadUnixSocket = async (sockPath: string): Promise<number> => {
  await fs.mkdir(path.dirname(sockPath), { recursive: true });
  const child = spawn(process.execPath, ['-e', 'require("node:net").createServer().listen(process.argv[1], () => console.log("READY"))', sockPath], { stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise<void>((res, rej) => {
    let out = '';
    child.stdout?.on('data', (c: Buffer) => { out += c.toString('utf8'); if (out.includes('READY')) res(); });
    child.once('error', rej);
    child.once('exit', (code) => { if (!out.includes('READY')) rej(new Error(`helper exited (${code})`)); });
  });
  const pid = child.pid!;
  child.kill('SIGKILL');
  await new Promise<void>((res) => (child.exitCode !== null || child.signalCode !== null ? res() : child.once('exit', () => res())));
  return pid;
};

const controlEndpointClosed = (r: { endpoint: string; instanceId: string }) =>
  async () => (await controlRequest(r.endpoint, { type: 'status', instanceId: r.instanceId })) === null;

async function seedControlStub(
  t: TestContext, dir: string, instanceId: string,
  opts: { state?: 'registered' | 'starting'; mode?: 'source' | 'release'; onStop?: () => void; writePid?: boolean } = {},
): Promise<string> {
  const endpoint = controlEndpoint(dir, instanceId, 'helmx-node');
  const srv = createControlServer({
    endpoint, instanceId,
    onStatus: () => ({ pid: process.pid, state: opts.state ?? 'registered', installMode: opts.mode ?? 'source' }),
    onStop: async () => { opts.onStop?.(); },
  });
  await srv.listening;
  t.onTestFinished(() => srv.close());
  if (opts.writePid !== false) await writePidFile(dir, { pid: process.pid, instanceId, endpoint });
  return endpoint;
}

describe('node-cli-review', { concurrent: true }, () => {
  test('three independent CLI child processes start -d / status / stop: genuine ACK, 0600 pid & socket, clean stop', async (t) => {
    const dir = openDaemonDir(t, 'helmx-review-lifecycle-');
    const hub = await openTokenHub(t, { expectedToken: 'rev-lc:s3cret' });
    await bindIdentityFromJoinToken(dir, 'rev-lc:s3cret', hub.url);

    const tsxLoader = USE_DIST_CLI ? '' : import.meta.resolve('tsx');
    const childCli = (args: string[]): Promise<Captured> => new Promise((res, rej) => {
      const cliArgs = USE_DIST_CLI
        ? [DIST_CLI_ENTRY, ...args, '--data-dir', dir, '--json']
        : ['--import', tsxLoader, SRC_CLI_ENTRY, ...args, '--data-dir', dir, '--json'];
      const child = spawn(process.execPath, cliArgs, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...sanitizedHostEnv(), ...(USE_DIST_CLI ? {} : { TSX_TSCONFIG_PATH }), HELMX_HUB_URL: hub.url },
      });
      let out = '', err = '';
      child.stdout.on('data', (c) => { out += c.toString(); });
      child.stderr.on('data', (c) => { err += c.toString(); });
      const timer = setTimeout(() => { child.kill('SIGKILL'); rej(new Error('CLI child timeout')); }, 20_000);
      child.once('error', (e) => { clearTimeout(timer); rej(e); });
      child.once('close', (code) => { clearTimeout(timer); res({ code: code ?? 1, out, err }); });
    });

    const start = await childCli(['start', '-d']);
    assert.equal(start.code, 0, start.err);
    const payload = JSON.parse(start.out) as { ok: boolean; pid: number; state: string };
    assert.ok(payload.ok && payload.pid > 0 && payload.state === 'registered');
    await waitFor(() => hub.registrations.length >= 1, 10_000, 'Hub receives registration');

    const record = await readPid(dir);
    assert.equal(record.pid, payload.pid);
    assert.match(record.instanceId, /^[0-9a-f]{32}$/);
    assert.ok(realIsAlive(record.pid));
    if (process.platform === 'win32') {
      assert.match(record.endpoint, /^\\\\\.\\pipe\\helmx-node-[0-9a-f]{16}$/);
    } else {
      assert.equal((await fs.stat(path.join(dir, 'node.pid'))).mode & 0o777, 0o600);
      await waitFor(() => fs.stat(record.endpoint).then(() => true, () => false), 5_000, 'control socket created');
      assert.equal(path.dirname(record.endpoint), path.resolve(dir));
      assert.match(path.basename(record.endpoint), /^ctl-[0-9a-f]{12}\.sock$/);
      assert.equal((await fs.stat(record.endpoint)).mode & 0o777, 0o600);
    }

    const status = await childCli(['status']);
    assert.equal(status.code, 0, status.err);
    const st = JSON.parse(status.out) as { pid: number; pidAlive: boolean; state: string };
    assert.deepEqual([st.pid, st.pidAlive, st.state], [record.pid, true, 'registered']);

    const stop = await childCli(['stop']);
    assert.equal(stop.code, 0, stop.err);
    const stopP = JSON.parse(stop.out) as { outcome: string; stopped: boolean };
    assert.deepEqual([stopP.outcome, stopP.stopped, realIsAlive(record.pid)], ['stopped', true, false]);
    await assert.rejects(fs.stat(path.join(dir, 'node.pid')), { code: 'ENOENT' });
    if (process.platform !== 'win32') await waitFor(() => fs.stat(record.endpoint).then(() => false, () => true), 5_000, 'socket removed');
    await waitFor(controlEndpointClosed(record), 5_000, 'control endpoint closed');

    const after = await cliOk<{ pid: number | null; pidAlive: boolean }>(['status', '--data-dir', dir, '--json']);
    assert.deepEqual([after.pid, after.pidAlive], [null, false]);
  });

  test('restart and --token credential rotation replace verified running daemon cleanly', async (t) => {
    const dir = openDaemonDir(t, 'helmx-review-rotate-');
    const hub = await openTokenHub(t, { expectedToken: 'rot-node:tok-1' });

    const p1 = await cliOk<{ ok: boolean; pid: number; state: string }>(['start', '-d', '--hub', hub.url, '--token', 'rot-node:tok-1', '--data-dir', dir, '--json']);
    assert.deepEqual([p1.ok, p1.state], [true, 'registered']);

    const r0 = await cliOk<{ ok: boolean; pid: number; previousPid: number; state: string }>(['restart', '--data-dir', dir, '--json']);
    assert.ok(r0.ok && r0.previousPid === p1.pid && r0.pid !== p1.pid && r0.state === 'registered' && !realIsAlive(p1.pid) && realIsAlive(r0.pid));
    const st = await cliOk<{ pid: number; state: string }>(['status', '--data-dir', dir, '--json']);
    assert.deepEqual([st.pid, st.state], [r0.pid, 'registered']);

    await cliFail(['start', '-d', '--hub', hub.url, '--token', 'other-node:tok-x', '--data-dir', dir, '--json']);
    assert.ok(realIsAlive(r0.pid));

    hub.setExpectedToken('rot-node:tok-2');
    const p2 = await cliOk<{ ok: boolean; pid: number; previousPid?: number; state: string }>(['start', '-d', '--hub', hub.url, '--token', 'rot-node:tok-2', '--data-dir', dir, '--json']);
    assert.ok(p2.ok && p2.previousPid === r0.pid && p2.pid !== r0.pid && p2.state === 'registered' && !realIsAlive(r0.pid) && realIsAlive(p2.pid));

    hub.setExpectedToken('rot-node:tok-3');
    const p3 = await cliOk<{ ok: boolean; pid: number; previousPid?: number; state: string }>(['restart', '--token', 'rot-node:tok-3', '--data-dir', dir, '--json']);
    assert.ok(p3.ok && p3.previousPid === p2.pid && p3.pid !== p2.pid && p3.state === 'registered' && !realIsAlive(p2.pid) && realIsAlive(p3.pid));
    assert.deepEqual(hub.registrations.map((r) => r.token), ['rot-node:tok-1', 'rot-node:tok-1', 'rot-node:tok-2', 'rot-node:tok-3']);
  });

  test('start -d offline reports state=starting truthfully; no token in argv/env/log; wrong nonce & dup start rejected', async (t) => {
    const dirOff = openDaemonDir(t, 'helmx-review-startd-offline-');
    await bindIdentityFromJoinToken(dirOff, 'rev-off:s', 'http://127.0.0.1:1');
    const pOff = await cliOk<{ ok: boolean; pid: number; state: string; message: string }>(['start', '-d', '--data-dir', dirOff, '--json'], { readyTimeoutMs: 10_000 });
    assert.ok(pOff.ok && pOff.state === 'starting' && /not yet complete/.test(pOff.message) && realIsAlive(pOff.pid));
    assert.equal((await cliOk<{ state: string }>(['status', '--data-dir', dirOff, '--json'])).state, 'starting');

    const dir = openDaemonDir(t, 'helmx-review-sec-');
    const hub = await openTokenHub(t, { expectedToken: 'rev-sec:s3cret-value' });
    await bindIdentityFromJoinToken(dir, 'rev-sec:s3cret-value', hub.url);

    let capturedEnv: NodeJS.ProcessEnv | undefined;
    let capturedArgs: readonly string[] = [];
    const p = await cliOk<{ pid: number }>(['start', '-d', '--data-dir', dir, '--json'], {
      spawnDaemon: async (opts) => { capturedEnv = opts.env; capturedArgs = opts.args; return distAwareSpawnDaemon(opts); },
    });
    assert.ok(!JSON.stringify(capturedArgs).includes('s3cret') && !JSON.stringify(capturedArgs).includes('rev-sec:'));
    assert.ok(capturedArgs.includes('start') && capturedArgs.includes(dir));
    assert.ok(!JSON.stringify(capturedEnv ?? {}).includes('s3cret'));
    assert.ok((capturedEnv?.['HELMX_NODE_INSTANCE_ID'] ?? '').length >= 16 && (capturedEnv?.['HELMX_NODE_CONTROL_ENDPOINT'] ?? '').length > 0);

    const record = await readPid(dir);
    const hostile = await sendRawControl(record.endpoint, { type: 'stop', instanceId: 'deadbeef'.repeat(4) }, 5_000);
    assert.deepEqual([hostile?.ok, hostile?.error], [false, 'instance_mismatch']);
    await waitFor(() => realIsAlive(p.pid), 2_000, 'process stays alive on wrong nonce');

    assert.equal((await cliFail(['start', '-d', '--data-dir', dir, '--json'])).code, 'already_running');
    assert.ok(realIsAlive(p.pid));

    await cliOk(['stop', '--data-dir', dir, '--json']);
    assert.equal(realIsAlive(p.pid), false);
    if (process.platform !== 'win32') await waitFor(() => !existsSync(record.endpoint), 5_000, 'control socket removed');
    await waitFor(controlEndpointClosed(record), 5_000, 'control endpoint closed');
    assert.ok(!(await fs.readFile(path.join(dir, 'node.log'), 'utf8').catch(() => '')).includes('s3cret-value'));
  });

  test('unreachable control channel, stale/corrupt pid, leftover lock, and honest spawn failures', async (t) => {
    const dir = openDaemonDir(t, 'helmx-review-pidstate-');
    await bindIdentityFromJoinToken(dir, 'rev-unreach:s', 'http://127.0.0.1:1');
    await writePidFile(dir, { pid: process.pid, instanceId: 'a'.repeat(32), endpoint: path.join(dir, 'no-such.sock') });

    const stopErr = await cliFail(['stop', '--data-dir', dir, '--json']);
    assert.match(stopErr.message, /control channel unreachable/);
    assert.match(stopErr.message, /refusing to signal an unverified process/);
    assert.equal(existsSync(path.join(dir, 'node.pid')), true);
    assert.match((await cliFail(['start', '-d', '--data-dir', dir, '--json'])).message, /control channel is unreachable|cannot verify identity safely/);
    assert.equal(existsSync(path.join(dir, 'node.pid')), true);

    const dead = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    const deadPid = await new Promise<number>((res) => dead.once('exit', () => res(dead.pid ?? 0)));
    await writePidFile(dir, { pid: deadPid, instanceId: 'b'.repeat(32), endpoint: path.join(dir, 'no-such.sock') });
    assert.equal((await cliOk<{ outcome: string }>(['stop', '--data-dir', dir, '--json'])).outcome, 'stale');
    assert.equal(existsSync(path.join(dir, 'node.pid')), false);

    for (const [raw, pat] of [['999999998\n', /invalid|corrupt/], ['{broken', /corrupt/]] as const) {
      await fs.writeFile(path.join(dir, 'node.pid'), raw, 'utf8');
      assert.match((await cliFail(['stop', '--data-dir', dir, '--json'])).message, pat);
      assert.equal(existsSync(path.join(dir, 'node.pid')), true);
    }

    await fs.writeFile(path.join(dir, 'node.start.lock'), '', 'utf8');
    await cliFail(['stop', '--data-dir', dir, '--json']);
    const dir2 = makeDir(t, 'helmx-review-lock-');
    await bindIdentityFromJoinToken(dir2, 'rev-lock:s', 'http://127.0.0.1:1');
    await fs.writeFile(path.join(dir2, 'node.start.lock'), '', 'utf8');
    assert.match((await cliFail(['start', '-d', '--data-dir', dir2, '--json'])).message, /concurrent start conflict|node\.start\.lock/);
    assert.equal(existsSync(path.join(dir2, 'node.start.lock')), true);

    const dirSpawn = makeDir(t, 'helmx-review-spawn-err-');
    await bindIdentityFromJoinToken(dirSpawn, 'rev-spawn:s', 'http://127.0.0.1:1');
    const badBin = await cliFail(['start', '-d', '--data-dir', dirSpawn, '--json'], {
      spawnDaemon: async (o) => {
        const child = spawn(o.nodePath.replace(/node(\.exe)?$/, 'node-no-such-bin$1'), o.args, { detached: true, stdio: 'ignore' });
        const pid = await new Promise<number>((res, rej) => { child.once('error', rej); if (child.pid !== undefined) res(child.pid); });
        return { pid, readyState: 'starting', logPath: path.join(o.dataDir, 'node.log') };
      },
    });
    assert.match(badBin.message, /spawn|failed to start|ENOENT/);
    assert.equal(existsSync(path.join(dirSpawn, 'node.pid')), false);

    const badExit = await cliFail(['start', '-d', '--data-dir', dirSpawn, '--json'], {
      readyTimeoutMs: 5_000,
      spawnDaemon: async (o) => defaultSpawnDaemon({ ...o, args: [path.join(o.dataDir, 'no-such-entry.js'), ...o.args.slice(1)], execArgv: USE_DIST_CLI ? [] : o.execArgv, readyTimeoutMs: 5_000 }),
    });
    assert.match(badExit.message, /exited immediately|did not report ready/);
    assert.equal(existsSync(path.join(dirSpawn, 'node.pid')), false);

    const logDir = path.join(makeDir(t, 'helmx-review-logfail-'), 'data');
    await fs.mkdir(path.join(logDir, 'node.log'), { recursive: true });
    await bindIdentityFromJoinToken(logDir, 'rev-log:s', 'http://127.0.0.1:1');
    assert.match((await cliFail(['start', '-d', '--data-dir', logDir, '--json'])).message, /failed to open log file/);
  });

  test('service entry resolution, connect --once auth rejection, isDirectRun, and install/status/uninstall lifecycle', async (t) => {
    const dir = makeDir(t, 'helmx-review-svc-entry-');
    const pkgSrc = path.join(dir, 'pkg', 'src', 'cli.ts');
    await fs.mkdir(path.dirname(pkgSrc), { recursive: true });
    await fs.writeFile(pkgSrc, '', 'utf8');
    assert.throws(() => resolveServiceEntry(pkgSrc), /pnpm build|compiled artifact/);
    const fakeDist = path.join(dir, 'pkg', 'dist', 'cli.js');
    await fs.mkdir(path.dirname(fakeDist), { recursive: true });
    await fs.writeFile(fakeDist, '', 'utf8');
    assert.equal(resolveServiceEntry(pkgSrc), realpathSync.native(fakeDist));
    await cliOk(['service', 'status', '--data-dir', dir, '--json'], { serviceEntry: fakeDist });

    const hub = await openTokenHub(t, { expectedToken: 'right:s', reject: true });
    const once = await runCli(['connect', hub.url, '--token', 'wrong:s', '--data-dir', dir, '--once', '--json']);
    assert.equal(once.code, 1);
    assert.deepEqual([JSON.parse(once.out).ok, JSON.parse(once.out).registered], [false, false]);
    assert.deepEqual([isDirectRun(new URL(import.meta.url).pathname), isDirectRun('/definitely/not/this/file.js'), isDirectRun(undefined)], [false, false, false]);

    const { dir: sDir, home, cliEntry } = openSvcEnv(t, 'helmx-review-svc');
    const base = { platform: 'linux' as const, serviceHome: home };
    const inst = await installNodeService(cliEntry, sDir, { ...base, execCommand: okExec });
    assert.ok(inst.ok && inst.targetPath!.startsWith(home) && existsSync(inst.targetPath!));
    assert.deepEqual(await getNodeServiceStatus(cliEntry, sDir, { ...base, execCommand: okExec }).then((s) => [s.installed, s.running]), [true, 'running']);
    assert.equal((await uninstallNodeService(cliEntry, sDir, { ...base, execCommand: okExec })).ok, true);
    assert.equal(existsSync(inst.targetPath!), false);

    const reloadFail: ServiceExec = { run: async (_c, a) => (a.includes('daemon-reload') ? { code: 1, stdout: '', stderr: 'reload failed' } : { code: 0, stdout: 'active', stderr: '' }) };
    await assert.rejects(installNodeService(cliEntry, sDir, { ...base, execCommand: reloadFail }), /daemon-reload|reload failed/);
    assert.equal(existsSync(path.join(sDir, 'service', 'helmx-node.service')), true);
    await assert.rejects(installNodeService(cliEntry, sDir, { ...base, execCommand: failExec }), /service registration|permission denied/);

    await installNodeService(cliEntry, sDir, { ...base, execCommand: okExec });
    await assert.rejects(uninstallNodeService(cliEntry, sDir, { ...base, execCommand: failExec }), /platform deregistration failed|permission denied/);
    assert.ok(existsSync(path.join(home, '.config/systemd/user/helmx-node.service')) && existsSync(path.join(sDir, 'service', 'helmx-node.service')));

    const sEnv = openSvcEnv(t, 'helmx-review-svc-status');
    const check = (execCommand: ServiceExec) => getNodeServiceStatus(sEnv.cliEntry, sEnv.dir, { execCommand, platform: 'linux', serviceHome: sEnv.home });
    const notInst = await check(okExec);
    assert.equal(notInst.installed, false);
    assert.match(notInst.detail ?? '', /active unit file is missing/);
    await installNodeService(sEnv.cliEntry, sEnv.dir, { execCommand: okExec, platform: 'linux', serviceHome: sEnv.home });
    assert.equal((await check(okExec)).running, 'running');
    assert.equal((await check({ run: async () => ({ code: 3, stdout: 'inactive', stderr: '' }) })).running, 'stopped');
    const unk = await check({ run: async () => ({ code: null, stdout: '', stderr: 'systemctl: command not found' }) });
    assert.equal(unk.running, 'unknown');
    assert.match(unk.detail ?? '', /status query command failed/);

    const customPath = '/opt/custom tools/bin:/usr/local/bin:/usr/bin';
    const pathInst = await installNodeService(sEnv.cliEntry, sEnv.dir, { execCommand: okExec, platform: 'linux', nodePath: '/usr/bin/node', env: { PATH: customPath }, serviceHome: sEnv.home });
    assert.deepEqual([pathInst.nodePath, pathInst.envPath, pathInst.content.includes(`Environment="PATH=${customPath}"`)], ['/usr/bin/node', customPath, true]);
    assert.equal((await getNodeServiceStatus(sEnv.cliEntry, sEnv.dir, { execCommand: okExec, platform: 'linux', serviceHome: sEnv.home, env: { PATH: '/ignored\nbad' } })).envPath, customPath);
  });

  test('service install guards, one-step --hub --token preflight, takeover, hubUrl update, and refuse unreachable PID', async (t) => {
    const { dir, home, cliEntry } = openSvcEnv(t, 'helmx-review-svc-onestep');
    const lingerDir = path.join(dir, 'linger');
    await fs.mkdir(lingerDir, { recursive: true });
    await fs.writeFile(cliEntry, '', 'utf8');
    const trace: string[] = [];
    const serviceOptions = { platform: 'linux' as const, nodePath: '/usr/bin/node', serviceHome: home, execCommand: makeSvcExec({ loginctlFail: 'not allowed', trace }), lingerDir, lingerUsername: 'alice' };

    assert.equal((await cliFail(['service', 'install', '--data-dir', dir, '--json'], { serviceEntry: cliEntry, serviceOptions })).code, 'missing_identity');
    assert.equal(trace.length, 0);
    for (const sub of ['uninstall', 'status']) {
      for (const flag of ['--token', '--hub']) {
        assert.equal((await cliFail(['service', sub, flag, 'val', '--data-dir', dir, '--json'], { serviceEntry: cliEntry })).code, 'usage_error');
      }
    }

    const rej = await cliFail(
      ['service', 'install', '--hub', 'https://hub.example.com', '--token', 'edge-1:bad', '--data-dir', dir, '--json'],
      { serviceEntry: cliEntry, serviceOptions, probeRegistration: async () => ({ registered: false, rejectReason: 'invalid token' }) },
    );
    assert.deepEqual([rej.code, existsSync(path.join(dir, 'node.json')), trace.length], ['registration_rejected', false, 0]);

    const okP = await cliOk<{ ok: boolean; nodeId: string; hubUrl: string; registration: string; lingerEnabled: boolean; lingerWarning?: string; content: string }>(
      ['service', 'install', '--hub', 'https://hub.example.com', '--token', 'edge-1:good-secret', '--data-dir', dir, '--json'],
      { serviceEntry: cliEntry, serviceOptions, probeRegistration: async () => ({ registered: true }), verifyServiceStarted: async () => undefined },
    );
    assert.deepEqual([okP.ok, okP.nodeId, okP.hubUrl, okP.registration, okP.lingerEnabled], [true, 'edge-1', 'https://hub.example.com', 'registered', false]);
    assert.match(okP.lingerWarning ?? '', /enable-linger alice/);
    for (const s of ['--token', '--hub', 'good-secret']) assert.equal(okP.content.includes(s), false);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, 'node.json'), 'utf8')), { nodeId: 'edge-1', token: 'edge-1:good-secret', hubUrl: 'https://hub.example.com' });
    if (process.platform !== 'win32') assert.equal((await fs.stat(path.join(dir, 'node.json'))).mode & 0o777, 0o600);

    let probed = false;
    await cliFail(
      ['service', 'install', '--hub', 'https://hub.example.com', '--token', 'edge-2:other', '--data-dir', dir, '--json'],
      { serviceEntry: cliEntry, serviceOptions, probeRegistration: async () => { probed = true; return { registered: true }; } },
    );
    assert.equal(probed, false);
    assert.equal((JSON.parse(await fs.readFile(path.join(dir, 'node.json'), 'utf8')) as { nodeId: string }).nodeId, 'edge-1');

    const dirPending = makeDir(t, 'helmx-review-svc-pending-');
    const pendP = await cliOk<{ registration: string }>(
      ['service', 'install', '--hub', 'https://hub.example.com', '--token', 'edge-p:sec', '--data-dir', dirPending, '--json'],
      { serviceEntry: cliEntry, serviceOptions, probeRegistration: async () => ({ registered: false }), verifyServiceStarted: async () => undefined },
    );
    assert.equal(pendP.registration, 'pending');

    let stopCalled = 0, mockAlive = true;
    await seedControlStub(t, dir, 'deadbeef'.repeat(4), { onStop: () => { stopCalled += 1; mockAlive = false; } });
    const instJ = await cliOk<{ ok: boolean; hubUrl: string; stoppedPreviousPid?: number; content: string; lingerEnabled?: boolean }>(
      ['service', 'install', '--data-dir', dir, '--json'],
      { env: { ...sanitizedHostEnv(), HELMX_HUB_URL: 'https://ambient-ignored.example.com' }, isAlive: () => mockAlive, serviceEntry: cliEntry, verifyServiceStarted: async () => undefined, serviceOptions },
    );
    assert.deepEqual([instJ.ok, instJ.hubUrl, instJ.stoppedPreviousPid, instJ.lingerEnabled, instJ.content.includes('--hub'), stopCalled, existsSync(path.join(dir, 'node.pid'))], [true, 'https://hub.example.com', process.pid, false, false, 1, false]);

    const updJ = await cliOk<{ hubUrl: string; content: string }>(
      ['service', 'install', '--hub', 'https://rebound.example.com', '--data-dir', dir, '--json'],
      { serviceEntry: cliEntry, verifyServiceStarted: async () => undefined, serviceOptions },
    );
    assert.deepEqual([updJ.hubUrl, updJ.content.includes('--hub'), (JSON.parse(await fs.readFile(path.join(dir, 'node.json'), 'utf8')) as { hubUrl: string }).hubUrl], ['https://rebound.example.com', false, 'https://rebound.example.com']);

    const stHuman = await runCli(['service', 'status', '--data-dir', dir], { serviceEntry: cliEntry, serviceOptions: { ...serviceOptions, execCommand: okExec } });
    assert.equal(stHuman.code, 0, stHuman.err);
    assert.match(stHuman.out, /warn:\s+systemd user lingering is disabled for alice/);

    let orphanAlive = true;
    await seedControlStub(t, dir, 'cafebabe'.repeat(4), { onStop: () => { orphanAlive = false; } });
    const uninst = await cliOk<{ stoppedPreviousPid?: number }>(['service', 'uninstall', '--data-dir', dir, '--json'], {
      isAlive: () => orphanAlive, serviceEntry: cliEntry, serviceOptions: { platform: 'linux', serviceHome: home, execCommand: makeSvcExec({ loginctlFail: 'not allowed' }) },
    });
    assert.deepEqual([uninst.stoppedPreviousPid, existsSync(path.join(dir, 'node.pid'))], [process.pid, false]);

    const deadHome = makeDir(t, 'helmx-review-svc-refuse-home-');
    await writePidFile(dir, { pid: 777_777, instanceId: '00112233'.repeat(4), endpoint: path.join(dir, 'missing.sock') });
    const refused = await cliFail(['service', 'install', '--data-dir', dir, '--json'], {
      isAlive: (pid) => pid === 777_777, serviceEntry: cliEntry, serviceOptions: { platform: 'linux', serviceHome: deadHome, execCommand: makeSvcExec() },
    });
    assert.match(refused.message, /refusing to signal an unverified process/);
    assert.equal(existsSync(path.join(deadHome, '.config/systemd/user/helmx-node.service')), false);
  });

  test('service install post-start verification: new instanceId, Linux crash loops, slow-boot preservation, stale/linger', async (t) => {
    const { dir, home, cliEntry } = openSvcEnv(t, 'helmx-review-svc-verify');
    const lingerDir = path.join(dir, 'linger');
    await fs.mkdir(lingerDir, { recursive: true });
    await fs.writeFile(cliEntry, '', 'utf8');
    await bindIdentityFromJoinToken(dir, 'verify-1:sec', 'https://bound.example.com');
    const baseSvc = { platform: 'linux' as const, nodePath: '/usr/bin/node', serviceHome: home, lingerDir, lingerUsername: 'root' };
    const activeShow = 'ActiveState=active\nSubState=running\nResult=success\nExecMainStatus=0\n';

    const oldId = '11111111'.repeat(4);
    const oldEp = await seedControlStub(t, dir, oldId, { mode: 'release' });
    const slowCalls: string[] = [];
    const fpErr = await cliFail(['service', 'install', '--data-dir', dir, '--json'], {
      readyTimeoutMs: 350, isAlive: () => false, serviceEntry: cliEntry,
      serviceOptions: {
        ...baseSvc, execCommand: makeSvcExec({ show: activeShow, journal: 'booting slowly...', trace: slowCalls }),
        afterStart: async () => { await writePidFile(dir, { pid: process.pid, instanceId: oldId, endpoint: oldEp }); },
      },
    });
    assert.match(fpErr.message, /did not become ready within 350ms/);
    assert.match(fpErr.message, /booting slowly/);
    assert.equal(slowCalls.includes('systemctl --user stop helmx-node.service'), false);

    await fs.rm(path.join(dir, 'node.pid'), { force: true });
    await fs.writeFile(path.join(dir, 'node.log'), 'fatal boot line\n', 'utf8');
    const crashTrace: string[] = [];
    const crashErr = (await cliFail(['service', 'install', '--data-dir', dir, '--json'], {
      readyTimeoutMs: 10_000, serviceEntry: cliEntry,
      serviceOptions: {
        ...baseSvc,
        execCommand: makeSvcExec({
          isActive: { code: 3, stdout: 'activating' },
          show: 'ActiveState=activating\nSubState=auto-restart\nResult=exit-code\nExecMainStatus=1\n',
          journal: 'error [already_running]: daemon is already running',
          trace: crashTrace,
        }),
      },
    })).message;
    for (const pat of [/failed immediately after startup.*activating \(auto-restart\).*status=1/, /stopped crash-looping unit/, /already_running/, /fatal boot line/]) assert.match(crashErr, pat);
    const jIdx = crashTrace.findIndex((c) => c.startsWith('journalctl '));
    assert.ok(jIdx !== -1 && crashTrace.lastIndexOf('systemctl --user stop helmx-node.service') > jIdx);

    await writePidFile(dir, { pid: 999_999_991, instanceId: '99999999'.repeat(4), endpoint: path.join(dir, 'dead.sock') });
    const newId = '22222222'.repeat(4);
    const newEp = await seedControlStub(t, dir, newId, { state: 'starting', mode: 'release', writePid: false });
    const readyHuman = await runCli(['service', 'install', '--data-dir', dir], {
      readyTimeoutMs: 5_000, isAlive: () => false, serviceEntry: cliEntry,
      serviceOptions: {
        ...baseSvc, execCommand: makeSvcExec({ show: activeShow }),
        afterStart: async () => { setTimeout(() => { void writePidFile(dir, { pid: process.pid, instanceId: newId, endpoint: newEp }); }, 30); },
      },
    });
    assert.equal(readyHuman.code, 0, readyHuman.err);
    assert.match(readyHuman.out, /removed stale pid file \(pid 999999991\)/);
    assert.match(readyHuman.out, new RegExp(`pid:\\s+${process.pid} \\(starting\\)`));
    assert.match(readyHuman.out, /linger:\s+enabled \(auto-enabled\)/);

    await writePidFile(dir, { pid: 999_999_992, instanceId: '88888888'.repeat(4), endpoint: path.join(dir, 'dead2.sock') });
    const warnHuman = await runCli(['service', 'install', '--data-dir', dir], {
      readyTimeoutMs: 5_000, isAlive: () => false, serviceEntry: cliEntry,
      verifyServiceStarted: async () => ({ pid: process.pid, state: 'registered' }),
      serviceOptions: { ...baseSvc, execCommand: makeSvcExec({ loginctlFail: 'Access denied' }) },
    });
    assert.equal(warnHuman.code, 0, warnHuman.err);
    assert.match(warnHuman.out, /linger:\s+disabled \(service will stop on SSH logout\)/);
    assert.match(warnHuman.out, /\n\nWARNING: systemd user lingering is disabled for root/);
    assert.equal(warnHuman.out.includes('sudo loginctl enable-linger root'), false);

    await writePidFile(dir, { pid: 999_999_993, instanceId: '77777777'.repeat(4), endpoint: path.join(dir, 'dead3.sock') });
    const uninst = await cliOk<{ cleanedStalePid?: number }>(['service', 'uninstall', '--data-dir', dir, '--json'], {
      isAlive: () => false, serviceEntry: cliEntry, serviceOptions: { platform: 'linux', serviceHome: home, execCommand: okExec },
    });
    assert.equal(uninst.cleanedStalePid, 999_999_993);
  });

  test('launcher entrypoint delegates release commands, guards candidates, fault-isolates recovery, reports skew', async (t) => {
    for (const [args, exp] of [[['status'], undefined], [['status', '--data-dir=/first', '--data-dir', '/second'], '/second'], [['future-cmd', '--future-flag', '--data-dir', '/d', '--', '--data-dir', '/ignored'], '/d']] as const) {
      assert.equal(extractDataDirArg([...args]), exp);
    }
    for (const bad of [['status', '--data-dir'], ['status', '--data-dir=', '--json']]) assert.throws(() => extractDataDirArg(bad), /--data-dir requires a value/);
    for (const [args, exp] of [
      [['--data-dir', '/tmp/d', 'doctor'], 'doctor'], [['--json', 'service', 'status', '--data-dir', '/tmp/d'], 'recovery'],
      [['service', 'uninstall', '--data-dir', '/tmp/d'], 'recovery'], [['service', 'install', '--data-dir', '/tmp/d'], null],
      [['--data-dir', '/tmp/d', 'status'], null], [['status', '--help'], 'help'],
    ] as const) assert.equal(classifyFaultIsolation([...args]), exp);

    const dir = makeDir(t, 'helmx-review-delegate-');
    const launcherEntry = path.join(dir, 'launcher', 'dist', 'cli.js'), releaseEntry = path.join(dir, 'releases', '0.8.0', 'dist', 'cli.js');
    for (const f of [launcherEntry, releaseEntry]) { await fs.mkdir(path.dirname(f), { recursive: true }); await fs.writeFile(f, '#!/usr/bin/env node\n', 'utf8'); }
    await writeCurrentRelease(dir, { version: '0.8.0', updatedAt: new Date().toISOString(), entries: { entryPath: releaseEntry } });

    let seenIo: Partial<NodeCliIo> | undefined, seenArgs: readonly string[] = [];
    const delegated = await runCliEntry(['service', 'install', '--data-dir', dir, '--future-flag'], {
      env: { HELMX_DATA_DIR: dir }, installMode: 'release', selfEntry: launcherEntry, selfVersion: '0.7.2',
      importRelease: async (target) => {
        assert.equal(target, releaseEntry);
        return { runNodeCli: async (argv: readonly string[], io: Partial<NodeCliIo>) => { seenArgs = argv; seenIo = io; return 0; } };
      },
    });
    assert.deepEqual([delegated.code, seenArgs, seenIo?.launcherEntry, seenIo?.launcherVersion, seenIo?.serviceEntry, seenIo?.env?.['HELMX_NODE_LAUNCHER_ENTRY'], seenIo?.env?.['HELMX_NODE_LAUNCHER_VERSION']], [0, ['service', 'install', '--data-dir', dir, '--future-flag'], launcherEntry, '0.7.2', undefined, undefined, undefined]);

    await bindIdentityFromJoinToken(dir, 'delegated-svc:sec', 'https://bound.example.com');
    const svcP = await cliOk<{ content: string }>(['service', 'install', '--data-dir', dir, '--json'], {
      launcherEntry, launcherVersion: '0.7.2', verifyServiceStarted: async () => undefined,
      serviceOptions: { platform: 'linux', nodePath: '/usr/bin/node', serviceHome: path.join(dir, 'svc-home'), lingerDir: path.join(dir, 'svc-linger'), lingerUsername: 'root', execCommand: makeSvcExec() },
    });
    const execLine = (svcP.content.split('\n').find((l) => l.startsWith('ExecStart=')) ?? '').replaceAll('\\\\', '\\');
    assert.ok(execLine.includes(realpathSync.native(launcherEntry)) && !execLine.includes(realpathSync.native(releaseEntry)));

    for (const [mode, env] of [
      ['release', { HELMX_DATA_DIR: dir, HELMX_NODE_INSTANCE_ID: 'cand-1', HELMX_NODE_CONTROL_ENDPOINT: path.join(dir, 'cand.sock') }],
      ['source', { HELMX_DATA_DIR: dir }],
    ] as const) {
      let imported = false;
      const res = await runCliEntry(['--help'], { env, installMode: mode, selfEntry: launcherEntry, importRelease: async () => { imported = true; return {}; } });
      assert.deepEqual([res.code, imported], [0, false]);
      if (mode === 'source') assert.match(res.out, /Usage: helmx-node/);
    }

    const upSt = await cliOk<{ version: string; launcherVersion: string; launcherWarning?: string }>(['status', '--data-dir', dir, '--json'], { installMode: 'release', launcherVersion: '0.5.0' });
    assert.deepEqual([upSt.version, upSt.launcherVersion, upSt.launcherWarning], ['0.8.0', '0.5.0', undefined]);
    assert.match((await cliOk<{ launcherWarning?: string }>(['status', '--data-dir', dir, '--json'], { installMode: 'release', launcherVersion: '9.9.9' })).launcherWarning ?? '', /global launcher \(9\.9\.9\) is newer than active release/);

    await fs.rm(releaseEntry);
    const relIo = { installMode: 'release' as const, selfEntry: launcherEntry };
    const blocked = await runCliEntry(['status', '--data-dir', dir, '--json'], relIo);
    assert.deepEqual([blocked.code, blocked.out, JSON.parse(blocked.err).error.code], [1, '', 'corrupt_release']);

    const helpRes = await runCliEntry(['--help'], { ...relIo, env: { HELMX_DATA_DIR: dir } });
    assert.equal(helpRes.code, 0);
    assert.match(helpRes.err, /active release unavailable/);
    assert.match(helpRes.out, /Usage: helmx-node/);

    await bindIdentityFromJoinToken(dir, 'delegated-svc:sec-fault', 'http://127.0.0.1:1');
    const docRes = await runCliEntry(['doctor', '--data-dir', dir, '--json'], relIo);
    assert.equal(docRes.code, 1);
    assert.equal((JSON.parse(docRes.out) as { checks: Array<{ id: string; status: string }> }).checks.find((c) => c.id === 'release')?.status, 'error');

    await writePidFile(dir, { pid: 999_999_994, instanceId: '66666666'.repeat(4), endpoint: path.join(dir, 'dead4.sock') });
    const stopRes = await runCliEntry(['stop', '--data-dir', dir, '--json'], relIo);
    assert.deepEqual([stopRes.code, JSON.parse(stopRes.err.trim()).warning.code, JSON.parse(stopRes.out).outcome], [0, 'corrupt_release', 'stale']);
    const svcRes = await runCliEntry(['service', 'status', '--data-dir', dir, '--json'], relIo);
    assert.deepEqual([svcRes.code, JSON.parse(svcRes.err.trim()).warning.code, 'installed' in JSON.parse(svcRes.out)], [0, 'corrupt_release', true]);
    void getNodeVersion;
  });

  test('dead pid cleans recorded stale socket only; defaultSpawnDaemon failure cleans socket after SIGKILL', async (t) => {
    const dir = openDaemonDir(t, 'helmx-rev-stale-sock-');
    const hub = await openTokenHub(t, { expectedToken: 'rev-stale-sock:s' });
    await bindIdentityFromJoinToken(dir, 'rev-stale-sock:s', hub.url);

    if (process.platform !== 'win32') {
      const regularFile = path.join(dir, 'keep-regular.sock'), siblingSock = path.join(dir, 'sibling.sock');
      await fs.writeFile(regularFile, 'not-a-socket', 'utf8');
      await createDeadUnixSocket(siblingSock);

      await writePidFile(dir, { pid: await createDeadUnixSocket(controlEndpoint(dir, '1'.repeat(32), 'helmx-node')), instanceId: '1'.repeat(32), endpoint: regularFile });
      await cliOk(['stop', '--data-dir', dir, '--json']);
      assert.equal(await fs.readFile(regularFile, 'utf8'), 'not-a-socket');

      const stale1 = controlEndpoint(dir, '2'.repeat(32), 'helmx-node');
      await writePidFile(dir, { pid: await createDeadUnixSocket(stale1), instanceId: '2'.repeat(32), endpoint: stale1 });
      assert.equal((await cliOk<{ outcome: string }>(['stop', '--data-dir', dir, '--json'])).outcome, 'stale');
      await assert.rejects(fs.lstat(stale1), { code: 'ENOENT' });
      assert.equal((await fs.lstat(siblingSock)).isSocket(), true);

      const stale2 = controlEndpoint(dir, '3'.repeat(32), 'helmx-node');
      await writePidFile(dir, { pid: await createDeadUnixSocket(stale2), instanceId: '3'.repeat(32), endpoint: stale2 });
      await cliOk(['start', '-d', '--data-dir', dir, '--json']);
      await assert.rejects(fs.lstat(stale2), { code: 'ENOENT' });
      assert.equal((await fs.lstat(siblingSock)).isSocket(), true);
    } else {
      await cliOk(['start', '-d', '--data-dir', dir, '--json']);
    }
    await cliOk(['stop', '--data-dir', dir, '--json']);

    if (process.platform === 'win32') return;
    const dir2 = makeDir(t, 'helmx-rev-spawn-sock-');
    const instanceId = '4'.repeat(32), endpoint = controlEndpoint(dir2, instanceId, 'helmx-node');
    const script = 'require("node:net").createServer().listen(process.env.HELMX_NODE_CONTROL_ENDPOINT, () => process.send({ type: "helmx-node.ready", instanceId: process.env.HELMX_NODE_INSTANCE_ID, state: "rejected", reason: "bad_token" })); setInterval(() => {}, 60000);';
    await assert.rejects(
      () => defaultSpawnDaemon({
        nodePath: process.execPath, args: ['-e', script], execArgv: [], dataDir: dir2,
        env: { ...sanitizedHostEnv(), HELMX_NODE_INSTANCE_ID: instanceId, HELMX_NODE_CONTROL_ENDPOINT: endpoint },
        instanceId, endpoint, readyTimeoutMs: 5_000,
      }),
      /Hub rejected node registration: bad_token/,
    );
    await assert.rejects(fs.lstat(endpoint), { code: 'ENOENT' });
  });
});
