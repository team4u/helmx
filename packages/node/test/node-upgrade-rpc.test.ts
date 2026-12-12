/**
 * Daemon upgrade RPC wiring tests (core `upgrader.ts` engine is covered by `node-upgrade.test.ts`):
 * - Env server draining gate: synchronous acceptance at guard entry (tracks accepted-not-yet-spawned count),
 *   rejects new commands, and inherits `pendingActivation`;
 * - Strict RPC argument boundaries: rejects non-objects / unknown fields / invalid types / untrusted
 *   registries while preserving error codes;
 * - Without `prepareUpgradeReplacement`: `checkUpgrade` still works while `upgrade` returns explicit `not_supported`;
 * - `register` reports actual running version and `upgradeAttemptId`;
 * - Upgrade success: draining -> commit -> `onUpgradeReplaced` -> reconnect paused;
 * - Same-version no-op: restores flags/gate/reconnect; rollback on failure: restores and resumes commands;
 * - Unconfirmed commit (`cause` chain): holds draining awaiting host exit without rolling back;
 * - Concurrent busy rejection / retryable after invalid inputs / rejects after `close()`;
 * - `confirmUpgrade`: candidate identity reconciliation (`attemptId`/`version`/`pid`), idempotency,
 *   immediate commit via heartbeat, and continued commit retries after reconnect.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import type { BirpcReturn } from 'birpc';
import { test, type TestContext } from 'vitest';
import { deferred, sleep as delay, withTimeout } from '@helmx/test-kit';
import { useTempDir } from '@helmx/test-kit/node';
import type {
  NodeEnvRpcFunctions,
  NodeHeartbeatInput,
  NodeInstallMode,
} from '@helmx/protocol';
import { createNodeDaemon } from '../src/daemon/index.js';
import { writeBlockedRelease } from '../src/index.js';
import { startFakeHub } from './helpers/fake-hub.js';
import {
  openEnvRpcServer,
  openTokenHub,
  waitFor as baseWaitFor,
  type TokenHubFixture,
} from './helpers/node-cli-helpers.js';
import {
  UpgradeCommitUnconfirmedError,
  getNodeVersion,
  readCurrentRelease,
  readBlockedRelease,
  type PreparedNodeReplacement,
  type StagedNodeRelease,
} from '../src/daemon/upgrader.js';

const waitFor = (condition: () => boolean | Promise<boolean>, timeoutMs: number, what: string) =>
  baseWaitFor(condition, timeoutMs, what, 10);

test('setDraining(true) rejects new envExec synchronously, false restores it, and in-flight execs finish normally', async (t) => {
  const ready = deferred<void>();
  const { dir, server } = openEnvRpcServer(t, 'helmx-node-drain-', {
    onExecOutput: (event) => {
      if (event.execId === 'e-slow' && event.text.includes('READY')) ready.resolve();
    },
  });
  const releaseFlag = path.join(dir, 'release.flag');
  const slow = server.envExec({
    execId: 'e-slow',
    command: `node -e "const fs=require('fs'); console.log('READY'); const t=setInterval(()=>{if(fs.existsSync(${JSON.stringify(releaseFlag)})){clearInterval(t);process.exit(0)}},10)"`,
    timeout: 30,
  });
  await withTimeout(ready.promise, 5_000, 'in-flight exec did not start');
  assert.equal(server.getActiveExecCount(), 1, 'accepted incomplete exec counts toward getActiveExecCount');

  server.setDraining(true);
  const rejected = await server.envExec({ execId: 'e-new', command: 'echo hi', timeout: 10 });
  assert.equal(rejected.ok, false);
  assert.equal(!rejected.ok && rejected.error.code, 'node_draining');

  await fs.writeFile(releaseFlag, 'go');
  const done = await slow;
  assert.equal(done.ok, true);
  assert.equal(server.getActiveExecCount(), 0);

  server.setDraining(false);
  const ok = await server.envExec({ execId: 'e-again', command: 'echo hi', timeout: 10 });
  assert.equal(ok.ok, true);
});

test('guard entry registers synchronously before spawn and subsequent setDraining does not cancel accepted calls', async (t) => {
  const { server } = openEnvRpcServer(t, 'helmx-node-count-');
  const jobs = [1, 2, 3].map((i) => server.envExec({ execId: `e-${i}`, command: 'sleep 0.05', timeout: 30 }));
  assert.equal(server.getActiveExecCount(), 3);
  server.setDraining(true);
  const results = await Promise.all(jobs);
  assert.equal(results.every((r) => r.ok), true, 'accepted commands must not be impacted by subsequent draining');
  assert.equal(server.getActiveExecCount(), 0);
});

const startHub = (t: TestContext, options: { expectedToken: string; heartbeatMs?: number; port?: number }) =>
  openTokenHub(t, { heartbeatMs: 15_000, ...options });

/** Managed host test double calling real `createNodeDaemon` with `prepareUpgradeReplacement`. */
interface HostStub {
  daemon: Awaited<ReturnType<typeof createNodeDaemon>>;
  prepareCalls: { release: StagedNodeRelease; context: { attemptId: string; previousVersion: string; targetVersion: string } }[];
  commitCalls: number;
  abortCalls: number;
  replacedPids: number[];
  /** Behavior switch: commit optionally awaits `commitHold` (for busy tests) before throwing `commitError`. */
  behavior: { commitError?: Error; commitHold?: Promise<void> };
}

