/** Foreground attach tests (`helmx start`): bootstrap-install, log streaming, signal shutdown + escalation, foreign-hub refusal, exit-1 death. */
import assert from 'node:assert/strict';
import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { describe, it, test } from 'vitest';
import { useTempDir, type CleanupRegistrar } from '@helmx/test-kit/node';
import { readHubPidRecord, writeHubPidRecord } from '@helmx/env-io';
import { runHubForeground } from '../../src/launcher/run.js';
import { assertUsageError, cleanupPid, commitFixtureRelease, releaseFixture, freePort, getJson, pollUntil, spawnAlienProcess, waitUntilDead } from './fixtures.js';

const newShutdown = () => { let request!: () => void; const promise = new Promise<void>((r) => { request = () => r(undefined); }); return { promise, request }; };
const waitForText = (outText: () => string, needle: string) => pollUntil(async () => (outText().includes(needle) ? true : undefined), 10_000, `output never contained "${needle}"`, 50);
const waitForPidRecord = (root: string) => pollUntil(async () => (await readHubPidRecord(root)) ?? undefined, 10_000, 'hub pid record did not appear', 50);

async function setupAttach(t: CleanupRegistrar, root: string, latest = '1.0.0') {
  const fixture = releaseFixture(t, root, latest);
  const port = await freePort();
  const options = { ...fixture.source, launchFlags: { port, dataDir: fixture.dataDir } };
  async function launch(extra?: Partial<Parameters<typeof runHubForeground>[0]>) {
    const done = runHubForeground({ ...options, ...extra });
    const record = await waitForPidRecord(root);
    t.onTestFinished(() => cleanupPid(record.pid));
    assert.deepEqual(await getJson(port, '/__version'), { version: latest });
    return { done, record };
  }
  return { ...fixture, port, options, launch };
}

// Keep serial: inspects process.listenerCount('SIGINT'/'SIGTERM') before/after foreground attach.
test('attach streams log lines appended after readiness', async (t) => {
  const root = useTempDir(t, 'helmx-attach-stream-');
  await commitFixtureRelease(root, '2.0.0');
  const logPath = path.join(root, 'logs', 'hub.log');
  await mkdir(path.dirname(logPath), { recursive: true });
  await appendFile(logPath, 'HISTORICAL-RUN-STALE-LINE\n');

  const h = await setupAttach(t, root, '2.0.0');
  const shutdown = newShutdown();
  const [sigintBefore, sigtermBefore] = [process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')];
  const { done, record } = await h.launch({ shutdownSignal: shutdown.promise });

  await appendFile(logPath, 'TRACEME-ATTACH-MARKER\n');
  await waitForText(h.outText, 'TRACEME-ATTACH-MARKER');
  assert.ok(!h.outText().includes('HISTORICAL-RUN-STALE-LINE'));

  shutdown.request();
  assert.equal(await done, 0);
  assert.deepEqual([process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')], [sigintBefore, sigtermBefore]);
  await waitUntilDead(record.pid);
});

describe('launcher-run', { concurrent: true }, () => {
  it('attach installs on first use, streams the banner, and the shutdown signal stops only a verified hub', async (t) => {
    const h = await setupAttach(t, useTempDir(t, 'helmx-attach-install-'));
    await h.addPayload('1.0.0');
    const shutdown = newShutdown();
    const { done, record } = await h.launch({ shutdownSignal: shutdown.promise });
    assert.match(h.outText(), /no release installed under/);
    await waitForText(h.outText, `hub 1.0.0 running: pid ${record.pid}`);

    shutdown.request();
    if (process.platform === 'linux') {
      assert.equal(await done, 0);
      assert.match(h.errText(), /launcher stopping.*: hub pid \d+ stopped/);
      await waitUntilDead(record.pid);
      assert.equal(await readHubPidRecord(h.root), null);
      return;
    }
    await assertUsageError(done, 'hub_identity_unverifiable');
    process.kill(record.pid, 0);
    assert.ok((await readHubPidRecord(h.root)) !== null);
    cleanupPid(record.pid); await waitUntilDead(record.pid);
  });

  it('attach refuses to adopt a hub it did not start', async (t) => {
    const h = await setupAttach(t, useTempDir(t, 'helmx-attach-refuse-'));
    await h.addPayload('1.0.0');
    const alienPid = spawnAlienProcess(t);
    await writeHubPidRecord(h.root, { pid: alienPid, version: '0.9.0', entryPath: '/nowhere/start.mjs', port: h.port, startedAt: new Date().toISOString() });
    await assertUsageError(runHubForeground(h.options), 'run_refuses_existing_hub');
  });

  it('an unexpected hub death ends the attach with exit 1 and the log pointer', async (t) => {
    const root = useTempDir(t, 'helmx-attach-death-');
    await commitFixtureRelease(root, '1.0.0');
    const h = await setupAttach(t, root, '1.0.0');
    const { done, record } = await h.launch();
    cleanupPid(record.pid);
    assert.equal(await done, 1);
    assert.match(h.errText(), /the hub process exited \(pid \d+\)/);
    assert.match(h.errText(), /hub\.log/);
  });

  it('attach escalates to a process-tree kill when the hub ignores SIGTERM', async (t) => {
    const root = useTempDir(t, 'helmx-attach-escalate-');
    await commitFixtureRelease(root, '1.0.0', { mode: 'ignore-signal' });
    const h = await setupAttach(t, root, '1.0.0');
    const shutdown = newShutdown();
    const { done, record } = await h.launch({ shutdownSignal: shutdown.promise, stopTimeoutMs: 250, stopEscalationWaitMs: 5_000 });
    shutdown.request();
    assert.equal(await done, 0);
    assert.match(h.errText(), /launcher stopping.*: hub pid \d+ stopped/);
    await waitUntilDead(record.pid);
    assert.equal(await readHubPidRecord(root), null);
  });
});
