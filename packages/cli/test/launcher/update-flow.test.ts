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
import { readBlockedRelease, readCurrentRelease, writeBlockedRelease, writeCurrentRelease } from '@helmx/env-io';
import { stageHubRelease } from '@helmx/env-io/hub-payload';
import { readPidRecord, readLaunchConfig, writePidRecord } from '../../src/launcher/records.js';
import { performHubUpdate, checkHubUpgrade, type PerformUpdateOptions } from '../../src/launcher/update.js';
import { startHub } from '../../src/launcher/process.js';
import { assertUsageError, captureIo, cleanupPid, createFakeCore, createFakeRegistry, FAKE_PKG, fixtureTarballPacker, freePort, getJson, packPayloadTarball, pollUntil, prepareNestedDepPayload, siblingDataDir, spawnAlienProcess, stopStartedFixtureHub, waitUntilDead, writeFakePayload, type FakePayloadMode } from './fixtures.js';

const LINUX_ONLY = 'stopping or activity-gating a running fixture hub requires the Linux /proc start-time proof (the fixture has no control channel)';
const packFixture = (() => { const pack = fixtureTarballPacker(); return (root: string, v: string) => pack(path.join(root, `payload-${v}`)); })();

function setupFlow(root: string, latest = '1.1.0', extraEnv?: Record<string, string>) {
  const payloads = new Map<string, string>();
  const core = createFakeCore({ pkgName: FAKE_PKG, latest, payloads });
  const dataDir = siblingDataDir(root);
  const { io } = captureIo(sanitizedHostEnv({ HELMX_PAYLOAD_PACKAGE: FAKE_PKG, ...extraEnv }));
  const addPayload = async (version: string, mode?: FakePayloadMode, nodeEngines?: string) => {
    const dir = await writeFakePayload({ dir: path.join(root, `payload-${version}`), pkgName: FAKE_PKG, version, mode, ...(nodeEngines ? { nodeEngines } : {}) });
    payloads.set(version, dir);
    return dir;
  };
  const opts = (extra: Partial<PerformUpdateOptions> = {}) => ({ io, core, root, pkgName: FAKE_PKG, registryUrl: 'https://registry.example.com', dataDir, pollMs: 20, ...extra });
  return { root, io, core, payloads, dataDir, addPayload, opts };
}

