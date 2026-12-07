/**
 * Persistent shared-process test shard worker for `pure`, `dom-shared`, and `node-shared` pools.
 *
 * Why it exists:
 * - Running each file via sequential `run({ files: [file], isolation: 'none', concurrency: 1 })`
 *   inside one tsx process shares V8 JIT + ESM module graph (React, happy-dom, esbuild, kernel,
 *   plugins, hub) while giving EVERY file its own fresh `node:test` root suite — completely
 *   eliminating cross-file `before()`/`after()`/`beforeEach()`/`afterEach()` hook leaks.
 * - Executes `resetSharedHappyDom()` cleanly between files in `dom-shared` shards.
 * - Feeds per-file events into ONE standard `spec` reporter per shard (exact test counts,
 *   clean failure summary) and writes exact per-file wall durations to `timingOutputPath`.
 * - Emits stderr progress diagnostics (`[shard-worker] boot` / `file i/N <path>`) plus a stall
 *   watchdog that re-warns while no test event arrives, so a hung shard killed by the suite
 *   timeout in `run-tests.mjs` leaves a trail naming the exact file it was running. Without
 *   these lines a silent shard (e.g. stuck during module load before the first `▶` line) is
 *   undiagnosable from the interleaved multi-shard CI log.
 */
import { once } from 'node:events';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { finished } from 'node:stream/promises';
import { inspect } from 'node:util';
import { mock, run } from 'node:test';
import { spec } from 'node:test/reporters';
import { setTimeout as yieldTimersPhase } from 'node:timers/promises';

