/**
 * Tests for the shared self-update engine (env-io `update/` subtree, re-exported from
 * the `@helmx/env-io` root — the import below exercises exactly that public surface):
 * semver wrappers, atomic state records, registry allowlist + latest check,
 * immutable staging (extractor + npm paths, .complete cache revalidation, layout
 * descriptor validation), the update transaction (drain gate, commit ordering,
 * rollback + cooldown, unconfirmed-commit never-rollback, cross-process lock),
 * and the npm runner's process-group kill on timeout.
 *
 * Uses injected stageExtractor / layout fixtures and mocked fetch; the only real
 * subprocess is the runNpm group-kill regression (POSIX only).
 */
import { test, it, describe } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import rawFs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { createHash } from 'node:crypto';
import * as tar from 'tar';
import { sleep as delay } from '@helmx/test-kit';
import { useTempDir } from '@helmx/test-kit/node';
import {
  atomicWriteJson,
  controlEndpoint,
  createControlServer,
  HUB_CONTROL_PRODUCT,
  UpgradeRejectedError,
  UpgradeCooldownError,
  UpgradeCommitUnconfirmedError,
  compareSemver,
  normalizeTargetVersion,
  filterRpcRegistryUrl,
  checkForUpdate,
  performUpdate,
  stageRelease,
  runNpm,
  ensureNodeExecDirInPath,
  resolveNpmCommand,
  runControlledProcess,
  fetchLatestVersion,
  downloadVerifiedTarball,
  readCurrentRelease,
  writeCurrentRelease,
  deleteCurrentRelease,
  readBlockedRelease,
  writeBlockedRelease,
  clearBlockedRelease,
  withUpdateLock,
  isBlockedVersionActive,
  remainingBlockedCooldownMs,
  resolveBlockedCooldownMs,
  assertDistTag,
  assertListenUrlMatches,
  commitAndSwitchHubRelease,
  hubControlRecordPath,
  hubPidPath,
  readHubPidRecord,
  stopHubViaControlChannel,
  waitForHubListenLine,
  hubLogPath,
  writeHubPidRecord,
  type CurrentReleaseRecord,
  type ReleaseLayout,
  type StagedRelease,
  type PreparedReplacement,
  type UpdateSpec,
} from '../../src/index.js';
import { assertInstallIsolation, readUpdateReady, resolveInsideRelease, stageHubRelease, updateReadyPath, writeUpdateReady } from '../../src/hub-payload.js';
import { isPathInside, resolveRelativeInside } from '../../src/path-containment.js';

// ---------------------------------------------------------------------------
// Fixtures: a Node-shaped dual-package layout (demonstrates the generic descriptor)
// ---------------------------------------------------------------------------

const NODE_PACKAGE = '@helmx/node';
const CLI_PACKAGE = '@helmx/cli';

/** Node's dual-package layout: daemon entry + CLI bin dir, expressed through the generic descriptor. */
const NODE_LAYOUT: ReleaseLayout = {
  packages: [
    { name: NODE_PACKAGE, requiredFiles: ['dist/cli.js'] },
    { name: CLI_PACKAGE, requiredFiles: ['dist/index.js'], requiredBins: ['helmx'] },
  ],
  resolveEntries: () => ({
    entryPath: path.join('node_modules', '@helmx', 'node', 'dist', 'cli.js'),
    cliBinDir: 'node_modules/.bin',
  }),
};

const NODE_SPEC: UpdateSpec = { packageName: NODE_PACKAGE, layout: NODE_LAYOUT };

/** stageExtractor fixture: create a fake dual-package layout inside stagingDir. */
async function fakeExtractor(stagingDir: string, _version: string): Promise<Record<string, string>> {
  await fs.mkdir(path.join(stagingDir, 'node_modules', '@helmx', 'node', 'dist'), { recursive: true });
  await fs.mkdir(path.join(stagingDir, 'node_modules', '.bin'), { recursive: true });
  await fs.writeFile(path.join(stagingDir, 'node_modules', '@helmx', 'node', 'dist', 'cli.js'), '#!/usr/bin/env node\n', 'utf8');
  await fs.writeFile(
    path.join(stagingDir, 'node_modules', '@helmx', 'node', 'package.json'),
    JSON.stringify({ name: NODE_PACKAGE, version: _version }),
    'utf8',
  );
  return { entryPath: path.join('node_modules', '@helmx', 'node', 'dist', 'cli.js'), cliBinDir: 'node_modules/.bin' };
}

function makeReplacement(pid: number, opts?: { commitError?: Error; abortError?: Error }) {
  const calls: string[] = [];
  const replacement: PreparedReplacement = {
    pid,
    async commit() {
      calls.push(`commit:${pid}`);
      if (opts?.commitError) throw opts.commitError;
    },
    async abort() {
      calls.push(`abort:${pid}`);
      if (opts?.abortError) throw opts.abortError;
    },
  };
  return { replacement, calls };
}

function makeRegistryFetch(latest: string) {
  const urls: string[] = [];
  const fetchFn: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : String(input);
    urls.push(url);
    return new Response(JSON.stringify({ version: latest }), { status: 200 });
  };
  return { fetchFn, urls };
}

const offlineFetch: typeof fetch = async () => {
  throw new Error('network must not be touched by this code path');
};

interface NpmCacheFixtureOptions {
  cliVersion?: string;
  omitCliEntry?: boolean;
  /** `null` omits the bin declaration entirely; a value overrides it. */
  cliBin?: Record<string, string> | string | null;
  markerEntries?: Record<string, string>;
}

/** Build an npm-origin `.complete` cache by hand (no network, no npm) for revalidation tests. */
async function makeNpmReleaseCache(dir: string, version: string, opts?: NpmCacheFixtureOptions) {
  const versionRoot = path.join(dir, 'releases', version);
  const candidateDir = path.join(versionRoot, '11111111-2222-3333-4444-555555555555');
  const nodePkgDir = path.join(candidateDir, 'node_modules', '@helmx', 'node');
  const cliPkgDir = path.join(candidateDir, 'node_modules', '@helmx', 'cli');
  await fs.mkdir(path.join(nodePkgDir, 'dist'), { recursive: true });
  await fs.mkdir(path.join(cliPkgDir, 'dist'), { recursive: true });
  await fs.mkdir(path.join(candidateDir, 'node_modules', '.bin'), { recursive: true });
  await fs.writeFile(path.join(nodePkgDir, 'dist', 'cli.js'), '#!/usr/bin/env node\n', 'utf8');
  await fs.writeFile(path.join(nodePkgDir, 'package.json'), JSON.stringify({ name: NODE_PACKAGE, version }), 'utf8');
  if (!opts?.omitCliEntry) {
    await fs.writeFile(path.join(cliPkgDir, 'dist', 'index.js'), '#!/usr/bin/env node\n', 'utf8');
  }
  await fs.writeFile(
    path.join(cliPkgDir, 'package.json'),
    JSON.stringify({
      name: CLI_PACKAGE,
      version: opts?.cliVersion ?? version,
      ...(opts?.cliBin === null ? {} : { bin: opts?.cliBin ?? { helmx: './dist/index.js' } }),
    }),
    'utf8',
  );
  const entries = opts?.markerEntries ?? {
    entryPath: path.join(nodePkgDir, 'dist', 'cli.js'),
    cliBinDir: path.join(candidateDir, 'node_modules', '.bin'),
  };
  await fs.writeFile(
    path.join(versionRoot, '.complete'),
    JSON.stringify({ version, candidateDir, entries, completedAt: new Date().toISOString(), origin: 'npm' }),
    'utf8',
  );
  return { versionRoot, candidateDir, nodePkgDir, cliPkgDir };
}

// ---------------------------------------------------------------------------
// 1. Version parsing
// ---------------------------------------------------------------------------

test('compareSemver: core numbers, pre-release precedence, and invalid inputs', () => {
  for (const [a, b, expected] of [
    ['1.0.0', '1.0.0', 0], ['1.2.0', '1.10.0', -1], ['2.0.0', '1.99.99', 1],
    ['1.0.0', '1.0.0-beta.1', 1], // stable > pre-release
    ['1.0.0-alpha', '1.0.0-alpha.1', -1], // fewer pre-release fields < more
    ['1.0.0-alpha.1', '1.0.0-alpha.beta', -1], // numeric < alphanumeric
    ['1.0.0-alpha.2', '1.0.0-alpha.11', -1], // numeric comparison
    ['1.0.0-rc.1', '1.0.0-beta.9', 1],
    // build metadata is valid but ignored in precedence (SemVer §10)
    ['1.0.0+build.123', '1.0.0+build.456', 0], ['1.0.0+sha.a1b2c3', '1.0.0', 0],
    ['1.0.0-beta.1+exp.sha.5114f85', '1.0.0-beta.1', 0],
    ['1.0.1+a', '1.0.0+b', 1], ['1.0.0-rc.1+b1', '1.0.0-rc.2+b2', -1],
  ] as const) {
    assert.equal(compareSemver(a, b), expected, `${a} vs ${b}`);
  }
  for (const bad of ['v1.0.0', '1.0', '1.0.0.0', '01.0.0', 'not-a-version', '', '1.0.0-', '1.0.0+', '1.0.0+a_b', '1.0.0+a..b']) {
    assert.throws(() => compareSemver(bad, '1.0.0'), UpgradeRejectedError, `should reject ${bad}`);
  }
  assert.throws(() => compareSemver('1.0.0', 'not-a-version'), UpgradeRejectedError);
});

test('normalizeTargetVersion: trims whitespace, strips single v prefix, and validates strictly', () => {
  for (const [raw, expected] of [
    [' 1.2.3 ', '1.2.3'], ['v2.0.1', '2.0.1'], ['V3.0.0', '3.0.0'],
    [' v1.2.3-rc.1 ', '1.2.3-rc.1'], ['1.2.3-beta.1+meta', '1.2.3-beta.1+meta'],
    ['v1.2.3+build.7', '1.2.3+build.7'], [' v1.2.3+build.7 ', '1.2.3+build.7'],
  ] as const) {
    assert.equal(normalizeTargetVersion(raw), expected, raw);
  }
  for (const bad of ['vv1.0.0', '', '~1.2.3', '1.2', '1.2.3+bad_build']) {
    assert.throws(() => normalizeTargetVersion(bad), UpgradeRejectedError, bad);
  }
});

// ---------------------------------------------------------------------------
// 2. State records: current.json / update-blocked.json
// ---------------------------------------------------------------------------

test('record read/write: ENOENT returns null, atomic 0600 writes, idempotent delete/clear', async (t) => {
  const dir = useTempDir(t, 'helmx-update-');
  assert.equal(await readCurrentRelease(dir), null);
  assert.equal(await readBlockedRelease(dir), null);

  await writeCurrentRelease(dir, {
    version: '1.0.0',
    updatedAt: '2026-01-01T00:00:00.000Z',
    entries: { entryPath: '/a/dist/cli.js', cliBinDir: '/a/node_modules/.bin' },
  });
  const current = await readCurrentRelease(dir);
  assert.equal(current?.version, '1.0.0');
  assert.equal(current?.entries['entryPath'], '/a/dist/cli.js');
  assert.equal(current?.entries['cliBinDir'], '/a/node_modules/.bin');
  if (process.platform !== 'win32') {
    assert.equal(rawFs.statSync(path.join(dir, 'current.json')).mode & 0o777, 0o600);
  }

  await writeBlockedRelease(dir, { version: '2.0.0', reason: 'canary failed', at: '2026-01-02T00:00:00.000Z' });
  assert.equal((await readBlockedRelease(dir))?.reason, 'canary failed');
  if (process.platform !== 'win32') {
    assert.equal(rawFs.statSync(path.join(dir, 'update-blocked.json')).mode & 0o777, 0o600);
  }

  await deleteCurrentRelease(dir);
  await clearBlockedRelease(dir);
  assert.equal(await readCurrentRelease(dir), null);
  assert.equal(await readBlockedRelease(dir), null);
  await deleteCurrentRelease(dir);
});

