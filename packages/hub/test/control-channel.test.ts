/**
 * Hub control channel (real process): `dist/main.js` boots with a temp data directory, writes
 * `hub-control.json`, answers verified `status` / `stop` requests over the UDS endpoint, and
 * exits cleanly with the record removed. This is the cross-platform `helmx stop` contract.
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { rm } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { useTempDir, waitFor } from '@helmx/test-kit/node';

/** `useTempDir` alias so the React hooks lint rule does not misread it inside a plain helper. */
const makeTempRoot = useTempDir;
import { controlRequest, CONTROL_TIMEOUT_MS } from '@helmx/env-io';
import { hubVersion } from '@helmx/kernel';
import { hubControlRecordPath, readHubControlRecord, type HubControlRecord } from '../src/control.js';
import { createHubShutdownCoordinator, runSequentialShutdownSteps } from '../src/shutdown.js';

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
  t: import('node:test').TestContext,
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
  t.after(() => {
    if (child.exitCode === null) child.kill('SIGKILL');
  }, { timeout: 60_000 });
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

test('readHubControlRecord rejects corrupt records explicitly instead of guessing', { timeout: 60_000 }, async (t) => {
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

test('shutdown coordinator executes all steps sequentially, skips closeControl on control source, and preserves all errors', { timeout: 60_000 }, async () => {
  const ran: string[] = [];
  const recordedErrors: Array<{ step: string; msg: string }> = [];
  let failed = 0;
  const coordinator = createHubShutdownCoordinator({
    stopHeartbeat: () => {
      ran.push('heartbeat');
      throw new Error('hb failed');
    },
    closeHub: () => {
      ran.push('hub');
    },
    closeApp: () => {
      ran.push('app');
      throw new Error('app failed');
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
  assert.deepEqual(ran, ['heartbeat', 'hub', 'app', 'updater', 'control']);
  assert.deepEqual(recordedErrors, [
    { step: 'heartbeat', msg: 'hb failed' },
    { step: 'app', msg: 'app failed' },
  ]);
  assert.equal(failed, 1);

  // Idempotent re-entry returns the same settled promise without re-running steps.
  await coordinator('control');
  assert.equal(ran.length, 5);

  const controlOrder: string[] = [];
  const controlCoordinator = createHubShutdownCoordinator({
    stopHeartbeat: () => { controlOrder.push('heartbeat'); },
    closeHub: () => { controlOrder.push('hub'); },
    closeApp: () => { controlOrder.push('app'); },
    stopUpdater: () => { controlOrder.push('updater'); },
    closeControl: () => { controlOrder.push('control'); },
  });
  await controlCoordinator('control');
  assert.deepEqual(controlOrder, ['heartbeat', 'hub', 'app', 'updater']);

  const errs = await runSequentialShutdownSteps([
    { name: 'first', run: () => { throw new Error('e1'); } },
    { name: 'second', run: () => { throw new Error('e2'); } },
  ]);
  assert.equal(errs.length, 2);
});
