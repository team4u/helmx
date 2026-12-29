#!/usr/bin/env node
/**
 * Unified DAG workspace build orchestrator for helmx.
 *
 * Replaces `pnpm -r build` (whose devDependencies edges serialized kernel -> plugins -> web across
 * 7 waves and spawned 8 independent tsc processes). Uses TypeScript project references (`tsc -b`)
 * concurrently with independent frontend/asset stages, and reuses `pruneDist` in-process.
 *
 * Usage:
 *   node scripts/build.mjs                  # Full workspace build (backend + web + plugin clients + sdk-types + payload)
 *   node scripts/build.mjs --skip-payload   # Everything except packages/payload (for CI/test/Docker)
 *   node scripts/build.mjs --for-typecheck  # 10 backend runtime packages (excluding cli) + plugin clients
 *   node scripts/build.mjs --unit-deps      # Minimal unit-tier build (platform, plugin-build, hub-http and their dependencies)
 *   node scripts/build.mjs --force | -f     # Clean wipe & rebuild (or HELMX_CLEAN_DIST=1)
 *
 * Exit codes: 0 success; non-zero child exit code on failure; 2 on CLI usage errors.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { nativeTscBin, nativeTscVersion } from './typecheck.mjs';
import { generateUiHig } from './generate-ui-hig.mjs';
import { collectFilesSorted, hashDirectoryInto, hashFileInto, isRegularFile } from './lib/fs-hash.mjs';
import { pruneDist, resolveTsBuildInfoFile } from './lib/prune-dist.mjs';
import { readCasJson, resolveSharedCasRoot, restoreDirectoryFromCas, saveDirectoryToCas, writeCasJson } from './lib/shared-cas.mjs';
import { acquireFlight, tryAcquireFlight } from './lib/singleflight.mjs';
import { withWorkBudget } from './lib/worktree-concurrency.mjs';
import { runManagedCommandDetailed } from './lib/spawn-checked.mjs';
import { pruneStalePluginDistDirs } from '../packages/plugins/scripts/clean-dist.mjs';

const defaultRepoRoot = path.resolve(import.meta.dirname, '..');
const BACKEND_CACHE_ENTRIES = 6;

const ALL_BACKEND_PACKAGES = ['protocol', 'env-io', 'envfabric', 'platform', 'node', 'plugin-build', 'kernel', 'hub-http', 'plugins', 'hub', 'cli'];
const TYPECHECK_BACKEND_PACKAGES = ALL_BACKEND_PACKAGES.filter(pkg => pkg !== 'cli');
const UNIT_DEPS_PACKAGES = ['protocol', 'env-io', 'envfabric', 'platform', 'plugin-build', 'kernel', 'hub-http'];
const BUILD_MODES = new Set(['full', 'skip-payload', 'for-typecheck', 'unit-deps']);
const BACKEND_TSC_CAS_SCHEMA = 3;
const pluginOutputs = { skipDir: dir => /^[^/]+\/(?:client|dist-client)$/.test(dir) };
const require = createRequire(import.meta.url);

// Project references are the compile graph. Workspace devDependencies also include tests and cycles.
function backendPackages(repoRoot, plan, casRoot) {
  const shared = createHash('sha256').update(`backend-tsc:${BACKEND_TSC_CAS_SCHEMA}\0ts:${nativeTscVersion}\0`);
  for (const file of ['tsconfig.base.json', 'tsconfig.build.json', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'node_modules/.modules.yaml']) {
    hashFileInto(shared, file, path.join(repoRoot, file));
  }
  const compiler = plan.tscCommand?.args[0];
  if (compiler && compiler !== nativeTscBin) hashFileInto(shared, 'compiler', path.resolve(repoRoot, compiler));
  const packages = new Map();
  const visiting = new Set();
  const visit = (pkg) => {
    if (packages.has(pkg)) return packages.get(pkg);
    if (visiting.has(pkg)) throw new Error(`Circular backend project reference: ${pkg}`);
    visiting.add(pkg);
    const root = path.join(repoRoot, 'packages', pkg);
    const config = path.join(root, 'tsconfig.json');
    const hash = shared.copy().update(`pkg:${pkg}\0`);
    hashFileInto(hash, 'package.json', path.join(root, 'package.json'));
    hashFileInto(hash, 'tsconfig.json', config);
    const collectOptions = pkg === 'plugins' ? pluginOutputs : {};
    hashDirectoryInto(hash, 'src', path.join(root, 'src'), pkg === 'plugins'
      ? { skipDir: dir => /^[^/]+\/client$/.test(dir) } : {});
    const references = isRegularFile(config) ? JSON.parse(readFileSync(config, 'utf8')).references : [];
    for (const ref of references ?? []) {
      const target = path.resolve(root, ref.path);
      const dir = path.basename(target) === 'tsconfig.json' ? path.dirname(target) : target;
      if (path.dirname(dir) !== path.dirname(root)) throw new Error(`Unexpected backend reference in ${pkg}: ${ref.path}`);
      const dep = path.basename(dir);
      hash.update(visit(dep).key);
    }
    const key = hash.digest('hex');
    const entry = {
      pkg, key, config, collectOptions, dist: path.join(root, 'dist'), info: resolveTsBuildInfoFile(root),
      shared: { casRoot, namespace: `tsc-backend-${pkg}`, key },
      local: { casRoot: path.join(repoRoot, 'node_modules', '.cache', 'tsc'), namespace: 'backend', key: pkg },
    };
    visiting.delete(pkg);
    packages.set(pkg, entry);
    return entry;
  };
  for (const pkg of plan.cleanPackages) visit(pkg);
  return [...packages.values()];
}

/** @param {string} repoRoot @param {{ cleanPackages: string[] }} plan */
export function computeBackendTscFingerprint(repoRoot, plan) {
  const hash = createHash('sha256');
  for (const { key } of backendPackages(repoRoot, plan, null)) hash.update(key);
  return hash.digest('hex');
}