async function startManagedDaemon(
  t: TestContext,
  options: {
    hubUrl: string;
    dataDir: string;
    nodeId?: string;
    upgradeAttemptId?: string;
    pendingActivation?: boolean;
    withPrepare: boolean;
    installMode?: NodeInstallMode;
  },
): Promise<HostStub> {
  const stub: HostStub = {
    daemon: undefined as never,
    prepareCalls: [],
    commitCalls: 0,
    abortCalls: 0,
    replacedPids: [],
    behavior: {},
  };
  stub.daemon = await createNodeDaemon({
    hubUrl: options.hubUrl,
    identity: { nodeId: options.nodeId ?? 'up-a', token: 'up-a:secret-a' },
    dataDir: options.dataDir,
    installMode: options.installMode ?? 'release',
    reconnectBaseDelayMs: 30,
    reconnectMaxDelayMs: 120,
    ...(options.withPrepare
      ? {
          prepareUpgradeReplacement: async (release, context) => {
            stub.prepareCalls.push({ release, context });
            const replacement: PreparedNodeReplacement = {
              pid: 424242,
              async commit() {
                stub.commitCalls += 1;
                if (stub.behavior.commitHold) await stub.behavior.commitHold;
                if (stub.behavior.commitError) throw stub.behavior.commitError;
              },
              async abort() {
                stub.abortCalls += 1;
              },
            };
            return replacement;
          },
        }
      : {}),
    onUpgradeReplaced: (pid) => {
      stub.replacedPids.push(pid);
    },
    ...(options.upgradeAttemptId !== undefined ? { upgradeAttemptId: options.upgradeAttemptId } : {}),
    ...(options.pendingActivation !== undefined ? { pendingActivation: options.pendingActivation } : {}),
  });
  t.onTestFinished(() => stub.daemon.close().catch(() => undefined));
  return stub;
}

/** Stage a valid release directory layout (`.complete` at version root for cache validation). */
async function seedStagedRelease(dataDir: string, version: string): Promise<void> {
  const versionRoot = path.join(dataDir, 'releases', version);
  const candidate = path.join(versionRoot, 'seeded');
  const nodePkgDir = path.join(candidate, 'node_modules', '@helmx', 'node');
  await fs.mkdir(path.join(nodePkgDir, 'dist'), { recursive: true });
  await fs.mkdir(path.join(candidate, 'node_modules', '.bin'), { recursive: true });
  const entryPath = path.join(nodePkgDir, 'dist', 'cli.js');
  await fs.writeFile(entryPath, '#!/usr/bin/env node\n');
  await fs.writeFile(
    path.join(nodePkgDir, 'package.json'),
    JSON.stringify({ name: '@helmx/node', version }),
  );
  await fs.writeFile(
    path.join(versionRoot, '.complete'),
    JSON.stringify({
      version,
      candidateDir: candidate,
      entries: {
        entryPath,
        cliBinDir: path.join(candidate, 'node_modules', '.bin'),
      },
      completedAt: new Date().toISOString(),
      origin: 'extractor',
    }),
  );
}

