import { describe, it, test, type TestContext } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import rawFs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { createHash } from 'node:crypto';
import * as tar from 'tar';
import { deferred, sleep as delay, withTimeout } from '@helmx/test-kit';
import { useTempDir } from '@helmx/test-kit/node';
import {
  atomicWriteJson, controlEndpoint, createControlServer, HUB_CONTROL_PRODUCT,
  UpgradeRejectedError, UpgradeCooldownError, UpgradeCommitUnconfirmedError,
  compareSemver, normalizeTargetVersion, filterRpcRegistryUrl, checkForUpdate,
  performUpdate, stageRelease, runNpm, ensureNodeExecDirInPath, resolveNpmCommand,
  runControlledProcess, fetchLatestVersion, downloadVerifiedTarball,
  readCurrentRelease, writeCurrentRelease, deleteCurrentRelease,
  readBlockedRelease, writeBlockedRelease, clearBlockedRelease, withUpdateLock,
  isBlockedVersionActive, remainingBlockedCooldownMs, resolveBlockedCooldownMs,
  assertDistTag, assertListenUrlMatches, assertHubSwitch, HUB_DATA_FORMATS,
  hubControlRecordPath, hubPidPath, readHubPidRecord, stopHubViaControlChannel,
  waitForHubListenLine, hubLogPath, writeHubPidRecord,
  type CurrentReleaseRecord, type ReleaseLayout, type StagedRelease,
  type PreparedReplacement, type UpdateSpec,
} from '../../src/index.js';
import { assertInstallIsolation, readUpdateReady, resolveInsideRelease, stageHubRelease, updateReadyPath, writeUpdateReady } from '../../src/hub-payload.js';
import { isPathInside, resolveRelativeInside } from '../../src/path-containment.js';
import { assertPosixMode, errnoError, isPosix, killPidBestEffort, pathExists, stubFspMethod } from '../helpers/fs-fixtures.js';

const NODE_PACKAGE = '@helmx/node', CLI_PACKAGE = '@helmx/cli';
const NODE_ENTRY_REL = path.join('node_modules', '@helmx', 'node', 'dist', 'cli.js');
const NODE_LAYOUT: ReleaseLayout = {
  packages: [{ name: NODE_PACKAGE, requiredFiles: ['dist/cli.js'] }, { name: CLI_PACKAGE, requiredFiles: ['dist/index.js'], requiredBins: ['helmx'] }],
  resolveEntries: () => ({ entryPath: NODE_ENTRY_REL, cliBinDir: 'node_modules/.bin' }),
};
const NODE_SPEC: UpdateSpec = { packageName: NODE_PACKAGE, layout: NODE_LAYOUT };
const offlineFetch: typeof fetch = async () => { throw new Error('network must not be touched by this code path'); };
const sha512Sri = (data: string | Buffer) => `sha512-${createHash('sha512').update(data).digest('base64')}`;
const jsonResp = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const seedCurrent = (dir: string, version = '1.0.0', entries: Record<string, string> = { entryPath: '/old/dist/cli.js' }) =>
  writeCurrentRelease(dir, { version, updatedAt: '2026-01-01T00:00:00.000Z', entries });

async function fakeExtractor(stagingDir: string, version: string): Promise<Record<string, string>> {
  const pkgDir = path.join(stagingDir, 'node_modules', '@helmx', 'node');
  await Promise.all([fs.mkdir(path.join(pkgDir, 'dist'), { recursive: true }), fs.mkdir(path.join(stagingDir, 'node_modules', '.bin'), { recursive: true })]);
  await Promise.all([
    fs.writeFile(path.join(pkgDir, 'dist', 'cli.js'), '#!/usr/bin/env node\n', 'utf8'),
    fs.writeFile(path.join(pkgDir, 'package.json'), JSON.stringify({ name: NODE_PACKAGE, version }), 'utf8'),
  ]);
  return { entryPath: NODE_ENTRY_REL, cliBinDir: 'node_modules/.bin' };
}

function makeCountingExtractor() {
  const state = { runs: 0 };
  const extractor: typeof fakeExtractor = async (s, v) => { state.runs += 1; return fakeExtractor(s, v); };
  return { extractor, state };
}

function makeReplacement(pid: number, opts?: { commitError?: Error; abortError?: Error }) {
  const calls: string[] = [];
  const replacement: PreparedReplacement = {
    pid,
    async commit() { calls.push(`commit:${pid}`); if (opts?.commitError) throw opts.commitError; },
    async abort() { calls.push(`abort:${pid}`); if (opts?.abortError) throw opts.abortError; },
  };
  return { replacement, calls };
}

function makeRegistryFetch(latest: string) {
  const urls: string[] = [];
  return { urls, fetchFn: (async (input) => { urls.push(String(input)); return jsonResp({ version: latest }); }) as typeof fetch };
}

function makeVerifiedRegistryFetch(opts: { version: string; body?: string; tamperTarball?: boolean }) {
  const body = opts.body ?? 'tarball-content', integrity = sha512Sri(body), urls: string[] = [];
  const fetchFn: typeof fetch = async (input) => {
    const url = String(input);
    urls.push(url);
    if (url.includes('/-/')) return new Response(opts.tamperTarball ? `${body}-tampered` : body, { status: 200 });
    const segments = url.replace(/^https?:\/\/[^/]+\//, '').split('/');
    const pkgName = segments.slice(0, -1).join('/').replace('%2F', '/'), last = segments.at(-1)!;
    return /^\d+\.\d+\.\d+/.test(last)
      ? jsonResp({ name: pkgName, version: last, dist: { integrity, tarball: `https://r/${pkgName}/-/${pkgName}-${last}.tgz` } })
      : jsonResp({ version: opts.version });
  };
  return { fetchFn, urls };
}

async function makeNpmReleaseCache(
  dir: string, version: string,
  opts?: { cliVersion?: string; omitCliEntry?: boolean; cliBin?: Record<string, string> | string | null; markerEntries?: Record<string, string> },
) {
  const versionRoot = path.join(dir, 'releases', version);
  const candidateDir = path.join(versionRoot, '11111111-2222-3333-4444-555555555555');
  const nodePkgDir = path.join(candidateDir, 'node_modules', '@helmx', 'node');
  const cliPkgDir = path.join(candidateDir, 'node_modules', '@helmx', 'cli');
  await Promise.all([path.join(nodePkgDir, 'dist'), path.join(cliPkgDir, 'dist'), path.join(candidateDir, 'node_modules', '.bin')].map((d) => fs.mkdir(d, { recursive: true })));
  await Promise.all([
    fs.writeFile(path.join(nodePkgDir, 'dist', 'cli.js'), '#!/usr/bin/env node\n', 'utf8'),
    fs.writeFile(path.join(nodePkgDir, 'package.json'), JSON.stringify({ name: NODE_PACKAGE, version }), 'utf8'),
    !opts?.omitCliEntry ? fs.writeFile(path.join(cliPkgDir, 'dist', 'index.js'), '#!/usr/bin/env node\n', 'utf8') : Promise.resolve(),
    fs.writeFile(path.join(cliPkgDir, 'package.json'), JSON.stringify({ name: CLI_PACKAGE, version: opts?.cliVersion ?? version, ...(opts?.cliBin === null ? {} : { bin: opts?.cliBin ?? { helmx: './dist/index.js' } }) }), 'utf8'),
  ]);
  const entries = opts?.markerEntries ?? { entryPath: path.join(nodePkgDir, 'dist', 'cli.js'), cliBinDir: path.join(candidateDir, 'node_modules', '.bin') };
  await fs.writeFile(path.join(versionRoot, '.complete'), JSON.stringify({ version, candidateDir, entries, completedAt: new Date().toISOString(), origin: 'npm' }), 'utf8');
  return { versionRoot, candidateDir, nodePkgDir, cliPkgDir };
}

const makeLog = (execCount = 0) => ({ draining: [] as boolean[], execCount: { value: execCount }, shutdownPids: [] as number[] });
const makeHooks = (log: ReturnType<typeof makeLog>) => ({
  setDraining: (v: boolean) => log.draining.push(v),
  getActiveExecCount: () => log.execCount.value,
  onScheduleShutdown: (pid: number) => log.shutdownPids.push(pid),
});
const runNodeUpdate = (dir: string, opts: Partial<Parameters<typeof performUpdate>[2]> & { pid?: number } = {}) => {
  const { pid = 1, ...rest } = opts;
  return performUpdate(dir, NODE_SPEC, { currentVersion: '1.0.0', stageExtractor: fakeExtractor, prepareReplacement: async () => makeReplacement(pid).replacement, ...rest });
};

async function waitForPidFile(pidFile: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const raw = await fs.readFile(pidFile, 'utf8').catch(() => '');
    if (raw.trim()) return raw;
    await delay(20);
  }
  return fs.readFile(pidFile, 'utf8').catch(() => '');
}

async function waitForPidDead(pid: number, tries = 50, intervalMs = 20): Promise<boolean> {
  for (let i = 0; i < tries; i += 1) {
    try { process.kill(pid, 0); await delay(intervalMs); } catch { return true; }
  }
  return false;
}

const registerPidFileCleanup = (t: TestContext, pidFile: string) =>
  t.onTestFinished(async () => killPidBestEffort(Number((await fs.readFile(pidFile, 'utf8').catch(() => '')).trim())));

