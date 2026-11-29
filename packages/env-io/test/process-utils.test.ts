import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { test, type TestContext } from 'node:test';
import { deferred, sleep } from '@helmx/test-kit';
import { useTempDir } from '@helmx/test-kit/node';
import {
  isProcessAlive,
  parseLinuxStartTime,
  readLogFrom,
  readLogTailBounded,
  readProcessStartTime,
  waitForPidExit,
  withCrossProcessFileLock,
} from '../src/process-utils.js';

test('parseLinuxStartTime parses raw field-22 ticks even when comm contains spaces and parentheses', { timeout: 60_000 }, () => {
  const fields = Array.from({ length: 25 }, (_, i) => String(100 + i));
  fields[19] = '987654321';
  const stat = `12345 (my (weird) proc) ${fields.join(' ')}\n`;
  assert.equal(parseLinuxStartTime(stat), 987654321);
  assert.equal(parseLinuxStartTime('malformed'), null);
  assert.equal(parseLinuxStartTime('123 (ok) S 1 2 3'), null);
});

test('isProcessAlive / waitForPidExit / readProcessStartTime work on current process', { timeout: 60_000 }, async () => {
  assert.equal(isProcessAlive(process.pid), true);
  assert.equal(isProcessAlive(-1), false);
  let checks = 0;
  const exited = await waitForPidExit(
    999999,
    500,
    () => {
      checks += 1;
      return checks < 3;
    },
    10,
  );
  assert.equal(exited, true);
  assert.ok(checks >= 3);

  const timedOut = await waitForPidExit(999999, 30, () => true, 10);
  assert.equal(timedOut, false);

  const start = await readProcessStartTime(process.pid);
  if (process.platform === 'linux') {
    assert.ok(typeof start === 'number' && Number.isInteger(start) && start >= 0);
  } else {
    assert.equal(start, null);
  }
});

test('isProcessAlive fails closed: only ESRCH counts as dead', { timeout: 60_000 }, (t) => {
  const realKill = process.kill;
  t.after(() => {
    process.kill = realKill;
  }, { timeout: 60_000 });
  const killThrows = (code: string | undefined): void => {
    process.kill = (() => {
      throw Object.assign(new Error(code === undefined ? 'stubbed failure without errno code' : `${code}: stubbed`), code === undefined ? {} : { code });
    }) as typeof process.kill;
  };

  killThrows('EIO');
  assert.equal(isProcessAlive(process.pid), true, 'EIO must count as alive');
  killThrows('EPERM');
  assert.equal(isProcessAlive(process.pid), true, 'EPERM (cross-user pid) must count as alive');
  killThrows(undefined);
  assert.equal(isProcessAlive(process.pid), true, 'an error without an errno code must count as alive');
  killThrows('ESRCH');
  assert.equal(isProcessAlive(process.pid), false, 'ESRCH is the only proof of death');

  process.kill = realKill;
  assert.equal(isProcessAlive(process.pid), true, 'restored: own pid is alive');
});

test('readLogTailBounded caps bytes and preserves UTF-8 across mid-file boundaries', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'helmx-env-io-logtail-');
  const file = path.join(dir, 'app.log');
  const prefix = '前缀'.repeat(500);
  const lines = [prefix, 'line-a 你好', 'line-b 世界', 'line-c 结束'];
  await fsp.writeFile(file, `${lines.join('\n')}\n`, 'utf8');

  const tail = await readLogTailBounded(file, 2, 128);
  assert.equal(tail, 'line-b 世界\nline-c 结束');
  assert.ok(!tail.includes('\uFFFD'), 'bounded tail must never produce UTF-8 replacement chars');
  assert.equal(await readLogTailBounded(path.join(dir, 'missing.log'), 10), '');
});

