/**
 * Deterministic package-level test result CAS (`<git-common-dir>/helmx-cache/cas-v1/test-pkg-pass/`).
 *
 * Each entry combines its test body and reachable local sources. The unit key covers
 * external workspace dependencies, shared inputs and test inventory. Repo guards still
 * cover all package sources, fixtures and test paths, plus bodies for the boundary check.
 * - Bypassed unconditionally on `--force` / `HELMX_CLEAN_DIST=1` / `HELMX_TEST_CAS=0` /
 *   `HELMX_SHARED_CAS=0` / `CI=true|1`. Never writes cache entries on non-zero Vitest exit.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { compareAscii, hashDirectoryInto, hashFileInto } from './fs-hash.mjs';
import { indexTestInputs, testImportCache } from './test-dependencies.mjs';
import { readCasJson, resolveSharedCasRoot, writeCasJson } from './shared-cas.mjs';
import { loadWorkspacePackages, testFilesOfPackage } from './workspace-meta.mjs';

export const TEST_CAS_SCHEMA_VERSION = 3;
export const TEST_CAS_NAMESPACE = 'test-pkg-pass';
export const REPO_GUARDS_UNIT_ID = '__repo-guards';
const MAX_TEST_CAS_ENTRIES = 128;
const MAX_PASSES_PER_FILE = 8;

/**
 * Repo-wide invariants and individual tests that reach beyond their package closure.
 * Keep these separate so an edge like ACP -> Web does not invalidate all plugins.
 */
export const REPO_WIDE_GUARD_FILES = Object.freeze([
  'packages/kernel/test/package-boundaries.test.ts',
  'packages/kernel/test/services.test.ts',
  'packages/plugins/test/acp-timeline.integration.test.ts',
  'packages/cli/test/scripts/build-runner-test-suites.test.ts',
  'packages/cli/test/scripts/check-changed.test.ts',
  'packages/cli/test/scripts/build-runner-build-verify.test.ts',
]);

const IGNORED_TREE_DIRS = new Set(['node_modules', '.git', 'dist', 'dist-cli', 'dist-node', 'dist-client']);

const ROOT_GLOBAL_FILES = [
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  path.join('node_modules', '.modules.yaml'),
  'tsconfig.base.json',
  'tsconfig.build.json',
  'tsconfig.check.json',
  'tsconfig.scripts.json',
  path.join('packages', 'plugin-build', 'src', 'plugin-ui-hygiene.ts'),
  '.oxlintrc.json',
  'vitest.config.ts',
  path.join('.github', 'workflows', 'ci.yml'),
  'CHANGELOG.md',
  'LICENSE',
  'THIRD_PARTY_NOTICES.md',
];

const PACKAGE_BUILD_SCRIPTS = [
  path.join('packages', 'web', 'scripts', 'build-web.mjs'),
  path.join('packages', 'plugins', 'scripts', 'copy-plugin-clients.mjs'),
  path.join('packages', 'cli', 'scripts', 'generate-sdk-types.mjs'),
  path.join('packages', 'payload', 'build.mjs'),
];

/**
 * Compute the transitive forward workspace dependency closure for `pkgDir`
 * (including `dependencies`, `devDependencies`, and audited `EXTRA_PACKAGE_TEST_DEPS`).
 * @param {string} pkgDir
 * @param {import('./workspace-meta.d.mts').WorkspacePackage[]} pkgs
 * @returns {string[]}
 */
export function forwardTestDependencyClosure(pkgDir, pkgs) {
  const byDir = new Map(pkgs.map((p) => [p.dir, p.workspaceDeps]));
  const byName = new Map(pkgs.map((p) => [p.name, p.dir]));
  const visited = new Set([pkgDir]);
  const queue = [pkgDir];

  while (queue.length > 0) {
    const cur = queue.pop();
    if (!cur) continue;
    for (const depName of byDir.get(cur) ?? []) {
      const depDir = byName.get(depName);
      if (depDir && !visited.has(depDir)) {
        visited.add(depDir);
        queue.push(depDir);
      }
    }
  }

  return [...visited].sort(compareAscii);
}

