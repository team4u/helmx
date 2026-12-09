/**
 * Test-only Node chunk bridge (never loaded or mutated on production compilation paths).
 *
 * In the browser, `@helmx/web`'s loader installs `globalThis.__helmx_import_chunk` to fetch chunks
 * over HTTP; Hub only compiles artifacts and never executes them. Tests that compile and evaluate
 * split artifacts in the same Node process call `installNodeChunkBridge(dirs)` to install a Node
 * bridge that resolves chunks from either `plugin-staging` cache directories or prebuilt `dist-client`
 * directories (`manifest.json`), evaluating them via `data:` dynamic imports. When omitted, calling
 * `__helmx_import_chunk` fails loudly with `ReferenceError` rather than silently falling back.
 *
 * Repeated calls replace the lookup roots and in-memory chunk cache wholesale.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HelmxError, PREBUILT_CLIENT_MANIFEST_FILE, assertPrebuiltClientManifest } from '@helmx/protocol';
import { readPrebuiltClientBundle } from '@helmx/env-io';
import { moduleArtifactDir } from './client-cache.js';
import { safeDirName } from './client-paths.js';

/**
 * Reads one chunk of a module from a prebuilt-layout directory (`dist-client/` or a cached source compile):
 * the manifest must declare the module with the expected content hash and the chunk name; anything else
 * (no manifest, other module, other hash) simply means "not here" so the caller can try the next root.
 */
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
    if (entry === undefined || entry.contentHash !== contentHash || !(entry.chunks ?? []).includes(chunkName)) return undefined;
    return readPrebuiltClientBundle(prebuiltDir, moduleRef, chunkName, pluginId).code;
  } catch (err) {
    if (err instanceof HelmxError || err instanceof SyntaxError) return undefined;
    throw err;
  }
}

/**
 * Installs the Node chunk bridge on `globalThis`:
 * - `__helmx_node_chunk_lookup`: resolves chunk JS code across `dirs` in order; each dir is either a
 *   prebuilt `dist-client/` directory or a cache root holding `plugin-staging/<pluginId>/<moduleRef>/`;
 * - `__helmx_import_chunk`: evaluates prerequisite chunks in topological order before importing
 *   the requested chunk, deduplicating concurrent/repeated loads.
 */
export function installNodeChunkBridge(dirs: readonly string[]): void {
  const roots = [...dirs];
  const g = globalThis as Record<string, unknown>;
  const lookup = (
    pluginId: string,
    moduleRef: string,
    contentHash: string,
    chunkName: string,
  ): string | undefined => {
    for (const dir of roots) {
      const staged = readChunkFromPrebuiltDir(moduleArtifactDir(join(dir, 'plugin-staging', safeDirName(pluginId)), moduleRef), moduleRef, contentHash, chunkName, pluginId);
      if (staged !== undefined) return staged;
      const prebuilt = readChunkFromPrebuiltDir(dir, moduleRef, contentHash, chunkName, pluginId);
      if (prebuilt !== undefined) return prebuilt;
    }
    return undefined;
  };
  g.__helmx_node_chunk_lookup = lookup;
  const nodeChunkCache = new Map<string, Promise<Record<string, unknown>>>();
  g.__helmx_import_chunk = async (
    pluginId: string,
    moduleRef: string,
    contentHash: string,
    chunkName: string,
    preloads: string[] = [],
  ): Promise<Record<string, unknown>> => {
    for (const p of preloads) {
      await loadSingleNodeChunk(lookup, pluginId, moduleRef, contentHash, p, nodeChunkCache);
    }
    return await loadSingleNodeChunk(lookup, pluginId, moduleRef, contentHash, chunkName, nodeChunkCache);
  };
}

async function loadSingleNodeChunk(
  lookup: (pluginId: string, moduleRef: string, contentHash: string, chunkName: string) => string | undefined,
  pluginId: string,
  moduleRef: string,
  contentHash: string,
  chunkName: string,
  cache: Map<string, Promise<Record<string, unknown>>>,
): Promise<Record<string, unknown>> {
  const key = `${pluginId}\0${moduleRef}\0${contentHash}\0${chunkName}`;
  const pending = cache.get(key);
  if (pending !== undefined) return pending;
  const run = (async () => {
    const code = lookup(pluginId, moduleRef, contentHash, chunkName);
    if (code === undefined) {
      throw new HelmxError(
        'client_chunk_not_found',
        `Chunk ${chunkName} for plugin ${pluginId} was not found in Node lookup directories`,
        404,
      );
    }
    const dataUrl = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
    return (await import(/* @vite-ignore */ dataUrl)) as Record<string, unknown>;
  })().catch((err: unknown) => {
    cache.delete(key);
    throw err;
  });
  cache.set(key, run);
  return run;
}