test('readLogFrom reads incrementally by byte offset without splitting multi-byte UTF-8 chars', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'helmx-env-io-logfrom-');
  const file = path.join(dir, 'stream.log');
  const payload = '你好世界Helmx🎉end\n';
  await fsp.writeFile(file, payload, 'utf8');

  let offset = 0;
  let collected = '';
  for (let i = 0; i < 20; i += 1) {
    // 5-byte chunks intentionally cut across 3-byte and 4-byte UTF-8 sequences.
    const chunk = await readLogFrom(file, offset, 5);
    if (chunk.text === '' && chunk.offset === offset) break;
    assert.ok(!chunk.text.includes('\uFFFD'), `chunk ${i} must be valid UTF-8: ${JSON.stringify(chunk.text)}`);
    collected += chunk.text;
    offset = chunk.offset;
  }
  assert.equal(collected, payload);
});

test('withCrossProcessFileLock recovers dead-PID stale locks, rejects live holders, and preserves corrupt locks', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'helmx-env-io-lock-');
  const lockPath = path.join(dir, 'resource.lock');

  // 1. Confirmed-dead PID stale lock is recovered automatically.
  await fsp.writeFile(lockPath, '424242 stale-uuid\n', 'utf8');
  const ran = await withCrossProcessFileLock(
    lockPath,
    async () => {
      const content = await fsp.readFile(lockPath, 'utf8');
      assert.ok(content.startsWith(`${process.pid} `));
      return 'ok';
    },
    { waitMs: 0, isAlive: () => false },
  );
  assert.equal(ran, 'ok');
  assert.equal(await fsp.stat(lockPath).then(() => true, () => false), false, 'lock removed after completion');

  // 2. Live holder PID is never broken and invokes onBusy.
  await fsp.writeFile(lockPath, `${process.pid} live-uuid\n`, 'utf8');
  await assert.rejects(
    withCrossProcessFileLock(lockPath, async () => 'never', {
      waitMs: 0,
      isAlive: () => true,
      onBusy: (p, pid) => new Error(`busy:${pid}:${path.basename(p)}`),
    }),
    new RegExp(`busy:${process.pid}:resource\\.lock`),
  );
  assert.equal(await fsp.stat(lockPath).then(() => true, () => false), true, 'live lock preserved');
  await fsp.rm(lockPath, { force: true });

  // 3. Empty/corrupt lock is preserved and invokes onCorrupt (never silently deleted).
  await fsp.writeFile(lockPath, '', 'utf8');
  await assert.rejects(
    withCrossProcessFileLock(lockPath, async () => 'never', {
      waitMs: 0,
      onCorrupt: (p) => new Error(`corrupt:${path.basename(p)}`),
    }),
    /corrupt:resource\.lock/,
  );
  assert.equal(await fsp.stat(lockPath).then(() => true, () => false), true, 'empty/corrupt lock preserved');
});

test('readLogTailBounded and readLogFrom rethrow EISDIR instead of masking directory read errors as empty', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'helmx-env-io-logdir-');
  const subDir = path.join(dir, 'dir-as-log');
  await fsp.mkdir(subDir, { recursive: true });
  await assert.rejects(
    readLogTailBounded(subDir, 10),
    (error: unknown) => (error as NodeJS.ErrnoException).code === 'EISDIR',
  );
  await assert.rejects(
    readLogFrom(subDir, 0),
    (error: unknown) => (error as NodeJS.ErrnoException).code === 'EISDIR',
  );
  assert.deepEqual(await readLogFrom(path.join(dir, 'missing.log'), 0), { text: '', offset: 0 });
});

test('withCrossProcessFileLock stale-lock recovery preserves mutual exclusion under concurrent races', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'helmx-env-io-lock-race-');
  const lockPath = path.join(dir, 'race.lock');
  await fsp.writeFile(lockPath, '424242 dead-owner\n', 'utf8');

  let active = 0;
  let maxActive = 0;
  let completed = 0;
  const results = await Promise.all(
    Array.from({ length: 10 }, (_, idx) =>
      withCrossProcessFileLock(
        lockPath,
        async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise((resolve) => setTimeout(resolve, 15));
          active -= 1;
          completed += 1;
          return idx;
        },
        {
          waitMs: 10_000,
          pollMs: 5,
          isAlive: (pid) => pid === process.pid,
        },
      ),
    ),
  );
  assert.equal(results.length, 10);
  assert.equal(completed, 10);
  assert.equal(maxActive, 1, 'concurrent stale-lock breakers must never enter critical section simultaneously');
  assert.equal(await fsp.stat(lockPath).then(() => true, () => false), false, 'lock removed cleanly after all waiters finish');
});