/** Poll until `envExec` is rejected by draining (upgrade engine enters draining asynchronously). */
async function waitUntilDraining(rpc: BirpcReturn<NodeEnvRpcFunctions, object>, tag: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  let lastCode = '';
  for (let i = 0; Date.now() < deadline; i += 1) {
    const r = await rpc.envExec({ execId: `probe-${tag}-${i}`, command: 'echo hi', timeout: 10 });
    if (!r.ok && r.error.code === 'node_draining') return;
    lastCode = r.ok ? 'ok' : r.error.code;
    await delay(15);
  }
  assert.fail(`draining gate did not activate (last state ${lastCode})`);
}

// ---------------------------------------------------------------------------
// 3. Without prepareUpgradeReplacement: checkUpgrade works / upgrade -> not_supported
// ---------------------------------------------------------------------------

test('without replacement host: checkUpgrade still queries real registry while upgrade returns not_supported', async (t) => {
  const dir = useTempDir(t, 'helmx-node-noprep-');
  const hub = await startHub(t, { expectedToken: 'up-a:secret-a' });
  const stub = await startManagedDaemon(t, { hubUrl: hub.url, dataDir: dir, withPrepare: false });
  t.onTestFinished(() => { delete process.env.HELMX_NPM_PACKAGE; });
  assert.equal(await stub.daemon.waitUntilRegistered(10_000), true);
  process.env.HELMX_NPM_PACKAGE = 'eslint';
  const check = await stub.daemon.checkUpgrade();
  assert.ok(check.currentVersion.length > 0);
  assert.ok(check.latestVersion.length > 0);
  await assert.rejects(
    () => stub.daemon.upgrade({ targetVersion: '1.0.0', force: true }),
    (error: Error & { code?: string }) => error.code === 'not_supported',
  );
  assert.equal(stub.daemon.isUpgrading(), false);
  const rpc = hub.nodeRpc();
  assert.ok(rpc?.nodeUpgrade !== undefined, 'outer RPC should expose nodeUpgrade');
  const rpcUp = await rpc!.nodeUpgrade!({ targetVersion: '1.0.0' });
  assert.equal(rpcUp.ok, false);
  assert.equal(!rpcUp.ok && rpcUp.error.code, 'not_supported');
  const rpcCheck = await rpc!.nodeCheckUpgrade!({});
  assert.equal(rpcCheck.ok, true, `RPC checkUpgrade should succeed: ${!rpcCheck.ok && rpcCheck.error.message}`);
});

test('register reports getNodeVersion() and options.upgradeAttemptId', async (t) => {
  const dir = useTempDir(t, 'helmx-node-regver-');
  const hub = await startHub(t, { expectedToken: 'up-a:secret-a' });
  const stub = await startManagedDaemon(t, { hubUrl: hub.url, dataDir: dir, withPrepare: false, upgradeAttemptId: 'att-reg-1' });
  assert.equal(await stub.daemon.waitUntilRegistered(10_000), true);
  const reg = hub.registrations[0];
  assert.ok(reg !== undefined);
  assert.equal(reg?.version, getNodeVersion(), 'register should report actual running package version');
  assert.equal(reg?.installMode, 'release');
  assert.equal(reg?.upgradeAttemptId, 'att-reg-1');
});