test('record corruption: non-JSON, missing fields, and bad entries throw explicitly rather than returning null', async (t) => {
  const dir = useTempDir(t, 'helmx-update-');
  await fs.writeFile(path.join(dir, 'current.json'), '{ not json', 'utf8');
  await assert.rejects(() => readCurrentRelease(dir), /corrupt/);
  await fs.writeFile(path.join(dir, 'current.json'), JSON.stringify({ version: '1.0.0' }), 'utf8');
  await assert.rejects(() => readCurrentRelease(dir), /updatedAt/);
  await fs.writeFile(path.join(dir, 'current.json'), JSON.stringify({ version: '1.0.0', updatedAt: 't', entries: {} }), 'utf8');
  await assert.rejects(() => readCurrentRelease(dir), /at least one entry/);
  await fs.writeFile(
    path.join(dir, 'current.json'),
    JSON.stringify({ version: '1.0.0', updatedAt: 't', entries: { entryPath: 42 } }),
    'utf8',
  );
  await assert.rejects(() => readCurrentRelease(dir), /entries\.entryPath/);
  await fs.writeFile(path.join(dir, 'update-blocked.json'), '[]', 'utf8');
  await assert.rejects(() => readBlockedRelease(dir), /corrupt/);
});

// ---------------------------------------------------------------------------
// 3. filterRpcRegistryUrl allowlist
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// 4. checkForUpdate + concurrent update-engine suites
// ---------------------------------------------------------------------------

describe('update-engine', { concurrent: true }, () => {
test('checkForUpdate: queries the spec package latest, compares semver, and passes through blocked record', async (t) => {
  const dir = useTempDir(t, 'helmx-update-')
  await writeBlockedRelease(dir, { version: '1.5.0', reason: 'boom', at: new Date().toISOString() });
  const { fetchFn, urls } = makeRegistryFetch('1.2.0');
  const result = await checkForUpdate(dir, NODE_SPEC, { currentVersion: '1.0.0', fetchFn });
  assert.equal(result.currentVersion, '1.0.0');
  assert.equal(result.latestVersion, '1.2.0');
  assert.equal(result.updateAvailable, true);
  assert.equal(result.blocked?.version, '1.5.0');
  assert.match(urls[0]!, /@helmx%2Fnode\/latest|@helmx\/node\/latest/);

  // current.json takes precedence when currentVersion is omitted
  await writeCurrentRelease(dir, { version: '1.1.0', updatedAt: new Date().toISOString(), entries: { entryPath: '/a' } });
  const fromState = await checkForUpdate(dir, NODE_SPEC, { fetchFn: makeRegistryFetch('1.2.0').fetchFn });
  assert.equal(fromState.currentVersion, '1.1.0');

  // getFallbackVersion is consulted only when state and explicit input are both absent
  const dir2 = useTempDir(t, 'helmx-update-')
  const withFallback = await checkForUpdate(dir2, { ...NODE_SPEC, getFallbackVersion: () => '0.0.1' }, { fetchFn: makeRegistryFetch('0.0.1').fetchFn });
  assert.equal(withFallback.currentVersion, '0.0.1');
  assert.equal(withFallback.updateAvailable, false);

  // Nothing resolvable -> explicit rejection instead of a fabricated version
  await assert.rejects(() => checkForUpdate(dir2, NODE_SPEC, { fetchFn: makeRegistryFetch('1.0.0').fetchFn }), /no current version resolvable/);

  // Invalid version returned by the registry must fail explicitly
  const bad = makeRegistryFetch('not-semver');
  await assert.rejects(() => checkForUpdate(dir, NODE_SPEC, { currentVersion: '1.0.0', fetchFn: bad.fetchFn }), /invalid SemVer/);
});

test('checkForUpdate: HTTP errors and timeouts throw explicitly', async (t) => {
  const dir = useTempDir(t, 'helmx-update-')
  const fail: typeof fetch = async () => new Response('nope', { status: 404, statusText: 'Not Found' });
  await assert.rejects(() => checkForUpdate(dir, NODE_SPEC, { currentVersion: '1.0.0', fetchFn: fail }), /404/);
  const timeout_: typeof fetch = async () => {
    const err = new Error('aborted');
    err.name = 'AbortError';
    throw err;
  };
  await assert.rejects(
    () => checkForUpdate(dir, NODE_SPEC, { currentVersion: '1.0.0', registryUrl: 'http://127.0.0.1:1', fetchFn: timeout_ }),
    /failed to query latest version.*request timed out/,
  );
});

// ---------------------------------------------------------------------------
// 4b. dist-tag channels and verified tarball download
// ---------------------------------------------------------------------------

/** Mock registry serving one package: dist-tag documents, exact manifests, and tarballs derived from a single body. */
function makeVerifiedRegistryFetch(opts: { version: string; body?: string; tamperTarball?: boolean }) {
  const body = opts.body ?? 'tarball-content';
  const integrity = `sha512-${createHash('sha512').update(body).digest('base64')}`;
  const urls: string[] = [];
  const fetchFn: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : String(input);
    urls.push(url);
    if (url.includes('/-/')) {
      return new Response(opts.tamperTarball ? `${body}-tampered` : body, { status: 200 });
    }
    const segments = url.replace(/^https?:\/\/[^/]+\//, '').split('/');
    const pkgName = segments.slice(0, -1).join('/').replace('%2F', '/');
    const last = segments[segments.length - 1]!;
    if (/^\d+\.\d+\.\d+/.test(last)) {
      // Exact-version manifest document
      return new Response(JSON.stringify({ name: pkgName, version: last, dist: { integrity, tarball: `https://r/${pkgName}/-/${pkgName}-${last}.tgz` } }), { status: 200 });
    }
    // Dist-tag document
    return new Response(JSON.stringify({ version: opts.version }), { status: 200 });
  };
  return { fetchFn, urls };
}

test('fetchLatestVersion: default tag queries /latest; tag parameter queries the requested dist-tag and rejects illegal tags', async () => {
  const registry = 'https://registry.example.com';
  const latest = makeVerifiedRegistryFetch({ version: '1.0.0' });
  assert.equal(await fetchLatestVersion(registry, NODE_PACKAGE, latest.fetchFn), '1.0.0');
  assert.match(latest.urls[0]!, /@helmx\/node\/latest$/);

  const beta = makeVerifiedRegistryFetch({ version: '2.0.0-beta.1' });
  assert.equal(await fetchLatestVersion(registry, NODE_PACKAGE, beta.fetchFn, 'beta'), '2.0.0-beta.1');
  assert.match(beta.urls[0]!, /@helmx\/node\/beta$/);

  for (const bad of ['', '..', '../x', 'foo/bar', 'a b', '^1.0.0', '.hidden', '_internal', '1.2.3']) {
    await assert.rejects(() => fetchLatestVersion(registry, NODE_PACKAGE, latest.fetchFn, bad), UpgradeRejectedError);
  }
  // Version-shaped tags are rejected with an explicit pointer to the exact-version channel
  await assert.rejects(() => fetchLatestVersion(registry, NODE_PACKAGE, latest.fetchFn, '1.2.3'), /not a dist-tag/);
});

test('checkForUpdate/performUpdate: tag option threads through to the dist-tag URL', async (t) => {
  const dir = useTempDir(t, 'helmx-update-')
  const beta = makeVerifiedRegistryFetch({ version: '2.0.0-beta.1' });
  const check = await checkForUpdate(dir, { ...NODE_SPEC, getFallbackVersion: () => '1.0.0' }, { fetchFn: beta.fetchFn, tag: 'beta' });
  assert.equal(check.latestVersion, '2.0.0-beta.1');
  assert.equal(check.updateAvailable, true);
  assert.match(beta.urls[0]!, /@helmx\/node\/beta$/);

  // performUpdate resolves its default target from the same dist-tag channel
  const { replacement } = makeReplacement(81);
  const result = await performUpdate(dir, NODE_SPEC, {
    currentVersion: '1.0.0',
    fetchFn: beta.fetchFn,
    tag: 'beta',
    stageExtractor: fakeExtractor,
    prepareReplacement: async () => replacement,
  });
  assert.equal(result.targetVersion, '2.0.0-beta.1');
  assert.equal((await readCurrentRelease(dir))?.version, '2.0.0-beta.1');
});

test('downloadVerifiedTarball: fetches manifest, downloads, and verifies SHA-512 integrity', async (t) => {
  const dir = useTempDir(t, 'helmx-update-')
  const dest = path.join(dir, 'pkg-1.0.0.tgz');
  const good = makeVerifiedRegistryFetch({ version: '1.0.0' });
  await downloadVerifiedTarball('https://registry.example.com', NODE_PACKAGE, '1.0.0', dest, good.fetchFn);
  assert.equal(await fs.readFile(dest, 'utf8'), 'tarball-content');

  // Tampered tarball content fails the integrity comparison with the original diagnostics
  const tampered = makeVerifiedRegistryFetch({ version: '1.0.0', tamperTarball: true });
  await assert.rejects(
    () => downloadVerifiedTarball('https://registry.example.com', NODE_PACKAGE, '1.0.0', dest, tampered.fetchFn),
    /integrity check failed/,
  );

  // Download-level HTTP failures surface the tarball URL
  const httpFail = makeVerifiedRegistryFetch({ version: '1.0.0' });
  const failing: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : String(input);
    if (url.includes('/-/')) return new Response('gone', { status: 404, statusText: 'Not Found' });
    return httpFail.fetchFn(input);
  };
  await assert.rejects(
    () => downloadVerifiedTarball('https://registry.example.com', NODE_PACKAGE, '1.0.0', dest, failing),
    /failed to download .* tarball .*404/,
  );

  // Manifest validation failures propagate unchanged
  const wrongName: typeof fetch = async () =>
    new Response(JSON.stringify({ name: '@evil/node', version: '1.0.0', dist: { integrity: 'sha512-abc', tarball: 'https://r/t.tgz' } }), { status: 200 });
  await assert.rejects(
    () => downloadVerifiedTarball('https://registry.example.com', NODE_PACKAGE, '1.0.0', dest, wrongName),
    /package name mismatch/,
  );
});

// ---------------------------------------------------------------------------
// 5. stageRelease: extractor channel, layout validation, .complete cache
// ---------------------------------------------------------------------------

test('stageRelease: stageExtractor builds immutable candidate dir and writes .complete; subsequent call reuses cache', async (t) => {
  const dir = useTempDir(t, 'helmx-update-')
  const staged = await stageRelease(dir, '1.2.3', undefined, { stageExtractor: fakeExtractor });
  assert.equal(staged.version, '1.2.3');
  assert.ok(staged.releaseDir.startsWith(path.join(dir, 'releases', '1.2.3') + path.sep));
  assert.ok(await fs.access(staged.entries['entryPath']!).then(() => true, () => false));
  assert.ok(staged.entries['cliBinDir']!.endsWith(path.join('node_modules', '.bin')));
  assert.equal(staged.reused, false, 'a freshly built candidate is never reported as reused');
  const marker = JSON.parse(await fs.readFile(path.join(dir, 'releases', '1.2.3', '.complete'), 'utf8'));
  assert.equal(marker.entries.entryPath, staged.entries['entryPath']);
  assert.equal(marker.origin, 'extractor');

  const staged2 = await stageRelease(dir, '1.2.3', undefined, { stageExtractor: fakeExtractor });
  assert.equal(staged2.releaseDir, staged.releaseDir); // reuses cached candidate without creating a new one
  assert.equal(staged2.reused, true, 'a revalidated .complete hit is reported as reused');
  await assert.rejects(() => stageRelease(dir, 'bad-version', undefined, { stageExtractor: fakeExtractor }), UpgradeRejectedError);
});

test('stageRelease: rejects escaping or absolute stageExtractor paths without leaving staging dirs behind', async (t) => {
  const dir = useTempDir(t, 'helmx-update-')
  await assert.rejects(
    () =>
      stageRelease(dir, '1.0.0', undefined, {
        stageExtractor: async () => ({ entryPath: path.join('..', '..', 'escape.js'), cliBinDir: 'node_modules/.bin' }),
      }),
    /escapes/,
  );
  await assert.rejects(
    () =>
      stageRelease(dir, '1.0.0', undefined, {
        stageExtractor: async () => ({ entryPath: '/etc/passwd', cliBinDir: 'node_modules/.bin' }),
      }),
    /expected relative/,
  );
  const entries = await fs.readdir(path.join(dir, 'releases', '1.0.0'));
  assert.ok(entries.every((e) => e === '.complete' || !e.startsWith('.staging')), 'must not leave .staging directories behind on failure');
});

test('stageRelease: layout resolveEntries is held to the same relative-inside-root contract', async (t) => {
  const dir = useTempDir(t, 'helmx-update-')
  // A valid npm-origin cache plus a layout whose resolveEntries escapes the release dir:
  // revalidation resolves entries through the layout and must reject the escape.
  await makeNpmReleaseCache(dir, '4.3.0');
  const escapingLayout: ReleaseLayout = {
    packages: NODE_LAYOUT.packages,
    resolveEntries: () => ({ entryPath: path.join('..', 'outside.js'), cliBinDir: 'node_modules/.bin' }),
  };
  await assert.rejects(
    () => stageRelease(dir, '4.3.0', escapingLayout, { fetchFn: offlineFetch }),
    /escapes staging directory/,
  );
});

test('stageRelease: rejects calls with neither a layout nor a stageExtractor', async (t) => {
  const dir = useTempDir(t, 'helmx-update-')
  await assert.rejects(() => stageRelease(dir, '1.0.0', undefined, {}), UpgradeRejectedError);
});

test('stageRelease (npm path): rejects metadata name mismatch, tampered integrity, missing integrity, and version mismatch', async (t) => {
  const dir = useTempDir(t, 'helmx-update-')

  // a) Metadata package name mismatch
  const wrongMeta: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : String(input);
    const meta = { name: '@evil/node', version: '1.0.0', dist: { integrity: 'sha512-abc', tarball: 'https://r/t.tgz' } };
    return new Response(JSON.stringify(meta), { status: 200 });
  };
  await assert.rejects(() => stageRelease(dir, '1.0.0', NODE_LAYOUT, { fetchFn: wrongMeta }), /package name mismatch/);

  // b) Tarball sha512 mismatch (tampered content)
  const { createHash } = await import('node:crypto');
  const body = Buffer.from('malicious payload');
  const goodIntegrity = `sha512-${createHash('sha512').update(body).digest('base64')}`;
  const tampered: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : String(input);
    if (url.includes('/-/')) return new Response('tampered-content', { status: 200 });
    const meta = {
      name: url.includes('%2Fcli') ? CLI_PACKAGE : NODE_PACKAGE,
      version: '1.0.0',
      dist: { integrity: goodIntegrity, tarball: `${url.split('/').slice(0, -2).join('/')}/pkg/-/pkg-1.0.0.tgz` },
    };
    return new Response(JSON.stringify(meta), { status: 200 });
  };
  await assert.rejects(() => stageRelease(dir, '1.0.0', NODE_LAYOUT, { fetchFn: tampered }), /integrity check failed/);

  // c) Missing dist.integrity
  const noIntegrity: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : String(input);
    const name = url.includes('%2Fcli') ? CLI_PACKAGE : NODE_PACKAGE;
    return new Response(JSON.stringify({ name, version: '1.0.0', dist: { tarball: 'https://r/t.tgz' } }), { status: 200 });
  };
  await assert.rejects(() => stageRelease(dir, '1.0.0', NODE_LAYOUT, { fetchFn: noIntegrity }), /integrity/);

  // d) Metadata version mismatch
  const versionMismatch: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : String(input);
    const name = url.includes('%2Fcli') ? CLI_PACKAGE : NODE_PACKAGE;
    return new Response(JSON.stringify({ name, version: '1.0.1', dist: { integrity: 'sha512-abc', tarball: 'https://r/t.tgz' } }), { status: 200 });
  };
  await assert.rejects(() => stageRelease(dir, '1.0.0', NODE_LAYOUT, { fetchFn: versionMismatch }), /version mismatch/);

});

