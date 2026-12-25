#!/usr/bin/env node
/**
 * Cross-platform single-invocation Vitest runner with total suite timeout & process-tree cleanup.
 * Usage: node scripts/run-tests.mjs [--force-process-isolation] [--kill-grace-ms=<ms>] <files-or-vitest-flags...>
 */
import { spawn } from 'node:child_process';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { resolveTestConcurrency } from './lib/test-concurrency.mjs';
import { acquireWorktreeRunnerBudget } from './lib/worktree-concurrency.mjs';
import { fileURLToPath } from 'node:url';
import { generateUiHig } from './generate-ui-hig.mjs';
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
  DEFAULT_SUITE_TIMEOUT_MS,
  ISOLATED_SUITE_TIMEOUT_MS,
  resolveVitestCli,
  suiteTimeoutMs,
} from './lib/test-runtime.mjs';

const LAST_RESORT_MS = 15_000;
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const log = createDiagLogger('run-tests');

/** Register once per CLI, including when an isolated pool shares the same suite. */
export function configureTestConcurrency() {
  const raw = process.env.TEST_CONCURRENCY;
  const baseBudget = resolveTestConcurrency(raw, availableParallelism());
  const lease = acquireWorktreeRunnerBudget({
    repoRoot, kind: 'test-suites', baseBudget, explicitOverride: !!raw,
  });
  process.once('exit', lease.release);
  if (lease.budget !== baseBudget) {
    process.env.TEST_CONCURRENCY = String(lease.budget);
    log(`active test runners: ${lease.activePeers}, worker budget reduced from ${baseBudget} to ${lease.budget}`);
  }
  return lease.budget;
}

/**
 * Run Vitest under unified suite timeout, signal forwarding, parent-death watchdog, and process-tree drain.
 * @param {{
 *   argv: string[],
 *   forceIsolate?: boolean,
 *   useDist?: boolean,
 *   killGraceMs?: number,
 *   prefix?: string,
 * }} opts
 * @returns {Promise<number>}
 */
