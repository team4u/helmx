#!/usr/bin/env node
/**
 * Test tier entry point: unit / integration / all suites, invoked by package.json scripts.
 *
 * Why it exists: `pnpm test` runs everything in one go, while local iteration needs a
 * faster pure-unit tier; tests in kernel / envfabric / node heavily spawn real subprocesses, open
 * SQLite, create Git worktrees, and run WebSocket plus the @helmx/node daemon — not pure
 * units. To avoid misclassification, this script only does a [conservative package-level
 * split]:
 *
 *   unit        = protocol + env-io + test-kit + cli + web + ui + plugin-client (env-io is in-process
 *                 pure scan orchestrator injection tests; web covers happy-dom/React interaction
 *                 and SDK self-tests — none start real services);
 *   integration = plugin-build + envfabric + kernel + hub-http + plugins + hub + node + payload plus path entries —
 *                 'cli/test/launcher' (Hub launcher process lifecycle), 'cli/test/scripts'
 *                 (build/test/release runner meta-tests and standalone SDK tsc tests), and 'env-io/test/update'
 *                 (the shared update engine: real subprocesses, staging directories,
 *                 cross-process locks) — tier overrides for process-level suites living inside
 *                 unit-tier packages;
 *   all         = unit ∪ integration = every test file (what `pnpm test` / `pnpm test:all` run).
 *
 * SUITES entries are either a package name (that package's top-level test/ files) or a
 * packages/-relative path such as 'cli/test/launcher' — a tier override for a test
 * subdirectory living inside an otherwise unit-tier package (process-level suites like the
 * Hub launcher lifecycle). A package entry never descends into subdirectories, so a
 * subdirectory's files enter exactly one suite via its path entry.
 *
 * Implementation: Node fs enumerates *.test.ts(x) under <root>/packages/<pkg>/test/ (or the
 * entry subdirectory itself). Cached AST classification (`scripts/lib/test-sharding.mjs`)
 * partitions files into 4 logical pools (`pure`, `dom-shared`, `node-shared`, `isolated`) from
 * static signals plus the leading `// @test-isolation: process` / `// @test-pool: <pool>`
 * directives, balanced by auto-recorded millisecond timings (`scripts/lib/test-timings.mjs`):
 * - `pure` and `node-shared` share one unified Node IPC worker queue (identical env, zero
 *   DOM preload) sorted heaviest-first so pure files naturally fill tails with zero idle cores;
 * - `dom-shared` runs in persistent happy-dom IPC workers (uncapped up to `sharedBudget`);
 * - when isolated shards finish or a shared queue drains and releases permits, extra workers
 *   are dynamically spawned for any remaining shared queue with meaningful unbooked work;
 * - `isolated` files run as 1-file shards sorted heaviest-first, spawned directly via
 *   `node --require tsx/preflight --import tsx --test --test-isolation=none` (each shard is
 *   already a dedicated OS process, avoiding `run-tests.mjs` + per-shard watchdog + `tsx/cli`
 *   + nested `--test-isolation=process` overhead) under one shared parent-death watchdog and
 *   unified suite timeout/process-group cleanup.
 *
 * Invariants (defensive assertions; any failure exits 2 rather than silently running the
 * wrong set):
 *   - all's file count must equal unit + integration file counts (no overlap, no gap);
 *   - the unit ∪ integration relative-path set must exactly match the actual *.test.ts(x)
 *     file set across every package's test directory, subdirectories included (so new
 *     packages, files, or nested test directories cannot be silently missed here).
 *
 * Note: do not raise the total timeout via the HELMX_TEST_SUITE_TIMEOUT_MS env var —
 * packages/kernel/test/env-registry-races.test.ts asserts every host HELMX_* variable is
 * stripped, and injecting it would make that test fail spuriously.
 *
 * Usage: node scripts/test-suites.mjs <unit|integration|all|--package <pkgDir>|--files <path...>> [--force-process-isolation] [extra args passed through to the node test runner]
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import {
  anyGroupAlive,
  createParentDeathWatchdog,
  DEFAULT_GROUP_POLL_MS,
  DEFAULT_KILL_GRACE_MS,
  SIGNAL_EXIT_CODES,
  signalToExitCode,
  terminateProcessTrees,
  watchDrain,
} from './lib/process-supervisor.mjs';
import {
  buildTestWorkerEnv,
  createDiagLogger,
  resolveTsxDirectRunnerArgs,
  suiteTimeoutMs,
} from './lib/test-runtime.mjs';
import { ALL_SUITE_ENTRIES, SUITES, TEST_SUFFIXES } from './lib/test-tiers.mjs';
import {
  balanceShardsLpt,
  DEFAULT_PURITY_CACHE_REL,
  planFourPoolSchedule,
  shouldDisableSharding,
} from './lib/test-sharding.mjs';
import {
  createTestWeightFn,
  DEFAULT_TIMINGS_CACHE_REL,
  loadTestTimings,
  mergeTestTimings,
  normalizeTimingKey,
  pruneStaleTestTimings,
  saveTestTimings,
} from './lib/test-timings.mjs';
import {
  explicitTestConcurrency,
  resolveTestConcurrency,
  withDefaultTestConcurrency,
} from './lib/test-concurrency.mjs';
import {
  pruneTsxCacheIfBloated,
  pruneV8CompileCacheIfBloated,
} from './lib/tsx-cache-hygiene.mjs';
import { acquireWorktreeRunnerBudget } from './lib/worktree-concurrency.mjs';
import { testFilesOfPackage } from './lib/workspace-meta.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packagesDir = path.join(repoRoot, 'packages');
const log = createDiagLogger('test-suites');

const LAST_RESORT_MS = 15_000;
const ISO_COLD_START_MS = 1_500;
const DYNAMIC_SPAWN_MIN_WEIGHT_MS = 6_000;
const DYNAMIC_SPAWN_MIN_PER_WORKER_MS = {
  'dom-shared': 3_500,
  'node-shared': 6_000,
};

const testFilesCache = new Map();

// A package entry ('cli') reads that package's top-level test/ files; a path entry
// ('cli/test/launcher', packages/-relative) reads the subdirectory it names. Both return
// repo-root-relative file paths.
function testFilesOf(entry) {
  const cached = testFilesCache.get(entry);
  if (cached !== undefined) return cached;
  const relDir = entry.includes('/') ? entry : path.join(entry, 'test');
  const dir = path.join(packagesDir, relDir);
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    log(`cannot read ${dir}: ${err.message} (package missing or not installed?)`);
    process.exit(2);
  }
  const result = entries
    .filter((e) => e.isFile() && TEST_SUFFIXES.some((s) => e.name.endsWith(s)))
    .map((e) => path.join('packages', relDir, e.name))
    .sort();
  testFilesCache.set(entry, result);
  return result;
}

const rawInputArgv = process.argv[2] === '--' ? process.argv.slice(3) : process.argv.slice(2);
let forceProcessIsolation = false;
/** @type {string[]} */
const rawArgv = [];
let seenPassthroughSep = false;
for (const arg of rawInputArgv) {
  if (!seenPassthroughSep && arg === '--') {
    seenPassthroughSep = true;
    rawArgv.push(arg);
    continue;
  }
  if (!seenPassthroughSep && arg === '--force-process-isolation') {
    forceProcessIsolation = true;
    continue;
  }
  rawArgv.push(arg);
}

