import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { test, type TestContext } from 'vitest';
import { deferred, sleep as delay, withTimeout } from '@helmx/test-kit';
import { useTempDir as makeDir } from '@helmx/test-kit/node';
import { negotiateNodeProtocol, type NodeHeartbeatInput, type NodeInstallMode } from '@helmx/protocol';
import {
  writeBlockedRelease,
  UpgradeCommitUnconfirmedError,
  getNodeVersion,
  readBlockedRelease,
  readCurrentRelease,
  type StagedNodeRelease,
} from '../src/index.js';
import {
  assertRpcErr,
  openEnvRpcServer,
  openDaemon, openTokenHub,
  saveEnv,
  seedStagedRelease,
  waitFor as baseWaitFor,
  type TokenHubFixture,
} from './helpers/node-cli-helpers.js';

const waitFor = (cond: () => boolean | Promise<boolean>, timeoutMs: number, what: string) =>
  baseWaitFor(cond, timeoutMs, what, 10);
const startHub = (t: TestContext, opts: { expectedToken?: string; heartbeatMs?: number; port?: number } = {}) =>
  openTokenHub(t, { expectedToken: 'up-a:secret-a', heartbeatMs: 15_000, ...opts });

interface HostStub {
  preparing: ReturnType<typeof deferred<void>>;
  prepareCalls: { release: StagedNodeRelease; context: { attemptId: string; previousVersion: string; targetVersion: string } }[];
  commitCalls: number;
  abortCalls: number;
  replacedPids: number[];
  behavior: { commitError?: Error; commitHold?: Promise<void> };
}

async function bootDaemon(
  t: TestContext,
  prefix: string,
  opts: { withPrepare: boolean; heartbeatMs?: number; upgradeAttemptId?: string; pendingActivation?: boolean; installMode?: NodeInstallMode },
) {
  const dir = makeDir(t, prefix);
  const hub = await startHub(t, { heartbeatMs: opts.heartbeatMs });
  const stub: HostStub = { preparing: deferred<void>(), prepareCalls: [], commitCalls: 0, abortCalls: 0, replacedPids: [], behavior: {} };
  const daemon = await openDaemon(t, {
    hubUrl: hub.url, identity: { nodeId: 'up-a', token: 'up-a:secret-a' }, dataDir: dir,
    installMode: opts.installMode ?? 'release', reconnectBaseDelayMs: 30, reconnectMaxDelayMs: 120,
    ...(opts.withPrepare ? {
      prepareUpgradeReplacement: async (release, context) => {
        stub.preparing.resolve();
        stub.prepareCalls.push({ release, context });
        return {
          pid: 424242,
          async commit() { stub.commitCalls += 1; if (stub.behavior.commitHold) await stub.behavior.commitHold; if (stub.behavior.commitError) throw stub.behavior.commitError; },
          async abort() { stub.abortCalls += 1; },
        };
      },
    } : {}),
    onUpgradeReplaced: (pid) => { stub.replacedPids.push(pid); },
    ...(opts.upgradeAttemptId !== undefined ? { upgradeAttemptId: opts.upgradeAttemptId } : {}),
    ...(opts.pendingActivation !== undefined ? { pendingActivation: opts.pendingActivation } : {}),
  });
  assert.equal(await daemon.waitUntilRegistered(10_000), true);
  const rpc = hub.nodeRpc()!;
  const assertDraining = async (tag: string) => {
    await withTimeout(stub.preparing.promise, 10_000, 'drain completed before replacement');
    assertRpcErr(await rpc.envExec({ execId: `probe-${tag}`, command: 'echo hi', timeout: 10 }), 'node_draining');
  };
  return { dir, hub, stub: Object.assign(stub, { daemon }), rpc, assertDraining };
}

