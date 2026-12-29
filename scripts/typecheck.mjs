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
 * graph, resolution candidates, and workspace manifests / lockfile) is unchanged, and terminates all
 * owned child process trees cleanly on SIGINT/SIGTERM or external AbortSignal.
 */
import { createHash, hash } from 'node:crypto';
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
import { collectFilesSorted, readFingerprintBytes } from './lib/fs-hash.mjs';
import { runManagedCommandDetailed } from './lib/spawn-checked.mjs';
import {
  readCasJson,
  resolveSharedCasRoot,
  restoreFileFromCas,
  saveFileToCas,
  writeCasJson,
} from './lib/shared-cas.mjs';
import { withFlight } from './lib/singleflight.mjs';
import { withWorkBudget } from './lib/worktree-concurrency.mjs';

const defaultRepoRoot = path.resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);
// Resolve the native CLI separately so tooling that imports the TypeScript JS API keeps it.
const nativeRequire = createRequire(require.resolve('@helmx/typecheck/package.json'));
const nativePackage = nativeRequire.resolve('typescript-native/package.json');
const nativeTsc = nativeRequire('typescript-native/package.json');
export const nativeTscBin = path.resolve(path.dirname(nativePackage), nativeTsc.bin.tsc);
export const nativeTscVersion = nativeTsc.version;

const CACHE_VERSION = 3;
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

function readTsBuildInfoFiles(meta, expectedVersion) {
  try {
    const bytes = readFileSync(meta.tsBuildInfoFile);
    const { version, fileNames, fileInfos, packageJsons = [], missingPackageJsons = [], errors } = JSON.parse(bytes.toString('utf8'));
    if (errors || typeof version !== 'string' || !version || (expectedVersion && version !== expectedVersion)) return null;
    if (![fileNames, packageJsons, missingPackageJsons].every((names) =>
      Array.isArray(names) && names.every((name) => typeof name === 'string' && name.length > 0))) return null;
    if (!Array.isArray(fileInfos) || !fileNames.length || fileNames.length !== fileInfos.length) return null;
    if (!fileInfos.every((info) => typeof info === 'string' || typeof info?.version === 'string')) return null;
    const baseDir = path.dirname(meta.tsBuildInfoFile);
    const resolve = (name) => path.resolve(baseDir, name);
    // Native TypeScript embeds the standard library in the versioned compiler.
    const sources = new Set(fileNames.filter((name) => !/^lib(?:\.[\w.]+)?\.d\.ts$/.test(name)).map(resolve));
    if (!meta.rootFiles.every((file) => sources.has(file))) return null;
    return {
      buildInfoHash: hash('sha256', bytes),
      files: [...sources, ...packageJsons.map(resolve)],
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
        digestMemo.set(absPath, hash('sha256', readFingerprintBytes(absPath)));
      } catch {
        digestMemo.set(absPath, null);
      }
    }
    return digestMemo.get(absPath) ?? null;
  };

  // A higher-priority lookup (e.g. a paths substitution) may be outside the old
  // graph. Scan workspace names once, and only list dependency/output dirs in use.
  const ignoredDirNames = new Set(['.git', '.helmx', 'node_modules', 'dist', 'dist-cli', 'dist-node', 'dist-client']);
  const extensions = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
  const workspace = hash('sha256', JSON.stringify(collectFilesSorted(repoRoot, { ignoredDirNames, extensions })));
  const directoryMemo = new Map();
  const candidateNames = (dir) => {
    if (!directoryMemo.has(dir)) {
      const names = readdirSync(path.resolve(repoRoot, dir)).filter((name) => /\.(?:[cm]?[jt]s|[jt]sx|json)$/i.test(name));
      directoryMemo.set(dir, JSON.stringify(names.sort()));
    }
    return directoryMemo.get(dir);
  };

  const computeFingerprint = ({ rootFiles, trackedFiles, missing, buildInfoHash }) => {
    const keys = (paths) => [...new Set(Array.from(paths, (f) => normalizePathKey(repoRoot, f)))].sort();
    const files = keys(trackedFiles);
    const absent = keys(missing);
    const resolution = createHash('sha256');
    resolution.update(JSON.stringify([compilerId, workspace, keys(rootFiles), files, absent]));
    for (const key of absent) {
      if (existsSync(path.resolve(repoRoot, key))) return null;
    }
    const dirs = new Set();
    const contents = createHash('sha256');
    for (const key of files) {
      const digest = digestFile(path.resolve(repoRoot, key));
      if (digest === null) return null;
      if (/\.[cm]?[jt]sx?$/i.test(key)) {
        const dir = path.posix.dirname(key);
        if (path.isAbsolute(key) || dir.split('/').some((part) => ignoredDirNames.has(part))) {
          dirs.add(dir);
          dirs.add(path.posix.dirname(dir));
        }
      } else {
        resolution.update(digest);
      }
      contents.update(digest);
    }
    for (const dir of dirs) resolution.update(candidateNames(dir));
    const resolutionHash = resolution.digest('hex');
    const fingerprint = contents.update(resolutionHash).digest('hex');
    return { fingerprint, resolutionHash, buildInfoHash, files, missing: absent };
  };

  return { computeFingerprint, digestFile };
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

