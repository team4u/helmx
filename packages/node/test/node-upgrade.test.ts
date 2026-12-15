import assert from 'node:assert/strict';
import rawFs from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { test } from 'vitest';
import { useTempDir } from '@helmx/test-kit/node';
import { UpgradeRejectedError } from '@helmx/env-io';
import {
  checkNodeUpgrade,
  deleteCurrentRelease,
  getNodeVersion,
  performNodeUpgrade,
  readBlockedRelease,
  readCurrentRelease,
  resolveEffectiveNodeVersion,
  stageReleaseFromNpm,
  writeCurrentRelease,
  type PreparedNodeReplacement,
  type StagedNodeRelease,
} from '../src/daemon/upgrader.js';
import { detectNodeInstallMode } from '../src/service-entry.js';
import { resolveDaemonLaunchTarget } from '../src/launcher.js';
import { seedStagedRelease, withEnv } from './helpers/node-cli-helpers.js';

const NODE_PKG = '@helmx/node';

function makeReplacement(pid: number, opts?: { commitError?: Error; abortError?: Error }) {
  const calls: string[] = [];
  const replacement: PreparedNodeReplacement = {
    pid,
    async commit() { calls.push(`commit:${pid}`); if (opts?.commitError) throw opts.commitError; },
    async abort() { calls.push(`abort:${pid}`); if (opts?.abortError) throw opts.abortError; },
  };
  return { replacement, calls };
}

async function fakeExtractor(stagingDir: string, version: string): Promise<Record<string, string>> {
  const rel = path.join('node_modules', ...NODE_PKG.split('/'));
  const pkgDir = path.join(stagingDir, rel);
  await fs.mkdir(path.join(pkgDir, 'dist'), { recursive: true });
  await fs.writeFile(path.join(pkgDir, 'dist', 'cli.js'), '#!/usr/bin/env node\n', 'utf8');
  await fs.writeFile(path.join(pkgDir, 'package.json'), JSON.stringify({ name: NODE_PKG, version }), 'utf8');
  return { entryPath: path.join(rel, 'dist', 'cli.js') };
}

function makeRegistryFetch(latest: string) {
  const urls: string[] = [];
  const fetchFn: typeof fetch = async (input) => {
    urls.push(typeof input === 'string' ? input : String(input));
    return new Response(JSON.stringify({ version: latest }), { status: 200 });
  };
  return { fetchFn, urls };
}

test('getNodeVersion honors package.json and HELMX_VERSION_OVERRIDE; detectNodeInstallMode distinguishes source vs release', async (t) => {
  assert.match(getNodeVersion(), /^\d+\.\d+\.\d+/);
  withEnv({ HELMX_VERSION_OVERRIDE: '9.9.9-dev' }, () => assert.equal(getNodeVersion(), '9.9.9-dev'));

  const dir = useTempDir(t, 'helmx-node-mode-');
  const writePkg = async (rel: string, pkg: Record<string, unknown>, files: string[]) => {
    const base = path.join(dir, rel);
    await fs.mkdir(base, { recursive: true });
    await fs.writeFile(path.join(base, 'package.json'), JSON.stringify(pkg), 'utf8');
    for (const f of files) {
      await fs.mkdir(path.dirname(path.join(base, f)), { recursive: true });
      await fs.writeFile(path.join(base, f), f.endsWith('.ts') ? 'export {};\n' : '#!/usr/bin/env node\n', 'utf8');
    }
    return base;
  };

  const tsPkg = await writePkg('ts-src-pkg', { name: NODE_PKG, version: '99.9.9' }, ['src/cli.ts']);
  assert.equal(detectNodeInstallMode(path.join(tsPkg, 'src/cli.ts')), 'source');

  const wsPkg = await writePkg('workspace-pkg', { name: NODE_PKG, private: true, version: '99.9.9', dependencies: { '@helmx/protocol': 'workspace:*' } }, ['src/cli.ts', 'dist/cli.js']);
  assert.equal(detectNodeInstallMode(path.join(wsPkg, 'dist/cli.js')), 'source');
  if (process.platform !== 'win32') {
    const linkBin = path.join(dir, 'helmx-node-link.js');
    await fs.symlink(path.join(wsPkg, 'dist/cli.js'), linkBin);
    assert.equal(detectNodeInstallMode(linkBin), 'source');
  }

  const relPkg = await writePkg('releases/0.0.1/node_modules/@helmx/node', { name: NODE_PKG, version: '0.0.1', bin: { 'helmx-node': './dist/cli.js' }, dependencies: { birpc: '2.9.0', ws: '8.18.0' } }, ['dist/cli.js']);
  assert.equal(detectNodeInstallMode(path.join(relPkg, 'dist/cli.js')), 'release');
  assert.equal(detectNodeInstallMode(), 'source');
});