test('source mode daemon: registers installMode=source with source package.json version and rejects upgrade RPC without writing current.json', async (t) => {
  const dir = useTempDir(t, 'helmx-node-src-rpc-');
  const hub = await startHub(t, { expectedToken: 'up-a:secret-a' });
  const staleCurrent = {
    version: '8.8.8',
    updatedAt: '2026-01-01T00:00:00.000Z',
    entries: { entryPath: '/nonexistent/staged/dist/cli.js' },
  };
  await fs.writeFile(path.join(dir, 'current.json'), `${JSON.stringify(staleCurrent)}\n`, 'utf8');
  let prepareCalled = false;
  const daemon = await createNodeDaemon({
    hubUrl: hub.url,
    identity: { nodeId: 'up-a', token: 'up-a:secret-a' },
    dataDir: dir,
    reconnectBaseDelayMs: 60,
    reconnectMaxDelayMs: 250,
    prepareUpgradeReplacement: async () => {
      prepareCalled = true;
      return { pid: 999999, commit: async () => undefined, abort: async () => undefined };
    },
  });
  t.onTestFinished(() => daemon.close().catch(() => undefined));
  assert.equal(await daemon.waitUntilRegistered(10_000), true);
  const reg = hub.registrations[0];
  assert.ok(reg !== undefined);
  assert.equal(reg.installMode, 'source', 'source checkout daemon must report installMode=source');
  assert.equal(reg.version, getNodeVersion(), 'source daemon must report own package.json version, not stale current.json');

  await assert.rejects(
    () => daemon.upgrade({ targetVersion: '9.9.9', force: true }),
    (error: Error & { code?: string }) =>
      error.code === 'source_mode' && /source_mode/.test(error.message) && /restart/.test(error.message),
  );
  const rpc = hub.nodeRpc();
  assert.ok(rpc?.nodeUpgrade !== undefined);
  const rpcRes = await rpc!.nodeUpgrade!({ targetVersion: '9.9.9', force: true });
  assert.equal(rpcRes.ok, false);
  assert.equal(!rpcRes.ok && rpcRes.error.code, 'source_mode');
  assert.match(!rpcRes.ok ? rpcRes.error.message : '', /source_mode/);
  assert.equal(prepareCalled, false, 'source mode must never invoke prepareUpgradeReplacement');
  assert.equal(daemon.isUpgrading(), false, 'source mode rejection must not enter upgrading state');
  assert.deepEqual(await readCurrentRelease(dir), staleCurrent);
  const execRes = await rpc!.envExec({ execId: 'src-still-live', command: 'echo ok', timeout: 10 });
  assert.equal(execRes.ok, true);
});

test('RPC input validation rejects non-objects, unknown fields, and bad types as invalid; remote only allows trusted registries', async (t) => {
  const dir = useTempDir(t, 'helmx-node-rpcbound-');
  const hub = await startHub(t, { expectedToken: 'up-a:secret-a' });
  const stub = await startManagedDaemon(t, { hubUrl: hub.url, dataDir: dir, withPrepare: true });
  assert.equal(await stub.daemon.waitUntilRegistered(10_000), true);
  const rpc = hub.nodeRpc()!;
  const call = (fn: unknown, input: unknown): Promise<{ ok: boolean; error?: { code: string; message: string } }> =>
    (fn as (i: unknown) => Promise<{ ok: boolean; error?: { code: string; message: string } }>)(input);

  for (const { fn, input, match } of [
    { fn: rpc.nodeCheckUpgrade, input: ['not', 'object'] },
    { fn: rpc.nodeCheckUpgrade, input: { registryUrl: 'https://registry.npmjs.org', extra: 1 } },
    { fn: rpc.nodeUpgrade, input: { registryUrl: 'https://evil.example.com' }, match: /untrusted npm registry rejected/ },
    { fn: rpc.nodeUpgrade, input: { force: 'yes' } },
  ]) {
    const res = await call(fn, input);
    assert.equal(res.ok, false);
    assert.equal(res.error?.code, 'invalid');
    if (match) assert.match(res.error?.message ?? '', match);
  }

  await writeBlockedRelease(dir, { version: '9.9.9', reason: 'canary failed', at: new Date().toISOString() });
  const blockedRes = (await call(rpc.nodeUpgrade, { targetVersion: '9.9.9' })) as {
    ok: boolean;
    error?: { code: string; message: string; retryAfterMs?: number };
  };
  assert.equal(blockedRes.ok, false);
  assert.equal(blockedRes.error?.code, 'cooldown');
  assert.equal(typeof blockedRes.error?.retryAfterMs, 'number');
  assert.ok((blockedRes.error?.retryAfterMs ?? 0) > 0);

  await assert.rejects(
    () => stub.daemon.upgrade({ targetVersion: 'not-a-version' }, true),
    (error: Error & { code?: string }) => error.code === 'invalid' && /invalid SemVer/.test(error.message),
  );
});

