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
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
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
const defaultTscBin = require.resolve('typescript/bin/tsc');

const CACHE_VERSION = 1;
const DEFAULT_CACHE_REL = path.join('node_modules', '.cache', 'tsc', 'typecheck-fingerprints.json');
/** Cap simultaneous tsc processes so peak RAM stays ~3 GiB instead of 7.2 GiB across 8 processes. */
export const DEFAULT_TYPECHECK_CONCURRENCY = 4;
const MAX_SHARED_TYPECHECK_ENTRIES = 6;

/**
 * Backend-independent frontend typecheck targets safe to start at `t=0` alongside `tsc -b`
 * (`packages/web/tsconfig.json` maps `@helmx/protocol*` to `../protocol/src/*` via `paths`).
 */
export const EARLY_TYPECHECK_TARGETS = [
  { label: 'packages/web/tsconfig.json', project: 'packages/web/tsconfig.json' },
];

/**
 * Typecheck targets that consume compiled backend `.d.ts` outputs (ordered longest-first / LPT
 * so the 20s+ targets start immediately on slots 1-2 instead of creating a straggler tail).
 */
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
  POST_TSC_TYPECHECK_TARGETS[0],
  POST_TSC_TYPECHECK_TARGETS[1],
  POST_TSC_TYPECHECK_TARGETS[2],
  EARLY_TYPECHECK_TARGETS[0],
  POST_TSC_TYPECHECK_TARGETS[3],
  POST_TSC_TYPECHECK_TARGETS[4],
  POST_TSC_TYPECHECK_TARGETS[5],
  POST_TSC_TYPECHECK_TARGETS[6],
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
  const rel = path.relative(repoRoot, filePath);
  const raw = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : path.resolve(filePath);
  return raw.split(path.sep).join('/');
}

function isExistingFile(filePath) {
  try {
    return lstatSync(filePath).isFile() || realpathSync(filePath).length > 0 && lstatSync(realpathSync(filePath)).isFile();
  } catch {
    return false;
  }
}

function collectTsconfigExtendsChain(entryPath, ts) {
  const chain = [];
  const seen = new Set();
  const visit = (cfgPath) => {
    const abs = path.resolve(cfgPath);
    if (seen.has(abs)) return;
    seen.add(abs);
    if (!isExistingFile(abs)) return;
    chain.push(abs);
    const res = ts.readConfigFile(abs, ts.sys.readFile);
    if (res.error || !res.config || typeof res.config !== 'object') return;
    const ext = /** @type {{ extends?: unknown }} */ (res.config).extends;
    const extList = typeof ext === 'string' ? [ext] : Array.isArray(ext) ? ext : [];
    const baseDir = path.dirname(abs);
    for (const item of extList) {
      if (typeof item !== 'string' || !item.trim()) continue;
      if (item.startsWith('.') || path.isAbsolute(item)) {
        const candidate = path.resolve(baseDir, item);
        if (isExistingFile(candidate)) visit(candidate);
        else if (isExistingFile(`${candidate}.json`)) visit(`${candidate}.json`);
      }
    }
  };
  visit(entryPath);
  return chain;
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
  if (!tsBuildInfoPath || !isExistingFile(tsBuildInfoPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(tsBuildInfoPath, 'utf8'));
    const rawNames = Array.isArray(parsed?.fileNames)
      ? parsed.fileNames
      : Array.isArray(parsed?.program?.fileNames)
        ? parsed.program.fileNames
        : [];
    const baseDir = path.dirname(tsBuildInfoPath);
    const resolved = [];
    for (const name of rawNames) {
      if (typeof name !== 'string' || name.length === 0) continue;
      const abs = path.resolve(baseDir, name);
      if (isExistingFile(abs)) resolved.push(abs);
    }
    return resolved;
  } catch {
    return [];
  }
}

