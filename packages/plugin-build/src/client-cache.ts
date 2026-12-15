/**
 * Client compiler cache layer: bounded LRU in-memory mtime/size cache, disk `deps.json` sha256
 * revalidation over the prebuilt `dist-client` layout, and workspace built-in cache discovery.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  HelmxError,
  PREBUILT_CLIENT_MANIFEST_FILE,
  PREBUILT_CLIENT_MANIFEST_VERSION,
  assertPrebuiltClientManifest,
  isBuiltinNamespace,
  isJsonObject,
  type PluginClientBundle,
  type PluginClientNpmRoot,
  type PrebuiltClientManifest,
} from '@helmx/protocol';
import { atomicWriteFileSync, readPrebuiltClientBundle } from '@helmx/env-io';
import { writePrebuiltModuleArtifacts } from './client-artifacts.js';
import { isPluginSharedContract } from './client-containment.js';
import { isInside, isMissingErrno, realpathOrNull, safeFileName, sha256 } from './client-paths.js';

export const DEPS_LIST_VERSION = 31;
const MAX_MEMORY_COMPILED_CACHE = 128;
const CONTENT_HASH_PATTERN = /^[a-f0-9]{16,64}$/i;

export interface DepsListFile {
  version: typeof DEPS_LIST_VERSION;
  module: string;
  root: string;
  contentHash: string;
  dependencies: Array<{ path: string; sha256: string }>;
  npmDependencies?: Array<{ root: string; path: string; sha256: string; mtimeMs?: number; size?: number }>;
  npmSpecifiers?: string[];
}

export interface CachedDiskHit {
  result: PluginClientBundle;
  list: DepsListFile;
}

interface MemoryCompiledEntry {
  result: PluginClientBundle;
  stats: Array<[string, number, number | undefined]>;
  root: string;
}

const memoryCompiledCache = new Map<string, MemoryCompiledEntry>();

export const clearClientCompilerMemoryCache = (): void => memoryCompiledCache.clear();
export const npmRootsKey = (roots: ReadonlyArray<PluginClientNpmRoot>): string =>
  roots.map((r) => `${r.packageRoot}:${[...r.specifiers].sort().join(',')}`).sort().join(';');
export const npmSpecifiersKey = (roots: ReadonlyArray<PluginClientNpmRoot>): string[] =>
  roots.flatMap((r) => r.specifiers.map((s) => `${r.packageRoot}\0${s}`)).sort();
export const moduleArtifactDir = (stagingDir: string, moduleRef: string): string => join(stagingDir, safeFileName(moduleRef));

function tryFs<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch (err) {
    if (isMissingErrno(err)) return undefined;
    throw err;
  }
}

export function lookupMemoryCache(memKey: string, rootReal: string): PluginClientBundle | undefined {
  const entry = memoryCompiledCache.get(memKey);
  if (!entry || entry.root !== rootReal) return undefined;
  for (const [abs, mtimeMs, size] of entry.stats) {
    const cur = tryFs(() => statSync(abs));
    if (!cur || cur.mtimeMs !== mtimeMs || (size !== undefined && cur.size !== size)) {
      memoryCompiledCache.delete(memKey);
      return undefined;
    }
  }
  memoryCompiledCache.delete(memKey);
  memoryCompiledCache.set(memKey, entry);
  return entry.result;
}

export function recordMemoryCache(memKey: string, rootReal: string, list: DepsListFile, result: PluginClientBundle): void {
  const stats: Array<[string, number, number | undefined]> = [];
  for (const dep of list.dependencies) {
    const abs = join(rootReal, dep.path);
    const st = tryFs(() => statSync(abs));
    if (!st) return;
    stats.push([abs, st.mtimeMs, undefined]);
  }
  for (const dep of list.npmDependencies ?? []) {
    const st = tryFs(() => statSync(dep.path));
    if (!st) return;
    stats.push([dep.path, st.mtimeMs, st.size]);
  }
  memoryCompiledCache.delete(memKey);
  while (memoryCompiledCache.size >= MAX_MEMORY_COMPILED_CACHE) {
    const oldest = memoryCompiledCache.keys().next().value;
    if (oldest === undefined) break;
    memoryCompiledCache.delete(oldest);
  }
  memoryCompiledCache.set(memKey, { result, stats, root: rootReal });
}

function isDepsListValid(list: DepsListFile, moduleRef: string, rootReal: string, npmRoots: ReadonlyArray<PluginClientNpmRoot>): boolean {
  if (
    list.version !== DEPS_LIST_VERSION ||
    list.module !== moduleRef ||
    list.root !== rootReal ||
    typeof list.contentHash !== 'string' ||
    !CONTENT_HASH_PATTERN.test(list.contentHash) ||
    !Array.isArray(list.dependencies) ||
    (list.npmSpecifiers !== undefined && (!Array.isArray(list.npmSpecifiers) || !list.npmSpecifiers.every((s) => typeof s === 'string'))) ||
    (list.npmDependencies !== undefined && !Array.isArray(list.npmDependencies)) ||
    JSON.stringify(list.npmSpecifiers ?? []) !== JSON.stringify(npmSpecifiersKey(npmRoots))
  ) {
    return false;
  }
  for (const dep of list.dependencies) {
    if (!isJsonObject(dep) || typeof dep.path !== 'string' || !dep.path || isAbsolute(dep.path) || typeof dep.sha256 !== 'string' || !dep.sha256) return false;
    const abs = resolve(rootReal, dep.path);
    const real = isInside(rootReal, abs) ? realpathOrNull(abs) : null;
    const src = real && isInside(rootReal, real) ? tryFs(() => readFileSync(abs, 'utf8')) : undefined;
    if (src === undefined || sha256(src) !== dep.sha256) return false;
  }
  const now = Date.now();
  for (const dep of list.npmDependencies ?? []) {
    if (!isJsonObject(dep) || typeof dep.path !== 'string' || !isAbsolute(dep.path) || typeof dep.sha256 !== 'string' || !dep.sha256) return false;
    const st = tryFs(() => statSync(dep.path));
    if (!st) return false;
    if (typeof dep.mtimeMs === 'number' && typeof dep.size === 'number' && st.mtimeMs === dep.mtimeMs && st.size === dep.size && now - st.mtimeMs > 2_000) continue;
    const src = tryFs(() => readFileSync(dep.path, 'utf8'));
    if (src === undefined || sha256(src) !== dep.sha256) return false;
  }
  return true;
}

export function readCachedResult(
  stagingDir: string,
  depsListPath: string,
  rootReal: string,
  moduleRef: string,
  npmRoots: ReadonlyArray<PluginClientNpmRoot>,
): CachedDiskHit | undefined {
  const raw = tryFs(() => readFileSync(depsListPath, 'utf8'));
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    if (err instanceof SyntaxError) return undefined;
    throw err;
  }
  if (!isJsonObject(parsed)) return undefined;
  const list = parsed as unknown as DepsListFile;
  if (!isDepsListValid(list, moduleRef, rootReal, npmRoots)) return undefined;

  let bundle: PluginClientBundle;
  try {
    bundle = readPrebuiltClientBundle(moduleArtifactDir(stagingDir, moduleRef), moduleRef, undefined, moduleRef);
  } catch (err) {
    if (err instanceof HelmxError && (err.code === 'prebuilt_client_invalid' || err.code === 'invalid_client_module')) return undefined;
    throw err;
  }
  if (bundle.contentHash !== list.contentHash) return undefined;
  if (!bundle.chunks) return { result: bundle, list };

  const chunks: Record<string, { code: string; gzipped?: Uint8Array }> = {};
  for (const chunkName of Object.keys(bundle.chunks)) {
    Object.defineProperty(chunks, chunkName, {
      enumerable: true,
      get: () => {
        try {
          return bundle.chunks![chunkName]!;
        } catch (err) {
          if (isMissingErrno(err)) {
            throw new HelmxError('client_chunk_not_found', `Cached client chunk ${chunkName} (${list.contentHash}) is missing for ${moduleRef}`, 404, {
              module: moduleRef,
              contentHash: list.contentHash,
              chunkName,
            });
          }
          throw err;
        }
      },
    });
  }
  return { result: { ...bundle, chunks }, list };
}

function collectMetafileInputs(metafile: { inputs: Record<string, unknown> } | undefined, rootReal: string, wantInside: boolean): string[] {
  if (!metafile) return [];
  const out = new Set<string>();
  for (const inputKey of Object.keys(metafile.inputs)) {
    const real = realpathOrNull(isAbsolute(inputKey) ? inputKey : join(rootReal, inputKey));
    if (real !== null && isInside(rootReal, real) === wantInside) out.add(real);
  }
  return [...out].sort();
}

/**
 * Local content-hashed inputs: everything inside `clientRoot` plus plugin-level shared contract files
 * (`<pluginDir>/<file>.ts|.js`, see `isPluginSharedContract`) so editing a contract invalidates the bundle cache
 * in source mode too (they live outside `clientRoot`, so the plain "inside root" pass would miss them).
 */