test('upgrade success path: draining gate activates, commits once, invokes host callback, and pauses reconnect', async (t) => {
  const dir = useTempDir(t, 'helmx-node-upok-');
  const hub = await startHub(t, { expectedToken: 'up-a:secret-a' });
  const stub = await startManagedDaemon(t, { hubUrl: hub.url, dataDir: dir, withPrepare: true });
  assert.equal(await stub.daemon.waitUntilRegistered(10_000), true);

  await seedStagedRelease(dir, '9.9.9');
  const rpc = hub.nodeRpc()!;
  const upgrading = rpc.nodeUpgrade!({ targetVersion: '9.9.9', attemptId: 'att-ok-1' });
  await waitUntilDraining(rpc, 'ok');

  const result = await upgrading;
  assert.equal(result.ok, true, `upgrade should succeed: ${!result.ok && result.error.message}`);
  assert.equal(result.ok && result.value.upgraded, true);
  assert.equal(result.ok && result.value.pid, 424242);
  assert.equal(result.ok && result.value.targetVersion, '9.9.9');
  assert.equal(stub.prepareCalls.length, 1);
  assert.equal(stub.commitCalls, 1);
  assert.equal(stub.abortCalls, 0);
  assert.equal(stub.prepareCalls[0]?.context.attemptId, 'att-ok-1');
  assert.equal((await readCurrentRelease(dir))?.version, '9.9.9');
  assert.deepEqual(stub.replacedPids, [424242]);
  assert.equal(stub.daemon.isUpgrading(), true, 'committed and awaiting exit, isUpgrading remains true');

  await hub.close();
  const hub2 = await startHub(t, { expectedToken: 'up-a:secret-a', port: hub.port });
  await delay(180);
  assert.equal(hub2.registrations.length, 0, 'old daemon must not reconnect after upgrade commit');
});

test('upgrade same-version no-op (upgraded:false) restores flags/gate and stays reconnectable', async (t) => {
  const dir = useTempDir(t, 'helmx-node-upnoop-');
  const hub = await startHub(t, { expectedToken: 'up-a:secret-a' });
  const stub = await startManagedDaemon(t, { hubUrl: hub.url, dataDir: dir, withPrepare: true });
  assert.equal(await stub.daemon.waitUntilRegistered(10_000), true);

  const result = await stub.daemon.upgrade({ targetVersion: getNodeVersion() });
  assert.equal(result.upgraded, false);
  assert.equal(result.ok, true);
  assert.equal(stub.daemon.isUpgrading(), false, 'must not stay busy after no-op');
  assert.equal(stub.prepareCalls.length, 0);
  assert.equal(stub.replacedPids.length, 0);

  const exec = await hub.nodeRpc()!.envExec({ execId: 'noop-1', command: 'echo still-alive', timeout: 10 });
  assert.equal(exec.ok, true, `commands should run after no-op: ${!exec.ok && exec.error.message}`);

  await hub.close();
  const hub2 = await startHub(t, { expectedToken: 'up-a:secret-a', port: hub.port });
  await waitFor(() => hub2.registrations.length === 1 && stub.daemon.isConnected(), 15_000, 'should remain reconnectable after no-op');
  assert.equal(hub2.registrations.length, 1, 'should remain reconnectable after no-op');
});