// One digest binds the entire emission (including the file list) to the exact incremental graph.
// A surviving .tsbuildinfo alone makes tsc skip even missing or externally modified JS files.
function outputDigest(entry, info) {
  const hash = createHash('sha256').update(entry.key).update(info);
  // The SDK generator replaces this placeholder and deletes its source map. It
  // validates the generated bytes itself every time the CLI is built.
  for (const file of collectFilesSorted(entry.dist, entry.collectOptions)) {
    if (entry.pkg === 'cli' && (file === 'sdk-types-snapshot.js' || file === 'sdk-types-snapshot.js.map')) continue;
    hashFileInto(hash, file, path.join(entry.dist, file));
  }
  return hash.digest('hex');
}

function localHit(entry) {
  if (!entry.info || !isRegularFile(entry.info)) return false;
  const stamp = readCasJson(entry.local);
  return stamp && typeof stamp === 'object' && 'key' in stamp && stamp.key === entry.key &&
    'digest' in stamp && stamp.digest === outputDigest(entry, readFileSync(entry.info));
}

function clearEmission(entry) {
  if (entry.info) rmSync(entry.info, { force: true });
  if (entry.pkg !== 'plugins') return rmSync(entry.dist, { recursive: true, force: true });
  // Plugin clients have their own build and cache lifecycle.
  for (const rel of collectFilesSorted(entry.dist, entry.collectOptions)) rmSync(path.join(entry.dist, rel));
}

function restorePackage(entry) {
  if (!entry.info) return false;
  const hit = restoreDirectoryFromCas({ ...entry.shared, destDir: entry.dist, replace: entry.pkg !== 'plugins' });
  if (!hit) return false;
  const { info, digest } = hit.extra;
  if (typeof info !== 'string' || !info || !hit.files.length || outputDigest(entry, info) !== digest) return false;
  mkdirSync(path.dirname(entry.info), { recursive: true });
  writeFileSync(entry.info, info);
  writeCasJson({ ...entry.local, value: { key: entry.key, digest }, maxEntries: ALL_BACKEND_PACKAGES.length });
  return true;
}