test('withCrossProcessFileLock holder displaced by a stalled stale breaker waits it out, never enters, and re-acquires', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'helmx-env-io-lock-stalled-breaker-');
  const lockPath = path.join(dir, 'stalled.lock');
  const deadOwner = '424242 dead-owner\n';
  await fsp.writeFile(lockPath, deadOwner, 'utf8');

  const breakerConfirmedDead = deferred();
  const releaseBreaker = deferred();
  const holderSawLiveMarker = deferred();
  const entered = { breaker: 0, holder: 0 };
  let active = 0;
  let maxActive = 0;
  const criticalSection = async (who: 'breaker' | 'holder'): Promise<void> => {
    entered[who] += 1;
    active += 1;
    maxActive = Math.max(maxActive, active);
    await sleep(15);
    active -= 1;
  };

  // Breaker: confirms the dead owner under its break marker, then stalls before the removal.
  const breaker = withCrossProcessFileLock(lockPath, () => criticalSection('breaker'), {
    waitMs: 5_000,
    pollMs: 5,
    isAlive: (pid) => pid !== 424242,
    beforeStaleRemoval: async () => {
      breakerConfirmedDead.resolve();
      await releaseBreaker.promise;
    },
  });
  t.after(() => releaseBreaker.resolve(), { timeout: 60_000 });
  await breakerConfirmedDead.promise;
  assert.equal(await fsp.readFile(lockPath, 'utf8'), deadOwner, 'dead lock stays untouched while the breaker is stalled');
  const markers = (await fsp.readdir(dir)).filter((name) => name.endsWith('.stale'));
  assert.equal(markers.length, 1, 'breaker holds its break marker before touching the lock');
  assert.deepEqual(entered, { breaker: 0, holder: 0 });

  // Another breaker already cleared the dead file; a fresh holder publishes behind the stalled one.
  await fsp.rm(lockPath);
  const holder = withCrossProcessFileLock(lockPath, () => criticalSection('holder'), {
    waitMs: 5_000,
    pollMs: 5,
    // Only the break-marker liveness scan can call this: the lock path was empty when the holder published.
    isAlive: (pid) => {
      holderSawLiveMarker.resolve();
      return pid === process.pid;
    },
  });
  await holderSawLiveMarker.promise;
  assert.deepEqual(entered, { breaker: 0, holder: 0 }, 'holder must not enter while the stalled breaker can still delete its lock');

  releaseBreaker.resolve();
  await Promise.all([breaker, holder]);
  assert.deepEqual(entered, { breaker: 1, holder: 1 }, 'both eventually acquire exactly once (order is not asserted)');
  assert.equal(maxActive, 1, 'stalled breaker and displaced holder never overlap in the critical section');
  assert.equal(await fsp.stat(lockPath).then(() => true, () => false), false, 'lock removed after completion');
  assert.deepEqual((await fsp.readdir(dir)).filter((name) => name.includes('stalled.lock')), [], 'no lock, marker or temp leftovers');
});

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Stub `fsp.rm` so deletes of paths accepted by `fail` throw `code`; returns the restore function (also registered via `t.after`). */
function stubRmFailures(t: TestContext, fail: (file: string) => boolean, code: string): () => void {
  const realRm = fsp.rm;
  fsp.rm = (async (file: Parameters<typeof fsp.rm>[0], options?: Parameters<typeof fsp.rm>[1]) => {
    if (fail(String(file))) throw Object.assign(new Error(`${code}: stubbed unlink failure`), { code });
    await realRm(file, options);
  }) as typeof fsp.rm;
  const restore = (): void => {
    fsp.rm = realRm;
  };
  t.after(restore, { timeout: 60_000 });
  return restore;
}

