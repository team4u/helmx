/**
 * In-Hub updater unit coverage: config resolution (managed/unmanaged/disabled/invalid), the
 * check→stage→ready cycle with a fake core, blocked-cooldown suppression, honest `lastError`
 * recording, and the `/api/hub-update` route gates (unmanaged, nothing staged, busy, force,
 * accepted switch via the spawn seam).
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { useTempDir } from '@helmx/test-kit/node';
import { writeCurrentRelease } from '@helmx/env-io';
import { readUpdateReady, writeUpdateReady, clearUpdateReady, updateReadyPath, type HubUpdateCore } from '@helmx/env-io/hub-payload';
import { isBlockedVersionActive, resolveUpdaterConfig, startHubUpdater } from '../src/updater.js';
import { createHubUpdateRoutes } from '../src/updater-routes.js';
import { hubControlRecordPath } from '../src/control.js';
import { makeJsonRedactor } from '@helmx/hub-http';
import { HelmxError } from '@helmx/protocol';

function fakeCore(spec: { latest: string; fail?: Error }): HubUpdateCore {
  return {
    async fetchLatestVersion() {
      if (spec.fail !== undefined) throw spec.fail;
      return spec.latest;
    },
    async downloadVerifiedTarball() {
      throw new Error('download not expected in fake core');
    },
    async runNpm() {},
    async stageRelease(_root: string, version: string, extractor: (dir: string) => Promise<Record<string, string>>) {
      const entries = await extractor('/fake/staging');
      return { version, releaseDir: `/fake/releases/${version}/uuid`, entries, reused: false };
    },
  };
}

test('resolveUpdaterConfig: unmanaged without root, disabled at interval 0, invalid tag rejected', { timeout: 60_000 }, () => {
  assert.equal(resolveUpdaterConfig({ root: undefined, env: {} }), null, 'no install root -> inactive');
  assert.equal(resolveUpdaterConfig({ root: '/r', env: { HELMX_HUB_UPDATE_INTERVAL_MS: '0' } }), null, 'interval 0 -> disabled');
  const active = resolveUpdaterConfig({ root: '/r', env: { HELMX_NPM_REGISTRY: 'https://registry.example.com/' } });
  assert.ok(active !== null);
  assert.equal(active.channel, 'latest');
  assert.equal(active.intervalMs, 15 * 60_000);
  assert.equal(active.registryUrl, 'https://registry.example.com');
  const beta = resolveUpdaterConfig({ root: '/r', env: { HELMX_HUB_UPDATE_TAG: 'beta' } });
  assert.equal(beta?.channel, 'beta');
  assert.throws(() => resolveUpdaterConfig({ root: '/r', env: { HELMX_HUB_UPDATE_TAG: '1.2.3' } }), /dist-tag/);
  assert.throws(() => resolveUpdaterConfig({ root: '/r', env: { HELMX_HUB_UPDATE_INTERVAL_MS: '-5' } }), /INTERVAL/);
});

test('isBlockedVersionActive: cooldown applies to the blocked version only', { timeout: 60_000 }, () => {
  const now = new Date('2026-11-20T12:00:00Z');
  const blocked = { version: '1.2.0', reason: 'r', at: '2026-11-20T11:50:00Z' };
  assert.equal(isBlockedVersionActive(blocked, '1.2.0', now), true, '10 minutes old, 30 minutes cooldown');
  assert.equal(isBlockedVersionActive(blocked, '1.3.0', now), false, 'other versions are unaffected');
  assert.equal(isBlockedVersionActive({ ...blocked, at: '2026-11-20T11:00:00Z' }, '1.2.0', now), false, 'cooldown elapsed');
  assert.equal(isBlockedVersionActive({ ...blocked, at: 'garbage' }, '1.2.0', now), true, 'unparseable timestamp keeps blocking');
  assert.equal(isBlockedVersionActive(null, '1.2.0', now), false);
});

test('updater cycle: stages a newer release and writes the ready record; same version is a no-op', { timeout: 60_000 }, async (t) => {
  const root = useTempDir(t, 'helmx-hub-updater-');
  await writeCurrentRelease(root, { version: '1.0.0', updatedAt: new Date().toISOString(), entries: { entryPath: 'start.mjs' } });
  const core = fakeCore({ latest: '1.1.0' });
  const logs: string[] = [];
  const updater = startHubUpdater({
    root,
    pkgName: '@fake/hub',
    env: {},
    dataDir: join(root, 'data'),
    core,
    stage: async ({ version }) => ({ version, entryPath: 'start.mjs', releaseDir: `/fake/releases/${version}/uuid` }),
    intervalMs: 3_600_000, // far away: tests drive triggerCheck explicitly
    log: (line) => logs.push(line),
  });
  assert.ok(updater !== null);
  t.after(() => updater.stop(), { timeout: 60_000 });

  await updater.triggerCheck();
  const ready = await readUpdateReady(root);
  assert.ok(ready !== null, 'newer version was staged');
  assert.equal(ready.version, '1.1.0');
  assert.equal(ready.releaseDir, '/fake/releases/1.1.0/uuid');
  assert.equal(updater.status().readyVersion, '1.1.0');
  assert.equal(updater.status().lastError, null);

  // Same latest again: nothing restages, no error.
  await updater.triggerCheck();
  const still = await readUpdateReady(root);
  assert.equal(still?.version, '1.1.0');
  assert.match(logs.join('\n'), /staged 1\.1\.0/);
});

test('updater cycle: registry failures are recorded honestly and never throw out of the cycle', { timeout: 60_000 }, async (t) => {
  const root = useTempDir(t, 'helmx-hub-updater-err-');
  await writeCurrentRelease(root, { version: '1.0.0', updatedAt: new Date().toISOString(), entries: { entryPath: 'start.mjs' } });
  const updater = startHubUpdater({
    root,
    pkgName: '@fake/hub',
    env: {},
    dataDir: join(root, 'data'),
    core: fakeCore({ latest: '9.9.9', fail: new Error('registry unreachable') }),
    intervalMs: 3_600_000,
  });
  assert.ok(updater !== null);
  t.after(() => updater.stop(), { timeout: 60_000 });
  await updater.triggerCheck(); // must not reject
  assert.match(updater.status().lastError ?? '', /registry unreachable/);
  assert.equal(updater.status().readyVersion, null);
  assert.equal(await readUpdateReady(root), null);
});

test('hub-update routes: unmanaged hubs and missing candidates refuse honestly', { timeout: 60_000 }, async (t) => {
  const root = useTempDir(t, 'helmx-hub-routes-');
  const kernel = { activitySnapshot: () => emptyCounts(), dataDir: join(root, 'data') };

  const unmanaged = createHubUpdateRoutes({ updater: null, kernel, root: null, changelog: { available: false, sourcePath: null, sections: [], version: '1.0.0' }, upgrade: { upgradedFrom: null } });
  const status = await unmanaged(new Request('http://x/api/hub-update/status'));
  assert.ok(status !== undefined && status.status === 200);
  assert.equal((await status.json()).active, false);
  const applyUnmanaged = await unmanaged(makeApply());
  assert.ok(applyUnmanaged !== undefined && applyUnmanaged.status === 409);
  assert.equal((await applyUnmanaged.json()).error.code, 'hub_update_unmanaged');

  // Managed but nothing staged.
  const updater = startHubUpdater({ root, pkgName: '@fake/hub', env: {}, dataDir: kernel.dataDir, core: fakeCore({ latest: '1.0.0' }), intervalMs: 3_600_000 });
  assert.ok(updater !== null);
  t.after(() => updater.stop(), { timeout: 60_000 });
  const managed = createHubUpdateRoutes({ updater, kernel, root, changelog: { available: false, sourcePath: null, sections: [], version: '1.0.0' }, upgrade: { upgradedFrom: null } });
  const noCandidate = await managed(makeApply());
  assert.ok(noCandidate !== undefined && noCandidate.status === 409);
  assert.equal((await noCandidate.json()).error.code, 'no_staged_update');
});

test('hub-update apply: busy gate defers, force bypasses, accepted switch answers 202', { timeout: 60_000 }, async (t) => {
  const root = useTempDir(t, 'helmx-hub-routes-apply-');
  await writeCurrentRelease(root, { version: '1.0.0', updatedAt: new Date().toISOString(), entries: { entryPath: 'start.mjs' } });
  await writeUpdateReady(root, { version: '1.1.0', entryPath: 'start.mjs', releaseDir: '/fake/releases/1.1.0/uuid', tag: 'latest', stagedAt: new Date().toISOString() });
  let counts = emptyCounts();
  const kernel = { activitySnapshot: () => counts, dataDir: join(root, 'data') };
  const updater = startHubUpdater({ root, pkgName: '@fake/hub', env: {}, dataDir: kernel.dataDir, core: fakeCore({ latest: '1.1.0' }), intervalMs: 3_600_000 });
  assert.ok(updater !== null);
  t.after(() => updater.stop(), { timeout: 60_000 });
  const spawned: unknown[] = [];
  const routes = createHubUpdateRoutes({
    updater,
    kernel,
    root,
    changelog: { available: false, sourcePath: null, sections: [], version: '1.0.0' },
    upgrade: { upgradedFrom: null },
    spawnHandoff: async (ready) => {
      spawned.push(ready.version);
      return { pid: 4242 };
    },
  });

  counts = { ...emptyCounts(), activeConversations: 2 };
  const busy = await routes(makeApply());
  assert.ok(busy !== undefined && busy.status === 409);
  const busyBody = (await busy.json()) as { error: { code: string; details: { counts: { activeConversations: number } } } };
  assert.equal(busyBody.error.code, 'hub_busy');
  assert.equal(busyBody.error.details.counts.activeConversations, 2);

  const forced = await routes(makeApply({ force: true }));
  assert.ok(forced !== undefined && forced.status === 202);
  const forcedBody = (await forced.json()) as { ok: boolean; switching: boolean; targetVersion: string; handoffPid: number };
  assert.equal(forcedBody.ok, true);
  assert.equal(forcedBody.switching, true);
  assert.equal(forcedBody.targetVersion, '1.1.0');
  assert.equal(forcedBody.handoffPid, 4242);
  assert.deepEqual(spawned, ['1.1.0']);

  counts = emptyCounts();
  const idle = await routes(makeApply());
  assert.ok(idle !== undefined && idle.status === 202, 'idle apply is accepted');
  assert.deepEqual(spawned, ['1.1.0', '1.1.0']);

  // Invalid bodies are boundary-rejected.
  const badForce = await routes(makeApply({ force: 'yes' }));
  assert.ok(badForce !== undefined && badForce.status === 400, 'invalid force value is boundary-rejected');
  const wrongPath = await routes(new Request('http://x/api/hub-update/other', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }));
  assert.equal(wrongPath, undefined, 'unknown paths fall through to the core router');
  await clearUpdateReady(root);
});

test('hub-update apply: enforces single-flight 409 lock, rejects >64KiB body with 413, and handles spawn error cleanly', { timeout: 60_000 }, async (t) => {
  const root = useTempDir(t, 'helmx-hub-routes-guards-');
  await writeCurrentRelease(root, { version: '1.0.0', updatedAt: new Date().toISOString(), entries: { entryPath: 'start.mjs' } });
  await writeUpdateReady(root, { version: '1.1.0', entryPath: 'start.mjs', releaseDir: '/fake/releases/1.1.0/uuid', tag: 'latest', stagedAt: new Date().toISOString() });
  const kernel = { activitySnapshot: () => emptyCounts(), dataDir: join(root, 'data') };
  const updater = startHubUpdater({ root, pkgName: '@fake/hub', env: {}, dataDir: kernel.dataDir, core: fakeCore({ latest: '1.1.0' }), intervalMs: 3_600_000 });
  assert.ok(updater !== null);
  t.after(() => updater.stop(), { timeout: 60_000 });

  let releaseHandoff!: () => void;
  let handoffEntered!: () => void;
  const entered = new Promise<void>((r) => { handoffEntered = r; });
  const gate = new Promise<void>((r) => { releaseHandoff = r; });

  const routes = createHubUpdateRoutes({
    updater,
    kernel,
    root,
    changelog: { available: false, sourcePath: null, sections: [], version: '1.0.0' },
    upgrade: { upgradedFrom: null },
    spawnHandoff: async () => {
      handoffEntered();
      await gate;
      return { pid: 5150 };
    },
  });

  const first = routes(makeApply());
  await entered;
  const concurrent = await routes(makeApply());
  assert.ok(concurrent !== undefined && concurrent.status === 409);
  assert.equal((await concurrent.json()).error.code, 'hub_update_in_progress');
  releaseHandoff();
  const firstRes = await first;
  assert.ok(firstRes !== undefined && firstRes.status === 202);

  // Oversized JSON body is rejected with 413 and releases the single-flight lock in finally.
  const huge = await routes(
    new Request('http://x/api/hub-update/apply', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ force: false, pad: 'x'.repeat(70_000) }),
    }),
  );
  assert.ok(huge !== undefined && huge.status === 413);
  assert.equal((await huge.json()).error.code, 'body_too_large');

  const afterHuge = await routes(makeApply());
  assert.ok(afterHuge !== undefined && afterHuge.status === 202);

  // Default spawnHandoff without a control record fails cleanly with 500 handoff_spawn_failed instead of crashing.
  const defaultRoutes = createHubUpdateRoutes({
    updater,
    kernel,
    root,
    changelog: { available: false, sourcePath: null, sections: [], version: '1.0.0' },
    upgrade: { upgradedFrom: null },
  });
  const noControl = await defaultRoutes(makeApply());
  assert.ok(noControl !== undefined && noControl.status === 500);
  assert.equal((await noControl.json()).error.code, 'handoff_spawn_failed');
  await clearUpdateReady(root);
});

test('hub-update routes & updater: handle case-insensitive content-type and surface corrupt state errors explicitly', { timeout: 60_000 }, async (t) => {
  const { mkdir, writeFile } = await import('node:fs/promises');
  const root = useTempDir(t, 'helmx-hub-corrupt-');
  const dataDir = join(root, 'data');
  await mkdir(dataDir, { recursive: true });
  await writeCurrentRelease(root, { version: '1.0.0', updatedAt: new Date().toISOString(), entries: { entryPath: 'start.mjs' } });
  await writeUpdateReady(root, { version: '1.1.0', entryPath: 'start.mjs', releaseDir: '/fake/releases/1.1.0/uuid', tag: 'latest', stagedAt: new Date().toISOString() });

  let counts = { ...emptyCounts(), activeConversations: 1 };
  const kernel = { activitySnapshot: () => counts, dataDir };
  const updater = startHubUpdater({ root, pkgName: '@fake/hub', env: {}, dataDir, core: fakeCore({ latest: '1.1.0' }), intervalMs: 3_600_000 });
  assert.ok(updater !== null);
  t.after(() => updater.stop(), { timeout: 60_000 });

  const routes = createHubUpdateRoutes({
    updater,
    kernel,
    root,
    changelog: { available: false, sourcePath: null, sections: [], version: '1.0.0' },
    upgrade: { upgradedFrom: null },
    spawnHandoff: async () => ({ pid: 7777 }),
  });

  // Case-insensitive media type with charset still parses `{ force: true }` via readJsonBody.
  const mixedCaseRes = await routes(
    new Request('http://x/api/hub-update/apply', {
      method: 'POST',
      headers: { 'content-type': 'Application/JSON; charset=utf-8' },
      body: JSON.stringify({ force: true }),
    }),
  );
  assert.ok(mixedCaseRes !== undefined && mixedCaseRes.status === 202);

  // Corrupt hub-control.json is NOT masked as `control = null` in apply.
  counts = emptyCounts();
  await writeFile(hubControlRecordPath(dataDir), '{corrupt', 'utf8');
  await assert.rejects(() => routes(makeApply()), /corrupt/);

  // Corrupt update-ready.json is NOT masked as absent in status/apply or updater cycles.
  await writeFile(updateReadyPath(root), '{not json', 'utf8');
  await assert.rejects(() => routes(new Request('http://x/api/hub-update/status')), /update-ready\.json/);
  await assert.rejects(() => routes(makeApply()), /update-ready\.json/);
  await updater.triggerCheck();
  assert.match(updater.status().lastError ?? '', /update-ready\.json/);
});

test('hub-update routes: allow process tokens unless guarded (e.g. Plan Mode) and redact errors via context.redactor', { timeout: 60_000 }, async (t) => {
  const { mkdir } = await import('node:fs/promises');
  const root = useTempDir(t, 'helmx-hub-routes-sec-');
  const dataDir = join(root, 'data');
  await mkdir(dataDir, { recursive: true });
  await writeCurrentRelease(root, { version: '1.0.0', updatedAt: new Date().toISOString(), entries: { entryPath: 'start.mjs' } });
  await writeUpdateReady(root, { version: '1.1.0', entryPath: 'start.mjs', releaseDir: '/fake/releases/1.1.0/uuid', tag: 'latest', stagedAt: new Date().toISOString() });

  const secret = 'sk-SECRET-HUB-UPDATER-999';
  const kernel = { activitySnapshot: () => emptyCounts(), dataDir };
  const updater = startHubUpdater({
    root,
    pkgName: '@fake/hub',
    env: {},
    dataDir,
    core: fakeCore({ latest: '1.1.0', fail: new Error(`fetch failed with ${secret}`) }),
    intervalMs: 3_600_000,
  });
  assert.ok(updater !== null);
  t.after(() => updater.stop(), { timeout: 60_000 });
  await updater.triggerCheck();

  let spawned = 0;
  const routes = createHubUpdateRoutes({
    updater,
    kernel,
    root,
    changelog: { available: false, sourcePath: null, sections: [], version: '1.0.0' },
    upgrade: { upgradedFrom: null },
    spawnHandoff: async () => {
      spawned += 1;
      throw new Error(`spawn boom ${secret}`);
    },
  });

  const redactor = makeJsonRedactor((text) => text.replaceAll(secret, '[REDACTED]'));

  // 1a. Active process auth guard (e.g. Plan Mode) blocks POST /api/hub-update/apply before spawnHandoff.
  const guardedProcRes = await routes(makeApply({ force: true }), {
    authKind: 'process',
    redactor,
    assertProcessAuth: () => {
      throw new HelmxError('forbidden', 'blocked by Plan mode', 403);
    },
  });
  assert.ok(guardedProcRes !== undefined && guardedProcRes.status === 403);
  assert.equal((await guardedProcRes.json()).error.code, 'forbidden');
  assert.equal(spawned, 0, 'guarded process token must not invoke spawnHandoff');

  // 1b. Unguarded process token is allowed on POST /api/hub-update/apply and still redacts secrets.
  const procErrRes = await routes(makeApply({ force: true }), { authKind: 'process', redactor });
  assert.ok(procErrRes !== undefined && procErrRes.status === 500);
  assert.equal(spawned, 1, 'process token must be permitted to invoke spawnHandoff');
  const procErrText = await procErrRes.text();
  assert.ok(!procErrText.includes(secret), 'process apply error payload must not expose secrets');
  assert.ok(procErrText.includes('[REDACTED]'), 'process apply error payload must include redacted marker');

  // 2. Redactor scrubs secret values in GET /api/hub-update/status (lastError) and apply spawn errors.
  const statusRes = await routes(new Request('http://x/api/hub-update/status'), { authKind: 'user', redactor });
  assert.ok(statusRes !== undefined && statusRes.status === 200);
  const statusText = await statusRes.text();
  assert.ok(!statusText.includes(secret), 'status payload must not expose secrets');
  assert.ok(statusText.includes('[REDACTED]'), 'status payload must include redacted marker');

  const applyErrRes = await routes(makeApply(), { authKind: 'user', redactor });
  assert.ok(applyErrRes !== undefined && applyErrRes.status === 500);
  const applyErrText = await applyErrRes.text();
  assert.ok(!applyErrText.includes(secret), 'apply error payload must not expose secrets');
  assert.ok(applyErrText.includes('[REDACTED]'), 'apply error payload must include redacted marker');
  await clearUpdateReady(root);
});

import { emptyCounts, makeApply } from './updater-helpers.js';
