#!/usr/bin/env node
/**
 * Hub npm payload assembly script: produces standalone publish directories `dist/` (@helmx/hub),
 * `dist-cli/` (@helmx/cli), and `dist-node/` (@helmx/node) ready for `npm pack` / `npm publish`.
 */
import { createHash } from 'node:crypto';
import { create as createTar } from 'tar';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HUB_DATA_FORMATS } from '@helmx/env-io';
import { STABLE_ACTIONS } from '@helmx/plugins/contracts';
import { scanPeerOverrides, resolveInstalledExactVersion } from './src/dep-closure.mjs';
import { assembleSingleFileArtifact, cliPackageName, nodePackageName } from './src/assemble-single-file.mjs';
import { compareAscii, hashDirectoryInto, hashFileInto } from '../../scripts/lib/fs-hash.mjs';
import { hasFlatPluginClient } from '../../scripts/lib/prune-dist.mjs';
import { acquireFlight } from '../../scripts/lib/singleflight.mjs';
import { resolveSharedCasRoot, restoreMultiDirFromCas, saveMultiDirToCas } from '../../scripts/lib/shared-cas.mjs';

const payloadPkgRoot = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(payloadPkgRoot, '../..');
const stagingDir = path.join(payloadPkgRoot, 'dist');
const cliStagingDir = path.join(payloadPkgRoot, 'dist-cli');
const nodeStagingDir = path.join(payloadPkgRoot, 'dist-node');
const fingerprintCachePath = path.join(repoRoot, 'node_modules', '.cache', 'helmx-payload-build-fingerprint.json');
const payloadPackageName = process.env.HELMX_PAYLOAD_PACKAGE ?? '@helmx/hub';

const RUNTIME_ASSET_SUBDIRS = ['skill', 'assets'];
const RUNTIME_PKGS = [
  { dir: 'hub', key: 'hub', entry: 'dist/main.js' },
  { dir: 'hub-http', key: 'hubHttp', entry: 'dist/index.js', extraEntry: 'dist/hub.js' },
  { dir: 'kernel', key: 'kernel', entry: 'dist/index.js' },
  { dir: 'platform', key: 'platform', entry: 'dist/index.js' },
  { dir: 'plugins', key: 'plugins', entry: 'dist/index.js' },
  { dir: 'plugin-build', key: 'pluginBuild', entry: 'dist/index.js' },
  { dir: 'envfabric', key: 'envFabric', entry: 'dist/index.js' },
  { dir: 'env-io', key: 'envIo', entry: 'dist/index.js' },
  { dir: 'protocol', key: 'protocol', entry: 'dist/index.js' },
];
const RUNTIME_DIRS = RUNTIME_PKGS.map((p) => p.dir);
const EXCLUDED_EXTS = ['.js.map', '.d.ts', '.d.ts.map', '.gz'];
const isExcludedRuntimeDistFile = (p) => EXCLUDED_EXTS.some((ext) => p.endsWith(ext));
const hasClientSources = (dir) => existsSync(path.join(dir, 'client')) || hasFlatPluginClient(dir);

const inputs = [
  ...RUNTIME_PKGS.flatMap(({ dir, entry, extraEntry }) => [
    [`${dir} dist entry`, path.join(repoRoot, 'packages', dir, entry)],
    ...(extraEntry ? [[`${dir} extra dist`, path.join(repoRoot, 'packages', dir, extraEntry)]] : []),
    [`${dir} package.json`, path.join(repoRoot, 'packages', dir, 'package.json')],
  ]),
  ['web dist entry', path.join(repoRoot, 'packages/web/dist/index.html')],
  ['cli dist entry', path.join(repoRoot, 'packages/cli/dist/index.js')],
  ['cli package.json', path.join(repoRoot, 'packages/cli/package.json')],
  ['node dist entry', path.join(repoRoot, 'packages/node/dist/cli.js')],
  ['node package.json', path.join(repoRoot, 'packages/node/package.json')],
  ['built-in plugin asset source', path.join(repoRoot, 'packages/plugins/src')],
];

const missing = inputs.filter(([, p]) => !existsSync(p)).map(([label, p]) => `- ${label}: ${p}`);
if (missing.length > 0) {
  console.error(`[payload] build artifacts missing, refusing to assemble (run pnpm build at the repository root first, then retry):\n${missing.join('\n')}`);
  process.exit(1);
}

const sha256Of = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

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

function writeFingerprintCache(inputSha256, outputSha256) {
  try {
    mkdirSync(path.dirname(fingerprintCachePath), { recursive: true });
    writeFileSync(fingerprintCachePath, `${JSON.stringify({ inputSha256, outputSha256 }, null, 2)}\n`, 'utf8');
  } catch {
    // Non-fatal if node_modules/.cache is read-only
  }
}

