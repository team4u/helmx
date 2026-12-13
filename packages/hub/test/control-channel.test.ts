/**
 * Hub control channel (real process): `dist/main.js` boots with a temp data directory, writes
 * `hub-control.json`, answers verified `status` / `stop` requests over the UDS endpoint, and
 * exits cleanly with the record removed. This is the cross-platform `helmx stop` contract.
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { lstat, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { test, type TestContext } from 'vitest';
import { fileURLToPath } from 'node:url';
import { useTempDir, waitFor } from '@helmx/test-kit/node';

/** `useTempDir` alias so the React hooks lint rule does not misread it inside a plain helper. */
const makeTempRoot = useTempDir;
import { atomicWriteJson, controlEndpoint, controlRequest, CONTROL_TIMEOUT_MS, HUB_CONTROL_PRODUCT } from '@helmx/env-io';
import { hubVersion } from '@helmx/kernel';
import { hubControlRecordPath, readHubControlRecord, startHubControlServer, type HubControlRecord } from '../src/control.js';
import { createHubShutdownCoordinator, runSequentialShutdownSteps } from '../src/shutdown.js';
import { resolveHubWebDistDir, resolveWebDistOption } from '../src/web-dist.js';

// `fileURLToPath` (not `new URL(...).pathname`): on Windows the URL pathname is `/D:/...`, which
// win32 path joining turns into the non-existent `\D:\...` and the hub child would never boot.
const repoFile = (rel: string): string => path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', rel);

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function waitExit(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve) => {
    if (child.exitCode !== null) resolve(child.exitCode);
    else child.once('exit', (code) => resolve(code));
  });
}

