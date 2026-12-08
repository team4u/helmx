#!/usr/bin/env node
/**
 * Hub npm payload assembly script: produces a standalone package directory dist/ ready for direct
 * `npm pack` / `npm publish`.
 *
 * Output layout (dist/ is the publish package root; the release agent runs npm pack/publish inside dist):
 *   package.json     publish manifest (name defaults to @helmx/hub, overridable via the build env
 *                    HELMX_PAYLOAD_PACKAGE; manifest.name shares the same source). dependencies
 *                    = the root set of the hub/hub-http/kernel/platform/plugins/plugin-build/envfabric/env-io/protocol production
 *                    dependency closure: external dependencies are pinned to the exact versions actually
 *                    installed by pnpm in the repository, @helmx/* packages are materialized as
 *                    file:./<pkg>.tgz (each carrying its own dist/ and package.json). The consumer
 *                    runs `npm install --omit=dev --ignore-scripts` and npm unpacks the archives into
 *                    node_modules verbatim (file: tarballs install byte-for-byte; exercised end-to-end
 *                    by the PAYLOAD_NPM_SMOKE e2e), completing the dependencies (esbuild platform
 *                    packages install automatically per target platform via optionalDependencies).
 *   hub.tgz hub-http.tgz kernel.tgz platform.tgz plugins.tgz plugin-build.tgz envfabric.tgz env-io.tgz protocol.tgz
 *                    the nine @helmx runtime packages as npm archives ONLY — the payload root never
 *                    carries their unpacked directories. Runtime Node resolution, built-in plugin asset
 *                    probing (node_modules/@helmx/plugins/dist/<name>) and the launch entry all operate
 *                    on the consumer-side node_modules layout, so a second unpacked copy would be pure
 *                    duplication (~6 MiB compressed); the unpacked staging directories below are
 *                    transient packing inputs, removed once the archives exist.
 *   cli/{package.json, dist/index.js}  CLI output (package.json kept for locating/auditing; dist/index.js is
 *                                  the same zero-dependency single-file bundle as the dist-cli artifact,
 *                                  so the payload-side `helmx` and the globally installed `helmx` are one CLI;
 *                                  the bundle self-contains the CLI workspace closure, so it stays at the
 *                                  payload root instead of riding an archive)
 *   web/dist/                      Vite output (start.mjs points at it explicitly via HELMX_WEB_DIST_DIR)
 *   start.mjs + manifest.json      zero-dependency launch entry and the version/entry/checksum contract
 *
 * The same build also assembles two sibling publish packages: the stable CLI artifact
 * (see src/assemble-cli.mjs): dist-cli/ is a zero-dependency, single-file bundle of the complete
 * control CLI (packages/cli/dist/index.js incl. the bundled-in launcher update-path closure) that
 * installs globally via one `npm install -g` (bin helmx); and the node daemon artifact
 * (see src/assemble-node.mjs): dist-node/ bundles the node daemon CLI (packages/node/dist/cli.js)
 * with @helmx/node + @helmx/env-io + @helmx/protocol and pure-JS pi-durable/env/node + chord/context
 * subpaths inlined and exactly two external exact-version dependencies (birpc / ws; bin helmx-node →
 * dist/cli.js; the dual-package self-upgrade target). The Hub payload contract above is unchanged by
 * those artifacts except for the cli entry bytes; a missing CLI or node dist input aborts the build.
 *
 * Note: `@helmx/ui` and `@helmx/plugin-client` are browser-only packages already bundled into `web/dist`
 * and virtualized by `@helmx/plugin-build` via `globalThis.__helmx_shared_ui` and
 * `globalThis.__helmx_shared_plugin_client`, so neither package nor its browser UI dependency tree
 * (`react`, `lucide-react`, `@radix-ui/*`, markdown) enters the Hub server payload.
 *
 * Honesty boundary: this script does not bundle node_modules (platform-native binaries make
 * self-containment require per-platform vendoring, see README); the dependency-completion contract is
 * consumer-side npm install, and `start.mjs check` runs the explicit verification.
 */
import { createHash } from 'node:crypto';
import { create as createTar } from 'tar';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanPeerOverrides, resolveDepRealDir } from './src/dep-closure.mjs';
import { assembleCliArtifact, cliPackageName } from './src/assemble-cli.mjs';
import { assembleNodeArtifact, nodePackageName } from './src/assemble-node.mjs';
import {
  resolveSharedCasRoot,
  restoreMultiDirFromCas,
  saveMultiDirToCas,
} from '../../scripts/lib/shared-cas.mjs';