function savePackage(entry) {
  if (!entry.info || !isRegularFile(entry.info)) return;
  const info = readFileSync(entry.info, 'utf8');
  let graph;
  try { graph = JSON.parse(info); } catch { return; }
  if (graph?.version !== nativeTscVersion || !graph.fileNames?.length || graph.errors) return;
  // Ask TypeScript for the expected output set only on publication. A partial emit must never
  // become an authoritative snapshot, even if the compiler returned success.
  const ts = require('typescript');
  const parsed = ts.getParsedCommandLineOfConfigFile(entry.config, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic() {} });
  if (!parsed || parsed.errors.length) return;
  const expected = parsed.fileNames.flatMap(file => ts.getOutputFileNames(parsed, file, !ts.sys.useCaseSensitiveFileNames));
  const files = new Set(collectFilesSorted(entry.dist, entry.collectOptions).map(file => path.join(entry.dist, file)));
  if (!expected.length || expected.length !== files.size || !expected.every(file => files.has(path.normalize(file)))) return;
  const digest = outputDigest(entry, info);
  writeCasJson({ ...entry.local, value: { key: entry.key, digest }, maxEntries: ALL_BACKEND_PACKAGES.length });
  // Shared CAS keeps existing entries immutable. Replace a corrupt entry (or a forced rebuild)
  // under its writer lease, keeping the graph and dist in the same atomic publication.
  const { casRoot, namespace, key } = entry.shared;
  rmSync(path.join(casRoot, namespace, key), { recursive: true, force: true });
  saveDirectoryToCas({
    ...entry.shared, srcDir: entry.dist, collectOptions: entry.collectOptions,
    extra: { info, digest }, maxEntries: BACKEND_CACHE_ENTRIES,
  });
}

async function withPackageFlights(entries, force, signal, run) {
  const misses = batch => force ? batch : batch.filter(entry => !restorePackage(entry));
  // Uncontended readers can restore in parallel, including peers waking up after publication.
  for (;;) {
    entries = misses(entries);
    if (!entries.length) return run(entries);
    const acquired = [];
    let blocked;
    try {
      for (const { shared } of entries.toSorted((a, b) => a.key.localeCompare(b.key))) {
        const flight = { casRoot: shared.casRoot, key: `tsc-backend:${shared.key}`, signal };
        const release = tryAcquireFlight(flight);
        if (!release) { blocked = flight; break; }
        acquired.push(release);
      }
      // Another writer could have published between lookup and lease acquisition.
      if (!blocked) {
        for (const entry of entries) clearEmission(entry);
        return await run(misses(entries));
      }
    } finally {
      for (const release of acquired) release();
    }
    // Never wait holding a subset of an overlapping batch.
    const release = await acquireFlight(blocked);
    release();
  }
}

async function compileBackend(repoRoot, plan, { env, quiet, signal }, compile) {
  const casRoot = env.CI === 'true' || env.CI === '1' ? null : resolveSharedCasRoot(repoRoot, env);
  if (!casRoot || !plan.cleanPackages.length) return compile();
  const force = plan.force || env.HELMX_CLEAN_DIST === '1';
  const packages = backendPackages(repoRoot, plan, casRoot);
  const pending = packages.filter(entry => force || !localHit(entry));
  if (!pending.length) return 0;
  return withPackageFlights(pending, force, signal, async missing => {
    // A failed copy may have materialized only part of dist. Dispose of both halves before tsc.
    for (const entry of missing) clearEmission(entry);
    if (!quiet && missing.length < pending.length) {
      console.log(`[build] restored ${pending.length - missing.length} backend package(s) from shared cache${missing.length ? '' : ', skipping tsc -b'}`);
    }
    const code = missing.length ? await compile() : 0;
    if (code || signal.aborted) return code;
    const current = backendPackages(repoRoot, plan, casRoot);
    if (packages.some((entry, i) => entry.key !== current[i].key)) {
      throw new Error('Backend build inputs changed while waiting or compiling. Run the build again.');
    }
    for (const entry of missing) savePackage(entry);
    return 0;
  });
}

export function buildUsageText() {
  return `Usage: node scripts/build.mjs [--skip-payload | --for-typecheck | --unit-deps] [--force|-f] [--quiet|-q]
  --skip-payload   Build all runtime packages, web, plugin clients, and CLI SDK types (skip payload packaging)
  --for-typecheck  Build 10 backend runtime packages (hub + node closures, excluding cli) and plugin clients
  --unit-deps      Build unit-tier dependency closure (platform, plugin-build, hub-http and their dependencies)
  --force, -f      Force full wipe and rebuild (equivalent to HELMX_CLEAN_DIST=1)
  --quiet, -q      Suppress non-error build summary output`;
}

export class BuildArgError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BuildArgError';
  }
}

/**
 * Parse CLI arguments for `scripts/build.mjs`.
 * @param {string[]} argv
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ mode: 'full' | 'skip-payload' | 'for-typecheck' | 'unit-deps', force: boolean, quiet: boolean }}
 */