export const collectLocalDependencies = (metafile: { inputs: Record<string, unknown> } | undefined, rootReal: string): string[] => {
  if (!metafile) return [];
  const out = new Set<string>(collectMetafileInputs(metafile, rootReal, true));
  for (const inputKey of Object.keys(metafile.inputs)) {
    const real = realpathOrNull(isAbsolute(inputKey) ? inputKey : join(rootReal, inputKey));
    if (real !== null && isPluginSharedContract(rootReal, real)) out.add(real);
  }
  return [...out].sort();
};

export function collectNpmDependencies(
  metafile: { inputs: Record<string, unknown> } | undefined,
  rootReal: string,
  npmRoots: ReadonlyArray<PluginClientNpmRoot>,
): Array<{ root: string; files: string[] }> {
  const files = metafile && npmRoots.length > 0 ? collectMetafileInputs(metafile, rootReal, false) : [];
  return files.length ? [{ root: 'authorized-npm-closure', files }] : [];
}

export function buildDepsList(options: {
  pluginId?: string;
  rootReal: string;
  moduleRef: string;
  dependencies: string[];
  npmDeps?: Array<{ root: string; files: string[] }>;
  npmRoots?: ReadonlyArray<PluginClientNpmRoot>;
  chunks?: string[];
  hasCss?: boolean;
}): DepsListFile {
  const { pluginId, rootReal, moduleRef, dependencies, npmDeps = [], npmRoots = [], chunks, hasCss = false } = options;
  const npmSpecifiers = npmSpecifiersKey(npmRoots);
  const hash = createHash('sha256').update(`helmx-plugin-client-v${DEPS_LIST_VERSION}\nmodule:${moduleRef}\n`);
  if (hasCss && pluginId !== undefined) hash.update(`--css-plugin-id:${pluginId}\n`);
  for (const spec of npmSpecifiers) hash.update(`--npm-spec:${spec}\n`);

  const entries = dependencies.map((abs) => {
    const rel = relative(rootReal, abs);
    const sha = sha256(readFileSync(abs, 'utf8'));
    hash.update(`--file:${rel}\n${sha}\n`);
    return { path: rel, sha256: sha };
  });
  const npmEntries = npmDeps.flatMap(({ root, files }) =>
    files.map((abs) => {
      const st = statSync(abs);
      const sha = sha256(readFileSync(abs, 'utf8'));
      hash.update(`--npm:${root}::${abs}\n${sha}\n`);
      return { root, path: abs, sha256: sha, mtimeMs: st.mtimeMs, size: st.size };
    }),
  );
  for (const c of [...(chunks ?? [])].sort()) hash.update(`--chunk:${c}\n`);
  return {
    version: DEPS_LIST_VERSION,
    module: moduleRef,
    root: rootReal,
    contentHash: hash.digest('hex').slice(0, 24),
    dependencies: entries,
    ...(npmEntries.length ? { npmDependencies: npmEntries } : {}),
    npmSpecifiers,
  };
}