/** Boot the real hub entry and wait for its `Helmx Hub:` readiness banner, then immediately assert the control record exists (zero post-banner race). */
async function bootHub(
  t: TestContext,
  envOverrides?: Record<string, string>,
): Promise<{ child: ChildProcess; dataDir: string; record: HubControlRecord }> {
  const root = makeTempRoot(t);
  const dataDir = path.join(root, 'data');
  const port = await freePort();
  const child = spawn(process.execPath, [repoFile('hub/dist/main.js')], {
    env: {
      ...process.env,
      HELMX_DATA_DIR: dataDir,
      HELMX_PORT: String(port),
      HELMX_HOST: '127.0.0.1',
      HELMX_WEB_DIST_DIR: 'false',
      ...envOverrides,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
    stderrText.set(child, stderr);
  });
  stderrText.set(child, stderr);
  t.onTestFinished(() => {
    if (child.exitCode === null) child.kill('SIGKILL');
  });
  await waitFor(
    () => stdout.includes('Helmx Hub:'),
    { timeoutMs: 60_000, intervalMs: 50, message: `hub readiness banner did not appear (stderr: ${stderr.slice(-400)})` },
  );
  // Control server must already be bound and recorded BEFORE the readiness banner is printed.
  const record = await readHubControlRecord(dataDir);
  assert.ok(record !== null && record.pid === child.pid, 'hub-control.json must already exist when Helmx Hub: banner prints');
  return { child, dataDir, record };
}

test('hub main writes hub-control.json and answers verified status/stop over the control channel', { timeout: 120_000 }, async (t) => {
  const { child, dataDir, record } = await bootHub(t);

  assert.equal(child.pid, record.pid, 'record describes the live hub process');
  assert.ok(record.version.match(/^\d+\.\d+\.\d+/), `version looks like SemVer (${record.version})`);
  assert.equal(record.version, hubVersion(), 'hub control version matches hubVersion()');
  if (process.platform === 'win32') {
    assert.match(record.endpoint, /^\\\\\.\\pipe\\helmx-hub-[0-9a-f]{16}$/);
  } else {
    assert.equal(path.dirname(record.endpoint), path.resolve(dataDir), 'Unix hub control socket must reside inside dataDir');
    assert.match(path.basename(record.endpoint), /^ctl-[0-9a-f]{12}\.sock$/);
    assert.equal((await stat(record.endpoint)).mode & 0o777, 0o600, 'Unix hub control socket must have 0600 permissions');
  }

  const status = await controlRequest(record.endpoint, { type: 'status', instanceId: record.instanceId }, CONTROL_TIMEOUT_MS, {
    pid: record.pid,
    instanceId: record.instanceId,
  });
  assert.ok(status !== null && status.ok === true, 'verified status request succeeds');
  assert.equal(status.state, 'serving');
  assert.equal(status.version, record.version);

  const mismatch = await controlRequest(record.endpoint, { type: 'status', instanceId: '0'.repeat(32) });
  assert.ok(mismatch !== null && mismatch.ok === false);
  assert.equal(mismatch.error, 'instance_mismatch');

  const stop = await controlRequest(record.endpoint, { type: 'stop', instanceId: record.instanceId }, 30_000, {
    pid: record.pid,
    instanceId: record.instanceId,
  });
  assert.ok(stop !== null && stop.ok === true, 'verified stop request is accepted');
  assert.equal(stop.state, 'stopping');

  const code = await waitExit(child);
  assert.equal(code, 0, `graceful control-channel stop exits 0 (stderr tail: ${stderrOf(child).slice(-400)})`);
  const leftover = await readHubControlRecord(dataDir).catch(() => null);
  assert.equal(leftover, null, 'control record is removed on shutdown');
  if (process.platform !== 'win32') {
    await assert.rejects(lstat(record.endpoint), { code: 'ENOENT' }, 'Unix hub control socket is removed on shutdown');
  }
});

test('hub main reflects HELMX_VERSION_OVERRIDE consistently across hub-control.json and control status (single hubVersion() source)', { timeout: 120_000 }, async (t) => {
  const overrideVersion = '9.8.7-test.1';
  const { child, dataDir, record } = await bootHub(t, { HELMX_VERSION_OVERRIDE: overrideVersion });

  assert.equal(record.version, overrideVersion, 'hub-control.json must record HELMX_VERSION_OVERRIDE from hubVersion()');

  const status = await controlRequest(record.endpoint, { type: 'status', instanceId: record.instanceId }, CONTROL_TIMEOUT_MS, {
    pid: record.pid,
    instanceId: record.instanceId,
  });
  assert.ok(status !== null && status.ok === true, 'verified status request succeeds');
  assert.equal(status.state, 'serving');
  assert.equal(status.version, overrideVersion, 'control status response must match HELMX_VERSION_OVERRIDE');

  const stop = await controlRequest(record.endpoint, { type: 'stop', instanceId: record.instanceId }, 30_000, {
    pid: record.pid,
    instanceId: record.instanceId,
  });
  assert.ok(stop !== null && stop.ok === true);
  assert.equal(await waitExit(child), 0, `graceful stop exits 0 (stderr tail: ${stderrOf(child).slice(-400)})`);
  assert.equal(await readHubControlRecord(dataDir).catch(() => null), null);
});

test('readHubControlRecord rejects corrupt records explicitly instead of guessing', async (t) => {
  const root = useTempDir(t, 'helmx-hub-control-corrupt-');
  const { writeFile, mkdir } = await import('node:fs/promises');
  await mkdir(path.join(root, 'data'), { recursive: true });
  await writeFile(hubControlRecordPath(path.join(root, 'data')), '{not json', 'utf8');
  await assert.rejects(readHubControlRecord(path.join(root, 'data')), /corrupt/);
  const missing = await readHubControlRecord(path.join(root, 'nope'));
  assert.equal(missing, null);
  await rm(path.join(root, 'data'), { recursive: true, force: true });
});

function stderrOf(child: ChildProcess): string {
  return stderrText.get(child) ?? '';
}
const stderrText = new WeakMap<ChildProcess, string>();

test('shutdown coordinator executes all steps sequentially, skips closeControl on control source, and preserves all errors', async () => {
  const ran: string[] = [];
  const recordedErrors: Array<{ step: string; msg: string }> = [];
  let failed = 0;
  const coordinator = createHubShutdownCoordinator({
    stopHeartbeat: () => {
      ran.push('heartbeat');
      throw new Error('hb failed');
    },
    closeIngress: () => {
      ran.push('ingress');
    },
    closeApp: () => {
      ran.push('app');
      throw new Error('app failed');
    },
    closeHub: () => {
      ran.push('hub');
    },
    stopUpdater: () => {
      ran.push('updater');
    },
    closeControl: () => {
      ran.push('control');
    },
    onError: (err, step) => {
      recordedErrors.push({ step, msg: err instanceof Error ? err.message : String(err) });
    },
    onFailure: () => {
      failed += 1;
    },
  });

  await coordinator('signal');
  assert.deepEqual(ran, ['heartbeat', 'ingress', 'app', 'hub', 'updater', 'control']);
  assert.deepEqual(recordedErrors, [
    { step: 'heartbeat', msg: 'hb failed' },
    { step: 'app', msg: 'app failed' },
  ]);
  assert.equal(failed, 1);

  // Idempotent re-entry returns the same settled promise without re-running steps.
  await coordinator('control');
  assert.equal(ran.length, 6);

  const controlOrder: string[] = [];
  const controlCoordinator = createHubShutdownCoordinator({
    stopHeartbeat: () => { controlOrder.push('heartbeat'); },
    closeIngress: () => { controlOrder.push('ingress'); },
    closeApp: () => { controlOrder.push('app'); },
    closeHub: () => { controlOrder.push('hub'); },
    stopUpdater: () => { controlOrder.push('updater'); },
    closeControl: () => { controlOrder.push('control'); },
  });
  await controlCoordinator('control');
  assert.deepEqual(controlOrder, ['heartbeat', 'ingress', 'app', 'hub', 'updater']);

  const errs = await runSequentialShutdownSteps([
    { name: 'first', run: () => { throw new Error('e1'); } },
    { name: 'second', run: () => { throw new Error('e2'); } },
  ]);
  assert.equal(errs.length, 2);
});

async function createDeadUnixSocket(sockPath: string): Promise<number> {
  await mkdir(path.dirname(sockPath), { recursive: true });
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
}

test('startHubControlServer removes stale dead previous socket, preserves live socket, and tolerates corrupt hub-control.json', async (t) => {
  const root = useTempDir(t, 'hctl-hub-stale-');
  const dataDir = path.join(root, 'data');
  await mkdir(dataDir, { recursive: true });

  // 1. Dead previous hub-control.json: startup cleans ONLY its recorded dead socket and preserves siblings.
  if (process.platform !== 'win32') {
    const deadSock = controlEndpoint(dataDir, '1'.repeat(32), HUB_CONTROL_PRODUCT);
    const siblingSock = path.join(dataDir, 'keep-sibling.sock');
    const deadPid = await createDeadUnixSocket(deadSock);
    await createDeadUnixSocket(siblingSock);
    await atomicWriteJson(
      hubControlRecordPath(dataDir),
      {
        instanceId: '1'.repeat(32),
        endpoint: deadSock,
        pid: deadPid,
        version: '0.1.0',
        port: 3202,
        startedAt: new Date().toISOString(),
      },
      { mode: 0o600 },
    );

    const h1 = await startHubControlServer({ dataDir, version: '0.2.0', port: 3202, requestStop: async () => {} });
    t.onTestFinished(() => h1.close());
    await assert.rejects(lstat(deadSock), { code: 'ENOENT' }, 'dead previous Hub socket must be cleaned');
    assert.equal((await lstat(siblingSock)).isSocket(), true, 'sibling socket must remain intact');
    const rec1 = await readHubControlRecord(dataDir);
    assert.equal(rec1?.endpoint, h1.endpoint);
    await h1.close();

    // 2. Live previous hub-control.json: must NOT remove the live socket.
    const liveSock = controlEndpoint(dataDir, '2'.repeat(32), HUB_CONTROL_PRODUCT);
    const liveServer = net.createServer();
    await new Promise<void>((resolve, reject) => {
      liveServer.once('error', reject);
      liveServer.listen(liveSock, () => resolve());
    });
    t.onTestFinished(async () => {
      await new Promise<void>((resolve) => liveServer.close(() => resolve()));
    });
    await atomicWriteJson(
      hubControlRecordPath(dataDir),
      {
        instanceId: '2'.repeat(32),
        endpoint: liveSock,
        pid: process.pid,
        version: '0.1.0',
        port: 3202,
        startedAt: new Date().toISOString(),
      },
      { mode: 0o600 },
    );
    const h2 = await startHubControlServer({ dataDir, version: '0.2.0', port: 3202, requestStop: async () => {} });
    t.onTestFinished(() => h2.close());
    assert.equal((await lstat(liveSock)).isSocket(), true, 'live previous Hub socket must never be unlinked');
    await h2.close();
  }

  // 3. Corrupt hub-control.json does not block startup and is overwritten cleanly.
  await writeFile(hubControlRecordPath(dataDir), '{corrupt', 'utf8');
  const h3 = await startHubControlServer({ dataDir, version: '0.3.0', port: 3202, requestStop: async () => {} });
  t.onTestFinished(() => h3.close());
  const rec3 = await readHubControlRecord(dataDir);
  assert.equal(rec3?.version, '0.3.0');
  assert.equal(rec3?.endpoint, h3.endpoint);
  await h3.close();
});

test('web-dist: payload/repo 布局探测同级 web/dist（含 index.html）', (t) => {
  const root = useTempDir(t, 'helmx-webdist-');
  mkdirSync(path.join(root, 'hub', 'dist'), { recursive: true });
  mkdirSync(path.join(root, 'hub', 'src'), { recursive: true });
  mkdirSync(path.join(root, 'web', 'dist'), { recursive: true });
  writeFileSync(path.join(root, 'web', 'dist', 'index.html'), '<!doctype html><div id="root"></div>');
  assert.equal(resolveHubWebDistDir(path.join(root, 'hub', 'dist')), path.join(root, 'web', 'dist'));
  assert.equal(resolveHubWebDistDir(path.join(root, 'hub', 'src')), path.join(root, 'web', 'dist'));
});

test('web-dist: 无 index.html 或无 web 目录返回 undefined（纯 API）', (t) => {
  const root = useTempDir(t, 'helmx-webdist-');
  mkdirSync(path.join(root, 'hub', 'dist'), { recursive: true });
  mkdirSync(path.join(root, 'web', 'dist'), { recursive: true });
  assert.equal(resolveHubWebDistDir(path.join(root, 'hub', 'dist')), undefined);
  rmSync(path.join(root, 'web'), { recursive: true, force: true });
  assert.equal(resolveHubWebDistDir(path.join(root, 'hub', 'dist')), undefined);
});

test('web-dist: 默认目录探测遇 I/O 故障显式失败，不回退为纯 API', (t) => {
  if (process.platform === 'win32') t.skip('创建 symlink 需 Windows 开发者模式或管理员权限');
  const root = useTempDir(t, 'helmx-webdist-');
  mkdirSync(path.join(root, 'web', 'dist'), { recursive: true });
  symlinkSync('index.html', path.join(root, 'web', 'dist', 'index.html'));
  assert.throws(
    () => resolveHubWebDistDir(path.join(root, 'hub', 'dist')),
    (error: unknown) => (error as NodeJS.ErrnoException).code === 'ELOOP',
  );
});

test('web-dist: HELMX_WEB_DIST_DIR 显式目录优先、禁用字面量显式关闭、未设置走默认探测', (t) => {
  const root = useTempDir(t, 'helmx-webdist-');
  mkdirSync(path.join(root, 'hub', 'dist'), { recursive: true });
  mkdirSync(path.join(root, 'web', 'dist'), { recursive: true });
  writeFileSync(path.join(root, 'web', 'dist', 'index.html'), '<!doctype html>');
  const entry = path.join(root, 'hub', 'dist');
  assert.deepEqual(resolveWebDistOption('/custom/dist', entry), { webDistDir: '/custom/dist' });
  assert.deepEqual(resolveWebDistOption('false', entry), { webDistDir: false });
  assert.deepEqual(resolveWebDistOption('0', entry), { webDistDir: false });
  assert.deepEqual(resolveWebDistOption('', entry), { webDistDir: false });
  assert.deepEqual(resolveWebDistOption(undefined, entry), { webDistDir: path.join(root, 'web', 'dist') });
});
