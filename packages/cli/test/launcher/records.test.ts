/** State-record domain tests: layout/env resolution, pid/launch validation, CAS removal, precedence, current.json, and health URL. */
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'vitest';
import { useTempDir } from '@helmx/test-kit/node';
import {
  assertDistTag, hubPidPath, isBlockedVersionActive, parseLinuxStartTime, persistableLaunchConfig,
  readCurrentRelease, readHubPidRecord, readProcessStartTime, removeHubPidRecordIfMatch,
  resolveBlockedCooldownMs, resolveEffectiveLaunchConfig, writeCurrentRelease, writeHubPidRecord,
} from '@helmx/env-io';
import { readCurrentEntry } from '../../src/launcher/current.js';
import { assertInstallIsolation, resolveRegistryUrlForEnv } from '@helmx/env-io/hub-payload';
import { defaultHubDataDir, resolveInstallRoot, resolvePayloadPackageName } from '../../src/launcher/layout.js';
import { hubHealthUrl } from '../../src/launcher/health.js';
import { assertUsageError } from './fixtures.js';

test('hub.pid round-trips and rejects invalid shapes explicitly', async (t) => {
  const root = useTempDir(t, 'helmx-launcher-pid-');
  assert.equal(await readHubPidRecord(root), null);
  const record = { pid: 12345, version: '1.2.3', entryPath: '/opt/releases/1.2.3/uuid/node_modules/@helmx/hub/start.mjs', port: 3202, host: '127.0.0.1', dataDir: '/home/u/.helmx', startedAt: '2026-01-01T00:00:00.000Z' };
  await writeHubPidRecord(root, record);
  assert.deepEqual(await readHubPidRecord(root), record);
  for (const [override, re] of [[{ pid: 0 }, /pid.*positive integer/], [{ version: 'not-semver' }, /invalid SemVer/], [{ port: 99999 }, /integer port/], [{ startTime: -1 }, /startTime.*non-negative integer/]] as const) {
    await assert.rejects(writeHubPidRecord(root, { ...record, ...override }), re);
  }
  const withStart = { ...record, startTime: 123456 };
  await writeHubPidRecord(root, withStart);
  assert.deepEqual(await readHubPidRecord(root), withStart);
  writeFileSync(hubPidPath(root), '{corrupt', 'utf8');
  await assert.rejects(readHubPidRecord(root), /hub\.pid is corrupt/);
});

test('Linux /proc start time parsing counts fields after the comm segment only', async () => {
  assert.equal(parseLinuxStartTime(`1234 (node) R ${Array.from({ length: 18 }, (_, i) => i + 1).join(' ')} 424242 18\n`), 424242);
  assert.equal(parseLinuxStartTime(`7 (weird ) name) S ${Array.from({ length: 18 }, () => 0).join(' ')} 99\n`), 99);
  assert.equal(parseLinuxStartTime('no-stat-line'), null);
  assert.equal(parseLinuxStartTime('1 (init) S not enough fields'), null);
  const live = await readProcessStartTime(process.pid);
  if (process.platform === 'linux') assert.ok(typeof live === 'number' && live >= 0); else assert.equal(live, null);
});

test('removeHubPidRecordIfMatch only removes an unchanged record (compare-and-swap)', async (t) => {
  const root = useTempDir(t, 'helmx-launcher-pidcas-');
  const record = { pid: 4711, version: '1.0.0', entryPath: '/x/start.mjs', port: 3202, startedAt: '2026-01-01T00:00:00.000Z' };
  await writeHubPidRecord(root, record);
  await writeHubPidRecord(root, { ...record, pid: 4712 });
  assert.equal(await removeHubPidRecordIfMatch(root, record), false);
  assert.ok((await readHubPidRecord(root)) !== null);
  assert.equal(await removeHubPidRecordIfMatch(root, { ...record, pid: 4712 }), true);
  assert.equal(await readHubPidRecord(root), null);
});

test('blocked cooldown boundaries: unparseable timestamps keep blocking', () => {
  const now = new Date('2026-01-01T12:00:00Z'), blocked = { version: '1.0.0', reason: 'r', at: '2026-01-01T11:00:00Z' };
  for (const [b, ms, expected] of [[blocked, 61 * 60_000, true], [blocked, 60 * 60_000, false], [blocked, 59 * 60_000, false], [{ ...blocked, at: 'garbage' }, 60_000, true]] as const) {
    assert.equal(isBlockedVersionActive(b, '1.0.0', now, ms), expected);
  }
});

test('launch configuration precedence: flags > env > saved > defaults; web-dist false handling', () => {
  assert.deepEqual(resolveEffectiveLaunchConfig({
    flags: { port: 4001, host: '0.0.0.0', dataDir: '/d/flags' },
    env: { HELMX_PORT: '4002', HELMX_HOST: '127.0.0.2', HELMX_DATA_DIR: '/d/env' },
    saved: { port: 4003, host: '127.0.0.3', dataDir: '/d/saved', model: 'm-saved' },
  }), { port: 4001, host: '0.0.0.0', dataDir: '/d/flags', model: 'm-saved' });
  assert.deepEqual(resolveEffectiveLaunchConfig({ env: { HELMX_PORT: '4002', HELMX_DATA_DIR: '/d/env' }, saved: null }), { port: 4002, host: '127.0.0.1', dataDir: '/d/env' });
  assert.deepEqual(resolveEffectiveLaunchConfig({ env: {} }), { port: 3202, host: '127.0.0.1' });
  assert.throws(() => resolveEffectiveLaunchConfig({ env: { HELMX_PORT: 'abc' } }), /HELMX_PORT/);
  assert.deepEqual(resolveEffectiveLaunchConfig({ env: { HELMX_WEB_DIST_DIR: 'false' } }), { port: 3202, host: '127.0.0.1', webDistDir: 'false' });
  assert.deepEqual(resolveEffectiveLaunchConfig({ env: { HELMX_WEB_DIST_DIR: '/w/dist' } }), { port: 3202, host: '127.0.0.1', webDistDir: '/w/dist' });
  assert.deepEqual(persistableLaunchConfig({ port: 5, host: 'h', dataDir: '/d' }), { port: 5, host: 'h', dataDir: '/d' });
});

