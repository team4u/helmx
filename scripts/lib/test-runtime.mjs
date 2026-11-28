/**
 * Shared test-runner runtime helpers deduplicated across `scripts/run-tests.mjs` and
 * `scripts/test-suites.mjs`.
 *
 * Guarantees:
 * - Never injects any `HELMX_*` environment variables (kernel `env-registry-races.test.ts`
 *   relies on host `HELMX_*` vars staying absent);
 * - Exits 2 on invalid `HELMX_TEST_SUITE_TIMEOUT_MS` when called via `suiteTimeoutMs()`;
 * - Preserves caller-provided `TSX_TSCONFIG_PATH`, `NODE_COMPILE_CACHE`, and `NODE_OPTIONS`
 *   while layering heap cap (`--max-old-space-size=1536`), `safe-test-assert.mjs`, and
 *   optional `dom-shard-preload.mjs`.
 */
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { SIGNAL_EXIT_CODES, signalToExitCode } from './process-supervisor.mjs';

export { SIGNAL_EXIT_CODES, signalToExitCode };

export const DEFAULT_SUITE_TIMEOUT_MS = 10 * 60 * 1000;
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
 * Resolve direct `node --require tsx/preflight --import <tsx>` loader arguments anchored to `repoRoot`.
 * @param {string} repoRoot
 * @returns {string[]}
 */
export function resolveTsxDirectRunnerArgs(repoRoot) {
  const req = createRequire(path.join(repoRoot, 'package.json'));
  const preflight = req.resolve('tsx/preflight');
  const loaderUrl = pathToFileURL(req.resolve('tsx')).href;
  return ['--require', preflight, '--import', loaderUrl];
}

/**
 * Build the child worker environment shared by `run-tests.mjs` and `test-suites.mjs`.
 * Never injects any `HELMX_*` env vars.
 * @param {{
 *   repoRoot: string,
 *   baseEnv?: NodeJS.ProcessEnv,
 *   enableDomPreload?: boolean,
 * }} opts
 * @returns {NodeJS.ProcessEnv}
 */
export function buildTestWorkerEnv(opts) {
  const { repoRoot, baseEnv = process.env, enableDomPreload = false } = opts;
  const env = { ...baseEnv };
  const fallback = pnpmFallbackNodePath(repoRoot);
  if (fallback) {
    env.NODE_PATH = baseEnv.NODE_PATH
      ? fallback + path.delimiter + baseEnv.NODE_PATH
      : fallback;
  }
  // At tsx runtime the @helmx/kernel / @helmx/plugins workspace packages resolve to sources:
  // this keeps a single module identity with tests importing kernel/plugin sources via
  // relative paths (otherwise dual dist/source identity silently corrupts instanceof checks).
  if (env.TSX_TSCONFIG_PATH === undefined) {
    env.TSX_TSCONFIG_PATH = path.join(repoRoot, 'tsconfig.dev.json');
  }
  if (env.NODE_COMPILE_CACHE === undefined) {
    env.NODE_COMPILE_CACHE = path.join(repoRoot, 'node_modules', '.cache', 'v8-compile-cache');
  }

  const safeTestAssertUrl = pathToFileURL(path.join(repoRoot, 'scripts', 'lib', 'safe-test-assert.mjs')).href;
  const existing = env.NODE_OPTIONS?.trim() ?? '';
  const parts = existing ? [existing] : [];
  if (!/(?:^|\s)--max-old-space-size(?:=|\s|$)/.test(existing)) {
    parts.push(`--max-old-space-size=${DEFAULT_TEST_HEAP_MB}`);
  }
  const safeImportFlag = `--import=${safeTestAssertUrl}`;
  if (!existing.includes(safeImportFlag)) {
    parts.push(safeImportFlag);
  }
  if (enableDomPreload) {
    const domPreloadUrl = pathToFileURL(path.join(repoRoot, 'scripts', 'lib', 'dom-shard-preload.mjs')).href;
    const domImportFlag = `--import=${domPreloadUrl}`;
    if (!existing.includes(domImportFlag)) {
      parts.push(domImportFlag);
    }
  }
  env.NODE_OPTIONS = parts.join(' ');
  return env;
}
