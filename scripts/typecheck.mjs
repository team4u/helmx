#!/usr/bin/env node
/**
 * Parallel workspace TypeScript checker (`pnpm typecheck:only`).
 *
 * Runs all independent typecheck roots concurrently (`tsconfig.check.json`,
 * `tsconfig.scripts.json`, `packages/ui/tsconfig.json`, `packages/ui/tsconfig.test.json`,
 * `packages/plugin-client/tsconfig.test.json`, `packages/plugins/tsconfig.client.json`,
 * `packages/web/tsconfig.json`, `packages/web/tsconfig.test.json`) with per-target
 * buffered output so diagnostics never interleave, skips targets whose exact content
 * SHA-256 fingerprint (across root files, tsconfig extends chain, `.tsbuildinfo` dependency
 * graph, and workspace package manifests / lockfile) is unchanged, and terminates all
 * owned child process trees cleanly on SIGINT/SIGTERM or external AbortSignal.
 */
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFingerprintBytes } from './lib/fs-hash.mjs';
import { runManagedCommandDetailed } from './lib/spawn-checked.mjs';
import {
  readCasJson,
  resolveSharedCasRoot,
  restoreFileFromCas,
  saveFileToCas,
  writeCasJson,
} from './lib/shared-cas.mjs';
import { acquireWorktreeRunnerBudget } from './lib/worktree-concurrency.mjs';

const defaultRepoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
// Both releases publish a `tsc` bin. Keep the native CLI private to this checker so
// package scripts and the build keep using the workspace compiler and its JS API.
const nativeRequire = createRequire(require.resolve('@helmx/typecheck/package.json'));
const nativePackage = nativeRequire.resolve('typescript-native/package.json');
const nativeTsc = nativeRequire('typescript-native/package.json');
const nativeTscBin = path.resolve(path.dirname(nativePackage), nativeTsc.bin.tsc);

const CACHE_VERSION = 2;
const DEFAULT_CACHE_REL = path.join('node_modules', '.cache', 'tsc', 'typecheck-fingerprints.json');
/** Bound the number of independent compiler processes, each with its own project graph. */
export const DEFAULT_TYPECHECK_CONCURRENCY = 4;
const MAX_SHARED_TYPECHECK_ENTRIES = 6;

/**
 * Backend-independent frontend typecheck targets safe to start at `t=0` alongside `tsc -b`
 * (`packages/web/tsconfig.json` maps `@helmx/protocol*` to `../protocol/src/*` via `paths`).
 */
export const EARLY_TYPECHECK_TARGETS = [
  { label: 'packages/web/tsconfig.json', project: 'packages/web/tsconfig.json' },
];

/** Targets consuming compiled backend declarations, longest first. */
export const POST_TSC_TYPECHECK_TARGETS = [
  { label: 'tsconfig.check.json', project: 'tsconfig.check.json' },
  { label: 'packages/web/tsconfig.test.json', project: 'packages/web/tsconfig.test.json' },
  { label: 'packages/plugins/tsconfig.client.json', project: 'packages/plugins/tsconfig.client.json' },
  { label: 'packages/ui/tsconfig.test.json', project: 'packages/ui/tsconfig.test.json' },
  { label: 'packages/plugin-client/tsconfig.test.json', project: 'packages/plugin-client/tsconfig.test.json' },
  { label: 'packages/ui/tsconfig.json', project: 'packages/ui/tsconfig.json' },
  { label: 'tsconfig.scripts.json', project: 'tsconfig.scripts.json' },
];

/** All workspace typecheck targets ordered longest-first (LPT) for optimal bounded-pool packing. */
export const TYPECHECK_TARGETS = [
  ...POST_TSC_TYPECHECK_TARGETS.slice(0, 3),
  ...EARLY_TYPECHECK_TARGETS,
  ...POST_TSC_TYPECHECK_TARGETS.slice(3),
];

export class TypecheckArgError extends Error {}

/**
 * Parse CLI flags for `scripts/typecheck.mjs`.
 * @param {string[]} [argv]
 * @returns {{ force: boolean }}
 */
export function parseTypecheckArgs(argv = process.argv.slice(2)) {
  let force = false;
  for (const arg of argv) {
    if (arg === '--') continue;
    if (arg === '--force' || arg === '-f') {
      force = true;
    } else {
      throw new TypecheckArgError(`Unknown argument: ${arg}`);
    }
  }
  return { force };
}

function normalizePathKey(repoRoot, filePath) {
  if (!path.isAbsolute(filePath)) return filePath; // Already normalized in the cached graph.
  const rel = path.relative(repoRoot, filePath);
  const raw = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : path.resolve(filePath);
  return raw.split(path.sep).join('/');
}

function isExistingFile(filePath) {
  return statSync(filePath, { throwIfNoEntry: false })?.isFile() === true;
}