// 1. Version parsing, state records, and registry allowlist
test('compareSemver and normalizeTargetVersion enforce strict SemVer precedence and validation', () => {
  for (const [a, b, expected] of [
    ['1.0.0', '1.0.0', 0], ['1.2.0', '1.10.0', -1], ['2.0.0', '1.99.99', 1],
    ['1.0.0', '1.0.0-beta.1', 1], ['1.0.0-alpha', '1.0.0-alpha.1', -1],
    ['1.0.0-alpha.1', '1.0.0-alpha.beta', -1], ['1.0.0-alpha.2', '1.0.0-alpha.11', -1],
    ['1.0.0-rc.1', '1.0.0-beta.9', 1], ['1.0.0+build.123', '1.0.0+build.456', 0],
    ['1.0.0+sha.a1b2c3', '1.0.0', 0], ['1.0.0-beta.1+exp.sha.5114f85', '1.0.0-beta.1', 0],
    ['1.0.1+a', '1.0.0+b', 1], ['1.0.0-rc.1+b1', '1.0.0-rc.2+b2', -1],
  ] as const) assert.equal(compareSemver(a, b), expected, `${a} vs ${b}`);
  for (const bad of ['v1.0.0', '1.0', '1.0.0.0', '01.0.0', 'not-a-version', '', '1.0.0-', '1.0.0+', '1.0.0+a_b', '1.0.0+a..b']) {
    assert.throws(() => compareSemver(bad, '1.0.0'), UpgradeRejectedError, bad);
  }
  assert.throws(() => compareSemver('1.0.0', 'not-a-version'), UpgradeRejectedError);

  for (const [raw, expected] of [
    [' 1.2.3 ', '1.2.3'], ['v2.0.1', '2.0.1'], ['V3.0.0', '3.0.0'],
    [' v1.2.3-rc.1 ', '1.2.3-rc.1'], ['1.2.3-beta.1+meta', '1.2.3-beta.1+meta'],
    ['v1.2.3+build.7', '1.2.3+build.7'], [' v1.2.3+build.7 ', '1.2.3+build.7'],
  ] as const) assert.equal(normalizeTargetVersion(raw), expected, raw);
  for (const bad of ['vv1.0.0', '', '~1.2.3', '1.2', '1.2.3+bad_build']) {
    assert.throws(() => normalizeTargetVersion(bad), UpgradeRejectedError, bad);
  }
});

test('record read/write/delete and corruption validation: atomic 0600, ENOENT=null, corrupt throws', async (t) => {
  const dir = useTempDir(t, 'helmx-update-');
  assert.deepEqual([await readCurrentRelease(dir), await readBlockedRelease(dir)], [null, null]);

  await assert.rejects(() => writeCurrentRelease(dir, { version: '', updatedAt: 't', entries: { entryPath: 'x' } }), /version/);
  await seedCurrent(dir, '1.0.0', { entryPath: '/a/dist/cli.js', cliBinDir: '/a/node_modules/.bin' });
  const current = await readCurrentRelease(dir);
  assert.deepEqual([current?.version, current?.entries['entryPath'], current?.entries['cliBinDir']], ['1.0.0', '/a/dist/cli.js', '/a/node_modules/.bin']);
  await assertPosixMode(path.join(dir, 'current.json'), 0o600);

  await writeBlockedRelease(dir, { version: '2.0.0', reason: 'canary failed', at: '2026-01-02T00:00:00.000Z' });
  assert.equal((await readBlockedRelease(dir))?.reason, 'canary failed');
  await assertPosixMode(path.join(dir, 'update-blocked.json'), 0o600);

  await deleteCurrentRelease(dir);
  await clearBlockedRelease(dir);
  assert.deepEqual([await readCurrentRelease(dir), await readBlockedRelease(dir)], [null, null]);
  await deleteCurrentRelease(dir);

  for (const [file, body, read, pattern] of [
    ['current.json', '{ not json', () => readCurrentRelease(dir), /corrupt/],
    ['current.json', JSON.stringify({ version: '1.0.0' }), () => readCurrentRelease(dir), /updatedAt/],
    ['current.json', JSON.stringify({ version: '1.0.0', updatedAt: 't', entries: {} }), () => readCurrentRelease(dir), /at least one entry/],
    ['current.json', JSON.stringify({ version: '1.0.0', updatedAt: 't', entries: { entryPath: 42 } }), () => readCurrentRelease(dir), /entries\.entryPath/],
    ['update-blocked.json', '[]', () => readBlockedRelease(dir), /corrupt/],
  ] as Array<[string, string, () => Promise<unknown>, RegExp]>) {
    await fs.writeFile(path.join(dir, file), body, 'utf8');
    await assert.rejects(read, pattern);
  }
});

test('filterRpcRegistryUrl: allows only official npm and HELMX_NPM_REGISTRY, rejecting other origins', () => {
  assert.equal(filterRpcRegistryUrl(undefined), undefined);
  assert.equal(filterRpcRegistryUrl(''), undefined);
  assert.equal(filterRpcRegistryUrl('https://registry.npmjs.org/'), 'https://registry.npmjs.org');
  assert.throws(() => filterRpcRegistryUrl('https://evil.example.com'), UpgradeRejectedError);
  const prev = process.env.HELMX_NPM_REGISTRY;
  process.env.HELMX_NPM_REGISTRY = 'https://mirror.internal.example/npm/';
  try {
    assert.equal(filterRpcRegistryUrl('https://mirror.internal.example/npm'), 'https://mirror.internal.example/npm');
    assert.throws(() => filterRpcRegistryUrl('https://registry.npmjs.org.evil.io'), UpgradeRejectedError);
  } finally {
    if (prev === undefined) delete process.env.HELMX_NPM_REGISTRY;
    else process.env.HELMX_NPM_REGISTRY = prev;
  }
});

