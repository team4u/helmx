#!/usr/bin/env node
/**
 * Tiered test entry point (`unit` | `integration` | `all` | `--package <dir>` | `--files <path...>`)
 * backed by Vitest Workspace Projects (`vitest.config.ts`).
 *
 * Preserves the strict disjointness & complete-coverage invariant across `SUITES.unit` and
 * `SUITES.integration` so no new package or nested test directory can ever be silently skipped.
 */
import { existsSync, readdirSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { resolveTestConcurrency } from './lib/test-concurrency.mjs';
import { parseShardSpec, selectShardFiles } from './lib/slow-test-weights.mjs';
import { createDiagLogger } from './lib/test-runtime.mjs';
import { ISOLATED_FILES, SUITES, TEST_SUFFIXES } from './lib/test-tiers.mjs';
import { testFilesOfPackage } from './lib/workspace-meta.mjs';
import { runVitestSupervised } from './run-tests.mjs';

const repoRoot = path.resolve(import.meta.dirname, '..');
const log = createDiagLogger('test-suites');

/**
 * Enumerate direct test files for a single `SUITES` entry (package dir or `packages/`-relative subdir).
 * @param {string} root
 * @param {string} entry
 * @returns {string[]}
 */
export function enumerateEntryFiles(root, entry) {
  const relDir = entry.includes('/') ? entry : path.join(entry, 'test');
  const dir = path.join(root, 'packages', relDir);
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    throw new Error(`cannot read ${dir}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return entries
    .filter((e) => e.isFile() && TEST_SUFFIXES.some((s) => e.name.endsWith(s)))
    .map((e) => `packages/${relDir.split(path.sep).join('/')}/${e.name}`)
    .sort();
}

/**
 * Verify that `SUITES.unit` and `SUITES.integration` are disjoint and cover every test file under `packages/`.
 * @param {string} [root]
 * @returns {{ unitFiles: string[], integrationFiles: string[], allFiles: string[] }}
 */
export function assertSuitePartitionInvariant(root = repoRoot) {
  const unitFiles = SUITES.unit.flatMap((e) => enumerateEntryFiles(root, e));
  const integrationFiles = SUITES.integration.flatMap((e) => enumerateEntryFiles(root, e));
  const combined = new Set([...unitFiles, ...integrationFiles]);
  if (combined.size !== unitFiles.length + integrationFiles.length) {
    throw new Error('SUITES.unit and SUITES.integration have overlapping test files');
  }

  const pkgDirs = readdirSync(path.join(root, 'packages'), { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
  const actualAll = pkgDirs.flatMap((pkg) => testFilesOfPackage(root, pkg)).sort();

  const missing = actualAll.filter((f) => !combined.has(f));
  const extra = [...combined].filter((f) => !actualAll.includes(f));
  if (missing.length > 0 || extra.length > 0) {
    throw new Error(
      `SUITES partition mismatch vs packages/*/test (missing: ${missing.join(', ') || 'none'}; extra: ${extra.join(', ') || 'none'})`,
    );
  }
  return { unitFiles, integrationFiles, allFiles: actualAll };
}

/**
 * Parse CLI arguments and resolve the selected test files and Vitest passthrough flags.
 * @param {string[]} rawArgs
 * @param {string} [root]
 * @returns {{ mode: 'unit' | 'integration' | 'all' | 'package' | 'files', label: string, files: string[], vitestArgs: string[], passthrough: string[], forceIsolate: boolean, useDist: boolean, shard: { index: number, count: number } | null }}
 */
export function resolveSuiteSelection(rawArgs, root = repoRoot) {
  const args = rawArgs[0] === '--' ? rawArgs.slice(1) : [...rawArgs];
  let forceIsolate = false;
  let useDist = false;
  /** @type {{ index: number, count: number } | null} */
  let shard = null;
  /** @type {string[]} */
  const positional = [];
  /** @type {string[]} */
  const passthrough = [];
  let inPassthrough = false;

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (!inPassthrough && a === '--') {
      inPassthrough = true;
      continue;
    }
    if (inPassthrough) {
      passthrough.push(a);
      continue;
    }
    if (a === '--force-process-isolation') {
      forceIsolate = true;
    } else if (a === '--use-dist') {
      useDist = true;
    } else if (a === '--shard') {
      const next = args[i + 1];
      if (!next) {
        throw new Error('usage: --shard <index>/<count> (e.g. --shard=1/3)');
      }
      shard = parseShardSpec(next);
      i += 1;
    } else if (a.startsWith('--shard=')) {
      shard = parseShardSpec(a.slice('--shard='.length));
    } else {
      positional.push(a);
    }
  }

  /**
   * Apply optional deterministic LPT sharding to a resolved selection.
   * @param {{ mode: 'unit' | 'integration' | 'all' | 'package' | 'files', label: string, files: string[], vitestArgs: string[], passthrough: string[] }} base
   */
  const finalize = (base) => {
    if (!shard) {
      return { ...base, forceIsolate, useDist, shard: null };
    }
    const shardedFiles = selectShardFiles(base.files, shard);
    return {
      ...base,
      label: `${base.label}[shard ${shard.index}/${shard.count}]`,
      files: shardedFiles,
      vitestArgs: shard.count === 1 ? base.vitestArgs : shardedFiles,
      forceIsolate,
      useDist,
      shard,
    };
  };

  const mode = positional[0];

  if (mode === '--files') {
    /** @type {string[]} */
    const rawFiles = [];
    let i = 1;
    for (; i < positional.length; i += 1) {
      if (positional[i].startsWith('-')) break;
      rawFiles.push(positional[i]);
    }
    const extraFlags = [...positional.slice(i), ...passthrough];
    if (rawFiles.length === 0) {
      throw new Error('usage: test-suites.mjs --files <path...>');
    }
    const normalized = rawFiles.map((f) => {
      const abs = path.resolve(root, f);
      const rel = path.relative(root, abs).split(path.sep).join('/');
      if (rel === '' || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel) || !existsSync(abs)) {
        throw new Error(`test file missing or outside repo: ${f}`);
      }
      return rel;
    });
    const uniqueFiles = [...new Set(normalized)].sort();
    return finalize({
      mode: 'files',
      label: `files(${uniqueFiles.length})`,
      files: uniqueFiles,
      vitestArgs: uniqueFiles,
      passthrough: extraFlags,
    });
  }

  if (mode === '--package') {
    const pkg = positional[1];
    if (!pkg || pkg.startsWith('-')) {
      throw new Error('usage: test-suites.mjs --package <pkgDir>');
    }
    if (pkg.includes('/') || pkg.includes('\\') || pkg === '.' || pkg === '..') {
      throw new Error(`invalid --package directory name: ${pkg}`);
    }
    if (!existsSync(path.join(root, 'packages', pkg, 'package.json'))) {
      throw new Error(`unknown workspace package: ${pkg}`);
    }
    const files = testFilesOfPackage(root, pkg);
    if (files.length === 0) {
      throw new Error(`unknown or test-empty package directory: ${pkg}`);
    }
    const extraFlags = [...positional.slice(2), ...passthrough];
    return finalize({
      mode: 'package',
      label: `package(${pkg})`,
      files,
      vitestArgs: files,
      passthrough: extraFlags,
    });
  }

  if (mode === 'unit' || mode === 'integration' || mode === 'all') {
    const { unitFiles, integrationFiles, allFiles } = assertSuitePartitionInvariant(root);
    const extraFlags = [...positional.slice(1), ...passthrough];
    if (mode === 'unit') {
      return finalize({ mode: 'unit', label: 'unit', files: unitFiles, vitestArgs: unitFiles, passthrough: extraFlags });
    }
    if (mode === 'integration') {
      return finalize({
        mode: 'integration',
        label: 'integration',
        files: integrationFiles,
        vitestArgs: integrationFiles,
        passthrough: extraFlags,
      });
    }
    // Avoid passing 600+ explicit file paths on the command line (Windows CreateProcess 32 KiB limit);
    // `packages` matches every workspace test file while excluding `.helmx/test-scratch/**`.
    return finalize({
      mode: 'all',
      label: 'all(unit+integration)',
      files: allFiles,
      vitestArgs: ['packages'],
      passthrough: extraFlags,
    });
  }

  throw new Error(
    'usage: node scripts/test-suites.mjs <unit|integration|all|--package <pkgDir>|--files <path...>> [--force-process-isolation] [--use-dist] [--shard=<index>/<count>] [-- <vitest-args...>]',
  );
}

if (import.meta.main) {
  let selection;
  try {
    selection = resolveSuiteSelection(process.argv.slice(2), repoRoot);
  } catch (err) {
    log(err instanceof Error ? err.message : String(err));
    process.exit(2);
  }
  if (selection.mode === 'unit') process.env.VITEST_UNIT_ONLY = '1';
  else delete process.env.VITEST_UNIT_ONLY;
  const budget = resolveTestConcurrency(process.env.TEST_CONCURRENCY, availableParallelism());
  const isoTag = selection.forceIsolate ? ' [force-process-isolation]' : '';
  log(`suite ${selection.label}: ${selection.files.length} file(s)${isoTag}`);
  // Vitest 3 recycles the entire fork pool between isolated projects. Run those files
  // in parallel under their own supervisor without racing the main results cache.
  const isolated = selection.files.filter((file) => ISOLATED_FILES.includes(file));
  if (!process.env.VITEST_WORKER_ID && selection.useDist && !selection.forceIsolate && selection.passthrough.length === 0 &&
      isolated.length && selection.files.length > isolated.length && budget >= 4) {
    const codes = await Promise.all([
      runVitestSupervised({ argv: ['--project=node', '--project=dom', ...selection.vitestArgs], useDist: true, prefix: 'test-suites' }),
      runVitestSupervised({ argv: ['--no-cache', '--maxWorkers=' + isolated.length, '--minWorkers=1', ...isolated], forceIsolate: true, useDist: true, prefix: 'test-isolated' }),
    ]);
    process.exit(codes.find((code) => code !== 0) ?? 0);
  }
  const code = await runVitestSupervised({
    argv: [...selection.passthrough, ...selection.vitestArgs],
    forceIsolate: selection.forceIsolate,
    useDist: selection.useDist,
    prefix: 'test-suites',
  });
  process.exit(code);
}