const suiteName = rawArgv[0];
let files;
let extraArgs;
let label;

if (suiteName === '--files') {
  const explicitFiles = [];
  let i = 1;
  for (; i < rawArgv.length; i += 1) {
    const arg = rawArgv[i];
    if (arg === '--') {
      i += 1;
      break;
    }
    if (arg.startsWith('-')) break;
    explicitFiles.push(arg);
  }
  extraArgs = rawArgv.slice(i);
  if (explicitFiles.length === 0) {
    log('--files requires at least one test file path');
    process.exit(2);
  }
  const seen = new Set();
  files = [];
  for (const rawFile of explicitFiles) {
    const abs = path.resolve(repoRoot, rawFile);
    const rel = path.relative(repoRoot, abs);
    if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      log(`--files path must live inside repository: ${rawFile}`);
      process.exit(2);
    }
    if (!existsSync(abs)) {
      log(`--files target does not exist: ${rel}`);
      process.exit(2);
    }
    if (!seen.has(rel)) {
      seen.add(rel);
      files.push(rel);
    }
  }
  label = `files(${files.length})`;
  log(`suite ${label}: ${files.length} file(s)`);
} else if (suiteName === '--package') {
  const pkgDir = rawArgv[1];
  if (!pkgDir || pkgDir.startsWith('-')) {
    log('--package requires a workspace package directory name (e.g. --package protocol)');
    process.exit(2);
  }
  if (pkgDir.includes('/') || pkgDir.includes('\\') || pkgDir === '.' || pkgDir === '..') {
    log(`invalid --package directory name: ${pkgDir}`);
    process.exit(2);
  }
  const pkgRoot = path.join(packagesDir, pkgDir);
  if (!existsSync(path.join(pkgRoot, 'package.json'))) {
    log(`unknown workspace package: ${pkgDir}`);
    process.exit(2);
  }
  const rawExtraArgs = rawArgv.slice(2);
  extraArgs = rawExtraArgs[0] === '--' ? rawExtraArgs.slice(1) : rawExtraArgs;
  files = testFilesOfPackage(repoRoot, pkgDir);
  if (files.length === 0) {
    log(`package ${pkgDir} enumerated 0 test files; refusing to run`);
    process.exit(2);
  }
  label = `package(${pkgDir})`;
  log(`suite ${label}: ${files.length} file(s)`);
} else {
  if (!SUITES[suiteName] && suiteName !== 'all') {
    log('usage: node scripts/test-suites.mjs <unit|integration|all|--package <pkgDir>|--files <path...>> [--force-process-isolation] [extra args...]');
    process.exit(2);
  }
  const rawExtraArgs = rawArgv.slice(1);
  extraArgs = rawExtraArgs[0] === '--' ? rawExtraArgs.slice(1) : rawExtraArgs;

  if (suiteName === 'all') {
    files = ALL_SUITE_ENTRIES.flatMap(testFilesOf);
  } else {
    files = SUITES[suiteName].flatMap(testFilesOf);
  }

  if (files.length === 0) {
    log(`suite ${suiteName} enumerated 0 test files; refusing to run (directory layout change suspected)`);
    process.exit(2);
  }

  // Invariant 1: all = unit + integration (no overlap, no gap).
  if (suiteName === 'all') {
    const unitCount = SUITES.unit.reduce((n, p) => n + testFilesOf(p).length, 0);
    const integrationCount = SUITES.integration.reduce((n, p) => n + testFilesOf(p).length, 0);
    const uniqueCount = new Set(files).size;
    if (files.length !== unitCount + integrationCount || uniqueCount !== files.length) {
      log(
        `all(${files.length}) != unit(${unitCount}) + integration(${integrationCount}) or duplicate files exist; the split invariant is broken`,
      );
      process.exit(2);
    }
  }

  // Invariant 2: the unit ∪ integration relative-path set == the actual file set across all
  // repo test directories. Scan every package under packages/ with a test subdirectory (not
  // just the known ones), subdirectories included, to catch future additions.
  {
    const managed = new Set(ALL_SUITE_ENTRIES.flatMap(testFilesOf));
    const actual = new Set();
    const walkTestDir = (dir, prefix) => {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return; // not a directory (e.g. packages/<pkg>/test missing)
      }
      for (const f of entries) {
        if (f.isFile() && TEST_SUFFIXES.some((s) => f.name.endsWith(s))) {
          actual.add(path.join(prefix, f.name));
        } else if (f.isDirectory()) {
          walkTestDir(path.join(dir, f.name), path.join(prefix, f.name));
        }
      }
    };
    for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      walkTestDir(path.join(packagesDir, entry.name, 'test'), path.join('packages', entry.name, 'test'));
    }
    const missing = [...actual].filter((f) => !managed.has(f));
    if (missing.length > 0) {
      log(`found test files not covered by any suite (update scripts/lib/test-tiers.mjs SUITES; path entries like 'pkg/test/subdir' cover subdirectories): ${missing.join(', ')}`);
      process.exit(2);
    }
  }

  label = suiteName === 'all' ? 'all(unit+integration)' : suiteName;
  // Breakdown lists only the entries this suite runs (unit/integration = own tier, all = every
  // entry) so per-entry counts sum to `files.length` instead of the repo-wide total.
  const breakdownEntries = suiteName === 'all' ? ALL_SUITE_ENTRIES : SUITES[suiteName];
  const breakdown = breakdownEntries.map((p) => `${p}=${testFilesOf(p).length}`).join(' ');
  log(`suite ${label}: ${files.length} file(s) (${breakdown})`);
}