test('stageRelease: force bypasses cache and creates a new candidate while preserving the previous one', async (t) => {
  const dir = useTempDir(t, 'helmx-update-')
  const first = await stageRelease(dir, '2.0.0', undefined, { stageExtractor: fakeExtractor });
  let extractorRuns = 0;
  const countingExtractor: typeof fakeExtractor = async (stagingDir, version) => {
    extractorRuns += 1;
    return fakeExtractor(stagingDir, version);
  };
  // Without force: reuses cache without reinstalling
  const cached = await stageRelease(dir, '2.0.0', undefined, { stageExtractor: countingExtractor });
  assert.equal(cached.releaseDir, first.releaseDir);
  assert.equal(cached.reused, true);
  assert.equal(extractorRuns, 0);
  // With force: installs into a new candidate dir without deleting the old one
  const forced = await stageRelease(dir, '2.0.0', undefined, { stageExtractor: countingExtractor, force: true });
  assert.equal(extractorRuns, 1);
  assert.equal(forced.reused, false, 'force bypasses the cache, so the result is a fresh stage');
  assert.notEqual(forced.releaseDir, first.releaseDir);
  assert.ok(forced.releaseDir.startsWith(path.join(dir, 'releases', '2.0.0') + path.sep));
  assert.ok(await fs.access(first.entries['entryPath']!).then(() => true, () => false), 'previous candidate must remain intact');
  // .complete now points to the new candidate; subsequent non-forced call reuses it
  const marker = JSON.parse(await fs.readFile(path.join(dir, 'releases', '2.0.0', '.complete'), 'utf8'));
  assert.equal(marker.candidateDir, forced.releaseDir);
  const again = await stageRelease(dir, '2.0.0', undefined, { stageExtractor: countingExtractor });
  assert.equal(again.releaseDir, forced.releaseDir);
  assert.equal(again.reused, true);
  assert.equal(extractorRuns, 1);
});

test('stageRelease: a .complete whose version disagrees with the target is not reused — a fresh candidate is staged and reported as such', async (t) => {
  const dir = useTempDir(t, 'helmx-update-')
  const first = await stageRelease(dir, '6.0.0', undefined, { stageExtractor: fakeExtractor });
  assert.equal(first.reused, false);
  // Tamper the marker version: the candidate on disk still matches the target, but the marker
  // describes another release, so the cache is skipped rather than trusted.
  const completePath = path.join(dir, 'releases', '6.0.0', '.complete');
  const original = JSON.parse(await fs.readFile(completePath, 'utf8'));
  await fs.writeFile(completePath, JSON.stringify({ ...original, version: '6.0.1' }), 'utf8');
  let extractorRuns = 0;
  const countingExtractor: typeof fakeExtractor = async (stagingDir, version) => {
    extractorRuns += 1;
    return fakeExtractor(stagingDir, version);
  };
  const fresh = await stageRelease(dir, '6.0.0', undefined, { stageExtractor: countingExtractor });
  assert.equal(fresh.reused, false);
  assert.equal(extractorRuns, 1);
  assert.notEqual(fresh.releaseDir, first.releaseDir);
  assert.ok(await fs.access(first.entries['entryPath']!).then(() => true, () => false), 'previous candidate must remain intact');
  const marker = JSON.parse(await fs.readFile(completePath, 'utf8'));
  assert.equal(marker.version, '6.0.0');
  assert.equal(marker.candidateDir, fresh.releaseDir);
  const cached = await stageRelease(dir, '6.0.0', undefined, { stageExtractor: countingExtractor });
  assert.equal(cached.releaseDir, fresh.releaseDir);
  assert.equal(cached.reused, true);
  assert.equal(extractorRuns, 1);
});

test('stageRelease: rejects .complete paths escaping version or candidate dir without deleting old candidate', async (t) => {
  const dir = useTempDir(t, 'helmx-update-')
  const staged = await stageRelease(dir, '3.0.0', undefined, { stageExtractor: fakeExtractor });
  const completePath = path.join(dir, 'releases', '3.0.0', '.complete');
  const outside = JSON.parse(await fs.readFile(completePath, 'utf8'));
  // a) entry points outside the version directory
  await fs.writeFile(completePath, JSON.stringify({ ...outside, entries: { ...outside.entries, entryPath: '/etc/passwd' } }), 'utf8');
  await assert.rejects(() => stageRelease(dir, '3.0.0', undefined, { stageExtractor: fakeExtractor }), /entryPath lies outside immutable release dir/);
  // b) candidateDir points outside the version directory
  await fs.writeFile(completePath, JSON.stringify({ ...outside, candidateDir: path.join(dir, 'elsewhere') }), 'utf8');
  await assert.rejects(() => stageRelease(dir, '3.0.0', undefined, { stageExtractor: fakeExtractor }), /candidateDir lies outside immutable release dir/);
  // c) entry is inside the version directory but outside candidateDir
  await fs.writeFile(
    completePath,
    JSON.stringify({ ...outside, entries: { ...outside.entries, entryPath: path.join(dir, 'releases', '3.0.0', 'other', 'cli.js') } }),
    'utf8',
  );
  await assert.rejects(() => stageRelease(dir, '3.0.0', undefined, { stageExtractor: fakeExtractor }), /entryPath lies outside immutable release dir/);
  // d) Missing entry file (stale cache) -> reject explicitly without rebuilding or deleting candidate
  await fs.writeFile(completePath, JSON.stringify(outside), 'utf8');
  await fs.rm(staged.entries['entryPath']!);
  await assert.rejects(() => stageRelease(dir, '3.0.0', undefined, { stageExtractor: fakeExtractor }), /missing entry file/);
  assert.ok(await fs.access(path.dirname(staged.entries['entryPath']!)).then(() => true, () => false));
});

