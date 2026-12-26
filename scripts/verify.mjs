#!/usr/bin/env node
/**
 * Parallel verification DAG orchestrator (`pnpm verify`).
 *
 * Replaces the 5-stage serial `&&` chain (`build && typecheck:only && lint && check:hygiene &&
 * test:all:run`) with a two-phase pipeline:
 * - Phase 1 (build + static gates DAG): starts `tsc -b tsconfig.build.json`, `build-web`,
 *   `oxlint`, and `check:hygiene` concurrently at t=0; once `tsc -b` succeeds, immediately starts
 *   post-tsc generators (`copy-plugin-clients`, `generate-sdk-types`) alongside `typecheck:only`;
 *   once `build-web` and post-tsc generators finish, runs `build-payload` concurrently with any
 *   remaining `typecheck:only` work. Never starts tests if Phase 1 fails.
 * - Phase 2 (all tests): gives `test-suites.mjs all` exclusive access to all worker cores once
 *   Phase 1 passes (zero CPU contention with Vite/tsc/esbuild).
 *
 * Usage:
 *   node scripts/verify.mjs [--force|-f] [--skip-tests] [--quiet|-q]
 *
 * Exit codes: 0 success; non-zero child/stage exit code on failure; 2 on CLI usage errors.
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { planBuildStages, runBuildPlan } from './build.mjs';
import { EARLY_TYPECHECK_TARGETS, POST_TSC_TYPECHECK_TARGETS, runParallelTypecheck } from './typecheck.mjs';
import { runManagedCommand } from './lib/spawn-checked.mjs';
import { planTestCasRun, recordTestCasPass } from './lib/test-cas.mjs';

const defaultRepoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const defaultTscBin = require.resolve('typescript/bin/tsc');
const defaultOxlintBin = path.join(path.dirname(require.resolve('oxlint/package.json')), 'bin', 'oxlint');

export function verifyUsageText() {
  return `Usage: node scripts/verify.mjs [--force|-f] [--skip-tests] [--quiet|-q]
  --force, -f   Force clean dist rebuild (equivalent to HELMX_CLEAN_DIST=1)
  --skip-tests  Run build + static gates DAG only (skip Phase 2 test suite)
  --quiet, -q   Suppress non-error Phase 1 output and timing summary`;
}

export class VerifyArgError extends Error {
  constructor(message) {
    super(message);
    this.name = 'VerifyArgError';
  }
}

/**
 * Parse CLI arguments for `scripts/verify.mjs`.
 * @param {string[]} argv
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ force: boolean, skipTests: boolean, quiet: boolean }}
 */
export function parseVerifyArgs(argv = [], env = process.env) {
  let force = env.HELMX_CLEAN_DIST === '1';
  let skipTests = false;
  let quiet = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--' && i === 0) continue;
    if (arg === '--force' || arg === '-f') force = true;
    else if (arg === '--skip-tests') skipTests = true;
    else if (arg === '--quiet' || arg === '-q') quiet = true;
    else throw new VerifyArgError(`Unknown argument: ${arg}`);
  }

  return { force, skipTests, quiet };
}

/**
 * Pure verification DAG planner (shared by execution and unit tests).
 * @param {{ repoRoot?: string, execPath?: string, tscBin?: string, oxlintBin?: string, force?: boolean, skipTests?: boolean, quiet?: boolean }} [options]
 */
export function planVerifyStages(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? defaultRepoRoot);
  const execPath = options.execPath ?? process.execPath;
  const { force = false, quiet = false, skipTests = false, oxlintBin = defaultOxlintBin } = options;
  const script = (file) => path.join(repoRoot, 'scripts', file);
  return {
    force, skipTests, quiet,
    buildPlan: planBuildStages({ repoRoot, execPath, tscBin: options.tscBin ?? defaultTscBin, mode: 'full', force, quiet }),
    lintCommand: { cmd: execPath, args: [oxlintBin], label: 'lint' },
    hygieneCommand: { cmd: execPath, args: [script('check-test-hygiene.mjs')], label: 'check:hygiene' },
    testsCommand: skipTests ? null : { cmd: execPath, args: [script('test-suites.mjs'), 'all', '--use-dist'], label: 'test:all' },
  };
}

