/** Activity reader validation matrix: fail-closed binding chain in `readHubActivityGate` + count formatting. */
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { test } from 'vitest';
import { useTempDir, type CleanupRegistrar } from '@helmx/test-kit/node';
import { readProcessStartTime, type HubPidRecord } from '../../src/launcher/records.js';
import { describeActivityCounts, readHubActivityGate } from '../../src/launcher/activity.js';
import { captureIo, cleanupPid, spawnAlienProcess, startFakeControlServer } from './fixtures.js';

const LINUX_PROC_SKIP = 'the pid start-time identity proof requires Linux /proc (readProcessStartTime is null elsewhere)';
const idleCounts = () => ({ activeConversations: 0, activeCompactions: 0, queuedConversations: 0, settlingConversations: 0 });
const baseRecord = (pid: number, startTime: number | undefined, port = 3202): HubPidRecord => ({
  pid, launchId: 'test-launch', version: '1.0.0', entryPath: '/nowhere/start.mjs', port, startedAt: new Date().toISOString(),
  ...(startTime !== undefined ? { startTime } : {}),
});
const writeActivity = (dir: string, rec: Record<string, unknown>) => fsp.writeFile(path.join(dir, 'hub-activity.json'), `${JSON.stringify(rec)}\n`);
const makeHeartbeat = (pid: number, startTime: number | null, overrides: Record<string, unknown> = {}) => ({
  schema: 1, launchId: 'test-launch', pid, ppid: process.pid, port: 3202, startTime, updatedAt: Date.now(), counts: idleCounts(), ...overrides,
});
async function spawnTracked(t: CleanupRegistrar) {
  const pid = spawnAlienProcess();
  t.onTestFinished(() => cleanupPid(pid));
  const startTime = await readProcessStartTime(pid);
  assert.ok(startTime !== null);
  return { pid, startTime };
}

test('a fully bound idle heartbeat passes the gate', async (t) => {
  if (process.platform !== 'linux') t.skip(LINUX_PROC_SKIP);
  const dir = useTempDir(t, 'helmx-activity-');
  const w = await spawnTracked(t);
  await writeActivity(dir, makeHeartbeat(w.pid, w.startTime));
  assert.deepEqual(await readHubActivityGate(baseRecord(w.pid, w.startTime), dir, captureIo().io), { kind: 'idle' });
});

test('busy counts surface verbatim in the gate verdict', async (t) => {
  if (process.platform !== 'linux') t.skip(LINUX_PROC_SKIP);
  const dir = useTempDir(t, 'helmx-activity-');
  const w = await spawnTracked(t);
  const counts = { activeConversations: 1, activeCompactions: 2, queuedConversations: 3, settlingConversations: 4 };
  await writeActivity(dir, makeHeartbeat(w.pid, w.startTime, { counts }));
  const gate = await readHubActivityGate(baseRecord(w.pid, w.startTime), dir, captureIo().io);
  assert.ok(gate.kind === 'busy');
  assert.deepEqual(gate.counts, counts);
  assert.equal(describeActivityCounts(gate.counts), '1 active conversation, 2 compactions, 3 queued, 4 settling');
});

test('a two-level writer binds through ppid (payload wrapper layout)', async (t) => {
  if (process.platform !== 'linux') t.skip(LINUX_PROC_SKIP);
  const dir = useTempDir(t, 'helmx-activity-');
  const [wrapper, hub] = await Promise.all([spawnTracked(t), spawnTracked(t)]);
  await writeActivity(dir, makeHeartbeat(hub.pid, hub.startTime, { ppid: wrapper.pid }));
  assert.deepEqual(await readHubActivityGate(baseRecord(wrapper.pid, wrapper.startTime), dir, captureIo().io), { kind: 'idle' });
});