test('stageRelease: npm-origin cache reuse revalidates installed packages without touching the network', async (t) => {
  const dir = useTempDir(t, 'helmx-update-');
  const fixture = await makeNpmReleaseCache(dir, '4.0.0');
  const staged = await stageRelease(dir, '4.0.0', NODE_LAYOUT, { fetchFn: offlineFetch });
  assert.equal(staged.releaseDir, fixture.candidateDir);
  assert.equal(staged.reused, true, 'an npm-origin cache hit is reported as reused');
  assert.equal(staged.entries['entryPath'], path.join(fixture.nodePkgDir, 'dist', 'cli.js'));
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

test('stageRelease: npm cache reuse rejects marker entries that disagree with layout resolution', async (t) => {
  const dir = useTempDir(t, 'helmx-update-');
  const candidateDir = path.join(dir, 'releases', '4.2.0', '11111111-2222-3333-4444-555555555555');
  const decoyEntry = path.join(candidateDir, 'node_modules', '@helmx', 'other', 'dist', 'cli.js');
  await makeNpmReleaseCache(dir, '4.2.0', {
    markerEntries: { entryPath: decoyEntry, cliBinDir: path.join(candidateDir, 'node_modules', '.bin') },
  });
  await fs.mkdir(path.dirname(decoyEntry), { recursive: true });
  await fs.writeFile(decoyEntry, '#!/usr/bin/env node\n', 'utf8');
  await assert.rejects(() => stageRelease(dir, '4.2.0', NODE_LAYOUT, { fetchFn: offlineFetch }), /disagrees with layout resolution/);
});

test('stageRelease (npm path): downloads verified tarballs, runs npm install, resolves relative entries, and reuses .complete cache', async (t) => {
  const dir = useTempDir(t, 'helmx-update-')
  const pkgSrcRoot = useTempDir(t, 'helmx-pkg-src-')
  const targetVersion = '3.4.5';
  const tarballs = new Map<string, { bytes: Buffer; integrity: string }>();

  const packTarball = async (pkgName: string, files: Record<string, string>) => {
    const safeDir = path.join(pkgSrcRoot, pkgName.replace('/', '+'));
    const pkgDir = path.join(safeDir, 'package');
    for (const [rel, content] of Object.entries(files)) {
      const dest = path.join(pkgDir, rel);
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.writeFile(dest, content, 'utf8');
    }
    const tgzPath = path.join(safeDir, 'pkg.tgz');
    await tar.create({ gzip: true, file: tgzPath, cwd: safeDir }, ['package']);
    const bytes = await fs.readFile(tgzPath);
    const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
    tarballs.set(pkgName, { bytes, integrity });
  };

  await packTarball(NODE_PACKAGE, {
    'package.json': JSON.stringify({ name: NODE_PACKAGE, version: targetVersion }, null, 2),
    'dist/cli.js': '#!/usr/bin/env node\nconsole.log("node");\n',
  });
  await packTarball(CLI_PACKAGE, {
    'package.json': JSON.stringify({ name: CLI_PACKAGE, version: targetVersion, bin: { helmx: './dist/index.js' } }, null, 2),
    'dist/index.js': '#!/usr/bin/env node\nconsole.log("cli");\n',
  });

  const registryUrl = 'https://registry.example.test';
  const fetchFn: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : String(input);
    for (const pkgName of [NODE_PACKAGE, CLI_PACKAGE]) {
      if (url === `${registryUrl}/${pkgName}/${targetVersion}`) {
        const entry = tarballs.get(pkgName)!;
        return new Response(
          JSON.stringify({
            name: pkgName,
            version: targetVersion,
            dist: {
              integrity: entry.integrity,
              tarball: `${registryUrl}/${pkgName}/-/${pkgName.split('/').pop()}-${targetVersion}.tgz`,
            },
          }),
          { status: 200 },
        );
      }
      if (url === `${registryUrl}/${pkgName}/-/${pkgName.split('/').pop()}-${targetVersion}.tgz`) {
        return new Response(new Uint8Array(tarballs.get(pkgName)!.bytes), { status: 200 });
      }
    }
    return new Response('not found', { status: 404, statusText: 'Not Found' });
  };

  const staged = await stageRelease(dir, targetVersion, NODE_LAYOUT, {
    registryUrl,
    fetchFn,
    npmInstallArgs: ['--offline'],
  });

  assert.equal(staged.version, targetVersion);
  assert.ok(staged.releaseDir.startsWith(path.join(dir, 'releases', targetVersion) + path.sep));
  const expectedEntry = path.join(staged.releaseDir, 'node_modules', '@helmx', 'node', 'dist', 'cli.js');
  const expectedBinDir = path.join(staged.releaseDir, 'node_modules', '.bin');
  assert.equal(staged.entries['entryPath'], expectedEntry);
  assert.equal(staged.entries['cliBinDir'], expectedBinDir);
  assert.ok(await fs.access(expectedEntry).then(() => true, () => false), 'staged entryPath must exist on disk');

  const marker = JSON.parse(await fs.readFile(path.join(dir, 'releases', targetVersion, '.complete'), 'utf8'));
  assert.equal(marker.origin, 'npm');
  assert.equal(marker.entries.entryPath, expectedEntry);
  assert.equal(staged.reused, false);

  // Subsequent call reuses the verified .complete cache without touching network or npm.
  const cached = await stageRelease(dir, targetVersion, NODE_LAYOUT, { fetchFn: offlineFetch });
  assert.equal(cached.releaseDir, staged.releaseDir);
  assert.deepEqual(cached.entries, staged.entries);
  assert.equal(cached.reused, true);
});

// ---------------------------------------------------------------------------
// 6. performUpdate: transaction semantics
// ---------------------------------------------------------------------------

interface UpgradeLog {
  draining: boolean[];
  execCount: { value: number };
  shutdownPids: number[];
}

function makeLog(execCount = 0): UpgradeLog {
  return { draining: [], execCount: { value: execCount }, shutdownPids: [] };
}

function makeHooks(log: UpgradeLog) {
  return {
    setDraining: (v: boolean) => log.draining.push(v),
    getActiveExecCount: () => log.execCount.value,
    onScheduleShutdown: (pid: number) => log.shutdownPids.push(pid),
  };
}

function runNodeUpdate(
  dir: string,
  opts: Partial<Parameters<typeof performUpdate>[2]> & { pid?: number } = {},
) {
  const { pid = 1, ...rest } = opts;
  return performUpdate(dir, NODE_SPEC, {
    currentVersion: '1.0.0',
    stageExtractor: fakeExtractor,
    prepareReplacement: async () => makeReplacement(pid).replacement,
    ...rest,
  });
}

test('performUpdate: rejects explicitly when prepareReplacement is omitted (never fabricates a PID)', async (t) => {
  const dir = useTempDir(t, 'helmx-update-');
  await assert.rejects(() => performUpdate(dir, NODE_SPEC, {}), /prepareReplacement/);
});

test('performUpdate: success path runs prepare -> commit -> onScheduleShutdown(pid), updates current, clears blocked', async (t) => {
  const dir = useTempDir(t, 'helmx-update-');
  await writeBlockedRelease(dir, { version: '2.0.0', reason: 'old failed', at: new Date().toISOString() });
  const log = makeLog();
  const { replacement, calls } = makeReplacement(4242);
  const contexts: Array<{ attemptId: string; previousVersion: string; targetVersion: string }> = [];
  const releases: StagedRelease[] = [];

  const result = await runNodeUpdate(dir, {
    targetVersion: '1.2.3',
    prepareReplacement: async (release, context) => {
      releases.push(release);
      contexts.push(context);
      return replacement;
    },
    ...makeHooks(log),
  });

  assert.deepEqual(result, { ok: true, previousVersion: '1.0.0', targetVersion: '1.2.3', upgraded: true, pid: 4242 });
  assert.deepEqual(calls, ['commit:4242']);
  assert.equal(releases[0]?.version, '1.2.3');
  assert.ok(contexts[0]?.attemptId);
  assert.equal(contexts[0]?.previousVersion, '1.0.0');
  assert.equal(contexts[0]?.targetVersion, '1.2.3');
  assert.deepEqual(log.shutdownPids, [4242]);
  assert.deepEqual(log.draining, [true]);
  const current = await readCurrentRelease(dir);
  assert.equal(current?.version, '1.2.3');
  assert.equal(current?.entries['entryPath'], releases[0]?.entries['entryPath']);
  assert.equal(current?.entries['cliBinDir'], releases[0]?.entries['cliBinDir']);
  assert.equal(await readBlockedRelease(dir), null);
});

test('performUpdate: normalizes targetVersion (v prefix/whitespace) for directory names and results', async (t) => {
  const dir = useTempDir(t, 'helmx-update-');
  const result = await runNodeUpdate(dir, { targetVersion: ' v2.0.1 ', pid: 100 });
  assert.equal(result.targetVersion, '2.0.1');
  assert.ok(result.upgraded);
  assert.equal((await readCurrentRelease(dir))?.version, '2.0.1');
});

test('performUpdate: no-op on same version unless force is set (no staging or draining)', async (t) => {
  const dir = useTempDir(t, 'helmx-update-');
  const log = makeLog();
  let staged = 0;
  const result = await runNodeUpdate(dir, {
    targetVersion: '1.0.0',
    stageExtractor: async (s, v) => {
      staged += 1;
      return fakeExtractor(s, v);
    },
    ...makeHooks(log),
  });
  assert.deepEqual(result, { ok: true, previousVersion: '1.0.0', targetVersion: '1.0.0', upgraded: false });
  assert.equal(staged, 0);
  assert.equal(log.draining.length, 0);
});

test('performUpdate: rejects downgrades unless force=true', async (t) => {
  const dir = useTempDir(t, 'helmx-update-');
  await assert.rejects(() => runNodeUpdate(dir, { targetVersion: '0.9.0' }), UpgradeRejectedError);
  const result = await runNodeUpdate(dir, { targetVersion: '0.9.0', force: true, pid: 7 });
  assert.equal(result.upgraded, true);
});

test('performUpdate: rejects failed version during cooldown unless force=true or cooldown expired', async (t) => {
  const dir = useTempDir(t, 'helmx-update-');
  await writeBlockedRelease(dir, { version: '1.5.0', reason: 'canary crashed', at: new Date().toISOString() });
  await assert.rejects(() => runNodeUpdate(dir, { targetVersion: '1.5.0' }), /cooldown/);
  assert.equal((await runNodeUpdate(dir, { targetVersion: '1.5.0', force: true, pid: 8 })).upgraded, true);

  const dir2 = useTempDir(t, 'helmx-update-');
  await writeBlockedRelease(dir2, { version: '1.5.0', reason: 'old failure', at: new Date(Date.now() - 31 * 60 * 1000).toISOString() });
  assert.equal((await runNodeUpdate(dir2, { targetVersion: '1.5.0', pid: 9 })).upgraded, true);
});

test('performUpdate: drain gate allows upgrade once in-flight exec count drops to zero before timeout', async (t) => {
  const dir = useTempDir(t, 'helmx-update-');
  const log = makeLog(2);
  setTimeout(() => { log.execCount.value = 0; }, 100).unref();
  const result = await runNodeUpdate(dir, { targetVersion: '1.1.0', drainTimeoutMs: 10_000, pid: 55, ...makeHooks(log) });
  assert.equal(result.upgraded, true);
  assert.equal(log.draining[0], true);
  assert.equal(log.shutdownPids.length, 1);
});

test('performUpdate: drain timeout aborts upgrade, releases drain gate, and leaves state untouched', async (t) => {
  const dir = useTempDir(t, 'helmx-update-');
  await writeCurrentRelease(dir, { version: '1.0.0', updatedAt: new Date().toISOString(), entries: { entryPath: '/old/dist/cli.js' } });
  const log = makeLog(3);
  let prepared = 0;
  await assert.rejects(
    () =>
      performUpdate(dir, NODE_SPEC, {
        targetVersion: '1.1.0',
        drainTimeoutMs: 150,
        stageExtractor: fakeExtractor,
        prepareReplacement: async () => {
          prepared += 1;
          return makeReplacement(1).replacement;
        },
        ...makeHooks(log),
      }),
    /timed out draining/,
  );
  assert.equal(prepared, 0, 'drain failure must not enter prepare');
  assert.deepEqual(log.draining, [true, false], 'drain gate must be released');
  assert.deepEqual(log.shutdownPids, []);
  assert.equal((await readCurrentRelease(dir))?.version, '1.0.0');
});

test('performUpdate: commit failure aborts replacement, restores current, writes blocked, and releases drain gate', async (t) => {
  const dir = useTempDir(t, 'helmx-update-');
  const originalCurrent = {
    version: '1.0.0',
    updatedAt: '2026-01-01T00:00:00.000Z',
    entries: { entryPath: '/old/dist/cli.js', cliBinDir: '/old/node_modules/.bin' },
  };
  await writeCurrentRelease(dir, originalCurrent);
  const log = makeLog();
  const { replacement, calls } = makeReplacement(321, { commitError: new Error('activate handshake timeout') });

  await assert.rejects(
    () => runNodeUpdate(dir, { targetVersion: '1.4.0', prepareReplacement: async () => replacement, ...makeHooks(log) }),
    /rolled back[\s\S]*activate handshake timeout/,
  );
  assert.deepEqual(calls, ['commit:321', 'abort:321'], 'commit failure must abort replacement');
  assert.deepEqual(await readCurrentRelease(dir), originalCurrent, 'current.json must be restored');
  const blocked = await readBlockedRelease(dir);
  assert.equal(blocked?.version, '1.4.0');
  assert.match(blocked?.reason ?? '', /activate handshake timeout/);
  assert.deepEqual(log.draining, [true, false], 'drain gate must be released on failure');
  assert.deepEqual(log.shutdownPids, []);
  await assert.rejects(() => runNodeUpdate(dir, { targetVersion: '1.4.0' }), /cooldown/);
});

test('performUpdate: when prepareReplacement throws, current remains unchanged, blocked is written, and drain gate is released', async (t) => {
  const dir = useTempDir(t, 'helmx-update-');
  await writeCurrentRelease(dir, { version: '1.0.0', updatedAt: new Date().toISOString(), entries: { entryPath: '/old/dist/cli.js' } });
  const log = makeLog();
  await assert.rejects(
    () =>
      runNodeUpdate(dir, {
        targetVersion: '2.0.0',
        prepareReplacement: async () => { throw new Error('replacement daemon register failed'); },
        ...makeHooks(log),
      }),
    /replacement daemon register failed/,
  );
  assert.equal((await readCurrentRelease(dir))?.version, '1.0.0');
  assert.equal((await readBlockedRelease(dir))?.version, '2.0.0');
  assert.deepEqual(log.draining, [true, false]);
});

test('performUpdate: defaults target version to latest when omitted', async (t) => {
  const dir = useTempDir(t, 'helmx-update-');
  const result = await runNodeUpdate(dir, { fetchFn: makeRegistryFetch('1.9.0').fetchFn, pid: 77 });
  assert.equal(result.targetVersion, '1.9.0');
  assert.equal(result.upgraded, true);
});

test('performUpdate: enforces cross-process upgrade lock exclusion', async (t) => {
  const dir = useTempDir(t, 'helmx-update-');
  let unblock: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => { unblock = resolve; });
  let enteredPrepare = 0;
  const first = runNodeUpdate(dir, {
    targetVersion: '1.2.0',
    prepareReplacement: async () => {
      enteredPrepare += 1;
      await gate;
      return makeReplacement(11).replacement;
    },
  });
  const deadline = Date.now() + 5_000;
  while (enteredPrepare === 0 && Date.now() < deadline) await delay(20);
  assert.equal(enteredPrepare, 1, 'first upgrade should have entered lock-protected prepare phase');
  await assert.rejects(() => runNodeUpdate(dir, { targetVersion: '1.3.0' }), /upgrade already in progress/);
  unblock?.();
  assert.equal((await first).upgraded, true);
  assert.equal((await runNodeUpdate(dir, { targetVersion: '1.3.0', currentVersion: '1.2.0', pid: 12 })).upgraded, true);
});

