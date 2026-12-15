/**
 * Single-file publish artifact assembly shared by dist-cli/ (@helmx/cli) and dist-node/ (@helmx/node).
 */
import { build as esbuildBundle } from 'esbuild';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { resolveDepRealDir } from './dep-closure.mjs';

const SHEBANG = '#!/usr/bin/env node';
const REPO_META = { type: 'git', url: 'git+https://github.com/team4u/helmx.git', directory: 'packages/payload' };

export const cliPackageName = process.env.HELMX_CLI_PACKAGE ?? '@helmx/cli';
export const nodePackageName = process.env.HELMX_NODE_PACKAGE ?? '@helmx/node';

const packageNameOf = (spec) => {
  const parts = spec.split('/');
  return spec.startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0];
};

function collectMetaPackages(metaInputs, repoRoot) {
  const bundled = new Set();
  const nodeModules = new Set();
  for (const input of Object.keys(metaInputs)) {
    const rel = path.relative(repoRoot, path.resolve(process.cwd(), input)).replace(/\\/g, '/');
    if (rel.startsWith('../')) continue;
    const pkgMatch = /^packages\/([^/]+)\//.exec(rel);
    if (pkgMatch) {
      bundled.add(`@helmx/${pkgMatch[1]}`);
      continue;
    }
    const idx = rel.lastIndexOf('node_modules/');
    if (idx !== -1) {
      const pkg = packageNameOf(rel.slice(idx + 'node_modules/'.length));
      bundled.add(pkg);
      nodeModules.add(pkg);
    }
  }
  return { bundled, nodeModules };
}

/**
 * Assembles one standalone single-file npm publish artifact (`dist-cli` or `dist-node`).
 * Enforces input presence, bin contract, exact external pins, and esbuild metafile closure gates.
 */
