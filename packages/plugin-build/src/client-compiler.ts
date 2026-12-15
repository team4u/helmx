/**
 * PluginClientCompiler facade: promise deduplication, memory/disk content-hash caching,
 * cross-process file locking, and two-pass esbuild bundling with realpath/npm/CSS containment.
 */
import { join, resolve } from 'node:path';
import { assertModuleRefShape, type PluginClientBundle, type PluginClientNpmRoot } from '@helmx/protocol';
import { withCrossProcessFileLock } from '@helmx/env-io';
import { compileClientBundle } from './client-bundler.js';
import { lookupMemoryCache, npmRootsKey, persistCompiledBundle, readCachedResult, recordMemoryCache } from './client-cache.js';
import { assertEntryInsideRoot, realPathOrThrow, safeDirName, safeFileName } from './client-paths.js';

export { CLIENT_SHARED_EXTERNALS, CLIENT_SHARED_GLOBALS } from './client-containment.js';
export { clearClientCompilerMemoryCache, resolveDefaultBuiltinClientCacheDir, resolveProviderCacheDir } from './client-cache.js';
export { findPackageDirOf, isInside, realPathOrThrow, safeDirName, safeFileName } from './client-paths.js';

export type ClientCompileResult = PluginClientBundle;
export type ClientNpmRoot = PluginClientNpmRoot;

const inflight = new Map<string, Promise<ClientCompileResult>>();

export async function compilePluginClientModule(
  pluginId: string,
  clientRoot: string,
  moduleRef: string,
  cacheDir: string,
  options?: { npmRoots?: ReadonlyArray<ClientNpmRoot> },
): Promise<ClientCompileResult> {
  assertModuleRefShape(pluginId, moduleRef);
  const rootReal = realPathOrThrow(clientRoot, `plugin ${pluginId} clientRoot cannot be accessed: ${clientRoot}`);
  const resolvedCacheDir = resolve(cacheDir);
  const npmRoots = options?.npmRoots ?? [];
  const key = `${pluginId}\0${moduleRef}\0${rootReal}\0${npmRootsKey(npmRoots)}\0${resolvedCacheDir}`;
  const pending = inflight.get(key);
  if (pending) return pending;

  const run = compileUncached(pluginId, rootReal, moduleRef, resolvedCacheDir, key, npmRoots).finally(() => {
    inflight.delete(key);
  });
  inflight.set(key, run);
  return run;
}

async function compileUncached(
  pluginId: string,
  rootReal: string,
  moduleRef: string,
  cacheDir: string,
  memKey: string,
  npmRoots: ReadonlyArray<ClientNpmRoot>,
): Promise<ClientCompileResult> {
  const entryReal = assertEntryInsideRoot(pluginId, rootReal, moduleRef);
  const memHit = lookupMemoryCache(memKey, rootReal);
  if (memHit) return memHit;

  const stagingDir = join(cacheDir, 'plugin-staging', safeDirName(pluginId));
  const baseName = safeFileName(moduleRef);
  const depsListPath = join(stagingDir, `${baseName}.deps.json`);
  const tryDiskHit = () => {
    const hit = readCachedResult(stagingDir, depsListPath, rootReal, moduleRef, npmRoots);
    if (hit) recordMemoryCache(memKey, rootReal, hit.list, hit.result);
    return hit?.result;
  };

  const diskHit = tryDiskHit();
  if (diskHit) return diskHit;

  return await withCrossProcessFileLock(
    join(stagingDir, `.${baseName}.compile.lock`),
    async () => {
      const hitAfterLock = tryDiskHit();
      if (hitAfterLock) return hitAfterLock;
      const built = await compileClientBundle({ pluginId, rootReal, entryReal, moduleRef, stagingDir, npmRoots });
      return await persistCompiledBundle({
        stagingDir,
        baseName,
        depsListPath,
        memKey,
        pluginId,
        rootReal,
        list: built.list,
        mainJs: built.mainJs,
        entryExports: built.entryExports,
        chunks: built.chunks,
      });
    },
    { waitMs: 60_000, pollMs: 25, settleGraceMs: 2_000 },
  );
}