async function runTests(plan, repoRoot, env, signal) {
  // The build consumed the clean flag. Test workers can reuse the freshly compiled backend.
  const { HELMX_CLEAN_DIST: _clean, ...testEnv } = env;
  testEnv.VITEST_USE_DIST ??= '1';
  const cas = planTestCasRun({
    repoRoot, env, force: plan.force,
    useDist: testEnv.VITEST_USE_DIST === '1', forceIsolate: testEnv.VITEST_FORCE_ISOLATE === '1',
  });
  let command = plan.testsCommand;
  if (cas.enabled) {
    const count = cas.filesToRun.length;
    if (!count) {
      if (!plan.quiet) console.error(
        `[verify] test CAS: all ${cas.units.length} unit(s) verified unchanged (${cas.totalFiles} files in ${cas.computeMs}ms), ` +
        'skipping Vitest (use --force or HELMX_TEST_CAS=0 to rerun)',
      );
      return 0;
    }
    if (!cas.runAll) {
      if (!plan.quiet) console.error(
        `[verify] test CAS: ${cas.cachedUnits.length}/${cas.units.length} unit(s) cached ` +
        `(${cas.totalFiles - count} files skipped in ${cas.computeMs}ms), running ${count} file(s): ${cas.missedUnits.map(u => u.id).join(', ')}`,
      );
      command = { cmd: command.cmd, args: [command.args[0], '--use-dist', '--files', ...cas.filesToRun], label: `test:cas(${count})` };
    }
  }
  const code = await runManagedCommand(command, { cwd: repoRoot, env: testEnv, signal, handleSignals: false });
  if (!code && !signal.aborted) recordTestCasPass(cas);
  return code;
}

const seconds = (ms) => `${(ms / 1000).toFixed(2)}s`;

/** @param {import('./verify.d.mts').RunVerifyOptions} [options] */
export async function runVerify(options = {}) {
  const start = Date.now();
  const plan = planVerifyStages(options);
  const repoRoot = path.resolve(options.repoRoot ?? defaultRepoRoot);
  const { env = process.env, execPath, tscBin } = options;
  /** @type {Record<string, number>} */
  const timings = {};
  const code = await runBuildPlan(plan.buildPlan, options, {
    timings, lint: plan.lintCommand, hygiene: plan.hygieneCommand,
    typecheck: (early, signal) => runParallelTypecheck({
      repoRoot, env, execPath, tscBin, force: plan.force, signal, handleSignals: false,
      targets: early ? EARLY_TYPECHECK_TARGETS : POST_TSC_TYPECHECK_TARGETS,
      concurrency: early ? 1 : undefined,
    }),
    tests: plan.testsCommand ? (signal) => runTests(plan, repoRoot, env, signal) : undefined,
  });
  if (!code && !plan.quiet) {
    const labels = ['phase1', 'tsc', 'web', 'post-tsc', 'payload', 'typecheck-early', 'typecheck', 'lint', 'hygiene', 'tests'];
    const parts = labels.filter(k => k in timings).map(k => `${k}=${seconds(timings[k])}`);
    console.error(`[verify] ✓ all checks passed in ${seconds(Date.now() - start)} (${parts.join(', ')})`);
  }
  return code;
}

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  return path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url));
}

if (isMainModule()) {
  let parsed;
  try {
    parsed = parseVerifyArgs(process.argv.slice(2), process.env);
  } catch (err) {
    console.error(`[verify] ${err instanceof Error ? err.message : String(err)}`);
    console.error(verifyUsageText());
    process.exit(2);
  }
  const exitCode = await runVerify(parsed);
  if (exitCode !== 0) process.exit(exitCode);
}
