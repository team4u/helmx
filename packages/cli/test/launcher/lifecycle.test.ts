/** Process lifecycle tests: readiness gating, pid/launch records, stop identity & escalation, control-channel guards, and lock exclusion. */
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cp } from 'node:fs/promises';
import path from 'node:path';
import { describe, test } from 'vitest';
import { useTempDir as makeDir, sanitizedHostEnv, type CleanupRegistrar } from '@helmx/test-kit/node';
import { hubControlRecordPath, writeCurrentRelease, readLaunchConfig, readHubPidRecord, readProcessStartTime, writeHubPidRecord } from '@helmx/env-io';
import { readRunningHub, startHub, stopHubGraceful, withLifecycleLock } from '../../src/launcher/process.js';
import {
  assertUsageError, captureIo, cleanupPid, commitFixtureRelease, FAKE_PKG, freePort, getJson,
  spawnAlienProcess, startFakeControlServer, stopFixtureHub, stopStartedFixtureHub, waitUntilDead,
  writeFakePayload, type FakePayloadMode,
} from './fixtures.js';

async function setupRelease(t: CleanupRegistrar, prefix: string, options?: { mode?: FakePayloadMode; version?: string }) {
  const root = makeDir(t, prefix);
  await commitFixtureRelease(root, options?.version ?? '1.0.0', { mode: options?.mode, payloadSubdir: 'fixture-payload' });
  let port = await freePort();
  const { io } = captureIo(sanitizedHostEnv());
  const start = async (extra?: Parameters<typeof startHub>[2]) => {
    const launch = () => startHub(root, io, { pollMs: 25, ...extra, flags: { ...extra?.flags, port } });
    // The launcher requires an explicit port. Another process can bind it after freePort closes.
    const s = await launch().catch(async error => {
      if (!(error instanceof Error) || !error.message.includes(`listen EADDRINUSE: address already in use 127.0.0.1:${port}`)) throw error;
      port = await freePort();
      return launch();
    });
    t.onTestFinished(() => cleanupPid(s.pid));
    return s;
  };
  return { root, get port() { return port }, io, start };
}

