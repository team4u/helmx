#!/usr/bin/env node
/**
 * Cross-platform test entry point (Windows is the primary target environment).
 *
 * Why it exists: the real runtime is Windows, where Unix `timeout 180s` is unavailable and
 * unreliable; this script provides the same protection in userspace via plain Node spawn:
 * - Spawn this repo's locally installed tsx CLI directly (node <tsx/cli.mjs>); no gambling
 *   on shell aliases / npx / PATH;
 * - Per-test timeouts keep Node's native `--test-timeout=20000`, overridden per file by the
 *   tests' own `{ timeout: 60_000 }` declarations;
 * - The whole suite gets a total timeout (default 10 minutes, covering the measured ~217s
 *   full run on Windows); on timeout the full process tree is killed:
 *   Windows uses `taskkill /PID <pid> /T /F`, POSIX uses a detached process group + SIGTERM
 *   then SIGKILL after a grace period;
 * - Normal exits pass the exit code through as-is; a signal-killed child exits 128+signal;
 *   the total timeout exits 124 (GNU timeout convention);
 * - On forced termination the leader's exit does not settle immediately: grandchildren
 *   inside tsx's detached process group may ignore SIGTERM, so the KILL_GRACE_MS SIGKILL
 *   escalation and the LAST_RESORT cap stay armed, and we exit only after polling the owned
 *   process group drains (Windows has no group signals; taskkill /T /F already killed the
 *   tree, so it exits immediately) — no orphans, no infinite timers.
 *
 * Environment: HELMX_TEST_SUITE_TIMEOUT_MS overrides the total timeout (milliseconds,
 * positive integer).
 * Argument passthrough: every CLI argument this script receives is appended verbatim to the
 * tsx / node test runner (globs included).
 *
 * Note: pnpm test:force-exit additionally appends `--test-force-exit`, strictly for
 * diagnosing hung tests; a known side effect cancels 5 legitimate act() tests in
 * packages/web/test/composer-slash-skills.test.ts, so it is never the default test path.
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createParentDeathWatchdog,
  DEFAULT_GROUP_POLL_MS,
  DEFAULT_KILL_GRACE_MS,
  groupAlive,
  SIGNAL_EXIT_CODES,
  signalToExitCode,
  terminateProcessTree,
  watchDrain,
} from './lib/process-supervisor.mjs';
import {
  buildTestWorkerEnv,
  createDiagLogger,
  resolveTsxDirectRunnerArgs,
  suiteTimeoutMs,
} from './lib/test-runtime.mjs';
import {
  pruneTsxCacheIfBloated,
  pruneV8CompileCacheIfBloated,
} from './lib/tsx-cache-hygiene.mjs';

// The last-resort backstop when no exit event arrives even after the kill: this wrapper
// always exits non-zero instead of hanging or exiting 0.
const LAST_RESORT_MS = 15_000;

// This script lives at <repo root>/scripts/; anchoring to the repo root keeps dependency
// resolution working no matter the cwd it is invoked from.
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const log = createDiagLogger('run-tests');

function resolveTsxCLI() {
  // Anchor to the repo root (the script sits at <root>/scripts/) so any cwd (e.g. an IDE)
  // resolves this repo's tsx.
  const require = createRequire(path.join(repoRoot, 'package.json'));
  const pkgPath = require.resolve('tsx/package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.tsx;
  const cli = path.resolve(path.dirname(pkgPath), bin ?? 'dist/cli.mjs');
  if (!existsSync(cli)) {
    log(`local tsx CLI not found: ${cli} (run pnpm install first)`);
    process.exit(1);
  }
  return cli;
}

const startMs = Date.now();
const tsxCli = resolveTsxCLI();
const timeoutMs = suiteTimeoutMs({ prefix: 'run-tests' });

// Internal leading wrapper flags consumed by run-tests.mjs (never injected via HELMX_* env vars):
// - `--dom-preload`: injects `scripts/lib/dom-shard-preload.mjs` via NODE_OPTIONS (only for `dom-shared` shards)
// - `--shard-worker`: runs `scripts/lib/shard-worker.mjs` directly via `tsx` loader without a nested CLI wrapper
// - `--skip-cache-hygiene`: skips redundant `/tmp/tsx-*` scan when caller (`test-suites.mjs`) already pruned once
// - `--kill-grace-ms=<ms>`: overrides the POSIX SIGTERM -> SIGKILL escalation grace period (positive integer ms)
let enableDomPreload = false;
let shardWorkerMode = false;
let skipCacheHygiene = false;
let killGraceMs = DEFAULT_KILL_GRACE_MS;
const rawArgs = process.argv.slice(2);
let argIdx = 0;
while (argIdx < rawArgs.length) {
  const arg = rawArgs[argIdx];
  if (arg === '--dom-preload') {
    enableDomPreload = true;
    argIdx += 1;
  } else if (arg === '--shard-worker') {
    shardWorkerMode = true;
    argIdx += 1;
  } else if (arg === '--skip-cache-hygiene') {
    skipCacheHygiene = true;
    argIdx += 1;
  } else if (arg.startsWith('--kill-grace-ms=')) {
    const rawGrace = arg.slice('--kill-grace-ms='.length);
    const parsedGrace = Number(rawGrace);
    if (!Number.isFinite(parsedGrace) || parsedGrace <= 0 || Math.floor(parsedGrace) !== parsedGrace) {
      log(`invalid --kill-grace-ms (positive integer ms required): ${rawGrace}`);
      process.exit(2);
    }
    killGraceMs = parsedGrace;
    argIdx += 1;
  } else {
    break;
  }
}
const forwardArgs = rawArgs.slice(argIdx);

const childEnv = buildTestWorkerEnv({ repoRoot, enableDomPreload });

if (!skipCacheHygiene) {
  pruneTsxCacheIfBloated();
  if (childEnv.NODE_COMPILE_CACHE) {
    pruneV8CompileCacheIfBloated({ cacheDir: childEnv.NODE_COMPILE_CACHE });
  }
}

const runnerArgs = shardWorkerMode
  ? [...resolveTsxDirectRunnerArgs(repoRoot), path.join(repoRoot, 'scripts', 'lib', 'shard-worker.mjs'), ...forwardArgs]
  : [tsxCli, '--test', '--test-timeout=20000', ...forwardArgs];

const hasIpcChannel = typeof process.send === 'function';

// No shell involved: arguments pass through one by one, immune to string-concatenation
// injection; globs are expanded by tsx / the node test runner.
const child = spawn(process.execPath, runnerArgs, {
  stdio: hasIpcChannel ? ['inherit', 'inherit', 'inherit', 'ipc'] : 'inherit',
  env: childEnv,
  cwd: repoRoot,
  detached: process.platform !== 'win32', // POSIX detached process group, so kill(-pid) can take down the whole tree
});

let detachIpc = () => {};
if (hasIpcChannel) {
  const onChildMsg = (msg) => {
    if (process.connected) process.send(msg);
  };
  const onParentMsg = (msg) => {
    if (child.connected) child.send(msg);
  };
  child.on('message', onChildMsg);
  process.on('message', onParentMsg);
  detachIpc = () => {
    child.off('message', onChildMsg);
    process.off('message', onParentMsg);
  };
}

// POSIX parent-death watchdog: prevents orphaned test process groups (PPID=1) if
// run-tests.mjs itself is SIGKILLed.
const watchdog = child.pid != null ? createParentDeathWatchdog() : null;
if (watchdog && child.pid != null) {
  watchdog.track(child.pid);
}
const disarmWatchdog = () => watchdog?.disarm();

/** @type {ReturnType<typeof setTimeout> | null} */
let suiteTimer = null;
/** @type {{ cancel: () => void } | null} */
let terminationHandle = null;
/** @type {ReturnType<typeof setTimeout> | null} */
let lastResortTimer = null;
/** @type {{ cancel: () => void } | null} */
let drainWatcher = null;
// Lock the exit code when this script itself terminates the run (total timeout / forwarded
// signal), so later exit events cannot overwrite it.
/** @type {number | null} */
let forcedExitCode = null;