test('every broken link in the chain is unknown, never idle or busy', async (t) => {
  if (process.platform !== 'linux') t.skip(LINUX_PROC_SKIP);
  const dir = useTempDir(t, 'helmx-activity-');
  const [w, foreign] = await Promise.all([spawnTracked(t), spawnTracked(t)]);
  const record = baseRecord(w.pid, w.startTime), io = captureIo().io, valid = makeHeartbeat(w.pid, w.startTime);

  const assertUnknown = async (rec: HubPidRecord, d: string, pattern?: RegExp, label?: string) => {
    const gate = await readHubActivityGate(rec, d, io);
    assert.ok(gate.kind === 'unknown', `${label ?? 'case'} got ${gate.kind}`);
    if (pattern) assert.match(gate.detail, pattern, label);
  };

  await assertUnknown({ ...record, startTime: undefined }, dir, /start-time proof/, 'noProof');
  await assertUnknown({ ...record, startTime: w.startTime + 1 }, dir, /fails its start-time proof/, 'reused');
  await assertUnknown(record, path.join(dir, 'empty'), /missing or unreadable/, 'missing');
  await fsp.writeFile(path.join(dir, 'hub-activity.json'), '{not-json');
  await assertUnknown(record, dir, /missing or unreadable/, 'garbage');

  for (const [label, mutation, pattern] of [
    ['schema', { schema: 2 }, undefined],
    ['missing settling', { counts: { activeConversations: 0, activeCompactions: 0, queuedConversations: 0 } }, undefined],
    ['negative count', { counts: { ...idleCounts(), activeCompactions: -1 } }, undefined],
    ['port zero', { port: 0 }, undefined], ['non-integer pid', { pid: 1.5 }, undefined],
    ['wrong port', { port: 9999 }, /reports port 9999/],
    ['foreign writer', { pid: foreign.pid, ppid: foreign.pid }, /neither the recorded hub process/],
    ['writer startTime mismatch', { startTime: w.startTime + 7 }, /writer pid .* fails its start-time proof/],
  ] as Array<[string, Record<string, unknown>, RegExp | undefined]>) {
    await writeActivity(dir, { ...valid, ...mutation });
    await assertUnknown(record, dir, pattern, label);
  }

  const revived = await spawnTracked(t);
  const revivedRecord = baseRecord(revived.pid, revived.startTime);
  cleanupPid(w.pid);
  await new Promise((r) => setTimeout(r, 200));
  await writeActivity(dir, { ...valid, ppid: revived.pid });
  await assertUnknown(revivedRecord, dir, /no longer alive/, 'dead writer');

  const revivedValid = { ...valid, pid: revived.pid, startTime: revived.startTime };
  for (const [label, mutation, pattern] of [
    ['stale', { updatedAt: Date.now() - 60_000 }, /stale/],
    ['future', { updatedAt: Date.now() + 60_000 }, /in the future/],
    ['no writer proof', { startTime: null }, /no writer start-time proof/],
  ] as Array<[string, Record<string, unknown>, RegExp]>) {
    await writeActivity(dir, { ...revivedValid, ...mutation });
    await assertUnknown(revivedRecord, dir, pattern, label);
  }
});

test('a held wrapper can prove the heartbeat launch without /proc', async (t) => {
  const dir = useTempDir(t, 'helmx-activity-held-');
  const { io } = captureIo();
  const record = baseRecord(process.pid, undefined), heartbeat = makeHeartbeat(process.pid, null);
  await writeActivity(dir, heartbeat);
  assert.equal((await readHubActivityGate(record, dir, io)).kind, 'unknown');
  assert.deepEqual(await readHubActivityGate(record, dir, io, { ownsWrapper: true }), { kind: 'idle' });
  await writeActivity(dir, { ...heartbeat, launchId: 'previous-launch' });
  assert.equal((await readHubActivityGate(record, dir, io, { ownsWrapper: true })).kind, 'unknown');
});

test('a detached hub without /proc startTime can verify identity via hub-control.json and still fails closed without it', async (t) => {
  const dir = useTempDir(t, 'helmx-activity-ctrl-');
  const { io } = captureIo();
  const record = baseRecord(process.pid, undefined);
  await writeActivity(dir, makeHeartbeat(process.pid, null));
  const withoutCtrl = await readHubActivityGate(record, dir, io);
  assert.ok(withoutCtrl.kind === 'unknown' && /start-time proof/.test(withoutCtrl.detail));
  await startFakeControlServer(t, dir, { instanceId: 'inst-verify-123', pid: process.pid, port: 3202, state: 'ready' });
  assert.deepEqual(await readHubActivityGate(record, dir, io), { kind: 'idle' });
});