function collectGlobalManifests(repoRoot) {
  const files = [];
  for (const rel of ['pnpm-lock.yaml', path.join('node_modules', '.modules.yaml'), 'package.json']) {
    const abs = path.join(repoRoot, rel);
    if (isExistingFile(abs)) files.push(abs);
  }
  const packagesDir = path.join(repoRoot, 'packages');
  try {
    for (const ent of readdirSync(packagesDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const pkgJson = path.join(packagesDir, ent.name, 'package.json');
      if (isExistingFile(pkgJson)) files.push(pkgJson);
    }
  } catch {
    // Directories without packages/ (e.g. minimal test fixtures) simply contribute no workspace manifests.
  }
  return files;
}

function readTsBuildInfoFiles(tsBuildInfoPath) {
  if (!tsBuildInfoPath) return null;
  try {
    const { fileNames, packageJsons = [], missingPackageJsons = [] } = JSON.parse(readFileSync(tsBuildInfoPath, 'utf8'));
    if (!Array.isArray(fileNames) || !fileNames.length || !Array.isArray(packageJsons) || !Array.isArray(missingPackageJsons)) return null;
    const baseDir = path.dirname(tsBuildInfoPath);
    const resolve = (name) => path.resolve(baseDir, name);
    return {
      // Native TypeScript embeds the standard library in the versioned compiler.
      files: [...fileNames.filter((name) => !/^lib(?:\.[\w.]+)?\.d\.ts$/.test(name)), ...packageJsons].map(resolve),
      missing: missingPackageJsons.map(resolve),
    };
  } catch {
    // Never publish a roots-only hit when the dependency graph is unavailable.
    return null;
  }
}

function createFingerprintHasher(repoRoot, compilerId) {
  /** @type {Map<string, string | null>} */
  const digestMemo = new Map();
  const digestFile = (absPath) => {
    if (!digestMemo.has(absPath)) {
      try {
        digestMemo.set(absPath, createHash('sha256').update(readFingerprintBytes(absPath)).digest('hex'));
      } catch {
        digestMemo.set(absPath, null);
      }
    }
    return digestMemo.get(absPath) ?? null;
  };

  const computeFingerprint = ({ rootFiles, trackedFiles, missing }) => {
    const keys = (paths) => [...new Set(Array.from(paths, (f) => normalizePathKey(repoRoot, f)))].sort();
    const files = keys(trackedFiles);
    const absent = keys(missing);
    const hash = createHash('sha256');
    hash.update(JSON.stringify([compilerId, keys(rootFiles), absent]));
    for (const key of absent) {
      if (existsSync(path.resolve(repoRoot, key))) return null;
    }
    for (const key of files) {
      const digest = digestFile(path.resolve(repoRoot, key));
      if (digest === null) return null;
      hash.update(`${key}=${digest}\0`);
    }
    return { fingerprint: hash.digest('hex'), files, missing: absent };
  };

  return { computeFingerprint };
}

function loadFingerprintCache(cachePath) {
  if (!existsSync(cachePath)) return { version: CACHE_VERSION, targets: {} };
  try {
    const parsed = JSON.parse(readFileSync(cachePath, 'utf8'));
    if (
      parsed &&
      parsed.version === CACHE_VERSION &&
      parsed.targets &&
      typeof parsed.targets === 'object' &&
      !Array.isArray(parsed.targets)
    ) {
      return { version: CACHE_VERSION, targets: { ...parsed.targets } };
    }
  } catch {
    // Treat corrupt cache file as empty; next clean run repairs it atomically.
  }
  return { version: CACHE_VERSION, targets: {} };
}

function saveFingerprintCache(cachePath, updatedTargets, deletedTargets) {
  mkdirSync(path.dirname(cachePath), { recursive: true });
  // Merge into the latest on-disk snapshot so concurrent disjoint target batches
  // (e.g. verify.mjs running early frontend + post-tsc typecheck) never clobber each other.
  const merged = loadFingerprintCache(cachePath);
  for (const label of deletedTargets) {
    delete merged.targets[label];
  }
  for (const [label, entry] of updatedTargets) {
    merged.targets[label] = entry;
  }
  const tmpPath = `${cachePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
  try {
    renameSync(tmpPath, cachePath);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

function resolveTargetMetadata(repoRoot, target, ts) {
  const tsconfigPath = path.resolve(repoRoot, target.project);
  const parsed = ts.getParsedCommandLineOfConfigFile(tsconfigPath, {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: () => {}, // The compiler reports config errors on a miss.
  });
  if (!parsed || parsed.errors.length > 0 || !parsed.options.tsBuildInfoFile) return null;
  return {
    configs: [
      tsconfigPath,
      ...(parsed.options.configFile.extendedSourceFiles ?? []),
      ...(parsed.projectReferences ?? []).map(ts.resolveProjectReferencePath),
    ],
    rootFiles: parsed.fileNames,
    tsBuildInfoFile: parsed.options.tsBuildInfoFile,
  };
}

/**
 * Run all workspace typecheck targets concurrently, skipping targets whose exact content
 * fingerprint matches the previous passing run.
 * @param {import('./typecheck.d.mts').RunParallelTypecheckOptions} [options]
 * @returns {Promise<number>}
 */
export async function runParallelTypecheck(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? defaultRepoRoot);
  const execPath = options.execPath ?? process.execPath;
  const tscBin = options.tscBin ?? nativeTscBin;
  const ts = require('typescript');
  const compilerArgs = options.tscBin ? [] : ['--checkers', '2'];
  const compiler = options.tscBin
    ? `custom-${createHash('sha256').update(tscBin).update(readFileSync(path.resolve(repoRoot, tscBin))).digest('hex')}`
    : `native-${nativeTsc.version}`;
  const compilerId = `v${CACHE_VERSION}-${compiler}-config-${ts.version}`;
  const env = options.env ?? process.env;
  const externalSignal = options.signal;
  const handleSignals = options.handleSignals ?? true;
  const force = Boolean(options.force || env.HELMX_CLEAN_DIST === '1');
  const targets = options.targets ?? TYPECHECK_TARGETS;
  const cachePath = path.resolve(repoRoot, options.cachePath ?? DEFAULT_CACHE_REL);
  const casRoot = options.casRoot !== undefined ? options.casRoot : resolveSharedCasRoot(repoRoot, env);
  const onTargetResult = options.onTargetResult;

  const baseConcurrency =
    typeof options.concurrency === 'number' && Number.isInteger(options.concurrency) && options.concurrency > 0
      ? options.concurrency
      : DEFAULT_TYPECHECK_CONCURRENCY;
  const runnerLease =
    targets.length > 1
      ? acquireWorktreeRunnerBudget({
          repoRoot,
          kind: 'typecheck',
          baseBudget: baseConcurrency,
          minBudget: 2,
          explicitOverride: options.concurrency !== undefined,
          env,
        })
      : { budget: 1, activePeers: 1, nested: false, release: () => {} };
  const maxConcurrent = Math.max(1, Math.min(runnerLease.budget, Math.max(1, targets.length)));

  // Each native process otherwise competes for all host cores with the other projects and build.
  const compilerEnv = { ...env, GOMAXPROCS: env.GOMAXPROCS ?? '4' };
  const globalManifests = collectGlobalManifests(repoRoot);
  const hasher = createFingerprintHasher(repoRoot, compilerId);
  const cache = loadFingerprintCache(cachePath);
  /** @type {Map<string, { fingerprint: string, files: string[], missing: string[] }>} */
  const updatedTargets = new Map();
  /** @type {Set<string>} */
  const deletedTargets = new Set();

  const controller = new AbortController();
  let interruptedCode = null;
  let externalAborted = Boolean(externalSignal?.aborted);
  const onSignal = (sig) => {
    if (interruptedCode !== null) return;
    interruptedCode = sig === 'SIGINT' ? 130 : 143;
    console.error(`[typecheck] received ${sig}, terminating active tsc processes...`);
    controller.abort();
  };
  const onExternalAbort = () => {
    externalAborted = true;
    controller.abort();
  };
  if (handleSignals) {
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
  }
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const computeEntry = (meta, graph) => hasher.computeFingerprint({
    rootFiles: meta.rootFiles,
    trackedFiles: [...graph.files, ...meta.rootFiles, ...meta.configs, ...globalManifests],
    missing: graph.missing,
  });
  const checkCandidateEntry = (meta, entry) => {
    if (!entry || typeof entry.fingerprint !== 'string' || !Array.isArray(entry.files) || !Array.isArray(entry.missing)) return null;
    if (![...entry.files, ...entry.missing].every((file) => typeof file === 'string')) return null;
    const check = computeEntry(meta, entry);
    return check?.fingerprint === entry.fingerprint ? check : null;
  };

  /** @param {import('./typecheck.d.mts').TypecheckTarget} target */
  const runOneTarget = async (target) => {
    const meta = resolveTargetMetadata(repoRoot, target, ts);
    const cachedEntry = cache.targets[target.label];
    const sharedKey = `${compilerId}-${target.label}`;
    const sharedEntries = () => {
      const record = readCasJson({ casRoot, namespace: 'typecheck-target', key: sharedKey });
      return record && typeof record === 'object' && 'entries' in record && Array.isArray(record.entries) ? record.entries : [];
    };

    if (
      !force &&
      meta !== null &&
      cachedEntry &&
      isExistingFile(meta.tsBuildInfoFile) &&
      checkCandidateEntry(meta, cachedEntry) !== null
    ) {
      onTargetResult?.({ target, skipped: true, code: 0 });
      return { target, skipped: true, code: 0, output: '' };
    }

    // Cross-worktree shared CAS lookup: strictly re-hashes every file on THIS worktree's disk
    // before accepting a hit, and restores `.tsbuildinfo` so subsequent edits start warm.
    if (!force && meta !== null && casRoot) {
      const entries = sharedEntries();
      const restoreBuildInfo = (fingerprint) => restoreFileFromCas({
        casRoot,
        namespace: 'typecheck-tsbuildinfo',
        key: `${target.label}-${fingerprint}`,
        destFile: meta.tsBuildInfoFile,
      });
      for (const entry of entries) {
        const matched = checkCandidateEntry(meta, entry);
        if (matched !== null) {
          restoreBuildInfo(matched.fingerprint);
          updatedTargets.set(target.label, matched);
          onTargetResult?.({ target, skipped: true, code: 0 });
          return { target, skipped: true, code: 0, output: '' };
        }
      }
      // A fresh worktree with edits can still start incremental tsc from the last
      // successful build. Only exact fingerprint matches above can skip tsc.
      const latest = entries[0];
      if (!existsSync(meta.tsBuildInfoFile) && typeof latest?.fingerprint === 'string') {
        restoreBuildInfo(latest.fingerprint);
      }
    }

    const res = await runManagedCommandDetailed(
      {
        cmd: execPath,
        args: [tscBin, ...compilerArgs, '--noEmit', '-p', path.join(repoRoot, target.project)],
        label: `tsc --noEmit ${target.label}`,
      },
      {
        cwd: repoRoot,
        env: compilerEnv,
        capture: true,
        signal: controller.signal,
        handleSignals: false,
      },
    );
    const trimmed = res.output.trim();
    if (res.code !== 0 && interruptedCode === null && !externalAborted) {
      console.error(`[typecheck] ✗ ${target.label} failed (exit ${res.code})${trimmed ? `:\n${trimmed}` : ''}`);
    } else if (trimmed.length > 0 && interruptedCode === null && !externalAborted) {
      process.stdout.write(res.output.endsWith('\n') ? res.output : `${res.output}\n`);
    }

    if (interruptedCode === null && !externalAborted) {
      const graph = res.code === 0 && meta ? readTsBuildInfoFiles(meta.tsBuildInfoFile) : null;
      const next = graph && computeEntry(meta, graph);
      if (next) {
        updatedTargets.set(target.label, next);
        if (casRoot) {
          const entries = [next, ...sharedEntries().filter((e) => e && e.fingerprint !== next.fingerprint)];
          writeCasJson({
            casRoot,
            namespace: 'typecheck-target',
            key: sharedKey,
            value: { entries: entries.slice(0, MAX_SHARED_TYPECHECK_ENTRIES) },
            maxEntries: 32,
          });
          saveFileToCas({
            casRoot,
            namespace: 'typecheck-tsbuildinfo',
            key: `${target.label}-${next.fingerprint}`,
            srcFile: meta.tsBuildInfoFile,
            maxEntries: 48,
          });
        }
      } else if (target.label in cache.targets) {
        deletedTargets.add(target.label);
      }
    }

    onTargetResult?.({ target, skipped: false, code: res.code });
    return { target, skipped: false, ...res };
  };

  try {
    /** @type {Array<{ target: import('./typecheck.d.mts').TypecheckTarget, skipped: boolean, code: number, output: string }>} */
    const results = new Array(targets.length);
    let nextIdx = 0;
    const workers = Array.from({ length: maxConcurrent }, async () => {
      while (nextIdx < targets.length) {
        const idx = nextIdx;
        nextIdx += 1;
        if (controller.signal.aborted || interruptedCode !== null || externalAborted) {
          results[idx] = { target: targets[idx], skipped: false, code: interruptedCode ?? 143, output: '' };
          continue;
        }
        results[idx] = await runOneTarget(targets[idx]);
      }
    });
    await Promise.all(workers);

    if ((updatedTargets.size > 0 || deletedTargets.size > 0) && interruptedCode === null && !externalAborted) {
      saveFingerprintCache(cachePath, updatedTargets, deletedTargets);
    }

    if (interruptedCode !== null) return interruptedCode;
    if (externalAborted) return 143;
    const failed = results.find((r) => r && r.code !== 0);
    return failed ? failed.code : 0;
  } finally {
    runnerLease.release();
    if (handleSignals) {
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
    }
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  return path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url));
}

if (isMainModule()) {
  let parsed;
  try {
    parsed = parseTypecheckArgs();
  } catch (err) {
    console.error(`[typecheck] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
  const exitCode = await runParallelTypecheck({ force: parsed.force });
  if (exitCode !== 0) process.exit(exitCode);
}