/**
 * Compute the shared global hash covering Node runtime, Vitest mode flags, root configs,
 * build/test runner scripts, workspace package manifests, and repo-managed skills.
 * @param {{ repoRoot: string, pkgs: import('./workspace-meta.d.mts').WorkspacePackage[], useDist: boolean, forceIsolate: boolean }} opts
 * @returns {string}
 */
function computeGlobalTestHash({ repoRoot, pkgs, useDist, forceIsolate }) {
  const hash = createHash('sha256');
  hash.update(`helmx-test-cas:${TEST_CAS_SCHEMA_VERSION}\0`);
  hash.update(`node:${process.version}\0platform:${process.platform}\0arch:${process.arch}\0`);
  hash.update(`useDist:${useDist ? '1' : '0'}\0forceIsolate:${forceIsolate ? '1' : '0'}\0`);

  for (const rel of ROOT_GLOBAL_FILES) {
    hashFileInto(hash, rel.split(path.sep).join('/'), path.join(repoRoot, rel));
  }
  for (const rel of PACKAGE_BUILD_SCRIPTS) {
    hashFileInto(hash, rel.split(path.sep).join('/'), path.join(repoRoot, rel));
  }
  hashDirectoryInto(hash, 'scripts', path.join(repoRoot, 'scripts'), {
    ignoredDirNames: IGNORED_TREE_DIRS,
  });
  hashDirectoryInto(hash, '.helmx/skills', path.join(repoRoot, '.helmx', 'skills'), {
    ignoredDirNames: IGNORED_TREE_DIRS,
  });
  for (const pkg of pkgs) {
    hashFileInto(
      hash,
      `packages/${pkg.dir}/package.json`,
      path.join(repoRoot, 'packages', pkg.dir, 'package.json'),
    );
  }
  return hash.digest('hex');
}

/**
 * Check whether Test CAS reads should be bypassed (returns false only when caching is active).
 * @param {NodeJS.ProcessEnv} env
 * @param {boolean} force
 */
function shouldBypassTestCasRead(env, force) {
  if (force || env.HELMX_CLEAN_DIST === '1') return true;
  if (env.HELMX_TEST_CAS === '0' || env.HELMX_SHARED_CAS === '0') return true;
  if (env.CI === 'true' || env.CI === '1') return true;
  return false;
}

/**
 * Check whether passing results may be persisted into the shared Test CAS.
 * Unlike read bypass, `--force` still refreshes the CAS after a clean passing run.
 * @param {NodeJS.ProcessEnv} env
 * @param {string | null} casRoot
 */
function shouldAllowTestCasWrite(env, casRoot) {
  if (!casRoot) return false;
  if (env.HELMX_TEST_CAS === '0' || env.HELMX_SHARED_CAS === '0') return false;
  if (env.CI === 'true' || env.CI === '1') return false;
  return true;
}

/**
 * Compute per-package and repo-wide-guard content fingerprints, consult the shared CAS, and
 * return the exact subset of test files that must run.
 * @param {{
 *   repoRoot: string,
 *   env?: NodeJS.ProcessEnv,
 *   force?: boolean,
 *   casRoot?: string | null,
 *   useDist?: boolean,
 *   forceIsolate?: boolean,
 *   extraDeps?: Readonly<Record<string, readonly string[]>>,
 *   repoWideGuardFiles?: readonly string[],
 * }} opts
 */