test('setDraining rejects new envExec synchronously, lets accepted calls finish, and restores on false', async (t) => {
  const ready = deferred<void>();
  const { dir, server } = openEnvRpcServer(t, 'helmx-node-drain-', {
    onExecOutput: (e) => { if (e.execId === 'e-slow' && e.text.includes('READY')) ready.resolve(); },
  });
  const flag = path.join(dir, 'release.flag');
  const slow = server.envExec({
    execId: 'e-slow',
    command: `node -e "const fs=require('fs'); console.log('READY'); const t=setInterval(()=>{if(fs.existsSync(${JSON.stringify(flag)})){clearInterval(t);process.exit(0)}},10)"`,
    timeout: 30,
  });
  await withTimeout(ready.promise, 5_000, 'in-flight exec start');
  assert.equal(server.getActiveExecCount(), 1);
  server.setDraining(true);
  assertRpcErr(await server.envExec({ execId: 'e-new', command: 'echo hi', timeout: 10 }), 'node_draining');
  await fs.writeFile(flag, 'go');
  assert.equal((await slow).ok, true);
  assert.equal(server.getActiveExecCount(), 0);
  server.setDraining(false);
  assert.equal((await server.envExec({ execId: 'e-again', command: 'echo hi', timeout: 10 })).ok, true);

  const jobs = [1, 2, 3].map((i) => server.envExec({ execId: `e-${i}`, command: 'sleep 0.05', timeout: 30 }));
  assert.equal(server.getActiveExecCount(), 3);
  server.setDraining(true);
  assert.equal((await Promise.all(jobs)).every((r) => r.ok), true);
  assert.equal(server.getActiveExecCount(), 0);
});

test('without replacement host: checkUpgrade queries registry, upgrade returns not_supported; register reports version & attemptId', async (t) => {
  saveEnv(t, { HELMX_NPM_PACKAGE: 'eslint' });
  const { hub, stub } = await bootDaemon(t, 'helmx-node-noprep-', { withPrepare: false, upgradeAttemptId: 'att-reg-1' });
  const reg = hub.registrations[0];
  assert.deepEqual([reg?.version, reg?.installMode, reg?.upgradeAttemptId], [getNodeVersion(), 'release', 'att-reg-1']);

  const check = await stub.daemon.checkUpgrade();
  assert.ok(check.currentVersion.length > 0 && check.latestVersion.length > 0);
  await assert.rejects(() => stub.daemon.upgrade({ targetVersion: '1.0.0', force: true }), (e: Error & { code?: string }) => e.code === 'not_supported');
  assert.equal(stub.daemon.isUpgrading(), false);

  const rpc = hub.nodeRpc()!;
  assertRpcErr(await rpc.nodeUpgrade!({ targetVersion: '1.0.0' }), 'not_supported');
  const rpcCheck = await rpc.nodeCheckUpgrade!({});
  assert.equal(rpcCheck.ok, true, !rpcCheck.ok ? rpcCheck.error.message : '');
});

test('source mode daemon registers installMode=source with own version and rejects upgrade RPC without writing current.json', async (t) => {
  const dir = makeDir(t, 'helmx-node-src-rpc-');
  const hub = await startHub(t);
  const staleCurrent = { version: '8.8.8', updatedAt: '2026-01-01T00:00:00.000Z', entries: { entryPath: '/nonexistent/staged/dist/cli.js' } };
  await fs.writeFile(path.join(dir, 'current.json'), `${JSON.stringify(staleCurrent)}\n`, 'utf8');
  let prepareCalled = false;
  const daemon = await openDaemon(t, {
    hubUrl: hub.url, identity: { nodeId: 'up-a', token: 'up-a:secret-a' }, dataDir: dir, reconnectBaseDelayMs: 60, reconnectMaxDelayMs: 250,
    prepareUpgradeReplacement: async () => { prepareCalled = true; return { pid: 999999, commit: async () => undefined, abort: async () => undefined }; },
  });
  assert.equal(await daemon.waitUntilRegistered(10_000), true);
  assert.deepEqual([hub.registrations[0]?.installMode, hub.registrations[0]?.version], ['source', getNodeVersion()]);

  await assert.rejects(() => daemon.upgrade({ targetVersion: '9.9.9', force: true }), (e: Error & { code?: string }) => e.code === 'source_mode' && /source_mode/.test(e.message) && /restart/.test(e.message));
  const rpc = hub.nodeRpc()!;
  assertRpcErr(await rpc.nodeUpgrade!({ targetVersion: '9.9.9', force: true }), 'source_mode', /source_mode/);
  assert.deepEqual([prepareCalled, daemon.isUpgrading(), await readCurrentRelease(dir), (await rpc.envExec({ execId: 'src-still-live', command: 'echo ok', timeout: 10 })).ok], [false, false, staleCurrent, true]);
});