export async function persistCompiledBundle(params: {
  stagingDir: string;
  baseName: string;
  depsListPath: string;
  memKey: string;
  pluginId: string;
  rootReal: string;
  list: DepsListFile;
  mainJs: string;
  entryExports: string[];
  chunks: Readonly<Record<string, { code: string; gzipped?: Uint8Array }>>;
}): Promise<PluginClientBundle> {
  const { stagingDir, baseName, depsListPath, memKey, pluginId, rootReal, list, mainJs, entryExports, chunks } = params;
  mkdirSync(stagingDir, { recursive: true });
  const artifactDir = moduleArtifactDir(stagingDir, list.module);
  const { entry, files } = await writePrebuiltModuleArtifacts({
    dir: artifactDir,
    pluginId,
    entryFile: `${baseName}.${list.contentHash}.mjs`,
    contentHash: list.contentHash,
    mainJs,
    exports: entryExports,
    chunks,
    emitGzip: true,
  });
  const manifest: PrebuiltClientManifest = { version: PREBUILT_CLIENT_MANIFEST_VERSION, modules: { [list.module]: entry } };
  atomicWriteFileSync(join(artifactDir, PREBUILT_CLIENT_MANIFEST_FILE), `${JSON.stringify(assertPrebuiltClientManifest(manifest, artifactDir))}\n`);
  atomicWriteFileSync(depsListPath, `${JSON.stringify(list)}\n`);

  const keep = new Set(files);
  for (const name of readdirSync(stagingDir)) {
    if (name.startsWith(`${baseName}.`) && name !== `${baseName}.deps.json`) tryFs(() => unlinkSync(join(stagingDir, name)));
  }
  for (const name of readdirSync(artifactDir)) {
    if (name !== PREBUILT_CLIENT_MANIFEST_FILE && !keep.has(name)) tryFs(() => unlinkSync(join(artifactDir, name)));
  }

  const result: PluginClientBundle = {
    code: mainJs,
    contentHash: list.contentHash,
    gzipped: readFileSync(join(artifactDir, `${entry.entryFile}.gz`)),
    exports: entryExports,
    chunks: { ...chunks },
  };
  recordMemoryCache(memKey, rootReal, list, result);
  return result;
}