const payloadPkgRoot = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(payloadPkgRoot, '../..');
const stagingDir = path.join(payloadPkgRoot, 'dist');
const cliStagingDir = path.join(payloadPkgRoot, 'dist-cli');
const nodeStagingDir = path.join(payloadPkgRoot, 'dist-node');
const fingerprintCachePath = path.join(repoRoot, 'node_modules', '.cache', 'helmx-payload-build-fingerprint.json');

/** Publish payload package name (overridable via HELMX_PAYLOAD_PACKAGE). */
const payloadPackageName = process.env.HELMX_PAYLOAD_PACKAGE ?? '@helmx/hub';

/**
 * Built-in plugin runtime asset subdirectories copied from packages/plugins/src/<name>/:
 * raw `client/` TSX sources are excluded because every built-in UI plugin ships a mandatory
 * prebuilt `dist-client/` artifact served directly with zero source-compile fallback.
 */
const RUNTIME_ASSET_SUBDIRS = ['skill', 'assets'];

/** Excludes build-only / redundant files from runtime `.tgz` archives (source maps, TS decls, pre-gzipped assets). */
function isExcludedRuntimeDistFile(filePath) {
  return (
    filePath.endsWith('.js.map') ||
    filePath.endsWith('.d.ts') ||
    filePath.endsWith('.d.ts.map') ||
    filePath.endsWith('.gz')
  );
}

const inputs = [
  ['hub dist entry', path.join(repoRoot, 'packages/hub/dist/main.js')],
  ['hub package.json', path.join(repoRoot, 'packages/hub/package.json')],
  ['kernel dist entry', path.join(repoRoot, 'packages/kernel/dist/index.js')],
  ['hub-http dist HTTP handler', path.join(repoRoot, 'packages/hub-http/dist/hub.js')],
  ['kernel package.json', path.join(repoRoot, 'packages/kernel/package.json')],
  ['hub-http dist entry', path.join(repoRoot, 'packages/hub-http/dist/index.js')],
  ['hub-http package.json', path.join(repoRoot, 'packages/hub-http/package.json')],
  ['platform dist entry', path.join(repoRoot, 'packages/platform/dist/index.js')],
  ['platform package.json', path.join(repoRoot, 'packages/platform/package.json')],
  ['plugins dist entry', path.join(repoRoot, 'packages/plugins/dist/index.js')],
  ['plugins package.json', path.join(repoRoot, 'packages/plugins/package.json')],
  ['plugin-build dist entry', path.join(repoRoot, 'packages/plugin-build/dist/index.js')],
  ['plugin-build package.json', path.join(repoRoot, 'packages/plugin-build/package.json')],
  ['envfabric dist entry', path.join(repoRoot, 'packages/envfabric/dist/index.js')],
  ['envfabric package.json', path.join(repoRoot, 'packages/envfabric/package.json')],
  ['env-io dist entry', path.join(repoRoot, 'packages/env-io/dist/index.js')],
  ['env-io package.json', path.join(repoRoot, 'packages/env-io/package.json')],
  ['protocol dist entry', path.join(repoRoot, 'packages/protocol/dist/index.js')],
  ['protocol package.json', path.join(repoRoot, 'packages/protocol/package.json')],
  ['web dist entry', path.join(repoRoot, 'packages/web/dist/index.html')],
  ['cli dist entry', path.join(repoRoot, 'packages/cli/dist/index.js')],
  ['cli package.json', path.join(repoRoot, 'packages/cli/package.json')],
  ['node dist entry', path.join(repoRoot, 'packages/node/dist/cli.js')],
  ['node package.json', path.join(repoRoot, 'packages/node/package.json')],
  ['built-in plugin asset source', path.join(repoRoot, 'packages/plugins/src')],
];

// Entry validation: list every missing item at once and never skip silently (when artifacts are missing,
// run `pnpm build` at the repository root first).
const missing = inputs.filter(([, p]) => !existsSync(p)).map(([label, p]) => `- ${label}: ${p}`);
if (missing.length > 0) {
  console.error(`[payload] build artifacts missing, refusing to assemble (run pnpm build at the repository root first, then retry):\n${missing.join('\n')}`);
  process.exit(1);
}

const sha256Of = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