export async function runVitestSupervised({
  argv,
  forceIsolate = false,
  useDist = false,
  killGraceMs = DEFAULT_KILL_GRACE_MS,
  prefix = 'run-tests',
}) {
  if (!useDist) generateUiHig(repoRoot);
  const stepLog = createDiagLogger(prefix);
  const startMs = Date.now();
  const timeoutMs = suiteTimeoutMs({ prefix, defaultMs: forceIsolate ? ISOLATED_SUITE_TIMEOUT_MS : DEFAULT_SUITE_TIMEOUT_MS });
  const vitestCli = resolveVitestCli(repoRoot);
  const env = buildTestWorkerEnv({ repoRoot, forceIsolate, useDist });
  const isWin = process.platform === 'win32';

  const child = spawn(
    process.execPath,
    ['--max-semi-space-size=48', '--v8-pool-size=3', vitestCli, 'run', '--config', path.join(repoRoot, 'vitest.config.ts'), ...argv],
    {
      cwd: repoRoot,
      env,
      stdio: 'inherit',
      detached: !isWin,
      windowsHide: true,
    },
  );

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
  /** @type {number | null} */
  let forcedExitCode = null;
  let settled = false;

  const clearTimers = () => {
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
  };

  /** @type {Array<[NodeJS.Signals, () => void]>} */
  const sigHandlers = [];
  const detachSignals = () => {
    for (const [sig, handler] of sigHandlers) {
      process.off(sig, handler);
    }
    sigHandlers.length = 0;
  };

  return new Promise((resolve) => {
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimers();
      detachSignals();
      disarmWatchdog();
      resolve(code);
    };

    /**
     * @param {string} reason
     * @param {number} exitCode
     * @param {NodeJS.Signals} [signal]
     */
    const terminate = (reason, exitCode, signal = 'SIGTERM') => {
      if (forcedExitCode !== null) return;
      forcedExitCode = exitCode;
      if (suiteTimer) {
        clearTimeout(suiteTimer);
        suiteTimer = null;
      }
      stepLog(`${reason}; terminating the test process tree (pid ${child.pid})`);
      if (child.pid != null) {
        terminationHandle = terminateProcessTree(child.pid, {
          signal,
          graceMs: killGraceMs,
          label: prefix,
          onDiag: stepLog,
        });
      }
      const lastResortMs = Math.max(LAST_RESORT_MS, killGraceMs + 10_000);
      lastResortTimer = setTimeout(() => {
        stepLog('no exit event long after termination; forcing exit.');
        finish(forcedExitCode ?? 1);
      }, lastResortMs);
      lastResortTimer.unref?.();
    };

    for (const signal of /** @type {const} */ (['SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGTERM'])) {
      const handler = () => terminate(`received ${signal}`, SIGNAL_EXIT_CODES[signal], signal);
      sigHandlers.push([signal, handler]);
      process.on(signal, handler);
    }

    suiteTimer = setTimeout(() => {
      terminate(`suite total timeout (${timeoutMs}ms; tunable via HELMX_TEST_SUITE_TIMEOUT_MS)`, 124);
    }, timeoutMs);
    suiteTimer.unref?.();

    child.on('error', (err) => {
      console.error(`[${prefix}] failed to start the test process:`, err);
      finish(1);
    });

    child.on('exit', (code, signal) => {
      const elapsed = ((Date.now() - startMs) / 1000).toFixed(1);
      if (forcedExitCode !== null) {
        const exitCode = forcedExitCode;
        if (isWin || child.pid == null) {
          stepLog(`force-terminated after ${elapsed}s, exiting ${exitCode}`);
          finish(exitCode);
          return;
        }
        if (drainWatcher !== null) return;
        const drainCapMs = Math.max(LAST_RESORT_MS, killGraceMs + 10_000);
        drainWatcher = watchDrain({
          isDrained: () => !groupAlive(child.pid),
          pollMs: DEFAULT_GROUP_POLL_MS,
          lastResortMs: drainCapMs,
          checkImmediately: true,
          onDrained: () => {
            stepLog(
              `force-terminated after ${((Date.now() - startMs) / 1000).toFixed(1)}s, ` +
                `owned test process group drained, exiting ${exitCode}`,
            );
            finish(exitCode);
          },
          onLastResort: () => {
            stepLog(`force-terminated after ${((Date.now() - startMs) / 1000).toFixed(1)}s, drain cap reached, exiting ${exitCode}`);
            finish(exitCode);
          },
        });
        return;
      }

      if (code !== null) {
        stepLog(`suite finished in ${elapsed}s, exit code ${code}`);
        finish(code);
        return;
      }
      const signalExit = signalToExitCode(signal);
      stepLog(`suite killed by signal ${signal} after ${elapsed}s, exiting ${signalExit}`);
      finish(signalExit);
    });
  });
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const raw = process.argv.slice(2);
  let forceIsolate = false;
  let useDist = false;
  let killGraceMs = DEFAULT_KILL_GRACE_MS;
  /** @type {string[]} */
  const passthrough = [];
  for (let i = 0; i < raw.length; i += 1) {
    const arg = raw[i];
    if (arg === '--' && i === 0) continue;
    if (arg === '--force-process-isolation') {
      forceIsolate = true;
    } else if (arg === '--use-dist') {
      useDist = true;
    } else if (arg.startsWith('--kill-grace-ms=')) {
      const n = Number(arg.slice('--kill-grace-ms='.length));
      if (!Number.isInteger(n) || n <= 0) {
        log(`invalid --kill-grace-ms (positive integer ms required): ${arg}`);
        process.exit(2);
      }
      killGraceMs = n;
    } else {
      passthrough.push(arg);
    }
  }
  if (passthrough.length === 0) {
    log('usage: node scripts/run-tests.mjs <test-file-or-vitest-arg...>');
    process.exit(2);
  }
  configureTestConcurrency();
  const code = await runVitestSupervised({ argv: passthrough, forceIsolate, useDist, killGraceMs, prefix: 'run-tests' });
  process.exit(code);
}
