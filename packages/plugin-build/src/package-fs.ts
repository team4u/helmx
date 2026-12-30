/**
 * Filesystem containment, filtered copying, staging fetch, runtime dependency install, and
 * deterministic directory-digest primitives for external plugin packages.
 */
import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { cp, lstat, mkdir, readdir, readFile, readlink, realpath, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { compareCodeUnit, HelmxError, isJsonObject, isReservedPluginNamespace, type PluginPackageSource } from '@helmx/protocol';
import { isOutsideBase, normalizeContainmentPath } from './client-paths.js';
import { verifyDeclaredPrebuiltDir } from './external-loader.js';
import { inspectPluginDirManifest, readLoaderManifestLists, readManifestMeta, requirePluginSdk } from './plugin-manifest.js';
import { commandError, tailLines, type RunResult } from './package-runner.js';

const COPY_IGNORE = new Set(['node_modules', '.git', '.staging']);
const DIGEST_SKIP_FILES = new Set(['node_modules/.package-lock.json']);
const DIGEST_SKIP_DIRS = new Set(['.staging', 'node_modules/.cache']);
export const PLUGIN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export type PackageStage = 'install' | 'update';
export type StageRunner = (cmd: string, args: string[], opts?: { cwd?: string; stage?: PackageStage }) => Promise<RunResult>;

export function safeDirName(pluginId: string): string {
  if (!PLUGIN_ID_PATTERN.test(pluginId) || isReservedPluginNamespace(pluginId)) {
    throw new HelmxError('invalid_plugin_definition', `plugin id is not allowed as a managed install directory name: ${pluginId}`, 400, { pluginId });
  }
  return pluginId;
}

export function assertInsideDataDir(dataDir: string, target: string): void {
  const base = resolve(dataDir);
  const resolved = resolve(target);
  if (normalizeContainmentPath(base) === normalizeContainmentPath(resolved) || isOutsideBase(base, resolved)) {
    throw new HelmxError('validation_error', `install target escapes managed plugins directory: ${target}`, 400, { target });
  }
}

export async function copyTreeFiltered(src: string, dest: string): Promise<void> {
  const entries = await readdir(src, { withFileTypes: true });
  await mkdir(dest, { recursive: true });
  for (const entry of entries) {
    if (entry.name.startsWith('.') || COPY_IGNORE.has(entry.name)) continue;
    const from = join(src, entry.name);
    const to = join(dest, entry.name);
    if (entry.isDirectory()) await copyTreeFiltered(from, to);
    else if (entry.isFile()) await cp(from, to, { force: true });
  }
}

export async function canonicalLocalPath(target: string): Promise<string> {
  const resolved = resolve(target);
  try {
    return await realpath(resolved);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return resolved;
    throw err;
  }
}

export async function statIfExists(target: string, followSymlinks = true): Promise<Stats | undefined> {
  try {
    return followSymlinks ? await stat(target) : await lstat(target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

export const pathExists = async (target: string): Promise<boolean> => (await statIfExists(target)) !== undefined;
export const isDirectoryPath = async (target: string): Promise<boolean> => (await statIfExists(target))?.isDirectory() === true;

export async function computeDirectoryDigest(rootDir: string): Promise<string> {
  const hash = createHash('sha256');
  const visit = async (absDir: string, relDir: string): Promise<void> => {
    const entries = (await readdir(absDir, { withFileTypes: true })).sort((a, b) => compareCodeUnit(a.name, b.name));
    for (const entry of entries) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (DIGEST_SKIP_DIRS.has(rel)) continue;
        hash.update(`D:${rel}\0`);
        await visit(join(absDir, entry.name), rel);
      } else if (entry.isFile()) {
        if (DIGEST_SKIP_FILES.has(rel)) continue;
        const content = await readFile(join(absDir, entry.name));
        hash.update(`F:${rel}\0${content.byteLength}\0`).update(content).update('\0');
      } else if (entry.isSymbolicLink()) {
        if (DIGEST_SKIP_FILES.has(rel) || DIGEST_SKIP_DIRS.has(rel)) continue;
        hash.update(`L:${rel}\0${await readlink(join(absDir, entry.name))}\0`);
      } else {
        hash.update(`O:${rel}\0`);
      }
    }
  };
  await visit(rootDir, '');
  return hash.digest('hex');
}

export function samePackageSource(a: PluginPackageSource, b: PluginPackageSource): boolean {
  if (a.kind !== b.kind || a.raw !== b.raw) return false;
  if (a.kind === 'npm' && b.kind === 'npm') return a.spec === b.spec;
  if (a.kind === 'git' && b.kind === 'git') return a.repo === b.repo && a.ref === b.ref && a.subdirectory === b.subdirectory;
  return a.kind === 'local' && b.kind === 'local' && a.path === b.path;
}

export async function readDeclaredPluginId(dir: string): Promise<string | undefined> {
  const manifest = readManifestMeta(dir);
  if (typeof manifest['id'] === 'string' && manifest['id']) return manifest['id'];
  if (typeof manifest['main'] === 'string') return undefined;
  const pkg = readManifestMeta(dir, 'package.json');
  const helmx = pkg['helmx'];
  if (isJsonObject(helmx) && typeof helmx['id'] === 'string') return helmx['id'];
  return typeof pkg['name'] === 'string' && PLUGIN_ID_PATTERN.test(pkg['name']) ? pkg['name'] : undefined;
}

export async function fetchIntoStaging(
  source: PluginPackageSource,
  staging: string,
  pluginsDir: string,
  run: StageRunner,
  stage: PackageStage,
): Promise<string> {
  const payload = join(staging, 'payload');
  if (source.kind === 'npm') {
    const packDir = join(staging, 'pack');
    await mkdir(packDir, { recursive: true });
    const packArgs = ['pack', '--pack-destination', packDir, '--ignore-scripts', '--no-audit', '--no-fund', '--foreground-scripts', '--', source.spec];
    const pack = await run('npm', packArgs, { stage });
    if (pack.code !== 0) throw commandError(stage, 'npm', packArgs, pack);
    const tarball = (await readdir(packDir)).find((f) => f.endsWith('.tgz'));
    if (!tarball) {
      throw new HelmxError(`plugin_package_${stage}_failed`, `npm pack did not produce a tarball (spec: ${source.spec})`, 500, {
        spec: source.spec,
        stdoutTail: tailLines(pack.stdout),
      });
    }
    const rawExtract = join(staging, 'extract');
    await mkdir(rawExtract, { recursive: true });
    await run('tar', ['-xzf', join(packDir, tarball), '-C', rawExtract], { stage });
    const inner = join(rawExtract, 'package');
    await copyTreeFiltered((await statIfExists(inner, false))?.isDirectory() ? inner : rawExtract, payload);
    return payload;
  }

  if (source.kind === 'git') {
    const repoDir = join(staging, 'repo');
    await run('git', ['clone', '--depth', '1', ...(source.ref ? ['--branch', source.ref] : []), '--', source.repo, repoDir], { stage });
    const root = source.subdirectory ? join(repoDir, source.subdirectory) : repoDir;
    if (source.subdirectory && !(await isDirectoryPath(root))) {
      throw new HelmxError(`plugin_package_${stage}_failed`, `git repository subdirectory is missing: ${source.subdirectory}`, 404, {
        repo: source.repo,
        subdirectory: source.subdirectory,
      });
    }
    await copyTreeFiltered(root, payload);
    return payload;
  }

  if (!(await isDirectoryPath(source.path))) {
    throw new HelmxError(
      `plugin_package_${stage}_failed`,
      `local plugin path is missing or not a directory on the Hub host (local sources resolve on the Hub, not the caller's machine): ${source.path}`,
      404,
      { path: source.path, raw: source.raw },
    );
  }
  if (!isOutsideBase(resolve(pluginsDir), resolve(source.path))) {
    throw new HelmxError(
      'validation_error',
      `local plugin directory lies inside the managed plugins tree (${pluginsDir}); self-installation is disallowed: ${source.path}`,
      400,
      { path: source.path },
    );
  }
  await copyTreeFiltered(source.path, payload);
  return payload;
}

export async function installRuntimeDeps(dir: string, run: StageRunner, stage: PackageStage): Promise<void> {
  const inspected = inspectPluginDirManifest(dir);
  if (!inspected.pluginJson && !inspected.helmxField) return; // doctor reports the missing manifest without running npm.
  requirePluginSdk(inspected);
  const declaredClientSpecs = readLoaderManifestLists(inspected).clientDependencies;
  const clientSpecs = verifyDeclaredPrebuiltDir(dir, inspected) !== undefined ? [] : declaredClientSpecs;
  if (inspected.packageJsonNonObject) {
    throw new HelmxError(`plugin_package_${stage}_failed`, `invalid package.json in plugin staging directory (${dir}): expected JSON object`, 422, { dir });
  }
  const parsedPkg = inspected.packageJson;
  const ranges = new Map<string, string>();
  const hasBackendRuntimeDeps =
    parsedPkg !== undefined &&
    (['dependencies', 'optionalDependencies', 'peerDependencies'] as const).some(
      (g) => isJsonObject(parsedPkg[g]) && Object.keys(parsedPkg[g]).length > 0,
    );
  if (parsedPkg && clientSpecs.length > 0) {
    for (const group of ['dependencies', 'devDependencies'] as const) {
      const declared = parsedPkg[group];
      if (!isJsonObject(declared)) continue;
      for (const [name, range] of Object.entries(declared)) {
        if (typeof range === 'string' && range) ranges.set(name, range);
      }
    }
  }
  if (!hasBackendRuntimeDeps && clientSpecs.length === 0) return;
  const baseArgs = ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--foreground-scripts'];
  if (clientSpecs.length === 0) {
    await run('npm', [...baseArgs, '--no-package-lock-only'], { cwd: dir, stage });
    return;
  }
  const installSpecs = clientSpecs.map((spec) => {
    const pkgName = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : (spec.split('/')[0] ?? spec);
    const range = ranges.get(pkgName);
    return range ? `${pkgName}@${range}` : pkgName;
  });
  await run('npm', [...baseArgs, '--no-save', ...installSpecs], { cwd: dir, stage });
}
