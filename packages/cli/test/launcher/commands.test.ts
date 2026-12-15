import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'vitest';
import { useTempDir as makeDir, sanitizedHostEnv, type CleanupRegistrar } from '@helmx/test-kit/node';
import { readCurrentRelease } from '@helmx/env-io';
import { defaultHubUpdateCore } from '@helmx/env-io/hub-payload';
import { cmdCheck, cmdStart, cmdStop, cmdRestart, cmdUpdate, readLocalHubSnapshot } from '../../src/launcher/commands.js';
import { readPidRecord, writePidRecord } from '../../src/launcher/records.js';
import { assertUsageError, captureIo, cleanupPid, commitFixtureRelease, createFakeCore, createFakeRegistry, FAKE_PKG, fixtureTarballPacker, freePort, getJson, spawnAlienProcess, startFakeControlServer, stopStartedFixtureHub, waitUntilDead, writeFakePayload } from './fixtures.js';

const ioWith = (root: string) => captureIo(sanitizedHostEnv({ HELMX_HUB_INSTALL_ROOT: root, HELMX_PAYLOAD_PACKAGE: FAKE_PKG }));

async function installAndStartV1(t: CleanupRegistrar, prefix: string, latest = '1.0.0') {
  const root = makeDir(t, prefix);
  const dataDir = makeDir(t, `${prefix}data-`);
  const payloads = new Map<string, string>();
  const core = createFakeCore({ pkgName: FAKE_PKG, latest, payloads });
  const port = await freePort();
  const tarball = await fixtureTarballPacker()(await writeFakePayload({ dir: path.join(root, 'payload-1.0.0'), pkgName: FAKE_PKG, version: '1.0.0' }));
  const install = ioWith(root);
  assert.equal(await cmdUpdate({ root, io: install.io, core }, { tarball, version: '1.0.0', port, dataDir }), 0);
  const pidRecord = (await readPidRecord(root))!;
  t.onTestFinished(() => cleanupPid(pidRecord.pid));
  return { root, dataDir, payloads, core, port, install, pidRecord };
}