let workerBudget;
try {
  workerBudget = resolveTestConcurrency(process.env.TEST_CONCURRENCY, os.availableParallelism());
} catch (error) {
  log(error.message);
  process.exit(2);
}

let workerBudgetOverride;
try {
  workerBudgetOverride = explicitTestConcurrency(extraArgs);
} catch (error) {
  log(error.message);
  process.exit(2);
}
if (workerBudgetOverride !== undefined) workerBudget = workerBudgetOverride;

const explicitBudgetSet =
  (process.env.TEST_CONCURRENCY !== undefined && process.env.TEST_CONCURRENCY !== '') ||
  workerBudgetOverride !== undefined;
const worktreeLease = acquireWorktreeRunnerBudget({
  repoRoot,
  kind: 'test-suites',
  baseBudget: workerBudget,
  minBudget: 2,
  explicitOverride: explicitBudgetSet,
});
if (!explicitBudgetSet && worktreeLease.budget !== workerBudget) {
  log(
    worktreeLease.nested
      ? `nested test-suites runner detected: capping worker budget ${workerBudget} -> ${worktreeLease.budget}`
      : `detected ${worktreeLease.activePeers} concurrent worktree runner(s): scaling worker budget ${workerBudget} -> ${worktreeLease.budget}`,
  );
  workerBudget = worktreeLease.budget;
}
process.once('exit', () => {
  worktreeLease.release();
});

// `shard-worker.mjs` drives `node:test`'s programmatic `run()` API rather than `tsx --test` CLI
// parsing, so any non-empty pass-through CLI arguments fall back to a single native `run-tests.mjs`
// invocation — ensuring flags like `--test-rerun-failures`, `--test-global-setup`, or invalid
// flags are never silently dropped on shared-pool files.
const shardingDisabled = extraArgs.length > 0 || shouldDisableSharding(extraArgs) || workerBudgetOverride !== undefined;

const timeoutMs = suiteTimeoutMs({ prefix: 'test-suites' });
const timingsCachePath = path.join(repoRoot, DEFAULT_TIMINGS_CACHE_REL);
const purityCachePath = path.join(repoRoot, DEFAULT_PURITY_CACHE_REL);
const timingsStore = loadTestTimings(timingsCachePath);
const { weightFn, recordedCount } = createTestWeightFn({ repoRoot, timings: timingsStore });

const byWeightDesc = (a, b) => weightFn(b) - weightFn(a) || a.localeCompare(b);
const sortedAllFiles = [...files].sort(byWeightDesc);

const requireFromRoot = createRequire(path.join(repoRoot, 'package.json'));
let cachedTs = null;
const getTs = () => {
  if (!cachedTs) cachedTs = requireFromRoot('typescript');
  return cachedTs;
};

const tsxDirectArgs = resolveTsxDirectRunnerArgs(repoRoot);
const shardWorkerPath = path.join(repoRoot, 'scripts', 'lib', 'shard-worker.mjs');
const timingReporterUrl = pathToFileURL(path.join(repoRoot, 'scripts', 'lib', 'timing-reporter.mjs')).href;
const runTestsPath = path.join(repoRoot, 'scripts', 'run-tests.mjs');

const nodeWorkerEnv = buildTestWorkerEnv({ repoRoot, enableDomPreload: false });
const domWorkerEnv = buildTestWorkerEnv({ repoRoot, enableDomPreload: true });