/** Counts files and total bytes inside a directory (for the assembly summary). */
function walkStats(dir) {
  let files = 0;
  let bytes = 0;
  const visit = (cur) => {
    for (const ent of readdirSync(cur, { withFileTypes: true })) {
      const p = path.join(cur, ent.name);
      if (ent.isDirectory()) visit(p);
      else {
        files += 1;
        bytes += statSync(p).size;
      }
    }
  };
  visit(dir);
  return { files, bytes };
}

function hashFileInto(hash, label, absPath) {
  const bytes = readFileSync(absPath);
  hash.update(`file:${label}:${bytes.byteLength}\0`);
  hash.update(bytes);
  hash.update('\0');
}

function hashDirectoryInto(hash, label, rootDir, filterFn = null) {
  if (!existsSync(rootDir)) {
    hash.update(`missing-dir:${label}\0`);
    return;
  }
  const visit = (cur, prefix) => {
    const entries = readdirSync(cur, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const abs = path.join(cur, ent.name);
      const rel = prefix === '' ? ent.name : `${prefix}/${ent.name}`;
      if (filterFn && !filterFn(abs, rel, ent.isDirectory())) continue;
      if (ent.isDirectory()) visit(abs, rel);
      else if (ent.isFile()) hashFileInto(hash, `${label}/${rel}`, abs);
    }
  };
  visit(rootDir, '');
}

