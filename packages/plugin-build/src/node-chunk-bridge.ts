/**
 * Test-only Node chunk bridge: resolves split chunks from `plugin-staging` cache or prebuilt
 * `dist-client` directories via `data:` dynamic imports on `globalThis.__helmx_import_chunk`.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HelmxError, PREBUILT_CLIENT_MANIFEST_FILE, assertPrebuiltClientManifest } from '@helmx/protocol';
import { readPrebuiltClientBundle } from '@helmx/env-io';
import { moduleArtifactDir } from './client-cache.js';
import { safeDirName } from './client-paths.js';

function readChunkFromPrebuiltDir(
  prebuiltDir: string,
  moduleRef: string,
  contentHash: string,
  chunkName: string,
  pluginId: string,
): string | undefined {
  const manifestPath = join(prebuiltDir, PREBUILT_CLIENT_MANIFEST_FILE);
  if (!existsSync(manifestPath)) return undefined;
  try {
    const manifest = assertPrebuiltClientManifest(JSON.parse(readFileSync(manifestPath, 'utf8')), prebuiltDir);
    const entry = manifest.modules[moduleRef];
    if (!entry || entry.contentHash !== contentHash || !(entry.chunks ?? []).includes(chunkName)) return undefined;
    return readPrebuiltClientBundle(prebuiltDir, moduleRef, chunkName, pluginId).code;
  } catch (err) {
    if (err instanceof HelmxError || err instanceof SyntaxError) return undefined;
    throw err;
  }
}

export function installNodeChunkBridge(dirs: readonly string[]): void {
  const roots = [...dirs];
  const g = globalThis as Record<string, unknown>;
  const lookup = (pluginId: string, moduleRef: string, contentHash: string, chunkName: string): string | undefined => {
    for (const dir of roots) {
      const staged = readChunkFromPrebuiltDir(
        moduleArtifactDir(join(dir, 'plugin-staging', safeDirName(pluginId)), moduleRef),
        moduleRef,
        contentHash,
        chunkName,
        pluginId,
      );
      if (staged !== undefined) return staged;
      const prebuilt = readChunkFromPrebuiltDir(dir, moduleRef, contentHash, chunkName, pluginId);
      if (prebuilt !== undefined) return prebuilt;
    }
    return undefined;
  };
  g.__helmx_node_chunk_lookup = lookup;

  const cache = new Map<string, Promise<Record<string, unknown>>>();
  const loadOne = (pluginId: string, moduleRef: string, contentHash: string, chunkName: string) => {
    const key = `${pluginId}\0${moduleRef}\0${contentHash}\0${chunkName}`;
    const pending = cache.get(key);
    if (pending) return pending;
    const run = (async () => {
      const code = lookup(pluginId, moduleRef, contentHash, chunkName);
      if (code === undefined) {
        throw new HelmxError(
          'client_chunk_not_found',
          `Chunk ${chunkName} for plugin ${pluginId} was not found in Node lookup directories`,
          404,
        );
      }
      return (await import(/* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`)) as Record<string, unknown>;
    })().catch((err: unknown) => {
      cache.delete(key);
      throw err;
    });
    cache.set(key, run);
    return run;
  };

  g.__helmx_import_chunk = async (
    pluginId: string,
    moduleRef: string,
    contentHash: string,
    chunkName: string,
    preloads: string[] = [],
  ): Promise<Record<string, unknown>> => {
    for (const p of preloads) await loadOne(pluginId, moduleRef, contentHash, p);
    return await loadOne(pluginId, moduleRef, contentHash, chunkName);
  };
}