test('performUpdate: failure in clearBlockedRelease before commit aborts without calling commit and releases drain gate', async (t) => {
  const dir = useTempDir(t, 'helmx-update-');
  await writeCurrentRelease(dir, { version: '1.0.0', updatedAt: new Date().toISOString(), entries: { entryPath: '/old/dist/cli.js' } });
  const log = makeLog();
  const { replacement, calls } = makeReplacement(888);

  await assert.rejects(
    () =>
      runNodeUpdate(dir, {
        targetVersion: '1.6.0',
        prepareReplacement: async () => {
          await fs.mkdir(path.join(dir, 'update-blocked.json'), { recursive: true });
          return replacement;
        },
        ...makeHooks(log),
      }),
    (error: unknown) => {
      const msg = error instanceof Error ? error.message : String(error);
      assert.match(msg, /commit failed/);
      assert.match(msg, /update-blocked\.json/, 'error should report the failing path');
      return true;
    },
  );
  assert.deepEqual(calls, ['abort:888'], 'pre-commit failure must abort without calling commit');
  assert.equal((await readCurrentRelease(dir))?.version, '1.0.0', 'current.json must be restored');
  assert.deepEqual(log.draining, [true, false], 'drain gate must be released on failure');
  assert.deepEqual(log.shutdownPids, [], 'must not schedule shutdown');
});

test('performUpdate: no fallible fs operations after commit succeed so blocked cleanup never causes false failures', async (t) => {
  const dir = useTempDir(t, 'helmx-update-');
  const log = makeLog();
  const { replacement, calls } = makeReplacement(889);
  const result = await runNodeUpdate(dir, { targetVersion: '1.6.0', prepareReplacement: async () => replacement, ...makeHooks(log) });
  assert.equal(result.upgraded, true);
  assert.equal(result.pid, 889);
  assert.deepEqual(calls, ['commit:889']);
  assert.deepEqual(log.shutdownPids, [889]);
  assert.equal(await readBlockedRelease(dir), null, 'blocked record should be cleared before commit');
});

test('performUpdate: corrupt current.json throws explicitly and never triggers draining or fakes success', async (t) => {
  const dir = useTempDir(t, 'helmx-update-');
  await fs.writeFile(path.join(dir, 'current.json'), '{corrupted', 'utf8');
  const log = makeLog();
  await assert.rejects(
    () => performUpdate(dir, NODE_SPEC, { targetVersion: '1.6.0', stageExtractor: fakeExtractor, prepareReplacement: async () => makeReplacement(1).replacement, ...makeHooks(log) }),
    /current\.json is corrupt/,
  );
  assert.equal(log.draining.length, 0, 'snapshot read precedes draining; must not enter draining state');
});

test('performUpdate: always releases drain gate in finally even if getActiveExecCount throws', async (t) => {
  const dir = useTempDir(t, 'helmx-update-');
  const log = makeLog();
  await assert.rejects(
    () =>
      runNodeUpdate(dir, {
        targetVersion: '1.6.0',
        ...makeHooks(log),
        getActiveExecCount: () => { throw new Error('counter crash'); },
      }),
    /counter crash/,
  );
  assert.deepEqual(log.draining, [true, false], 'drain gate must be released even when callback throws');
});

test('performUpdate: surfaces both prepare failure and blocked-write failure together', async (t) => {
  const dir = useTempDir(t, 'helmx-update-');
  const log = makeLog();
  await assert.rejects(
    () =>
      runNodeUpdate(dir, {
        targetVersion: '1.6.0',
        prepareReplacement: async () => {
          await fs.mkdir(path.join(dir, 'update-blocked.json'), { recursive: true });
          throw new Error('replacement daemon register failed');
        },
        ...makeHooks(log),
      }),
    (error: unknown) => {
      const msg = error instanceof Error ? error.message : String(error);
      assert.match(msg, /replacement daemon register failed/);
      assert.match(msg, /write blocked record failed/, 'writeBlockedRelease failure must not be swallowed');
      return true;
    },
  );
  assert.deepEqual(log.draining, [true, false]);
});

test('performUpdate: propagates force to staging so same-version update reinstalls', async (t) => {
  const dir = useTempDir(t, 'helmx-update-');
  const first = await stageRelease(dir, '1.0.0', undefined, { stageExtractor: fakeExtractor });
  let extractorRuns = 0;
  const result = await runNodeUpdate(dir, {
    targetVersion: '1.0.0',
    force: true,
    stageExtractor: async (stagingDir, version) => {
      extractorRuns += 1;
      return fakeExtractor(stagingDir, version);
    },
    pid: 66,
  });
  assert.equal(result.upgraded, true, 'forced same-version update should reinstall and upgrade');
  assert.equal(extractorRuns, 1, 'force must bypass .complete cache');
  const current = await readCurrentRelease(dir);
  assert.equal(current?.version, '1.0.0');
  assert.notEqual(current?.entries['entryPath'], first.entries['entryPath'], 'current.json should point to new candidate entry');
});

it.for([
  {
    label: 'UpgradeCommitUnconfirmedError skips abort/rollback/blocked and leaves current and drain gate active',
    pid: 990,
    unconfirmed: true,
    expectedCalls: ['commit:990'],
    expectedCurrent: '2.5.0',
    expectedBlocked: null,
    expectedDraining: [true],
    expectedShutdown: [990],
  },
  {
    label: 'ordinary commit error still performs full rollback',
    pid: 991,
    unconfirmed: false,
    expectedCalls: ['commit:991', 'abort:991'],
    expectedCurrent: '1.0.0',
    expectedBlocked: '2.5.0',
    expectedDraining: [true, false],
    expectedShutdown: [],
  },
])('performUpdate: $label', async ({ pid, unconfirmed, expectedCalls, expectedCurrent, expectedBlocked, expectedDraining, expectedShutdown }, t) => {
  const dir = useTempDir(t, 'helmx-update-');
  await writeCurrentRelease(dir, { version: '1.0.0', updatedAt: '2026-01-01T00:00:00.000Z', entries: { entryPath: '/old/dist/cli.js' } });
  const log = makeLog();
  const commitError = unconfirmed
    ? new UpgradeCommitUnconfirmedError('activate ACK timeout (candidate may already be committed upstream)')
    : new Error('activate handshake timeout');
  const { replacement, calls } = makeReplacement(pid, { commitError });

  await assert.rejects(
    () => runNodeUpdate(dir, { targetVersion: '2.5.0', prepareReplacement: async () => replacement, ...makeHooks(log) }),
    (error: unknown) => {
      const err = error as Error & { cause?: unknown };
      if (unconfirmed) {
        assert.match(err.message, /replacement was activated, but confirmation was unconfirmed/);
        assert.doesNotMatch(err.message, /rollback to 1\.0\.0|rolled back/);
        assert.equal(err.cause, commitError, 'original unconfirmed error should be preserved as cause');
      } else {
        assert.match(err.message, /commit failed and rolled back to 1\.0\.0/);
      }
      return true;
    },
  );
  assert.deepEqual(calls, expectedCalls);
  assert.equal((await readCurrentRelease(dir))?.version, expectedCurrent);
  assert.equal((await readBlockedRelease(dir))?.version ?? null, expectedBlocked);
  assert.deepEqual(log.draining, expectedDraining);
  assert.deepEqual(log.shutdownPids, expectedShutdown);
});

// ---------------------------------------------------------------------------
// 6b. withUpdateLock stale-PID recovery & shared cooldown / dist-tag / hub-switch
// ---------------------------------------------------------------------------

