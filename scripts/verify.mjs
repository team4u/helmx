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
 * - Phase 2 runs affected tests locally, or all tests on CI and explicit cache bypass.
 *
 * Usage:
 *   node scripts/verify.mjs [--force|-f] [--skip-tests] [--quiet|-q]
 *
 * Exit codes: 0 success; non-zero child/stage exit code on failure; 2 on CLI usage errors.
 */
import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { planBuildStages, runBuildPlan } from './build.mjs';
import { EARLY_TYPECHECK_TARGETS, POST_TSC_TYPECHECK_TARGETS, runParallelTypecheck } from './typecheck.mjs';
import { runManagedCommand } from './lib/spawn-checked.mjs';
import { planTestCasRun, recordTestCasPass } from './lib/test-cas.mjs';
import { resolveLocalTestFilter } from './lib/verify-scope.mjs';
import { runTestFlights } from './lib/test-flight.mjs';
import { reapFlights, withFlight } from './lib/singleflight.mjs';

const defaultRepoRoot = path.resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);
const defaultOxlintBin = path.join(path.dirname(require.resolve('oxlint/package.json')), 'bin', 'oxlint');

export function verifyUsageText() {
  return `Usage: node scripts/verify.mjs [--force|-f] [--skip-tests] [--quiet|-q]
  Default       Full build and static checks, then affected uncached tests locally
  --force, -f   Rebuild from clean dist and run all tests (HELMX_CLEAN_DIST=1)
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
    buildPlan: planBuildStages({ repoRoot, execPath, tscBin: options.tscBin, mode: 'full', force, quiet }),
    lintCommand: { cmd: execPath, args: [oxlintBin], label: 'lint' },
    hygieneCommand: { cmd: execPath, args: [script('check-test-hygiene.mjs')], label: 'check:hygiene' },
    testsCommand: skipTests ? null : { cmd: execPath, args: [script('test-suites.mjs'), 'all', '--use-dist'], label: 'test:all' },
  };
}

function prepareTests(plan, repoRoot, env) {
  // The build consumed the clean flag. Test workers can reuse the freshly compiled backend.
  const { HELMX_CLEAN_DIST: _clean, ...testEnv } = env;
  testEnv.VITEST_USE_DIST ??= '1';
  const inputs = {
    repoRoot, env, force: plan.force,
    useDist: testEnv.VITEST_USE_DIST === '1', forceIsolate: testEnv.VITEST_FORCE_ISOLATE === '1',
  };
  const cas = planTestCasRun(inputs);
  if (cas.enabled) reapFlights(cas.casRoot);
  const command = plan.testsCommand;
  const assertUnchanged = () => {
    if (!isDeepStrictEqual(cas.units, planTestCasRun(inputs).units)) {
      throw new Error('Test inputs changed during verification. Rerun pnpm verify.');
    }
  };
  return { cas, assertUnchanged, command, testEnv };
}

async function runTests(plan, repoRoot, env, signal, { cas, assertUnchanged, command, testEnv }) {
  if (cas.enabled) assertUnchanged();
  const execute = async (files) => {
    const code = await runManagedCommand(files.length === cas.totalFiles ? command : {
      cmd: command.cmd, args: [command.args[0], '--use-dist', '--files', ...files], label: `test:files(${files.length})`,
    }, { cwd: repoRoot, env: testEnv, signal, handleSignals: false });
    if (!code && !signal.aborted && cas.allowWrite) assertUnchanged();
    return code;
  };
  const smoke = env.PAYLOAD_NPM_SMOKE === '1';
  const filter = cas.enabled && !smoke && cas.filesToRun.length ? resolveLocalTestFilter(repoRoot) : undefined;
  const files = filter ? cas.filesToRun.filter(filter) : cas.filesToRun;
  // Windows CreateProcess limits both this command and its subsequent Vitest invocation.
  const tooLong = process.platform === 'win32' && files.join(' ').length > 28_000;
  if (!cas.enabled || smoke || tooLong) {
    const batch = tooLong ? cas.units.flatMap(unit => unit.files) : files;
    if (!batch.length) return 0;
    const code = await execute(batch);
    if (!code && !signal.aborted && cas.allowWrite) {
      await withFlight({ casRoot: cas.casRoot, key: 'test-index', signal }, () => recordTestCasPass(cas, batch));
    }
    return code;
  }
  let executed = 0;
  const code = await runTestFlights(cas, files, (batch) => {
    executed += batch.length;
    return execute(batch);
  }, signal);
  if (!code && files.length > executed) assertUnchanged();
  if (!code && !plan.quiet) console.error(
    `[verify] tests: ${executed} executed, ${files.length - executed} shared in flight, ` +
    `${cas.totalFiles - cas.filesToRun.length} cached, ${cas.filesToRun.length - files.length} outside local scope ` +
    `(HELMX_TEST_CAS=0 pnpm verify runs all ${cas.totalFiles})`,
  );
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
  let tests;
  const code = await runBuildPlan(plan.buildPlan, options, {
    timings, lint: plan.lintCommand, hygiene: plan.hygieneCommand,
    typecheck: (early, signal) => runParallelTypecheck({
      repoRoot, env, execPath, tscBin, force: plan.force, signal, handleSignals: false,
      targets: early ? EARLY_TYPECHECK_TARGETS : POST_TSC_TYPECHECK_TARGETS,
      concurrency: early ? 1 : undefined,
    }),
    prepareTests: () => { tests = prepareTests(plan, repoRoot, env); },
    tests: plan.testsCommand ? (signal) => runTests(plan, repoRoot, env, signal, tests) : undefined,
  });
  if (!code && !plan.quiet) {
    const labels = ['phase1', 'tsc', 'web', 'post-tsc', 'payload', 'typecheck-early', 'typecheck', 'lint', 'hygiene', 'tests'];
    const parts = labels.filter(k => k in timings).map(k => `${k}=${seconds(timings[k])}`);
    console.error(`[verify] ✓ verification passed in ${seconds(Date.now() - start)} (${parts.join(', ')})`);
  }
  return code;
}

if (import.meta.main) {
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
