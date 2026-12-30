/**
 * Update flow tests: staging, commit sequencing, rollback, cooldown, downgrade/no-op guards,
 * tarball installs, `.complete` cache reuse/revalidation, lock exclusion, golden-path extraction, and busy-gate deferral.
 */
import assert from 'node:assert/strict';
import { closeSync, existsSync, openSync, readFileSync, unlinkSync } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { describe, test } from 'vitest';
import { useTempDir as makeDir, sanitizedHostEnv, type CleanupRegistrar } from '@helmx/test-kit/node';
import {
  readBlockedRelease, readCurrentRelease, writeBlockedRelease, writeCurrentRelease, readHubPidRecord,
  readLaunchConfig, writeHubPidRecord,
} from '@helmx/env-io';
import { stageHubRelease } from '@helmx/env-io/hub-payload';
import { performHubUpdate, checkHubUpgrade, type PerformUpdateOptions } from '../../src/launcher/update.js';
import { startHub } from '../../src/launcher/process.js';
import {
  assertUsageError, captureIo, cleanupPid, releaseFixture, createFakeRegistry, FAKE_PKG,
  fixtureTarballPacker, freePort, getJson, pollUntil, prepareNestedDepPayload, spawnAlienProcess,
  stopStartedFixtureHub, waitUntilDead, type FakePayloadMode,
} from './fixtures.js';

const LINUX_ONLY = 'stopping or activity-gating a running fixture hub requires the Linux /proc start-time proof (the fixture has no control channel)';

function setupFlow(t: CleanupRegistrar, latest = '1.1.0', root = makeDir(t, 'helmx-launcher-flow-'), extraEnv?: Record<string, string>) {
  const fixture = releaseFixture(t, root, latest, extraEnv);
  const opts = { ...fixture.source, dataDir: fixture.dataDir, pollMs: 20 };
  const update = (extra?: Partial<PerformUpdateOptions>) => performHubUpdate({ ...opts, ...extra });
  return { ...fixture, opts, update };
}

async function setupRunningHub(
  t: CleanupRegistrar,
  prefix: string,
  opts: { nextMode?: FakePayloadMode; gateState?: Record<string, unknown> } = {},
) {
  const root = makeDir(t, prefix);
  const statePath = path.join(root, 'activity-state.json');
  const h = setupFlow(t, '1.1.0', root, opts.gateState ? { HELMX_FIXTURE_ACTIVITY_STATE: statePath, FIXTURE_ACTIVITY_INTERVAL_MS: '30' } : undefined);
  await h.addPayload('1.0.0');
  await h.addPayload('1.1.0', opts.nextMode);
  const port = await freePort();
  const setState = (state: Record<string, unknown>) => fsp.writeFile(statePath, `${JSON.stringify(state)}\n`);
  const launchFlags = { port, dataDir: h.dataDir };
  const updateRunning = (extra?: Partial<PerformUpdateOptions>) => h.update({ launchFlags, ...extra });
  await updateRunning({ targetVersion: '1.0.0' });
  if (opts.gateState) await setState(opts.gateState);
  const started = await startHub(h.root, h.io, { flags: launchFlags, pollMs: 20 });
  t.onTestFinished(() => cleanupPid(started.pid));
  return { ...h, port, started, setState, updateRunning };
}

const waitForActivityIdle = (dataDir: string) => pollUntil(async () => {
  try {
    const counts = Object.values((JSON.parse(await fsp.readFile(path.join(dataDir, 'hub-activity.json'), 'utf8')) as { counts?: Record<string, number> }).counts ?? {});
    return counts.length > 0 && counts.every((v) => v === 0) ? true : undefined;
  } catch { return undefined; }
}, 10_000, 'activity heartbeat did not report idle');

const waitForActivityMissing = (dataDir: string) => pollUntil(async () => {
  try { await fsp.readFile(path.join(dataDir, 'hub-activity.json'), 'utf8'); return undefined; } catch { return true; }
}, 10_000, 'activity heartbeat did not disappear');