test('withUpdateLock: recovers confirmed-dead stale PID locks, rejects live locks, and preserves corrupt locks', async (t) => {
  const dir = useTempDir(t, 'helmx-update-lock-');
  const lockPath = path.join(dir, 'upgrade.lock');
  // 1. Stale lock left behind by a SIGKILLed process (dead PID): auto-recovered instead of deadlocking forever.
  await fs.writeFile(lockPath, '999999999 dead-owner-uuid\n', 'utf8');
  let ran = false;
  await withUpdateLock(
    dir,
    async () => {
      ran = true;
    },
    { isAlive: (pid) => pid === process.pid },
  );
  assert.equal(ran, true, 'dead-PID stale upgrade.lock must be recovered');
  assert.equal(rawFs.existsSync(lockPath), false, 'lock must be removed after normal release');

  // 2. Live PID holding the lock: rejected with UpgradeRejectedError and preserved untouched.
  const liveContent = `${process.pid} live-owner-uuid\n`;
  await fs.writeFile(lockPath, liveContent, 'utf8');
  await assert.rejects(
    () => withUpdateLock(dir, async () => undefined),
    (error: unknown) => error instanceof UpgradeRejectedError && /upgrade already in progress/.test(error.message),
  );
  assert.equal(await fs.readFile(lockPath, 'utf8'), liveContent, 'live lock file must stay untouched');
  await fs.rm(lockPath, { force: true });

  // 3. Empty/corrupt lock file: rejected fail-closed with UpgradeRejectedError and preserved untouched.
  await fs.writeFile(lockPath, '', 'utf8');
  await assert.rejects(
    () => withUpdateLock(dir, async () => undefined),
    (error: unknown) => error instanceof UpgradeRejectedError && /upgrade already in progress/.test(error.message),
  );
  assert.equal(rawFs.existsSync(lockPath), true, 'corrupt/empty lock must not be silently deleted');
  await fs.rm(lockPath, { force: true });

  // 4. `onError` keeps the errno code and the full core diagnostic (here: which break marker to remove
  //    by hand when the stale lock was cleared but its marker could not be deleted).
  await fs.writeFile(lockPath, '999999999 dead-owner-uuid\n', 'utf8');
  const realRm = fs.rm;
  fs.rm = (async (file: Parameters<typeof fs.rm>[0], options?: Parameters<typeof fs.rm>[1]) => {
    if (String(file).endsWith('.stale')) throw Object.assign(new Error('EBUSY: stubbed unlink failure'), { code: 'EBUSY' });
    await realRm(file, options);
  }) as typeof fs.rm;
  t.onTestFinished(async () => {
    fs.rm = realRm;
    for (const name of await fs.readdir(dir)) {
      if (name.endsWith('.stale')) await fs.rm(path.join(dir, name), { force: true });
    }
  });
  await assert.rejects(
    () => withUpdateLock(dir, async () => undefined, { isAlive: (pid) => pid === process.pid }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(
        error.message,
        new RegExp(
          `^failed to create upgrade lock \\(.*upgrade\\.lock\\): EBUSY: stubbed unlink failure .*; ` +
            `stale lock removed but the break marker cannot be deleted \\(.*upgrade\\.lock\\.\\d+\\.[0-9a-f-]+\\.stale\\); ` +
            `acquirers will keep waiting for it while pid ${process.pid} is alive; remove it manually$`,
        ),
      );
      return true;
    },
  );
  assert.equal(rawFs.existsSync(lockPath), false, 'stale lock was removed before the marker cleanup failed');
});

test('isBlockedVersionActive, remainingBlockedCooldownMs, resolveBlockedCooldownMs, and assertDistTag enforce shared policy boundaries', async (t) => {
  const now = new Date('2026-11-20T12:00:00Z');
  const blocked = { version: '1.2.0', at: '2026-11-20T11:50:00Z' };
  const cooldownCases: Array<[{ version: string; at: string } | null, string, boolean, number]> = [
    [blocked, '1.2.0', true, 20 * 60_000],
    [blocked, '1.3.0', false, 0],
    [{ ...blocked, at: '2026-11-20T11:30:00Z' }, '1.2.0', false, 0],
    [{ ...blocked, at: 'not-a-date' }, '1.2.0', true, 30 * 60_000],
    // Future clock skew caps at cooldownMs rather than locking out beyond cooldown.
    [{ version: '1.2.0', at: '2026-11-20T14:00:00Z' }, '1.2.0', true, 30 * 60_000],
    [null, '1.2.0', false, 0],
  ];
  for (const [rec, ver, active, remain] of cooldownCases) {
    assert.equal(isBlockedVersionActive(rec, ver, now), active);
    assert.equal(remainingBlockedCooldownMs(rec, ver, now), remain);
  }

  const cooldownDir = useTempDir(t, 'helmx-cooldown-err-');
  await writeBlockedRelease(cooldownDir, { version: '1.2.0', reason: 'canary crashed', at: new Date().toISOString() });
  await assert.rejects(
    () =>
      performUpdate(cooldownDir, NODE_SPEC, {
        currentVersion: '1.0.0',
        targetVersion: '1.2.0',
        stageExtractor: fakeExtractor,
        prepareReplacement: async () => makeReplacement(1234).replacement,
      }),
    (error: unknown) =>
      error instanceof UpgradeCooldownError &&
      error instanceof UpgradeRejectedError &&
      error.version === '1.2.0' &&
      error.retryAfterMs > 0 &&
      error.retryAfterMs <= 30 * 60_000,
  );

  assert.equal(resolveBlockedCooldownMs({}), 30 * 60_000);
  assert.equal(resolveBlockedCooldownMs({ HELMX_UPGRADE_BLOCK_COOLDOWN_MS: '5000' }), 5000);
  for (const bad of ['0', '-1']) {
    assert.throws(() => resolveBlockedCooldownMs({ HELMX_UPGRADE_BLOCK_COOLDOWN_MS: bad }), /invalid HELMX_UPGRADE_BLOCK_COOLDOWN_MS/);
  }
  assert.equal(assertDistTag('latest'), 'latest');
  assert.equal(assertDistTag('beta-1.0'), 'beta-1.0');
  for (const bad of ['1.2.3', '../evil']) assert.throws(() => assertDistTag(bad), UpgradeRejectedError);
});

test('assertListenUrlMatches and commitAndSwitchHubRelease enforce URL parity and rollback-before-restart order', async (t) => {
  assertListenUrlMatches('http://127.0.0.1:3202', { host: '127.0.0.1', port: 3202 });
  assertListenUrlMatches('http://127.0.0.1:3202', { host: '0.0.0.0', port: 3202 });
  assertListenUrlMatches('http://127.0.0.1:3202', { host: '::', port: 3202 });
  assertListenUrlMatches('http://[::1]:3202', { host: '::1', port: 3202 });
  assert.throws(() => assertListenUrlMatches('http://10.0.0.9:3202', { host: '127.0.0.1', port: 3202 }), /launch configuration expects/);
  assert.throws(() => assertListenUrlMatches('http://127.0.0.1:9999', { host: '127.0.0.1', port: 3202 }), /launch configuration expects/);
  assert.throws(() => assertListenUrlMatches('ftp://127.0.0.1:3202', { host: '127.0.0.1', port: 3202 }), /not http\(s\)/);
  assert.throws(() => assertListenUrlMatches('not-a-url', { host: '127.0.0.1', port: 3202 }), /not parseable/);

  const dir = useTempDir(t, 'helmx-hub-switch-')
  const previous: CurrentReleaseRecord = {
    version: '1.0.0',
    updatedAt: '2026-01-01T00:00:00.000Z',
    entries: { entryPath: '/releases/1.0.0/start.mjs' },
  };
  await writeCurrentRelease(dir, previous);
  const seenVersionsAtStart: string[] = [];

  await assert.rejects(
    () =>
      commitAndSwitchHubRelease({
        root: dir,
        targetVersion: '1.1.0',
        targetEntryPath: '/releases/1.1.0/start.mjs',
        previousRecord: previous,
        shouldStart: true,
        restartPreviousOnRollback: true,
        startRelease: async ({ version }) => {
          const onDisk = await readCurrentRelease(dir);
          seenVersionsAtStart.push(`${version}@disk:${onDisk?.version ?? 'none'}`);
          if (version === '1.1.0') throw new Error('listen URL mismatch');
          return { pid: 9001 };
        },
        formatRestored: (started, prev) => `rolled back to ${prev.version} (pid ${started.pid})`,
      }),
    /rolled back to 1\.0\.0 \(pid 9001\)/,
  );
  // Target ran with 1.1.0 committed; rollback restored 1.0.0 BEFORE restarting previous release.
  assert.deepEqual(seenVersionsAtStart, ['1.1.0@disk:1.1.0', '1.0.0@disk:1.0.0']);
  assert.deepEqual(await readCurrentRelease(dir), previous);
  assert.equal((await readBlockedRelease(dir))?.version, '1.1.0');
});

test('commitAndSwitchHubRelease: clearBlockedRelease failure after target startup warns without rolling back, and catch clearBlockedRelease failure never masks startError', async (t) => {
  const previous: CurrentReleaseRecord = {
    version: '1.0.0',
    updatedAt: '2026-01-01T00:00:00.000Z',
    entries: { entryPath: '/releases/1.0.0/start.mjs' },
  };
  const baseOpts = {
    targetVersion: '1.1.0',
    targetEntryPath: '/releases/1.1.0/start.mjs',
    previousRecord: previous,
    shouldStart: true,
    restartPreviousOnRollback: true,
  };

  // 1. After startRelease succeeds, failing clearBlockedRelease logs a warning and keeps the started release.
  const dir1 = useTempDir(t, 'helmx-hub-switch-clearwarn-');
  await writeCurrentRelease(dir1, previous);
  // Force fs.rm(update-blocked.json, { force: true }) without recursive:true to throw EISDIR.
  await fs.mkdir(path.join(dir1, 'update-blocked.json', 'lock-dir'), { recursive: true });
  const phases: string[] = [];
  const logs1: string[] = [];
  const outcome = await commitAndSwitchHubRelease({
    ...baseOpts,
    root: dir1,
    onLog: (msg) => logs1.push(msg),
    startRelease: async ({ phase }) => {
      phases.push(phase);
      return { pid: 7777 };
    },
  });
  assert.deepEqual(outcome.started, { pid: 7777 });
  assert.deepEqual(phases, ['target'], 'must NOT attempt rollback restart after target started');
  assert.equal((await readCurrentRelease(dir1))?.version, '1.1.0', 'current.json must stay at target');
  assert.ok(logs1.some((l) => l.includes('warning:') && l.includes('update-blocked.json')));

  // 2. Inside catch(startError), when onStartError returns keep_committed/Error, failing clearBlockedRelease must NOT mask startError.
  const dir2 = useTempDir(t, 'helmx-hub-switch-mask-');
  await fs.mkdir(path.join(dir2, 'update-blocked.json', 'lock-dir'), { recursive: true });
  const logs2: string[] = [];
  const raceErr = new Error('concurrent hub already running');
  await assert.rejects(
    () =>
      commitAndSwitchHubRelease({
        ...baseOpts,
        root: dir2,
        onLog: (msg) => logs2.push(msg),
        startRelease: async () => {
          throw new Error('original start error');
        },
        onStartError: () => raceErr,
      }),
    (err: unknown) => err === raceErr,
  );
  assert.equal((await readCurrentRelease(dir2))?.version, '1.1.0');
  assert.ok(logs2.some((l) => l.includes('warning:') && l.includes('update-blocked.json')));
});

// ---------------------------------------------------------------------------
// 6c. Shared invariants: one strict-SemVer gate and one lexical path-containment rule
// ---------------------------------------------------------------------------

test('isPathInside / resolveRelativeInside / resolveInsideRelease: component-boundary containment with explicit rejections', () => {
  const root = path.resolve('/releases/1.0.0/uuid');
  assert.equal(isPathInside(root, root), true);
  assert.equal(isPathInside(root, path.join(root, 'start.mjs')), true);
  assert.equal(isPathInside(root, path.join(root, 'node_modules', 'dep', 'index.js')), true);
  assert.equal(isPathInside(root, `${root}-other/start.mjs`), false, 'a string-prefix sibling is not inside');
  assert.equal(isPathInside(root, path.resolve('/releases/1.0.0')), false, 'a parent is not inside');

  // Root paths ending in path.sep (`/` on POSIX, `C:\` on win32) must contain their children.
  const fsRoot = path.parse(root).root;
  assert.equal(isPathInside(fsRoot, fsRoot), true);
  assert.equal(isPathInside(fsRoot, path.join(fsRoot, 'var', 'helmx')), true);

  // Consumer-declared entries: relative only, absolute is a contract violation even when it points inside.
  assert.equal(resolveRelativeInside(root, 'start.mjs', 'entry'), path.join(root, 'start.mjs'));
  assert.equal(resolveRelativeInside(root, path.join('node_modules', '.bin', 'helmx'), 'bin'), path.join(root, 'node_modules', '.bin', 'helmx'));
  assert.throws(() => resolveRelativeInside(root, '', 'entry'), /entry is not a non-empty string/);
  assert.throws(() => resolveRelativeInside(root, path.join('..', 'outside.js'), 'entry'), /entry escapes staging directory/);
  assert.throws(() => resolveRelativeInside(root, path.join(root, 'start.mjs'), 'entry'), /entry is absolute, expected relative/);

  // Recorded entries (update-ready.json / .complete markers): relative or absolute, but never outside the release.
  assert.equal(resolveInsideRelease(root, 'start.mjs', 'payload entry path'), path.join(root, 'start.mjs'));
  assert.equal(resolveInsideRelease(root, path.join(root, 'start.mjs'), 'payload entry path'), path.join(root, 'start.mjs'));
  assert.throws(() => resolveInsideRelease(root, '', 'payload entry path'), /payload entry path must be a non-empty path/);
  assert.throws(() => resolveInsideRelease(root, path.join('..', 'other', 'start.mjs'), 'payload entry path'), /payload entry path escapes the release directory/);
  assert.throws(() => resolveInsideRelease(root, '/etc/passwd', 'payload entry path'), /payload entry path escapes the release directory/);
});