describe('launcher-commands', { concurrent: true }, () => {
  it('the production update core is really bound to the shared engine', async (t) => {
    const root = makeDir(t, 'helmx-launcher-realcore-');
    const staged = await defaultHubUpdateCore().stageRelease(root, '1.0.0', async (dir) => {
      writeFileSync(path.join(dir, 'start.mjs'), '#!/usr/bin/env node\n');
      return { entryPath: 'start.mjs' };
    });
    assert.ok(existsSync(staged.entries['entryPath']!));
    assert.match(path.relative(root, staged.releaseDir), /^releases[/\\]1\.0\.0[/\\][0-9a-f-]{36}$/);
    const marker = JSON.parse(readFileSync(path.join(root, 'releases/1.0.0/.complete'), 'utf8')) as { origin: string; candidateDir: string };
    assert.deepEqual([marker.origin, marker.candidateDir], ['extractor', staged.releaseDir]);
  });

  it('check with a fake core reports current/latest as JSON and text', async (t) => {
    const root = makeDir(t, 'helmx-launcher-clicheck-');
    const core = createFakeCore({ pkgName: FAKE_PKG, latest: '2.0.0', payloads: new Map() });
    const json = ioWith(root);
    assert.equal(await cmdCheck({ root, io: json.io, core }, { json: true }), 0);
    const p = JSON.parse(json.outText()) as { currentVersion: string | null; latestVersion: string; updateAvailable: boolean };
    assert.deepEqual([p.currentVersion, p.latestVersion, p.updateAvailable], [null, '2.0.0', true]);

    const text = ioWith(root);
    assert.equal(await cmdCheck({ root, io: text.io, core }, {}), 0);
    assert.match(text.outText(), /latest:\s+2\.0\.0/);
    assert.match(text.outText(), /update:\s+available/);
  });

  it('local control: install and start, report status, and stop under the platform identity contract', async (t) => {
    const { root, core, port, install, pidRecord } = await installAndStartV1(t, 'helmx-launcher-clie2e-');
    assert.match(install.outText(), /updated: \(none\) -> 1\.0\.0/);
    assert.match(install.outText(), /hub started \(pid \d+/);
    assert.deepEqual(await getJson(port, '/__version'), { version: '1.0.0' });

    const snap = await readLocalHubSnapshot({ root, io: ioWith(root).io });
    assert.deepEqual([snap.current?.version, snap.running?.alive, snap.running?.healthy, snap.launch.port], ['1.0.0', true, true, port]);

    const stop = ioWith(root);
    if (process.platform !== 'linux') {
      await assertUsageError(cmdStop({ root, io: stop.io, core }, { json: true }), 'hub_identity_unverifiable');
      process.kill(pidRecord.pid, 0);
      assert.deepEqual(await getJson(port, '/__version'), { version: '1.0.0' });
      cleanupPid(pidRecord.pid); await waitUntilDead(pidRecord.pid);
      return;
    }
    assert.equal(await cmdStop({ root, io: stop.io, core }, { json: true }), 0);
    const sp = JSON.parse(stop.outText()) as { ok: boolean; wasRunning: boolean; pid?: number; escalated: boolean; cleanedStalePid: boolean };
    assert.deepEqual([sp.ok, sp.wasRunning, sp.escalated, sp.cleanedStalePid, typeof sp.pid], [true, true, false, false, 'number']);
    await waitUntilDead(pidRecord.pid);
    assert.equal(await readPidRecord(root), null);
  });

  it('local control: upgrade of a running hub restarts it and stop reports the pid', async (t) => {
    if (process.platform !== 'linux') t.skip('stopping or activity-gating a running fixture hub requires the Linux /proc start-time proof (the fixture has no control channel)');
    const { root, dataDir, payloads, core, port, pidRecord } = await installAndStartV1(t, 'helmx-launcher-clie2e-', '1.1.0');
    payloads.set('1.1.0', await writeFakePayload({ dir: path.join(root, 'payload-1.1.0'), pkgName: FAKE_PKG, version: '1.1.0' }));
    assert.deepEqual(await getJson(port, '/__version'), { version: '1.0.0' });

    const update = ioWith(root);
    assert.equal(await cmdUpdate({ root, io: update.io, core }, { dataDir }), 0);
    assert.match(update.outText(), /1\.0\.0 -> 1\.1\.0/);
    assert.match(update.outText(), /hub restarted/);
    const updatedPid = (await readPidRecord(root))!;
    t.onTestFinished(() => cleanupPid(updatedPid.pid));
    await waitUntilDead(pidRecord.pid);
    assert.deepEqual(await getJson(port, '/__version'), { version: '1.1.0' });

    const stop = ioWith(root);
    assert.equal(await cmdStop({ root, io: stop.io, core }, { json: true }), 0);
    const sp = JSON.parse(stop.outText()) as { wasRunning: boolean; pid?: number; escalated: boolean };
    assert.deepEqual([sp.wasRunning, sp.escalated, sp.pid], [true, false, updatedPid.pid]);
    await waitUntilDead(updatedPid.pid);
    assert.equal(await readPidRecord(root), null);
  });

  it('stop prefers the verified control channel when the hub wrote a control record', async (t) => {
    const root = makeDir(t, 'helmx-launcher-chanstop-');
    const dataDir = makeDir(t, 'helmx-launcher-chanstop-data-');
    const alienPid = spawnAlienProcess();
    t.onTestFinished(() => cleanupPid(alienPid));
    await startFakeControlServer(t, dataDir, { instanceId: 'd'.repeat(32), pid: alienPid, port: 4_321, onStop: async () => { process.kill(alienPid, 'SIGTERM'); } });
    await writePidRecord(root, { pid: alienPid, version: '1.0.0', entryPath: '/nowhere/start.mjs', port: 4_321, dataDir, startedAt: new Date().toISOString() });

    const io = ioWith(root);
    assert.equal(await cmdStop({ root, io: io.io }, { json: true }), 0);
    const p = JSON.parse(io.outText()) as { ok: boolean; wasRunning: boolean; via: string };
    assert.deepEqual([p.ok, p.wasRunning, p.via], [true, true, 'control-channel']);
    await waitUntilDead(alienPid);
    assert.equal(await readPidRecord(root), null);
  });

  it('start -d starts detached and restart stops then starts with a fresh pid', async (t) => {
    const { root, core, port, pidRecord } = await installAndStartV1(t, 'helmx-launcher-startd-');
    const firstPid = pidRecord.pid;
    const restart = ioWith(root);
    if (process.platform !== 'linux') {
      await assertUsageError(cmdRestart({ root, io: restart.io, core }, {}), 'hub_identity_unverifiable');
      assert.deepEqual(await getJson(port, '/__version'), { version: '1.0.0' });
      assert.equal((await readPidRecord(root))?.pid, firstPid);
      cleanupPid(firstPid); await waitUntilDead(firstPid);
      return;
    }
    assert.equal(await cmdRestart({ root, io: restart.io, core }, {}), 0);
    assert.match(restart.outText(), /hub pid \d+ stopped/);
    assert.match(restart.outText(), /hub started \(pid \d+/);
    const secondPid = (await readPidRecord(root))!.pid;
    assert.notEqual(secondPid, firstPid);
    t.onTestFinished(() => cleanupPid(secondPid));
    await waitUntilDead(firstPid);
    assert.deepEqual(await getJson(port, '/__version'), { version: '1.0.0' });

    const stop = ioWith(root);
    assert.equal(await cmdStop({ root, io: stop.io, core }, {}), 0);
    assert.match(stop.outText(), /hub pid \d+ stopped/);
    await waitUntilDead(secondPid);
  });

  it('start -d refuses to adopt a live recorded hub, but settles a dead record and starts', async (t) => {
    const root = makeDir(t, 'helmx-launcher-adopt-');
    const core = createFakeCore({ pkgName: FAKE_PKG, latest: '1.0.0', payloads: new Map() });
    const port = await freePort();
    await commitFixtureRelease(root, '1.0.0');

    const alienPid = spawnAlienProcess();
    t.onTestFinished(() => cleanupPid(alienPid));
    const alienRecord = { pid: alienPid, version: '0.9.0', entryPath: '/nowhere/start.mjs', port, startedAt: new Date().toISOString() };
    await writePidRecord(root, alienRecord);
    const refused = ioWith(root);
    await assertUsageError(cmdStart({ root, io: refused.io, core }, { detached: true, json: true, port }), 'start_refuses_existing_hub', new RegExp(`a hub is already running \\(pid ${alienPid}, version 0\\.9\\.0\\)`));
    assert.equal(refused.outText(), '');
    process.kill(alienPid, 0);
    assert.deepEqual(await readPidRecord(root), alienRecord);

    cleanupPid(alienPid); await waitUntilDead(alienPid);
    const started = ioWith(root);
    assert.equal(await cmdStart({ root, io: started.io, core }, { detached: true, port }), 0);
    assert.match(started.outText(), /hub started \(pid \d+/);
    const record = (await readPidRecord(root))!;
    assert.notEqual(record.pid, alienPid);
    t.onTestFinished(() => cleanupPid(record.pid));
    assert.deepEqual(await getJson(port, '/__version'), { version: '1.0.0' });
    await stopStartedFixtureHub(root, ioWith(root).io, record.pid);
  });

  it('CLI check routes the registry through the fetchFn seam against the real engine core', async (t) => {
    const root = makeDir(t, 'helmx-launcher-clireal-');
    const registry = await createFakeRegistry(FAKE_PKG, '9.9.9');
    const captured = ioWith(root);
    assert.equal(await cmdCheck({ root, io: captured.io, fetchFn: registry.fetchImpl }, { json: true, registry: registry.registryUrl }), 0);
    const p = JSON.parse(captured.outText()) as { currentVersion: string | null; latestVersion: string };
    assert.deepEqual([p.currentVersion, p.latestVersion, await readCurrentRelease(root)], [null, '9.9.9', null]);
  });
});