test('upgrade failure rolls back, clears gate, restores reconnect, and accepts commands afterward', async (t) => {
  const dir = useTempDir(t, 'helmx-node-upfail-');
  let hub: TokenHubFixture = await startHub(t, { expectedToken: 'up-a:secret-a' });
  const stub = await startManagedDaemon(t, { hubUrl: hub.url, dataDir: dir, withPrepare: true });
  assert.equal(await stub.daemon.waitUntilRegistered(10_000), true);
  const port = hub.port;

  await seedStagedRelease(dir, '8.8.8');
  stub.behavior.commitError = new Error('candidate register failed at hub');

  await hub.close();
  await assert.rejects(
    () => stub.daemon.upgrade({ targetVersion: '8.8.8', attemptId: 'att-fail-1' }),
    (error: Error & { code?: string }) => /rolled back/.test(error.message),
  );
  assert.equal(stub.abortCalls, 1, 'failure path aborts candidate');
  assert.equal(stub.daemon.isUpgrading(), false);
  assert.equal((await readCurrentRelease(dir))?.version, undefined, 'no prior current: deleted after failure');
  assert.equal((await readBlockedRelease(dir))?.version, '8.8.8');

  hub = await startHub(t, { expectedToken: 'up-a:secret-a', port });
  await waitFor(() => hub.registrations.length === 1 && stub.daemon.isConnected(), 15_000, 'should resume reconnecting after failure');
  assert.equal(hub.registrations.length, 1, 'should resume reconnecting after failure');

  const exec = await hub.nodeRpc()!.envExec({ execId: 'after-fail', command: 'echo recovered', timeout: 10 });
  assert.equal(exec.ok, true, `new commands should execute after rollback: ${!exec.ok && exec.error.message}`);
});

test('UpgradeCommitUnconfirmedError (via cause chain): no rollback, stays draining, host yields', async (t) => {
  const dir = useTempDir(t, 'helmx-node-upunconf-');
  const hub = await startHub(t, { expectedToken: 'up-a:secret-a' });
  const stub = await startManagedDaemon(t, { hubUrl: hub.url, dataDir: dir, withPrepare: true });
  assert.equal(await stub.daemon.waitUntilRegistered(10_000), true);

  await seedStagedRelease(dir, '7.7.7');
  stub.behavior.commitError = new UpgradeCommitUnconfirmedError('hub ack timeout');

  await assert.rejects(
    () => stub.daemon.upgrade({ targetVersion: '7.7.7', attemptId: 'att-unc-1' }),
    (error: Error) => /confirmation was unconfirmed/.test(error.message),
  );
  assert.equal((await readCurrentRelease(dir))?.version, '7.7.7', 'must not roll back: current points to new version');
  assert.equal(stub.abortCalls, 0);
  assert.deepEqual(stub.replacedPids, [424242]);
  assert.equal(stub.daemon.isUpgrading(), true, 'unconfirmed commit keeps yielding while awaiting host exit');
});

test('concurrent upgrade rejects as busy without sharing result; retryable after invalid input; rejects after close', async (t) => {
  const dir = useTempDir(t, 'helmx-node-busy-');
  const hub = await startHub(t, { expectedToken: 'up-a:secret-a' });
  const stub = await startManagedDaemon(t, { hubUrl: hub.url, dataDir: dir, withPrepare: true });
  assert.equal(await stub.daemon.waitUntilRegistered(10_000), true);
  await seedStagedRelease(dir, '9.9.9');
  await seedStagedRelease(dir, '8.8.8');

  let releaseHold: (() => void) | undefined;
  stub.behavior.commitHold = new Promise<void>((resolve) => { releaseHold = resolve; });
  let firstSettled = false;
  const first = stub.daemon.upgrade({ targetVersion: '8.8.8', attemptId: 'att-busy-1' }).then(
    (value) => { firstSettled = true; return value; },
    (error: Error) => { firstSettled = true; throw error; },
  );
  await waitUntilDraining(hub.nodeRpc()!, 'busy');

  await assert.rejects(
    () => stub.daemon.upgrade({ targetVersion: '9.9.9' }),
    (error: Error & { code?: string }) => error.code === 'invalid' && /already in progress/.test(error.message),
  );
  assert.equal(firstSettled, false, 'first upgrade still in-flight');

  stub.behavior.commitError = new Error('candidate register failed at hub');
  releaseHold!();
  await assert.rejects(() => first, (error: Error) => /rolled back/.test(error.message));
  assert.equal(stub.daemon.isUpgrading(), false);

  for (let i = 0; i < 2; i += 1) {
    await assert.rejects(
      () => stub.daemon.upgrade({ targetVersion: 'not-a-version' }),
      (error: Error & { code?: string }) => error.code === 'invalid',
    );
  }

  await stub.daemon.close();
  await assert.rejects(
    () => stub.daemon.upgrade({ targetVersion: '9.9.9' }),
    (error: Error & { code?: string }) => error.code === 'invalid',
  );
});