const ROOT_SUMMARY_DIAGNOSTIC_RE = /^(tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\s/;
/** Default silence window before the stall watchdog warns; manifest `stallWarnMs` overrides (0 disables). */
const DEFAULT_STALL_WARN_MS = 120_000;
/** Default hard silence cap before aborting a hung shard (strictly above the longest 120s legitimate test). */
const DEFAULT_STALL_ABORT_MS = 150_000;
/** Faster abort cap once all top-level tests have finished and only handle drain remains (> 60s after-hook limit). */
const DEFAULT_DRAIN_ABORT_MS = 75_000;
const RESTORED_CONSOLE_METHODS = ['error', 'warn', 'log'];
/** Per-value cap for `expected` / `actual` in dumped failure details (spec summary prints them uncapped). */
const MAX_DUMP_VALUE_CHARS = 2_000;

/**
 * One failed test from a `test:fail` event, formatted like the spec reporter's end-of-run
 * `failing tests` entry: node:test wraps the user error (test body or hook) as the `cause` of a
 * generic `ERR_TEST_FAILURE` (hook wrappers keep their `failed running <hook> hook` headline so the
 * reader knows the body itself passed), while a `subtestsFailed` parent only aggregates children
 * that are dumped on their own.
 */
function formatFailureForDump(data) {
  const name = typeof data?.name === 'string' ? data.name : '(unnamed)';
  const loc = typeof data?.file === 'string' ? ` (${data.file}:${data?.line ?? 0}:${data?.column ?? 0})` : '';
  const head = `\u2716 ${name}${loc}`;
  const error = data?.details?.error;
  if (error == null) return head;
  const failureType = typeof error.failureType === 'string' ? error.failureType : '';
  if (failureType === 'subtestsFailed') return `${head}: ${error.message ?? 'subtests failed'}`;
  const prefix = failureType === 'hookFailed' && typeof error.message === 'string' ? `${error.message}: ` : '';
  const userError = error.cause != null && typeof error.cause === 'object' ? error.cause : error;
  return `${head}\n    ${prefix}${describeUserError(userError)}`;
}

function describeUserError(userError) {
  const body = typeof userError.stack === 'string' && userError.stack !== '' ? userError.stack : String(userError.message ?? userError);
  const valueLine = (label, value) =>
    value === undefined ? '' : `\n    ${label}: ${inspect(value, { depth: 4, maxArrayLength: 40 }).slice(0, MAX_DUMP_VALUE_CHARS)}`;
  return `${body.split('\n').join('\n    ')}${valueLine('actual', userError.actual)}${valueLine('expected', userError.expected)}`;
}

function snapshotProcessEnv() {
  return { ...process.env };
}

function restoreProcessEnv(snapshot) {
  for (const key of Object.keys(process.env)) {
    if (!Object.hasOwn(snapshot, key)) {
      delete process.env[key];
    }
  }
  for (const [key, value] of Object.entries(snapshot)) {
    if (value === undefined) {
      delete process.env[key];
    } else if (process.env[key] !== value) {
      process.env[key] = value;
    }
  }
}

function snapshotConsoleMethods() {
  return RESTORED_CONSOLE_METHODS.map((name) => ({
    name,
    desc: Object.getOwnPropertyDescriptor(console, name),
    value: console[name],
  }));
}

function restoreConsoleMethods(snapshots) {
  for (const snap of snapshots) {
    const curDesc = Object.getOwnPropertyDescriptor(console, snap.name);
    if (console[snap.name] !== snap.value || Boolean(curDesc) !== Boolean(snap.desc)) {
      try {
        if (snap.desc) {
          Object.defineProperty(console, snap.name, snap.desc);
        } else {
          delete console[snap.name];
        }
      } catch {
        try {
          console[snap.name] = snap.value;
        } catch {
          // Ignore read-only console property
        }
      }
    }
  }
}

function restoreDescriptor(target, prop, snapshotDesc) {
  const curDesc = Object.getOwnPropertyDescriptor(target, prop);
  const same =
    snapshotDesc === curDesc ||
    (Boolean(snapshotDesc) &&
      Boolean(curDesc) &&
      snapshotDesc.value === curDesc.value &&
      snapshotDesc.get === curDesc.get &&
      snapshotDesc.set === curDesc.set &&
      snapshotDesc.writable === curDesc.writable &&
      snapshotDesc.enumerable === curDesc.enumerable &&
      snapshotDesc.configurable === curDesc.configurable);
  if (same) return;
  try {
    if (snapshotDesc) {
      Object.defineProperty(target, prop, snapshotDesc);
    } else {
      delete target[prop];
    }
  } catch {
    // Ignore non-configurable property
  }
}

function writeJsonAtomic(filePath, data) {
  try {
    mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    writeFileSync(tmp, JSON.stringify(data), 'utf8');
    renameSync(tmp, filePath);
  } catch {
    // Timing output is best-effort and must never fail the test run.
  }
}

async function writeEvent(reporter, event) {
  if (!reporter.write(event)) {
    await once(reporter, 'drain');
  }
}

function summarizeActiveHandles() {
  try {
    const getHandles = /** @type {(() => unknown[]) | undefined} */ (
      Reflect.get(process, '_getActiveHandles')
    );
    if (typeof getHandles !== 'function') return 'unavailable';
    const handles = getHandles.call(process);
    if (!Array.isArray(handles) || handles.length === 0) return 'none';
    /** @type {Map<string, number>} */
    const counts = new Map();
    for (const handle of handles) {
      const name =
        handle && typeof handle === 'object' && handle.constructor?.name
          ? String(handle.constructor.name)
          : typeof handle;
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    return Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([name, count]) => `${name}×${count}`)
      .join(', ');
  } catch {
    return 'unavailable';
  }
}

async function main() {
  const manifestPath = process.argv[2];
  if (!manifestPath) {
    console.error('[shard-worker] usage: shard-worker.mjs <manifest.json>');
    process.exit(2);
  }

  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const {
    pool = 'pure',
    repoRoot = process.cwd(),
    files = [],
    ipcQueue = false,
    timingOutputPath = null,
    testTimeoutMs = 20_000,
    stallWarnMs = DEFAULT_STALL_WARN_MS,
    stallAbortMs = DEFAULT_STALL_ABORT_MS,
    drainAbortMs = DEFAULT_DRAIN_ABORT_MS,
  } = manifest;

  const useIpcQueue = ipcQueue === true && typeof process.send === 'function';

  // First line the process ever prints: its absence in the log means the hang is before this
  // module even ran (tsx / esbuild boot), not inside a test file.
  console.error(
    `[shard-worker] boot pool=${pool} ${useIpcQueue ? 'mode=ipc' : `files=${files.length}`} pid=${process.pid}`,
  );

  let resetDomFn = null;
  if (pool === 'dom-shared') {
    const mod = await import('./dom-shard-preload.mjs');
    resetDomFn = mod.resetSharedHappyDom;
  }

  // Two-stage stall watchdog:
  // 1. Warn after `stallWarnMs` of silence and dump any already-recorded failures once;
  // 2. Abort fail-fast with exit code 124 (plus active ref'ed handle summary) after `drainAbortMs`
  //    when all top-level tests finished and only leaked handles block event-loop drain, or after
  //    `stallAbortMs` for any other hung file — preventing a single leaked handle from blocking
  //    the whole suite for the 10-minute `DEFAULT_SUITE_TIMEOUT_MS`.
  let stallTimer = null;
  let lastEventAtMs = 0;
  let lastWarnAtMs = 0;
  let stallLabel = '';
  let lastEventType = 'none';
  let inFlightTopLevel = 0;
  let sawAnyTopLevelFinish = false;
  let fileFailures = [];
  let fileFailuresDumped = 0;
  const touchProgress = (type, data) => {
    const now = performance.now();
    lastEventAtMs = now;
    lastWarnAtMs = now;
    lastEventType = type;
    if ((data?.nesting ?? 0) === 0) {
      if (type === 'test:start') {
        inFlightTopLevel += 1;
      } else if (type === 'test:pass' || type === 'test:fail') {
        inFlightTopLevel = Math.max(0, inFlightTopLevel - 1);
        sawAnyTopLevelFinish = true;
      }
    }
  };
  const disarmStallWatchdog = () => {
    if (stallTimer) clearInterval(stallTimer);
    stallTimer = null;
  };
  const dumpStalledFileFailures = () => {
    if (fileFailures.length === fileFailuresDumped) return;
    const batch = fileFailures.slice(fileFailuresDumped);
    fileFailuresDumped = fileFailures.length;
    console.error(
      `[shard-worker] ${batch.length} failed test(s) recorded in ${stallLabel} before the stall ` +
        `(the spec summary is never printed if this shard is killed):`,
    );
    for (const data of batch) {
      console.error(`  ${formatFailureForDump(data).split('\n').join('\n  ')}`);
    }
  };
  const armStallWatchdog = (label) => {
    disarmStallWatchdog();
    stallLabel = label;
    lastEventType = 'none';
    inFlightTopLevel = 0;
    sawAnyTopLevelFinish = false;
    fileFailures = [];
    fileFailuresDumped = 0;
    const positiveThresholds = [stallWarnMs, stallAbortMs, drainAbortMs].filter((ms) => ms > 0);
    if (positiveThresholds.length === 0) return;
    touchProgress('file-start');
    const tickMs = Math.max(25, Math.min(Math.min(...positiveThresholds), 5_000));
    stallTimer = setInterval(() => {
      const now = performance.now();
      const silentMs = Math.round(now - lastEventAtMs);
      if (stallWarnMs > 0 && silentMs >= stallWarnMs && now - lastWarnAtMs >= stallWarnMs) {
        console.error(
          `[shard-worker] stall: no test event for ${silentMs}ms while running ${stallLabel} ` +
            `(last event: ${lastEventType}); if this repeats until abort/timeout, this file is hung`,
        );
        dumpStalledFileFailures();
        lastWarnAtMs = now;
      }
      const inDrainPhase = sawAnyTopLevelFinish && inFlightTopLevel <= 0;
      const effectiveAbortMs =
        inDrainPhase && drainAbortMs > 0
          ? stallAbortMs > 0
            ? Math.min(stallAbortMs, drainAbortMs)
            : drainAbortMs
          : stallAbortMs > 0
            ? stallAbortMs
            : 0;
      if (effectiveAbortMs > 0 && silentMs >= effectiveAbortMs) {
        dumpStalledFileFailures();
        const phase = inDrainPhase ? 'post-test-drain' : 'in-test';
        console.error(
          `[shard-worker] abort: hung for ${silentMs}ms while running ${stallLabel} ` +
            `(last event: ${lastEventType}, phase: ${phase}, active handles: ${summarizeActiveHandles()}); exiting 124`,
        );
        disarmStallWatchdog();
        process.exit(124);
      }
    }, tickMs);
    stallTimer.unref?.();
  };

  const totals = {
    tests: 0,
    suites: 0,
    passed: 0,
    failed: 0,
    cancelled: 0,
    skipped: 0,
    todo: 0,
    topLevel: 0,
  };
  /** @type {Record<string, number>} */
  const perFileTimings = {};
  /** @type {string[]} */
  const completedFileList = [];
  let anyFailed = false;
  let completedFiles = 0;
  let dispatchedFiles = 0;
  const shardStartMs = performance.now();

  const reporter = new spec();
  reporter.pipe(process.stdout, { end: false });

  const pendingIpcMsgs = [];
  let waitingIpcResolve = null;
  const deliverIpcMsg = (msg) => {
    if (waitingIpcResolve) {
      const resolve = waitingIpcResolve;
      waitingIpcResolve = null;
      resolve(msg);
    } else {
      pendingIpcMsgs.push(msg);
    }
  };
  const onIpcMessage = (msg) => deliverIpcMsg(msg);
  const onIpcDisconnect = () => deliverIpcMsg({ type: 'done' });
  if (useIpcQueue) {
    process.on('message', onIpcMessage);
    process.on('disconnect', onIpcDisconnect);
  }
  const receiveIpc = () =>
    pendingIpcMsgs.length > 0
      ? Promise.resolve(pendingIpcMsgs.shift())
      : new Promise((resolve) => {
          waitingIpcResolve = resolve;
        });

  try {
    let staticIdx = 0;
    while (true) {
      let relPath;
      let fileIndex;
      let fileTotal;
      if (useIpcQueue) {
        if (!process.connected) break;
        process.channel?.ref?.();
        process.send({ type: 'next' });
        const job = await receiveIpc();
        process.channel?.unref?.();
        if (!job || job.type === 'done' || typeof job.file !== 'string') break;
        // Leave the IPC I/O poll callback before starting node:test so macrotasks (e.g. setTimeout(0))
        // align with static shard-worker execution order.
        await new Promise((resolve) => setImmediate(resolve));
        relPath = job.file;
        fileIndex = typeof job.index === 'number' ? job.index : dispatchedFiles + 1;
        fileTotal = typeof job.total === 'number' ? job.total : fileIndex;
      } else {
        if (staticIdx >= files.length) break;
        relPath = files[staticIdx];
        fileIndex = staticIdx + 1;
        fileTotal = files.length;
        staticIdx += 1;
      }
      dispatchedFiles += 1;

      const absPath = path.isAbsolute(relPath) ? relPath : path.join(repoRoot, relPath);
      const envSnapshot = snapshotProcessEnv();
      const consoleSnapshots = snapshotConsoleMethods();
      const fetchDescSnapshot = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
      const fileStartMs = performance.now();
      let fileSuccess = true;
      let sawSummary = false;
      const fileLabel = `file ${fileIndex}/${fileTotal} ${relPath.split(path.sep).join('/')}`;
      console.error(`[shard-worker] ${fileLabel}`);
      armStallWatchdog(fileLabel);

      try {
        const stream = run({
          files: [absPath],
          isolation: 'none',
          concurrency: 1,
          timeout: testTimeoutMs,
        });

        for await (const ev of stream) {
          touchProgress(ev.type, ev.data);
          if (ev.type === 'test:summary') {
            sawSummary = true;
            if (!ev.data?.success) {
              fileSuccess = false;
              anyFailed = true;
            }
            const c = ev.data?.counts;
            if (c) {
              totals.tests += c.tests ?? 0;
              totals.suites += c.suites ?? 0;
              totals.passed += c.passed ?? 0;
              totals.failed += c.failed ?? 0;
              totals.cancelled += c.cancelled ?? 0;
              totals.skipped += c.skipped ?? 0;
              totals.todo += c.todo ?? 0;
              totals.topLevel += c.topLevel ?? 0;
            }
            continue;
          }

          if (
            ev.type === 'test:diagnostic' &&
            ev.data?.nesting === 0 &&
            typeof ev.data?.message === 'string' &&
            ROOT_SUMMARY_DIAGNOSTIC_RE.test(ev.data.message)
          ) {
            // Suppress per-file summary lines; emit one clean aggregated summary at shard end.
            continue;
          }

          if (ev.type === 'test:fail') {
            fileSuccess = false;
            anyFailed = true;
            fileFailures.push(ev.data);
          }
          await writeEvent(reporter, ev);
        }
        const normalizedRel = relPath.split(path.sep).join('/');
        if (sawSummary) {
          completedFiles += 1;
          completedFileList.push(normalizedRel);
        } else {
          fileSuccess = false;
          anyFailed = true;
          console.error(`[shard-worker] missing test:summary for ${relPath}`);
        }
      } catch (err) {
        fileSuccess = false;
        anyFailed = true;
        console.error(`[shard-worker] error running ${relPath}:`, err);
      } finally {
        disarmStallWatchdog();
        const elapsedMs = Math.max(1, Math.round(performance.now() - fileStartMs));
        if (fileSuccess) {
          perFileTimings[relPath.split(path.sep).join('/')] = elapsedMs;
        }
        try {
          mock.restoreAll();
        } catch {
          // Best-effort mock teardown between sequential files
        }
        restoreProcessEnv(envSnapshot);
        restoreConsoleMethods(consoleSnapshots);
        restoreDescriptor(globalThis, 'fetch', fetchDescSnapshot);
        if (resetDomFn) {
          resetDomFn();
        }
      }

      if (useIpcQueue && process.connected) {
        process.send({
          type: 'file-done',
          file: relPath.split(path.sep).join('/'),
          completed: sawSummary,
        });
      }

      // Yield one check-phase turn so Node's internal node:test root finishes tearing down
      // before the next sequential `run({ isolation: 'none' })` call starts.
      if (useIpcQueue || staticIdx < files.length) {
        await new Promise((resolve) => setImmediate(resolve));
        // Then yield one timers phase through a Node-native timer (never the global `setTimeout`,
        // which happy-dom owns in a dom-shared worker and which never fires once a window is closed).
        // The dom-shared inter-file reset navigates the URL back to `/`, and happy-dom dispatches the
        // resulting `hashchange` on a zero-delay timer (clamped to >= 1ms by Node): a check-phase yield
        // alone can start the next file before it fires, so the stale event lands in that file's first
        // macrotask and closes overlays that dismiss on navigation. The reset's timer is always created
        // before (or with) this same-delay timer, so it is dispatched first within the timers phase.
        await yieldTimersPhase(0);
      }
    }
  } finally {
    if (useIpcQueue) {
      process.off('message', onIpcMessage);
      process.off('disconnect', onIpcDisconnect);
    }
  }

  const expectedFiles = useIpcQueue ? dispatchedFiles : files.length;
  if (completedFiles !== expectedFiles) {
    anyFailed = true;
    console.error(`[shard-worker] invariant violation: completed ${completedFiles}/${expectedFiles} files`);
  }

  const totalDurationMs = performance.now() - shardStartMs;
  const diagnosticLines = [
    `tests ${totals.tests}`,
    `suites ${totals.suites}`,
    `pass ${totals.passed}`,
    `fail ${totals.failed}`,
    `cancelled ${totals.cancelled}`,
    `skipped ${totals.skipped}`,
    `todo ${totals.todo}`,
    `duration_ms ${totalDurationMs}`,
  ];
  for (const message of diagnosticLines) {
    await writeEvent(reporter, { type: 'test:diagnostic', data: { nesting: 0, message } });
  }
  await writeEvent(reporter, {
    type: 'test:summary',
    data: {
      success: !anyFailed,
      counts: totals,
      duration_ms: totalDurationMs,
    },
  });

  reporter.end();
  await finished(reporter);

  if (timingOutputPath) {
    writeJsonAtomic(timingOutputPath, {
      pool,
      files: perFileTimings,
      completedFiles: completedFileList,
      counts: totals,
      success: !anyFailed,
    });
  }

  if (anyFailed) {
    process.exitCode = 1;
  }
}

await main();