function createFingerprintHasher(repoRoot) {
  /** @type {Map<string, string | null>} */
  const digestMemo = new Map();
  const modulesYamlPath = path.join(repoRoot, 'node_modules', '.modules.yaml');
  const modulesYamlExists = isExistingFile(modulesYamlPath);
  let realNodeModulesPrefix = null;
  try {
    realNodeModulesPrefix = realpathSync(path.join(repoRoot, 'node_modules')) + path.sep;
  } catch {
    realNodeModulesPrefix = null;
  }

  const digestFile = (absPath) => {
    const resolved = path.resolve(absPath);
    if (digestMemo.has(resolved)) return digestMemo.get(resolved) ?? null;

    let real;
    let st;
    try {
      real = realpathSync(resolved);
      st = lstatSync(real);
    } catch {
      digestMemo.set(resolved, null);
      return null;
    }
    if (!st.isFile()) {
      digestMemo.set(resolved, null);
      return null;
    }

    const isThirdPartyDts =
      modulesYamlExists &&
      realNodeModulesPrefix !== null &&
      real.startsWith(realNodeModulesPrefix) &&
      (resolved.endsWith('.d.ts') || resolved.endsWith('.d.mts') || resolved.endsWith('.d.cts'));

    if (isThirdPartyDts) {
      digestMemo.set(resolved, 'present:nm-dts');
      return 'present:nm-dts';
    }

    try {
      const bytes = readFingerprintBytes(real);
      const hex = createHash('sha256').update(bytes).digest('hex');
      digestMemo.set(resolved, hex);
      return hex;
    } catch {
      digestMemo.set(resolved, null);
      return null;
    }
  };

  /**
   * Compute a content SHA-256 fingerprint across `tsVersion`, `rootFiles`, and every tracked path.
   * Returns `null` if any referenced file is missing on disk.
   * @param {{ tsVersion: string, rootFiles: string[], trackedFiles: Iterable<string> }} input
   * @returns {{ fingerprint: string, files: string[] } | null}
   */
  const computeFingerprint = ({ tsVersion, rootFiles, trackedFiles }) => {
    /** @type {Map<string, string>} */
    const uniqueByKey = new Map();
    for (const filePath of trackedFiles) {
      const abs = path.resolve(filePath);
      const key = normalizePathKey(repoRoot, abs);
      if (!uniqueByKey.has(key)) uniqueByKey.set(key, abs);
    }
    const sortedKeys = Array.from(uniqueByKey.keys()).sort();
    const sortedRoots = Array.from(new Set(rootFiles.map((f) => normalizePathKey(repoRoot, f)))).sort();

    const hash = createHash('sha256');
    hash.update(`ts:${tsVersion}\0`);
    hash.update(`roots:${sortedRoots.length}\0`);
    for (const rootKey of sortedRoots) {
      hash.update(`${rootKey}\0`);
    }
    for (const key of sortedKeys) {
      const abs = uniqueByKey.get(key);
      if (!abs) return null;
      const digest = digestFile(abs);
      if (digest === null) return null;
      hash.update(`${key}=${digest}\0`);
    }
    return { fingerprint: hash.digest('hex'), files: sortedKeys };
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
  if (!isExistingFile(tsconfigPath)) return null;
  const configRes = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
  if (configRes.error || !configRes.config || typeof configRes.config !== 'object') return null;
  const parsed = ts.parseJsonConfigFileContent(
    configRes.config,
    ts.sys,
    path.dirname(tsconfigPath),
    undefined,
    tsconfigPath,
  );
  if (parsed.errors.length > 0) return null;
  const tsBuildInfoFile =
    typeof parsed.options.tsBuildInfoFile === 'string' && parsed.options.tsBuildInfoFile.length > 0
      ? path.resolve(parsed.options.tsBuildInfoFile)
      : null;
  return {
    tsconfigPath,
    extendsChain: collectTsconfigExtendsChain(tsconfigPath, ts),
    rootFiles: parsed.fileNames.map((f) => path.resolve(f)),
    tsBuildInfoFile,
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
  const tscBin = options.tscBin ?? defaultTscBin;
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

  const ts = require('typescript');
  const globalManifests = collectGlobalManifests(repoRoot);
  const hasher = createFingerprintHasher(repoRoot);
  const cache = loadFingerprintCache(cachePath);
  /** @type {Map<string, { fingerprint: string, files: string[] }>} */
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

  const checkCandidateEntry = (meta, entry) => {
    if (!entry || typeof entry.fingerprint !== 'string' || !Array.isArray(entry.files)) return null;
    const cachedAbsFiles = entry.files.map((rel) =>
      path.isAbsolute(rel) ? rel : path.resolve(repoRoot, rel),
    );
    const candidateFiles = new Set([
      ...cachedAbsFiles,
      ...meta.rootFiles,
      ...meta.extendsChain,
      ...globalManifests,
    ]);
    const check = hasher.computeFingerprint({
      tsVersion: ts.version,
      rootFiles: meta.rootFiles,
      trackedFiles: candidateFiles,
    });
    return check !== null && check.fingerprint === entry.fingerprint ? check : null;
  };

  /** @param {import('./typecheck.d.mts').TypecheckTarget} target */
  const runOneTarget = async (target) => {
    const meta = resolveTargetMetadata(repoRoot, target, ts);
    const cachedEntry = cache.targets[target.label];

    if (
      !force &&
      meta !== null &&
      cachedEntry &&
      (!meta.tsBuildInfoFile || isExistingFile(meta.tsBuildInfoFile)) &&
      checkCandidateEntry(meta, cachedEntry) !== null
    ) {
      onTargetResult?.({ target, skipped: true, code: 0 });
      return { target, skipped: true, code: 0, output: '' };
    }

    // Cross-worktree shared CAS lookup: strictly re-hashes every file on THIS worktree's disk
    // before accepting a hit, and restores `.tsbuildinfo` so subsequent edits start warm.
    if (!force && meta !== null && casRoot) {
      const sharedRecord = /** @type {{ entries?: Array<{ fingerprint: string, files: string[] }> } | null} */ (
        readCasJson({ casRoot, namespace: 'typecheck-target', key: target.label })
      );
      if (sharedRecord && Array.isArray(sharedRecord.entries)) {
        const restoreBuildInfo = (fingerprint) => restoreFileFromCas({
          casRoot,
          namespace: 'typecheck-tsbuildinfo',
          key: `${target.label}-${fingerprint}`,
          destFile: meta.tsBuildInfoFile,
        });
        for (const entry of sharedRecord.entries) {
          const matched = checkCandidateEntry(meta, entry);
          if (matched !== null) {
            if (meta.tsBuildInfoFile) restoreBuildInfo(matched.fingerprint);
            cache.targets[target.label] = matched;
            updatedTargets.set(target.label, matched);
            deletedTargets.delete(target.label);
            onTargetResult?.({ target, skipped: true, code: 0 });
            return { target, skipped: true, code: 0, output: '' };
          }
        }
        // A fresh worktree with edits can still start incremental tsc from the last
        // successful build. Only exact fingerprint matches above can skip tsc.
        const latest = sharedRecord.entries[0];
        if (meta.tsBuildInfoFile && !existsSync(meta.tsBuildInfoFile) && typeof latest?.fingerprint === 'string') {
          restoreBuildInfo(latest.fingerprint);
        }
      }
    }

    const res = await runManagedCommandDetailed(
      {
        cmd: execPath,
        args: [tscBin, '--noEmit', '-p', path.join(repoRoot, target.project)],
        label: `tsc --noEmit ${target.label}`,
      },
      {
        cwd: repoRoot,
        env,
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
      if (res.code === 0) {
        const postMeta = meta ?? resolveTargetMetadata(repoRoot, target, ts);
        if (postMeta !== null) {
          const buildInfoFiles = postMeta.tsBuildInfoFile
            ? readTsBuildInfoFiles(postMeta.tsBuildInfoFile)
            : [];
          const nextTracked = new Set([
            ...buildInfoFiles,
            ...postMeta.rootFiles,
            ...postMeta.extendsChain,
            ...globalManifests,
          ]);
          const nextComputed = hasher.computeFingerprint({
            tsVersion: ts.version,
            rootFiles: postMeta.rootFiles,
            trackedFiles: nextTracked,
          });
          if (nextComputed !== null) {
            cache.targets[target.label] = nextComputed;
            updatedTargets.set(target.label, nextComputed);
            deletedTargets.delete(target.label);
            if (casRoot) {
              const prevRecord = /** @type {{ entries?: Array<{ fingerprint: string, files: string[] }> } | null} */ (
                readCasJson({ casRoot, namespace: 'typecheck-target', key: target.label })
              );
              const prevEntries = Array.isArray(prevRecord?.entries) ? prevRecord.entries : [];
              const merged = [
                nextComputed,
                ...prevEntries.filter((e) => e && e.fingerprint !== nextComputed.fingerprint),
              ].slice(0, MAX_SHARED_TYPECHECK_ENTRIES);
              writeCasJson({
                casRoot,
                namespace: 'typecheck-target',
                key: target.label,
                value: { version: CACHE_VERSION, entries: merged },
                maxEntries: 32,
              });
              if (postMeta.tsBuildInfoFile && isExistingFile(postMeta.tsBuildInfoFile)) {
                saveFileToCas({
                  casRoot,
                  namespace: 'typecheck-tsbuildinfo',
                  key: `${target.label}-${nextComputed.fingerprint}`,
                  srcFile: postMeta.tsBuildInfoFile,
                  maxEntries: 48,
                });
              }
            }
          }
        }
      } else if (target.label in cache.targets) {
        delete cache.targets[target.label];
        updatedTargets.delete(target.label);
        deletedTargets.add(target.label);
      }
    }

    onTargetResult?.({ target, skipped: false, code: res.code });
    return { target, skipped: false, ...res };
  };

  try {
    // Schedule targets through a bounded pool (`maxConcurrent`, default 4) so large tsc programs
    // never spike to 8 concurrent processes / >7 GiB RAM.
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