async function forceActivityCounts(dataDir: string, counts: Record<string, number>): Promise<void> {
  const file = path.join(dataDir, 'hub-activity.json');
  const record = JSON.parse(await fsp.readFile(file, 'utf8')) as Record<string, unknown>;
  record['counts'] = counts; record['updatedAt'] = Date.now();
  await fsp.writeFile(file, `${JSON.stringify(record)}\n`);
}

describe('update-flow', { concurrent: true }, () => {
  test('update installs a release even when nothing is running and clears blocked state', async (t) => {
    const h = setupFlow(t);
    await h.addPayload('1.1.0');
    await writeBlockedRelease(h.root, { version: '0.9.0', reason: 'old unrelated block', at: new Date().toISOString() });
    const outcome = await h.update();
    assert.deepEqual([outcome.changed, outcome.previousVersion, outcome.restarted, outcome.started], [true, null, false, false]);
    const current = await readCurrentRelease(h.root);
    assert.ok(current?.version === '1.1.0' && current.entries['entryPath'] && existsSync(current.entries['entryPath']!));
    assert.match(path.relative(h.root, current.entries['entryPath']!), /^releases[/\\]1\.1\.0[/\\][^/]+[/\\]start\.mjs$/);
    assert.equal(await readBlockedRelease(h.root), null);
    assert.ok(h.core.npmCalls.length === 1 && h.core.npmCalls[0]![0] === 'install' && h.core.npmCalls[0]!.includes('--ignore-scripts') && h.core.npmCalls[0]!.includes('--omit=dev'));
  });

  test('same-version update is a no-op and downgrades are rejected without --force', async (t) => {
    const h = setupFlow(t, '1.0.0');
    await h.addPayload('1.0.0');
    await h.update();
    assert.deepEqual([(await h.update()).changed, h.core.npmCalls.length], [false, 1]);
    await h.addPayload('1.1.0');
    await h.update({ targetVersion: '1.1.0' });
    await assertUsageError(h.update({ targetVersion: '1.0.0' }), 'downgrade_rejected');
    assert.equal((await h.update({ targetVersion: '1.0.0', force: true })).changed, true);
    assert.equal((await readCurrentRelease(h.root))?.version, '1.0.0');
  });

  test('blocked cooldown suppresses the same version until expiry, another version, or --force', async (t) => {
    const h = setupFlow(t, '1.2.0');
    await h.addPayload('1.0.0'); await h.addPayload('1.2.0');
    await h.update({ targetVersion: '1.0.0' });
    await writeBlockedRelease(h.root, { version: '1.2.0', reason: 'candidate readiness failed: simulated', at: new Date().toISOString() });
    await assertUsageError(h.update(), 'update_blocked_cooldown');
    await writeBlockedRelease(h.root, { version: '1.2.0', reason: 'candidate readiness failed: simulated', at: new Date(Date.now() - 2 * 60 * 60_000).toISOString() });
    assert.equal((await h.update()).changed, true);
    assert.equal(await readBlockedRelease(h.root), null);
    await writeBlockedRelease(h.root, { version: '1.2.0', reason: 'r', at: new Date().toISOString() });
    assert.equal((await h.update({ force: true })).changed, true);
  });

  test('staging failures change no state and write no blocked marker', async (t) => {
    const h = setupFlow(t);
    await h.addPayload('1.1.0', 'check-fail');
    await assert.rejects(h.update(), /payload self-check failed with exit code 1/);
    assert.deepEqual([await readCurrentRelease(h.root), await readBlockedRelease(h.root)], [null, null]);
    await h.addPayload('1.2.0', 'check-hang');
    await assert.rejects(h.update({ targetVersion: '1.2.0', payloadCheckTimeoutMs: 150 }), /payload self-check timed out/);
    assert.equal(await readCurrentRelease(h.root), null);
  });

  test('tarball installs require an explicit version and stage from the local file', async (t) => {
    const h = setupFlow(t);
    await assertUsageError(h.update({ tarballPath: path.join(h.root, 'whatever.tgz') }), 'tarball_requires_version');
    const tarballPath = await fixtureTarballPacker()(await h.addPayload('2.0.0'));
    const outcome = await h.update({ tarballPath, targetVersion: '2.0.0' });
    const current = await readCurrentRelease(h.root);
    assert.deepEqual([outcome.changed, current?.version, h.core.npmCalls.length], [true, '2.0.0', 1]);
    assert.match(path.relative(h.root, current!.entries['entryPath']!), /^releases[/\\]2\.0\.0[/\\][^/]+[/\\]start\.mjs$/);
  });

  test('running update: old hub stops, new hub serves, pid/launch records follow', async (t) => {
    if (process.platform !== 'linux') t.skip(LINUX_ONLY);
    const h = await setupRunningHub(t, 'helmx-launcher-flow-');
    assert.deepEqual(await getJson(h.port, '/__version'), { version: '1.0.0' });
    const outcome = await h.updateRunning({ healthTimeoutMs: 10_000 });
    assert.ok(outcome.changed && outcome.restarted && outcome.pid !== undefined);
    t.onTestFinished(() => cleanupPid(outcome.pid!));
    await waitUntilDead(h.started.pid);
    assert.deepEqual(await getJson(h.port, '/__version'), { version: '1.1.0' });
    assert.equal((await readHubPidRecord(h.root))?.version, '1.1.0');
    assert.deepEqual(await readLaunchConfig(h.root), { port: h.port, host: '127.0.0.1', dataDir: h.dataDir });
    await stopStartedFixtureHub(h.root, h.io, outcome.pid!);
  });

  test('failed readiness after commit keeps the candidate and never restarts the previous Hub', async (t) => {
    if (process.platform !== 'linux') t.skip(LINUX_ONLY);
    const h = await setupRunningHub(t, 'helmx-launcher-flow-', { nextMode: 'never-ready' });
    await assert.rejects(h.updateRunning({ healthTimeoutMs: 400 }), /committed, startup failed/);
    assert.equal((await readCurrentRelease(h.root))?.version, '1.1.0');
    assert.equal(await readHubPidRecord(h.root), null);
    await waitUntilDead(h.started.pid);
    const journal = JSON.parse(await fsp.readFile(path.join(h.root, 'hub-switch.json'), 'utf8'));
    assert.equal(journal.phase, 'start_failed');
    const blocked = await readBlockedRelease(h.root);
    assert.ok(blocked?.version === '1.1.0' && /readiness/.test(blocked.reason));
    await assertUsageError(h.update(), 'update_blocked_cooldown');
    await fsp.writeFile(path.join(h.root, 'hub-switch.json'), JSON.stringify({ ...journal, phase: 'switching' }));
    await assert.rejects(startHub(h.root, h.io, {}), /unresolved hub-switch/);
    await assert.rejects(h.updateRunning({ force: true }), /unresolved hub-switch/);
  });

  test('force cannot bypass missing check-data capability or a cross-format payload, even before stopping', async t => {
    const h = await setupRunningHub(t, 'helmx-launcher-formats-');
    const dir = await h.addPayload('1.2.0');
    const manifestPath = path.join(dir, 'manifest.json');
    const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
    await fsp.writeFile(manifestPath, JSON.stringify({ ...manifest, entries: { launcher: 'start.mjs' } }));
    await assert.rejects(h.updateRunning({ targetVersion: '1.2.0', force: true }), /no independent read-only data check/);
    const foreign = await h.addPayload('1.3.0');
    await fsp.writeFile(path.join(foreign, 'manifest.json'), JSON.stringify({ ...manifest, version: '1.3.0', dataFormats: { ...manifest.dataFormats, core: { version: 2 } } }));
    await assert.rejects(h.updateRunning({ targetVersion: '1.3.0', force: true }), /unsupported Hub data formats/);
    assert.equal((await readHubPidRecord(h.root))?.pid, h.started.pid);
    assert.equal((await readCurrentRelease(h.root))?.version, '1.0.0');
    assert.deepEqual(await getJson(h.port, '/__version'), { version: '1.0.0' });
  });

  test('an unverifiable activity signal leaves the active release and process alone', async (t) => {
    const h = setupFlow(t);
    await h.addPayload('1.0.0'); await h.addPayload('1.1.0');
    await h.update({ targetVersion: '1.0.0' });
    const alienPid = spawnAlienProcess(t);
    await writeHubPidRecord(h.root, { pid: alienPid, version: '1.0.0', entryPath: '/nowhere/start.mjs', port: 3999, startedAt: new Date().toISOString() });
    await assertUsageError(h.update(), 'hub_activity_unverifiable', /before stopping/);
    assert.deepEqual([(await readCurrentRelease(h.root))?.version, await readBlockedRelease(h.root)], ['1.0.0', null]);
    process.kill(alienPid, 0);
  });

  test('concurrent updates are excluded by the engine upgrade lock', async (t) => {
    const h = setupFlow(t);
    await h.addPayload('1.1.0');
    const lockPath = path.join(h.root, 'upgrade.lock');
    const fd = openSync(lockPath, 'wx');
    try { await assert.rejects(h.update(), /upgrade already in progress/); } finally { closeSync(fd); unlinkSync(lockPath); }
    assert.equal((await h.update()).changed, true);
  });

  test('staged releases are reused via the engine .complete cache instead of reinstalling', async (t) => {
    const h = setupFlow(t);
    await h.addPayload('1.0.0'); await h.addPayload('1.1.0');
    await h.update({ targetVersion: '1.0.0' });
    await h.update();
    const firstCurrent = await readCurrentRelease(h.root);
    assert.equal(firstCurrent?.version, '1.1.0');
    await h.update({ targetVersion: '1.0.0', force: true });
    h.core.npmCalls.length = 0;
    await h.update();
    const current = await readCurrentRelease(h.root);
    assert.deepEqual([h.core.npmCalls.length, current?.version, current?.entries['entryPath']], [0, '1.1.0', firstCurrent?.entries['entryPath']]);
  });

  test('cache reuse revalidates the candidate: a post-staging mutation never commits', async (t) => {
    const h = setupFlow(t, '1.1.0', makeDir(t, 'helmx-launcher-cachereval-'));
    await h.addPayload('1.0.0');
    const first = await stageHubRelease({ ...h.opts, version: '1.0.0' });
    assert.equal(first.reusedCached, false);
    const { releaseDir } = first;

    const manifestPath = path.join(releaseDir, 'manifest.json');
    const origManifest = await fsp.readFile(manifestPath, 'utf8');
    await fsp.writeFile(manifestPath, JSON.stringify({ name: FAKE_PKG, version: '9.9.9' }));
    await assert.rejects(stageHubRelease({ ...h.opts, version: '1.0.0' }), /unpacked payload manifest mismatch: expected @fake\/hub-payload@1\.0\.0, got @fake\/hub-payload@9\.9\.9/);
    await fsp.writeFile(manifestPath, origManifest, 'utf8');

    h.core.npmCalls.length = 0;
    const clean = await stageHubRelease({ ...h.opts, version: '1.0.0' });
    assert.deepEqual([clean.reusedCached, clean.releaseDir, h.core.npmCalls.length], [true, releaseDir, 0]);

    const depDir = path.join(releaseDir, 'node_modules', 'fixture-inner-dep');
    const depBackup = path.join(path.dirname(releaseDir), 'inner-dep-backup');
    await fsp.rename(depDir, depBackup);
    await assert.rejects(stageHubRelease({ ...h.opts, version: '1.0.0' }), /payload self-check failed with exit code 3/);
    await fsp.rename(depBackup, depDir);
  });

  test('staging enforces nodeEngines floor, install/data nesting, layout contract, and checkHubUpgrade', async (t) => {
    const h = setupFlow(t, '1.2.0');
    await h.addPayload('1.1.0', 'ok', '>=99.0.0');
    await assert.rejects(stageHubRelease({ ...h.opts, version: '1.1.0' }), /requires Node >= 99\.0\.0 but this launcher runs Node/);
    await h.addPayload('1.2.0', 'ok', '>=18.0.0');
    assert.equal((await stageHubRelease({ ...h.opts, version: '1.2.0', nodeVersion: '20.1.0' })).version, '1.2.0');
    await h.addPayload('1.3.0', 'ok', '^24');
    await assert.rejects(stageHubRelease({ ...h.opts, version: '1.3.0' }), /not a supported ">=x\.y\.z" floor/);

    await h.addPayload('1.4.0');
    await assert.rejects(stageHubRelease({ ...h.opts, version: '1.4.0', dataDir: path.join(h.root, 'data-inside') }), /must not overlap/);
    await assert.rejects(h.update({ targetVersion: '1.4.0', launchFlags: { dataDir: path.join(h.root, 'nested-data') } }), /must not overlap/);

    const sabotageDir = await h.addPayload('1.5.0');
    await fsp.rm(path.join(sabotageDir, 'manifest.json'));
    await assert.rejects(stageHubRelease({ ...h.opts, version: '1.5.0' }), /missing its manifest\.json contract/);

    await h.addPayload('1.0.0');
    await h.update({ targetVersion: '1.0.0' });
    const res = await checkHubUpgrade({ io: h.io, root: h.root, pkgName: FAKE_PKG, core: h.core });
    assert.deepEqual([res.currentVersion, res.latestVersion, res.updateAvailable, res.blocked], ['1.0.0', '1.2.0', true, null]);
  });

  test('golden path: registry and local --tarball independently install and check the same npm pack artifact', async (t) => {
    const registryRoot = makeDir(t, 'helmx-launcher-golden-');
    const root = makeDir(t, 'helmx-launcher-goldentgz-');
    const version = '2.1.0';
    const registry = await createFakeRegistry(FAKE_PKG, version);
    const tarballPath = await prepareNestedDepPayload(registryRoot, version, FAKE_PKG);
    const { io } = captureIo(sanitizedHostEnv({ HELMX_PAYLOAD_PACKAGE: FAKE_PKG }));
    const opts = { env: io.env, version, pkgName: FAKE_PKG };
    const registryData = makeDir(t, 'helmx-launcher-registry-data-');
    const fromRegistry = () => stageHubRelease({ ...opts, root: registryRoot, dataDir: registryData, registryUrl: registry.registryUrl, fetchFn: registry.fetchImpl });
    await registry.serve(version, tarballPath, { integrity: `sha512-${'A'.repeat(86)}=` });
    await assert.rejects(fromRegistry(), /sha512 integrity check failed/);
    await registry.serve(version, tarballPath);
    const [downloaded, staged] = await Promise.all([
      fromRegistry(), stageHubRelease({ ...opts, root, dataDir: makeDir(t, 'helmx-launcher-goldentgz-data-'), tarballPath }),
    ]);
    for (const release of [downloaded, staged]) {
      assert.deepEqual([release.version, release.reusedCached, existsSync(release.entryPath)], [version, false, true]);
      const depEntry = path.join(release.releaseDir, 'node_modules', '@fake', 'dep', 'index.js');
      assert.ok(readFileSync(depEntry, 'utf8').includes(`dep-of-${version}`));
      assert.equal(existsSync(path.join(release.releaseDir, '.downloads')), false);
    }
    assert.match(path.relative(registryRoot, downloaded.entryPath), /^releases[/\\]2\.1\.0[/\\][^/]+[/\\]start\.mjs$/);
    await writeCurrentRelease(root, { version, updatedAt: new Date().toISOString(), entries: { entryPath: staged.entryPath } });
    const port = await freePort();
    const started = await startHub(root, io, { flags: { port }, pollMs: 20 });
    t.onTestFinished(() => cleanupPid(started.pid));
    assert.deepEqual(await getJson(port, '/__version'), { version });
    await stopStartedFixtureHub(root, io, started.pid);
  });

  test.for([
    { when: 'before', counts: { activeConversations: 2, activeCompactions: 1, queuedConversations: 3, settlingConversations: 0 } },
    { when: 'during', counts: { activeConversations: 1, activeCompactions: 0, queuedConversations: 0, settlingConversations: 1 } },
  ] as const)('busy $when staging defers without stopping or committing, then reuses the candidate', async ({ when, counts }, t) => {
    if (process.platform !== 'linux') t.skip(LINUX_ONLY);
    const busy = { mode: 'busy', counts };
    const h = await setupRunningHub(t, 'helmx-launcher-gate-', { gateState: when === 'before' ? busy : { mode: 'idle' } });
    if (when === 'during') {
      const runNpm = h.core.runNpm.bind(h.core);
      h.core.runNpm = async (...args) => {
        await h.setState(busy);
        await forceActivityCounts(h.dataDir, counts);
        return runNpm(...args);
      };
    }
    h.core.npmCalls.length = 0;
    const outcome = await h.updateRunning();
    assert.deepEqual(outcome.deferred, { reason: 'hub_busy', counts });
    assert.deepEqual([outcome.changed, outcome.restarted, outcome.started, h.core.npmCalls.length], [false, false, false, 1]);
    assert.deepEqual([(await readCurrentRelease(h.root))?.version, await readBlockedRelease(h.root)], ['1.0.0', null]);
    assert.deepEqual(await getJson(h.port, '/__version'), { version: '1.0.0' });

    await h.setState({ mode: 'idle' });
    await waitForActivityIdle(h.dataDir);
    const ok = await h.updateRunning({ healthTimeoutMs: 10_000 });
    assert.deepEqual([ok.changed, ok.restarted, h.core.npmCalls.length], [true, true, 1]);
    t.onTestFinished(() => cleanupPid(ok.pid!));
    await waitUntilDead(h.started.pid);
    if (when === 'during') return stopStartedFixtureHub(h.root, h.io, ok.pid!);

    await h.addPayload('1.2.0');
    await h.setState({ mode: 'busy', counts: { activeConversations: 5 } });
    const forced = await h.updateRunning({ targetVersion: '1.2.0', force: true, healthTimeoutMs: 10_000 });
    assert.deepEqual([forced.changed, forced.restarted, forced.deferred], [true, true, undefined]);
    t.onTestFinished(() => cleanupPid(forced.pid!));
    await waitUntilDead(ok.pid!);
    assert.deepEqual(await getJson(h.port, '/__version'), { version: '1.2.0' });
    await stopStartedFixtureHub(h.root, h.io, forced.pid!);
  });

  test('a stale or missing heartbeat fails closed (unknown) and keeps the hub serving', async (t) => {
    if (process.platform !== 'linux') t.skip(LINUX_ONLY);
    const h = await setupRunningHub(t, 'helmx-launcher-gate3-', { gateState: { mode: 'stale' } });

    await assertUsageError(h.updateRunning(), 'hub_activity_unverifiable', /stale/);
    assert.deepEqual([(await readCurrentRelease(h.root))?.version, await readBlockedRelease(h.root)], ['1.0.0', null]);
    assert.deepEqual(await getJson(h.port, '/__version'), { version: '1.0.0' });

    await h.setState({ mode: 'missing' });
    await waitForActivityMissing(h.dataDir);
    await assertUsageError(h.updateRunning(), 'hub_activity_unverifiable', /missing or unreadable/);
    assert.deepEqual(await getJson(h.port, '/__version'), { version: '1.0.0' });

    const forced = await h.updateRunning({ force: true, healthTimeoutMs: 10_000 });
    assert.deepEqual([forced.changed, forced.restarted], [true, true]);
    await stopStartedFixtureHub(h.root, h.io, forced.pid!);
  });
});