export function planTestCasRun(opts) {
  const startMs = performance.now();
  const repoRoot = path.resolve(opts.repoRoot);
  const env = opts.env ?? process.env;
  const force = opts.force === true;
  const useDist = opts.useDist ?? env.VITEST_USE_DIST !== '0';
  const forceIsolate = opts.forceIsolate ?? env.VITEST_FORCE_ISOLATE === '1';
  const guardFileList = opts.repoWideGuardFiles ?? REPO_WIDE_GUARD_FILES;
  const guardSet = new Set(guardFileList);

  const casRoot = opts.casRoot !== undefined ? opts.casRoot : resolveSharedCasRoot(repoRoot, env);
  const bypassRead = shouldBypassTestCasRead(env, force);
  const allowWrite = shouldAllowTestCasWrite(env, casRoot);

  const pkgs = loadWorkspacePackages(repoRoot, opts.extraDeps);
  const globalHash = computeGlobalTestHash({ repoRoot, pkgs, useDist, forceIsolate });

  const cache = allowWrite ? testImportCache(casRoot, globalHash, bypassRead) : null;
  const inputs = new Map(pkgs.map(({ dir }) => {
    const closure = forwardTestDependencyClosure(dir, pkgs);
    return [dir, { closure, ...indexTestInputs(repoRoot, dir, IGNORED_TREE_DIRS, cache, closure) }];
  }));

  /** @type {Array<import('./test-cas.d.mts').TestCasUnit & { bypassRead?: boolean }>} */
  const units = [];
  /** @type {string[]} */
  const allTestFiles = [];
  /** @type {string[]} */
  const presentGuardFiles = [];
  const testBodies = createHash('sha256');

  for (const pkg of pkgs) {
    const pkgAllTests = testFilesOfPackage(repoRoot, pkg.dir);
    if (pkgAllTests.length === 0) continue;
    allTestFiles.push(...pkgAllTests);

    const pkgTests = [];
    for (const rel of pkgAllTests) {
      if (guardSet.has(rel)) presentGuardFiles.push(rel);
      else pkgTests.push(rel);
    }
    if (pkgTests.length === 0) continue;

    const local = inputs.get(pkg.dir);
    const h = createHash('sha256');
    h.update(`pkg-test-unit:${pkg.dir}\0global:${globalHash}\0`);
    for (const dep of local.closure) {
      h.update(`src:${dep}=${dep === pkg.dir ? local.common : inputs.get(dep).full}\0`);
    }
    if (['web', 'plugin-client', 'ui', 'plugins'].includes(pkg.dir)) {
      h.update(`dom-setup:${inputs.get('web')?.domSetup ?? 'missing'}\0`);
    }
    h.update(`fixtures:${local.fixtures}\0tests:${pkgTests.join('\0')}\0`);
    const entries = Object.fromEntries(pkgTests.map((file) => {
      const bytes = readFileSync(path.join(repoRoot, file));
      const body = createHash('sha256').update(file).update('\0').update(bytes).digest('hex');
      testBodies.update(body);
      const sources = local.testSources(file, bytes, body);
      return [file, createHash('sha256').update(body).update(sources).digest('hex')];
    }));
    units.push({
      entries,
      id: pkg.dir,
      kind: 'package',
      fingerprint: h.digest('hex'),
      files: pkgTests,
      // Network acceptance must exercise the current registry even after waiting for a peer.
      bypassRead: pkg.dir === 'payload' && env.PAYLOAD_NPM_SMOKE === '1',
    });
  }

  cache?.save();
  allTestFiles.sort(compareAscii);
  presentGuardFiles.sort(compareAscii);

  if (presentGuardFiles.length > 0) {
    const h = createHash('sha256');
    h.update(`repo-guards-unit\0global:${globalHash}\0`);
    for (const rel of ['Dockerfile', '.github/workflows/isolation.yml']) hashFileInto(h, rel, path.join(repoRoot, rel));
    for (const [dir, input] of inputs) {
      h.update(`src:${dir}=${input.full}\0fixtures:${input.fixtures}\0`);
    }
    h.update(`all-tests:${allTestFiles.length}\0${allTestFiles.join('\0')}\0`);
    const testDigest = testBodies.digest('hex');
    const entries = Object.fromEntries(presentGuardFiles.map((file) => {
      const digest = createHash('sha256');
      hashFileInto(digest, file, path.join(repoRoot, file));
      // The boundary guard reads sibling test sources as well as production code.
      if (file === 'packages/kernel/test/package-boundaries.test.ts') {
        digest.update(testDigest);
        for (const guard of presentGuardFiles) hashFileInto(digest, guard, path.join(repoRoot, guard));
      }
      return [file, digest.digest('hex')];
    }));
    units.push({
      entries,
      id: REPO_GUARDS_UNIT_ID,
      kind: 'repo-guards',
      fingerprint: h.digest('hex'),
      files: presentGuardFiles,
    });
  }

  const plan = {
    casRoot,
    enabled: !bypassRead && casRoot !== null,
    allowWrite,
    totalFiles: allTestFiles.length,
    units,
    cachedUnits: [],
    missedUnits: [],
    filesToRun: [],
    computeMs: 0,
  };
  plan.filesToRun = pendingTestFiles(plan, allTestFiles);
  const pending = new Set(plan.filesToRun);
  for (const unit of units) {
    (unit.files.some(file => pending.has(file)) ? plan.missedUnits : plan.cachedUnits).push(unit);
  }
  plan.computeMs = Math.round(performance.now() - startMs);
  return plan;
}