const runTempDir = path.join(
  repoRoot,
  'node_modules',
  '.cache',
  'helmx-test-runs',
  `run-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
);

const tsxPrune = pruneTsxCacheIfBloated();
if (tsxPrune.pruned > 0 || tsxPrune.pipesPruned > 0) {
  log(`pruned ${tsxPrune.pruned} stale tsx cache entries and ${tsxPrune.pipesPruned} stale pipe sockets (${tsxPrune.cacheDir})`);
}
const compileCacheDir = nodeWorkerEnv.NODE_COMPILE_CACHE ?? domWorkerEnv.NODE_COMPILE_CACHE;
if (compileCacheDir) {
  const compilePrune = pruneV8CompileCacheIfBloated({ cacheDir: compileCacheDir });
  if (compilePrune.pruned > 0) {
    log(`pruned ${compilePrune.pruned} stale v8 compile cache entries (${compilePrune.cacheDir})`);
  }
}

/**
 * One spawned test process plan.
 *
 * `wallClockMs` (`isolated-direct` only) is the parent-observed monotonic wall-clock span (ms)
 * from just before spawn until the child process exits; it is filled by spawnOne and consumed
 * by the post-run timing merge.
 *
 * @typedef {{
 *   kind: 'shard-worker' | 'isolated-direct' | 'run-tests-fallback',
 *   label: string,
 *   args: string[],
 *   permits: number,
 *   timingOutputPath: string | null,
 *   enableDomPreload?: boolean,
 *   ipcPool?: 'node-shared' | 'dom-shared',
 *   expectedFiles?: string[],
 *   wallClockMs?: number,
 * }} ExecPlan
 */

/** @type {ExecPlan[]} */
const plans = [];
/** @type {Record<string, { files: string[], cursor: number, activeWorkers: number, bootingWorkers: number, spawnedCount: number, dispatched: Set<string>, completed: Set<string> }>} */
const ipcQueues = {};
let ipcDynamicScale = false;
let nextIpcWorkerSeq = 0;

/**
 * Create an IPC-backed shard-worker plan (used both for initial workers and dynamic scale-up).
 * @param {'node-shared' | 'dom-shared'} pool
 * @param {string} workerLabel
 * @returns {ExecPlan}
 */
function createIpcWorkerPlan(pool, workerLabel) {
  const seq = nextIpcWorkerSeq;
  nextIpcWorkerSeq += 1;
  const timingOutputPath = path.join(runTempDir, `timings-ipc-${seq}.json`);
  const manifestPath = path.join(runTempDir, `manifest-ipc-${seq}.json`);
  writeFileSync(
    manifestPath,
    JSON.stringify({
      pool,
      repoRoot,
      ipcQueue: true,
      timingOutputPath,
      testTimeoutMs: 20_000,
    }),
    'utf8',
  );
  return {
    kind: 'shard-worker',
    label: workerLabel,
    args: [...tsxDirectArgs, shardWorkerPath, manifestPath],
    permits: 1,
    timingOutputPath,
    enableDomPreload: pool === 'dom-shared',
    ipcPool: pool,
  };
}

/**
 * Build 1-file direct isolated plans sorted heaviest-first (zero 4-file tail grouping).
 * Most isolated files run with `--test-isolation=none` because each shard is already its own
 * dedicated OS process; files requiring native child-process isolation (explicit
 * `@test-isolation: process` pragma or self-signaling `process.kill(process.pid, ...)`) keep
 * `--test-isolation=process` so self-signals never cancel Node's outer `--test` runner.
 */
function makeIsolatedShardPlans(isoFiles, outDir, processIsolatedSet) {
  return isoFiles.map((rel, idx) => {
    const timingOutputPath = path.join(outDir, `timings-iso-${idx}.json`);
    const isolationMode = processIsolatedSet.has(rel) ? 'process' : 'none';
    return {
      kind: /** @type {const} */ ('isolated-direct'),
      label: `isolated-${idx + 1}/${isoFiles.length}`,
      args: [
        ...tsxDirectArgs,
        '--test',
        `--test-isolation=${isolationMode}`,
        '--test-timeout=20000',
        '--test-reporter=spec',
        '--test-reporter-destination=stdout',
        `--test-reporter=${timingReporterUrl}`,
        `--test-reporter-destination=${timingOutputPath}`,
        rel,
      ],
      permits: 1,
      timingOutputPath,
      enableDomPreload: false,
      expectedFiles: [normalizeTimingKey(repoRoot, rel)],
    };
  });
}

if (!shardingDisabled && forceProcessIsolation) {
  // Full process-isolation comparison mode: bypass AST sharding and dom-shard-preload.mjs,
  // running every file as its own `isolated-direct` `--test-isolation=process` shard while
  // keeping the shared watchdog, concurrency cap, and completion accounting intact.
  const timingHits = recordedCount(files);
  mkdirSync(runTempDir, { recursive: true });
  const isoPlans = makeIsolatedShardPlans(sortedAllFiles, runTempDir, new Set(sortedAllFiles));
  for (const plan of isoPlans) plans.push(plan);
  log(
    `schedule (force-process-isolation, timings=${timingHits}/${files.length}, budget=${workerBudget}): ` +
      `isolated=${sortedAllFiles.length}(--test-isolation=process) -> ${plans.length} shards total, at most ${workerBudget} concurrent`,
  );
} else if (!shardingDisabled) {
  const classifyStartMs = performance.now();
  let schedule;
  try {
    schedule = planFourPoolSchedule({
      getTs,
      repoRoot,
      files,
      workerBudget,
      weightFn,
      cachePath: purityCachePath,
      useCache: true,
    });
  } catch (err) {
    // A malformed `@test-pool:` directive is an author error: refuse to schedule rather than guess a pool.
    log(err instanceof Error ? err.message : String(err));
    process.exit(2);
  }
  const classifyMs = Math.round(performance.now() - classifyStartMs);
  const timingHits = recordedCount(files);

  mkdirSync(runTempDir, { recursive: true });

  // Unify `pure` and `node-shared` into one shared Node IPC queue (identical worker env, zero DOM preload).
  const unifiedNodeFiles = [...schedule.pools['node-shared'], ...schedule.pools.pure].sort(byWeightDesc);
  const domFiles = [...schedule.pools['dom-shared']];
  const isoFiles = [...schedule.pools.isolated];

  const activeSharedPools = /** @type {Array<'node-shared' | 'dom-shared'>} */ ([]);
  if (unifiedNodeFiles.length > 0) activeSharedPools.push('node-shared');
  if (domFiles.length > 0) activeSharedPools.push('dom-shared');

  const processIsolatedSet = new Set(schedule.processIsolatedFiles ?? []);
  const isoPlans = makeIsolatedShardPlans(isoFiles, runTempDir, processIsolatedSet);
  const minRequiredForIpc = activeSharedPools.length + (isoPlans.length > 0 ? 1 : 0);

  let scheduledPoolSummary = '';

  if (activeSharedPools.length > 0 && workerBudget >= minRequiredForIpc) {
    ipcDynamicScale = true;
    const poolWeights = {
      'node-shared': unifiedNodeFiles.reduce((s, f) => s + Math.max(1, weightFn(f)), 0),
      'dom-shared': domFiles.reduce((s, f) => s + Math.max(1, weightFn(f)), 0),
      isolated: isoFiles.reduce((s, f) => s + Math.max(1, weightFn(f)) + ISO_COLD_START_MS, 0),
    };
    const activeAllPools = /** @type {Array<'node-shared' | 'dom-shared' | 'isolated'>} */ ([
      ...activeSharedPools,
      ...(isoPlans.length > 0 ? [/** @type {const} */ ('isolated')] : []),
    ]);
    const caps = {
      'node-shared': unifiedNodeFiles.length,
      'dom-shared': domFiles.length,
      isolated: isoPlans.length,
    };
    // Minimax makespan allocation: start every active pool at 1 worker and greedily assign
    // each remaining permit to the pool with the largest current average load (weight / workers).
    // This prevents small-share rounding starvation (e.g. giving `node-shared` only 1 worker
    // in `unit` while `dom-shared` has 10) and eliminates artificial per-pool caps.
    /** @type {Record<'node-shared' | 'dom-shared' | 'isolated', number>} */
    const alloc = { 'node-shared': 0, 'dom-shared': 0, isolated: 0 };
    let used = 0;
    for (const pool of activeAllPools) {
      alloc[pool] = 1;
      used += 1;
    }
    // Give `isolated` a second front slot when budget permits so 1-file isolated shards drain
    // early and release permits back to the shared IPC pools via dynamic scaling.
    if (alloc.isolated > 0 && caps.isolated >= 2 && used < workerBudget) {
      alloc.isolated = 2;
      used += 1;
    }
    while (used < workerBudget) {
      let bestPool = null;
      let bestLoad = -1;
      for (const pool of activeAllPools) {
        if (alloc[pool] >= caps[pool]) continue;
        const avgLoad = poolWeights[pool] / alloc[pool];
        if (avgLoad > bestLoad) {
          bestLoad = avgLoad;
          bestPool = pool;
        }
      }
      if (!bestPool) break;
      alloc[bestPool] += 1;
      used += 1;
    }

    const isolatedReserve = alloc.isolated;
    const workerCounts = {
      'node-shared': alloc['node-shared'],
      'dom-shared': alloc['dom-shared'],
    };
    const refillOrder = [...activeSharedPools].sort((a, b) => poolWeights[b] - poolWeights[a]);

    const frontIsoCount = Math.min(isolatedReserve, isoPlans.length);
    for (let i = 0; i < frontIsoCount; i += 1) {
      plans.push(isoPlans[i]);
    }

    // One persistent IPC queue per active shared pool (pure folded into node-shared: identical worker env).
    const ipcQueueFiles = { 'node-shared': unifiedNodeFiles, 'dom-shared': domFiles };
    for (const pool of activeSharedPools) {
      ipcQueues[pool] = {
        files: ipcQueueFiles[pool],
        cursor: 0,
        activeWorkers: 0,
        bootingWorkers: 0,
        spawnedCount: 0,
        dispatched: new Set(),
        completed: new Set(),
      };
    }

    for (const pool of refillOrder) {
      const count = workerCounts[pool];
      if (count <= 0) continue;
      for (let i = 0; i < count; i += 1) {
        ipcQueues[pool].spawnedCount += 1;
        plans.push(createIpcWorkerPlan(pool, `${pool}-w${i + 1}/${count}`));
      }
    }

    for (let i = frontIsoCount; i < isoPlans.length; i += 1) {
      plans.push(isoPlans[i]);
    }

    scheduledPoolSummary =
      `node-shared=${unifiedNodeFiles.length}(pure=${schedule.pools.pure.length}+node=${schedule.pools['node-shared'].length},w=${workerCounts['node-shared']}) ` +
      `dom-shared=${domFiles.length}(w=${workerCounts['dom-shared']}) ` +
      `isolated=${isoFiles.length}(${isoPlans.length},front=${frontIsoCount})`;
  } else {
    // Low-budget or isolated-only path: static shard-worker plans + 1-file direct isolated shards.
    /** @type {Array<{ weight: number, plan: ExecPlan }>} */
    const weighted = [];
    let staticIdx = 0;
    const addStaticPool = (pool, poolFiles) => {
      if (poolFiles.length === 0) return;
      const shardCount = Math.min(poolFiles.length, workerBudget);
      const buckets = balanceShardsLpt(poolFiles, shardCount, weightFn);
      buckets.forEach((bucket, idx) => {
        const timingOutputPath = path.join(runTempDir, `timings-static-${staticIdx}.json`);
        const manifestPath = path.join(runTempDir, `manifest-static-${staticIdx}.json`);
        staticIdx += 1;
        writeFileSync(
          manifestPath,
          JSON.stringify({
            pool,
            repoRoot,
            files: bucket.files,
            timingOutputPath,
            testTimeoutMs: 20_000,
          }),
          'utf8',
        );
        weighted.push({
          weight: bucket.weight,
          plan: {
            kind: 'shard-worker',
            label: `${pool}-${idx + 1}/${buckets.length}`,
            args: [...tsxDirectArgs, shardWorkerPath, manifestPath],
            permits: 1,
            timingOutputPath,
            enableDomPreload: pool === 'dom-shared',
            expectedFiles: bucket.files.map((f) => normalizeTimingKey(repoRoot, f)),
          },
        });
      });
    };
    addStaticPool('node-shared', unifiedNodeFiles);
    addStaticPool('dom-shared', domFiles);
    for (let i = 0; i < isoPlans.length; i += 1) {
      weighted.push({
        weight: Math.max(1, weightFn(isoFiles[i])) + ISO_COLD_START_MS,
        plan: isoPlans[i],
      });
    }
    weighted.sort((a, b) => b.weight - a.weight || a.plan.label.localeCompare(b.plan.label));
    for (const entry of weighted) plans.push(entry.plan);

    scheduledPoolSummary =
      `node-shared=${unifiedNodeFiles.length}(pure=${schedule.pools.pure.length}+node=${schedule.pools['node-shared'].length}) ` +
      `dom-shared=${domFiles.length} ` +
      `isolated=${isoFiles.length}(${isoPlans.length})`;
  }

  log(
    `schedule (${classifyMs}ms, astCache=${schedule.cacheStats.hits}/${files.length}, timings=${timingHits}/${files.length}, budget=${workerBudget}): ` +
      `${scheduledPoolSummary} -> ${plans.length} shards total, at most ${workerBudget} concurrent`,
  );
} else {
  const hasExplicitIsolation = extraArgs.some(
    (arg) => arg === '--test-isolation' || arg.startsWith('--test-isolation='),
  );
  const fallbackExtraArgs =
    forceProcessIsolation && !hasExplicitIsolation
      ? ['--test-isolation=process', ...extraArgs]
      : extraArgs;
  plans.push({
    kind: 'run-tests-fallback',
    label: 'single',
    args: [runTestsPath, '--skip-cache-hygiene', ...withDefaultTestConcurrency(fallbackExtraArgs, workerBudget).concat(sortedAllFiles)],
    permits: workerBudget,
    timingOutputPath: null,
  });
}

// ---------------------------------------------------------------------------
// Unified single parent-death watchdog, timeout, signal forwarding & group drainage
// ---------------------------------------------------------------------------

const suiteStartMs = Date.now();
/** @type {Set<{ child: import('node:child_process').ChildProcess, isDirect: boolean, detached: boolean }>} */
const activeChildren = new Set();
/** @type {Set<number>} */
const drainingPgids = new Set();
/** @type {number | null} */
let forcedExitCode = null;
/** @type {ReturnType<typeof setTimeout> | null} */
let suiteTimer = null;
/** @type {{ cancel: () => void } | null} */
let terminationHandle = null;
/** @type {{ cancel: () => void, checkNow: () => boolean } | null} */
let drainWatcher = null;
/** @type {(() => void) | null} */
let drainResolve = null;

// Single POSIX parent-death watchdog for the entire suite (replaces 50+ per-shard watchdogs).
// Tracks live detached child PGIDs via `+pid\n` / `-pid\n` / `ok\n` on stdin so if test-suites.mjs
// itself is SIGKILLed, every active shard process group is still terminated cleanly.
const watchdog = !shardingDisabled ? createParentDeathWatchdog() : null;
const disarmWatchdog = () => watchdog?.disarm();

function clearSuiteTimers() {
  if (suiteTimer) {
    clearTimeout(suiteTimer);
    suiteTimer = null;
  }
  terminationHandle?.cancel();
  terminationHandle = null;
  drainWatcher?.cancel();
  drainWatcher = null;
}

function cleanupRunTempDir() {
  if (existsSync(runTempDir)) {
    try {
      rmSync(runTempDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of per-run manifest/timing scratch dir
    }
  }
}

/**
 * @param {string} reason
 * @param {number} exitCode
 * @param {NodeJS.Signals} [signal]
 */
function terminateAll(reason, exitCode, signal = 'SIGTERM') {
  if (forcedExitCode !== null) return;
  forcedExitCode = exitCode;
  if (suiteTimer) {
    clearTimeout(suiteTimer);
    suiteTimer = null;
  }
  log(`${reason}; terminating ${activeChildren.size} active test shard(s)`);

  /** @type {number[]} */
  const directPids = [];
  for (const entry of activeChildren) {
    const { child, isDirect } = entry;
    if (child.pid == null) continue;
    if (!isDirect) {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill(signal);
        } catch {
          // Ignore already exited child
        }
      }
      continue;
    }
    directPids.push(child.pid);
    if (process.platform !== 'win32') {
      drainingPgids.add(child.pid);
    }
  }

  if (directPids.length > 0) {
    terminationHandle = terminateProcessTrees(directPids, {
      signal,
      graceMs: DEFAULT_KILL_GRACE_MS,
      label: 'test-suites',
      onDiag: log,
      unrefGraceTimer: true,
    });
  }

  drainWatcher = watchDrain({
    isDrained: () =>
      activeChildren.size === 0 && (process.platform === 'win32' || !anyGroupAlive(drainingPgids)),
    pollMs: DEFAULT_GROUP_POLL_MS,
    lastResortMs: LAST_RESORT_MS,
    unrefLastResort: true,
    checkImmediately: true,
    onDrained: () => {
      clearSuiteTimers();
      if (drainResolve) {
        const fn = drainResolve;
        drainResolve = null;
        fn();
      }
    },
    onLastResort: () => {
      log('shards did not drain after termination; forcing exit.');
      cleanupRunTempDir();
      disarmWatchdog();
      process.exit(forcedExitCode ?? 1);
    },
  });
}

for (const signal of /** @type {const} */ (['SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGTERM'])) {
  process.on(signal, () => terminateAll(`received ${signal}`, SIGNAL_EXIT_CODES[signal], signal));
}

if (!shardingDisabled) {
  suiteTimer = setTimeout(() => {
    terminateAll(
      `suite total timeout (${timeoutMs}ms; tunable via HELMX_TEST_SUITE_TIMEOUT_MS); look for the last "[shard-worker] file i/N <path>" line above`,
      124,
      'SIGTERM',
    );
  }, timeoutMs);
  suiteTimer.unref?.();
}

/**
 * Schedule queued test plans under the concurrency permit cap, keeping active test
 * processes <= maxPermits at any moment and dynamically scaling shared IPC workers
 * onto freed permits when another pool finishes early.
 * @param {ExecPlan[]} initialPlans
 * @param {number} maxPermits
 * @returns {Promise<{ allPlans: ExecPlan[], exitCodes: number[] }>}
 */
function runPlanPool(initialPlans, maxPermits) {
  if (initialPlans.length === 0) return Promise.resolve({ allPlans: [], exitCodes: [] });
  const cap = Math.max(1, maxPermits);
  const allPlans = [...initialPlans];
  const results = new Array(initialPlans.length).fill(0);
  const pending = initialPlans.map((plan, index) => ({
    plan,
    index,
    cost: Math.max(1, Math.min(cap, plan.permits)),
  }));
  let available = cap;
  let running = 0;

  return new Promise((resolve) => {
    let resolved = false;
    const finishPool = () => {
      if (resolved) return;
      resolved = true;
      resolve({ allPlans, exitCodes: results });
    };

    const pickDynamicSharedPool = () => {
      let bestPool = null;
      let bestScore = 0;
      for (const poolName of /** @type {const} */ (['dom-shared', 'node-shared'])) {
        const q = ipcQueues[poolName];
        if (!q) continue;
        const remaining = q.files.length - q.cursor;
        const unbookedStart = q.cursor + q.bootingWorkers;
        const unbookedFiles = q.files.length - unbookedStart;
        if (remaining <= 0 || unbookedFiles < 1) continue;
        if (q.activeWorkers >= q.files.length) continue;
        let unbookedWeight = 0;
        for (let k = unbookedStart; k < q.files.length; k += 1) {
          unbookedWeight += Math.max(1, weightFn(q.files[k]));
        }
        if (unbookedWeight < DYNAMIC_SPAWN_MIN_WEIGHT_MS) continue;
        const score = unbookedWeight / Math.max(1, q.activeWorkers);
        if (q.activeWorkers > 0 && score < DYNAMIC_SPAWN_MIN_PER_WORKER_MS[poolName]) continue;
        if (score > bestScore) {
          bestScore = score;
          bestPool = poolName;
        }
      }
      return bestPool;
    };

    const spawnOne = (item) =>
      new Promise((done) => {
        const { plan } = item;
        const useIpc = Boolean(plan.ipcPool);
        const isDirect = plan.kind !== 'run-tests-fallback';
        const detached = isDirect && process.platform !== 'win32';
        const env =
          !isDirect
            ? process.env
            : plan.enableDomPreload
              ? domWorkerEnv
              : nodeWorkerEnv;

        const q = useIpc ? ipcQueues[plan.ipcPool] : null;
        let seenFirstNext = false;
        /** @type {string | null} */
        let inFlightFile = null;
        let receivedDone = false;
        if (q) {
          q.activeWorkers += 1;
          q.bootingWorkers += 1;
        }

        // Isolated-direct shards are one file per dedicated OS process. The in-child timing
        // reporter only sees node:test's own span and misses process spawn, tsx boot, module
        // load and exit, so the parent measures the whole child with a monotonic clock instead.
        const isolatedWallClockStart = plan.kind === 'isolated-direct' ? performance.now() : null;
        const child = spawn(process.execPath, plan.args, {
          stdio: useIpc ? ['inherit', 'inherit', 'inherit', 'ipc'] : 'inherit',
          env,
          cwd: repoRoot,
          detached,
        });
        const entry = { child, isDirect, detached };
        activeChildren.add(entry);
        const childPid = child.pid;
        if (detached && childPid != null) {
          watchdog?.track(childPid);
        }

        if (useIpc && q) {
          child.on('message', (rawMsg) => {
            if (!rawMsg || typeof rawMsg !== 'object') return;
            const msg = /** @type {{ type?: unknown, file?: unknown, completed?: unknown }} */ (rawMsg);
            if (msg.type === 'file-done') {
              inFlightFile = null;
              if (msg.completed === true && typeof msg.file === 'string') {
                q.completed.add(normalizeTimingKey(repoRoot, msg.file));
              }
              return;
            }
            if (msg.type !== 'next' || !child.connected) return;
            if (!seenFirstNext) {
              seenFirstNext = true;
              q.bootingWorkers = Math.max(0, q.bootingWorkers - 1);
            }
            if (forcedExitCode === null && q.cursor < q.files.length) {
              const file = q.files[q.cursor];
              q.cursor += 1;
              const normalizedFile = normalizeTimingKey(repoRoot, file);
              inFlightFile = normalizedFile;
              q.dispatched.add(normalizedFile);
              child.send({ type: 'run', file, index: q.cursor, total: q.files.length });
            } else {
              receivedDone = true;
              child.send({ type: 'done' });
            }
          });
        }

        let settled = false;
        const settle = (code) => {
          if (settled) return;
          settled = true;
          activeChildren.delete(entry);
          if (isolatedWallClockStart !== null) {
            plan.wallClockMs = performance.now() - isolatedWallClockStart;
          }
          let effectiveCode = code;
          if (q) {
            if (!seenFirstNext) {
              seenFirstNext = true;
              q.bootingWorkers = Math.max(0, q.bootingWorkers - 1);
            }
            q.activeWorkers = Math.max(0, q.activeWorkers - 1);
            if (effectiveCode === 0 && forcedExitCode === null && (inFlightFile !== null || !receivedDone)) {
              const detail =
                inFlightFile !== null
                  ? `exited 0 mid-file (${inFlightFile}) without file-done`
                  : 'exited 0 before receiving done signal';
              log(`premature worker exit in ${plan.label}: ${detail}`);
              effectiveCode = 1;
            }
          }
          if (detached && childPid != null && forcedExitCode === null) {
            watchdog?.untrack(childPid);
          }
          done(effectiveCode);
        };

        child.on('error', (err) => {
          log(`failed to start ${plan.label}: ${err.message}`);
          settle(1);
        });
        child.on('exit', (code, signal) => {
          if (code !== null) settle(code);
          else settle(signalToExitCode(signal));
        });
      });

    const launchItem = (item) => {
      available -= item.cost;
      running += 1;
      void spawnOne(item).then((code) => {
        results[item.index] = code;
        available += item.cost;
        running -= 1;
        pump();
      });
    };

    const pump = () => {
      if (forcedExitCode === null) {
        for (let i = 0; i < pending.length; ) {
          if (pending[i].cost <= available) {
            const [item] = pending.splice(i, 1);
            launchItem(item);
          } else {
            i += 1;
          }
        }
        // Once all initial/isolated shards are in flight, redeploy freed permits onto any
        // remaining shared IPC queue that still has meaningful unbooked queued work.
        while (ipcDynamicScale && pending.length === 0 && available > 0) {
          const poolName = pickDynamicSharedPool();
          if (!poolName) break;
          const q = ipcQueues[poolName];
          q.spawnedCount += 1;
          const dynPlan = createIpcWorkerPlan(poolName, `${poolName}-dyn${q.spawnedCount}`);
          const index = allPlans.length;
          allPlans.push(dynPlan);
          results.push(0);
          launchItem({ plan: dynPlan, index, cost: 1 });
        }
      }
      if (running === 0 && (forcedExitCode !== null || pending.length === 0)) {
        if (forcedExitCode !== null && process.platform !== 'win32' && anyGroupAlive(drainingPgids)) {
          drainResolve = finishPool;
          drainWatcher?.checkNow();
        } else {
          finishPool();
        }
      }
    };

    pump();
  });
}

let exitCodes = [];
let executedPlans = plans;
let completionFailed = false;
try {
  const outcome = await runPlanPool(plans, workerBudget);
  executedPlans = outcome.allPlans;
  exitCodes = outcome.exitCodes;

  if (forcedExitCode === null && !shardingDisabled) {
    /** @type {Record<string, number>} */
    const observed = {};
    /** @type {Set<string>} */
    const completedPlannedFiles = new Set();

    for (const [poolName, q] of Object.entries(ipcQueues)) {
      for (const completedFile of q.completed) {
        completedPlannedFiles.add(completedFile);
      }
      if (q.cursor !== q.files.length || q.completed.size !== q.files.length) {
        log(
          `incomplete IPC pool ${poolName}: dispatched=${q.cursor}/${q.files.length}, completed=${q.completed.size}/${q.files.length}`,
        );
        completionFailed = true;
      }
    }

    for (let i = 0; i < executedPlans.length; i += 1) {
      const plan = executedPlans[i];
      const outPath = plan.timingOutputPath;
      let parsed = null;
      if (outPath && existsSync(outPath)) {
        try {
          parsed = JSON.parse(readFileSync(outPath, 'utf8'));
        } catch {
          parsed = null;
        }
      }

      const expected = plan.expectedFiles ?? [];
      let shardComplete = true;
      if (!plan.ipcPool) {
        if (plan.kind === 'shard-worker') {
          /** @type {Set<string>} */
          const shardCompleted = new Set();
          if (Array.isArray(parsed?.completedFiles)) {
            for (const rawFile of parsed.completedFiles) {
              if (typeof rawFile === 'string') {
                const key = normalizeTimingKey(repoRoot, rawFile);
                shardCompleted.add(key);
                completedPlannedFiles.add(key);
              }
            }
          }
          const missingInShard = expected.filter((f) => !shardCompleted.has(f));
          if (exitCodes[i] === 0 && (!parsed || missingInShard.length > 0)) {
            log(
              `incomplete static shard ${plan.label}: exited 0 without completing ${missingInShard.length}/${expected.length} expected file(s): ${missingInShard.join(', ')}`,
            );
            completionFailed = true;
            shardComplete = false;
          }
        } else if (plan.kind === 'isolated-direct') {
          if (parsed?.sawSummary === true) {
            for (const f of expected) completedPlannedFiles.add(f);
          } else if (exitCodes[i] === 0) {
            log(
              `incomplete isolated shard ${plan.label}: exited 0 without test:summary (${expected.join(', ')})`,
            );
            completionFailed = true;
            shardComplete = false;
          }
        }
      }

      if (exitCodes[i] === 0 && shardComplete) {
        if (plan.kind === 'isolated-direct') {
          // One file per dedicated OS process: feed the parent-observed wall-clock span of the whole
          // child (spawn + boot + test + exit) as that file's weight. The in-child reporter only measures
          // node:test's own span, which under-weights isolated shards in LPT and strands cores at the tail.
          const wallClockMs = plan.wallClockMs ?? 0;
          if (expected.length === 1 && Number.isFinite(wallClockMs) && wallClockMs > 0) {
            observed[expected[0]] = Math.max(1, Math.round(wallClockMs));
          }
        } else if (parsed?.files && typeof parsed.files === 'object') {
          // Static shard / IPC worker manifests carry exact per-file durations measured inside the worker;
          // a whole-shard span must never be attributed to each of their files.
          for (const [rawPath, dur] of Object.entries(parsed.files)) {
            if (typeof dur === 'number' && Number.isFinite(dur) && dur > 0) {
              observed[normalizeTimingKey(repoRoot, rawPath)] = dur;
            }
          }
        }
      }
    }

    const expectedPlannedFiles = files.map((f) => normalizeTimingKey(repoRoot, f));
    const missingPlannedFiles = expectedPlannedFiles.filter((f) => !completedPlannedFiles.has(f));
    if (missingPlannedFiles.length > 0) {
      log(
        `incomplete suite run: completed ${completedPlannedFiles.size}/${expectedPlannedFiles.length} planned file(s); missing: ${missingPlannedFiles.join(', ')}`,
      );
      completionFailed = true;
    }

    if (Object.keys(observed).length > 0) {
      const updated = pruneStaleTestTimings(mergeTestTimings(timingsStore, observed), repoRoot);
      saveTestTimings(timingsCachePath, updated);
    }
  }
} finally {
  worktreeLease.release();
  clearSuiteTimers();
  disarmWatchdog();
  cleanupRunTempDir();
}

const elapsed = ((Date.now() - suiteStartMs) / 1000).toFixed(1);
let finalCode = 0;
if (forcedExitCode !== null) {
  finalCode = forcedExitCode;
} else {
  const firstFailure = exitCodes.find((c) => c !== 0);
  if (firstFailure !== undefined) finalCode = firstFailure;
  else if (completionFailed) finalCode = 1;
}
log(`suite ${label} finished in ${elapsed}s, exit code ${finalCode}`);
process.exitCode = finalCode;