test('pendingActivation candidate rejects new commands until confirmUpgrade reconciles identity and reports commit', async (t) => {
  const dir = useTempDir(t, 'helmx-node-pending-');
  const hub = await startHub(t, { expectedToken: 'up-a:secret-a', heartbeatMs: 60 });
  const stub = await startManagedDaemon(t, {
    hubUrl: hub.url,
    dataDir: dir,
    withPrepare: false,
    pendingActivation: true,
    upgradeAttemptId: 'att-pend-1',
  });
  assert.equal(await stub.daemon.waitUntilRegistered(10_000), true);
  const rpc = hub.nodeRpc()!;

  const rejected = await rpc.envExec({ execId: 'pend-1', command: 'echo hi', timeout: 10 });
  assert.equal(rejected.ok, false);
  assert.equal(!rejected.ok && rejected.error.code, 'node_draining');

  const pid = process.pid;
  const version = getNodeVersion();
  for (const bad of [
    { attemptId: 'wrong-att', version, previousVersion: '6.6.5', pid },
    { attemptId: 'att-pend-1', version: '0.0.0', previousVersion: '6.6.5', pid },
    { attemptId: 'att-pend-1', version, previousVersion: '6.6.5', pid: 12345 },
  ]) {
    await assert.rejects(() => stub.daemon.confirmUpgrade(bad));
  }
  const stillDrained = await rpc.envExec({ execId: 'pend-2', command: 'echo hi', timeout: 10 });
  assert.equal(stillDrained.ok, false, 'failed reconciliation must not lift gate');

  await stub.daemon.confirmUpgrade({ attemptId: 'att-pend-1', version, previousVersion: '6.6.5', pid });
  await waitFor(() => hub.heartbeatInputs().some((input) => input.upgradeCommit !== undefined), 10_000, 'heartbeat carrying upgradeCommit');
  const commits = hub.heartbeatInputs().filter((input) => input.upgradeCommit !== undefined);
  assert.ok(commits.length >= 1, 'confirmUpgrade should carry upgradeCommit in immediate/subsequent heartbeats');
  assert.equal(commits[0]?.upgradeCommit?.attemptId, 'att-pend-1');
  assert.equal(commits[0]?.upgradeCommit?.pid, pid);

  const ok = await rpc.envExec({ execId: 'pend-3', command: 'echo hi', timeout: 10 });
  assert.equal(ok.ok, true, `confirmUpgrade should resume accepting commands: ${!ok.ok && ok.error.message}`);

  await stub.daemon.confirmUpgrade({ attemptId: 'att-pend-1', version, previousVersion: '6.6.5', pid });
  await assert.rejects(() => stub.daemon.confirmUpgrade({ attemptId: '', version: '1', previousVersion: '0', pid: -1 }));
});

test('commit survives disconnect in memory and retries in heartbeats on new connection', async (t) => {
  const dir = useTempDir(t, 'helmx-node-commitretry-');
  let hub: TokenHubFixture = await startHub(t, { expectedToken: 'up-a:secret-a', heartbeatMs: 60 });
  const port = hub.port;
  const stub = await startManagedDaemon(t, { hubUrl: hub.url, dataDir: dir, withPrepare: false });
  assert.equal(await stub.daemon.waitUntilRegistered(10_000), true);

  await stub.daemon.confirmUpgrade({ attemptId: 'att-retry-1', version: '5.5.5', previousVersion: '5.5.4', pid: 777 });
  await waitFor(() => hub.heartbeatInputs().some((input) => input.upgradeCommit?.attemptId === 'att-retry-1'), 10_000, 'first heartbeat carrying commit');

  await hub.close();
  hub = await startHub(t, { expectedToken: 'up-a:secret-a', heartbeatMs: 60, port });
  await waitFor(() => hub.registrations.length === 1 && stub.daemon.isConnected(), 15_000, 'should reconnect successfully');
  await waitFor(() => hub.heartbeatInputs().some((input) => input.upgradeCommit?.attemptId === 'att-retry-1'), 10_000, 'heartbeat continues carrying commit after reconnect');
  assert.ok(hub.heartbeatInputs().filter((input) => input.upgradeCommit?.attemptId === 'att-retry-1').length >= 1);
});