/** Recheck only CAS records against the original immutable fingerprints, in caller order.
 * @param {ReturnType<typeof planTestCasRun>} plan @param {string[]} files
 */
export function pendingTestFiles(plan, files) {
  if (!plan.enabled || !plan.casRoot || !files.length) return files.slice();
  const pending = new Set(files);
  for (const unit of plan.units) {
    if (unit.bypassRead || !unit.files.some(file => pending.has(file))) continue;
    const passes = readPass(plan.casRoot, unit);
    for (const file of unit.files) {
      if (passes[file]?.includes(unit.entries[file])) pending.delete(file);
    }
  }
  return files.filter(file => pending.has(file));
}

function readPass(casRoot, unit) {
  const rec = /** @type {{ schemaVersion?: number, pkg?: string, fingerprint?: string, fileCount?: number, entries?: Record<string, string[]> } | null} */ (
    readCasJson({ casRoot, namespace: TEST_CAS_NAMESPACE, key: `${unit.id}-${unit.fingerprint}` })
  );
  if (rec?.schemaVersion !== TEST_CAS_SCHEMA_VERSION || rec.pkg !== unit.id ||
      rec.fingerprint !== unit.fingerprint || rec.fileCount !== unit.files.length || !rec.entries ||
      !Object.values(rec.entries).every(Array.isArray)) return {};
  return rec.entries;
}

/**
 * Persist verified passing CAS entries for every unit executed in this run.
 * Must ONLY be called after Vitest exits with code 0.
 * @param {ReturnType<typeof planTestCasRun>} plan
 * @param {string[]} [executed] Subset actually run by a local change-scoped verification.
 * @returns {number} Number of CAS entries written.
 */
export function recordTestCasPass(plan, executed) {
  if (!plan.allowWrite || !plan.casRoot) return 0;
  const ran = executed && new Set(executed);
  const passedAt = new Date().toISOString();
  let written = 0;
  for (const unit of plan.missedUnits) {
    if (ran && !unit.files.some(file => ran.has(file))) continue;
    const address = { casRoot: plan.casRoot, namespace: TEST_CAS_NAMESPACE, key: `${unit.id}-${unit.fingerprint}` };
    // Reread under the caller's write lock. Different worktrees can pass different
    // snapshots of the same file, even when their shared package key is identical.
    const entries = readPass(plan.casRoot, unit);
    for (const file of unit.files) {
      if (ran && !ran.has(file)) continue;
      const hash = unit.entries[file];
      const prior = entries[file] ?? [];
      entries[file] = [hash, ...prior.filter(key => key !== hash)].slice(0, MAX_PASSES_PER_FILE);
    }
    const ok = writeCasJson({
      ...address,
      value: {
        schemaVersion: TEST_CAS_SCHEMA_VERSION,
        pkg: unit.id,
        fingerprint: unit.fingerprint,
        fileCount: unit.files.length,
        entries,
        passedAt,
      },
      maxEntries: MAX_TEST_CAS_ENTRIES,
    });
    if (ok) written += 1;
  }
  return written;
}