/** Stub `fsp.writeFile` so marker writes land on disk and then fail with `ENOSPC`; returns the restore function. */
function stubMarkerWriteEnospc(t: TestContext): () => void {
  const realWriteFile = fsp.writeFile;
  fsp.writeFile = (async (file: Parameters<typeof fsp.writeFile>[0], data: Parameters<typeof fsp.writeFile>[1], options?: Parameters<typeof fsp.writeFile>[2]) => {
    await realWriteFile(file, data, options);
    if (String(file).endsWith('.stale')) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
  }) as typeof fsp.writeFile;
  const restore = (): void => {
    fsp.writeFile = realWriteFile;
  };
  t.after(restore, { timeout: 60_000 });
  return restore;
}

test('withCrossProcessFileLock never leaves its own break marker or published lock behind silently', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'helmx-env-io-lock-marker-hygiene-');
  const lockPath = path.join(dir, 'hygiene.lock');
  const deadOwner = '424242 dead-owner\n';
  const isAlive = (pid: number): boolean => pid === process.pid;
  const exists = async (file: string): Promise<boolean> => fsp.stat(file).then(() => true, () => false);
  const staleLeftovers = async (): Promise<string[]> => (await fsp.readdir(dir)).filter((name) => name.endsWith('.stale'));
  const removeLeftovers = async (): Promise<void> => {
    for (const name of await staleLeftovers()) await fsp.rm(path.join(dir, name), { force: true });
  };

  // 1. Marker create fails after the file landed (ENOSPC on write): the partial marker is removed and the
  //    failure is reported under phase `create` with the original errno kept on the error object.
  await fsp.writeFile(lockPath, deadOwner, 'utf8');
  const restoreWrite = stubMarkerWriteEnospc(t);
  await assert.rejects(
    withCrossProcessFileLock(lockPath, async () => 'never', { waitMs: 0, isAlive }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /failed to create stale-lock break marker \(.*\.stale\): ENOSPC: no space left on device, write \(no marker left behind\)$/);
      return true;
    },
  );
  assert.deepEqual(await staleLeftovers(), [], 'partially created marker removed');
  assert.equal(await fsp.readFile(lockPath, 'utf8'), deadOwner, 'stale lock untouched when its break cannot be protected');
  await assert.rejects(
    withCrossProcessFileLock(lockPath, async () => 'never', {
      waitMs: 0,
      isAlive,
      onError: (file, error, phase) => new Error(`${phase}:${(error as NodeJS.ErrnoException).code}:${path.basename(file)}`),
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, 'create:ENOSPC:hygiene.lock');
      return true;
    },
  );
  assert.deepEqual(await staleLeftovers(), [], 'no marker left behind when onError customizes the error either');

  // 2. Create fails and the partial marker cannot be removed either: said explicitly on the (annotated)
  //    original error, because a marker with our live pid makes every acquirer wait and then fail.
  //    (`onError` here hands the original object through unchanged, as callers reading `code` rely on.)
  const restoreRm2 = stubRmFailures(t, (file) => file.endsWith('.stale'), 'EBUSY');
  await assert.rejects(
    withCrossProcessFileLock(lockPath, async () => 'never', { waitMs: 0, ioRetryMs: 40, isAlive, onError: (_file, error) => error as Error }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal((error as NodeJS.ErrnoException).code, 'ENOSPC', 'annotation keeps the original errno code');
      assert.match(error.message, /^ENOSPC: no space left on device, write/);
      assert.match(error.message, /removing the partially created break marker also failed \(.*\.stale: EBUSY: stubbed unlink failure/);
      assert.match(error.message, new RegExp(`acquirers will keep waiting for that marker while pid ${process.pid} is alive, remove it manually$`));
      return true;
    },
  );
  assert.equal((await staleLeftovers()).length, 1, 'the unremovable marker is exactly the one reported');
  restoreWrite();
  restoreRm2();
  await removeLeftovers();

  // 3. The stale lock was removed but the marker cannot be deleted: explicit failure naming the marker.
  const restoreRm3 = stubRmFailures(t, (file) => file.endsWith('.stale'), 'EBUSY');
  await assert.rejects(
    withCrossProcessFileLock(lockPath, async () => 'never', { waitMs: 0, ioRetryMs: 40, isAlive }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /^stale lock removed but the break marker cannot be deleted \(.*\.stale: EBUSY: stubbed unlink failure/);
      assert.match(error.message, new RegExp(`acquirers will keep waiting for it while pid ${process.pid} is alive; remove it manually$`));
      return true;
    },
  );
  assert.equal(await exists(lockPath), false, 'stale lock was removed');
  assert.equal((await staleLeftovers()).length, 1, 'the unremovable marker is exactly the one reported');
  await fsp.writeFile(lockPath, deadOwner, 'utf8');
  await assert.rejects(
    withCrossProcessFileLock(lockPath, async () => 'never', {
      waitMs: 0,
      ioRetryMs: 40,
      isAlive,
      onError: (file, error, phase) => new Error(`${phase}:${(error as NodeJS.ErrnoException).code}:${path.basename(file)}`),
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, 'create:EBUSY:hygiene.lock');
      return true;
    },
  );
  restoreRm3();
  await removeLeftovers();

  // 4. Body failure plus marker removal failure: both diagnostics travel on the original error.
  await fsp.writeFile(lockPath, deadOwner, 'utf8');
  const restoreRm4 = stubRmFailures(t, (file) => file.endsWith('.stale'), 'EBUSY');
  await assert.rejects(
    withCrossProcessFileLock(lockPath, async () => 'never', {
      waitMs: 0,
      ioRetryMs: 40,
      isAlive,
      beforeStaleRemoval: async () => {
        throw new Error('hook exploded');
      },
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(
        error.message,
        new RegExp(
          `^hook exploded; removing the break marker also failed \\(.*\\.stale: EBUSY: stubbed unlink failure \\(transiently locked; still failed after \\d+ retries / \\d+ms\\)\\); ` +
            `acquirers will keep waiting for it while pid ${process.pid} is alive; remove it manually$`,
        ),
      );
      return true;
    },
  );
  assert.equal(await fsp.readFile(lockPath, 'utf8'), deadOwner, 'stale lock untouched when the hook failed');
  restoreRm4();
  await removeLeftovers();

  // 5. A failed post-publish confirmation releases our lock; when that release fails too, the thrown error
  //    says the lock file still carries our pid instead of leaving the orphan unmentioned.
  await fsp.rm(lockPath, { force: true });
  const liveMarker = `${lockPath}.${process.pid}.live-uuid.stale`;
  await fsp.writeFile(liveMarker, `${process.pid} busy\n`, 'utf8');
  const restoreRm5 = stubRmFailures(t, (file) => file === lockPath, 'EBUSY');
  await assert.rejects(
    withCrossProcessFileLock(lockPath, async () => 'never', { waitMs: 0, pollMs: 5, settleGraceMs: 80, ioRetryMs: 40, isAlive }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /^stale-lock recovery is in progress \(.*live-uuid\.stale \(pid \d+, \d+(ms|s|m|h|d) old\)\)/);
      assert.match(error.message, new RegExp(`; releasing the published lock also failed \\(${escapeRegExp(lockPath)} may still carry pid ${process.pid}: EBUSY: stubbed unlink failure`));
      return true;
    },
  );
  const orphan = await fsp.readFile(lockPath, 'utf8');
  assert.ok(orphan.startsWith(`${process.pid} `), 'the reported unremovable lock is our own published lock');
  restoreRm5();
  await fsp.rm(lockPath, { force: true });

  // 6. Same path when the release cannot even read the lock back: not swallowed as "nothing to release",
  //    because the file may still carry our pid (the read is retried for the transient-lock window first).
  const realReadFile = fsp.readFile;
  fsp.readFile = (async (file: Parameters<typeof fsp.readFile>[0], options: Parameters<typeof fsp.readFile>[1]) => {
    if (String(file) === lockPath) throw Object.assign(new Error('EACCES: stubbed permission denied, open'), { code: 'EACCES' });
    return realReadFile(file, options);
  }) as typeof fsp.readFile;
  t.after(() => {
    fsp.readFile = realReadFile;
  }, { timeout: 60_000 });
  await assert.rejects(
    withCrossProcessFileLock(lockPath, async () => 'never', { waitMs: 0, pollMs: 5, settleGraceMs: 80, ioRetryMs: 40, isAlive }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /^stale-lock recovery is in progress \(.*live-uuid\.stale/);
      assert.match(error.message, new RegExp(`; releasing the published lock also failed \\(${escapeRegExp(lockPath)} may still carry pid ${process.pid}: EACCES: stubbed permission denied, open \\(transiently locked; still failed after \\d+ retries / \\d+ms\\)\\)$`));
      return true;
    },
  );
  fsp.readFile = realReadFile;
  await fsp.rm(liveMarker, { force: true });
});

