/**
 * Deterministic package-level test result CAS (`<git-common-dir>/helmx-cache/cas-v1/test-pkg-pass/`).
 *
 * Why content-addressed package test caching:
 * - Even with warm Vitest workers and externalized `dist/`, most suite time is spent running tests.
 * - During daily edits or cross-worktree merges, most packages' full input closure (source, test
 *   files, transitive workspace dependencies, scripts, configs, lockfile, Node version, runner mode)
 *   is byte-for-byte identical to a verified passing run.
 * - A package key covers its production dependency closure, test helpers and file list. Each
 *   independent test entry is hashed separately within that key, so changing one test need not
 *   run its siblings. Repo guards depend on all package sources, helpers and the test file list.
 *   The architecture check also reads test bodies.
 * - Bypassed unconditionally on `--force` / `HELMX_CLEAN_DIST=1` / `HELMX_TEST_CAS=0` /
 *   `HELMX_SHARED_CAS=0` / `CI=true|1`. Never writes cache entries on non-zero Vitest exit.
 */
import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  collectFilesSorted,
  compareAscii,
  hashDirectoryInto,
  hashFileInto,
  isRealDirectory,
} from './fs-hash.mjs';
import { readCasJson, resolveSharedCasRoot, writeCasJson } from './shared-cas.mjs';
import { loadWorkspacePackages, testFilesOfPackage } from './workspace-meta.mjs';

export const TEST_CAS_SCHEMA_VERSION = 2;
export const TEST_CAS_NAMESPACE = 'test-pkg-pass';
export const REPO_GUARDS_UNIT_ID = '__repo-guards';
const MAX_TEST_CAS_ENTRIES = 128;
/** Beyond this file count, invoke `test-suites.mjs all` to avoid long CLI arg lists on Windows. */
const RUN_ALL_FILE_THRESHOLD = 450;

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

/**
 * Explicitly audited cross-package test edges not declared in `package.json` `dependencies` /
 * `devDependencies` (e.g. integration tests importing `../../cli/src/index.js` or `../../hub/src/app.js`).
 * @type {Readonly<Record<string, readonly string[]>>}
 */
export const EXTRA_PACKAGE_TEST_DEPS = Object.freeze({
  hub: Object.freeze(['cli']),
  plugins: Object.freeze(['hub', 'cli']),
  cli: Object.freeze(['kernel', 'plugin-build', 'plugin-client', 'ui']),
  payload: Object.freeze([
    'protocol',
    'env-io',
    'envfabric',
    'platform',
    'node',
    'plugin-build',
    'kernel',
    'hub-http',
    'plugins',
    'hub',
    'cli',
    'web',
    'ui',
    'plugin-client',
  ]),
});

const IGNORED_TREE_DIRS = new Set(['node_modules', '.git', 'dist', 'dist-cli', 'dist-node', 'dist-client']);
const SOURCE_SKIP_TOP_LEVEL_DIRS = new Set(['test']);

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
 * @param {Readonly<Record<string, readonly string[]>>} [extraDeps]
 * @returns {string[]}
 */
export function forwardTestDependencyClosure(pkgDir, pkgs, extraDeps = EXTRA_PACKAGE_TEST_DEPS) {
  const byDir = new Map(pkgs.map((p) => [p.dir, p]));
  const byName = new Map(pkgs.map((p) => [p.name, p.dir]));
  const visited = new Set([pkgDir]);
  const queue = [pkgDir];

  while (queue.length > 0) {
    const cur = queue.pop();
    if (!cur) continue;
    const meta = byDir.get(cur);
    if (meta) {
      for (const depName of meta.workspaceDeps) {
        const depDir = byName.get(depName);
        if (depDir && !visited.has(depDir)) {
          visited.add(depDir);
          queue.push(depDir);
        }
      }
    }
    const extras = extraDeps[cur];
    if (extras) {
      for (const depDir of extras) {
        if (byDir.has(depDir) && !visited.has(depDir)) {
          visited.add(depDir);
          queue.push(depDir);
        }
      }
    }
  }

  return [...visited].sort(compareAscii);
}

/**
 * Hash a directory while excluding specific repo-relative POSIX paths (used to exclude
 * `REPO_WIDE_GUARD_FILES` from their home package's test-dir digest).
 * @param {import('node:crypto').Hash} hash
 * @param {string} label
 * @param {string} dirAbs
 * @param {string} relPrefix
 * @param {ReadonlySet<string>} excludedRepoRelPaths
 */