test('current entry access: engine record shape, entryPath extraction, explicit failures', async (t) => {
  const root = useTempDir(t, 'helmx-launcher-current-');
  await assertUsageError(readCurrentEntry(root), 'no_release_installed');
  const entryPath = path.join(root, 'releases/1.2.3/uuid/node_modules/@fake/hub-payload/start.mjs');
  await writeCurrentRelease(root, { version: '1.2.3', updatedAt: '2026-01-01T00:00:00.000Z', entries: { entryPath } });
  const current = await readCurrentEntry(root);
  assert.deepEqual([current.version, current.entryPath, current.record.entries], ['1.2.3', entryPath, { entryPath }]);
  await writeCurrentRelease(root, { version: '1.2.3', updatedAt: '2026-01-01T00:00:00.000Z', entries: { hub: entryPath } });
  await assert.rejects(readCurrentEntry(root), /entries\.entryPath is missing or invalid/);
  assert.equal((await readCurrentRelease(root))?.entries['hub'], entryPath);
});

test('layout helpers: dist-tag, install root, registry, package name, cooldown env, isolation, and health URL', (t) => {
  assert.throws(() => assertDistTag('1.2.3'), /looks like a version, not a dist-tag/);
  for (const bad of ['foo bar', '../evil']) assert.throws(() => assertDistTag(bad), /invalid dist-tag/);
  assert.equal(assertDistTag('beta-1.0'), 'beta-1.0');

  assert.equal(resolveInstallRoot({ HELMX_HUB_INSTALL_ROOT: '/opt/hub' }), path.resolve('/opt/hub'));
  assert.equal(resolveInstallRoot({ HELMX_HUB_INSTALL_ROOT: '/opt/hub/' }), path.resolve('/opt/hub'));
  assert.equal(resolveInstallRoot({}), path.join(os.homedir(), '.helmx-hub'));
  assert.equal(resolveRegistryUrlForEnv({}, 'https://registry.example.com/'), 'https://registry.example.com');
  assert.equal(resolveRegistryUrlForEnv({ HELMX_NPM_REGISTRY: 'https://mirror.example.com' }), 'https://mirror.example.com');
  assert.throws(() => resolveRegistryUrlForEnv({}, 'ftp://bad'), /invalid npm registry URL/);
  assert.equal(resolvePayloadPackageName({}), '@helmx/hub');
  assert.equal(resolvePayloadPackageName({ HELMX_PAYLOAD_PACKAGE: '@acme/payload' }), '@acme/payload');
  assert.throws(() => resolvePayloadPackageName({ HELMX_PAYLOAD_PACKAGE: 'not a name' }), /invalid payload package name/);
  assert.equal(resolveBlockedCooldownMs({}), 30 * 60_000);
  assert.equal(resolveBlockedCooldownMs({ HELMX_UPGRADE_BLOCK_COOLDOWN_MS: '5000' }), 5000);
  assert.throws(() => resolveBlockedCooldownMs({ HELMX_UPGRADE_BLOCK_COOLDOWN_MS: '-1' }), /invalid HELMX_UPGRADE_BLOCK_COOLDOWN_MS/);
  assert.equal(defaultHubDataDir({}), path.join(os.homedir(), '.helmx'));
  assert.equal(defaultHubDataDir({ HELMX_DATA_DIR: '/data/helmx' }), path.resolve('/data/helmx'));

  const root = useTempDir(t, 'helmx-launcher-isol-');
  assert.throws(() => assertInstallIsolation(root, path.join(root, 'data'), {}), /must not overlap/);
  assert.equal(assertInstallIsolation(root, path.join(path.dirname(root), 'helmx-data-elsewhere'), {}), undefined);
  assert.throws(() => assertInstallIsolation(root, undefined, { HELMX_DATA_DIR: path.join(root, 'nested') }), /must not overlap/);
  const dataDir = path.join(root, 'userdata'), installInside = path.join(dataDir, 'programs/helmx-hub');
  mkdirSync(installInside, { recursive: true });
  assert.throws(() => assertInstallIsolation(installInside, dataDir, {}), /must not overlap/);

  for (const [host, expected] of [
    [undefined, 'http://127.0.0.1:3202/api/auth/status'], ['0.0.0.0', 'http://127.0.0.1:3202/api/auth/status'],
    ['::', 'http://127.0.0.1:3202/api/auth/status'], ['[::]', 'http://127.0.0.1:3202/api/auth/status'],
    ['::1', 'http://[::1]:3202/api/auth/status'], ['[::1]', 'http://[::1]:3202/api/auth/status'],
    ['192.168.1.10', 'http://192.168.1.10:3202/api/auth/status'],
  ] as const) assert.equal(hubHealthUrl(3202, host), expected);
});
