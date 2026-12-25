import { truncateUtf8 } from '../src/text-lines.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { test, type TestContext } from 'vitest';
import { deferred, sleep } from '@helmx/test-kit';
import { useTempDir } from '@helmx/test-kit/node';
import { killChildProcessTree, waitForChildExit } from '../src/node-shell-config-io.js';
import {
  isProcessAlive, parseLinuxStartTime, readLogFrom, readLogTailBounded,
  readProcessStartTime, waitForPidExit, withCrossProcessFileLock,
} from '../src/process-utils.js';
import { errnoError, escapeRegExp, pathExists, stubFspMethod } from './helpers/fs-fixtures.js';

type LockOpts = Parameters<typeof withCrossProcessFileLock>[2];
const lockNever = (lockPath: string, opts: LockOpts) => withCrossProcessFileLock(lockPath, async () => 'never', opts);
const phaseOnError = (file: string, error: unknown, phase: string) => new Error(`${phase}:${(error as NodeJS.ErrnoException).code}:${path.basename(file)}`);

const stubRmFailures = (t: TestContext, fail: (file: string) => boolean, code: string) =>
  stubFspMethod(t, 'rm', (real) => (async (file, opts) => {
    if (fail(String(file))) throw errnoError(code, `${code}: stubbed unlink failure`);
    await real(file, opts);
  }) as typeof fsp.rm);

const stubMarkerWriteEnospc = (t: TestContext) =>
  stubFspMethod(t, 'writeFile', (real) => (async (file, data, opts) => {
    await real(file, data, opts);
    if (String(file).endsWith('.stale')) throw errnoError('ENOSPC', 'ENOSPC: no space left on device, write');
  }) as typeof fsp.writeFile);

test('parseLinuxStartTime, isProcessAlive, waitForPidExit, and readProcessStartTime enforce liveness & fail-closed rules', async (t) => {
  const fields = Array.from({ length: 25 }, (_, i) => String(100 + i));
  fields[19] = '987654321';
  assert.equal(parseLinuxStartTime(`12345 (my (weird) proc) ${fields.join(' ')}\n`), 987654321);
  assert.deepEqual([parseLinuxStartTime('malformed'), parseLinuxStartTime('123 (ok) S 1 2 3')], [null, null]);

  assert.deepEqual([isProcessAlive(process.pid), isProcessAlive(-1)], [true, false]);
  let checks = 0;
  assert.equal(await waitForPidExit(999999, 500, () => ++checks < 3, 10), true);
  assert.ok(checks >= 3);
  assert.equal(await waitForPidExit(999999, 30, () => true, 10), false);
  const start = await readProcessStartTime(process.pid);
  if (process.platform === 'linux') assert.ok(typeof start === 'number' && Number.isInteger(start) && start >= 0);
  else assert.equal(start, null);

  const realKill = process.kill;
  t.onTestFinished(() => { process.kill = realKill; });
  for (const [code, expected] of [['EIO', true], ['EPERM', true], [null, true], ['ESRCH', false]] as const) {
    process.kill = (() => { throw errnoError(code); }) as typeof process.kill;
    assert.equal(isProcessAlive(process.pid), expected, String(code));
  }
  process.kill = realKill;
  assert.equal(isProcessAlive(process.pid), true);
});