export function parseBuildArgs(argv = [], env = process.env) {
  let mode = null;
  let force = env.HELMX_CLEAN_DIST === '1';
  let quiet = false;

  const setMode = (nextMode, flag) => {
    if (mode !== null && mode !== nextMode) {
      throw new BuildArgError(`Conflicting build mode flags: --${mode} and ${flag} cannot be combined`);
    }
    mode = nextMode;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--' && i === 0) continue;
    if (arg === '--skip-payload') setMode('skip-payload', arg);
    else if (arg === '--for-typecheck') setMode('for-typecheck', arg);
    else if (arg === '--unit-deps') setMode('unit-deps', arg);
    else if (arg === '--force' || arg === '-f') force = true;
    else if (arg === '--quiet' || arg === '-q') quiet = true;
    else throw new BuildArgError(`Unknown argument: ${arg}`);
  }

  return { mode: mode ?? 'full', force, quiet };
}

/**
 * Pure DAG stage planner for workspace builds (shared by execution and unit tests).
 * @param {{ repoRoot?: string, execPath?: string, tscBin?: string, mode?: 'full' | 'skip-payload' | 'for-typecheck' | 'unit-deps', force?: boolean, quiet?: boolean }} [options]
 */
export function planBuildStages(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? defaultRepoRoot);
  const execPath = options.execPath ?? process.execPath;
  const tscBin = options.tscBin ?? nativeTscBin;
  const mode = options.mode ?? 'full';
  const force = options.force === true;
  const quiet = options.quiet === true;

  if (!BUILD_MODES.has(mode)) {
    throw new BuildArgError(`Unsupported build mode: ${mode}`);
  }

  const unit = mode === 'unit-deps';
  const check = mode === 'for-typecheck';
  const forceArgs = force ? ['--force'] : [];
  const buildArgs = quiet ? [...forceArgs, '--quiet'] : forceArgs;
  const script = (label, file, args = []) => ({ cmd: execPath, args: [path.join(repoRoot, file), ...args], label });
  const targets = unit ? ['packages/platform', 'packages/plugin-build', 'packages/hub-http']
    : check ? ['packages/hub', 'packages/node'] : ['tsconfig.build.json'];
  const postTscCommands = [script('copy-core-skill-assets', 'scripts/copy-core-skill-assets.mjs')];
  if (!unit) postTscCommands.push(script('copy-plugin-clients', 'packages/plugins/scripts/copy-plugin-clients.mjs', buildArgs));
  // The source CLI can emit declarations on demand. Only packaged runs require an embedded snapshot.
  if (!check && !unit) postTscCommands.push(script('generate-sdk-types', 'packages/cli/scripts/generate-sdk-types.mjs', forceArgs));
  return {
    mode, force,
    cleanPackages: [...(unit ? UNIT_DEPS_PACKAGES : check ? TYPECHECK_BACKEND_PACKAGES : ALL_BACKEND_PACKAGES)],
    tscCommand: { cmd: execPath, args: [tscBin, '-b', ...targets, ...forceArgs], label: `tsc -b ${targets.join(' ')}` },
    webCommand: unit || check ? null : script('build-web', 'packages/web/scripts/build-web.mjs', buildArgs),
    postTscCommands,
    payloadCommand: mode === 'full' ? script('build-payload', 'packages/payload/build.mjs', forceArgs) : null,
  };
}

/**
 * Pre-clean stale dist outputs and honor HELMX_CLEAN_DIST / --force before tsc -b inspects tsbuildinfo.
 * Shared by `runBuild` and `scripts/verify.mjs`.
 * @param {string} repoRoot
 * @param {{ cleanPackages: string[], force: boolean }} plan
 * @param {NodeJS.ProcessEnv} [env]
 */
export function prepareBuildDist(repoRoot, plan, env = process.env) {
  // The generated module is hashed with kernel/src and must exist before dist pruning or a CAS lookup.
  if (plan.cleanPackages.includes('kernel')) generateUiHig(repoRoot);
  for (const pkg of plan.cleanPackages) {
    const pkgRoot = path.join(repoRoot, 'packages', pkg);
    const preserveClients = pkg === 'plugins';
    if (preserveClients && !plan.force) {
      pruneStalePluginDistDirs(pkgRoot);
    }
    pruneDist({
      pkgRoot,
      preserveClients,
      force: plan.force,
      env,
    });
  }
}