test('withCrossProcessFileLock rides out transient EPERM/EBUSY on lock-file reads and stale-lock removal, and surfaces a persistent one unchanged', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'helmx-env-io-lock-transient-io-');
  const lockPath = path.join(dir, 'transient.lock');
  const deadOwner = '424242 dead-owner\n';
  const isAlive = (): boolean => false;
  const exists = async (file: string): Promise<boolean> => fsp.stat(file).then(() => true, () => false);
  const leftovers = async (): Promise<string[]> => (await fsp.readdir(dir)).filter((name) => name.includes('transient.lock'));

  // Reads of the lock path fail while `readFailures` is positive (Windows: a deleted file stays delete-pending
  // and cannot be opened while antivirus holds a handle); every other read passes through.
  const realReadFile = fsp.readFile;
  let readFailures = 0;
  let lockReads = 0;
  fsp.readFile = (async (file: Parameters<typeof fsp.readFile>[0], options: Parameters<typeof fsp.readFile>[1]) => {
    if (String(file) !== lockPath) return realReadFile(file, options);
    lockReads += 1;
    if (readFailures > 0) {
      readFailures -= 1;
      throw Object.assign(new Error('EPERM: operation not permitted, open'), { code: 'EPERM' });
    }
    return realReadFile(file, options);
  }) as typeof fsp.readFile;
  t.after(() => {
    fsp.readFile = realReadFile;
  }, { timeout: 60_000 });

  // 1. Three transient read failures are waited out inside the window; the dead lock is then broken and
  //    acquired exactly as on a quiet filesystem.
  await fsp.writeFile(lockPath, deadOwner, 'utf8');
  readFailures = 3;
  const ran = await withCrossProcessFileLock(lockPath, async () => 'ok', { waitMs: 0, pollMs: 5, ioRetryMs: 200, isAlive });
  assert.equal(ran, 'ok');
  assert.equal(readFailures, 0, 'every injected transient read failure must be retried, not bypassed');
  assert.ok(lockReads >= 4, `the contended read repeats until the file is readable, actual ${lockReads} lock reads`);
  assert.equal(await exists(lockPath), false, 'lock removed after completion');
  assert.deepEqual(await leftovers(), [], 'no lock, marker or temp leftovers');

  // 2. A read error that outlives the window is reported as the I/O error it is (original code plus retry
  //    diagnostics through `onError`, never "vanished" or "busy"): nothing is entered, broken or deleted.
  await fsp.writeFile(lockPath, deadOwner, 'utf8');
  readFailures = Number.POSITIVE_INFINITY;
  let entered = 0;
  const startedAt = Date.now();
  await assert.rejects(
    withCrossProcessFileLock(lockPath, async () => {
      entered += 1;
      return 'never';
    }, {
      waitMs: 0,
      pollMs: 5,
      ioRetryMs: 80,
      isAlive,
      onError: (file, error, phase) =>
        new Error(`${phase}:${(error as NodeJS.ErrnoException).code}:${path.basename(file)}:${error instanceof Error ? error.message : String(error)}`),
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(
        error.message,
        /^read:EPERM:transient\.lock:EPERM: operation not permitted, open \(transiently locked; still failed after \d+ retries \/ \d+ms\)$/,
      );
      return true;
    },
  );
  assert.ok(Date.now() - startedAt >= 70, 'must spend the retry window before surfacing a persistent read error');
  assert.equal(entered, 0);
  assert.equal(await exists(lockPath), true, 'an unreadable lock file is preserved, never deleted');
  assert.deepEqual(await leftovers(), [path.basename(lockPath)], 'no break marker or temp leftovers');

  // 3. Stale-lock removal hitting a transient EBUSY is retried under the break marker; one that persists
  //    fails naming the lock, still removes the marker, and leaves the stale file for the next acquirer.
  readFailures = 0;
  const realRm = fsp.rm;
  let rmFailures = 0;
  fsp.rm = (async (file: Parameters<typeof fsp.rm>[0], options?: Parameters<typeof fsp.rm>[1]) => {
    if (String(file) === lockPath && rmFailures > 0) {
      rmFailures -= 1;
      throw Object.assign(new Error('EBUSY: resource busy or locked, unlink'), { code: 'EBUSY' });
    }
    await realRm(file, options);
  }) as typeof fsp.rm;
  t.after(() => {
    fsp.rm = realRm;
  }, { timeout: 60_000 });
  await fsp.writeFile(lockPath, deadOwner, 'utf8');
  rmFailures = 2;
  const broke = await withCrossProcessFileLock(lockPath, async () => 'ok', { waitMs: 0, pollMs: 5, ioRetryMs: 200, isAlive });
  assert.equal(broke, 'ok');
  assert.equal(rmFailures, 0, 'every injected transient removal failure must be retried, not bypassed');
  assert.equal(await exists(lockPath), false, 'lock removed after completion');
  assert.deepEqual(await leftovers(), [], 'no lock, marker or temp leftovers');

  await fsp.writeFile(lockPath, deadOwner, 'utf8');
  rmFailures = Number.POSITIVE_INFINITY;
  await assert.rejects(
    withCrossProcessFileLock(lockPath, async () => {
      entered += 1;
      return 'never';
    }, { waitMs: 0, pollMs: 5, ioRetryMs: 80, isAlive }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(
        error.message,
        /^failed to clear stale lock \(.*transient\.lock\): EBUSY: resource busy or locked, unlink \(transiently locked; still failed after \d+ retries \/ \d+ms\)$/,
      );
      return true;
    },
  );
  assert.equal(entered, 0);
  assert.equal(await fsp.readFile(lockPath, 'utf8'), deadOwner, 'stale lock untouched while its removal keeps failing');
  assert.deepEqual(await leftovers(), [path.basename(lockPath)], 'the break marker is removed even when the stale lock could not be');
});