function computeInputFingerprint() {
  const hash = createHash('sha256');
  hash.update(`helmx-payload-fingerprint-v2\0env:${payloadPackageName}\0${cliPackageName}\0${nodePackageName}\0`);
  for (const rel of ['package.json', 'pnpm-lock.yaml', 'CHANGELOG.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'packages/payload/package.json', 'packages/payload/build.mjs', 'scripts/lib/prune-dist.mjs']) {
    const abs = path.join(repoRoot, rel);
    if (existsSync(abs)) hashFileInto(hash, rel, abs);
  }
  hashDirectoryInto(hash, 'packages/payload/src', path.join(payloadPkgRoot, 'src'));
  for (const pkg of [...RUNTIME_DIRS, 'cli', 'node']) {
    hashFileInto(hash, `packages/${pkg}/package.json`, path.join(repoRoot, 'packages', pkg, 'package.json'));
    hashDirectoryInto(hash, `packages/${pkg}/dist`, path.join(repoRoot, 'packages', pkg, 'dist'));
  }
  hashDirectoryInto(hash, 'packages/web/dist', path.join(repoRoot, 'packages/web/dist'));
  const builtinSrcDir = path.join(repoRoot, 'packages/plugins/src');
  for (const ent of readdirSync(builtinSrcDir, { withFileTypes: true }).sort((a, b) => compareAscii(a.name, b.name))) {
    if (!ent.isDirectory()) continue;
    for (const sub of RUNTIME_ASSET_SUBDIRS) {
      const subDir = path.join(builtinSrcDir, ent.name, sub);
      if (existsSync(subDir)) hashDirectoryInto(hash, `plugins-src/${ent.name}/${sub}`, subDir);
    }
    if (hasClientSources(path.join(builtinSrcDir, ent.name))) hash.update(`plugin-client-present:${ent.name}\0`);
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
    if (cached?.inputSha256 === inputSha256 && typeof cached.outputSha256 === 'string' && computeOutputsFingerprint() === cached.outputSha256) {
      console.log(`[payload] inputs & outputs unchanged (sha256=${inputSha256.slice(0, 12)}); skipping re-assembly`);
      process.exit(0);
    }
  } catch { /* re-assemble cleanly */ }
}
const casDirs = { dist: stagingDir, 'dist-cli': cliStagingDir, 'dist-node': nodeStagingDir };
if (!forceClean && casRoot) {
  // This CLI owns the staging directories until exit, including early cache hits.
  if (process.env.CI !== '1' && process.env.CI !== 'true') {
    process.once('exit', await acquireFlight({ casRoot, key: `payload-dist:${inputSha256}` }));
  }
  if (computeInputFingerprint() !== inputSha256) throw new Error('Payload inputs changed while waiting. Rerun the build.');
  const restored = restoreMultiDirFromCas({ casRoot, namespace: 'payload-dist', key: inputSha256, dirs: casDirs });
  if (restored) {
    const currentOutputSha256 = computeOutputsFingerprint();
    if (currentOutputSha256 !== null && (typeof restored.extra.outputSha256 !== 'string' || currentOutputSha256 === restored.extra.outputSha256)) {
      writeFingerprintCache(inputSha256, currentOutputSha256);
      console.log(`[payload] restored dist/dist-cli/dist-node from shared cache (sha256=${inputSha256.slice(0, 12)}); skipping re-assembly`);
      process.exit(0);
    }
  }
}

// --- Root dependency closure: exact installed pins + nine @helmx/* file:./<pkg>.tgz archives ---
const pkgJsonOf = Object.fromEntries(
  RUNTIME_DIRS.map((dir) => [dir, JSON.parse(readFileSync(path.join(repoRoot, 'packages', dir, 'package.json'), 'utf-8'))]),
);
const owners = new Map();
for (const field of ['dependencies', 'peerDependencies']) {
  for (const dir of RUNTIME_DIRS) {
    for (const name of Object.keys(pkgJsonOf[dir][field] ?? {})) {
      if (!name.startsWith('@helmx/') && !owners.has(name)) {
        owners.set(name, { fromPkgDir: path.join(repoRoot, 'packages', dir), field });
      }
    }
  }
}
const orderedOwners = [...owners].sort(([a, ownerA], [b, ownerB]) =>
  compareAscii(ownerA.field, ownerB.field) || compareAscii(a, b),
);
const installed = orderedOwners.map(([name, { fromPkgDir }]) => ({
  name, fromPkgDir, version: resolveInstalledExactVersion(repoRoot, fromPkgDir, name),
}));
const peerCount = orderedOwners.filter(([, owner]) => owner.field === 'peerDependencies').length;
const rootDependencies = Object.fromEntries(installed.map(({ name, version }) => [name, version]));
for (const dir of RUNTIME_DIRS) rootDependencies[`@helmx/${dir}`] = `file:./${dir}.tgz`;
const peerOverrides = scanPeerOverrides(installed);

const rootPkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf-8'));
const payloadPkg = JSON.parse(readFileSync(path.join(payloadPkgRoot, 'package.json'), 'utf-8'));
const enginesNode = rootPkg.engines?.node ?? '>=24.12.0';
const distPackageJson = {
  name: payloadPackageName,
  version: payloadPkg.version,
  type: 'module',
  description: 'helmx Hub runtime payload (nine @helmx runtime archives + cli bundle + web dist and a zero-dependency launch entry)',
  license: 'MIT',
  repository: { type: 'git', url: 'git+https://github.com/team4u/helmx.git', directory: 'packages/payload' },
  publishConfig: { access: 'public' },
  engines: { node: enginesNode },
  files: [...RUNTIME_DIRS.map((d) => `${d}.tgz`), 'cli', 'web', 'start.mjs', 'update-handoff.mjs', 'CHANGELOG.md', 'manifest.json', 'LICENSE', 'THIRD_PARTY_NOTICES.md'],
  dependencies: Object.fromEntries(Object.keys(rootDependencies).sort().map((k) => [k, rootDependencies[k]])),
  ...(peerOverrides.size > 0 ? { overrides: Object.fromEntries([...peerOverrides.entries()].sort(([a], [b]) => a.localeCompare(b))) } : {}),
};

rmSync(stagingDir, { recursive: true, force: true });
mkdirSync(stagingDir, { recursive: true });

const [cliArtifact] = await Promise.all([
  assembleSingleFileArtifact({
    repoRoot,
    version: payloadPkg.version,
    enginesNode,
    label: 'cli',
    pkgDirRel: 'packages/cli',
    stagingDirRel: 'packages/payload/dist-cli',
    packageName: cliPackageName,
    envVar: 'HELMX_CLI_PACKAGE',
    description: 'helmx control CLI: full command surface over the Hub HTTP API plus local Hub payload lifecycle management (update / watch / status / stop)',
    entryRel: 'dist/index.js',
    outRel: 'index.js',
    extraInputs: [
      ['env-io dist', 'packages/env-io/dist/index.js'],
      ['protocol dist', 'packages/protocol/dist/index.js'],
    ],
  }),
  assembleSingleFileArtifact({
    repoRoot,
    version: payloadPkg.version,
    enginesNode,
    label: 'node',
    pkgDirRel: 'packages/node',
    stagingDirRel: 'packages/payload/dist-node',
    packageName: nodePackageName,
    envVar: 'HELMX_NODE_PACKAGE',
    description: 'helmx node daemon: remote node runtime for the Helmx Hub (bash/read/write/edit/gate/env exec over the reverse control gateway)',
    entryRel: 'dist/cli.js',
    outRel: 'dist/cli.js',
    expectedBin: ['helmx-node', './dist/cli.js'],
    externalDeps: ['birpc', 'ws'],
  }),
]);

const builtinSrc = path.join(repoRoot, 'packages/plugins/src');
const builtinDist = path.join(repoRoot, 'packages/plugins/dist');
const copyPluginsDistFilter = (src) => {
  if (isExcludedRuntimeDistFile(src)) return false;
  const rel = path.relative(builtinDist, src);
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
    const segs = rel.split(path.sep);
    if (segs.length >= 2 && segs[1] === 'client' && hasClientSources(path.join(builtinSrc, segs[0]))) return false;
  }
  return true;
};

