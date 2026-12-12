/**
 * Activity heartbeat writer (`activity-heartbeat.ts`): the process-private file the running Hub
 * maintains for the launcher's update busy-gate. Covers the write discipline — immediate initial
 * write, periodic refresh, the synchronous idle→busy transition rewrite (the race-bounding
 * guarantee), stop-time removal, and best-effort failure handling (never throws, reports through
 * the sink, recovers on the next tick).
 */
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { describe, it, test } from 'vitest';
import type { HubActivityCounts, HubActivityFile } from '@helmx/protocol';
import { useTempDir, waitFor } from '@helmx/test-kit/node';
import { hubActivityFilePath, startActivityHeartbeat } from '../src/activity-heartbeat.js';
import { emptyCounts } from './helpers/hub-test-env.js';

const IDLE: HubActivityCounts = emptyCounts();
const BUSY: HubActivityCounts = { ...IDLE, activeConversations: 1 };

const parseFile = async (file: string): Promise<HubActivityFile> =>
  JSON.parse(await fsp.readFile(file, 'utf8')) as HubActivityFile;

describe('activity heartbeat writer', () => {
  test('hubActivityFilePath places the heartbeat at the data dir root', () => {
    assert.equal(hubActivityFilePath('/data'), path.join('/data', 'hub-activity.json'));
  });

  it('writes a complete record immediately on start and refreshes periodically', async (t) => {
    const dir = useTempDir(t, 'helmx-activity-hb-');
    let counts = { ...IDLE };
    const heart = startActivityHeartbeat({
      file: hubActivityFilePath(dir),
      port: 3202,
      snapshot: () => counts,
      subscribeBusyEntered: () => () => undefined,
      intervalMs: 60,
    });
    t.onTestFinished(() => heart.stop());

    const file = hubActivityFilePath(dir);
    const first = await parseFile(file);
    assert.equal(first.schema, 1);
    assert.equal(first.pid, process.pid);
    assert.equal(first.ppid, process.ppid);
    assert.equal(first.port, 3202);
    assert.ok(first.updatedAt <= Date.now() + 1_000);
    assert.deepEqual(first.counts, IDLE);
    if (process.platform === 'linux') assert.ok(typeof first.startTime === 'number' && first.startTime > 0);

    counts = { ...BUSY };
    await waitFor(async () => (await parseFile(file)).counts.activeConversations === 1, { timeoutMs: 5_000 });

    await heart.stop();
    await assert.rejects(fsp.readFile(file));
    await heart.stop();
  });

  it('rewrites synchronously on the idle→busy transition (before any reader can act)', async (t) => {
    const dir = useTempDir(t, 'helmx-activity-hb-');
    const file = hubActivityFilePath(dir);
    let counts: HubActivityCounts = { ...IDLE };
    let listener: (() => void) | undefined;
    const heart = startActivityHeartbeat({
      file,
      port: 3202,
      snapshot: () => counts,
      subscribeBusyEntered: (l) => {
        listener = l;
        return () => { listener = undefined; };
      },
      intervalMs: 3_600_000,
    });
    t.onTestFinished(() => heart.stop());

    await parseFile(file);
    counts = { activeConversations: 2, activeCompactions: 1, queuedConversations: 0, settlingConversations: 0 };
    assert.ok(listener !== undefined, 'busy transition listener must be subscribed');
    const transition = listener!;
    transition();
    const record = await parseFile(file);
    assert.equal(record.counts.activeConversations, 2);
    assert.equal(record.counts.activeCompactions, 1);
    assert.ok(record.updatedAt >= Date.now() - 1_000, 'transition write carries a current timestamp');

    await heart.stop();
    transition();
    await assert.rejects(fsp.readFile(file));
  });

  it('never throws on write failures: reports through the sink and recovers on the next tick', async (t) => {
    const root = useTempDir(t, 'helmx-activity-hb-');
    const dir = path.join(root, 'failure');
    const file = hubActivityFilePath(dir);
    const failures: unknown[] = [];
    const heart = startActivityHeartbeat({
      file,
      port: 3202,
      snapshot: () => ({ ...IDLE }),
      subscribeBusyEntered: () => () => undefined,
      intervalMs: 60,
      onWriteError: (error) => { failures.push(error); },
    });
    t.onTestFinished(() => heart.stop());

    await fsp.rm(dir, { recursive: true, force: true });
    await fsp.writeFile(dir, 'occupied by a file');
    await waitFor(() => failures.length > 0, { timeoutMs: 5_000 });
    await fsp.rm(dir, { force: true });
    await waitFor(
      async () => parseFile(file).then(() => true, () => false),
      { timeoutMs: 5_000 },
    );
    await heart.stop();
  });
});