// 2. Concurrent update-engine suites
describe('update-engine', { concurrent: true }, () => {
  test('checkForUpdate: queries latest, resolves current/fallback/blocked, and surfaces HTTP/timeout/SemVer errors', async (t) => {
    const dir = useTempDir(t, 'helmx-update-');
    await writeBlockedRelease(dir, { version: '1.5.0', reason: 'boom', at: new Date().toISOString() });
    const { fetchFn, urls } = makeRegistryFetch('1.2.0');
    const result = await checkForUpdate(dir, NODE_SPEC, { currentVersion: '1.0.0', fetchFn });
    assert.deepEqual([result.currentVersion, result.latestVersion, result.updateAvailable, result.blocked?.version], ['1.0.0', '1.2.0', true, '1.5.0']);
    assert.match(urls[0]!, /@helmx%2Fnode\/latest|@helmx\/node\/latest/);

    await seedCurrent(dir, '1.1.0', { entryPath: '/a' });
    assert.equal((await checkForUpdate(dir, NODE_SPEC, { fetchFn: makeRegistryFetch('1.2.0').fetchFn })).currentVersion, '1.1.0');

    const dir2 = useTempDir(t, 'helmx-update-');
    const withFallback = await checkForUpdate(dir2, { ...NODE_SPEC, getFallbackVersion: () => '0.0.1' }, { fetchFn: makeRegistryFetch('0.0.1').fetchFn });
    assert.deepEqual([withFallback.currentVersion, withFallback.updateAvailable], ['0.0.1', false]);
    await assert.rejects(() => checkForUpdate(dir2, NODE_SPEC, { fetchFn: makeRegistryFetch('1.0.0').fetchFn }), /no current version resolvable/);
    await assert.rejects(() => checkForUpdate(dir, NODE_SPEC, { currentVersion: '1.0.0', fetchFn: makeRegistryFetch('not-semver').fetchFn }), /invalid SemVer/);

    const fail: typeof fetch = async () => new Response('nope', { status: 404, statusText: 'Not Found' });
    await assert.rejects(() => checkForUpdate(dir, NODE_SPEC, { currentVersion: '1.0.0', fetchFn: fail }), /404/);
    const timeout_: typeof fetch = async () => { throw Object.assign(new Error('aborted'), { name: 'AbortError' }); };
    await assert.rejects(
      () => checkForUpdate(dir, NODE_SPEC, { currentVersion: '1.0.0', registryUrl: 'http://127.0.0.1:1', fetchFn: timeout_ }),
      /failed to query latest version.*request timed out/,
    );
  });

  test('fetchLatestVersion, tag threading, and downloadVerifiedTarball enforce dist-tags and SHA-512 integrity', async (t) => {
    const reg = 'https://registry.example.com';
    const latest = makeVerifiedRegistryFetch({ version: '1.0.0' });
    assert.equal(await fetchLatestVersion(reg, NODE_PACKAGE, latest.fetchFn), '1.0.0');
    assert.match(latest.urls[0]!, /@helmx\/node\/latest$/);
    const beta = makeVerifiedRegistryFetch({ version: '2.0.0-beta.1' });
    assert.equal(await fetchLatestVersion(reg, NODE_PACKAGE, beta.fetchFn, 'beta'), '2.0.0-beta.1');
    assert.match(beta.urls[0]!, /@helmx\/node\/beta$/);
    for (const bad of ['', '..', '../x', 'foo/bar', 'a b', '^1.0.0', '.hidden', '_internal', '1.2.3']) {
      await assert.rejects(() => fetchLatestVersion(reg, NODE_PACKAGE, latest.fetchFn, bad), UpgradeRejectedError);
    }
    await assert.rejects(() => fetchLatestVersion(reg, NODE_PACKAGE, latest.fetchFn, '1.2.3'), /not a dist-tag/);

    const dir = useTempDir(t, 'helmx-update-');
    const betaCheck = makeVerifiedRegistryFetch({ version: '2.0.0-beta.1' });
    const check = await checkForUpdate(dir, { ...NODE_SPEC, getFallbackVersion: () => '1.0.0' }, { fetchFn: betaCheck.fetchFn, tag: 'beta' });
    assert.deepEqual([check.latestVersion, check.updateAvailable], ['2.0.0-beta.1', true]);
    assert.match(betaCheck.urls[0]!, /@helmx\/node\/beta$/);
    const res = await runNodeUpdate(dir, { fetchFn: betaCheck.fetchFn, tag: 'beta', pid: 81 });
    assert.deepEqual([res.targetVersion, (await readCurrentRelease(dir))?.version], ['2.0.0-beta.1', '2.0.0-beta.1']);

    const dest = path.join(dir, 'pkg-1.0.0.tgz');
    await downloadVerifiedTarball(reg, NODE_PACKAGE, '1.0.0', dest, makeVerifiedRegistryFetch({ version: '1.0.0' }).fetchFn);
    assert.equal(await fs.readFile(dest, 'utf8'), 'tarball-content');
    await assert.rejects(() => downloadVerifiedTarball(reg, NODE_PACKAGE, '1.0.0', dest, makeVerifiedRegistryFetch({ version: '1.0.0', tamperTarball: true }).fetchFn), /integrity check failed/);

    const httpFail = makeVerifiedRegistryFetch({ version: '1.0.0' });
    const failing: typeof fetch = async (i) => (String(i).includes('/-/') ? new Response('gone', { status: 404, statusText: 'Not Found' }) : httpFail.fetchFn(i));
    await assert.rejects(() => downloadVerifiedTarball(reg, NODE_PACKAGE, '1.0.0', dest, failing), /failed to download .* tarball .*404/);
    const wrongName: typeof fetch = async () => jsonResp({ name: '@evil/node', version: '1.0.0', dist: { integrity: 'sha512-abc', tarball: 'https://r/t.tgz' } });
    await assert.rejects(() => downloadVerifiedTarball(reg, NODE_PACKAGE, '1.0.0', dest, wrongName), /package name mismatch/);
  });

  test.for(['complete', 'interrupted'] as const)('tarball streaming %s preserves bytes or removes partial content', async (mode, t) => {
    const file = path.join(useTempDir(t, 'registry-'), 'package.tgz');
    const chunks = [Buffer.from('first'), Buffer.alloc(0), Buffer.alloc(700_000, 255), Buffer.from('last')];
    const bytes = Buffer.concat(chunks);
    const tarball = 'https://r/download';
    const fetchFn: typeof fetch = async url => {
      if (url !== tarball) return jsonResp({ name: NODE_PACKAGE, version: '1.0.0', dist: { integrity: sha512Sri(bytes), tarball } });
      let index = 0;
      return new Response(new ReadableStream({
        pull(controller) {
          if (index < chunks.length) controller.enqueue(chunks[index++]);
          else if (mode === 'interrupted') controller.error(new Error('disconnected'));
          else controller.close();
        },
      }));
    };
    const operation = downloadVerifiedTarball('https://r', NODE_PACKAGE, '1.0.0', file, fetchFn);
    if (mode === 'complete') {
      await operation;
      assert.deepEqual(await fs.readFile(file), bytes);
      await assertPosixMode(file, 0o600);
    } else {
      await assert.rejects(operation, /failed to download .*disconnected/);
      await assert.rejects(fs.stat(file), { code: 'ENOENT' });
    }
  });

  test('stageRelease: extractor staging, .complete cache reuse, force bypass, and version-mismatch rebuild', async (t) => {
    const dir = useTempDir(t, 'helmx-update-');
    const staged = await stageRelease(dir, '1.2.3', undefined, { stageExtractor: fakeExtractor });
    assert.deepEqual([staged.version, staged.reused, await pathExists(staged.entries['entryPath']!)], ['1.2.3', false, true]);
    assert.ok(staged.releaseDir.startsWith(path.join(dir, 'releases', '1.2.3') + path.sep));
    assert.ok(staged.entries['cliBinDir']!.endsWith(path.join('node_modules', '.bin')));
    const m1 = JSON.parse(await fs.readFile(path.join(dir, 'releases', '1.2.3', '.complete'), 'utf8'));
    assert.deepEqual([m1.entries.entryPath, m1.origin], [staged.entries['entryPath'], 'extractor']);

    const staged2 = await stageRelease(dir, '1.2.3', undefined, { stageExtractor: fakeExtractor });
    assert.deepEqual([staged2.releaseDir, staged2.reused], [staged.releaseDir, true]);
    await assert.rejects(() => stageRelease(dir, 'bad-version', undefined, { stageExtractor: fakeExtractor }), UpgradeRejectedError);
    await assert.rejects(() => stageRelease(dir, '1.0.0', undefined, {}), UpgradeRejectedError);

    // force bypass preserves old candidate and updates .complete
    const first = await stageRelease(dir, '2.0.0', undefined, { stageExtractor: fakeExtractor });
    const c1 = makeCountingExtractor();
    const cached = await stageRelease(dir, '2.0.0', undefined, { stageExtractor: c1.extractor });
    assert.deepEqual([cached.releaseDir, cached.reused, c1.state.runs], [first.releaseDir, true, 0]);
    const forced = await stageRelease(dir, '2.0.0', undefined, { stageExtractor: c1.extractor, force: true });
    assert.deepEqual([c1.state.runs, forced.reused, await pathExists(first.entries['entryPath']!)], [1, false, true]);
    assert.notEqual(forced.releaseDir, first.releaseDir);
    assert.ok(forced.releaseDir.startsWith(path.join(dir, 'releases', '2.0.0') + path.sep));
    assert.equal(JSON.parse(await fs.readFile(path.join(dir, 'releases', '2.0.0', '.complete'), 'utf8')).candidateDir, forced.releaseDir);
    const again = await stageRelease(dir, '2.0.0', undefined, { stageExtractor: c1.extractor });
    assert.deepEqual([again.releaseDir, again.reused, c1.state.runs], [forced.releaseDir, true, 1]);

    // .complete version mismatch rebuilds fresh candidate while keeping old candidate intact
    const v6 = await stageRelease(dir, '6.0.0', undefined, { stageExtractor: fakeExtractor });
    const complete6 = path.join(dir, 'releases', '6.0.0', '.complete');
    await fs.writeFile(complete6, JSON.stringify({ ...JSON.parse(await fs.readFile(complete6, 'utf8')), version: '6.0.1' }), 'utf8');
    const c6 = makeCountingExtractor();
    const fresh6 = await stageRelease(dir, '6.0.0', undefined, { stageExtractor: c6.extractor });
    assert.deepEqual([fresh6.reused, c6.state.runs, await pathExists(v6.entries['entryPath']!)], [false, 1, true]);
    assert.notEqual(fresh6.releaseDir, v6.releaseDir);
    const m6 = JSON.parse(await fs.readFile(complete6, 'utf8'));
    assert.deepEqual([m6.version, m6.candidateDir], ['6.0.0', fresh6.releaseDir]);
    const cached6 = await stageRelease(dir, '6.0.0', undefined, { stageExtractor: c6.extractor });
    assert.deepEqual([cached6.releaseDir, cached6.reused, c6.state.runs], [fresh6.releaseDir, true, 1]);
  });

  test('stageRelease removes unpublished candidate if the completion marker cannot be written', async (t) => {
    const dir = useTempDir(t, 'helmx-update-unpublished-');
    const versionRoot = path.join(dir, 'releases', '1.2.3');
    await fs.mkdir(path.join(versionRoot, '.complete'), { recursive: true });
    await assert.rejects(stageRelease(dir, '1.2.3', undefined, { stageExtractor: fakeExtractor, force: true }));
    assert.deepEqual(await fs.readdir(versionRoot), ['.complete']);
  });

  test('stageRelease: rejects escaping/absolute extractor, layout, .complete, and npm metadata/integrity violations', async (t) => {
    const dir = useTempDir(t, 'helmx-update-');
    for (const [entryPath, pattern] of [[path.join('..', '..', 'escape.js'), /escapes/], ['/etc/passwd', /expected relative/]] as const) {
      await assert.rejects(() => stageRelease(dir, '1.0.0', undefined, { stageExtractor: async () => ({ entryPath, cliBinDir: 'node_modules/.bin' }) }), pattern);
    }
    assert.ok((await fs.readdir(path.join(dir, 'releases', '1.0.0'))).every((e) => e === '.complete' || !e.startsWith('.staging')));

    await makeNpmReleaseCache(dir, '4.3.0');
    const escapingLayout: ReleaseLayout = { packages: NODE_LAYOUT.packages, resolveEntries: () => ({ entryPath: path.join('..', 'outside.js'), cliBinDir: 'node_modules/.bin' }) };
    await assert.rejects(() => stageRelease(dir, '4.3.0', escapingLayout, { fetchFn: offlineFetch }), /escapes staging directory/);

    const pkgName = (url: string) => (url.includes('%2Fcli') ? CLI_PACKAGE : NODE_PACKAGE);
    const goodIntegrity = sha512Sri(Buffer.from('malicious payload'));
    for (const [fetchFn, pattern] of [
      [async () => jsonResp({ name: '@evil/node', version: '1.0.0', dist: { integrity: 'sha512-abc', tarball: 'https://r/t.tgz' } }), /package name mismatch/],
      [async (input) => { const u = String(input); return u.includes('/-/') ? new Response('tampered-content', { status: 200 }) : jsonResp({ name: pkgName(u), version: '1.0.0', dist: { integrity: goodIntegrity, tarball: `${u.split('/').slice(0, -2).join('/')}/pkg/-/pkg-1.0.0.tgz` } }); }, /integrity check failed/],
      [async (input) => jsonResp({ name: pkgName(String(input)), version: '1.0.0', dist: { tarball: 'https://r/t.tgz' } }), /integrity/],
      [async (input) => jsonResp({ name: pkgName(String(input)), version: '1.0.1', dist: { integrity: 'sha512-abc', tarball: 'https://r/t.tgz' } }), /version mismatch/],
    ] as Array<[typeof fetch, RegExp]>) {
      await assert.rejects(() => stageRelease(dir, '1.0.0', NODE_LAYOUT, { fetchFn }), pattern);
    }

    const staged3 = await stageRelease(dir, '3.0.0', undefined, { stageExtractor: fakeExtractor });
    const complete3 = path.join(dir, 'releases', '3.0.0', '.complete');
    const orig3 = JSON.parse(await fs.readFile(complete3, 'utf8'));
    for (const [mutated, pattern] of [
      [{ ...orig3, entries: { ...orig3.entries, entryPath: '/etc/passwd' } }, /entryPath lies outside immutable release dir/],
      [{ ...orig3, candidateDir: path.join(dir, 'elsewhere') }, /candidateDir lies outside immutable release dir/],
      [{ ...orig3, entries: { ...orig3.entries, entryPath: path.join(dir, 'releases', '3.0.0', 'other', 'cli.js') } }, /entryPath lies outside immutable release dir/],
    ] as const) {
      await fs.writeFile(complete3, JSON.stringify(mutated), 'utf8');
      await assert.rejects(() => stageRelease(dir, '3.0.0', undefined, { stageExtractor: fakeExtractor }), pattern);
    }
    await fs.writeFile(complete3, JSON.stringify(orig3), 'utf8');
    await fs.rm(staged3.entries['entryPath']!);
    await assert.rejects(() => stageRelease(dir, '3.0.0', undefined, { stageExtractor: fakeExtractor }), /missing entry file/);
    assert.equal(await pathExists(path.dirname(staged3.entries['entryPath']!)), true);
  });

  test('stageRelease: npm-origin cache reuse revalidates installed packages offline and rejects layout disagreement', async (t) => {
    const dir = useTempDir(t, 'helmx-update-');
    const fixture = await makeNpmReleaseCache(dir, '4.0.0');
    const staged = await stageRelease(dir, '4.0.0', NODE_LAYOUT, { fetchFn: offlineFetch });
    assert.deepEqual([staged.releaseDir, staged.reused, staged.entries['entryPath']], [fixture.candidateDir, true, path.join(fixture.nodePkgDir, 'dist', 'cli.js')]);

    const candidateDir = path.join(dir, 'releases', '4.2.0', '11111111-2222-3333-4444-555555555555');
    const decoyEntry = path.join(candidateDir, 'node_modules', '@helmx', 'other', 'dist', 'cli.js');
    await makeNpmReleaseCache(dir, '4.2.0', { markerEntries: { entryPath: decoyEntry, cliBinDir: path.join(candidateDir, 'node_modules', '.bin') } });
    await fs.mkdir(path.dirname(decoyEntry), { recursive: true });
    await fs.writeFile(decoyEntry, '#!/usr/bin/env node\n', 'utf8');
    await assert.rejects(() => stageRelease(dir, '4.2.0', NODE_LAYOUT, { fetchFn: offlineFetch }), /disagrees with layout resolution/);
  });

  it.for([
    { label: 'mismatched layout package version', version: '4.0.0', opts: { cliVersion: '3.9.9' }, stageOpts: { stageExtractor: fakeExtractor }, match: /installed package name\/version mismatch.*@helmx\/cli/ },
    { label: 'missing requiredFiles', version: '4.1.0', opts: { omitCliEntry: true }, stageOpts: { fetchFn: offlineFetch }, match: /required file dist\/index\.js/ },
    { label: 'missing bin declaration', version: '4.1.0', opts: { cliBin: null }, stageOpts: { fetchFn: offlineFetch }, match: /missing bin declaration for "helmx"/ },
    { label: 'missing bin target file', version: '4.1.0', opts: { cliBin: { helmx: './dist/missing.js' } }, stageOpts: { fetchFn: offlineFetch }, match: /bin target file missing/ },
  ] as const)('stageRelease: npm cache revalidation rejects $label', async ({ version, opts, stageOpts, match }, t) => {
    const dir = useTempDir(t, 'helmx-update-');
    await makeNpmReleaseCache(dir, version, opts);
    await assert.rejects(() => stageRelease(dir, version, NODE_LAYOUT, stageOpts), match);
  });

  test('stageRelease (npm path): downloads verified tarballs, runs npm install, resolves relative entries, and reuses .complete cache', async (t) => {
    const [dir, pkgSrcRoot] = [useTempDir(t, 'helmx-update-'), useTempDir(t, 'helmx-pkg-src-')];
    const targetVersion = '3.4.5';
    const tarballs = new Map<string, { bytes: Buffer; integrity: string }>();

    const packTarball = async (pkgName: string, files: Record<string, string>) => {
      const safeDir = path.join(pkgSrcRoot, pkgName.replace('/', '+'));
      for (const [rel, content] of Object.entries(files)) {
        const dest = path.join(safeDir, 'package', rel);
        await fs.mkdir(path.dirname(dest), { recursive: true });
        await fs.writeFile(dest, content, 'utf8');
      }
      const tgzPath = path.join(safeDir, 'pkg.tgz');
      await tar.create({ gzip: true, file: tgzPath, cwd: safeDir }, ['package']);
      const bytes = await fs.readFile(tgzPath);
      tarballs.set(pkgName, { bytes, integrity: sha512Sri(bytes) });
    };
    await packTarball(NODE_PACKAGE, { 'package.json': JSON.stringify({ name: NODE_PACKAGE, version: targetVersion }, null, 2), 'dist/cli.js': '#!/usr/bin/env node\nconsole.log("node");\n' });
    await packTarball(CLI_PACKAGE, { 'package.json': JSON.stringify({ name: CLI_PACKAGE, version: targetVersion, bin: { helmx: './dist/index.js' } }, null, 2), 'dist/index.js': '#!/usr/bin/env node\nconsole.log("cli");\n' });

    const registryUrl = 'https://registry.example.test';
    const fetchFn: typeof fetch = async (input) => {
      const url = String(input);
      for (const pkgName of [NODE_PACKAGE, CLI_PACKAGE]) {
        const short = pkgName.split('/').pop();
        if (url === `${registryUrl}/${pkgName}/${targetVersion}`) return jsonResp({ name: pkgName, version: targetVersion, dist: { integrity: tarballs.get(pkgName)!.integrity, tarball: `${registryUrl}/${pkgName}/-/${short}-${targetVersion}.tgz` } });
        if (url === `${registryUrl}/${pkgName}/-/${short}-${targetVersion}.tgz`) return new Response(new Uint8Array(tarballs.get(pkgName)!.bytes), { status: 200 });
      }
      return new Response('not found', { status: 404, statusText: 'Not Found' });
    };

    const staged = await stageRelease(dir, targetVersion, NODE_LAYOUT, { registryUrl, fetchFn, npmInstallArgs: ['--offline'] });
    const expectedEntry = path.join(staged.releaseDir, NODE_ENTRY_REL);
    const expectedBinDir = path.join(staged.releaseDir, 'node_modules', '.bin');
    assert.deepEqual([staged.version, staged.reused, staged.entries['entryPath'], staged.entries['cliBinDir'], await pathExists(expectedEntry)], [targetVersion, false, expectedEntry, expectedBinDir, true]);
    assert.ok(staged.releaseDir.startsWith(path.join(dir, 'releases', targetVersion) + path.sep));
    const marker = JSON.parse(await fs.readFile(path.join(dir, 'releases', targetVersion, '.complete'), 'utf8'));
    assert.deepEqual([marker.origin, marker.entries.entryPath], ['npm', expectedEntry]);

    const cached = await stageRelease(dir, targetVersion, NODE_LAYOUT, { fetchFn: offlineFetch });
    assert.deepEqual([cached.releaseDir, cached.reused, cached.entries], [staged.releaseDir, true, staged.entries]);
  });

  // 3. performUpdate transaction semantics
  test('performUpdate: success, normalization, default latest, same-version no-op, force reinstall, downgrade, and cooldown rules', async (t) => {
    const dir = useTempDir(t, 'helmx-update-');
    await assert.rejects(() => performUpdate(dir, NODE_SPEC, {}), /prepareReplacement/);

    // Full success path: prepare -> commit -> onScheduleShutdown, updates current, clears blocked
    await writeBlockedRelease(dir, { version: '2.0.0', reason: 'old failed', at: new Date().toISOString() });
    const log = makeLog();
    const { replacement, calls } = makeReplacement(4242);
    const contexts: Array<{ attemptId: string; previousVersion: string; targetVersion: string }> = [];
    const releases: StagedRelease[] = [];
    const okRes = await runNodeUpdate(dir, {
      targetVersion: '1.2.3',
      prepareReplacement: async (r, c) => { releases.push(r); contexts.push(c); return replacement; },
      ...makeHooks(log),
    });
    assert.deepEqual(okRes, { ok: true, previousVersion: '1.0.0', targetVersion: '1.2.3', upgraded: true, pid: 4242 });
    assert.deepEqual([calls, log.shutdownPids, log.draining], [['commit:4242'], [4242], [true]]);
    assert.ok(contexts[0]?.attemptId && contexts[0].previousVersion === '1.0.0' && contexts[0].targetVersion === '1.2.3' && releases[0]?.version === '1.2.3');
    const cur = await readCurrentRelease(dir);
    assert.deepEqual([cur?.version, cur?.entries, await readBlockedRelease(dir)], ['1.2.3', releases[0]?.entries, null]);

    // Normalize targetVersion & default latest
    const normRes = await runNodeUpdate(useTempDir(t, 'helmx-update-'), { targetVersion: ' v2.0.1 ', pid: 100 });
    assert.deepEqual([normRes.targetVersion, normRes.upgraded], ['2.0.1', true]);
    const latestRes = await runNodeUpdate(useTempDir(t, 'helmx-update-'), { fetchFn: makeRegistryFetch('1.9.0').fetchFn, pid: 77 });
    assert.deepEqual([latestRes.targetVersion, latestRes.upgraded], ['1.9.0', true]);

    // Same-version no-op vs forced reinstall
    const dirSame = useTempDir(t, 'helmx-update-');
    const first = await stageRelease(dirSame, '1.0.0', undefined, { stageExtractor: fakeExtractor });
    const sameLog = makeLog();
    const cSame = makeCountingExtractor();
    const noop = await runNodeUpdate(dirSame, { targetVersion: '1.0.0', stageExtractor: cSame.extractor, ...makeHooks(sameLog) });
    assert.deepEqual(noop, { ok: true, previousVersion: '1.0.0', targetVersion: '1.0.0', upgraded: false });
    assert.deepEqual([cSame.state.runs, sameLog.draining.length], [0, 0]);
    const forced = await runNodeUpdate(dirSame, { targetVersion: '1.0.0', force: true, stageExtractor: cSame.extractor, pid: 66 });
    assert.deepEqual([forced.upgraded, cSame.state.runs], [true, 1]);
    assert.notEqual((await readCurrentRelease(dirSame))?.entries['entryPath'], first.entries['entryPath']);

    // Downgrade & cooldown checks
    const dirGuard = useTempDir(t, 'helmx-update-');
    await assert.rejects(() => runNodeUpdate(dirGuard, { targetVersion: '0.9.0' }), UpgradeRejectedError);
    assert.equal((await runNodeUpdate(dirGuard, { targetVersion: '0.9.0', force: true, pid: 7 })).upgraded, true);
    await writeBlockedRelease(dirGuard, { version: '1.5.0', reason: 'canary crashed', at: new Date().toISOString() });
    await assert.rejects(() => runNodeUpdate(dirGuard, { targetVersion: '1.5.0' }), /cooldown/);
    assert.equal((await runNodeUpdate(dirGuard, { targetVersion: '1.5.0', force: true, pid: 8 })).upgraded, true);
    const dirExpired = useTempDir(t, 'helmx-update-');
    await writeBlockedRelease(dirExpired, { version: '1.5.0', reason: 'old failure', at: new Date(Date.now() - 31 * 60 * 1000).toISOString() });
    assert.equal((await runNodeUpdate(dirExpired, { targetVersion: '1.5.0', pid: 9 })).upgraded, true);
  });

  test('performUpdate: drain gate wait/timeout/callback-throw and cross-process lock exclusion', async (t) => {
    const log1 = makeLog(2);
    setTimeout(() => { log1.execCount.value = 0; }, 100).unref();
    const drained = await runNodeUpdate(useTempDir(t, 'helmx-update-'), { targetVersion: '1.1.0', drainTimeoutMs: 10_000, pid: 55, ...makeHooks(log1) });
    assert.deepEqual([drained.upgraded, log1.draining[0], log1.shutdownPids.length], [true, true, 1]);

    const dir2 = useTempDir(t, 'helmx-update-');
    await seedCurrent(dir2);
    const log2 = makeLog(3);
    let prepared = 0;
    await assert.rejects(() => performUpdate(dir2, NODE_SPEC, { targetVersion: '1.1.0', drainTimeoutMs: 150, stageExtractor: fakeExtractor, prepareReplacement: async () => { prepared += 1; return makeReplacement(1).replacement; }, ...makeHooks(log2) }), /timed out draining/);
    assert.deepEqual([prepared, log2.draining, log2.shutdownPids, (await readCurrentRelease(dir2))?.version], [0, [true, false], [], '1.0.0']);

    const log3 = makeLog();
    await assert.rejects(() => runNodeUpdate(useTempDir(t, 'helmx-update-'), { targetVersion: '1.6.0', ...makeHooks(log3), getActiveExecCount: () => { throw new Error('counter crash'); } }), /counter crash/);
    assert.deepEqual(log3.draining, [true, false]);

    const dirLock = useTempDir(t, 'helmx-update-');
    const gate = deferred<void>();
    const preparing = deferred<void>();
    let entered = 0;
    const first = runNodeUpdate(dirLock, { targetVersion: '1.2.0', prepareReplacement: async () => {
      entered++;
      preparing.resolve();
      await gate.promise;
      return makeReplacement(11).replacement;
    } });
    await withTimeout(preparing.promise, 5_000, 'replacement did not enter preparation');
    assert.equal(entered, 1);
    await assert.rejects(() => runNodeUpdate(dirLock, { targetVersion: '1.3.0' }), /upgrade already in progress/);
    gate.resolve();
    assert.equal((await first).upgraded, true);
    assert.equal((await runNodeUpdate(dirLock, { targetVersion: '1.3.0', currentVersion: '1.2.0', pid: 12 })).upgraded, true);
  });

  test('performUpdate: rollback on commit/prepare/pre-commit-clearBlocked errors, combined error reporting, and corrupt current.json guard', async (t) => {
    const dir1 = useTempDir(t, 'helmx-update-');
    const orig = { version: '1.0.0', updatedAt: '2026-01-01T00:00:00.000Z', entries: { entryPath: '/old/dist/cli.js', cliBinDir: '/old/node_modules/.bin' } };
    await writeCurrentRelease(dir1, orig);
    const log1 = makeLog();
    const r1 = makeReplacement(321, { commitError: new Error('activate handshake timeout') });
    await assert.rejects(() => runNodeUpdate(dir1, { targetVersion: '1.4.0', prepareReplacement: async () => r1.replacement, ...makeHooks(log1) }), /rolled back[\s\S]*activate handshake timeout/);
    assert.deepEqual([r1.calls, log1.draining, log1.shutdownPids], [['commit:321', 'abort:321'], [true, false], []]);
    assert.deepEqual(await readCurrentRelease(dir1), orig);
    const b1 = await readBlockedRelease(dir1);
    assert.ok(b1?.version === '1.4.0' && /activate handshake timeout/.test(b1.reason));
    await assert.rejects(() => runNodeUpdate(dir1, { targetVersion: '1.4.0' }), /cooldown/);

    const dir2 = useTempDir(t, 'helmx-update-');
    await seedCurrent(dir2);
    const log2 = makeLog();
    await assert.rejects(() => runNodeUpdate(dir2, { targetVersion: '2.0.0', prepareReplacement: async () => { throw new Error('replacement daemon register failed'); }, ...makeHooks(log2) }), /replacement daemon register failed/);
    assert.deepEqual([(await readCurrentRelease(dir2))?.version, (await readBlockedRelease(dir2))?.version, log2.draining], ['1.0.0', '2.0.0', [true, false]]);

    const dir3 = useTempDir(t, 'helmx-update-');
    await seedCurrent(dir3);
    const log3 = makeLog();
    const r3 = makeReplacement(888);
    await assert.rejects(
      () => runNodeUpdate(dir3, { targetVersion: '1.6.0', prepareReplacement: async () => { await fs.mkdir(path.join(dir3, 'update-blocked.json'), { recursive: true }); return r3.replacement; }, ...makeHooks(log3) }),
      (e: unknown) => { const m = e instanceof Error ? e.message : String(e); assert.match(m, /commit failed/); assert.match(m, /update-blocked\.json/); return true; },
    );
    assert.deepEqual([r3.calls, (await readCurrentRelease(dir3))?.version, log3.draining, log3.shutdownPids], [['abort:888'], '1.0.0', [true, false], []]);

    const [dirClean, logClean, rClean] = [useTempDir(t, 'helmx-update-'), makeLog(), makeReplacement(889)];
    const cleanRes = await runNodeUpdate(dirClean, { targetVersion: '1.6.0', prepareReplacement: async () => rClean.replacement, ...makeHooks(logClean) });
    assert.deepEqual([cleanRes.upgraded, cleanRes.pid, rClean.calls, logClean.shutdownPids, await readBlockedRelease(dirClean)], [true, 889, ['commit:889'], [889], null]);

    const [dir4, log4] = [useTempDir(t, 'helmx-update-'), makeLog()];
    await assert.rejects(
      () => runNodeUpdate(dir4, { targetVersion: '1.6.0', prepareReplacement: async () => { await fs.mkdir(path.join(dir4, 'update-blocked.json'), { recursive: true }); throw new Error('replacement daemon register failed'); }, ...makeHooks(log4) }),
      (e: unknown) => { const m = e instanceof Error ? e.message : String(e); assert.match(m, /replacement daemon register failed/); assert.match(m, /write blocked record failed/); return true; },
    );
    assert.deepEqual(log4.draining, [true, false]);

    const [dir5, log5] = [useTempDir(t, 'helmx-update-'), makeLog()];
    await fs.writeFile(path.join(dir5, 'current.json'), '{corrupted', 'utf8');
    await assert.rejects(() => performUpdate(dir5, NODE_SPEC, { targetVersion: '1.6.0', stageExtractor: fakeExtractor, prepareReplacement: async () => makeReplacement(1).replacement, ...makeHooks(log5) }), /current\.json is corrupt/);
    assert.equal(log5.draining.length, 0);
  });

  it.for([
    { label: 'UpgradeCommitUnconfirmedError skips abort/rollback/blocked and leaves current and drain gate active', pid: 990, unconfirmed: true, expectedCalls: ['commit:990'], expectedCurrent: '2.5.0', expectedBlocked: null, expectedDraining: [true], expectedShutdown: [990] },
    { label: 'ordinary commit error still performs full rollback', pid: 991, unconfirmed: false, expectedCalls: ['commit:991', 'abort:991'], expectedCurrent: '1.0.0', expectedBlocked: '2.5.0', expectedDraining: [true, false], expectedShutdown: [] },
  ])('performUpdate: $label', async ({ pid, unconfirmed, expectedCalls, expectedCurrent, expectedBlocked, expectedDraining, expectedShutdown }, t) => {
    const dir = useTempDir(t, 'helmx-update-');
    await seedCurrent(dir);
    const log = makeLog();
    const commitError = unconfirmed ? new UpgradeCommitUnconfirmedError('activate ACK timeout (candidate may already be committed upstream)') : new Error('activate handshake timeout');
    const { replacement, calls } = makeReplacement(pid, { commitError });
    await assert.rejects(() => runNodeUpdate(dir, { targetVersion: '2.5.0', prepareReplacement: async () => replacement, ...makeHooks(log) }), (error: unknown) => {
      const err = error as Error & { cause?: unknown };
      if (unconfirmed) {
        assert.match(err.message, /replacement was activated, but confirmation was unconfirmed/);
        assert.doesNotMatch(err.message, /rollback to 1\.0\.0|rolled back/);
        assert.equal(err.cause, commitError);
      } else {
        assert.match(err.message, /commit failed and rolled back to 1\.0\.0/);
      }
      return true;
    });
    assert.deepEqual([calls, (await readCurrentRelease(dir))?.version, (await readBlockedRelease(dir))?.version ?? null, log.draining, log.shutdownPids], [expectedCalls, expectedCurrent, expectedBlocked, expectedDraining, expectedShutdown]);
  });

  // 4. withUpdateLock, cooldown/dist-tag/hub-switch, containment & semver gates
  test('withUpdateLock: recovers confirmed-dead stale PID locks, rejects live locks, and preserves corrupt locks', async (t) => {
    const dir = useTempDir(t, 'helmx-update-lock-');
    const lockPath = path.join(dir, 'upgrade.lock');
    const isAlive = (pid: number) => pid === process.pid;

    await fs.writeFile(lockPath, '999999999 dead-owner-uuid\n', 'utf8');
    let ran = false;
    await withUpdateLock(dir, async () => { ran = true; }, { isAlive });
    assert.deepEqual([ran, rawFs.existsSync(lockPath)], [true, false]);

    const liveContent = `${process.pid} live-owner-uuid\n`;
    for (const content of [liveContent, '']) {
      await fs.writeFile(lockPath, content, 'utf8');
      await assert.rejects(() => withUpdateLock(dir, async () => undefined), (e: unknown) => e instanceof UpgradeRejectedError && /upgrade already in progress/.test(e.message));
      assert.equal(await fs.readFile(lockPath, 'utf8'), content);
      await fs.rm(lockPath, { force: true });
    }

    await fs.writeFile(lockPath, '999999999 dead-owner-uuid\n', 'utf8');
    const restoreRm = stubFspMethod(t, 'rm', (realRm) => (async (file, opts) => {
      if (String(file).startsWith(dir) && String(file).endsWith('.stale')) throw errnoError('EBUSY', 'EBUSY: stubbed unlink failure');
      await realRm(file, opts);
    }) as typeof fs.rm);
    t.onTestFinished(async () => {
      restoreRm();
      for (const name of await fs.readdir(dir).catch(() => [] as string[])) if (name.endsWith('.stale')) await fs.rm(path.join(dir, name), { force: true });
    });
    await assert.rejects(() => withUpdateLock(dir, async () => undefined, { isAlive }), {
      message: new RegExp(`^failed to create upgrade lock \\(.*upgrade\\.lock\\): EBUSY: stubbed unlink failure .*; stale lock removed but the break marker cannot be deleted \\(.*upgrade\\.lock\\.\\d+\\.[0-9a-f-]+\\.stale\\); acquirers will keep waiting for it while pid ${process.pid} is alive; remove it manually$`),
    });
    assert.equal(rawFs.existsSync(lockPath), false);
  });

  test('isBlockedVersionActive, remainingBlockedCooldownMs, resolveBlockedCooldownMs, and assertDistTag enforce shared policy boundaries', async (t) => {
    const now = new Date('2026-11-20T12:00:00Z');
    const blocked = { version: '1.2.0', at: '2026-11-20T11:50:00Z' };
    for (const [rec, ver, active, remain] of [
      [blocked, '1.2.0', true, 20 * 60_000], [blocked, '1.3.0', false, 0],
      [{ ...blocked, at: '2026-11-20T11:30:00Z' }, '1.2.0', false, 0],
      [{ ...blocked, at: 'not-a-date' }, '1.2.0', true, 30 * 60_000],
      [{ version: '1.2.0', at: '2026-11-20T14:00:00Z' }, '1.2.0', true, 30 * 60_000],
      [null, '1.2.0', false, 0],
    ] as Array<[{ version: string; at: string } | null, string, boolean, number]>) {
      assert.deepEqual([isBlockedVersionActive(rec, ver, now), remainingBlockedCooldownMs(rec, ver, now)], [active, remain]);
    }

    const cooldownDir = useTempDir(t, 'helmx-cooldown-err-');
    await writeBlockedRelease(cooldownDir, { version: '1.2.0', reason: 'canary crashed', at: new Date().toISOString() });
    await assert.rejects(
      () => runNodeUpdate(cooldownDir, { targetVersion: '1.2.0', pid: 1234 }),
      (e: unknown) => e instanceof UpgradeCooldownError && e instanceof UpgradeRejectedError && e.version === '1.2.0' && e.retryAfterMs > 0 && e.retryAfterMs <= 30 * 60_000,
    );

    assert.deepEqual([resolveBlockedCooldownMs({}), resolveBlockedCooldownMs({ HELMX_UPGRADE_BLOCK_COOLDOWN_MS: '5000' })], [30 * 60_000, 5000]);
    for (const bad of ['0', '-1']) assert.throws(() => resolveBlockedCooldownMs({ HELMX_UPGRADE_BLOCK_COOLDOWN_MS: bad }), /invalid HELMX_UPGRADE_BLOCK_COOLDOWN_MS/);
    assert.deepEqual([assertDistTag('latest'), assertDistTag('beta-1.0')], ['latest', 'beta-1.0']);
    for (const bad of ['1.2.3', '../evil']) assert.throws(() => assertDistTag(bad), UpgradeRejectedError);
  });

  test('Hub listen URL parity and switch journal guard reject partial commits and drift', async (t) => {
    for (const [url, host] of [['http://127.0.0.1:3202', '127.0.0.1'], ['http://127.0.0.1:3202', '0.0.0.0'], ['http://127.0.0.1:3202', '::'], ['http://[::1]:3202', '::1']] as const) {
      assertListenUrlMatches(url, { host, port: 3202 });
    }
    for (const [url, pattern] of [['http://10.0.0.9:3202', /launch configuration expects/], ['http://127.0.0.1:9999', /launch configuration expects/], ['ftp://127.0.0.1:3202', /not http\(s\)/], ['not-a-url', /not parseable/]] as const) {
      assert.throws(() => assertListenUrlMatches(url, { host: '127.0.0.1', port: 3202 }), pattern);
    }

    const previous: CurrentReleaseRecord = { version: '1.0.0', updatedAt: '2026-01-01T00:00:00.000Z', entries: { entryPath: '/releases/1.0.0/start.mjs' } };
    const target = { ...previous, version: '1.1.0', hubSwitchId: 'cd410657-90ab-4497-b3ea-d51c0ff99abc', entries: { entryPath: '/releases/1.1.0/start.mjs' } };
    const root = useTempDir(t, 'helmx-hub-switch-');
    const dataDir = useTempDir(t, 'helmx-hub-switch-data-');
    const journal = path.join(root, 'hub-switch.json');
    const record = { target, previous, dataDir, formats: HUB_DATA_FORMATS, generation: null };
    await assert.rejects(assertHubSwitch(root, target, dataDir), /missing hub-switch/);
    for (const phase of ['checking', 'switching']) {
      await atomicWriteJson(journal, { ...record, phase });
      for (const pointer of [previous, target]) await assert.rejects(assertHubSwitch(root, pointer, dataDir), /unresolved/);
    }
    for (const phase of ['committed', 'start_failed', 'started']) {
      await atomicWriteJson(journal, { ...record, phase });
      await assertHubSwitch(root, target, dataDir);
      await assert.rejects(assertHubSwitch(root, previous, dataDir), /unresolved/);
      await assert.rejects(assertHubSwitch(root, target, root), /directory differs/);
    }
    await atomicWriteJson(journal, { ...record, phase: 'aborted' });
    await assertHubSwitch(root, previous, dataDir);
    await assert.rejects(assertHubSwitch(root, target, dataDir), /unresolved/);
    await atomicWriteJson(journal, { ...record, phase: 'committed', generation: target.hubSwitchId });
    await assert.rejects(assertHubSwitch(root, target, dataDir), /generation differs/);
    await fs.writeFile(journal, '{broken');
    await assert.rejects(assertHubSwitch(root, target, dataDir), /hub-switch.json is corrupt/);
  });

  test('containment, install isolation, and strict-SemVer gates enforce boundary invariants', async (t) => {
    const root = path.resolve('/releases/1.0.0/uuid');
    const fsRoot = path.parse(root).root;
    for (const [b, tgt, exp] of [
      [root, root, true], [root, path.join(root, 'start.mjs'), true], [root, path.join(root, 'node_modules', 'dep', 'index.js'), true],
      [root, `${root}-other/start.mjs`, false], [root, path.resolve('/releases/1.0.0'), false],
      [fsRoot, fsRoot, true], [fsRoot, path.join(fsRoot, 'var', 'helmx'), true],
    ] as const) assert.equal(isPathInside(b, tgt), exp);

    assert.equal(resolveRelativeInside(root, 'start.mjs', 'entry'), path.join(root, 'start.mjs'));
    assert.equal(resolveRelativeInside(root, path.join('node_modules', '.bin', 'helmx'), 'bin'), path.join(root, 'node_modules', '.bin', 'helmx'));
    for (const [rel, pat] of [['', /entry is not a non-empty string/], [path.join('..', 'outside.js'), /entry escapes staging directory/], [path.join(root, 'start.mjs'), /entry is absolute, expected relative/]] as const) {
      assert.throws(() => resolveRelativeInside(root, rel, 'entry'), pat);
    }
    assert.equal(resolveInsideRelease(root, 'start.mjs', 'payload entry path'), path.join(root, 'start.mjs'));
    assert.equal(resolveInsideRelease(root, path.join(root, 'start.mjs'), 'payload entry path'), path.join(root, 'start.mjs'));
    for (const [tgt, pat] of [['', /payload entry path must be a non-empty path/], [path.join('..', 'other', 'start.mjs'), /payload entry path escapes the release directory/], ['/etc/passwd', /payload entry path escapes the release directory/]] as const) {
      assert.throws(() => resolveInsideRelease(root, tgt, 'payload entry path'), pat);
    }

    const base = useTempDir(t, 'helmx-isolation-');
    const instRoot = path.join(base, 'helmx-root');
    assert.doesNotThrow(() => assertInstallIsolation(instRoot, path.join(base, 'helmx-root-data'), {}));
    assert.doesNotThrow(() => assertInstallIsolation(instRoot, undefined, {}));
    assert.throws(() => assertInstallIsolation(instRoot, path.join(instRoot, 'data'), {}), /must not overlap/);
    assert.throws(() => assertInstallIsolation(path.join(base, 'helmx-root-data', 'releases'), base, {}), /must not overlap/);
    assert.throws(() => assertInstallIsolation(path.parse(base).root, path.join(base, 'data'), {}), /must not overlap/);

    const realData = path.join(base, 'real-data');
    await fs.mkdir(realData, { recursive: true });
    const [linkToData, danglingIntoData, loopA, loopB] = ['link-to-data', 'dangling-into-data', 'loop-a', 'loop-b'].map((n) => path.join(base, n)) as [string, string, string, string];
    await Promise.all([fs.symlink(realData, linkToData, 'junction'), fs.symlink(path.join(realData, 'not-created-yet'), danglingIntoData, 'junction'), fs.symlink(loopB, loopA, 'junction'), fs.symlink(loopA, loopB, 'junction')]);
    assert.throws(() => assertInstallIsolation(path.join(linkToData, 'install-sub'), realData, {}), /must not overlap/);
    assert.throws(() => assertInstallIsolation(path.join(danglingIntoData, 'releases'), realData, {}), /must not overlap/);
    assert.throws(() => assertInstallIsolation(path.join(loopA, 'releases'), realData, {}), /symlink/);

    const invalid = (err: unknown) => err instanceof UpgradeRejectedError && /invalid SemVer version \(version\): "1\.0"/.test(err.message);
    await assert.rejects(() => stageHubRelease({ root: '/nonexistent-root', pkgName: '@fake/hub-payload', version: '1.0', dataDir: '/nonexistent-data' }), invalid);
    const dir = useTempDir(t, 'helmx-semver-gate-');
    const pidRecord = { pid: 4242, version: '1.0.0', entryPath: '/releases/1.0.0/start.mjs', port: 3202, startedAt: '2026-01-01T00:00:00.000Z' };
    await assert.rejects(() => writeHubPidRecord(dir, { ...pidRecord, version: '1.0' }), invalid);
    await assert.rejects(() => writeUpdateReady(dir, { version: '1.0', entryPath: 'start.mjs', releaseDir: '/releases/1.0/uuid', tag: 'latest', stagedAt: '2026-01-01T00:00:00.000Z' }), invalid);
    await fs.writeFile(hubPidPath(dir), JSON.stringify({ ...pidRecord, version: 'v1.0.0' }), 'utf8');
    await assert.rejects(() => readHubPidRecord(dir), (e: Error) => /hub\.pid is corrupt/.test(e.message) && /invalid SemVer version/.test(e.message));
    await fs.writeFile(updateReadyPath(dir), JSON.stringify({ version: 'latest', entryPath: 'start.mjs', releaseDir: '/r', tag: 'latest', stagedAt: 'x' }), 'utf8');
    await assert.rejects(() => readUpdateReady(dir), /update-ready\.json is corrupt/);
    await writeHubPidRecord(dir, pidRecord);
    assert.deepEqual(await readHubPidRecord(dir), pidRecord);
  });

  // 5. Subprocess & control helpers
  test('runNpm timeout kills entire process group so descendant processes cannot keep writing to staging', async (t) => {
    if (!isPosix) return;
    const dir = useTempDir(t, 'npm-group-kill-');
    const [heartbeat, grandPidFile, runnerScript] = [path.join(dir, 'beat.txt'), path.join(dir, 'grand.pid'), path.join(dir, 'runner.cjs')];
    const grandCode = "const fs=require('node:fs');setInterval(()=>fs.appendFile(process.argv[1],'.',()=>{}),50);setInterval(()=>{},1000);";
    await fs.writeFile(runnerScript, `const fs=require('node:fs'),{spawn}=require('node:child_process');const g=spawn(process.execPath,['-e',${JSON.stringify(grandCode)},process.argv[2]],{stdio:'ignore'});fs.writeFileSync(process.argv[3],String(g.pid));setInterval(()=>{},1000);`, 'utf8');
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'npm-group-hold', private: true, scripts: { hold: `node ${runnerScript} ${JSON.stringify(heartbeat)} ${JSON.stringify(grandPidFile)}` } }), 'utf8');
    registerPidFileCleanup(t, grandPidFile);

    const npmPromise = runNpm(['run', 'hold'], dir, 1_500);
    const rawPid = await waitForPidFile(grandPidFile, 1_400);
    if (!rawPid.trim()) throw new Error('npm run did not spawn descendant process before deadline (fixture failed)');
    await assert.rejects(() => npmPromise, /timed out/);
    const grandPid = Number(rawPid.trim());
    assert.ok(Number.isInteger(grandPid) && grandPid > 0 && (await waitForPidDead(grandPid, 40, 50)));
  });

  test('resolveNpmCommand and ensureNodeExecDirInPath handle POSIX/win32 PATH, symlinks, and Path casing', () => {
    const darwinTarget = '/opt/homebrew/Cellar/node/24.12.0/libexec/lib/node_modules/npm/bin/npm-cli.js';
    const stdCliJs = '/usr/local/lib/node_modules/npm/bin/npm-cli.js';
    const cellarNode = '/opt/homebrew/Cellar/node/24.12.0/bin/node';
    const siblingHit = 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js';
    const parentHit = 'C:\\tools\\node_modules\\npm\\bin\\npm-cli.js';

    for (const [opts, expected] of [
      [{ platform: 'linux', env: { PATH: '/custom/bin:/usr/bin:/bin' }, existsSync: (p) => p === '/custom/bin/npm' }, { command: 'npm', args: [] }],
      [{ platform: 'darwin', env: { PATH: '/opt/homebrew/bin:/usr/bin:/bin' }, existsSync: (p) => p === '/opt/homebrew/bin/npm' }, { command: 'npm', args: [] }],
      [{ platform: 'darwin', execPath: '/opt/homebrew/bin/node', env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }, existsSync: (p) => p === '/opt/homebrew/bin/npm' || p === darwinTarget, realpathSync: (p) => (p === '/opt/homebrew/bin/npm' ? darwinTarget : p) }, { command: '/opt/homebrew/bin/node', args: [darwinTarget] }],
      [{ platform: 'linux', execPath: '/usr/local/bin/node', env: { PATH: '/usr/bin:/bin' }, existsSync: (p) => p === stdCliJs, realpathSync: (p) => p }, { command: '/usr/local/bin/node', args: [stdCliJs] }],
      [{ platform: 'darwin', execPath: '/opt/homebrew/bin/node', env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }, existsSync: (p) => p === '/opt/homebrew/bin/npm' || p === darwinTarget, realpathSync: (p) => (p === '/opt/homebrew/bin/node' ? cellarNode : p) }, { command: '/opt/homebrew/bin/node', args: [darwinTarget] }],
      [{ platform: 'linux', execPath: '/missing/bin/node', env: { PATH: '/usr/bin:/bin' }, existsSync: () => false, realpathSync: (p) => p }, { command: 'npm', args: [] }],
      [{ platform: 'win32', execPath: 'C:\\Program Files\\nodejs\\node.exe', existsSync: (p) => p === siblingHit }, { command: 'C:\\Program Files\\nodejs\\node.exe', args: [siblingHit] }],
      [{ platform: 'win32', execPath: 'C:\\tools\\bin\\node.exe', existsSync: (p) => p === parentHit }, { command: 'C:\\tools\\bin\\node.exe', args: [parentHit] }],
    ] as Array<[Parameters<typeof resolveNpmCommand>[0], ReturnType<typeof resolveNpmCommand>]>) {
      assert.deepEqual(resolveNpmCommand(opts), expected);
    }
    assert.throws(() => resolveNpmCommand({ platform: 'win32', execPath: 'C:\\missing\\node.exe', existsSync: () => false }), /npm-cli\.js/);

    for (const [env, opts, key, expected, forbidUpperPath] of [
      [{ PATH: '/usr/bin:/bin', FOO: 'bar' }, { platform: 'darwin', execPath: '/opt/homebrew/bin/node' }, 'PATH', '/usr/bin:/bin:/opt/homebrew/bin'],
      [{ PATH: '/usr/bin:/opt/homebrew/bin/:/bin' }, { platform: 'darwin', execPath: '/opt/homebrew/bin/node' }, 'PATH', '/usr/bin:/opt/homebrew/bin/:/bin'],
      [{}, { platform: 'linux', execPath: '/usr/local/bin/node' }, 'PATH', '/usr/local/bin'],
      [{ Path: 'C:\\Windows\\System32' }, { platform: 'win32', execPath: 'C:\\Program Files\\nodejs\\node.exe' }, 'Path', 'C:\\Windows\\System32;C:\\Program Files\\nodejs', true],
      [{ Path: 'C:\\Program Files\\nodejs\\;C:\\Windows\\System32' }, { platform: 'win32', execPath: 'c:\\program files\\nodejs\\node.exe' }, 'Path', 'C:\\Program Files\\nodejs\\;C:\\Windows\\System32'],
    ] as Array<[Record<string, string>, { platform: NodeJS.Platform; execPath: string }, string, string, boolean?]>) {
      const out = ensureNodeExecDirInPath(env, opts);
      assert.equal(out[key], expected);
      if (env['FOO']) assert.equal(out['FOO'], env['FOO']);
      if (forbidUpperPath) assert.equal(Object.hasOwn(out, 'PATH'), false);
    }
  });

  test('runControlledProcess: enforces per-stream tail-retaining output cap and kills full process tree on timeout', async (t) => {
    const dir = useTempDir(t, 'controlled-proc-');
    const noisy = await runControlledProcess(process.execPath, ['-e', "process.stdout.write('A'.repeat(2000)+'TAIL_OUT');process.stderr.write('B'.repeat(2000)+'TAIL_ERR');"], { cwd: dir, timeoutMs: 10_000, maxOutputChars: 32 });
    assert.deepEqual([noisy.code, noisy.timedOut, noisy.stdoutTruncated, noisy.stderrTruncated, noisy.stdout.length, noisy.stderr.length], [0, false, true, true, 32, 32]);
    assert.ok(noisy.stdout.endsWith('TAIL_OUT') && noisy.stderr.endsWith('TAIL_ERR'));

    if (isPosix) {
      const [grandPidFile, runner] = [path.join(dir, 'grand.pid'), path.join(dir, 'spawn-grand.cjs')];
      await fs.writeFile(runner, "const fs=require('node:fs'),{spawn}=require('node:child_process');const g=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:['ignore','inherit','inherit']});fs.writeFileSync(process.argv[2],String(g.pid));process.stdout.write('BEFORE_TIMEOUT\\n');setInterval(()=>{},1000);", 'utf8');
      registerPidFileCleanup(t, grandPidFile);

      const pending = runControlledProcess(process.execPath, [runner, grandPidFile], { cwd: dir, timeoutMs: 800 });
      const rawPid = (await waitForPidFile(grandPidFile, 700)) || (await fs.readFile(grandPidFile, 'utf8').catch(() => ''));
      const result = await pending;
      const grandPid = Number((rawPid.trim() || (await fs.readFile(grandPidFile, 'utf8').catch(() => '')).trim()));
      assert.deepEqual([result.timedOut, result.code], [true, -1]);
      assert.ok(result.stdout.includes('BEFORE_TIMEOUT') && Number.isInteger(grandPid) && grandPid > 0 && (await waitForPidDead(grandPid, 50, 20)));
    }
  });

  test('stopHubViaControlChannel handles missing/corrupt records, PID relationship validation, and verified escalation', async (t) => {
    const emptyDir = useTempDir(t, 'hub-switch-control-');
    const missing = await stopHubViaControlChannel({ dataDir: emptyDir });
    assert.ok(!missing.stopped && missing.reason === 'no_control_record');
    await fs.writeFile(hubControlRecordPath(emptyDir), '{not-valid-json', 'utf8');
    await assert.rejects(() => stopHubViaControlChannel({ dataDir: emptyDir }), /corrupt/);

    const [controlPid, wrapperPid] = [55_501, 55_500];
    const openControl = async (dir: string, instanceId: string, onStop: () => Promise<void> = async () => {}, reportedPpid: number | undefined = wrapperPid) => {
      const endpoint = controlEndpoint(dir, instanceId, HUB_CONTROL_PRODUCT);
      const server = createControlServer({ endpoint, instanceId, onStatus: () => ({ pid: controlPid, ...(reportedPpid !== undefined ? { ppid: reportedPpid } : {}), state: 'serving', version: '1.0.0' }), onStop });
      await server.listening;
      t.onTestFinished(() => server.close());
      await atomicWriteJson(hubControlRecordPath(dir), { instanceId, endpoint, pid: controlPid, version: '1.0.0', port: 3202, startedAt: new Date().toISOString() }, { mode: 0o600 });
    };

    const dir = useTempDir(t, 'hub-switch-ctrl-verify-');
    let stopInvoked = 0;
    await openControl(dir, '7'.repeat(32), async () => { stopInvoked += 1; });
    const mismatch = await stopHubViaControlChannel({ dataDir: dir, pid: 99_999, readParentPid: async () => 1, isAlive: () => true });
    assert.ok(!mismatch.stopped && mismatch.reason === 'control_rejected' && stopInvoked === 0);

    const killedPids: number[] = [];
    const baseEscalation = { pid: wrapperPid, stopTimeoutMs: 50, escalationWaitMs: 50, escalateOnTimeout: true, readParentPid: async (p: number) => (p === controlPid ? wrapperPid : null), killTree: (p: number) => { killedPids.push(p); } };
    await assert.rejects(() => stopHubViaControlChannel({ ...baseEscalation, dataDir: dir, isAlive: () => true }), /no \/proc start-time proof/);
    assert.deepEqual([killedPids, stopInvoked], [[], 1]);

    const dir2 = useTempDir(t, 'hub-switch-ctrl-verify2-');
    await openControl(dir2, '7'.repeat(32));
    let checks = 0;
    await assert.rejects(() => stopHubViaControlChannel({ ...baseEscalation, dataDir: dir2, expectedStartTime: 100, isAlive: () => true, readStartTime: async () => (++checks === 1 ? 100 : 200) }), /pid was likely reused/);
    assert.deepEqual(killedPids, [] as number[]);

    await openControl(dir2, '8'.repeat(32));
    let alive3 = true;
    const escalated = await stopHubViaControlChannel({ ...baseEscalation, dataDir: dir2, expectedStartTime: 100, escalationWaitMs: 200, isAlive: () => alive3, readStartTime: async () => 100, killTree: (p: number) => { killedPids.push(p); alive3 = false; } });
    assert.deepEqual(escalated, { stopped: true, pid: wrapperPid, escalated: true });
    assert.deepEqual(killedPids, [wrapperPid]);

    // Without /proc (Windows) the Hub's own parent pid, named over its verified channel, proves the wrapper relation.
    const dir3 = useTempDir(t, 'hub-switch-ctrl-verify3-');
    let stopInvoked3 = 0;
    await openControl(dir3, '7'.repeat(32), async () => { stopInvoked3 += 1; }, 55_999);
    const noProc = { pid: wrapperPid, stopTimeoutMs: 50, readParentPid: async () => null, isAlive: () => false };
    const foreign = await stopHubViaControlChannel({ ...noProc, dataDir: dir3 });
    assert.ok(!foreign.stopped && foreign.reason === 'control_rejected' && /ppid 55999/.test(foreign.detail));
    assert.equal(stopInvoked3, 0);
    await openControl(dir3, '8'.repeat(32), async () => { stopInvoked3 += 1; });
    assert.deepEqual([await stopHubViaControlChannel({ ...noProc, dataDir: dir3 }), stopInvoked3], [{ stopped: true, pid: wrapperPid, escalated: false }, 1]);
  });

  test('waitForHubListenLine: reports known or delayed exit detail and stays bounded when detail never arrives', async (t) => {
    const logFile = hubLogPath(useTempDir(t, 'hub-listen-exit-detail-'));
    await fs.mkdir(path.dirname(logFile), { recursive: true });
    await fs.writeFile(logFile, '[fake-payload] crashing on start\n', 'utf8');
    const base = { timeoutMs: 10_000, pollMs: 20, expectedPort: 3999 };
    const knownStart = Date.now();
    await assert.rejects(() => waitForHubListenLine(logFile, 0, 424242, () => false, { ...base, exitDetail: () => '(code=3 signal=null)' }), (e: unknown) => {
      const m = String((e as Error).message);
      assert.match(m, /exited before reporting readiness \(code=3 signal=null\) \(no "Helmx Hub: " listen line\)/);
      assert.match(m, /--- .*hub\.log last 40 lines ---\n\[fake-payload\] crashing on start/);
      return true;
    });
    assert.ok(Date.now() - knownStart < 500);

    let probes = 0;
    await assert.rejects(() => waitForHubListenLine(logFile, 0, 424242, () => false, { ...base, exitDetail: () => (++probes <= 3 ? null : '(code=3 signal=null)') }), /exited before reporting readiness \(code=3 signal=null\)/);
    const absentStart = Date.now();
    await assert.rejects(() => waitForHubListenLine(logFile, 0, 424242, () => false, { ...base, exitDetailWaitMs: 150, exitDetail: () => null }), /exited before reporting readiness \(no "Helmx Hub: " listen line\)/);
    const absentElapsed = Date.now() - absentStart;
    assert.ok(absentElapsed >= 120 && absentElapsed < 2_000, `actual ${absentElapsed}ms`);
  });
});