for (const dir of RUNTIME_DIRS) {
  cpSync(path.join(repoRoot, 'packages', dir, 'dist'), path.join(stagingDir, dir, 'dist'), {
    recursive: true,
    filter: dir === 'plugins' ? copyPluginsDistFilter : (s) => !isExcludedRuntimeDistFile(s),
  });
  cpSync(path.join(repoRoot, 'packages', dir, 'package.json'), path.join(stagingDir, dir, 'package.json'));
}
mkdirSync(path.join(stagingDir, 'cli', 'dist'), { recursive: true });
cpSync(path.join(repoRoot, 'packages/cli/package.json'), path.join(stagingDir, 'cli/package.json'));
copyFileSync(cliArtifact.bundleFile, path.join(stagingDir, 'cli/dist/index.js'));
cpSync(path.join(repoRoot, 'packages/web/dist'), path.join(stagingDir, 'web/dist'), { recursive: true });
for (const [from, to] of [
  [path.join(payloadPkgRoot, 'src/start.mjs'), 'start.mjs'],
  [path.join(payloadPkgRoot, 'src/update-handoff.mjs'), 'update-handoff.mjs'],
  [path.join(repoRoot, 'CHANGELOG.md'), 'CHANGELOG.md'],
  [path.join(repoRoot, 'LICENSE'), 'LICENSE'],
  [path.join(repoRoot, 'THIRD_PARTY_NOTICES.md'), 'THIRD_PARTY_NOTICES.md'],
]) {
  cpSync(from, path.join(stagingDir, to));
}