test('withCrossProcessFileLock ignores dead-PID break markers forever, bounds waiting on live ones by settleGraceMs when waitMs is 0, and reports them via onRecovering', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'helmx-env-io-lock-markers-');
  const lockPath = path.join(dir, 'markers.lock');
  const deadMarker = `${lockPath}.424242.dead-uuid.stale`;
  const liveMarker = `${lockPath}.${process.pid}.live-uuid.stale`;
  const isAlive = (pid: number): boolean => pid === process.pid;

  // 1. A marker left by a crashed breaker is neither a blocker nor garbage: its owner cannot act anymore.
  await fsp.writeFile(deadMarker, '424242 gone\n', 'utf8');
  const ran = await withCrossProcessFileLock(lockPath, async () => 'ok', { waitMs: 0, pollMs: 5, settleGraceMs: 80, isAlive });
  assert.equal(ran, 'ok', 'a dead-PID marker must not consume the settle window');
  assert.equal(await fsp.readFile(deadMarker, 'utf8'), '424242 gone\n', 'dead-PID marker is preserved, never deleted');
  await fsp.rm(deadMarker);

  // 2. A live marker blocks entry for at most settleGraceMs (there is no wait budget when waitMs is 0),
  //    then fails explicitly, releases our own lock, and leaves the foreign marker alone. The built-in
  //    verdict describes each marker with its breaker pid and age (in-progress = milliseconds, crash = hours).
  await fsp.writeFile(liveMarker, `${process.pid} busy\n`, 'utf8');
  const escapedLiveMarker = path.basename(liveMarker).replace(/\./g, '\\.');
  const startedAt = Date.now();
  await assert.rejects(
    withCrossProcessFileLock(lockPath, async () => 'never', { waitMs: 0, pollMs: 5, settleGraceMs: 80, isAlive }),
    (error: unknown) => {
      assert.ok(error instanceof Error, 'busy verdict must be an Error');
      assert.match(error.message, /stale-lock recovery is in progress \(/);
      assert.match(error.message, new RegExp(`${escapedLiveMarker} \\(pid ${process.pid}, \\d+(ms|s|m|h|d) old\\)`));
      return true;
    },
  );
  assert.ok(Date.now() - startedAt >= 70, 'must wait out the settle window before declaring stale recovery stuck');
  assert.equal(await fsp.stat(lockPath).then(() => true, () => false), false, 'own lock is released when acquisition fails');
  assert.equal(await fsp.readFile(liveMarker, 'utf8'), `${process.pid} busy\n`, 'foreign live marker is never deleted');

  // 3. `onRecovering` customizes that verdict (and wins over `onBusy`) with the described marker list.
  await assert.rejects(
    withCrossProcessFileLock(lockPath, async () => 'never', {
      waitMs: 0,
      pollMs: 5,
      settleGraceMs: 80,
      isAlive,
      onBusy: () => new Error('busy fallback must not win over onRecovering'),
      onRecovering: (file, markers) => new Error(`recovering:${path.basename(file)}:${markers.join('|')}`),
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, new RegExp(`^recovering:markers\\.lock:${escapeRegExp(liveMarker)} \\(pid ${process.pid}, \\d+(ms|s|m|h|d) old\\)$`));
      return true;
    },
  );
  assert.equal(await fsp.stat(lockPath).then(() => true, () => false), false, 'own lock is released when acquisition fails');
});