let cachedWorkspaceBuiltinTarget: { pluginsSrcRoot: string; cacheDir: string } | null | undefined;

function resolveWorkspaceBuiltinCacheTarget() {
  if (cachedWorkspaceBuiltinTarget !== undefined) return cachedWorkspaceBuiltinTarget ?? undefined;
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 6; depth += 1) {
    const pluginsSrc = join(dir, 'packages', 'plugins', 'src');
    if (['pnpm-workspace.yaml', join('packages', 'plugins', 'package.json'), join('packages', 'plugins', 'src'), 'node_modules'].every((p) => tryFs(() => statSync(join(dir, p))) !== undefined)) {
      const rootReal = realpathOrNull(dir);
      const pluginsSrcReal = realpathOrNull(pluginsSrc);
      if (rootReal && pluginsSrcReal) {
        return (cachedWorkspaceBuiltinTarget = { pluginsSrcRoot: pluginsSrcReal, cacheDir: join(rootReal, 'node_modules', '.cache', 'helmx-plugin-clients') });
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return (cachedWorkspaceBuiltinTarget = null), undefined;
}

export const resolveDefaultBuiltinClientCacheDir = (): string | undefined => resolveWorkspaceBuiltinCacheTarget()?.cacheDir;

export function resolveProviderCacheDir(pluginId: string, clientRoot: string, fallbackCacheDir: string, builtinCacheDir?: string | false): string {
  if (!isBuiltinNamespace(pluginId) || builtinCacheDir === false) return fallbackCacheDir;
  if (typeof builtinCacheDir === 'string') return builtinCacheDir;
  const target = resolveWorkspaceBuiltinCacheTarget();
  const clientRootReal = target ? realpathOrNull(clientRoot) : null;
  return target && clientRootReal && isInside(target.pluginsSrcRoot, clientRootReal) ? target.cacheDir : fallbackCacheDir;
}
