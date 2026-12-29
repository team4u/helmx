#!/usr/bin/env node
/**
 * Cross-platform single-invocation Vitest runner with total suite timeout & process-tree cleanup.
 * Usage: node scripts/run-tests.mjs [--force-process-isolation] [--kill-grace-ms=<ms>] <files-or-vitest-flags...>
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { acquireTestBudget } from './lib/worktree-concurrency.mjs';
import { generateUiHig } from './generate-ui-hig.mjs';
import { createParentDeathWatchdog, DEFAULT_KILL_GRACE_MS, superviseChild } from './lib/process-supervisor.mjs';
import {
  buildTestWorkerEnv,
  createDiagLogger,
  DEFAULT_SUITE_TIMEOUT_MS,
  ISOLATED_SUITE_TIMEOUT_MS,
  resolveVitestCli,
  suiteTimeoutMs,
} from './lib/test-runtime.mjs';

const LAST_RESORT_MS = 15_000;
const repoRoot = path.resolve(import.meta.dirname, '..');
const log = createDiagLogger('run-tests');

// Vitest wraps collection and execution in the environment's setup/teardown
// even on failures. Warm workers give back their token between files.
/** @type {import('vitest/environments').Environment} */
export default {
  name: 'node',
  transformMode: 'ssr',
  async setup(global, options) {
    const { builtinEnvironments } = await import('vitest/environments');
    const release = await acquireTestBudget(repoRoot);
    try {
      const node = await builtinEnvironments.node.setup(global, options);
      return {
        async teardown(target) {
          try {
            await node.teardown(target);
          } finally {
            release();
          }
        },
      };
    } catch (err) {
      release();
      throw err;
    }
  },
};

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
  watchdog?.track(child.pid);
  try {
    const { code, signal, stop } = await superviseChild(child, {
      timeout: { ms: timeoutMs, reason: `suite total timeout (${timeoutMs}ms; tunable via HELMX_TEST_SUITE_TIMEOUT_MS)` },
      label: prefix, signals: ['SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGTERM'], drainOnFailure: true,
      cleanupGraceMs: killGraceMs, lastResortMs: Math.max(LAST_RESORT_MS, killGraceMs + 10_000),
      onStop: reason => stepLog(`${reason}; terminating the test process tree (pid ${child.pid})`),
    });
    const elapsed = ((Date.now() - startMs) / 1000).toFixed(1);
    if (stop) {
      const status = stop === 'forced' ? 'drain cap reached, ' : isWin ? '' : 'owned test process group drained, ';
      stepLog(`force-terminated after ${elapsed}s, ${status}exiting ${code}`);
    } else if (signal) stepLog(`suite killed by signal ${signal} after ${elapsed}s, exiting ${code}`);
    else stepLog(`suite finished in ${elapsed}s, exit code ${code}`);
    return code;
  } catch (err) {
    console.error(`[${prefix}] failed to start the test process:`, err);
    return 1;
  } finally {
    watchdog?.disarm();
  }
}

if (import.meta.main) {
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
  const code = await runVitestSupervised({ argv: passthrough, forceIsolate, useDist, killGraceMs, prefix: 'run-tests' });
  process.exit(code);
}