/**
 * Build and verify share the same dependency edges. Tests own the machine only after all
 * build and check processes drain. A dependent step cannot start once a sibling has failed.
 * @param {import('./build.d.mts').BuildPlan} plan
 * @param {import('./build.d.mts').RunBuildOptions} options
 * @param {import('./build.d.mts').BuildChecks} [checks]
 */
export async function runBuildPlan(plan, options, checks) {
  const repoRoot = path.resolve(options.repoRoot ?? defaultRepoRoot);
  const { env = process.env, quiet = false } = options;
  const prefix = checks ? 'verify' : 'build';
  const timings = checks?.timings ?? {};
  const controller = new AbortController();
  const { signal } = controller;
  let interrupted = 0;
  const onSignal = (sig) => {
    if (interrupted) return;
    interrupted = sig === 'SIGINT' ? 130 : 143;
    console.error(`[${prefix}] received ${sig}, terminating active ${checks ? 'verification' : 'build'} processes...`);
    controller.abort(interrupted);
  };
  const step = async (key, run) => {
    if (signal.aborted) return;
    const start = Date.now();
    try {
      const code = await run();
      if (typeof code === 'number' && code !== 0) controller.abort(code);
    } catch (error) {
      // An exception (including a cache I/O error) must also drain parallel children.
      controller.abort(error instanceof Error ? error : new Error(String(error)));
    } finally {
      timings[key] = Date.now() - start;
    }
  };
  const command = async (cmd) => {
    const res = await runManagedCommandDetailed(cmd, { cwd: repoRoot, env, capture: true, signal, handleSignals: false });
    const output = res.output.trim();
    if (output && (!signal.aborted || (!checks && res.code))) {
      if (res.code) console.error(`[${prefix}] ${checks ? '✗ ' : ''}${cmd.label} failed (exit ${res.code}):\n${output}`);
      else if (!quiet) process.stdout.write(res.output.endsWith('\n') ? res.output : `${res.output}\n`);
    }
    return res.code;
  };
  const budgeted = (cmd, weight = 1) => withWorkBudget({ repoRoot, env, signal, weight }, () => command(cmd));
  const compile = () => compileBackend(repoRoot, plan, { env, quiet, signal }, () => budgeted(plan.tscCommand, 2));

  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  let release;
  try {
    // Only this checkout's writer can replace dist while its tests are using it.
    if (plan.cleanPackages.length) {
      release = await acquireFlight({ casRoot: path.join(repoRoot, 'node_modules', '.cache'), key: 'workspace-build', signal });
    }
    prepareBuildDist(repoRoot, plan, env);
    const start = Date.now();
    if (checks?.tests) checks.prepareTests?.();
    const gates = checks ? [
      step('lint', () => budgeted(checks.lint)),
      step('hygiene', () => command(checks.hygiene)),
      step('typecheck-early', () => checks.typecheck(true, signal)),
    ] : [];
    const web = plan.webCommand && step('web', () => command(plan.webCommand));
    const compiled = step('tsc', compile);
    if (checks) gates.push(compiled.then(() => step('typecheck', () => checks.typecheck(false, signal))));
    const generated = compiled.then(() => step('post-tsc', () => Promise.all(
      plan.postTscCommands.map(cmd => step(cmd.label, () => command(cmd))),
    )));
    const payload = Promise.all([web, generated]).then(() => {
      if (plan.payloadCommand) return step('payload', () => command(plan.payloadCommand));
    });
    await Promise.all([...gates, payload]);
    timings.phase1 = Date.now() - start;
    if (checks?.tests) await step('tests', () => checks.tests(signal));
    if (interrupted) return interrupted;
    if (signal.reason instanceof Error) throw signal.reason;
    return signal.reason ?? 0;
  } finally {
    release?.();
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

/** @param {import('./build.d.mts').RunBuildOptions} [options] */
export function runBuild(options = {}) {
  return runBuildPlan(planBuildStages(options), options);
}

if (import.meta.main) {
  let parsed;
  try {
    parsed = parseBuildArgs(process.argv.slice(2), process.env);
  } catch (err) {
    console.error(`[build] ${err instanceof Error ? err.message : String(err)}`);
    console.error(buildUsageText());
    process.exit(2);
  }
  const exitCode = await runBuild(parsed);
  if (exitCode !== 0) process.exit(exitCode);
}