async function setupRunningHub(
  t: CleanupRegistrar,
  prefix: string,
  opts: { nextMode?: FakePayloadMode; gateState?: Record<string, unknown> } = {},
) {
  const root = makeDir(t, prefix);
  const statePath = path.join(root, 'activity-state.json');
  const h = setupFlow(root, '1.1.0', opts.gateState ? { HELMX_FIXTURE_ACTIVITY_STATE: statePath, FIXTURE_ACTIVITY_INTERVAL_MS: '30' } : undefined);
  await h.addPayload('1.0.0');
  await h.addPayload('1.1.0', opts.nextMode);
  const port = await freePort();
  const setState = (state: Record<string, unknown>) => fsp.writeFile(statePath, `${JSON.stringify(state)}\n`);
  const runOpts = (extra: Partial<PerformUpdateOptions> = {}): PerformUpdateOptions => ({
    io: h.io, core: h.core, root, pkgName: FAKE_PKG, registryUrl: 'https://registry.example.com', pollMs: 20, launchFlags: { port, dataDir: h.dataDir }, ...extra,
  });
  await performHubUpdate(runOpts({ targetVersion: '1.0.0' }));
  if (opts.gateState) await setState(opts.gateState);
  const started = await startHub(h.root, h.io, { flags: { port, dataDir: h.dataDir }, pollMs: 20 });
  t.onTestFinished(() => cleanupPid(started.pid));
  return { ...h, port, started, setState, runOpts };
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
    const h = setupFlow(makeDir(t, 'helmx-launcher-flow-'));
    await h.addPayload('1.1.0');
    await writeBlockedRelease(h.root, { version: '0.9.0', reason: 'old unrelated block', at: new Date().toISOString() });
    const outcome = await performHubUpdate(h.opts());
    assert.deepEqual([outcome.changed, outcome.previousVersion, outcome.restarted, outcome.started], [true, null, false, false]);
    const current = await readCurrentRelease(h.root);
    assert.ok(current?.version === '1.1.0' && current.entries['entryPath'] && existsSync(current.entries['entryPath']!));
    assert.match(path.relative(h.root, current.entries['entryPath']!), /^releases[/\\]1\.1\.0[/\\][^/]+[/\\]start\.mjs$/);
    assert.equal(await readBlockedRelease(h.root), null);
    assert.ok(h.core.npmCalls.length === 1 && h.core.npmCalls[0]![0] === 'install' && h.core.npmCalls[0]!.includes('--ignore-scripts') && h.core.npmCalls[0]!.includes('--omit=dev'));
  });

  test('same-version update is a no-op and downgrades are rejected without --force', async (t) => {
    const h = setupFlow(makeDir(t, 'helmx-launcher-flow-'), '1.0.0');
    await h.addPayload('1.0.0');
    await performHubUpdate(h.opts());
    assert.deepEqual([(await performHubUpdate(h.opts())).changed, h.core.npmCalls.length], [false, 1]);
    await h.addPayload('1.1.0');
    await performHubUpdate(h.opts({ targetVersion: '1.1.0' }));
    await assertUsageError(performHubUpdate(h.opts({ targetVersion: '1.0.0' })), 'downgrade_rejected');
    assert.equal((await performHubUpdate(h.opts({ targetVersion: '1.0.0', force: true }))).changed, true);
    assert.equal((await readCurrentRelease(h.root))?.version, '1.0.0');
  });

  test('blocked cooldown suppresses the same version until expiry, another version, or --force', async (t) => {
    const h = setupFlow(makeDir(t, 'helmx-launcher-flow-'), '1.2.0');
    await h.addPayload('1.0.0'); await h.addPayload('1.2.0');
    await performHubUpdate(h.opts({ targetVersion: '1.0.0' }));
    await writeBlockedRelease(h.root, { version: '1.2.0', reason: 'candidate readiness failed: simulated', at: new Date().toISOString() });
    await assertUsageError(performHubUpdate(h.opts()), 'update_blocked_cooldown');
    await writeBlockedRelease(h.root, { version: '1.2.0', reason: 'candidate readiness failed: simulated', at: new Date(Date.now() - 2 * 60 * 60_000).toISOString() });
    assert.equal((await performHubUpdate(h.opts())).changed, true);
    assert.equal(await readBlockedRelease(h.root), null);
    await writeBlockedRelease(h.root, { version: '1.2.0', reason: 'r', at: new Date().toISOString() });
    assert.equal((await performHubUpdate(h.opts({ force: true }))).changed, true);
  });

  test('staging failures change no state and write no blocked marker', async (t) => {
    const h = setupFlow(makeDir(t, 'helmx-launcher-flow-'), '1.1.0');
    await h.addPayload('1.1.0', 'check-fail');
    await assert.rejects(performHubUpdate(h.opts()), /payload self-check failed with exit code 1/);
    assert.deepEqual([await readCurrentRelease(h.root), await readBlockedRelease(h.root)], [null, null]);
    await h.addPayload('1.2.0', 'check-hang');
    await assert.rejects(performHubUpdate(h.opts({ targetVersion: '1.2.0', payloadCheckTimeoutMs: 150 })), /payload self-check timed out/);
    assert.equal(await readCurrentRelease(h.root), null);
  });

  test('tarball installs require an explicit version and stage from the local file', async (t) => {
    const h = setupFlow(makeDir(t, 'helmx-launcher-flow-'));
    await assertUsageError(performHubUpdate(h.opts({ tarballPath: '/tmp/whatever.tgz' })), 'tarball_requires_version');
    await h.addPayload('2.0.0');
    const outcome = await performHubUpdate(h.opts({ tarballPath: await packFixture(h.root, '2.0.0'), targetVersion: '2.0.0' }));
    const current = await readCurrentRelease(h.root);
    assert.deepEqual([outcome.changed, current?.version, h.core.npmCalls.length], [true, '2.0.0', 1]);
    assert.match(path.relative(h.root, current!.entries['entryPath']!), /^releases[/\\]2\.0\.0[/\\][^/]+[/\\]start\.mjs$/);
  });

  test('running update: old hub stops, new hub serves, pid/launch records follow', async (t) => {
    if (process.platform !== 'linux') t.skip(LINUX_ONLY);
    const h = await setupRunningHub(t, 'helmx-launcher-flow-');
    assert.deepEqual(await getJson(h.port, '/__version'), { version: '1.0.0' });
    const outcome = await performHubUpdate(h.runOpts({ healthTimeoutMs: 10_000 }));
    assert.ok(outcome.changed && outcome.restarted && outcome.pid !== undefined);
    t.onTestFinished(() => cleanupPid(outcome.pid!));
    await waitUntilDead(h.started.pid);
    assert.deepEqual(await getJson(h.port, '/__version'), { version: '1.1.0' });
    assert.equal((await readPidRecord(h.root))?.version, '1.1.0');
    assert.deepEqual(await readLaunchConfig(h.root), { port: h.port, host: '127.0.0.1', dataDir: h.dataDir });
    await stopStartedFixtureHub(h.root, h.io, outcome.pid!);
  });

  test('failed candidate readiness rolls the pointer back, restarts the old hub, and blocks the version', async (t) => {
    if (process.platform !== 'linux') t.skip(LINUX_ONLY);
    const h = await setupRunningHub(t, 'helmx-launcher-flow-', { nextMode: 'never-ready' });
    await assert.rejects(performHubUpdate(h.runOpts({ healthTimeoutMs: 400, rollbackHealthTimeoutMs: 10_000 })), /rolled back to 1\.0\.0/);
    assert.equal((await readCurrentRelease(h.root))?.version, '1.0.0');
    const restarted = await readPidRecord(h.root);
    assert.ok(restarted !== null && restarted.pid !== h.started.pid);
    t.onTestFinished(() => cleanupPid(restarted.pid));
    await waitUntilDead(h.started.pid);
    assert.deepEqual(await getJson(h.port, '/__version'), { version: '1.0.0' });
    const blocked = await readBlockedRelease(h.root);
    assert.ok(blocked?.version === '1.1.0' && /readiness/.test(blocked.reason));
    await assertUsageError(performHubUpdate(h.opts()), 'update_blocked_cooldown');
    await stopStartedFixtureHub(h.root, h.io, restarted.pid);
  });

  test('an unverifiable activity signal leaves the active release and process alone', async (t) => {
    const h = setupFlow(makeDir(t, 'helmx-launcher-flow-'), '1.1.0');
    await h.addPayload('1.0.0'); await h.addPayload('1.1.0');
    await performHubUpdate(h.opts({ targetVersion: '1.0.0' }));
    const alienPid = spawnAlienProcess();
    t.onTestFinished(() => cleanupPid(alienPid));
    await writePidRecord(h.root, { pid: alienPid, version: '1.0.0', entryPath: '/nowhere/start.mjs', port: 3999, startedAt: new Date().toISOString() });
    await assertUsageError(performHubUpdate(h.opts()), 'hub_activity_unverifiable', /before stopping/);
    assert.deepEqual([(await readCurrentRelease(h.root))?.version, await readBlockedRelease(h.root)], ['1.0.0', null]);
    process.kill(alienPid, 0);
  });

  test('concurrent updates are excluded by the engine upgrade lock', async (t) => {
    const h = setupFlow(makeDir(t, 'helmx-launcher-flow-'), '1.1.0');
    await h.addPayload('1.1.0');
    const lockPath = path.join(h.root, 'upgrade.lock');
    const fd = openSync(lockPath, 'wx');
    try { await assert.rejects(performHubUpdate(h.opts()), /upgrade already in progress/); } finally { closeSync(fd); unlinkSync(lockPath); }
    assert.equal((await performHubUpdate(h.opts())).changed, true);
  });

  test('staged releases are reused via the engine .complete cache instead of reinstalling', async (t) => {
    const h = setupFlow(makeDir(t, 'helmx-launcher-flow-'), '1.1.0');
    await h.addPayload('1.0.0'); await h.addPayload('1.1.0');
    await performHubUpdate(h.opts({ targetVersion: '1.0.0' }));
    await performHubUpdate(h.opts());
    const firstCurrent = await readCurrentRelease(h.root);
    assert.equal(firstCurrent?.version, '1.1.0');
    await performHubUpdate(h.opts({ targetVersion: '1.0.0', force: true }));
    h.core.npmCalls.length = 0;
    await performHubUpdate(h.opts());
    const current = await readCurrentRelease(h.root);
    assert.deepEqual([h.core.npmCalls.length, current?.version, current?.entries['entryPath']], [0, '1.1.0', firstCurrent?.entries['entryPath']]);
  });

  test('cache reuse revalidates the candidate: a post-staging mutation never commits', async (t) => {
    const h = setupFlow(makeDir(t, 'helmx-launcher-cachereval-'), '1.1.0');
    await h.addPayload('1.0.0');
    const first = await stageHubRelease({ ...h.opts(), version: '1.0.0' });
    assert.equal(first.reusedCached, false);
    const { releaseDir } = first;

    const manifestPath = path.join(releaseDir, 'manifest.json');
    const origManifest = await fsp.readFile(manifestPath, 'utf8');
    await fsp.writeFile(manifestPath, JSON.stringify({ name: FAKE_PKG, version: '9.9.9' }));
    await assert.rejects(stageHubRelease({ ...h.opts(), version: '1.0.0' }), /unpacked payload manifest mismatch: expected @fake\/hub-payload@1\.0\.0, got @fake\/hub-payload@9\.9\.9/);
    await fsp.writeFile(manifestPath, origManifest, 'utf8');

    h.core.npmCalls.length = 0;
    const clean = await stageHubRelease({ ...h.opts(), version: '1.0.0' });
    assert.deepEqual([clean.reusedCached, clean.releaseDir, h.core.npmCalls.length], [true, releaseDir, 0]);

    const depDir = path.join(releaseDir, 'node_modules', 'fixture-inner-dep');
    const depBackup = path.join(path.dirname(releaseDir), 'inner-dep-backup');
    await fsp.rename(depDir, depBackup);
    await assert.rejects(stageHubRelease({ ...h.opts(), version: '1.0.0' }), /payload self-check failed with exit code 3/);
    await fsp.rename(depBackup, depDir);
  });

  test('staging enforces nodeEngines floor, install/data nesting, layout contract, and checkHubUpgrade', async (t) => {
    const h = setupFlow(makeDir(t, 'helmx-launcher-flow-'), '1.2.0');
    await h.addPayload('1.1.0', 'ok', '>=99.0.0');
    await assert.rejects(stageHubRelease({ ...h.opts(), version: '1.1.0' }), /requires Node >= 99\.0\.0 but this launcher runs Node/);
    await h.addPayload('1.2.0', 'ok', '>=18.0.0');
    assert.equal((await stageHubRelease({ ...h.opts(), version: '1.2.0', nodeVersion: '20.1.0' })).version, '1.2.0');
    await h.addPayload('1.3.0', 'ok', '^24');
    await assert.rejects(stageHubRelease({ ...h.opts(), version: '1.3.0' }), /not a supported ">=x\.y\.z" floor/);

    await h.addPayload('1.4.0');
    await assert.rejects(stageHubRelease({ ...h.opts(), version: '1.4.0', dataDir: path.join(h.root, 'data-inside') }), /must not overlap/);
    await assert.rejects(performHubUpdate(h.opts({ targetVersion: '1.4.0', launchFlags: { dataDir: path.join(h.root, 'nested-data') } })), /must not overlap/);

    const sabotageDir = await h.addPayload('1.5.0');
    await fsp.rm(path.join(sabotageDir, 'manifest.json'));
    await assert.rejects(stageHubRelease({ ...h.opts(), version: '1.5.0' }), /missing its manifest\.json contract/);

    await h.addPayload('1.0.0');
    await performHubUpdate(h.opts({ targetVersion: '1.0.0' }));
    const res = await checkHubUpgrade({ io: h.io, root: h.root, pkgName: FAKE_PKG, core: h.core });
    assert.deepEqual([res.currentVersion, res.latestVersion, res.updateAvailable, res.blocked], ['1.0.0', '1.2.0', true, null]);
  });

  test('golden path: real npm pack tarball stages through the production extractor (registry channel)', async (t) => {
    const root = makeDir(t, 'helmx-launcher-golden-');
    const [registry, nestedTarball, tamperedPayload] = await Promise.all([
      createFakeRegistry(FAKE_PKG, '2.1.0'),
      prepareNestedDepPayload(root, '2.1.0', FAKE_PKG),
      writeFakePayload({ dir: path.join(root, 'fixture-221'), pkgName: FAKE_PKG, version: '2.2.0' }),
    ]);
    const tamperedPackPromise = packPayloadTarball(tamperedPayload);
    await registry.serve('2.1.0', nestedTarball);
    const { io } = captureIo(sanitizedHostEnv({ HELMX_PAYLOAD_PACKAGE: FAKE_PKG }));
    const stageOpts = (version: string) => ({ env: io.env, root, version, pkgName: FAKE_PKG, dataDir: siblingDataDir(root), registryUrl: registry.registryUrl, fetchFn: registry.fetchImpl });

    const [staged, tamperedTarball] = await Promise.all([stageHubRelease(stageOpts('2.1.0')), tamperedPackPromise]);
    assert.deepEqual([staged.version, staged.reusedCached, existsSync(staged.entryPath)], ['2.1.0', false, true]);
    assert.match(path.relative(root, staged.entryPath), /^releases[/\\]2\.1\.0[/\\][^/]+[/\\]start\.mjs$/);
    const depEntry = path.join(staged.releaseDir, 'node_modules', '@fake', 'dep', 'index.js');
    assert.ok(existsSync(depEntry) && /dep-of-2\.1\.0/.test(readFileSync(depEntry, 'utf8')));
    assert.equal(existsSync(path.join(staged.releaseDir, '.downloads')), false);

    await registry.serve('2.2.0', tamperedTarball, { integrity: `sha512-${'A'.repeat(86)}=` });
    await assert.rejects(stageHubRelease(stageOpts('2.2.0')), /sha512 integrity check failed/);
  });

  test('golden path: local --tarball of a real npm pack artifact installs and self-checks', async (t) => {
    const root = makeDir(t, 'helmx-launcher-goldentgz-');
    const tarballPath = await prepareNestedDepPayload(root, '3.0.0', FAKE_PKG);
    const { io } = captureIo(sanitizedHostEnv({ HELMX_PAYLOAD_PACKAGE: FAKE_PKG }));
    const staged = await stageHubRelease({ env: io.env, root, version: '3.0.0', pkgName: FAKE_PKG, dataDir: siblingDataDir(root), tarballPath });
    const depEntry = path.join(staged.releaseDir, 'node_modules', '@fake', 'dep', 'index.js');
    assert.ok(staged.version === '3.0.0' && existsSync(staged.entryPath) && existsSync(depEntry) && /dep-of-3\.0\.0/.test(readFileSync(depEntry, 'utf8')));

    await writeCurrentRelease(root, { version: '3.0.0', updatedAt: new Date().toISOString(), entries: { entryPath: staged.entryPath } });
    const port = await freePort();
    const started = await startHub(root, io, { flags: { port }, pollMs: 20 });
    t.onTestFinished(() => cleanupPid(started.pid));
    assert.deepEqual(await getJson(port, '/__version'), { version: '3.0.0' });
    await stopStartedFixtureHub(root, io, started.pid);
  });

  test('a busy Hub stages a candidate without stopping or committing', async (t) => {
    if (process.platform !== 'linux') t.skip(LINUX_ONLY);
    const busyCounts = { activeConversations: 2, activeCompactions: 1, queuedConversations: 3, settlingConversations: 0 };
    const h = await setupRunningHub(t, 'helmx-launcher-gate-', { gateState: { mode: 'busy', counts: busyCounts } });

    h.core.npmCalls.length = 0;
    const outcome = await performHubUpdate(h.runOpts());
    assert.deepEqual(outcome.deferred, { reason: 'hub_busy', counts: busyCounts });
    assert.deepEqual([outcome.changed, outcome.restarted, outcome.started, h.core.npmCalls.length], [false, false, false, 1]);
    assert.deepEqual([(await readCurrentRelease(h.root))?.version, await readBlockedRelease(h.root)], ['1.0.0', null]);
    assert.deepEqual(await getJson(h.port, '/__version'), { version: '1.0.0' });

    await h.setState({ mode: 'idle' });
    await waitForActivityIdle(h.dataDir);
    const ok = await performHubUpdate(h.runOpts({ healthTimeoutMs: 10_000 }));
    assert.deepEqual([ok.changed, ok.restarted], [true, true]);
    t.onTestFinished(() => cleanupPid(ok.pid!));
    await waitUntilDead(h.started.pid);

    await h.addPayload('1.2.0');
    await h.setState({ mode: 'busy', counts: { activeConversations: 5 } });
    const forced = await performHubUpdate(h.runOpts({ targetVersion: '1.2.0', force: true, healthTimeoutMs: 10_000 }));
    assert.deepEqual([forced.changed, forced.restarted, forced.deferred], [true, true, undefined]);
    t.onTestFinished(() => cleanupPid(forced.pid!));
    await waitUntilDead(ok.pid!);
    assert.deepEqual(await getJson(h.port, '/__version'), { version: '1.2.0' });
    await stopStartedFixtureHub(h.root, h.io, forced.pid!);
  });

  test('a Hub that becomes busy during staging defers the switch and reuses the candidate', async (t) => {
    if (process.platform !== 'linux') t.skip(LINUX_ONLY);
    const h = await setupRunningHub(t, 'helmx-launcher-gate2-', { gateState: { mode: 'idle' } });
    const realRunNpm = h.core.runNpm.bind(h.core);
    const busyCounts = { activeConversations: 1, activeCompactions: 0, queuedConversations: 0, settlingConversations: 1 };
    h.core.runNpm = async (args: readonly string[], cwd: string, timeoutMs: number) => {
      await h.setState({ mode: 'busy', counts: busyCounts });
      await forceActivityCounts(h.dataDir, busyCounts);
      return realRunNpm(args, cwd, timeoutMs);
    };

    const outcome = await performHubUpdate(h.runOpts());
    assert.deepEqual([outcome.deferred?.reason, outcome.deferred?.counts.settlingConversations, outcome.changed], ['hub_busy', 1, false]);
    assert.ok(h.core.npmCalls.length >= 1 && (await readCurrentRelease(h.root))?.version === '1.0.0' && (await readBlockedRelease(h.root)) === null);
    assert.deepEqual(await getJson(h.port, '/__version'), { version: '1.0.0' });

    await h.setState({ mode: 'idle' });
    await waitForActivityIdle(h.dataDir);
    const npmCallsAfterStage = h.core.npmCalls.length;
    const ok = await performHubUpdate(h.runOpts({ healthTimeoutMs: 10_000 }));
    assert.deepEqual([ok.changed, h.core.npmCalls.length], [true, npmCallsAfterStage]);
    await stopStartedFixtureHub(h.root, h.io, ok.pid!);
  });

  test('a stale or missing heartbeat fails closed (unknown) and keeps the hub serving', async (t) => {
    if (process.platform !== 'linux') t.skip(LINUX_ONLY);
    const h = await setupRunningHub(t, 'helmx-launcher-gate3-', { gateState: { mode: 'stale' } });

    await assertUsageError(performHubUpdate(h.runOpts()), 'hub_activity_unverifiable', /stale/);
    assert.deepEqual([(await readCurrentRelease(h.root))?.version, await readBlockedRelease(h.root)], ['1.0.0', null]);
    assert.deepEqual(await getJson(h.port, '/__version'), { version: '1.0.0' });

    await h.setState({ mode: 'missing' });
    await waitForActivityMissing(h.dataDir);
    await assertUsageError(performHubUpdate(h.runOpts()), 'hub_activity_unverifiable', /missing or unreadable/);
    assert.deepEqual(await getJson(h.port, '/__version'), { version: '1.0.0' });

    const forced = await performHubUpdate(h.runOpts({ force: true, healthTimeoutMs: 10_000 }));
    assert.deepEqual([forced.changed, forced.restarted], [true, true]);
    await stopStartedFixtureHub(h.root, h.io, forced.pid!);
  });
});