test('resolveEffectiveNodeVersion and resolveDaemonLaunchTarget: release uses current.json; source ignores it', async (t) => {
  const dir = useTempDir(t, 'helmx-node-launch-');
  const selfEntry = path.join(dir, 'src', 'cli.ts');
  const stagedEntry = path.join(dir, 'releases', '3.2.1', 'dist', 'cli.js');
  await fs.mkdir(path.dirname(stagedEntry), { recursive: true });
  await fs.writeFile(stagedEntry, '#!/usr/bin/env node\n', 'utf8');

  assert.equal(await resolveEffectiveNodeVersion(dir, 'release'), getNodeVersion());
  assert.equal(await resolveEffectiveNodeVersion(dir, 'source'), getNodeVersion());
  assert.deepEqual(await resolveDaemonLaunchTarget(dir, selfEntry, 'release'), { entryPath: selfEntry });
  assert.deepEqual(await resolveDaemonLaunchTarget(dir, selfEntry, 'source'), { entryPath: selfEntry });

  await writeCurrentRelease(dir, { version: '3.2.1', updatedAt: new Date().toISOString(), entries: { entryPath: stagedEntry } });
  assert.equal(await resolveEffectiveNodeVersion(dir, 'release'), '3.2.1');
  assert.equal(await resolveEffectiveNodeVersion(dir, 'source'), getNodeVersion());
  assert.equal(await resolveEffectiveNodeVersion(dir), getNodeVersion());
  assert.deepEqual(await resolveDaemonLaunchTarget(dir, selfEntry, 'release'), { entryPath: stagedEntry });
  assert.deepEqual(await resolveDaemonLaunchTarget(dir, selfEntry, 'source'), { entryPath: selfEntry });

  await fs.rm(stagedEntry);
  await assert.rejects(() => resolveDaemonLaunchTarget(dir, selfEntry, 'release'), /missing entry/);
  assert.deepEqual(await resolveDaemonLaunchTarget(dir, selfEntry, 'source'), { entryPath: selfEntry });

  await fs.writeFile(path.join(dir, 'current.json'), '{ corrupt', 'utf8');
  assert.equal(await resolveEffectiveNodeVersion(dir, 'source'), getNodeVersion());
});

test('canonical current.json: ENOENT->null, 0600 round-trip, idempotent delete, and strict corruption errors', async (t) => {
  const dir = useTempDir(t, 'helmx-node-current-');
  assert.equal(await readCurrentRelease(dir), null);
  await writeCurrentRelease(dir, { version: '1.0.0', updatedAt: '2026-01-01T00:00:00.000Z', entries: { entryPath: '/a/dist/cli.js' } });
  const cur = await readCurrentRelease(dir);
  assert.deepEqual([cur?.version, cur?.entries['entryPath']], ['1.0.0', '/a/dist/cli.js']);
  if (process.platform !== 'win32') assert.equal(rawFs.statSync(path.join(dir, 'current.json')).mode & 0o777, 0o600);
  await deleteCurrentRelease(dir);
  assert.equal(await readCurrentRelease(dir), null);
  await deleteCurrentRelease(dir);

  for (const [content, pat] of [['{ not json', /corrupt/], [JSON.stringify({ version: '1.0.0' }), /updatedAt/]] as const) {
    await fs.writeFile(path.join(dir, 'current.json'), content, 'utf8');
    await assert.rejects(() => readCurrentRelease(dir), pat);
  }
  await assert.rejects(() => writeCurrentRelease(dir, { version: '', updatedAt: 't', entries: { entryPath: 'x' } }), /version/);
});