test('RPC input validation rejects malformed/untrusted inputs, enforces cooldown, and rejects invalid SemVer', async (t) => {
  const { dir, rpc, stub } = await bootDaemon(t, 'helmx-node-rpcbound-', { withPrepare: true });
  // Deliberately cross the typed boundary only at the wire call.
  for (const [method, input, match] of [
    ['nodeCheckUpgrade', ['not', 'object']],
    ['nodeCheckUpgrade', { registryUrl: 'https://registry.npmjs.org', extra: 1 }],
    ['nodeUpgrade', { registryUrl: 'https://evil.example.com' }, /untrusted npm registry rejected/],
    ['nodeUpgrade', { force: 'yes' }],
  ] as const) assertRpcErr(await rpc[method]!(input as never), 'invalid', match);
  assert.equal(stub.prepareCalls.length, 0);

  await writeBlockedRelease(dir, { version: '9.9.9', reason: 'canary failed', at: new Date().toISOString() });
  const blocked = await rpc.nodeUpgrade!({ targetVersion: '9.9.9' });
  assertRpcErr(blocked, 'cooldown');
  assert.ok(!blocked.ok);
  assert.ok(typeof blocked.error?.retryAfterMs === 'number' && blocked.error.retryAfterMs > 0);
  await assert.rejects(() => stub.daemon.upgrade({ targetVersion: 'not-a-version' }, true), (e: Error & { code?: string }) => e.code === 'invalid' && /invalid SemVer/.test(e.message));
});

test('upgrade success path: draining activates, commits once, invokes host callback, pauses reconnect', async (t) => {
  const { dir, hub, stub, rpc, assertDraining } = await bootDaemon(t, 'helmx-node-upok-', { withPrepare: true });
  await seedStagedRelease(dir, '9.9.9', { withBinDir: true });
  const upgrading = rpc.nodeUpgrade!({ targetVersion: '9.9.9', attemptId: 'att-ok-1' });
  await assertDraining('ok');
  const res = await upgrading;
  assert.equal(res.ok, true, !res.ok ? res.error.message : '');
  assert.deepEqual(res.ok && [res.value.upgraded, res.value.pid, res.value.targetVersion], [true, 424242, '9.9.9']);
  assert.deepEqual([stub.prepareCalls.length, stub.commitCalls, stub.abortCalls, stub.prepareCalls[0]?.context.attemptId, (await readCurrentRelease(dir))?.version, stub.replacedPids, stub.daemon.isUpgrading()], [1, 1, 0, 'att-ok-1', '9.9.9', [424242], true]);

  await hub.close();
  const hub2 = await startHub(t, { port: hub.port });
  await delay(180);
  assert.equal(hub2.registrations.length, 0);
});

test('upgrade same-version no-op restores flags/gate and stays reconnectable', async (t) => {
  const { hub, stub } = await bootDaemon(t, 'helmx-node-upnoop-', { withPrepare: true });
  const res = await stub.daemon.upgrade({ targetVersion: getNodeVersion() });
  assert.deepEqual([res.upgraded, res.ok, stub.daemon.isUpgrading(), stub.prepareCalls.length, stub.replacedPids.length], [false, true, false, 0, 0]);
  assert.equal((await hub.nodeRpc()!.envExec({ execId: 'noop-1', command: 'echo still-alive', timeout: 10 })).ok, true);

  await hub.close();
  const hub2 = await startHub(t, { port: hub.port });
  await waitFor(() => hub2.registrations.length === 1 && stub.daemon.isConnected(), 15_000, 'reconnectable after no-op');
});