test('waitForChildExit & killChildProcessTree confirm an exit through the ChildProcess handle (bounded, no pid polling)', async (t) => {
  const spawnNode = (source: string) => {
    const child = spawn(process.execPath, ['-e', source], { stdio: 'ignore' });
    // Handle-based safety net: never kill by a pid that may already have been recycled.
    t.onTestFinished(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
    return child;
  };
  const exitedChild = spawnNode('');
  await new Promise<void>((resolve) => exitedChild.once('exit', () => resolve()));
  assert.equal(await waitForChildExit(exitedChild, 10_000), true);

  const liveChild = spawnNode('setInterval(() => {}, 1000)');
  assert.equal(await waitForChildExit(liveChild, 50), false, 'a live child must exhaust the bounded wait with false');
  assert.equal(liveChild.exitCode, null);
  assert.equal(await killChildProcessTree(liveChild, 10_000), true, 'kill + handle wait must confirm the exit');
  assert.ok(liveChild.exitCode !== null || liveChild.signalCode !== null);
  assert.equal(await killChildProcessTree(liveChild, 10_000), true, 'an already exited child is confirmed at once');
});

test('readLogTailBounded and readLogFrom preserve UTF-8 across byte boundaries and rethrow EISDIR', async (t) => {
  const dir = useTempDir(t, 'helmx-env-io-log-');
  const tailFile = path.join(dir, 'app.log');
  await fsp.writeFile(tailFile, `${['前缀'.repeat(500), 'line-a 你好', 'line-b 世界', 'line-c 结束'].join('\n')}\n`, 'utf8');
  const tail = await readLogTailBounded(tailFile, 2, 128);
  assert.ok(tail === 'line-b 世界\nline-c 结束' && !tail.includes('\uFFFD'));
  assert.equal(await readLogTailBounded(path.join(dir, 'missing.log'), 10), '');

  const streamFile = path.join(dir, 'stream.log');
  const payload = '你好世界Helmx🎉end\n';
  await fsp.writeFile(streamFile, payload, 'utf8');
  let offset = 0;
  let collected = '';
  for (let i = 0; i < 20; i += 1) {
    const chunk = await readLogFrom(streamFile, offset, 5);
    if (chunk.text === '' && chunk.offset === offset) break;
    assert.ok(!chunk.text.includes('\uFFFD'));
    collected += chunk.text;
    offset = chunk.offset;
  }
  assert.equal(collected, payload);

  const subDir = path.join(dir, 'dir-as-log');
  await fsp.mkdir(subDir, { recursive: true });
  await assert.rejects(readLogTailBounded(subDir, 10), (e: unknown) => (e as NodeJS.ErrnoException).code === 'EISDIR');
  await assert.rejects(readLogFrom(subDir, 0), (e: unknown) => (e as NodeJS.ErrnoException).code === 'EISDIR');
  assert.deepEqual(await readLogFrom(path.join(dir, 'missing.log'), 0), { text: '', offset: 0 });
});

test('withCrossProcessFileLock: dead-PID recovery, live/corrupt preservation, wx fallback, and concurrent race exclusion', async (t) => {
  const dir = useTempDir(t, 'helmx-env-io-lock-');
  const lockPath = path.join(dir, 'resource.lock');

  await fsp.writeFile(lockPath, '424242 stale-uuid\n', 'utf8');
  const ran = await withCrossProcessFileLock(lockPath, async () => {
    assert.ok((await fsp.readFile(lockPath, 'utf8')).startsWith(`${process.pid} `));
    return 'ok';
  }, { waitMs: 0, isAlive: () => false });
  assert.deepEqual([ran, await pathExists(lockPath)], ['ok', false]);

  await fsp.writeFile(lockPath, `${process.pid} live-uuid\n`, 'utf8');
  await assert.rejects(lockNever(lockPath, { waitMs: 0, isAlive: () => true, onBusy: (p, pid) => new Error(`busy:${pid}:${path.basename(p)}`) }), new RegExp(`busy:${process.pid}:resource\\.lock`));
  assert.equal(await pathExists(lockPath), true);
  await fsp.rm(lockPath, { force: true });

  await fsp.writeFile(lockPath, '', 'utf8');
  await assert.rejects(lockNever(lockPath, { waitMs: 0, onCorrupt: (p) => new Error(`corrupt:${path.basename(p)}`) }), /corrupt:resource\.lock/);
  assert.equal(await pathExists(lockPath), true);

  // Concurrent stale-lock breakers maintain mutual exclusion
  const racePath = path.join(dir, 'race.lock');
  await fsp.writeFile(racePath, '424242 dead-owner\n', 'utf8');
  let [active, maxActive, completed] = [0, 0, 0];
  const results = await Promise.all(
    Array.from({ length: 10 }, (_, idx) =>
      withCrossProcessFileLock(racePath, async () => {
        maxActive = Math.max(maxActive, ++active);
        await sleep(15);
        active -= 1;
        completed += 1;
        return idx;
      }, { waitMs: 10_000, pollMs: 5, isAlive: (pid) => pid === process.pid }),
    ),
  );
  assert.deepEqual([results.length, completed, maxActive, await pathExists(racePath)], [10, 10, 1, false]);

  // Fallback to exclusive wx create when filesystem rejects hard links
  const wxPath = path.join(dir, 'wx.lock');
  const restoreLink = stubFspMethod(t, 'link', () => (async () => { throw errnoError('EXDEV', 'hard links unsupported on this filesystem'); }) as typeof fsp.link);
  const wxRan = await withCrossProcessFileLock(wxPath, async () => {
    assert.ok((await fsp.readFile(wxPath, 'utf8')).startsWith(`${process.pid} `));
    return 'ok';
  }, { waitMs: 0 });
  restoreLink();
  assert.deepEqual([wxRan, await pathExists(wxPath)], ['ok', false]);
  assert.deepEqual((await fsp.readdir(dir)).filter((n) => n.includes('wx.lock')), []);
});

test('withCrossProcessFileLock holder displaced by a stalled stale breaker waits it out, never enters, and re-acquires', async (t) => {
  const dir = useTempDir(t, 'helmx-env-io-lock-stalled-breaker-');
  const lockPath = path.join(dir, 'stalled.lock');
  const deadOwner = '424242 dead-owner\n';
  await fsp.writeFile(lockPath, deadOwner, 'utf8');

  const [breakerConfirmedDead, releaseBreaker, holderSawLiveMarker] = [deferred(), deferred(), deferred()];
  const entered = { breaker: 0, holder: 0 };
  let [active, maxActive] = [0, 0];
  const criticalSection = async (who: 'breaker' | 'holder') => {
    entered[who] += 1;
    maxActive = Math.max(maxActive, ++active);
    await sleep(15);
    active -= 1;
  };

  const breaker = withCrossProcessFileLock(lockPath, () => criticalSection('breaker'), {
    waitMs: 5_000, pollMs: 5, isAlive: (pid) => pid !== 424242,
    beforeStaleRemoval: async () => { breakerConfirmedDead.resolve(); await releaseBreaker.promise; },
  });
  t.onTestFinished(() => releaseBreaker.resolve());
  await breakerConfirmedDead.promise;
  assert.equal(await fsp.readFile(lockPath, 'utf8'), deadOwner);
  assert.equal((await fsp.readdir(dir)).filter((n) => n.endsWith('.stale')).length, 1);
  assert.deepEqual(entered, { breaker: 0, holder: 0 });

  await fsp.rm(lockPath);
  const holder = withCrossProcessFileLock(lockPath, () => criticalSection('holder'), {
    waitMs: 5_000, pollMs: 5, isAlive: (pid) => { holderSawLiveMarker.resolve(); return pid === process.pid; },
  });
  await holderSawLiveMarker.promise;
  assert.deepEqual(entered, { breaker: 0, holder: 0 });

  releaseBreaker.resolve();
  await Promise.all([breaker, holder]);
  assert.deepEqual([entered, maxActive, await pathExists(lockPath)], [{ breaker: 1, holder: 1 }, 1, false]);
  assert.deepEqual((await fsp.readdir(dir)).filter((n) => n.includes('stalled.lock')), []);
});

test('withCrossProcessFileLock never leaves its own break marker or published lock behind silently', async (t) => {
  const dir = useTempDir(t, 'helmx-env-io-lock-marker-hygiene-');
  const lockPath = path.join(dir, 'hygiene.lock');
  const deadOwner = '424242 dead-owner\n';
  const isAlive = (pid: number) => pid === process.pid;
  const staleLeftovers = async () => (await fsp.readdir(dir)).filter((n) => n.endsWith('.stale'));
  const removeLeftovers = async () => { for (const n of await staleLeftovers()) await fsp.rm(path.join(dir, n), { force: true }); };

  // 1. Marker create ENOSPC: partial marker removed, lock untouched, onError receives phase `create`
  await fsp.writeFile(lockPath, deadOwner, 'utf8');
  const restoreWrite = stubMarkerWriteEnospc(t);
  await assert.rejects(lockNever(lockPath, { waitMs: 0, isAlive }), /failed to create stale-lock break marker \(.*\.stale\): ENOSPC: no space left on device, write \(no marker left behind\)$/);
  assert.deepEqual([await staleLeftovers(), await fsp.readFile(lockPath, 'utf8')], [[], deadOwner]);
  await assert.rejects(lockNever(lockPath, { waitMs: 0, isAlive, onError: phaseOnError }), { message: /^create:ENOSPC:hygiene\.lock$/ });
  assert.deepEqual(await staleLeftovers(), []);

  // 2. Create fails and partial marker removal also fails
  const restoreRm2 = stubRmFailures(t, (f) => f.endsWith('.stale'), 'EBUSY');
  await assert.rejects(lockNever(lockPath, { waitMs: 0, ioRetryMs: 40, isAlive, onError: (_f, e) => e as Error }), (err: unknown) => {
    assert.ok(err instanceof Error && (err as NodeJS.ErrnoException).code === 'ENOSPC');
    assert.match(err.message, /^ENOSPC: no space left on device, write/);
    assert.match(err.message, /removing the partially created break marker also failed \(.*\.stale: EBUSY: stubbed unlink failure/);
    assert.match(err.message, new RegExp(`acquirers will keep waiting for that marker while pid ${process.pid} is alive, remove it manually$`));
    return true;
  });
  assert.equal((await staleLeftovers()).length, 1);
  restoreWrite();
  restoreRm2();
  await removeLeftovers();

  // 3. Stale lock removed, marker unlink fails
  const restoreRm3 = stubRmFailures(t, (f) => f.endsWith('.stale'), 'EBUSY');
  await assert.rejects(lockNever(lockPath, { waitMs: 0, ioRetryMs: 40, isAlive }), {
    message: new RegExp(`^stale lock removed but the break marker cannot be deleted \\(.*\\.stale: EBUSY: stubbed unlink failure.*acquirers will keep waiting for it while pid ${process.pid} is alive; remove it manually$`),
  });
  assert.deepEqual([await pathExists(lockPath), (await staleLeftovers()).length], [false, 1]);
  await fsp.writeFile(lockPath, deadOwner, 'utf8');
  await assert.rejects(lockNever(lockPath, { waitMs: 0, ioRetryMs: 40, isAlive, onError: phaseOnError }), { message: /^create:EBUSY:hygiene\.lock$/ });
  restoreRm3();
  await removeLeftovers();

  // 4. Hook failure + marker removal failure
  await fsp.writeFile(lockPath, deadOwner, 'utf8');
  const restoreRm4 = stubRmFailures(t, (f) => f.endsWith('.stale'), 'EBUSY');
  await assert.rejects(lockNever(lockPath, { waitMs: 0, ioRetryMs: 40, isAlive, beforeStaleRemoval: async () => { throw new Error('hook exploded'); } }), {
    message: new RegExp(`^hook exploded; removing the break marker also failed \\(.*\\.stale: EBUSY: stubbed unlink failure \\(transiently locked; still failed after \\d+ retries / \\d+ms\\)\\); acquirers will keep waiting for it while pid ${process.pid} is alive; remove it manually$`),
  });
  assert.equal(await fsp.readFile(lockPath, 'utf8'), deadOwner);
  restoreRm4();
  await removeLeftovers();

  // 5. Post-publish confirmation fails and release rm fails
  await fsp.rm(lockPath, { force: true });
  const liveMarker = `${lockPath}.${process.pid}.live-uuid.stale`;
  await fsp.writeFile(liveMarker, `${process.pid} busy\n`, 'utf8');
  const restoreRm5 = stubRmFailures(t, (f) => f === lockPath, 'EBUSY');
  await assert.rejects(lockNever(lockPath, { waitMs: 0, pollMs: 5, settleGraceMs: 80, ioRetryMs: 40, isAlive }), (err: unknown) => {
    assert.ok(err instanceof Error);
    assert.match(err.message, /^stale-lock recovery is in progress \(.*live-uuid\.stale \(pid \d+, \d+(ms|s|m|h|d) old\)\)/);
    assert.match(err.message, new RegExp(`; releasing the published lock also failed \\(${escapeRegExp(lockPath)} may still carry pid ${process.pid}: EBUSY: stubbed unlink failure`));
    return true;
  });
  assert.ok((await fsp.readFile(lockPath, 'utf8')).startsWith(`${process.pid} `));
  restoreRm5();
  await fsp.rm(lockPath, { force: true });

  // 6. Post-publish release cannot read lock back (EACCES)
  const restoreRead = stubFspMethod(t, 'readFile', (real) => (async (file: Parameters<typeof fsp.readFile>[0], opts: Parameters<typeof fsp.readFile>[1]) => {
    if (String(file) === lockPath) throw errnoError('EACCES', 'EACCES: stubbed permission denied, open');
    return real(file, opts);
  }) as typeof fsp.readFile);
  await assert.rejects(lockNever(lockPath, { waitMs: 0, pollMs: 5, settleGraceMs: 80, ioRetryMs: 40, isAlive }), {
    message: new RegExp(`^stale-lock recovery is in progress \\(.*live-uuid\\.stale.*; releasing the published lock also failed \\(${escapeRegExp(lockPath)} may still carry pid ${process.pid}: EACCES: stubbed permission denied, open \\(transiently locked; still failed after \\d+ retries / \\d+ms\\)\\)$`),
  });
  restoreRead();
  await fsp.rm(liveMarker, { force: true });
});

test('withCrossProcessFileLock rides out transient EPERM/EBUSY on lock-file reads and stale-lock removal, and surfaces a persistent one unchanged', async (t) => {
  const dir = useTempDir(t, 'helmx-env-io-lock-transient-io-');
  const lockPath = path.join(dir, 'transient.lock');
  const deadOwner = '424242 dead-owner\n';
  const isAlive = () => false;
  const leftovers = async () => (await fsp.readdir(dir)).filter((n) => n.includes('transient.lock'));

  let [readFailures, lockReads, rmFailures, entered] = [0, 0, 0, 0];
  stubFspMethod(t, 'readFile', (real) => (async (file: Parameters<typeof fsp.readFile>[0], opts: Parameters<typeof fsp.readFile>[1]) => {
    if (String(file) !== lockPath) return real(file, opts);
    lockReads += 1;
    if (readFailures > 0) { readFailures -= 1; throw errnoError('EPERM', 'EPERM: operation not permitted, open'); }
    return real(file, opts);
  }) as typeof fsp.readFile);
  stubFspMethod(t, 'rm', (real) => (async (file, opts) => {
    if (String(file) === lockPath && rmFailures > 0) { rmFailures -= 1; throw errnoError('EBUSY', 'EBUSY: resource busy or locked, unlink'); }
    await real(file, opts);
  }) as typeof fsp.rm);

  await fsp.writeFile(lockPath, deadOwner, 'utf8');
  readFailures = 3;
  assert.equal(await withCrossProcessFileLock(lockPath, async () => 'ok', { waitMs: 0, pollMs: 5, ioRetryMs: 200, isAlive }), 'ok');
  assert.ok(readFailures === 0 && lockReads >= 4 && !(await pathExists(lockPath)));
  assert.deepEqual(await leftovers(), []);

  await fsp.writeFile(lockPath, deadOwner, 'utf8');
  readFailures = Number.POSITIVE_INFINITY;
  const startedAt = Date.now();
  await assert.rejects(
    withCrossProcessFileLock(lockPath, async () => { entered += 1; return 'never'; }, {
      waitMs: 0, pollMs: 5, ioRetryMs: 80, isAlive,
      onError: (f, e, phase) => new Error(`${phase}:${(e as NodeJS.ErrnoException).code}:${path.basename(f)}:${e instanceof Error ? e.message : String(e)}`),
    }),
    { message: /^read:EPERM:transient\.lock:EPERM: operation not permitted, open \(transiently locked; still failed after \d+ retries \/ \d+ms\)$/ },
  );
  assert.ok(Date.now() - startedAt >= 70 && entered === 0 && (await pathExists(lockPath)));
  assert.deepEqual(await leftovers(), [path.basename(lockPath)]);

  readFailures = 0;
  await fsp.writeFile(lockPath, deadOwner, 'utf8');
  rmFailures = 2;
  assert.equal(await withCrossProcessFileLock(lockPath, async () => 'ok', { waitMs: 0, pollMs: 5, ioRetryMs: 200, isAlive }), 'ok');
  assert.ok(rmFailures === 0 && !(await pathExists(lockPath)));
  assert.deepEqual(await leftovers(), []);

  await fsp.writeFile(lockPath, deadOwner, 'utf8');
  rmFailures = Number.POSITIVE_INFINITY;
  await assert.rejects(
    withCrossProcessFileLock(lockPath, async () => { entered += 1; return 'never'; }, { waitMs: 0, pollMs: 5, ioRetryMs: 80, isAlive }),
    { message: /^failed to clear stale lock \(.*transient\.lock\): EBUSY: resource busy or locked, unlink \(transiently locked; still failed after \d+ retries \/ \d+ms\)$/ },
  );
  assert.deepEqual([entered, await fsp.readFile(lockPath, 'utf8'), await leftovers()], [0, deadOwner, [path.basename(lockPath)]]);
});

test('withCrossProcessFileLock: dead/live break markers, onRecovering, and fresh unowned lock settle window', async (t) => {
  const dir = useTempDir(t, 'helmx-env-io-lock-markers-');
  const lockPath = path.join(dir, 'markers.lock');
  const [deadMarker, liveMarker] = [`${lockPath}.424242.dead-uuid.stale`, `${lockPath}.${process.pid}.live-uuid.stale`];
  const isAlive = (pid: number) => pid === process.pid;

  await fsp.writeFile(deadMarker, '424242 gone\n', 'utf8');
  assert.equal(await withCrossProcessFileLock(lockPath, async () => 'ok', { waitMs: 0, pollMs: 5, settleGraceMs: 80, isAlive }), 'ok');
  assert.equal(await fsp.readFile(deadMarker, 'utf8'), '424242 gone\n');
  await fsp.rm(deadMarker);

  await fsp.writeFile(liveMarker, `${process.pid} busy\n`, 'utf8');
  const startedAt = Date.now();
  await assert.rejects(
    lockNever(lockPath, { waitMs: 0, pollMs: 5, settleGraceMs: 80, isAlive }),
    new RegExp(`stale-lock recovery is in progress \\(.*${escapeRegExp(path.basename(liveMarker))} \\(pid ${process.pid}, \\d+(ms|s|m|h|d) old\\)`),
  );
  assert.ok(Date.now() - startedAt >= 70 && !(await pathExists(lockPath)));
  assert.equal(await fsp.readFile(liveMarker, 'utf8'), `${process.pid} busy\n`);

  await assert.rejects(
    lockNever(lockPath, { waitMs: 0, pollMs: 5, settleGraceMs: 80, isAlive, onBusy: () => new Error('busy must not win'), onRecovering: (f, m) => new Error(`recovering:${path.basename(f)}:${m.join('|')}`) }),
    { message: new RegExp(`^recovering:markers\\.lock:${escapeRegExp(liveMarker)} \\(pid ${process.pid}, \\d+(ms|s|m|h|d) old\\)$`) },
  );
  assert.equal(await pathExists(lockPath), false);

  // Fresh unowned lock waits out settleGraceMs before surfacing as corrupt; removing it mid-window lets waiter in
  const settlePath = path.join(dir, 'settle.lock');
  const settleGraceMs = 150;
  await fsp.writeFile(settlePath, '', 'utf8');
  const { mtimeMs: lockMtimeMs } = await fsp.stat(settlePath);
  await assert.rejects(lockNever(settlePath, { waitMs: 5_000, pollMs: 5, settleGraceMs, isAlive: () => true, onCorrupt: (p) => new Error(`corrupt:${path.basename(p)}`) }), /corrupt:settle\.lock/);
  assert.ok(Date.now() - lockMtimeMs >= settleGraceMs && (await fsp.readFile(settlePath, 'utf8')) === '');

  const removal = setTimeout(() => { void fsp.rm(settlePath, { force: true }); }, 40);
  t.onTestFinished(() => clearTimeout(removal));
  assert.equal(await withCrossProcessFileLock(settlePath, async () => 'acquired', { waitMs: 5_000, pollMs: 5, settleGraceMs: 5_000, isAlive: () => true }), 'acquired');
  assert.equal(await pathExists(settlePath), false);
});

test('UTF-8 budgets preserve complete code points and original UTF-16 units', () => {
  for (const [max, exp] of [[0, ''], [1, 'A'], [3, 'A'], [4, 'A你'], [7, 'A你'], [8, 'A你🚀'], [9, 'A你🚀B']] as const) {
    assert.equal(truncateUtf8('A你🚀B', max), exp)
  }
  const emoji = truncateUtf8('🚀'.repeat(100), 15)
  assert.ok(Buffer.byteLength(emoji, 'utf8') <= 15 && emoji === '🚀'.repeat(3))
  assert.equal(truncateUtf8('x\ud800y', 4), 'x\ud800')
})