test('checkNodeUpgrade and HELMX_NPM_PACKAGE: registry query, mode version resolution, and custom package staging', async (t) => {
  const dir = useTempDir(t, 'helmx-node-check-');
  const { fetchFn, urls } = makeRegistryFetch('1.2.0');
  const r1 = await checkNodeUpgrade(dir, { currentVersion: '1.0.0', fetchFn });
  assert.deepEqual([r1.latestVersion, r1.updateAvailable], ['1.2.0', true]);
  assert.match(urls[0]!, /@helmx%2Fnode\/latest|@helmx\/node\/latest/);

  const dir2 = useTempDir(t, 'helmx-node-check2-');
  const r2 = await checkNodeUpgrade(dir2, { fetchFn: makeRegistryFetch('0.0.1').fetchFn });
  assert.deepEqual([r2.currentVersion, r2.updateAvailable], [getNodeVersion(), false]);

  await writeCurrentRelease(dir2, { version: '8.8.8', updatedAt: new Date().toISOString(), entries: { entryPath: '/stale/dist/cli.js' } });
  const rSrc = await checkNodeUpgrade(dir2, { installMode: 'source', fetchFn: makeRegistryFetch('9.0.0').fetchFn });
  assert.deepEqual([rSrc.currentVersion, rSrc.updateAvailable], [getNodeVersion(), true]);
  assert.equal((await checkNodeUpgrade(dir2, { installMode: 'release', fetchFn: makeRegistryFetch('9.0.0').fetchFn })).currentVersion, '8.8.8');

  const dirCustom = useTempDir(t, 'helmx-node-custompkg-');
  await withEnv({ HELMX_NPM_PACKAGE: '@custom/node' }, async () => {
    const custom = makeRegistryFetch('2.0.0');
    assert.equal((await checkNodeUpgrade(dirCustom, { currentVersion: '1.0.0', fetchFn: custom.fetchFn })).latestVersion, '2.0.0');
    assert.match(custom.urls[0]!, /@custom%2Fnode\/latest|@custom\/node\/latest/);
    await seedStagedRelease(dirCustom, '2.0.0', { pkgName: '@custom/node', origin: 'npm', candidateName: '11111111-2222-3333-4444-555555555555' });
    const staged = await stageReleaseFromNpm(dirCustom, '2.0.0', { fetchFn: async () => { throw new Error('network forbidden'); } });
    assert.ok(staged.entries['entryPath']!.endsWith(path.join('node_modules', '@custom', 'node', 'dist', 'cli.js')));
  });
});

test('performNodeUpgrade: success delegates hooks, commit failure rolls back verbatim, error class identity', async (t) => {
  const dir = useTempDir(t, 'helmx-node-upg-');
  const draining: boolean[] = [], shutdownPids: number[] = [];
  const { replacement, calls } = makeReplacement(4242);
  const contexts: Array<{ attemptId: string; previousVersion: string; targetVersion: string }> = [];
  const releases: StagedNodeRelease[] = [];

  const result = await performNodeUpgrade(dir, {
    targetVersion: '1.2.3', currentVersion: '1.0.0', stageExtractor: fakeExtractor,
    prepareReplacement: async (rel, ctx) => { releases.push(rel); contexts.push(ctx); return replacement; },
    setDraining: (v) => draining.push(v), getActiveExecCount: () => 0, onScheduleShutdown: (pid) => shutdownPids.push(pid),
  });
  assert.deepEqual(result, { ok: true, previousVersion: '1.0.0', targetVersion: '1.2.3', upgraded: true, pid: 4242 });
  assert.deepEqual(calls, ['commit:4242']);
  const stagedEntry = releases[0]?.entries['entryPath'];
  assert.ok(stagedEntry && (await fs.access(stagedEntry).then(() => true, () => false)));
  assert.ok(contexts[0]?.attemptId && contexts[0].previousVersion === '1.0.0' && contexts[0].targetVersion === '1.2.3');
  assert.deepEqual([shutdownPids, draining], [[4242], [true]]);
  const cur = await readCurrentRelease(dir);
  assert.deepEqual([cur?.version, cur?.entries['entryPath'], await readBlockedRelease(dir)], ['1.2.3', stagedEntry, null]);

  const dirFail = useTempDir(t, 'helmx-node-upg-fail-');
  const original = { version: '1.0.0', updatedAt: '2026-01-01T00:00:00.000Z', entries: { entryPath: '/old/dist/cli.js' } };
  await writeCurrentRelease(dirFail, original);
  const failDrain: boolean[] = [];
  const failRep = makeReplacement(321, { commitError: new Error('activate handshake timeout') });
  await assert.rejects(
    () => performNodeUpgrade(dirFail, {
      targetVersion: '1.4.0', currentVersion: '1.0.0', stageExtractor: fakeExtractor,
      prepareReplacement: async () => failRep.replacement,
      setDraining: (v) => failDrain.push(v), getActiveExecCount: () => 0, onScheduleShutdown: () => {},
    }),
    /rolled back[\s\S]*activate handshake timeout/,
  );
  assert.deepEqual(failRep.calls, ['commit:321', 'abort:321']);
  assert.deepEqual(await readCurrentRelease(dirFail), original);
  assert.equal((await readBlockedRelease(dirFail))?.version, '1.4.0');
  assert.deepEqual(failDrain, [true, false]);

  await assert.rejects(
    () => performNodeUpgrade(dirFail, { targetVersion: '0.9.0', currentVersion: '1.0.0', stageExtractor: fakeExtractor, prepareReplacement: async () => makeReplacement(1).replacement }),
    UpgradeRejectedError,
  );
  await assert.rejects(() => stageReleaseFromNpm(dirFail, 'not-semver', { stageExtractor: fakeExtractor }), UpgradeRejectedError);
});
