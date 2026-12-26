/**
 * Workspace package graph and the conservative "changed file -> affected test packages"
 * mapping.
 *
 * Principle: better to over-run than to miss. A non-test change inside a package -> that
 * package + the tests of every (transitively) depending package (reverse closure over the
 * @helmx/* workspace edges in each packages/<pkg>/package.json's
 * dependencies/devDependencies); a test-only change -> that package alone (no other
 * package's code changed). Lockfile, root tsconfig, or test infrastructure (run-tests /
 * test-suites) changes affect everything -> all tiers.
 *
 * PACKAGE_TIERS and TEST_SUFFIXES are re-exported from `scripts/lib/test-tiers.mjs`, the
 * single source of truth shared with `scripts/test-suites.mjs`.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { UI_HIG_SOURCES } from '../generate-ui-hig.mjs';
import { PACKAGE_TIERS, TEST_SUFFIXES } from './test-tiers.mjs';

export { PACKAGE_TIERS, TEST_SUFFIXES };

/**
 * Explicitly audited cross-package test edges not declared in `package.json` `dependencies` /
 * `devDependencies` (e.g. integration tests importing `../../cli/src/index.js` or `../../hub/src/app.js`).
 * @type {Readonly<Record<string, readonly string[]>>}
 */
export const EXTRA_PACKAGE_TEST_DEPS = Object.freeze({
  kernel: Object.freeze(['hub-http']),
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

/** Root-level "affects everything" trigger files (exact paths relative to the repo root). */
export const FULL_TIER_TRIGGERS = new Set([
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'tsconfig.base.json',
  'tsconfig.build.json',
  'tsconfig.check.json',
  'tsconfig.dev.json',
  'tsconfig.scripts.json',
  '.oxlintrc.json',
  'vitest.config.ts',
  'scripts/typecheck/package.json',
  'scripts/run-tests.mjs',
  'scripts/test-suites.mjs',
  'scripts/vitest-setup.mjs',
  'scripts/vitest-dom-setup.mjs',
  'packages/plugin-build/src/plugin-ui-hygiene.ts',
]);

/**
 * @typedef {{ name: string, dir: string, workspaceDeps: string[], prodDeps?: string[], devDeps?: string[] }} WorkspacePackage
 */

/** Both change selection and cache invalidation must see the same integration-test dependencies.
 * @param {string} repoRoot
 * @param {Readonly<Record<string, readonly string[]>>} [extraDeps]
 */
export function loadWorkspacePackages(repoRoot, extraDeps = EXTRA_PACKAGE_TEST_DEPS) {
  const packagesDir = path.join(repoRoot, 'packages');
  let entries;
  try {
    entries = readdirSync(packagesDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const pkgs = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    let pkg;
    try {
      pkg = JSON.parse(readFileSync(path.join(packagesDir, e.name, 'package.json'), 'utf8'));
    } catch {
      continue;
    }
    const prodDeps = Object.keys(pkg.dependencies ?? {}).filter((d) => d.startsWith('@helmx/'));
    const prodSet = new Set(prodDeps);
    const testDeps = (extraDeps[e.name] ?? []).map((dir) => `@helmx/${dir}`);
    const devDeps = [...new Set([...Object.keys(pkg.devDependencies ?? {}), ...testDeps])]
      .filter((d) => d.startsWith('@helmx/') && !prodSet.has(d));
    const workspaceDeps = [...prodDeps, ...devDeps];
    pkgs.push({ name: pkg.name ?? e.name, dir: e.name, workspaceDeps, prodDeps, devDeps });
  }
  pkgs.sort((a, b) => a.dir.localeCompare(b.dir));
  return pkgs;
}

/**
 * Reverse closure: transitive over production `dependencies`, plus 1-hop `devDependencies`
 * consumers of any package in that production closure.
 *
 * Why devDependencies do not propagate transitively: a package's runtime surface never
 * re-exports its devDependencies (for example `@helmx/plugins` only keeps `@helmx/ui` in
 * devDependencies for precompiled browser clients/tests, so `@helmx/hub` depending on
 * `@helmx/plugins` is unaffected by `@helmx/ui` changes).
 * @param {string[]} seedDirs
 * @param {WorkspacePackage[]} pkgs
 * @returns {Set<string>} set of package directories
 */
export function reverseClosure(seedDirs, pkgs) {
  const byName = new Map(pkgs.map((p) => [p.name, p.dir]));
  const prodDependents = new Map(pkgs.map((p) => [p.dir, []]));
  const devDependents = new Map(pkgs.map((p) => [p.dir, []]));
  for (const p of pkgs) {
    const prodList = p.prodDeps ?? p.workspaceDeps;
    const devList = p.devDeps ?? [];
    for (const depName of prodList) {
      const depDir = byName.get(depName);
      if (depDir && depDir !== p.dir) prodDependents.get(depDir)?.push(p.dir);
    }
    for (const depName of devList) {
      const depDir = byName.get(depName);
      if (depDir && depDir !== p.dir) devDependents.get(depDir)?.push(p.dir);
    }
  }
  const prodAffected = new Set();
  const queue = [...seedDirs];
  while (queue.length > 0) {
    const cur = queue.pop();
    if (prodAffected.has(cur)) continue;
    prodAffected.add(cur);
    for (const d of prodDependents.get(cur) ?? []) {
      if (!prodAffected.has(d)) queue.push(d);
    }
  }
  const affected = new Set(prodAffected);
  for (const dir of prodAffected) {
    for (const d of devDependents.get(dir) ?? []) {
      affected.add(d);
    }
  }
  return affected;
}

/**
 * Classify a single file.
 * Executable sources under scripts/ (.mjs, lib/ included) are build/test/verification
 * infrastructure themselves: any change triggers all tiers (a change to the fast gate's own
 * implementation must not "pass with no checks"); pure docs (.md etc.) trigger nothing.
 * @param {string} file repo-root-relative path (forward slashes)
 * @returns {{ pkg: string | null, kind: 'test' | 'source' | 'root-trigger' | 'outside' }}
 */
export function classifyChange(file) {
  if (FULL_TIER_TRIGGERS.has(file)) return { pkg: null, kind: 'root-trigger' };
  if (file.startsWith('scripts/') && file.endsWith('.mjs')) {
    return { pkg: null, kind: 'root-trigger' };
  }
  if (UI_HIG_SOURCES.includes(file)) return { pkg: 'kernel', kind: 'source' };
  const m = /^packages\/([^/]+)\/(.*)$/.exec(file);
  if (!m) return { pkg: null, kind: 'outside' };
  const rest = m[2];
  const isTest = rest.startsWith('test/') && TEST_SUFFIXES.some((s) => rest.endsWith(s));
  return { pkg: m[1], kind: isTest ? 'test' : 'source' };
}

/**
 * Compute the affected test packages.
 * @param {string[]} files repo-root-relative changed file list
 * @param {WorkspacePackage[]} pkgs
 * @returns {{ affected: Set<string>, fullTier: boolean, outside: string[], cssOnly: boolean }}
 */
export function computeAffectedPackages(files, pkgs) {
  const allDirs = new Set(pkgs.map((p) => p.dir));
  let fullTier = false;
  const testOnly = new Set();
  const source = new Set();
  const outside = [];
  let hasNonCssSource = false;
  for (const f of files) {
    const c = classifyChange(f);
    if (c.kind === 'root-trigger') {
      fullTier = true;
    } else if (c.kind === 'outside') {
      outside.push(f);
    } else if (c.pkg && allDirs.has(c.pkg)) {
      if (c.kind === 'test') {
        testOnly.add(c.pkg);
      } else {
        source.add(c.pkg);
        if (!f.endsWith('.css')) hasNonCssSource = true;
      }
    } else if (c.pkg) {
      // An unregistered directory under packages/: conservatively folding it into source
      // would get filtered out by allDirs in the closure; escalate straight to all tiers as
      // an unknown package — never silently drop it.
      fullTier = true;
    }
  }
  if (fullTier) return { affected: new Set(allDirs), fullTier: true, outside: outside.sort(), cssOnly: false };
  const affected = reverseClosure([...source], pkgs);
  for (const p of testOnly) affected.add(p);
  // Pure CSS edits (no TS/JS/config/test files changed) never affect TypeScript compilation,
  // while CSS :hover hygiene, Vite web build, and affected tests still run.
  const cssOnly = source.size > 0 && testOnly.size === 0 && !hasNonCssSource;
  return { affected, fullTier: false, outside: outside.sort(), cssOnly };
}

/**
 * Enumerate every test file under a package's test/ directory, subdirectories included (same
 * enumeration scope as test-suites.mjs's recursive coverage invariant): subdirectory suites
 * such as cli/test/launcher belong to that package for change-driven selection even though
 * their tier differs from the package's top-level tests.
 */
export function testFilesOfPackage(repoRoot, pkgDir) {
  const files = [];
  const walk = (dir, prefix) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isFile() && TEST_SUFFIXES.some((s) => e.name.endsWith(s))) {
        files.push(`${prefix}/${e.name}`);
      } else if (e.isDirectory()) {
        walk(path.join(dir, e.name), `${prefix}/${e.name}`);
      }
    }
  };
  walk(path.join(repoRoot, 'packages', pkgDir, 'test'), `packages/${pkgDir}/test`);
  return files.sort();
}