export async function assembleSingleFileArtifact({
  repoRoot,
  version,
  enginesNode,
  label,
  pkgDirRel,
  stagingDirRel,
  packageName,
  envVar,
  description,
  entryRel,
  outRel,
  extraInputs = [],
  expectedBin = null,
  externalDeps = [],
}) {
  const pkgDir = path.join(repoRoot, pkgDirRel);
  const stagingDir = path.join(repoRoot, stagingDirRel);
  const inputs = [
    [`${label} dist entry`, path.join(pkgDir, entryRel)],
    [`${label} package.json`, path.join(pkgDir, 'package.json')],
    ...extraInputs.map(([desc, rel]) => [desc, path.join(repoRoot, rel)]),
  ];
  const missing = inputs.filter(([, p]) => !existsSync(p)).map(([desc, p]) => `- ${desc}: ${p}`);
  if (missing.length > 0) {
    console.error(`[payload] ${label} build artifacts missing, refusing to assemble (run pnpm build at the repository root first, then retry):\n${missing.join('\n')}`);
    process.exit(1);
  }

  const pkgJson = JSON.parse(readFileSync(path.join(pkgDir, 'package.json'), 'utf-8'));
  const binEntries = Object.entries(pkgJson.bin ?? {});
  if (expectedBin) {
    if (binEntries.length !== 1 || binEntries[0][0] !== expectedBin[0] || binEntries[0][1] !== expectedBin[1]) {
      console.error(`[payload] expected exactly one bin entry { "${expectedBin[0]}": "${expectedBin[1]}" } in ${pkgJson.name} package.json, found: ${JSON.stringify(pkgJson.bin)}`);
      process.exit(1);
    }
  } else if (binEntries.length !== 1) {
    console.error(`[payload] expected exactly one bin entry in ${pkgJson.name} package.json, found: ${JSON.stringify(binEntries.map(([k]) => k))}`);
    process.exit(1);
  }
  const binName = binEntries[0][0];

  const dependencies = {};
  for (const name of externalDeps) {
    const resolved = resolveDepRealDir(pkgDir, name, false);
    if (resolved.error) {
      console.error(`[payload] ${label} external dependency ${name} not installed or unresolvable (${path.relative(repoRoot, pkgDir)}/node_modules/${name}): ${resolved.error}. Run pnpm install at the repository root first.`);
      process.exit(1);
    }
    if (typeof resolved.pkgJson.version !== 'string' || resolved.pkgJson.version.length === 0) {
      console.error(`[payload] package.json of ${label} external dependency ${name} is missing a version`);
      process.exit(1);
    }
    dependencies[name] = resolved.pkgJson.version;
  }

  const bundleFile = path.join(stagingDir, outRel);
  rmSync(stagingDir, { recursive: true, force: true });
  mkdirSync(path.dirname(bundleFile), { recursive: true });

  const bundleResult = await esbuildBundle({
    entryPoints: [path.join(pkgDir, entryRel)],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node24',
    outfile: bundleFile,
    ...(externalDeps.length > 0 ? { external: externalDeps.flatMap((n) => [n, `${n}/*`]) } : {}),
    minifyWhitespace: true,
    minifySyntax: true,
    keepNames: true,
    legalComments: 'inline',
    logLevel: 'warning',
    metafile: true,
  });

  // Restore entry shebang dropped by esbuild and validate closure against esbuild's metafile.
  let bundle = readFileSync(bundleFile, 'utf-8');
  if (!bundle.startsWith(SHEBANG)) bundle = `${SHEBANG}\n${bundle}`;

  const unresolvedHelmx = new Set();
  const externalSeen = new Set();
  for (const output of Object.values(bundleResult.metafile.outputs)) {
    for (const imported of output.imports ?? []) {
      if (imported.external !== true) continue;
      const pkgName = packageNameOf(imported.path);
      if (pkgName.startsWith('@helmx/')) unresolvedHelmx.add(imported.path);
      else if (externalDeps.length > 0 && !imported.path.startsWith('node:')) externalSeen.add(pkgName);
    }
  }
  const outsideWhitelist = [...externalSeen].filter((n) => !externalDeps.includes(n));
  if (unresolvedHelmx.size > 0 || outsideWhitelist.length > 0) {
    const lines = [];
    if (unresolvedHelmx.size > 0) lines.push(`- external @helmx/* imports still referenced: ${[...unresolvedHelmx].sort().join(', ')}`);
    if (outsideWhitelist.length > 0) lines.push(`- external imports outside whitelist: ${outsideWhitelist.sort().join(', ')}`);
    console.error(`[payload] ${label} bundle violates the external-dependency contract:\n${lines.join('\n')}`);
    process.exit(1);
  }
  const { bundled, nodeModules } = collectMetaPackages(bundleResult.metafile.inputs, repoRoot);
  const inlinedExternal = externalDeps.filter((n) => nodeModules.has(n));
  if (inlinedExternal.length > 0) {
    console.error(`[payload] ${label} bundle inlined packages that must stay external: ${inlinedExternal.sort().join(', ')}`);
    process.exit(1);
  }
  writeFileSync(bundleFile, bundle);
  chmodSync(bundleFile, 0o755);

  const distPackageJson = {
    name: packageName,
    version,
    type: 'module',
    description,
    license: 'MIT',
    repository: REPO_META,
    publishConfig: { access: 'public' },
    engines: { node: enginesNode },
    bin: { [binName]: `./${outRel}` },
    files: [outRel, 'LICENSE', 'THIRD_PARTY_NOTICES.md'],
    ...(externalDeps.length > 0 ? { dependencies } : {}),
  };
  writeFileSync(path.join(stagingDir, 'package.json'), `${JSON.stringify(distPackageJson, null, 2)}\n`);
  for (const doc of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
    cpSync(path.join(repoRoot, doc), path.join(stagingDir, doc));
  }

  const bundleBytes = Object.values(bundleResult.metafile.outputs).reduce((sum, out) => sum + out.bytes, 0);
  console.log(`[payload] ${label} artifact assembled: ${stagingDir}`);
  console.log(`[payload] ${label} publish package: ${packageName}@${version} (bin: ${binName}; overridable via ${envVar})`);
  console.log(`[payload] ${label} bundle: 1 file, ${(bundleBytes / 1024).toFixed(1)} KiB; bundled inputs: ${[...bundled].sort().join(', ')}`);
  return { bundleFile };
}
