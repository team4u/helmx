/**
 * Shared test-runner runtime helpers for `scripts/run-tests.mjs` and `scripts/test-suites.mjs`.
 *
 * Guarantees:
 * - Never injects any `HELMX_*` environment variables (`env-registry-races.test.ts` invariant);
 * - Exits 2 on invalid `HELMX_TEST_SUITE_TIMEOUT_MS`;
 * - Preserves `NODE_PATH` `.pnpm/node_modules` fallback (for temp-dir external plugins) and V8 compile cache.
 */
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { SIGNAL_EXIT_CODES, signalToExitCode } from './process-supervisor.mjs';

export { SIGNAL_EXIT_CODES, signalToExitCode };

export const DEFAULT_SUITE_TIMEOUT_MS = 10 * 60 * 1000;
/**
 * Full process isolation gives every test file a fresh process, which makes the suite 2 to 3 times slower than
 * the warm mode (GitHub runners: 7 to 11 minutes healthy vs ~3.5 minutes warm). Sharing the 10-minute default left
 * less than 10% headroom: run 50196709829 was terminated at 600s on a runner ~20% slower than usual while all
 * 626/710 finished files were green. 30 minutes is ~2.7x the slowest healthy run and stays below the workflow's
 * 45-minute job timeout, so the runner's own diagnostic fires before GitHub cancels the job.
 */
export const ISOLATED_SUITE_TIMEOUT_MS = 30 * 60 * 1000;
export const DEFAULT_TEST_HEAP_MB = 1536;

/**
 * Format a runner diagnostic line with a uniform `[<prefix>] <message>` tag.
 * @param {string} prefix
 * @param {string} message
 * @returns {string}
 */
export function formatDiag(prefix, message) {
  return `[${prefix}] ${message}`;
}

/**
 * Create a bound stderr diagnostic logger with a uniform `[<prefix>]` tag.
 * @param {string} prefix
 * @param {(line: string) => void} [write]
 * @returns {(message: string) => void}
 */
export function createDiagLogger(prefix, write = (line) => console.error(line)) {
  return (message) => write(formatDiag(prefix, message));
}

/**
 * Parse a positive integer timeout value in milliseconds (or return `defaultMs` when empty).
 * @param {string | undefined} raw
 * @param {number} [defaultMs]
 * @returns {number}
 */
export function parseSuiteTimeoutMs(raw, defaultMs = DEFAULT_SUITE_TIMEOUT_MS) {
  if (raw === undefined || raw === '') return defaultMs;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0 || Math.floor(n) !== n) {
    throw new RangeError(`invalid HELMX_TEST_SUITE_TIMEOUT_MS (positive integer ms required): ${raw}`);
  }
  return n;
}

/**
 * Read and validate `HELMX_TEST_SUITE_TIMEOUT_MS`.
 * Prints a formatted diagnostic and exits with code 2 when invalid (unless `onInvalid` is supplied).
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   prefix?: string,
 *   defaultMs?: number,
 *   onInvalid?: (message: string) => never,
 * }} [opts]
 * @returns {number}
 */
export function suiteTimeoutMs(opts = {}) {
  const {
    env = process.env,
    prefix = 'test-runtime',
    defaultMs = DEFAULT_SUITE_TIMEOUT_MS,
    onInvalid,
  } = opts;
  try {
    return parseSuiteTimeoutMs(env.HELMX_TEST_SUITE_TIMEOUT_MS, defaultMs);
  } catch (err) {
    const formatted = formatDiag(prefix, err instanceof Error ? err.message : String(err));
    if (onInvalid) return onInvalid(formatted);
    console.error(formatted);
    process.exit(2);
  }
}

/**
 * pnpm's `.bin` shim stuffs `node_modules/.pnpm/node_modules` into `NODE_PATH`, which external
 * plugins dynamically loaded from a tmpdir in tests rely on to resolve `@helmx/protocol`;
 * when bypassing the shim and calling Node directly, rebuilding the equivalent is enough.
 * @param {string} repoRoot
 * @returns {string}
 */
export function pnpmFallbackNodePath(repoRoot) {
  const fallback = path.join(repoRoot, 'node_modules', '.pnpm', 'node_modules');
  return existsSync(fallback) ? fallback : '';
}

/**
 * Resolve the locally installed Vitest CLI entry point anchored to `repoRoot`.
 * @param {string} repoRoot
 * @returns {string}
 */
export function resolveVitestCli(repoRoot) {
  const req = createRequire(path.join(repoRoot, 'package.json'));
  const pkgPath = req.resolve('vitest/package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.vitest;
  return path.resolve(path.dirname(pkgPath), bin ?? 'vitest.mjs');
}

/**
 * Build the child worker environment shared by `run-tests.mjs` and `test-suites.mjs`.
 * Never injects any `HELMX_*` env vars.
 * @param {{
 *   repoRoot: string,
 *   baseEnv?: NodeJS.ProcessEnv,
 *   forceIsolate?: boolean,
 *   useDist?: boolean,
 * }} opts
 * @returns {NodeJS.ProcessEnv}
 */
export function buildTestWorkerEnv(opts) {
  const { repoRoot, baseEnv = process.env, forceIsolate = false, useDist = false } = opts;
  const env = { ...baseEnv };
  const fallback = pnpmFallbackNodePath(repoRoot);
  if (fallback) {
    const existingPaths = (baseEnv.NODE_PATH ?? '').split(path.delimiter).filter(Boolean);
    if (!existingPaths.includes(fallback)) {
      env.NODE_PATH = baseEnv.NODE_PATH ? `${fallback}${path.delimiter}${baseEnv.NODE_PATH}` : fallback;
    }
  }
  if (env.NODE_COMPILE_CACHE === undefined) {
    env.NODE_COMPILE_CACHE = path.join(repoRoot, 'node_modules', '.cache', 'v8-compile-cache');
  }
  if (forceIsolate) {
    env.VITEST_FORCE_ISOLATE = '1';
  }
  if (useDist && env.VITEST_USE_DIST === undefined) {
    env.VITEST_USE_DIST = '1';
  }
  const existing = env.NODE_OPTIONS?.trim() ?? '';
  if (!/(?:^|\s)--max-old-space-size(?:=|\s|$)/.test(existing)) {
    env.NODE_OPTIONS = existing
      ? `${existing} --max-old-space-size=${DEFAULT_TEST_HEAP_MB}`
      : `--max-old-space-size=${DEFAULT_TEST_HEAP_MB}`;
  }
  return env;
}