test('pushHeartbeatSoon coordinates with in-flight heartbeat without overlapping and marks commitAcked once acked', async (t) => {
  const dir = useTempDir(t, 'helmx-node-hbcoord-');
  const heartbeatInputs: NodeHeartbeatInput[] = [];
  let inFlightCount = 0;
  let maxConcurrentHeartbeats = 0;
  let releaseFirstHeartbeat: (() => void) | undefined;
  const firstHeartbeatEntered = deferred<void>();
  const hub = await startFakeHub({
    local: {
      register: () => ({ ok: true, heartbeatMs: 40 }),
      async heartbeat(_nodeId, input) {
        inFlightCount += 1;
        maxConcurrentHeartbeats = Math.max(maxConcurrentHeartbeats, inFlightCount);
        try {
          if (input !== undefined) heartbeatInputs.push(input);
          if (heartbeatInputs.length === 1) {
            firstHeartbeatEntered.resolve();
            await new Promise<void>((done) => { releaseFirstHeartbeat = done; });
          }
          return true;
        } finally {
          inFlightCount -= 1;
        }
      },
      onEnvExecOutput: () => {},
    },
  });
  const daemon = await createNodeDaemon({
    hubUrl: hub.url,
    identity: { nodeId: 'hb-coord', token: 'hb-coord:sec' },
    dataDir: dir,
    installMode: 'release',
  });
  t.onTestFinished(async () => {
    releaseFirstHeartbeat?.();
    await daemon.close().catch(() => undefined);
    await hub.close();
  });

  assert.equal(await daemon.waitUntilRegistered(10_000), true);
  await firstHeartbeatEntered.promise;
  await daemon.confirmUpgrade({ attemptId: 'att-coord-1', version: '2.0.0', previousVersion: '1.0.0', pid: process.pid });
  assert.equal(maxConcurrentHeartbeats, 1, 'pushHeartbeatSoon must queue behind in-flight heartbeat rather than overlapping');
  releaseFirstHeartbeat?.();
  await waitFor(() => heartbeatInputs.some((input) => input.upgradeCommit?.attemptId === 'att-coord-1'), 10_000, 'queued commit heartbeat sent after in-flight finishes');
  await waitFor(() => heartbeatInputs.length >= 3, 10_000, 'subsequent periodic heartbeat');
  assert.equal(maxConcurrentHeartbeats, 1, 'heartbeats must never overlap');
  assert.equal(heartbeatInputs.filter((i) => i.upgradeCommit !== undefined).length, 1, 'once commit is acknowledged, subsequent periodic heartbeats stop resending upgradeCommit');
});

test('heartbeat racing with abrupt hub disconnect never leaks an unhandled birpc rejection across reconnect cycles', async (t) => {
  const dir = useTempDir(t, 'helmx-node-hbrace-');
  let hub: TokenHubFixture = await startHub(t, { expectedToken: 'up-a:secret-a', heartbeatMs: 15 });
  const port = hub.port;
  const stub = await startManagedDaemon(t, { hubUrl: hub.url, dataDir: dir, withPrepare: false });

  assert.equal(await stub.daemon.waitUntilRegistered(10_000), true);
  for (let round = 0; round < 6; round += 1) {
    const closing = hub.close();
    void stub.daemon
      .confirmUpgrade({ attemptId: `att-race-${round}`, version: '5.5.5', previousVersion: '5.5.4', pid: process.pid })
      .catch(() => undefined);
    await closing;
    hub = await startHub(t, { expectedToken: 'up-a:secret-a', heartbeatMs: 15, port });
    await waitFor(() => hub.registrations.length === 1 && stub.daemon.isConnected(), 15_000, `reconnect after abrupt disconnect round ${round}`);
  }
  await waitFor(() => hub.heartbeatInputs().some((input) => input.upgradeCommit?.attemptId === 'att-race-5'), 10_000, 'final commit delivered after repeated heartbeat/disconnect races');
});