function hashTestDirExcluding(hash, label, dirAbs, relPrefix, excludedRepoRelPaths) {
  if (!isRealDirectory(dirAbs)) {
    hash.update(`missing-dir:${label}\0`);
    return;
  }
  const files = collectFilesSorted(dirAbs, { ignoredDirNames: IGNORED_TREE_DIRS }).filter(
    (rel) => !excludedRepoRelPaths.has(`${relPrefix}/${rel}`),
  );
  hash.update(`dir:${label}:${files.length}\0`);
  for (const rel of files) {
    hashFileInto(hash, `${label}/${rel}`, path.join(dirAbs, rel));
  }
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
  const extraDeps = opts.extraDeps ?? EXTRA_PACKAGE_TEST_DEPS;
  const guardFileList = opts.repoWideGuardFiles ?? REPO_WIDE_GUARD_FILES;
  const guardSet = new Set(guardFileList);

  const casRoot = opts.casRoot !== undefined ? opts.casRoot : resolveSharedCasRoot(repoRoot, env);
  const bypassRead = shouldBypassTestCasRead(env, force);
  const allowWrite = shouldAllowTestCasWrite(env, casRoot);

  const pkgs = loadWorkspacePackages(repoRoot);
  const globalHash = computeGlobalTestHash({ repoRoot, pkgs, useDist, forceIsolate });

  /** @type {Map<string, string>} */
  const sourceHashByPkg = new Map();
  for (const pkg of pkgs) {
    const h = createHash('sha256');
    hashDirectoryInto(h, `packages/${pkg.dir}`, path.join(repoRoot, 'packages', pkg.dir), {
      ignoredDirNames: IGNORED_TREE_DIRS,
      skipTopLevelDirs: SOURCE_SKIP_TOP_LEVEL_DIRS,
    });
    sourceHashByPkg.set(pkg.dir, h.digest('hex'));
  }

  /** @type {Array<{ id: string, kind: 'package' | 'repo-guards', fingerprint: string, files: string[], entries: Record<string, string> }>} */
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

    const closure = forwardTestDependencyClosure(pkg.dir, pkgs, extraDeps);
    const h = createHash('sha256');
    h.update(`pkg-test-unit:${pkg.dir}\0global:${globalHash}\0`);
    for (const dep of closure) {
      h.update(`src:${dep}=${sourceHashByPkg.get(dep) ?? 'missing'}\0`);
    }
    hashTestDirExcluding(
      h,
      `packages/${pkg.dir}/test`,
      path.join(repoRoot, 'packages', pkg.dir, 'test'),
      `packages/${pkg.dir}/test`,
      new Set(pkgAllTests),
    );
    h.update(`tests:${pkgTests.join('\0')}\0`);
    const entries = Object.fromEntries(pkgTests.map((file) => {
      const digest = createHash('sha256');
      hashFileInto(digest, file, path.join(repoRoot, file));
      const key = digest.digest('hex');
      testBodies.update(key);
      return [file, key];
    }));
    units.push({
      entries,
      id: pkg.dir,
      kind: 'package',
      fingerprint: h.digest('hex'),
      files: pkgTests,
    });
  }

  allTestFiles.sort(compareAscii);
  presentGuardFiles.sort(compareAscii);

  if (presentGuardFiles.length > 0) {
    const h = createHash('sha256');
    h.update(`repo-guards-unit\0global:${globalHash}\0`);
    for (const rel of ['Dockerfile', '.github/workflows/isolation.yml']) hashFileInto(h, rel, path.join(repoRoot, rel));
    const tests = new Set(allTestFiles);
    for (const pkg of pkgs) {
      h.update(`src:${pkg.dir}=${sourceHashByPkg.get(pkg.dir) ?? 'missing'}\0`);
      const rel = `packages/${pkg.dir}/test`;
      hashTestDirExcluding(h, rel, path.join(repoRoot, rel), rel, tests);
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

  /** @type {typeof units} */
  const cachedUnits = [];
  /** @type {typeof units} */
  const missedUnits = [];

  const filesToRun = [];
  for (const unit of units) {
    let pending = unit.files;
    // Network acceptance must exercise the current registry even after a local pass.
    const networkSmoke = unit.id === 'payload' && env.PAYLOAD_NPM_SMOKE === '1';
    if (!bypassRead && !networkSmoke && casRoot) {
      const rec = /** @type {{ schemaVersion?: number, pkg?: string, fingerprint?: string, fileCount?: number, entries?: Record<string, string> } | null} */ (
        readCasJson({
          casRoot,
          namespace: TEST_CAS_NAMESPACE,
          key: `${unit.id}-${unit.fingerprint}`,
        })
      );
      if (
        rec &&
        rec.schemaVersion === TEST_CAS_SCHEMA_VERSION &&
        rec.pkg === unit.id &&
        rec.fingerprint === unit.fingerprint &&
        rec.fileCount === unit.files.length
      ) {
        pending = unit.files.filter((file) => rec.entries?.[file] !== unit.entries[file]);
      }
    }
    if (pending.length === 0) cachedUnits.push(unit);
    else {
      missedUnits.push(unit);
      filesToRun.push(...pending);
    }
  }

  filesToRun.sort(compareAscii);
  const runAll =
    filesToRun.length === allTestFiles.length ||
    (process.platform === 'win32' && filesToRun.length >= RUN_ALL_FILE_THRESHOLD);

  return {
    casRoot,
    enabled: !bypassRead && casRoot !== null,
    allowWrite,
    totalFiles: allTestFiles.length,
    units,
    cachedUnits,
    missedUnits,
    filesToRun,
    runAll,
    computeMs: Math.round(performance.now() - startMs),
  };
}

/**
 * Persist verified passing CAS entries for every unit executed in this run.
 * Must ONLY be called after Vitest exits with code 0.
 * @param {ReturnType<typeof planTestCasRun>} plan
 * @returns {number} Number of CAS entries written.
 */
export function recordTestCasPass(plan) {
  if (!plan.allowWrite || !plan.casRoot) return 0;
  const targets = plan.runAll ? plan.units : plan.missedUnits;
  const passedAt = new Date().toISOString();
  let written = 0;
  for (const unit of targets) {
    const ok = writeCasJson({
      casRoot: plan.casRoot,
      namespace: TEST_CAS_NAMESPACE,
      key: `${unit.id}-${unit.fingerprint}`,
      value: {
        schemaVersion: TEST_CAS_SCHEMA_VERSION,
        pkg: unit.id,
        fingerprint: unit.fingerprint,
        fileCount: unit.files.length,
        entries: unit.entries,
        passedAt,
      },
      maxEntries: MAX_TEST_CAS_ENTRIES,
    });
    if (ok) written += 1;
  }
  return written;
}