test('assertInstallIsolation: nesting in either direction is rejected while prefix siblings are separate trees', async (t) => {
  const base = useTempDir(t, 'helmx-isolation-')
  const root = path.join(base, 'helmx-root');
  assert.doesNotThrow(() => assertInstallIsolation(root, path.join(base, 'helmx-root-data'), {}), 'a string-prefix sibling is not nested');
  assert.doesNotThrow(() => assertInstallIsolation(root, undefined, {}), 'a default data dir outside the root is fine');
  assert.throws(() => assertInstallIsolation(root, path.join(root, 'data'), {}), /must not overlap/);
  assert.throws(() => assertInstallIsolation(path.join(base, 'helmx-root-data', 'releases'), base, {}), /must not overlap/);

  // Filesystem root overlaps everything.
  assert.throws(() => assertInstallIsolation(path.parse(base).root, path.join(base, 'data'), {}), /must not overlap/);

  // Symlink / junction into the other tree must be rejected even when nested subdirs do not exist yet.
  const realData = path.join(base, 'real-data');
  await fs.mkdir(realData, { recursive: true });
  const linkToData = path.join(base, 'link-to-data');
  await fs.symlink(realData, linkToData, 'junction');
  assert.throws(() => assertInstallIsolation(path.join(linkToData, 'install-sub'), realData, {}), /must not overlap/);

  // Dangling symlink pointing into the other tree must also be resolved and rejected.
  const danglingIntoData = path.join(base, 'dangling-into-data');
  await fs.symlink(path.join(realData, 'not-created-yet'), danglingIntoData, 'junction');
  assert.throws(() => assertInstallIsolation(path.join(danglingIntoData, 'releases'), realData, {}), /must not overlap/);

  // Symlink loop must fail explicitly rather than hanging or masking containment.
  const loopA = path.join(base, 'loop-a');
  const loopB = path.join(base, 'loop-b');
  await fs.symlink(loopB, loopA, 'junction');
  await fs.symlink(loopA, loopB, 'junction');
  assert.throws(() => assertInstallIsolation(path.join(loopA, 'releases'), realData, {}), /symlink/);
});

test('every env-io version boundary rejects through assertStrictSemver (staging input, Hub payload, hub.pid, update-ready.json)', async (t) => {
  const invalid = (error: unknown): boolean => error instanceof UpgradeRejectedError && /invalid SemVer version \(version\): "1\.0"/.test(error.message);
  await assert.rejects(
    () => stageHubRelease({ root: '/nonexistent-root', pkgName: '@fake/hub-payload', version: '1.0', dataDir: '/nonexistent-data' }),
    invalid,
    'stageHubRelease validates its target version before touching the filesystem',
  );

  const dir = useTempDir(t, 'helmx-semver-gate-')
  const pidRecord = { pid: 4242, version: '1.0.0', entryPath: '/releases/1.0.0/start.mjs', port: 3202, startedAt: '2026-01-01T00:00:00.000Z' };
  await assert.rejects(() => writeHubPidRecord(dir, { ...pidRecord, version: '1.0' }), invalid);
  await assert.rejects(
    () => writeUpdateReady(dir, { version: '1.0', entryPath: 'start.mjs', releaseDir: '/releases/1.0/uuid', tag: 'latest', stagedAt: '2026-01-01T00:00:00.000Z' }),
    invalid,
  );
  // On disk, the same rejection surfaces as record corruption (never as "absent").
  await fs.writeFile(hubPidPath(dir), JSON.stringify({ ...pidRecord, version: 'v1.0.0' }), 'utf8');
  await assert.rejects(() => readHubPidRecord(dir), (error: Error) => /hub\.pid is corrupt/.test(error.message) && /invalid SemVer version/.test(error.message));
  await fs.writeFile(updateReadyPath(dir), JSON.stringify({ version: 'latest', entryPath: 'start.mjs', releaseDir: '/r', tag: 'latest', stagedAt: 'x' }), 'utf8');
  await assert.rejects(() => readUpdateReady(dir), /update-ready\.json is corrupt/);
  await writeHubPidRecord(dir, pidRecord);
  assert.deepEqual(await readHubPidRecord(dir), pidRecord);
});

// ---------------------------------------------------------------------------
// 7. runNpm timeout process-group kill: npm lifecycle descendants must not remain orphaned
// ---------------------------------------------------------------------------

test('runNpm timeout kills entire process group so descendant processes cannot keep writing to staging', async (t) => {
  if (process.platform === 'win32') return; // POSIX process group semantics; win32 relies on taskkill /T
  const dir = useTempDir(t, 'npm-group-kill-');
  const heartbeat = path.join(dir, 'beat.txt');
  const grandPidFile = path.join(dir, 'grand.pid');
  const runnerScript = path.join(dir, 'runner.cjs');
  await fs.writeFile(
    runnerScript,
    [
      "const fs = require('node:fs');",
      "const { spawn } = require('node:child_process');",
      "const g = spawn(process.execPath, ['-e', " +
        JSON.stringify(
          "const fs=require('node:fs');" +
            "setInterval(()=>fs.appendFile(process.argv[1],'.',()=>{}),50);" +
            "setInterval(()=>{},1000);",
        ) +
        ", process.argv[2]], { stdio: 'ignore' });",
      "fs.writeFileSync(process.argv[3], String(g.pid));",
      "setInterval(() => {}, 1000);",
    ].join('\n'),
    'utf8',
  );
  await fs.writeFile(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: 'npm-group-hold',
      private: true,
      scripts: { hold: `node ${runnerScript} ${JSON.stringify(heartbeat)} ${JSON.stringify(grandPidFile)}` },
    }),
    'utf8',
  );
  t.onTestFinished(async () => {
    const pid = Number((await fs.readFile(grandPidFile, 'utf8').catch(() => '')).trim());
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already dead
      }
    }
  });

  const npmPromise = runNpm(['run', 'hold'], dir, 1_500);
  const deadline = Date.now() + 1_400;
  for (;;) {
    const exists = await fs.readFile(grandPidFile, 'utf8').then(
      () => true,
      () => false,
    );
    if (exists) break;
    if (Date.now() > deadline) throw new Error('npm run did not spawn descendant process before deadline (fixture failed)');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  await assert.rejects(() => npmPromise, /timed out/);

  const rawPid = await fs.readFile(grandPidFile, 'utf8');
  const grandPid = Number(rawPid.trim());
  assert.ok(Number.isInteger(grandPid) && grandPid > 0, `invalid descendant pid: ${rawPid}`);
  const isAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  let alive = isAlive(grandPid);
  for (let i = 0; i < 40 && alive; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    alive = isAlive(grandPid);
  }
  assert.equal(alive, false, 'descendant process must be killed with its process group on timeout without leaving orphans');
});

test('resolveNpmCommand: POSIX honors PATH first and falls back beside execPath/realpath; win32 locates npm-cli.js beside execPath without shell fallback', () => {
  const darwinSymlinkTarget = '/opt/homebrew/Cellar/node/24.12.0/libexec/lib/node_modules/npm/bin/npm-cli.js';
  const stdCliJs = '/usr/local/lib/node_modules/npm/bin/npm-cli.js';
  const cellarRealNode = '/opt/homebrew/Cellar/node/24.12.0/bin/node';
  const cellarLibexecCliJs = '/opt/homebrew/Cellar/node/24.12.0/libexec/lib/node_modules/npm/bin/npm-cli.js';
  const siblingHit = 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js';
  const parentHit = 'C:\\tools\\node_modules\\npm\\bin\\npm-cli.js';

  const cases: Array<[Parameters<typeof resolveNpmCommand>[0], ReturnType<typeof resolveNpmCommand>]> = [
    // 1. POSIX with npm present on PATH -> honors PATH precedence.
    [
      { platform: 'linux', env: { PATH: '/custom/bin:/usr/bin:/bin' }, existsSync: (p) => p === '/custom/bin/npm' },
      { command: 'npm', args: [] },
    ],
    [
      {
        platform: 'darwin',
        env: { PATH: '/opt/homebrew/bin:/usr/bin:/bin' },
        existsSync: (p) => p === '/opt/homebrew/bin/npm',
      },
      { command: 'npm', args: [] },
    ],
    // 2. POSIX minimal PATH (e.g. launchd): sibling npm symlink resolving to npm-cli.js executes via execPath.
    [
      {
        platform: 'darwin',
        execPath: '/opt/homebrew/bin/node',
        env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
        existsSync: (p) => p === '/opt/homebrew/bin/npm' || p === darwinSymlinkTarget,
        realpathSync: (p) => (p === '/opt/homebrew/bin/npm' ? darwinSymlinkTarget : p),
      },
      { command: '/opt/homebrew/bin/node', args: [darwinSymlinkTarget] },
    ],
    // 3. POSIX minimal PATH: falls back to ../lib/node_modules/npm/bin/npm-cli.js beside execPath.
    [
      {
        platform: 'linux',
        execPath: '/usr/local/bin/node',
        env: { PATH: '/usr/bin:/bin' },
        existsSync: (p) => p === stdCliJs,
        realpathSync: (p) => p,
      },
      { command: '/usr/local/bin/node', args: [stdCliJs] },
    ],
    // 4. POSIX minimal PATH: non-JS sibling wrapper script skipped and realpath(execPath) libexec wins.
    [
      {
        platform: 'darwin',
        execPath: '/opt/homebrew/bin/node',
        env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
        existsSync: (p) => p === '/opt/homebrew/bin/npm' || p === cellarLibexecCliJs,
        realpathSync: (p) => (p === '/opt/homebrew/bin/node' ? cellarRealNode : p),
      },
      { command: '/opt/homebrew/bin/node', args: [cellarLibexecCliJs] },
    ],
    // 5. POSIX when neither PATH nor execPath siblings match -> falls back to bare npm.
    [
      {
        platform: 'linux',
        execPath: '/missing/bin/node',
        env: { PATH: '/usr/bin:/bin' },
        existsSync: () => false,
        realpathSync: (p) => p,
      },
      { command: 'npm', args: [] },
    ],
    [
      { platform: 'win32', execPath: 'C:\\Program Files\\nodejs\\node.exe', existsSync: (p) => p === siblingHit },
      { command: 'C:\\Program Files\\nodejs\\node.exe', args: [siblingHit] },
    ],
    [
      { platform: 'win32', execPath: 'C:\\tools\\bin\\node.exe', existsSync: (p) => p === parentHit },
      { command: 'C:\\tools\\bin\\node.exe', args: [parentHit] },
    ],
  ];
  for (const [opts, expected] of cases) assert.deepEqual(resolveNpmCommand(opts), expected);
  assert.throws(
    () => resolveNpmCommand({ platform: 'win32', execPath: 'C:\\missing\\node.exe', existsSync: () => false }),
    /npm-cli\.js/,
  );
});