/**
 * Fast-gate command plan (a pure function shared by CLI execution and --list review):
 *   0. any test files -> node scripts/check-test-hygiene.mjs --files <files...> (static
 *      hygiene check, incl. CSS :hover gate, before typecheck);
 *   1. any affected package (unless pure `.css`-only edits) -> pnpm typecheck (builds
 *      protocol/env-io/envfabric/node/plugin-build/kernel/hub-http/plugins/hub first; a type/runtime prerequisite);
 *   2. when test files exist and cli/web/payload are affected -> build @helmx/cli (via pnpm)
 *      and/or @helmx/web (invoking build-web.mjs directly to skip pnpm wrapper overhead while
 *      reusing its SHA-256 fingerprint cache);
 *   3. any test files -> node scripts/test-suites.mjs --files <files...> (reusing the 4-pool
 *      concurrent scheduler, worker budget, cross-platform timeouts, and process-tree cleanup).
 * @param {{ affectedDirs: string[], testFiles: string[], pm: { cmd: string, args: string[] }, execPath: string, repoRoot: string, cssOnly?: boolean }} input
 * @returns {Array<{ cmd: string, args: string[], label: string }>}
 */
export function planCheckCommands({ affectedDirs, testFiles, pm, execPath, repoRoot, cssOnly = false }) {
  const commands = [];
  if (testFiles.length > 0) {
    commands.push({
      cmd: execPath,
      args: [path.join(repoRoot, 'scripts', 'check-test-hygiene.mjs'), '--files', ...testFiles],
      label: `check-hygiene (${testFiles.length} affected test file(s))`,
    });
  }
  if (affectedDirs.length > 0 && !cssOnly) {
    commands.push({
      cmd: pm.cmd,
      args: [...pm.args, 'typecheck'],
      label: 'pnpm typecheck (includes protocol/node/kernel/plugins/hub build)',
    });
  }
  if (testFiles.length > 0) {
    const needsCli = affectedDirs.includes('cli') || affectedDirs.includes('payload');
    const needsWeb = affectedDirs.includes('web') || affectedDirs.includes('payload');
    if (needsCli) {
      commands.push({
        cmd: pm.cmd,
        args: [...pm.args, '--filter', '@helmx/cli', 'run', 'build'],
        label: 'pnpm build (cli)',
      });
    }
    if (needsWeb) {
      commands.push({
        cmd: execPath,
        args: [path.join(repoRoot, 'packages', 'web', 'scripts', 'build-web.mjs')],
        label: 'build-web',
      });
    }
    commands.push({
      cmd: execPath,
      args: [path.join(repoRoot, 'scripts', 'test-suites.mjs'), '--files', ...testFiles],
      label: `test-suites (${testFiles.length} test file(s))`,
    });
  }
  return commands;
}