test('upgrade failure rolls back, clears gate, resumes reconnect/commands; unconfirmed commit yields without rollback', async (t) => {
  const { dir, hub: initialHub, stub } = await bootDaemon(t, 'helmx-node-upfail-', { withPrepare: true });
  let hub: TokenHubFixture = initialHub;
  const port = hub.port;
  await seedStagedRelease(dir, '8.8.8', { withBinDir: true });
  stub.behavior.commitError = new Error('candidate register failed at hub');

  await hub.close();
  await assert.rejects(() => stub.daemon.upgrade({ targetVersion: '8.8.8', attemptId: 'att-fail-1' }), /rolled back/);
  assert.deepEqual([stub.abortCalls, stub.daemon.isUpgrading(), (await readCurrentRelease(dir))?.version, (await readBlockedRelease(dir))?.version], [1, false, undefined, '8.8.8']);

  hub = await startHub(t, { port });
  await waitFor(() => hub.registrations.length === 1 && stub.daemon.isConnected(), 15_000, 'resume reconnect after failure');
  assert.equal((await hub.nodeRpc()!.envExec({ execId: 'after-fail', command: 'echo recovered', timeout: 10 })).ok, true);

  await seedStagedRelease(dir, '7.7.7', { withBinDir: true });
  stub.behavior.commitError = new UpgradeCommitUnconfirmedError('hub ack timeout');
  await assert.rejects(() => stub.daemon.upgrade({ targetVersion: '7.7.7', attemptId: 'att-unc-1' }), /confirmation was unconfirmed/);
  assert.deepEqual([(await readCurrentRelease(dir))?.version, stub.abortCalls, stub.replacedPids, stub.daemon.isUpgrading()], ['7.7.7', 1, [424242], true]);
});

test('concurrent upgrade rejects as busy, retryable after invalid input, rejects after close', async (t) => {
  const { dir, stub, assertDraining } = await bootDaemon(t, 'helmx-node-busy-', { withPrepare: true });
  await seedStagedRelease(dir, '9.9.9', { withBinDir: true });
  await seedStagedRelease(dir, '8.8.8', { withBinDir: true });

  const hold = deferred<void>();
  stub.behavior.commitHold = hold.promise;
  let firstSettled = false;
  const first = stub.daemon.upgrade({ targetVersion: '8.8.8', attemptId: 'att-busy-1' }).finally(() => { firstSettled = true; });
  await assertDraining('busy');

  await assert.rejects(() => stub.daemon.upgrade({ targetVersion: '9.9.9' }), (e: Error & { code?: string }) => e.code === 'invalid' && /already in progress/.test(e.message));
  assert.equal(firstSettled, false);

  stub.behavior.commitError = new Error('candidate register failed at hub');
  hold.resolve();
  await assert.rejects(() => first, /rolled back/);
  assert.equal(stub.daemon.isUpgrading(), false);

  for (let i = 0; i < 2; i += 1) await assert.rejects(() => stub.daemon.upgrade({ targetVersion: 'not-a-version' }), (e: Error & { code?: string }) => e.code === 'invalid');
  await stub.daemon.close();
  await assert.rejects(() => stub.daemon.upgrade({ targetVersion: '9.9.9' }), (e: Error & { code?: string }) => e.code === 'invalid');
});