// Stamp payload version and strip @helmx/* workspace:* deps inside component manifests.
for (const component of [...RUNTIME_DIRS, 'cli']) {
  const manifestPath = path.join(stagingDir, component, 'package.json');
  const componentPackage = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const deps = Object.fromEntries(Object.entries(componentPackage.dependencies ?? {}).filter(([n]) => !n.startsWith('@helmx/')));
  const staged = { ...componentPackage, version: payloadPkg.version, dependencies: deps };
  if (component === 'hub') delete staged.bin;
  writeFileSync(manifestPath, `${JSON.stringify(staged, null, 2)}\n`);
}

// Built-in plugin runtime assets & mandatory prebuilt dist-client verification.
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
  if (hasClientSources(path.join(builtinSrc, ent.name))) {
    if (!existsSync(path.join(stagingDir, 'plugins/dist', ent.name, 'dist-client/manifest.json'))) {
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

await Promise.all(
  RUNTIME_DIRS.map((dir) =>
    createTar(
      { cwd: path.join(stagingDir, dir), file: path.join(stagingDir, `${dir}.tgz`), gzip: true, portable: true, prefix: 'package' },
      ['package.json', 'dist'],
    ),
  ),
);
writeFileSync(path.join(stagingDir, 'package.json'), `${JSON.stringify(distPackageJson, null, 2)}\n`);

// Stale-layout guard: kernel dist must never carry moved product/plugin/http remnants.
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

const entries = {
  launcher: 'start.mjs',
  hubDataCheck: 'node_modules/@helmx/hub/dist/data-check.js',
  updateHandoff: 'update-handoff.mjs',
  changelog: 'CHANGELOG.md',
  rootPackageJson: 'package.json',
  ...Object.fromEntries(
    RUNTIME_PKGS.flatMap(({ dir, key, entry }) => [
      [key, `node_modules/@helmx/${dir}/${entry}`],
      [`${key}PackageJson`, `node_modules/@helmx/${dir}/package.json`],
      [`${key}Archive`, `${dir}.tgz`],
    ]),
  ),
  cli: 'cli/dist/index.js',
  cliPackageJson: 'cli/package.json',
  webIndex: 'web/dist/index.html',
};
const entryChecksums = Object.fromEntries(
  Object.entries(entries).map(([key, rel]) => [
    key,
    sha256Of(path.join(stagingDir, rel.replace(/^node_modules\/@helmx\//, ''))),
  ]),
);
writeFileSync(
  path.join(stagingDir, 'manifest.json'),
  `${JSON.stringify({ formatVersion: 1, dataFormats: HUB_DATA_FORMATS, stableActions: STABLE_ACTIONS, name: distPackageJson.name, version: distPackageJson.version, builtAt: new Date().toISOString(), nodeEngines: enginesNode, entries, entryChecksums }, null, 2)}\n`,
);

for (const dir of RUNTIME_DIRS) rmSync(path.join(stagingDir, dir), { recursive: true, force: true });

if (computeInputFingerprint() !== inputSha256) throw new Error('Payload inputs changed during assembly. Rerun the build.');
const outputSha256 = computeOutputsFingerprint();
if (outputSha256 !== null) {
  writeFingerprintCache(inputSha256, outputSha256);
  saveMultiDirToCas({ casRoot, namespace: 'payload-dist', key: inputSha256, dirs: casDirs, extra: { outputSha256 }, maxEntries: 4 });
}

const stats = walkStats(stagingDir);
console.log(`[payload] assembly complete: ${stagingDir}`);
console.log(`[payload] publish package name: ${distPackageJson.name}@${distPackageJson.version} (overridable via HELMX_PAYLOAD_PACKAGE)`);
console.log(`[payload] root dependencies: ${Object.keys(rootDependencies).length} entries (${installed.length - peerCount} exact external pins + ${peerCount} peers + @helmx/* file:./<pkg>.tgz ×${RUNTIME_DIRS.length})`);
console.log(`[payload] ${stats.files} files, ${(stats.bytes / 1024 / 1024).toFixed(1)} MiB total`);
console.log(`[payload] runtime asset directories packed into plugins.tgz: ${copiedAssets.length}: ${copiedAssets.join(', ')}`);