function clearTimers() {
  if (suiteTimer) {
    clearTimeout(suiteTimer);
    suiteTimer = null;
  }
  terminationHandle?.cancel();
  terminationHandle = null;
  if (lastResortTimer) {
    clearTimeout(lastResortTimer);
    lastResortTimer = null;
  }
  drainWatcher?.cancel();
  drainWatcher = null;
}

/**
 * @param {string} reason
 * @param {number} exitCode
 * @param {NodeJS.Signals} [signal]
 */
function terminate(reason, exitCode, signal = 'SIGTERM') {
  if (forcedExitCode !== null) return;
  forcedExitCode = exitCode;
  if (suiteTimer) {
    clearTimeout(suiteTimer);
    suiteTimer = null;
  }
  log(`${reason}; terminating the test process tree (pid ${child.pid})`);
  terminationHandle = terminateProcessTree(child.pid, {
    signal,
    graceMs: killGraceMs,
    label: 'run-tests',
    onDiag: log,
  });
  const lastResortMs = Math.max(LAST_RESORT_MS, killGraceMs + 10_000);
  lastResortTimer = setTimeout(() => {
    log('no exit event long after termination; forcing exit.');
    disarmWatchdog();
    process.exit(forcedExitCode ?? 1);
  }, lastResortMs);
}