test('withCrossProcessFileLock waits out the settle window for a fresh unowned lock before surfacing it as corrupt', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'helmx-env-io-lock-settle-');
  const lockPath = path.join(dir, 'settle.lock');

  // 1. A freshly written empty lock inside the grace window is polled, not declared corrupt at once.
  await fsp.writeFile(lockPath, '', 'utf8');
  const startedAt = Date.now();
  await assert.rejects(
    withCrossProcessFileLock(lockPath, async () => 'never', {
      waitMs: 5_000,
      pollMs: 5,
      settleGraceMs: 80,
      isAlive: () => true,
      onCorrupt: (p) => new Error(`corrupt:${path.basename(p)}`),
    }),
    /corrupt:settle\.lock/,
  );
  assert.ok(Date.now() - startedAt >= 70, 'corrupt verdict must wait for the settle window to elapse');
  assert.equal(await fsp.readFile(lockPath, 'utf8'), '', 'unowned lock is preserved, never deleted');

  // 2. An unowned lock that disappears during the window lets the waiter in.
  const removal = setTimeout(() => {
    void fsp.rm(lockPath, { force: true });
  }, 40);
  t.after(() => clearTimeout(removal), { timeout: 60_000 });
  const ran = await withCrossProcessFileLock(lockPath, async () => 'acquired', {
    waitMs: 5_000,
    pollMs: 5,
    settleGraceMs: 5_000,
    isAlive: () => true,
  });
  assert.equal(ran, 'acquired');
  assert.equal(await fsp.stat(lockPath).then(() => true, () => false), false, 'lock removed after completion');
});

test('withCrossProcessFileLock falls back to an exclusive wx create when the filesystem rejects hard links', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'helmx-env-io-lock-wx-');
  const lockPath = path.join(dir, 'wx.lock');
  const realLink = fsp.link;
  fsp.link = (async () => {
    throw Object.assign(new Error('hard links unsupported on this filesystem'), { code: 'EXDEV' });
  }) as typeof fsp.link;
  t.after(() => {
    fsp.link = realLink;
  }, { timeout: 60_000 });

  const ran = await withCrossProcessFileLock(
    lockPath,
    async () => {
      const content = await fsp.readFile(lockPath, 'utf8');
      assert.ok(content.startsWith(`${process.pid} `), 'fallback write must carry the owner token');
      return 'ok';
    },
    { waitMs: 0 },
  );
  assert.equal(ran, 'ok');
  assert.equal(await fsp.stat(lockPath).then(() => true, () => false), false, 'lock removed after completion');
  assert.deepEqual((await fsp.readdir(dir)).filter((name) => name.includes('wx.lock')), [], 'no temp or stale leftovers');
});