function resolveTargetMetadata(repoRoot, target, ts, compiler) {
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
    // TypeScript uses forward slashes even on Windows. Match the paths resolved from build info.
    rootFiles: parsed.fileNames.map((file) => path.normalize(file)),
    tsBuildInfoFile: path.join(path.dirname(parsed.options.tsBuildInfoFile), compiler, path.basename(parsed.options.tsBuildInfoFile)),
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

  const hasher = createFingerprintHasher(repoRoot, compilerId);
  const baseConcurrency =
    typeof options.concurrency === 'number' && Number.isInteger(options.concurrency) && options.concurrency > 0
      ? options.concurrency
      : DEFAULT_TYPECHECK_CONCURRENCY;
  const maxConcurrent = Math.min(baseConcurrency, targets.length);

  // Each native process otherwise competes for all host cores with the other projects and build.
  const compilerEnv = { ...env, GOMAXPROCS: env.GOMAXPROCS ?? '4' };
  const globalManifests = collectGlobalManifests(repoRoot);
  const cache = loadFingerprintCache(cachePath);
  /** @type {Map<string, { fingerprint: string, resolutionHash: string, buildInfoHash: string, files: string[], missing: string[] }>} */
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

  const computeEntry = (meta, graph, snapshot) => snapshot.computeFingerprint({
    rootFiles: meta.rootFiles,
    trackedFiles: [...graph.files, ...meta.rootFiles, ...meta.configs, ...globalManifests],
    missing: graph.missing,
    buildInfoHash: graph.buildInfoHash,
  });

  /** @param {import('./typecheck.d.mts').TypecheckTarget} target */
  const runOneTarget = async (target) => {
    const meta = resolveTargetMetadata(repoRoot, target, ts, compiler);
    let snapshot = hasher;
    const sharedKey = `${compilerId}-${target.label}`;
    // A config the JS parser cannot read must still keep the native compiler
    // away from the workspace tsc's incremental state.
    const infoFile = meta?.tsBuildInfoFile
      ?? path.join(path.dirname(cachePath), compiler, `${hash('sha256', target.project)}.tsbuildinfo`);
    const cachedEntry = cache.targets[target.label];
    const sharedEntries = () => {
      const record = readCasJson({ casRoot, namespace: 'typecheck-target', key: sharedKey });
      return record && typeof record === 'object' && 'entries' in record && Array.isArray(record.entries) ? record.entries : [];
    };

    // Only content edits with unchanged resolution inputs can reuse incremental state.
    let seedHash = null;
    const reuse = (entry) => {
      if (typeof entry?.buildInfoHash !== 'string' || !Array.isArray(entry.files) || !Array.isArray(entry.missing)) return false;
      if (![...entry.files, ...entry.missing].every(file => typeof file === 'string')) return false;
      const current = computeEntry(meta, entry, snapshot);
      if (!current || current.resolutionHash !== entry.resolutionHash) return false;
      const hit = current.fingerprint === entry.fingerprint;
      if (!hit && seedHash) return false;
      const local = entry === cachedEntry;
      const digest = local ? hasher.digestFile(infoFile) : restoreFileFromCas({
        casRoot, namespace: 'typecheck-tsbuildinfo', key: entry.buildInfoHash, destFile: infoFile,
      })?.sha256;
      if (!digest) return false;
      seedHash = digest === entry.buildInfoHash ? digest : null;
      if (!seedHash || !hit) return false;
      if (!local) updatedTargets.set(target.label, current);
      return true;
    };
    const skipped = () => {
      onTargetResult?.({ target, skipped: true, code: 0 });
      return { target, skipped: true, code: 0, output: '' };
    };
    if (!force && meta && reuse(cachedEntry)) return skipped();
    const run = async () => {
      if (meta && casRoot && !force) {
        snapshot = createFingerprintHasher(repoRoot, compilerId);
        if (rootKey(snapshot) !== key) throw new Error(`Typecheck inputs changed while waiting for ${target.label}`);
        if (sharedEntries().some(reuse)) return skipped();
      }
      return withWorkBudget({ repoRoot, env, signal: controller.signal }, () =>
        compileTarget({ target, meta, infoFile, seedHash, sharedKey, sharedEntries, snapshot }));
    };
    // A cold checkout only knows the project roots. Check the entire resolved graph under the lease.
    const rootKey = (inputs) => {
      const roots = createHash('sha256');
      for (const file of [...meta.configs, ...meta.rootFiles]) {
        roots.update(normalizePathKey(repoRoot, file)).update('\0').update(inputs.digestFile(file) ?? 'missing');
      }
      return `typecheck:${sharedKey}:${roots.digest('hex')}`;
    };
    const key = meta && rootKey(hasher);
    if (!casRoot || !meta || force || env.CI === 'true' || env.CI === '1') return run();
    return withFlight({ casRoot, key, signal: controller.signal }, run);
  };

  const compileTarget = async ({ target, meta, infoFile, seedHash, sharedKey, sharedEntries, snapshot }) => {
    if (!seedHash) rmSync(infoFile, { force: true });

    const res = await runManagedCommandDetailed(
      {
        cmd: execPath,
        args: [tscBin, ...compilerArgs, '--tsBuildInfoFile', infoFile, '--noEmit', '-p', path.join(repoRoot, target.project)],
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
      const graph = res.code === 0 && meta ? readTsBuildInfoFiles(meta, options.tscBin ? null : nativeTsc.version) : null;
      // A successful exit alone cannot attest an unchanged seed to new inputs.
      const next = graph && graph.buildInfoHash !== seedHash && computeEntry(meta, graph, snapshot);
      if (next) {
        const fresh = resolveTargetMetadata(repoRoot, target, ts, compiler);
        if (!fresh || computeEntry(fresh, graph, createFingerprintHasher(repoRoot, compilerId))?.fingerprint !== next.fingerprint) {
          throw new Error(`Typecheck inputs changed during ${target.label}. Rerun the check.`);
        }
        updatedTargets.set(target.label, next);
        if (saveFileToCas({
          casRoot,
          namespace: 'typecheck-tsbuildinfo',
          key: next.buildInfoHash,
          srcFile: infoFile,
          maxEntries: 48,
        })) {
          await withFlight({ casRoot, key: `typecheck-index:${sharedKey}`, signal: controller.signal },  () => {
            const entries = [next, ...sharedEntries().filter((e) => e && e.fingerprint !== next.fingerprint)];
            writeCasJson({
              casRoot, namespace: 'typecheck-target', key: sharedKey,
              value: { entries: entries.slice(0, MAX_SHARED_TYPECHECK_ENTRIES) }, maxEntries: 32,
            });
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
        try {
          results[idx] = await runOneTarget(targets[idx]);
        } catch (error) {
          if (!controller.signal.aborted) throw error;
          return;
        }
      }
    });
    const settled = await Promise.allSettled(workers);
    for (const result of settled) if (result.status === 'rejected') throw result.reason;

    if ((updatedTargets.size > 0 || deletedTargets.size > 0) && interruptedCode === null && !externalAborted) {
      saveFingerprintCache(cachePath, updatedTargets, deletedTargets);
    }

    if (interruptedCode !== null) return interruptedCode;
    if (externalAborted) return 143;
    const failed = results.find((r) => r && r.code !== 0);
    return failed ? failed.code : 0;
  } finally {
    if (handleSignals) {
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
    }
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

if (import.meta.main) {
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
