import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { cp } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { useTempDir, sanitizedHostEnv } from '@helmx/test-kit/node';
import { readCurrentRelease, writeCurrentRelease } from '@helmx/env-io';
import { defaultHubUpdateCore } from '@helmx/env-io/hub-payload';
import { cmdCheck, cmdStart, cmdStop, cmdRestart, cmdUpdate, readLocalHubSnapshot } from '../../src/launcher/commands.js';
import { readPidRecord, writePidRecord } from '../../src/launcher/records.js';
import { UsageError } from '../../src/launcher/io.js';
import {
  captureIo,
  cleanupPid,
  createFakeCore,
  createFakeRegistry,
  fixtureTarballPacker,
  freePort,
  getJson,
  spawnAlienProcess,
  stopStartedFixtureHub,
  waitUntilDead,
  writeFakePayload,
} from './fixtures.js';

const PKG = '@fake/hub-payload';

function ioWith(root: string) {
  return captureIo(sanitizedHostEnv({ HELMX_HUB_INSTALL_ROOT: root, HELMX_PAYLOAD_PACKAGE: PKG }));
}

describe('launcher-commands', { concurrency: 4, timeout: 60_000 }, () => {
it('the production update core is really bound to the shared engine', { timeout: 60_000 }, async (t) => {
  const root = useTempDir(t, 'helmx-launcher-realcore-');
  const core = defaultHubUpdateCore();
  // Real engine staging semantics behind the port: immutable `<uuid>` candidate, engine-format
  // `.complete` marker, entries resolved inside the release.
  const staged = await core.stageRelease(root, '1.0.0', async (stagingDir) => {
    writeFileSync(path.join(stagingDir, 'start.mjs'), '#!/usr/bin/env node\n');
    return { entryPath: 'start.mjs' };
  });
  assert.ok(existsSync(staged.entries['entryPath']!));
  assert.match(path.relative(root, staged.releaseDir), /^releases[/\\]1\.0\.0[/\\][0-9a-f-]{36}$/);
  const marker = JSON.parse(readFileSync(path.join(root, 'releases', '1.0.0', '.complete'), 'utf8')) as {
    origin: string;
    candidateDir: string;
  };
  assert.equal(marker.origin, 'extractor');
  assert.equal(marker.candidateDir, staged.releaseDir);
});

it('check with a fake core reports current/latest as JSON and text', { timeout: 60_000 }, async (t) => {
  const root = useTempDir(t, 'helmx-launcher-clicheck-');
  const payloads = new Map<string, string>();
  const core = createFakeCore({ pkgName: PKG, latest: '2.0.0', payloads });
  const json = ioWith(root);
  assert.equal(await cmdCheck({ root, io: json.io, core }, { json: true }), 0);
  const payload = JSON.parse(json.outText()) as { currentVersion: string | null; latestVersion: string; updateAvailable: boolean };
  assert.equal(payload.currentVersion, null);
  assert.equal(payload.latestVersion, '2.0.0');
  assert.equal(payload.updateAvailable, true);

  const text = ioWith(root);
  assert.equal(await cmdCheck({ root, io: text.io, core }, {}), 0);
  assert.match(text.outText(), /latest:\s+2\.0\.0/);
  assert.match(text.outText(), /update:\s+available/);
});

it('local control: install and start, report status, and stop under the platform identity contract', { timeout: 60_000 }, async (t) => {
  const root = useTempDir(t, 'helmx-launcher-clie2e-');
  const payloads = new Map<string, string>();
  const core = createFakeCore({ pkgName: PKG, latest: '1.0.0', payloads });
  const port = await freePort();

  await writeFakePayload({ dir: path.join(root, 'payload-1.0.0'), pkgName: PKG, version: '1.0.0' });
  const tarballPath = await fixtureTarballPacker()(path.join(root, 'payload-1.0.0'));

  const dataDir = useTempDir(t, 'helmx-launcher-local-data-');
  const install = ioWith(root);
  assert.equal(await cmdUpdate({ root, io: install.io, core }, { tarball: tarballPath, version: '1.0.0', port, dataDir }), 0);
  assert.match(install.outText(), /updated: \(none\) -> 1\.0\.0/);

  assert.match(install.outText(), /hub started \(pid \d+/);
  const pidRecord = await readPidRecord(root);
  assert.ok(pidRecord !== null);
  t.after(() => cleanupPid(pidRecord.pid));
  assert.deepEqual(await getJson(port, '/__version'), { version: '1.0.0' });

  const status = ioWith(root);
  const statusPayload = await readLocalHubSnapshot({ root, io: status.io });
  assert.ok(statusPayload !== null);
  assert.ok(statusPayload.current !== null && statusPayload.current.version === '1.0.0');
  assert.ok(statusPayload.running !== null && statusPayload.running.alive === true);
  assert.ok(statusPayload.running !== null && statusPayload.running.healthy === true);
  assert.equal(statusPayload.launch.port, port);

  const stop = ioWith(root);
  if (process.platform !== 'linux') {
    // No /proc start-time proof in the pid record and no control channel on the fixture payload:
    // `helmx stop` must refuse explicitly and leave the running hub untouched.
    await assert.rejects(cmdStop({ root, io: stop.io, core }, { json: true }), (error: unknown) => {
      assert.ok(error instanceof UsageError);
      assert.equal(error.code, 'hub_identity_unverifiable');
      return true;
    });
    process.kill(pidRecord.pid, 0); // untouched
    assert.deepEqual(await getJson(port, '/__version'), { version: '1.0.0' });
    cleanupPid(pidRecord.pid);
    await waitUntilDead(pidRecord.pid);
    return;
  }
  assert.equal(await cmdStop({ root, io: stop.io, core }, { json: true }), 0);
  const stopPayload = JSON.parse(stop.outText()) as {
    ok: boolean;
    wasRunning: boolean;
    pid?: number;
    escalated: boolean;
    cleanedStalePid: boolean;
  };
  assert.equal(stopPayload.ok, true);
  assert.equal(stopPayload.wasRunning, true);
  assert.equal(stopPayload.escalated, false);
  assert.equal(stopPayload.cleanedStalePid, false);
  assert.equal(typeof stopPayload.pid, 'number');
  await waitUntilDead(pidRecord.pid);
  assert.equal(await readPidRecord(root), null);
});

it('local control: upgrade of a running hub restarts it and stop reports the pid', {
  timeout: 60_000,
  skip: process.platform !== 'linux' ? 'stopping or activity-gating a running fixture hub requires the Linux /proc start-time proof (the fixture has no control channel)' : false,
}, async (t) => {
  const root = useTempDir(t, 'helmx-launcher-clie2e-');
  const payloads = new Map<string, string>();
  const core = createFakeCore({ pkgName: PKG, latest: '1.1.0', payloads });
  const port = await freePort();

  await writeFakePayload({ dir: path.join(root, 'payload-1.0.0'), pkgName: PKG, version: '1.0.0' });
  const tarballPath = await fixtureTarballPacker()(path.join(root, 'payload-1.0.0'));
  await writeFakePayload({ dir: path.join(root, 'payload-1.1.0'), pkgName: PKG, version: '1.1.0' });
  payloads.set('1.1.0', path.join(root, 'payload-1.1.0'));

  const dataDir = useTempDir(t, 'helmx-launcher-local-data-');
  const install = ioWith(root);
  assert.equal(await cmdUpdate({ root, io: install.io, core }, { tarball: tarballPath, version: '1.0.0', port, dataDir }), 0);
  const pidRecord = await readPidRecord(root);
  assert.ok(pidRecord !== null);
  t.after(() => cleanupPid(pidRecord.pid));
  assert.deepEqual(await getJson(port, '/__version'), { version: '1.0.0' });

  const update = ioWith(root);
  assert.equal(await cmdUpdate({ root, io: update.io, core }, { dataDir }), 0);
  assert.match(update.outText(), /1\.0\.0 -> 1\.1\.0/);
  assert.match(update.outText(), /hub restarted/);
  const updatedPid = await readPidRecord(root);
  assert.ok(updatedPid !== null);
  t.after(() => cleanupPid(updatedPid.pid));
  await waitUntilDead(pidRecord.pid);
  assert.deepEqual(await getJson(port, '/__version'), { version: '1.1.0' });

  const stop = ioWith(root);
  assert.equal(await cmdStop({ root, io: stop.io, core }, { json: true }), 0);
  const stopPayload = JSON.parse(stop.outText()) as { wasRunning: boolean; pid?: number; escalated: boolean };
  assert.equal(stopPayload.wasRunning, true);
  assert.equal(stopPayload.escalated, false);
  assert.equal(stopPayload.pid, updatedPid.pid);
  await waitUntilDead(updatedPid.pid);
  assert.equal(await readPidRecord(root), null);
});

it('stop prefers the verified control channel when the hub wrote a control record', { timeout: 60_000 }, async (t) => {
  const root = useTempDir(t, 'helmx-launcher-chanstop-');
  const dataDir = useTempDir(t, 'helmx-launcher-chanstop-data-');
  const { createControlServer, atomicWriteJson, controlEndpoint } = await import('@helmx/env-io');
  const { writePidRecord } = await import('../../src/launcher/records.js');

  // A stand-in "hub": a live process recorded in hub.pid plus a real control server whose stop
  // handler performs the graceful shutdown (killing the stand-in).
  const alienPid = spawnAlienProcess();
  t.after(() => cleanupPid(alienPid));
  const instanceId = 'd'.repeat(32);
  const endpoint = controlEndpoint(dataDir, instanceId, 'helmx-hub');
  const server = createControlServer({
    endpoint,
    instanceId,
    onStatus: () => ({ pid: alienPid, state: 'serving', version: '1.0.0' }),
    onStop: async () => {
      process.kill(alienPid, 'SIGTERM');
    },
  });
  await server.listening;
  t.after(() => server.close(), { timeout: 60_000 });
  await atomicWriteJson(path.join(dataDir, 'hub-control.json'), {
    instanceId,
    endpoint,
    pid: alienPid,
    version: '1.0.0',
    port: 4_321,
    startedAt: new Date().toISOString(),
  }, { mode: 0o600 });
  await writePidRecord(root, {
    pid: alienPid,
    version: '1.0.0',
    entryPath: '/nowhere/start.mjs',
    port: 4_321,
    dataDir,
    startedAt: new Date().toISOString(),
  });

  const io = ioWith(root);
  assert.equal(await cmdStop({ root, io: io.io }, { json: true }), 0);
  const payload = JSON.parse(io.outText()) as { ok: boolean; wasRunning: boolean; via: string; pid: number };
  assert.equal(payload.ok, true);
  assert.equal(payload.wasRunning, true);
  assert.equal(payload.via, 'control-channel');
  await waitUntilDead(alienPid);
  assert.equal(await readPidRecord(root), null, 'pid record removed after the channel stop');
});

it('start -d starts detached and restart stops then starts with a fresh pid', { timeout: 60_000 }, async (t) => {
  const root = useTempDir(t, 'helmx-launcher-startd-');
  const payloads = new Map<string, string>();
  const core = createFakeCore({ pkgName: PKG, latest: '1.0.0', payloads });
  const port = await freePort();

  await writeFakePayload({ dir: path.join(root, 'payload-1.0.0'), pkgName: PKG, version: '1.0.0' });
  const tarballPath = await fixtureTarballPacker()(path.join(root, 'payload-1.0.0'));
  const dataDir = useTempDir(t, 'helmx-launcher-startd-data-');

  const install = ioWith(root);
  assert.equal(
    await cmdUpdate({ root, io: install.io, core }, { tarball: tarballPath, version: '1.0.0', port, dataDir }),
    0,
  );
  const firstPid = (await readPidRecord(root))!.pid;
  t.after(() => cleanupPid(firstPid));

  // restart: stops the running hub (pid-proof fallback — the fake payload has no channel) and
  // starts detached again with the sticky launch configuration.
  const restart = ioWith(root);
  if (process.platform !== 'linux') {
    // Without the /proc start-time proof (and no control channel on the fixture payload) restart
    // refuses to stop a hub it cannot verify: explicit refusal, the hub keeps serving.
    await assert.rejects(cmdRestart({ root, io: restart.io, core }, {}), (error: unknown) => {
      assert.ok(error instanceof UsageError);
      assert.equal(error.code, 'hub_identity_unverifiable');
      return true;
    });
    assert.deepEqual(await getJson(port, '/__version'), { version: '1.0.0' });
    assert.equal((await readPidRecord(root))?.pid, firstPid);
    cleanupPid(firstPid);
    await waitUntilDead(firstPid);
    return;
  }
  assert.equal(await cmdRestart({ root, io: restart.io, core }, {}), 0);
  assert.match(restart.outText(), /hub pid \d+ stopped/);
  assert.match(restart.outText(), /hub started \(pid \d+/);
  const secondPid = (await readPidRecord(root))!.pid;
  assert.notEqual(secondPid, firstPid);
  t.after(() => cleanupPid(secondPid));
  await waitUntilDead(firstPid);
  assert.deepEqual(await getJson(port, '/__version'), { version: '1.0.0' });

  const stop = ioWith(root);
  assert.equal(await cmdStop({ root, io: stop.io, core }, {}), 0);
  assert.match(stop.outText(), /hub pid \d+ stopped/);
  await waitUntilDead(secondPid);
});

/** Commit a fixture payload as the current release without staging (the staging path is covered elsewhere). */
async function commitFixtureRelease(root: string, version: string, pkgName: string): Promise<string> {
  const payloadDir = await writeFakePayload({ dir: path.join(root, `payload-${version}`), pkgName, version });
  const entryPath = path.join(root, 'releases', version, 'fixture', 'node_modules', ...pkgName.split('/'), 'start.mjs');
  await cp(payloadDir, path.dirname(entryPath), { recursive: true });
  await writeCurrentRelease(root, { version, updatedAt: new Date().toISOString(), entries: { entryPath } });
  return payloadDir;
}

it('start -d refuses to adopt a live recorded hub, but settles a dead record and starts', { timeout: 60_000 }, async (t) => {
  const root = useTempDir(t, 'helmx-launcher-adopt-');
  const core = createFakeCore({ pkgName: PKG, latest: '1.0.0', payloads: new Map() });
  const port = await freePort();
  await commitFixtureRelease(root, '1.0.0', PKG);

  // A live pid record naming a process this launcher did not start: refused before any install or
  // spawn, with the record and the process left exactly as they were.
  const alienPid = spawnAlienProcess();
  t.after(() => cleanupPid(alienPid));
  const alienRecord = {
    pid: alienPid,
    version: '0.9.0',
    entryPath: '/nowhere/start.mjs',
    port,
    startedAt: new Date().toISOString(),
  };
  await writePidRecord(root, alienRecord);
  const refused = ioWith(root);
  await assert.rejects(cmdStart({ root, io: refused.io, core }, { detached: true, json: true, port }), (error: unknown) => {
    assert.ok(error instanceof UsageError);
    assert.equal(error.code, 'start_refuses_existing_hub');
    assert.ok(error.message.includes(`a hub is already running (pid ${alienPid}, version 0.9.0)`));
    return true;
  });
  assert.equal(refused.outText(), '');
  process.kill(alienPid, 0);
  assert.deepEqual(await readPidRecord(root), alienRecord);

  // The same record once its process is dead is not a running hub: start proceeds and the stale
  // record is replaced by the new hub's own.
  cleanupPid(alienPid);
  await waitUntilDead(alienPid);
  const started = ioWith(root);
  assert.equal(await cmdStart({ root, io: started.io, core }, { detached: true, port }), 0);
  assert.match(started.outText(), /hub started \(pid \d+/);
  const record = await readPidRecord(root);
  assert.ok(record !== null);
  assert.notEqual(record.pid, alienPid);
  t.after(() => cleanupPid(record.pid));
  assert.deepEqual(await getJson(port, '/__version'), { version: '1.0.0' });
  // The fixture payload has no control channel: Linux stops through the /proc start-time proof, other
  // platforms refuse explicitly (hub_identity_unverifiable) and the helper cleans up like an operator would.
  await stopStartedFixtureHub(root, ioWith(root).io, record.pid);
});

it('CLI check routes the registry through the fetchFn seam against the real engine core', { timeout: 60_000 }, async (t) => {
  const root = useTempDir(t, 'helmx-launcher-clireal-');
  const registry = await createFakeRegistry(PKG, '9.9.9');
  const captured = ioWith(root);
  assert.equal(await cmdCheck({ root, io: captured.io, fetchFn: registry.fetchImpl }, { json: true, registry: registry.registryUrl }), 0);
  const payload = JSON.parse(captured.outText()) as { currentVersion: string | null; latestVersion: string };
  assert.equal(payload.currentVersion, null);
  assert.equal(payload.latestVersion, '9.9.9');
  assert.equal(await readCurrentRelease(root), null); // no state touched
});
});