test('pendingActivation rejects commands until confirmUpgrade reconciles identity, then retries commit across reconnects', async (t) => {
  const { hub: initialHub, stub } = await bootDaemon(t, 'helmx-node-pending-', { withPrepare: false, heartbeatMs: 60, pendingActivation: true, upgradeAttemptId: 'att-pend-1' });
  let hub: TokenHubFixture = initialHub;
  const port = hub.port;
  const rpc = hub.nodeRpc()!;

  assertRpcErr(await rpc.envExec({ execId: 'pend-1', command: 'echo hi', timeout: 10 }), 'node_draining');
  assert.equal(initialHub.registrations[0]?.pendingActivation, true);
  const candidate = { attemptId: 'att-pend-1', version: getNodeVersion(), previousVersion: '6.6.5', pid: process.pid };
  for (const patch of [{ attemptId: 'wrong-att' }, { version: '0.0.0' }, { pid: 12345 }]) {
    await assert.rejects(stub.daemon.confirmUpgrade({ ...candidate, ...patch }), /does not match this candidate/);
    assertRpcErr(await rpc.envExec({ execId: 'pend-2', command: 'echo hi', timeout: 10 }), 'node_draining');
  }
  await stub.daemon.confirmUpgrade(candidate);
  await waitFor(() => hub.heartbeatInputs().some((i) => i.upgradeCommit !== undefined), 10_000, 'heartbeat upgradeCommit');
  const commit = hub.heartbeatInputs().find((i) => i.upgradeCommit !== undefined)?.upgradeCommit;
  assert.deepEqual(commit, candidate);
  assert.equal((await rpc.envExec({ execId: 'pend-3', command: 'echo hi', timeout: 10 })).ok, true);
  await stub.daemon.confirmUpgrade(candidate);
  await assert.rejects(stub.daemon.confirmUpgrade({ attemptId: '', version: '1', previousVersion: '0', pid: -1 }));

  await hub.close();
  hub = await startHub(t, { heartbeatMs: 60, port });
  await waitFor(() => hub.registrations.length === 1 && stub.daemon.isConnected(), 15_000, 'reconnect');
  assert.equal(hub.registrations[0]?.pendingActivation, undefined);
  await waitFor(() => hub.heartbeatInputs().some((i) => i.upgradeCommit?.attemptId === 'att-pend-1'), 10_000, 'commit retried');
});

test('upgrade commit heartbeat waits for in-flight heartbeat and stops sending after acknowledgement; disconnect races never leak rejections', async (t) => {
  const dir = makeDir(t, 'helmx-node-hbcoord-');
  const inputs: NodeHeartbeatInput[] = [];
  let inFlight = 0, maxConcurrent = 0;
  const firstEntered = deferred<void>(), releaseFirst = deferred<void>();
  const hub = await openTokenHub(t, {
    register: input => ({ ok: true, heartbeatMs: 40, protocol: negotiateNodeProtocol(input) }),
    heartbeat: async (_id, input) => {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      try {
        if (input !== undefined) inputs.push(input);
        if (inputs.length === 1) { firstEntered.resolve(); await releaseFirst.promise; }
        return true;
      } finally { inFlight -= 1; }
    },
  });
  const daemon = await openDaemon(t, { hubUrl: hub.url, identity: { nodeId: 'hb-coord', token: 'hb-coord:sec' }, dataDir: dir, installMode: 'release' });
  t.onTestFinished(() => releaseFirst.resolve());

  assert.equal(await daemon.waitUntilRegistered(10_000), true);
  await firstEntered.promise;
  await daemon.confirmUpgrade({ attemptId: 'att-coord-1', version: '2.0.0', previousVersion: '1.0.0', pid: process.pid });
  assert.equal(maxConcurrent, 1);
  releaseFirst.resolve();
  await waitFor(() => inputs.some((i) => i.upgradeCommit?.attemptId === 'att-coord-1'), 10_000, 'queued commit heartbeat');
  await waitFor(() => inputs.length >= 3, 10_000, 'subsequent periodic heartbeat');
  assert.deepEqual([maxConcurrent, inputs.filter((i) => i.upgradeCommit !== undefined).length], [1, 1]);

  const { hub: initRace, stub } = await bootDaemon(t, 'helmx-node-hbrace-', { withPrepare: false, heartbeatMs: 15 });
  let raceHub: TokenHubFixture = initRace;
  const port = raceHub.port;
  for (let round = 0; round < 6; round += 1) {
    const closing = raceHub.close();
    void stub.daemon.confirmUpgrade({ attemptId: `att-race-${round}`, version: '5.5.5', previousVersion: '5.5.4', pid: process.pid }).catch(() => undefined);
    await closing;
    raceHub = await startHub(t, { heartbeatMs: 15, port });
    await waitFor(() => raceHub.registrations.length === 1 && stub.daemon.isConnected(), 15_000, `reconnect round ${round}`);
  }
  await waitFor(() => raceHub.heartbeatInputs().some((i) => i.upgradeCommit?.attemptId === 'att-race-5'), 10_000, 'final commit');
});