describe('launcher lifecycle', { concurrent: true }, () => {
  test('start refuses when no release is installed', async (t) => {
    await assertUsageError(startHub(makeDir(t, 'helmx-launcher-norel-'), captureIo(sanitizedHostEnv()).io, { flags: { port: await freePort() } }), 'no_release_installed');
  });

  test('start becomes ready via the listen banner, persists pid + launch config, and refuses double starts', async (t) => {
    const h = await setupRelease(t, 'helmx-launcher-life-');
    const dataDir = makeDir(t, 'helmx-launcher-data-');
    const started = await h.start({ flags: { port: h.port, dataDir } });
    assert.deepEqual([started.version, started.url], ['1.0.0', `http://127.0.0.1:${h.port}`]);
    assert.deepEqual(await getJson(h.port, '/__version'), { version: '1.0.0' });
    assert.deepEqual(await getJson(h.port, '/api/auth/status'), { configured: true, authenticated: false });
    assert.deepEqual(started.health, { configured: true, authenticated: false });
    assert.match(readFileSync(path.join(h.root, 'logs', 'hub.log'), 'utf8'), new RegExp(`^Helmx Hub: http://127\\.0\\.0\\.1:${h.port}`, 'm'));
    const pidRecord = await readHubPidRecord(h.root);
    assert.deepEqual([pidRecord?.pid, pidRecord?.port, pidRecord?.dataDir], [started.pid, h.port, dataDir]);
    assert.deepEqual(await readLaunchConfig(h.root), { port: h.port, host: '127.0.0.1', dataDir });
    await assertUsageError(startHub(h.root, h.io, { flags: { port: h.port } }), 'hub_already_running');
    await stopStartedFixtureHub(h.root, h.io, started.pid);
  });

  test('a stale banner from a previous run in hub.log never satisfies readiness', async (t) => {
    const h = await setupRelease(t, 'helmx-launcher-life-');
    mkdirSync(path.join(h.root, 'logs'), { recursive: true });
    appendFileSync(path.join(h.root, 'logs', 'hub.log'), `[old run] Helmx Hub: http://127.0.0.1:${h.port}\n[old run] shutting down\n`);
    const started = await h.start();
    assert.deepEqual(await getJson(h.port, '/__version'), { version: '1.0.0' });
    await stopStartedFixtureHub(h.root, h.io, started.pid);
  });

  test('a banner naming a different port is not this candidate readiness', async (t) => {
    const h = await setupRelease(t, 'helmx-launcher-life-', { mode: 'never-ready' });
    const log = path.join(h.root, 'logs', 'hub.log');
    // Append after the launcher captures the offset, without racing child startup against the timeout.
    await assert.rejects(startHub(h.root, h.io, {
      flags: { port: h.port }, healthTimeoutMs: 0,
      onSpawn: () => appendFileSync(log, 'Helmx Hub: http://127.0.0.1:1\n'),
    }), /readiness timed out.*no "Helmx Hub: " listen line.*Helmx Hub: http:\/\/127\.0\.0\.1:1\b/s);
    assert.equal(await readHubPidRecord(h.root), null);
  });

  test('start rejects a data directory nested inside the install root (and vice versa)', async (t) => {
    const h = await setupRelease(t, 'helmx-launcher-life-');
    await assert.rejects(startHub(h.root, h.io, { flags: { port: h.port, dataDir: path.join(h.root, 'data') }, pollMs: 100 }), /must not overlap/);
    assert.equal(await readHubPidRecord(h.root), null);

    const enclosing = makeDir(t, 'helmx-launcher-enclose-');
    const payloadDir = await writeFakePayload({ dir: path.join(enclosing, 'fixture'), pkgName: FAKE_PKG, version: '1.0.0' });
    const entryPath = path.join(enclosing, 'programs/releases/1.0.0/fixture/node_modules', ...FAKE_PKG.split('/'), 'start.mjs');
    await cp(payloadDir, path.dirname(entryPath), { recursive: true });
    await writeCurrentRelease(enclosing, { version: '1.0.0', updatedAt: new Date().toISOString(), entries: { entryPath } });
    await assert.rejects(startHub(enclosing, captureIo(sanitizedHostEnv({ HELMX_DATA_DIR: enclosing })).io, { flags: { port: h.port }, pollMs: 100 }), /must not overlap/);
  });

  test('stop is a clean no-op when nothing runs and cleans dead pid records', async (t) => {
    const root = makeDir(t, 'helmx-launcher-stopnoop-');
    const { io } = captureIo(sanitizedHostEnv());
    const stopped = await stopFixtureHub(root, io);
    assert.deepEqual([stopped.wasRunning, stopped.cleanedStalePid], [false, false]);
    await writeFakePayload({ dir: path.join(root, 'fixture'), pkgName: FAKE_PKG, version: '1.0.0' });
    await writeHubPidRecord(root, { pid: 2_000_000_000, version: '1.0.0', entryPath: '/nowhere/start.mjs', port: 3999, startedAt: new Date().toISOString() });
    const cleaned = await stopFixtureHub(root, io);
    assert.deepEqual([cleaned.wasRunning, cleaned.cleanedStalePid, await readHubPidRecord(root)], [false, true, null]);
  });

  test('stop refuses to signal a live pid whose health endpoint is unreachable', async (t) => {
    const root = makeDir(t, 'helmx-launcher-alien-');
    const alienPid = spawnAlienProcess(t);
    await writeHubPidRecord(root, { pid: alienPid, version: '1.0.0', entryPath: '/nowhere/start.mjs', port: 3999, startedAt: new Date().toISOString() });
    await assertUsageError(stopFixtureHub(root, captureIo(sanitizedHostEnv()).io), 'hub_identity_unverifiable');
    process.kill(alienPid, 0);
    assert.ok((await readHubPidRecord(root)) !== null);
  });

  test('stop refuses a live pid whose recorded start time no longer matches (pid reuse)', async (t) => {
    if (process.platform !== 'linux') t.skip('pid start-time identity proof requires Linux /proc');
    const h = await setupRelease(t, 'helmx-launcher-reuse-');
    const started = await h.start();
    const record = await readHubPidRecord(h.root);
    assert.ok(record !== null && typeof record.startTime === 'number');
    await writeHubPidRecord(h.root, { ...record, startTime: record.startTime! + 1 });
    await assertUsageError(stopFixtureHub(h.root, h.io), 'hub_identity_unverifiable', /no longer matches the recorded process start time/);
    process.kill(started.pid, 0);
    assert.ok((await readHubPidRecord(h.root)) !== null);
    await writeHubPidRecord(h.root, record);
    const stopped = await stopFixtureHub(h.root, h.io);
    assert.deepEqual([stopped.wasRunning, stopped.via], [true, 'pid-proof']);
    await waitUntilDead(started.pid);
  });

  test('stop escalates to process-tree termination when SIGTERM is ignored', async (t) => {
    if (process.platform !== 'linux') t.skip('SIGTERM escalation requires POSIX signals and Linux /proc pid proof');
    const h = await setupRelease(t, 'helmx-launcher-life-', { mode: 'ignore-signal' });
    const started = await h.start();
    const stopped = await stopFixtureHub(h.root, h.io, { stopTimeoutMs: 250, escalationWaitMs: 5_000 });
    assert.deepEqual([stopped.wasRunning, stopped.via, stopped.escalated], [true, 'pid-proof', true]);
    await waitUntilDead(started.pid);
    assert.equal(await readHubPidRecord(h.root), null);
  });

  test('stop of a fixture hub without a control channel never consults the data directory the host env names', async (t) => {
    if (process.platform !== 'linux') t.skip('pid-proof fallback requires Linux /proc');
    const h = await setupRelease(t, 'helmx-launcher-foreign-ctl-');
    const foreignDataDir = makeDir(t, 'helmx-launcher-foreign-ctl-data-');
    writeFileSync(hubControlRecordPath(foreignDataDir), '{not json', 'utf8');
    const started = await h.start();
    const foreignIo = captureIo(sanitizedHostEnv({ HELMX_DATA_DIR: foreignDataDir })).io;
    await assert.rejects(stopHubGraceful(h.root, foreignIo), /hub control record is corrupt/);
    process.kill(started.pid, 0);
    assert.ok((await readHubPidRecord(h.root)) !== null);
    const stopped = await stopFixtureHub(h.root, foreignIo);
    assert.deepEqual([stopped.wasRunning, stopped.via], [true, 'pid-proof']);
    await waitUntilDead(started.pid);
    assert.equal(await readHubPidRecord(h.root), null);
  });

  test('start failure paths never leave a pid record and surface hub log tails', async (t) => {
    const neverReady = await setupRelease(t, 'helmx-launcher-life-', { mode: 'never-ready' });
    await assert.rejects(startHub(neverReady.root, neverReady.io, {
      flags: { port: neverReady.port }, healthTimeoutMs: 0,
      onSpawn: () => appendFileSync(path.join(neverReady.root, 'logs', 'hub.log'), 'fixture never becoming ready\n'),
    }), /hub failed to become ready:.*readiness timed out.*last 40 lines.*fixture never becoming ready/s);
    assert.equal(await readHubPidRecord(neverReady.root), null);
    assert.ok(existsSync(path.join(neverReady.root, 'logs', 'hub.log')));
    assert.match(readFileSync(path.join(neverReady.root, 'logs', 'hub.log'), 'utf8'), /never becoming ready/);

    const crash = await setupRelease(t, 'helmx-launcher-life-', { mode: 'crash' });
    await assert.rejects(startHub(crash.root, crash.io, { flags: { port: crash.port }, healthTimeoutMs: 3_000, pollMs: 25 }), /exited before reporting readiness.*code=3/s);
    assert.equal(await readHubPidRecord(crash.root), null);
  });

  test('restart cycle: stop then start reports the new pid and version', async (t) => {
    const h = await setupRelease(t, 'helmx-launcher-life-');
    const first = await h.start({ pollMs: 100 });
    await stopStartedFixtureHub(h.root, h.io, first.pid);
    const second = await h.start({ pollMs: 100 });
    assert.ok(second.pid !== first.pid && second.version === '1.0.0');
    assert.deepEqual(await getJson(h.port, '/__version'), { version: '1.0.0' });
    await stopStartedFixtureHub(h.root, h.io, second.pid);
  });

  test('status snapshot distinguishes healthy, dead, and absent states', async (t) => {
    const h = await setupRelease(t, 'helmx-launcher-life-');
    assert.equal(await readRunningHub(h.root, h.io), null);
    const started = await h.start();
    const running = await readRunningHub(h.root, h.io);
    assert.deepEqual([running?.alive, running?.health], [true, { configured: true, authenticated: false }]);
    process.kill(started.pid, 'SIGKILL');
    await waitUntilDead(started.pid);
    const dead = await readRunningHub(h.root, h.io);
    assert.deepEqual([dead?.alive, dead?.health], [false, null]);
  });

  test('lifecycle lock excludes concurrent lifecycle operations', async (t) => {
    const h = await setupRelease(t, 'helmx-launcher-life-');
    await withLifecycleLock(h.root, async () => {
      await assertUsageError(startHub(h.root, h.io, { flags: { port: h.port } }), 'lifecycle_lock_busy');
      await assertUsageError(stopFixtureHub(h.root, h.io), 'lifecycle_lock_busy');
    });
    const started = await h.start();
    await stopStartedFixtureHub(h.root, h.io, started.pid);
  });

  test('stopHubGraceful refuses control-channel escalation without /proc startTime proof and rejects mismatched control pid', async (t) => {
    const root = makeDir(t, 'helmx-launcher-ctrl-guard-');
    const dataDir = makeDir(t, 'helmx-launcher-ctrl-guard-data-');
    const { io } = captureIo(sanitizedHostEnv());
    const alienPid = spawnAlienProcess(t);
    const basePid = { pid: alienPid, version: '1.0.0', entryPath: '/nowhere/start.mjs', port: 4_444, dataDir, startedAt: new Date().toISOString() };

    await startFakeControlServer(t, dataDir, { instanceId: 'b'.repeat(32), pid: alienPid });
    await writeHubPidRecord(root, basePid);
    await assertUsageError(stopHubGraceful(root, io, { stopTimeoutMs: 50, escalationWaitMs: 50 }), 'hub_identity_unverifiable');
    process.kill(alienPid, 0);
    assert.ok((await readHubPidRecord(root)) !== null);

    const otherPid = spawnAlienProcess(t);
    let otherStopCalls = 0;
    await startFakeControlServer(t, dataDir, { instanceId: 'c'.repeat(32), pid: otherPid, onStop: async () => { otherStopCalls += 1; } });
    await assertUsageError(stopHubGraceful(root, io, { stopTimeoutMs: 50, escalationWaitMs: 50 }), 'hub_identity_unverifiable');
    assert.equal(otherStopCalls, 0);
    process.kill(alienPid, 0); process.kill(otherPid, 0);

    if (process.platform === 'linux') {
      const startTime = await readProcessStartTime(alienPid);
      assert.ok(startTime !== null);
      await startFakeControlServer(t, dataDir, { instanceId: 'd'.repeat(32), pid: alienPid });
      await writeHubPidRecord(root, { ...basePid, startTime });
      const stopped = await stopHubGraceful(root, io, { stopTimeoutMs: 50, escalationWaitMs: 5_000 });
      assert.deepEqual([stopped.wasRunning, stopped.via, stopped.escalated], [true, 'control-channel', true]);
      await waitUntilDead(alienPid);
      assert.equal(await readHubPidRecord(root), null);
    }
  });
});