child.on('error', (err) => {
  detachIpc();
  clearTimers();
  console.error('[run-tests] failed to start the test process:', err);
  disarmWatchdog();
  process.exit(1);
});

child.on('exit', (code, signal) => {
  detachIpc();
  const elapsed = ((Date.now() - startMs) / 1000).toFixed(1);
  if (forcedExitCode !== null) {
    const exitCode = forcedExitCode;
    // Forced-termination path: the leader's (tsx) exit does not mean the owned group has
    // drained — grandchildren may ignore SIGTERM. Do not clearTimers: keep the
    // KILL_GRACE_MS SIGKILL escalation and the LAST_RESORT cap, and exit only after polling
    // shows the group drained. Windows has no group signals; taskkill /T /F already killed
    // the tree, so exit immediately.
    if (process.platform === 'win32') {
      log(`force-terminated after ${elapsed}s, exiting ${exitCode}`);
      clearTimers();
      disarmWatchdog();
      process.exit(exitCode);
    }
    if (drainWatcher !== null) return;
    drainWatcher = watchDrain({
      isDrained: () => !groupAlive(child.pid),
      pollMs: DEFAULT_GROUP_POLL_MS,
      onDrained: () => {
        log(
          // Report drainage only after the owned test process group has exited.
          `force-terminated after ${((Date.now() - startMs) / 1000).toFixed(1)}s, ` +
            `owned test process group drained, exiting ${exitCode}`,
        );
        clearTimers();
        disarmWatchdog();
        process.exit(exitCode);
      },
    });
    return;
  }
  clearTimers();
  disarmWatchdog();
  if (code !== null) {
    log(`suite finished in ${elapsed}s, exit code ${code}`);
    process.exit(code);
  }
  const signalExit = signalToExitCode(signal);
  log(`suite killed by signal ${signal} after ${elapsed}s, exiting ${signalExit}`);
  process.exit(signalExit);
});

// On POSIX the child lives in its own process group, so terminal/session signals are not
// delivered automatically and must be forwarded explicitly; the Windows console broadcasts
// Ctrl+C, and forwarding stays as an idempotent backstop.
for (const signal of /** @type {const} */ (['SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGTERM'])) {
  process.on(signal, () => terminate(`received ${signal}`, SIGNAL_EXIT_CODES[signal], signal));
}

suiteTimer = setTimeout(() => {
  const hint = shardWorkerMode
    ? '; look for the last "[shard-worker] file i/N <path>" line above to identify the hung file'
    : '';
  terminate(`suite total timeout (${timeoutMs}ms; tunable via HELMX_TEST_SUITE_TIMEOUT_MS)${hint}`, 124);
}, timeoutMs);