test('ensureNodeExecDirInPath: appends dirname(execPath) when missing, avoids duplicates, and preserves Windows Path casing', () => {
  type Case = [Record<string, string>, { platform: NodeJS.Platform; execPath: string }, string, string, boolean?];
  const cases: Case[] = [
    [
      { PATH: '/usr/bin:/bin', FOO: 'bar' },
      { platform: 'darwin', execPath: '/opt/homebrew/bin/node' },
      'PATH',
      '/usr/bin:/bin:/opt/homebrew/bin',
    ],
    [
      { PATH: '/usr/bin:/opt/homebrew/bin/:/bin' },
      { platform: 'darwin', execPath: '/opt/homebrew/bin/node' },
      'PATH',
      '/usr/bin:/opt/homebrew/bin/:/bin',
    ],
    [{}, { platform: 'linux', execPath: '/usr/local/bin/node' }, 'PATH', '/usr/local/bin'],
    [
      { Path: 'C:\\Windows\\System32' },
      { platform: 'win32', execPath: 'C:\\Program Files\\nodejs\\node.exe' },
      'Path',
      'C:\\Windows\\System32;C:\\Program Files\\nodejs',
      true,
    ],
    [
      { Path: 'C:\\Program Files\\nodejs\\;C:\\Windows\\System32' },
      { platform: 'win32', execPath: 'c:\\program files\\nodejs\\node.exe' },
      'Path',
      'C:\\Program Files\\nodejs\\;C:\\Windows\\System32',
    ],
  ];
  for (const [env, opts, key, expected, forbidUpperPath] of cases) {
    const out = ensureNodeExecDirInPath(env, opts);
    assert.equal(out[key], expected);
    if (env['FOO']) assert.equal(out['FOO'], env['FOO']);
    if (forbidUpperPath) assert.equal(Object.hasOwn(out, 'PATH'), false);
  }
});

test('runControlledProcess: enforces per-stream tail-retaining output cap and kills full process tree on timeout', async (t) => {
  const dir = useTempDir(t, 'controlled-proc-');

  // 1. Per-stream output cap retains exact trailing diagnostic bytes without unbounded buffering.
  const noisy = await runControlledProcess(
    process.execPath,
    [
      '-e',
      "process.stdout.write('A'.repeat(2000) + 'TAIL_OUT'); process.stderr.write('B'.repeat(2000) + 'TAIL_ERR');",
    ],
    { cwd: dir, timeoutMs: 10_000, maxOutputChars: 32 },
  );
  assert.equal(noisy.code, 0);
  assert.equal(noisy.timedOut, false);
  assert.equal(noisy.stdoutTruncated, true);
  assert.equal(noisy.stderrTruncated, true);
  assert.equal(noisy.stdout.length, 32);
  assert.equal(noisy.stderr.length, 32);
  assert.ok(noisy.stdout.endsWith('TAIL_OUT'), `stdout must preserve trailing marker: ${noisy.stdout}`);
  assert.ok(noisy.stderr.endsWith('TAIL_ERR'), `stderr must preserve trailing marker: ${noisy.stderr}`);

  // 2. Timeout terminates child + grandchild holding stdio open without hanging or leaking orphans.
  if (process.platform !== 'win32') {
    const grandPidFile = path.join(dir, 'grand.pid');
    const runner = path.join(dir, 'spawn-grand.cjs');
    await fs.writeFile(
      runner,
      [
        "const fs = require('node:fs');",
        "const { spawn } = require('node:child_process');",
        "const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'inherit'] });",
        "fs.writeFileSync(process.argv[2], String(g.pid));",
        "process.stdout.write('BEFORE_TIMEOUT\\n');",
        "setInterval(() => {}, 1000);",
      ].join('\n'),
      'utf8',
    );
    t.onTestFinished(async () => {
      const pid = Number((await fs.readFile(grandPidFile, 'utf8').catch(() => '')).trim());
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // already dead
        }
      }
    });

    const pending = runControlledProcess(process.execPath, [runner, grandPidFile], {
      cwd: dir,
      timeoutMs: 800,
    });
    const waitDeadline = Date.now() + 700;
    let rawPid = '';
    while (Date.now() < waitDeadline) {
      rawPid = await fs.readFile(grandPidFile, 'utf8').catch(() => '');
      if (rawPid.trim().length > 0) break;
      await delay(20);
    }
    const result = await pending;
    assert.equal(result.timedOut, true);
    assert.equal(result.code, -1);
    assert.ok(result.stdout.includes('BEFORE_TIMEOUT'));

    if (rawPid.trim().length === 0) {
      rawPid = await fs.readFile(grandPidFile, 'utf8').catch(() => '');
    }
    const grandPid = Number(rawPid.trim());
    assert.ok(Number.isInteger(grandPid) && grandPid > 0, `descendant pid file must be written before timeout (got ${JSON.stringify(rawPid)})`);
    let alive = true;
    for (let i = 0; i < 50 && alive; i += 1) {
      try {
        process.kill(grandPid, 0);
        await delay(20);
      } catch {
        alive = false;
      }
    }
    assert.equal(alive, false, 'grandchild holding inherited stdio must be killed on timeout');
  }
});

test('stopHubViaControlChannel returns no_control_record on ENOENT and throws on corrupt hub-control.json', async (t) => {
  const dir = useTempDir(t, 'hub-switch-control-');

  const missing = await stopHubViaControlChannel({ dataDir: dir });
  assert.equal(missing.stopped, false);
  if (!missing.stopped) assert.equal(missing.reason, 'no_control_record');

  await fs.writeFile(hubControlRecordPath(dir), '{not-valid-json', 'utf8');
  await assert.rejects(() => stopHubViaControlChannel({ dataDir: dir }), /corrupt/);
});

test('stopHubViaControlChannel validates wrapper/control PID relationship and refuses unverified killProcessTree escalation', async (t) => {
  const controlPid = 55_501;
  const wrapperPid = 55_500;
  const openControl = async (dir: string, instanceId: string, onStop: () => Promise<void> = async () => {}) => {
    const endpoint = controlEndpoint(dir, instanceId, HUB_CONTROL_PRODUCT);
    const server = createControlServer({
      endpoint,
      instanceId,
      onStatus: () => ({ pid: controlPid, state: 'serving', version: '1.0.0' }),
      onStop,
    });
    await server.listening;
    t.onTestFinished(() => server.close());
    await atomicWriteJson(
      hubControlRecordPath(dir),
      { instanceId, endpoint, pid: controlPid, version: '1.0.0', port: 3202, startedAt: new Date().toISOString() },
      { mode: 0o600 },
    );
  };

  const dir = useTempDir(t, 'hub-switch-ctrl-verify-');
  let stopInvoked = 0;
  await openControl(dir, '7'.repeat(32), async () => {
    stopInvoked += 1;
  });

  // 1. Mismatched options.pid (neither controlPid nor its direct parent) is rejected before sending stop.
  const mismatch = await stopHubViaControlChannel({
    dataDir: dir,
    pid: 99_999,
    readParentPid: async () => 1,
    isAlive: () => true,
  });
  assert.equal(mismatch.stopped, false);
  if (!mismatch.stopped) assert.equal(mismatch.reason, 'control_rejected');
  assert.equal(stopInvoked, 0, 'mismatched pid must not send stop to unrelated control endpoint');

  // 2. Two-level wrapper (ppid === options.pid) passes, times out, and fails closed if expectedStartTime is missing or mismatched.
  const killedPids: number[] = [];
  const baseEscalation = {
    pid: wrapperPid,
    stopTimeoutMs: 50,
    escalationWaitMs: 50,
    escalateOnTimeout: true,
    readParentPid: async (p: number) => (p === controlPid ? wrapperPid : null),
    killTree: (p: number) => {
      killedPids.push(p);
    },
  };
  await assert.rejects(
    () => stopHubViaControlChannel({ ...baseEscalation, dataDir: dir, isAlive: () => true }),
    /no \/proc start-time proof/,
  );
  assert.deepEqual(killedPids, [] as number[], 'must not call killProcessTree without expectedStartTime proof');
  assert.equal(stopInvoked, 1);

  // Re-open server for startTime mismatch (PID reuse) and valid match checks.
  const dir2 = useTempDir(t, 'hub-switch-ctrl-verify2-');
  await openControl(dir2, '7'.repeat(32));

  // PID reused between initial check (returns 100) and timeout escalation check (returns 200).
  let checks = 0;
  await assert.rejects(
    () =>
      stopHubViaControlChannel({
        ...baseEscalation,
        dataDir: dir2,
        expectedStartTime: 100,
        isAlive: () => true,
        readStartTime: async () => (++checks === 1 ? 100 : 200),
      }),
    /pid was likely reused/,
  );
  assert.deepEqual(killedPids, [] as number[], 'must not call killProcessTree when startTime changes before escalation');

  // Matching startTime on escalation calls killTree(wrapperPid) and settles.
  await openControl(dir2, '8'.repeat(32));
  let alive3 = true;
  const escalatedRes = await stopHubViaControlChannel({
    ...baseEscalation,
    dataDir: dir2,
    expectedStartTime: 100,
    escalationWaitMs: 200,
    isAlive: () => alive3,
    readStartTime: async () => 100,
    killTree: (p) => {
      killedPids.push(p);
      alive3 = false;
    },
  });
  assert.deepEqual(escalatedRes, { stopped: true, pid: wrapperPid, escalated: true });
  assert.deepEqual(killedPids, [wrapperPid]);
});

test('waitForHubListenLine: a dead Hub exit detail that lands after the death observation is reported, an absent one stays absent within the bound', async (t) => {
  const root = useTempDir(t, 'hub-listen-exit-detail-');
  const logFile = hubLogPath(root);
  await fs.mkdir(path.dirname(logFile), { recursive: true });
  await fs.writeFile(logFile, '[fake-payload] crashing on start\n', 'utf8');
  const base = { timeoutMs: 10_000, pollMs: 20, expectedPort: 3999 };

  // Detail already known when the pid is observed dead: reported immediately, together with the bounded tail.
  let knownStart = Date.now();
  await assert.rejects(
    () => waitForHubListenLine(logFile, 0, 424242, () => false, { ...base, exitDetail: () => '(code=3 signal=null)' }),
    (error: unknown) => {
      assert.match(String((error as Error).message), /exited before reporting readiness \(code=3 signal=null\) \(no "Helmx Hub: " listen line\)/);
      assert.match(String((error as Error).message), /--- .*hub\.log last 40 lines ---\n\[fake-payload\] crashing on start/);
      return true;
    },
  );
  assert.ok(Date.now() - knownStart < 500, 'a known exit detail must not be waited for');

  // Detail in flight (Windows: `isAlive` flips one tick before the `exit` event): picked up once it lands.
  let probes = 0;
  await assert.rejects(
    () =>
      waitForHubListenLine(logFile, 0, 424242, () => false, {
        ...base,
        exitDetail: () => (++probes <= 3 ? null : '(code=3 signal=null)'),
      }),
    /exited before reporting readiness \(code=3 signal=null\)/,
  );

  // Detail never arrives: the error stays honest (no invented code) and the wait is bounded.
  const absentStart = Date.now();
  await assert.rejects(
    () => waitForHubListenLine(logFile, 0, 424242, () => false, { ...base, exitDetailWaitMs: 150, exitDetail: () => null }),
    /exited before reporting readiness \(no "Helmx Hub: " listen line\)/,
  );
  const absentElapsed = Date.now() - absentStart;
  assert.ok(absentElapsed >= 120 && absentElapsed < 2_000, `absent detail must be waited for about the bound only (actual ${absentElapsed}ms)`);
});
});