function computeInputFingerprint() {
  const hash = createHash('sha256');
  hash.update('helmx-payload-fingerprint-v1\0');
  hash.update(`env:${payloadPackageName}\0${cliPackageName}\0${nodePackageName}\0`);
  for (const rel of ['package.json', 'pnpm-lock.yaml', 'CHANGELOG.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'packages/payload/package.json', 'packages/payload/build.mjs']) {
    const abs = path.join(repoRoot, rel);
    if (existsSync(abs)) hashFileInto(hash, rel, abs);
  }
  hashDirectoryInto(hash, 'packages/payload/src', path.join(payloadPkgRoot, 'src'));
  for (const pkg of ['hub', 'hub-http', 'kernel', 'platform', 'plugins', 'plugin-build', 'envfabric', 'env-io', 'protocol', 'cli', 'node']) {
    hashFileInto(hash, `packages/${pkg}/package.json`, path.join(repoRoot, 'packages', pkg, 'package.json'));
    hashDirectoryInto(hash, `packages/${pkg}/dist`, path.join(repoRoot, 'packages', pkg, 'dist'));
  }
  hashDirectoryInto(hash, 'packages/web/dist', path.join(repoRoot, 'packages/web/dist'));
  const builtinSrcDir = path.join(repoRoot, 'packages/plugins/src');
  for (const ent of readdirSync(builtinSrcDir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (!ent.isDirectory()) continue;
    for (const sub of RUNTIME_ASSET_SUBDIRS) {
      const subDir = path.join(builtinSrcDir, ent.name, sub);
      if (existsSync(subDir)) hashDirectoryInto(hash, `plugins-src/${ent.name}/${sub}`, subDir);
    }
    if (existsSync(path.join(builtinSrcDir, ent.name, 'client'))) {
      hash.update(`plugin-client-present:${ent.name}\0`);
    }
  }
  return hash.digest('hex');
}

function computeOutputsFingerprint() {
  if (
    !existsSync(path.join(stagingDir, 'manifest.json')) ||
    !existsSync(path.join(cliStagingDir, 'package.json')) ||
    !existsSync(path.join(nodeStagingDir, 'package.json'))
  ) {
    return null;
  }
  const hash = createHash('sha256');
  hashDirectoryInto(hash, 'dist', stagingDir);
  hashDirectoryInto(hash, 'dist-cli', cliStagingDir);
  hashDirectoryInto(hash, 'dist-node', nodeStagingDir);
  return hash.digest('hex');
}

const forceClean = process.env.HELMX_CLEAN_DIST === '1' || process.argv.includes('--force');
const casRoot = resolveSharedCasRoot(repoRoot, process.env);
const inputSha256 = computeInputFingerprint();
if (!forceClean && existsSync(fingerprintCachePath)) {
  try {
    const cached = JSON.parse(readFileSync(fingerprintCachePath, 'utf8'));
    if (cached && cached.inputSha256 === inputSha256 && typeof cached.outputSha256 === 'string') {
      const currentOutputSha256 = computeOutputsFingerprint();
      if (currentOutputSha256 === cached.outputSha256) {
        console.log(`[payload] inputs & outputs unchanged (sha256=${inputSha256.slice(0, 12)}); skipping re-assembly`);
        process.exit(0);
      }
    }
  } catch {
    // Re-assemble cleanly on unreadable cache
  }
}
if (!forceClean && casRoot) {
  const restored = restoreMultiDirFromCas({
    casRoot,
    namespace: 'payload-dist',
    key: inputSha256,
    dirs: { dist: stagingDir, 'dist-cli': cliStagingDir, 'dist-node': nodeStagingDir },
  });
  if (restored) {
    const currentOutputSha256 = computeOutputsFingerprint();
    if (
      currentOutputSha256 !== null &&
      (typeof restored.extra.outputSha256 !== 'string' || currentOutputSha256 === restored.extra.outputSha256)
    ) {
      try {
        mkdirSync(path.dirname(fingerprintCachePath), { recursive: true });
        writeFileSync(
          fingerprintCachePath,
          `${JSON.stringify({ inputSha256, outputSha256: currentOutputSha256 }, null, 2)}\n`,
          'utf8',
        );
      } catch {
        // Non-fatal if node_modules/.cache is read-only
      }
      console.log(`[payload] restored dist/dist-cli/dist-node from shared cache (sha256=${inputSha256.slice(0, 12)}); skipping re-assembly`);
      process.exit(0);
    }
  }
}

// --- Root dependency set: production dependencies of hub ∪ hub-http ∪ kernel ∪ platform ∪ plugins ∪ plugin-build ∪ envfabric ∪ env-io ∪ protocol; @helmx/* installs from archives ------
// External dependency versions come from the exact package.json version of the repository's installed
// pnpm resolution (the real package the node_modules symlink points at) — never carry ^/~ floating
// ranges into the publish contract (reproducible installs).
const RUNTIME_PKGS = ['kernel', 'platform', 'plugins', 'hub', 'hub-http', 'plugin-build', 'envfabric', 'env-io', 'protocol'];
const pkgJsonOf = Object.fromEntries(
  RUNTIME_PKGS.map((dir) => [dir, JSON.parse(readFileSync(path.join(repoRoot, 'packages', dir, 'package.json'), 'utf-8'))]),
);
/** Dependency name → the first runtime package directory that declares it (the lockfile keeps versions
 * consistent repo-wide, so any declaring root resolves the same version). field is 'dependencies' or
 * 'peerDependencies' (peer exact versions likewise resolve from the declaring package directory). */
function owningPkgDirOf(name, field = 'dependencies') {
  for (const dir of RUNTIME_PKGS) {
    if (Object.keys(pkgJsonOf[dir][field] ?? {}).includes(name)) return path.join(repoRoot, 'packages', dir);
  }
  if (field === 'dependencies') return owningPkgDirOf(name, 'peerDependencies');
  return null;
}
function resolveInstalledExactVersion(pkgDir, name) {
  const resolved = resolveDepRealDir(pkgDir, name, false);
  if (resolved.error) {
    console.error(`[payload] dependency ${name} not installed or unresolvable (${path.relative(repoRoot, pkgDir)}/node_modules/${name}): ${resolved.error}. Run pnpm install at the repository root first.`);
    process.exit(1);
  }
  const version = resolved.pkgJson.version;
  if (typeof version !== 'string' || version.length === 0) {
    console.error(`[payload] package.json of dependency ${name} is missing a version`);
    process.exit(1);
  }
  return version;
}

const externalDeps = [...new Set(RUNTIME_PKGS.flatMap((dir) => Object.keys(pkgJsonOf[dir].dependencies ?? {})))]
  .filter((name) => !name.startsWith('@helmx/'))
  .sort();
const rootDependencies = Object.fromEntries(
  externalDeps.map((name) => [name, resolveInstalledExactVersion(owningPkgDirOf(name), name)]),
);
// Peer dependencies of the runtime packages also join the root dependency set with exact pins:
// npm auto-installs peers for file: archives, and floating peer resolution would break the
// reproducible-install contract — pin everything to the repository's installed versions.
const externalPeers = [...new Set(RUNTIME_PKGS.flatMap((dir) => Object.keys(pkgJsonOf[dir].peerDependencies ?? {})))]
  .filter((name) => !name.startsWith('@helmx/') && !(name in rootDependencies))
  .sort();
for (const name of externalPeers) {
  rootDependencies[name] = resolveInstalledExactVersion(owningPkgDirOf(name, 'peerDependencies'), name);
}
rootDependencies['@helmx/protocol'] = 'file:./protocol.tgz';
rootDependencies['@helmx/kernel'] = 'file:./kernel.tgz';
rootDependencies['@helmx/hub-http'] = 'file:./hub-http.tgz';
rootDependencies['@helmx/platform'] = 'file:./platform.tgz';
rootDependencies['@helmx/plugins'] = 'file:./plugins.tgz';
rootDependencies['@helmx/plugin-build'] = 'file:./plugin-build.tgz';
rootDependencies['@helmx/envfabric'] = 'file:./envfabric.tgz';
rootDependencies['@helmx/env-io'] = 'file:./env-io.tgz';
rootDependencies['@helmx/hub'] = 'file:./hub.tgz';

// npm resolves peers strictly by default (ERESOLVE), while the repository's pnpm install allows peer
// versions wider than declared (the check runs against the exact versions pnpm installed here; chord
// 1.6.0 relaxed its peers to ranges, so plain caret specs satisfy them — this scan is the drift guard
// for future upstream peer re-pins). Scan
// the installed closure to generate overrides that unify conflicting names held at the root to the root
// exact versions — so a bare consumer-side `npm install --omit=dev --ignore-scripts` works out of the
// box without extra flags (.npmrc cannot ship inside a tarball; npm permanently excludes it).
const peerOverrides = scanPeerOverrides(
  [...externalDeps, ...externalPeers].map((name) => ({
    name,
    version: rootDependencies[name],
    fromPkgDir: owningPkgDirOf(name),
  })),
);

const rootPkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf-8'));
const payloadPkg = JSON.parse(readFileSync(path.join(payloadPkgRoot, 'package.json'), 'utf-8'));
const distPackageJson = {
  name: payloadPackageName,
  version: payloadPkg.version,
  type: 'module',
  description: 'helmx Hub runtime payload (nine @helmx runtime archives + cli bundle + web dist and a zero-dependency launch entry)',
  license: 'MIT',
  repository: { type: 'git', url: 'git+https://github.com/team4u/helmx.git', directory: 'packages/payload' },
  publishConfig: { access: 'public' },
  engines: { node: rootPkg.engines?.node ?? '>=24.12.0' },
  files: ['hub.tgz', 'hub-http.tgz', 'kernel.tgz', 'platform.tgz', 'plugins.tgz', 'plugin-build.tgz', 'envfabric.tgz', 'env-io.tgz', 'protocol.tgz', 'cli', 'web', 'start.mjs', 'update-handoff.mjs', 'CHANGELOG.md', 'manifest.json', 'LICENSE', 'THIRD_PARTY_NOTICES.md'],
  dependencies: Object.fromEntries(Object.keys(rootDependencies).sort().map((k) => [k, rootDependencies[k]])),
  ...(peerOverrides.size > 0
    ? { overrides: Object.fromEntries([...peerOverrides.entries()].sort(([a], [b]) => a.localeCompare(b))) }
    : {}),
};

// --- Assembly (wipe and rebuild first; the output is re-entrant) --------------------------------------------------
rmSync(stagingDir, { recursive: true, force: true });
mkdirSync(stagingDir, { recursive: true });

// --- Stable CLI artifact (second publish entry) + Node daemon artifact (third publish entry) -----
// Run both independent esbuild bundles in parallel: assembleCliArtifact writes exclusively into
// dist-cli/ while assembleNodeArtifact writes exclusively into dist-node/; a broken contract in
// either aborts the build immediately. Publish order stays payload → cli → node.
const [cliArtifact] = await Promise.all([
  assembleCliArtifact({
    repoRoot,
    version: payloadPkg.version,
    enginesNode: distPackageJson.engines.node,
  }),
  assembleNodeArtifact({
    repoRoot,
    version: payloadPkg.version,
    enginesNode: distPackageJson.engines.node,
  }),
]);

const builtinSrc = path.join(repoRoot, 'packages/plugins/src');
const builtinDist = path.join(repoRoot, 'packages/plugins/dist');
const copyRuntimeDistFilter = (src) => !isExcludedRuntimeDistFile(src);
const copyPluginsDistFilter = (src) => {
  if (isExcludedRuntimeDistFile(src)) return false;
  // packages/plugins's own build copies raw src/<name>/client/ into dist/<name>/client/ for workspace dev;
  // omit it from plugins.tgz because every built-in UI plugin ships mandatory prebuilt dist-client/.
  const rel = path.relative(builtinDist, src);
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
    const segs = rel.split(path.sep);
    if (segs.length >= 2 && segs[1] === 'client' && existsSync(path.join(builtinSrc, segs[0], 'client'))) {
      return false;
    }
  }
  return true;
};
for (const dir of ['hub', 'hub-http', 'kernel', 'platform', 'plugins', 'plugin-build', 'envfabric', 'env-io', 'protocol']) {
  cpSync(path.join(repoRoot, 'packages', dir, 'dist'), path.join(stagingDir, dir, 'dist'), {
    recursive: true,
    filter: dir === 'plugins' ? copyPluginsDistFilter : copyRuntimeDistFilter,
  });
  cpSync(path.join(repoRoot, 'packages', dir, 'package.json'), path.join(stagingDir, dir, 'package.json'));
}
// The payload's CLI entry is the same single-file bundle as the dist-cli artifact: the bundle
// self-contains the CLI's workspace closure (the bundled-in launcher / the env-io update engine / tar ride along via
// the update path), so we stage only cli/package.json + cli/dist/index.js (no loose tsc outputs);
// `helmx plugins build`'s computed dynamic import of @helmx/plugin-build resolves at runtime from
// the payload root node_modules (plugin-build.tgz).
mkdirSync(path.join(stagingDir, 'cli', 'dist'), { recursive: true });
cpSync(path.join(repoRoot, 'packages', 'cli', 'package.json'), path.join(stagingDir, 'cli', 'package.json'));
copyFileSync(cliArtifact.bundleFile, path.join(stagingDir, 'cli', 'dist', 'index.js'));
cpSync(path.join(repoRoot, 'packages/web/dist'), path.join(stagingDir, 'web/dist'), { recursive: true });
cpSync(path.join(payloadPkgRoot, 'src/start.mjs'), path.join(stagingDir, 'start.mjs'));
cpSync(path.join(payloadPkgRoot, 'src/update-handoff.mjs'), path.join(stagingDir, 'update-handoff.mjs'));
cpSync(path.join(repoRoot, 'CHANGELOG.md'), path.join(stagingDir, 'CHANGELOG.md'));
cpSync(path.join(repoRoot, 'LICENSE'), path.join(stagingDir, 'LICENSE'));
cpSync(path.join(repoRoot, 'THIRD_PARTY_NOTICES.md'), path.join(stagingDir, 'THIRD_PARTY_NOTICES.md'));
// Report the payload publish version at runtime so Hub / CLI don't keep reporting the old workspace
// version; also strip @helmx/* workspace dependencies: the root package.json installs every @helmx/*
// archive uniformly, and leftover workspace:* protocols inside sub-packages would make consumer-side
// npm install fail outright (npm doesn't support the workspace: protocol); at runtime Node's
// level-by-level upward resolution hits the same instances in the root node_modules.
for (const component of ['hub', 'hub-http', 'kernel', 'platform', 'plugins', 'plugin-build', 'envfabric', 'env-io', 'protocol', 'cli']) {
  const manifestPath = path.join(stagingDir, component, 'package.json');
  const componentPackage = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const deps = Object.fromEntries(
    Object.entries(componentPackage.dependencies ?? {}).filter(([name]) => !name.startsWith('@helmx/')),
  );
  const staged = { ...componentPackage, version: payloadPkg.version, dependencies: deps };
  // Hub only: drop the workspace `helmx-hub` bin. Inside the payload the archive is a file:
  // dependency launched through start.mjs (which owns the env contract); an installed bin link
  // would advertise a second entry point that bypasses it.
  if (component === 'hub') delete staged.bin;
  writeFileSync(manifestPath, `${JSON.stringify(staged, null, 2)}\n`);
}
// Built-in plugin runtime assets: packages/plugins/src/<name>/{skill,assets} → dist/plugins/dist/<name>/{...}
// (prebuilt dist-client/ was already copied from packages/plugins/dist above via copyPluginsDistFilter;
// verify every client plugin's manifest.json landed before packing plugins.tgz).
const copiedAssets = [];
const missingPrebuilt = [];
for (const ent of readdirSync(builtinSrc, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
  if (!ent.isDirectory()) continue;
  for (const sub of RUNTIME_ASSET_SUBDIRS) {
    const from = path.join(builtinSrc, ent.name, sub);
    if (!existsSync(from)) continue;
    cpSync(from, path.join(stagingDir, 'plugins/dist', ent.name, sub), { recursive: true });
    copiedAssets.push(`${ent.name}/${sub}`);
  }
  if (existsSync(path.join(builtinSrc, ent.name, 'client'))) {
    const stagedManifest = path.join(stagingDir, 'plugins/dist', ent.name, 'dist-client', 'manifest.json');
    if (!existsSync(stagedManifest)) {
      missingPrebuilt.push(`${ent.name}/dist-client/manifest.json`);
    } else {
      copiedAssets.push(`${ent.name}/dist-client`);
    }
  }
}
if (missingPrebuilt.length > 0) {
  console.error(`[payload] built-in plugin prebuilt dist-client missing (rebuild @helmx/plugins first):\n${missingPrebuilt.map((m) => `- ${m}`).join('\n')}`);
  process.exit(1);
}

// Directory-shaped file: dependencies produce junctions pointing into staging on Windows; archive installs are safe to move.
await Promise.all(
  ['hub', 'hub-http', 'protocol', 'kernel', 'platform', 'plugins', 'plugin-build', 'envfabric', 'env-io'].map((dir) =>
    createTar(
      { cwd: path.join(stagingDir, dir), file: path.join(stagingDir, `${dir}.tgz`), gzip: true, portable: true, prefix: 'package' },
      ['package.json', 'dist'],
    ),
  ),
);
writeFileSync(path.join(stagingDir, 'package.json'), `${JSON.stringify(distPackageJson, null, 2)}\n`);

// --- Stale-layout guard: after the package split, kernel dist must never again carry product/plugin remnants -------------
// Why: tsc doesn't clean old output; if the kernel package was incrementally built over the old layout,
// copying the whole directory here would quietly ship stale product. Fail on detection — never publish
// with suspicious artifacts.
const staleArtifacts = [
  ['kernel/dist/main.js', 'kernel composition-root entry (moved to @helmx/hub)'],
  ['kernel/dist/app.js', 'kernel composition root (moved to @helmx/hub)'],
  ['kernel/dist/builtin-plugins', 'kernel built-in plugins (moved to @helmx/plugins)'],
  ['kernel/dist/http', 'kernel HTTP handler / node:http adapter / static hosting (moved to @helmx/hub-http)'],
];
const stale = staleArtifacts.filter(([rel]) => existsSync(path.join(stagingDir, rel)));
if (stale.length > 0) {
  console.error(`[payload] stale artifacts detected in kernel dist (rebuild packages/kernel after a clean):\n${stale.map(([rel, why]) => `- ${rel}: ${why}`).join('\n')}`);
  process.exit(1);
}

// --- manifest (version / entry / checksum contract; paths relative to the payload root, POSIX separators) ----
// The nine @helmx runtime entries point at the consumer-side npm install layout
// (node_modules/@helmx/<pkg>/...): that is where Node resolution, plugin asset probing and the launch
// entry actually operate. Their checksums pin the exact bytes packed into the archives — npm
// materializes file: tarballs verbatim (verified end-to-end by the PAYLOAD_NPM_SMOKE e2e), so
// post-install checkLayout proves the installed tree matches what was shipped. The *Archive entries
// checksum the archive bytes themselves (assembly-stable transport integrity: a truncated or mutated
// themselves (assembly-stable transport integrity: a truncated or mutated .tgz is detectable at any
// time, independent of installation state).
const entries = {
  launcher: 'start.mjs',
  updateHandoff: 'update-handoff.mjs',
  changelog: 'CHANGELOG.md',
  rootPackageJson: 'package.json',
  hub: 'node_modules/@helmx/hub/dist/main.js',
  hubPackageJson: 'node_modules/@helmx/hub/package.json',
  hubArchive: 'hub.tgz',
  hubHttp: 'node_modules/@helmx/hub-http/dist/index.js',
  hubHttpPackageJson: 'node_modules/@helmx/hub-http/package.json',
  hubHttpArchive: 'hub-http.tgz',
  kernel: 'node_modules/@helmx/kernel/dist/index.js',
  kernelPackageJson: 'node_modules/@helmx/kernel/package.json',
  kernelArchive: 'kernel.tgz',
  platform: 'node_modules/@helmx/platform/dist/index.js',
  platformPackageJson: 'node_modules/@helmx/platform/package.json',
  platformArchive: 'platform.tgz',
  plugins: 'node_modules/@helmx/plugins/dist/index.js',
  pluginsPackageJson: 'node_modules/@helmx/plugins/package.json',
  pluginsArchive: 'plugins.tgz',
  pluginBuild: 'node_modules/@helmx/plugin-build/dist/index.js',
  pluginBuildPackageJson: 'node_modules/@helmx/plugin-build/package.json',
  pluginBuildArchive: 'plugin-build.tgz',
  envFabric: 'node_modules/@helmx/envfabric/dist/index.js',
  envFabricPackageJson: 'node_modules/@helmx/envfabric/package.json',
  envFabricArchive: 'envfabric.tgz',
  envIo: 'node_modules/@helmx/env-io/dist/index.js',
  envIoPackageJson: 'node_modules/@helmx/env-io/package.json',
  envIoArchive: 'env-io.tgz',
  protocol: 'node_modules/@helmx/protocol/dist/index.js',
  protocolPackageJson: 'node_modules/@helmx/protocol/package.json',
  protocolArchive: 'protocol.tgz',
  cli: 'cli/dist/index.js',
  cliPackageJson: 'cli/package.json',
  webIndex: 'web/dist/index.html',
};
const entryChecksums = Object.fromEntries(
  Object.entries(entries).map(([key, rel]) => {
    // node_modules entries hash their packing input (the staged bytes inside the archive): strip the
    // consumer-side install prefix down to the staged component path; every other entry hashes the
    // shipped file directly.
    const stagedRel = rel.startsWith('node_modules/@helmx/') ? rel.replace(/^node_modules\/@helmx\//, '') : rel;
    return [key, sha256Of(path.join(stagingDir, stagedRel))];
  }),
);
const manifest = {
  formatVersion: 1,
  name: distPackageJson.name,
  version: distPackageJson.version,
  builtAt: new Date().toISOString(),
  nodeEngines: distPackageJson.engines.node,
  entries,
  entryChecksums,
};
writeFileSync(path.join(stagingDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

// --- tgz-only layout: drop the transient unpacked staging directories of the nine archived packages ----
// They were packing inputs only (runtime operates on node_modules); keeping them would duplicate
// every package as ~6 MiB of compressed dead weight inside the publish artifact.
for (const dir of ['hub', 'hub-http', 'kernel', 'platform', 'plugins', 'plugin-build', 'envfabric', 'env-io', 'protocol']) {
  rmSync(path.join(stagingDir, dir), { recursive: true, force: true });
}

const outputSha256 = computeOutputsFingerprint();
if (outputSha256 !== null) {
  try {
    mkdirSync(path.dirname(fingerprintCachePath), { recursive: true });
    writeFileSync(
      fingerprintCachePath,
      `${JSON.stringify({ inputSha256, outputSha256 }, null, 2)}\n`,
      'utf8',
    );
  } catch {
    // Non-fatal if node_modules/.cache is read-only
  }
  saveMultiDirToCas({
    casRoot,
    namespace: 'payload-dist',
    key: inputSha256,
    dirs: { dist: stagingDir, 'dist-cli': cliStagingDir, 'dist-node': nodeStagingDir },
    extra: { outputSha256 },
    maxEntries: 4,
  });
}

const stats = walkStats(stagingDir);
console.log(`[payload] assembly complete: ${stagingDir}`);
console.log(`[payload] publish package name: ${distPackageJson.name}@${distPackageJson.version} (overridable via HELMX_PAYLOAD_PACKAGE)`);
console.log(`[payload] root dependencies: ${Object.keys(rootDependencies).length} entries (${externalDeps.length} exact external pins + ${externalPeers.length} peers + @helmx/* file:./<pkg>.tgz ×9)`);
console.log(`[payload] ${stats.files} files, ${(stats.bytes / 1024 / 1024).toFixed(1)} MiB total`);
console.log(`[payload] runtime asset directories packed into plugins.tgz: ${copiedAssets.length}: ${copiedAssets.join(', ')}`);
console.log('[payload] note: node_modules is not bundled; consumers run npm install --omit=dev --ignore-scripts to unpack the nine @helmx archives and complete dependencies (verified by start.mjs check)');
console.log(`[payload] cli entry: cli/dist/index.js is the same zero-dependency bundle as the dist-cli artifact (${path.basename(cliArtifact.bundleFile)})`);
