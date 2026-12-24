/**
 * Prebuilt plugin `dist-client/` directory reader with strict containment and manifest validation.
 */
import { lstatSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import {
  HelmxError,
  PREBUILT_CLIENT_MANIFEST_FILE,
  assertModuleRefShape,
  assertPrebuiltChunkName,
  assertPrebuiltClientManifest,
  prebuiltChunkFileName,
  type PluginClientBundle,
  type PrebuiltClientManifest,
  type PrebuiltClientModuleEntry,
} from '@helmx/protocol';
import { nativeRealpathSync } from './path-containment.js';

export interface LoadedPrebuiltClientManifest {
  rootReal: string;
  manifest: PrebuiltClientManifest;
}

export interface VerifiedPrebuiltEntry {
  entry: PrebuiltClientModuleEntry;
  entryReal: string;
  entryGzReal?: string;
  chunkPaths: Map<string, { real: string; gzReal?: string }>;
}

const prebuiltErr = (code: string, message: string, details: Record<string, unknown>, status = 400): HelmxError =>
  new HelmxError(code, message, status, details);

function resolvePrebuiltFileSafe(
  rootReal: string,
  prebuiltDir: string,
  relPath: string,
  label: string,
  pluginId: string,
): string {
  const details = { pluginId, prebuiltDir, relPath };
  const candidate = resolve(rootReal, relPath);
  let real: string;
  try {
    real = nativeRealpathSync(candidate);
  } catch {
    let isSymlink = false;
    try { isSymlink = lstatSync(candidate).isSymbolicLink(); } catch { /* ENOENT */ }
    throw prebuiltErr('prebuilt_client_invalid', `Prebuilt client ${label} file ${isSymlink ? 'is a dangling symlink' : 'is missing'} for plugin ${pluginId}: ${relPath}`, details);
  }
  const rel = relative(rootReal, real);
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw prebuiltErr('client_module_out_of_root', `Prebuilt client ${label} escapes prebuiltClientDir (${prebuiltDir}): ${relPath}`, details);
  }
  let stat;
  try {
    stat = statSync(real);
  } catch {
    throw prebuiltErr('prebuilt_client_invalid', `Prebuilt client ${label} file cannot be read for plugin ${pluginId}: ${relPath}`, details);
  }
  if (!stat.isFile()) {
    throw prebuiltErr('prebuilt_client_invalid', `Prebuilt client ${label} is not a regular file for plugin ${pluginId}: ${relPath}`, details);
  }
  return real;
}

function resolveOptionalPrebuiltGzipSafe(
  rootReal: string,
  prebuiltDir: string,
  relPath: string,
  label: string,
  pluginId: string,
): string | undefined {
  const gzRel = `${relPath}.gz`;
  try {
    lstatSync(resolve(rootReal, gzRel));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw prebuiltErr('prebuilt_client_invalid', `Prebuilt client ${label}.gz stat failed for plugin ${pluginId}: ${err instanceof Error ? err.message : String(err)}`, { pluginId, prebuiltDir, relPath: gzRel });
  }
  return resolvePrebuiltFileSafe(rootReal, prebuiltDir, gzRel, `${label}.gz`, pluginId);
}

/** Read and strictly validate `manifest.json` inside a plugin's prebuilt `dist-client` directory. */
export function readPrebuiltClientManifest(prebuiltDir: string, pluginId = 'prebuilt'): LoadedPrebuiltClientManifest {
  let rootStat;
  try {
    rootStat = statSync(prebuiltDir);
  } catch {
    throw prebuiltErr('prebuilt_client_invalid', `Prebuilt client directory does not exist for plugin ${pluginId}: ${prebuiltDir}`, { pluginId, prebuiltDir });
  }
  if (!rootStat.isDirectory()) {
    throw prebuiltErr('prebuilt_client_invalid', `Prebuilt client directory is not a directory for plugin ${pluginId}: ${prebuiltDir}`, { pluginId, prebuiltDir });
  }
  const rootReal = nativeRealpathSync(prebuiltDir);
  const manifestReal = resolvePrebuiltFileSafe(rootReal, prebuiltDir, PREBUILT_CLIENT_MANIFEST_FILE, PREBUILT_CLIENT_MANIFEST_FILE, pluginId);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(manifestReal, 'utf-8'));
  } catch (err) {
    throw prebuiltErr('prebuilt_client_invalid', `Prebuilt client manifest JSON parse failed in ${prebuiltDir}: ${err instanceof Error ? err.message : String(err)}`, { pluginId, prebuiltDir });
  }
  return { rootReal, manifest: assertPrebuiltClientManifest(raw, prebuiltDir) };
}

export function assertPrebuiltEntryIntegrity(
  rootReal: string,
  prebuiltDir: string,
  moduleRef: string,
  manifest: PrebuiltClientManifest,
  pluginId: string,
): VerifiedPrebuiltEntry {
  const entry = manifest.modules[moduleRef];
  if (!entry) {
    throw prebuiltErr('prebuilt_client_invalid', `Prebuilt client manifest for plugin ${pluginId} does not contain declared module ${moduleRef}`, { pluginId, prebuiltDir, module: moduleRef }, 404);
  }
  const entryLabel = `entryFile(${moduleRef})`;
  const entryReal = resolvePrebuiltFileSafe(rootReal, prebuiltDir, entry.entryFile, entryLabel, pluginId);
  const entryGzReal = resolveOptionalPrebuiltGzipSafe(rootReal, prebuiltDir, entry.entryFile, entryLabel, pluginId);
  const chunkPaths = new Map<string, { real: string; gzReal?: string }>();
  for (const chunkName of entry.chunks ?? []) {
    const chunkRel = prebuiltChunkFileName(entry.entryFile, chunkName, pluginId);
    const chunkLabel = `chunk(${chunkName})`;
    chunkPaths.set(chunkName, {
      real: resolvePrebuiltFileSafe(rootReal, prebuiltDir, chunkRel, chunkLabel, pluginId),
      gzReal: resolveOptionalPrebuiltGzipSafe(rootReal, prebuiltDir, chunkRel, chunkLabel, pluginId),
    });
  }
  return { entry, entryReal, entryGzReal, chunkPaths };
}

export function materializePrebuiltBundle(
  prebuiltDir: string,
  moduleRef: string,
  verified: VerifiedPrebuiltEntry,
  chunk: string | undefined,
  pluginId: string,
): PluginClientBundle {
  const { entry, entryReal, entryGzReal, chunkPaths } = verified;
  if (chunk !== undefined) {
    const target = chunkPaths.get(chunk);
    if (!target) {
      throw prebuiltErr('client_chunk_not_found', `plugin ${pluginId} module ${moduleRef} did not generate chunk: ${chunk}`, { pluginId, prebuiltDir, module: moduleRef, chunk }, 404);
    }
    return {
      code: readFileSync(target.real, 'utf-8'),
      contentHash: entry.contentHash,
      gzipped: target.gzReal !== undefined ? readFileSync(target.gzReal) : undefined,
      exports: [],
    };
  }
  let chunks: Record<string, { code: string; gzipped?: Uint8Array }> | undefined;
  if (chunkPaths.size > 0) {
    chunks = {};
    const cache = new Map<string, { code: string; gzipped?: Uint8Array }>();
    for (const [chunkName, target] of chunkPaths) {
      Object.defineProperty(chunks, chunkName, {
        enumerable: true,
        configurable: true,
        get: () => {
          let payload = cache.get(chunkName);
          if (!payload) {
            payload = {
              code: readFileSync(target.real, 'utf-8'),
              ...(target.gzReal !== undefined ? { gzipped: readFileSync(target.gzReal) } : {}),
            };
            cache.set(chunkName, payload);
          }
          return payload;
        },
      });
    }
  }
  return {
    code: readFileSync(entryReal, 'utf-8'),
    contentHash: entry.contentHash,
    gzipped: entryGzReal !== undefined ? readFileSync(entryGzReal) : undefined,
    exports: [...entry.exports],
    ...(chunks ? { chunks } : {}),
  };
}

/** Pure file reader for prebuilt `dist-client` bundles (zero `esbuild` dependency). */
export function readPrebuiltClientBundle(
  prebuiltDir: string,
  moduleRef: string,
  chunk?: string,
  pluginId = 'prebuilt',
): PluginClientBundle {
  assertModuleRefShape(pluginId, moduleRef);
  if (chunk !== undefined) assertPrebuiltChunkName(pluginId, chunk);
  const { rootReal, manifest } = readPrebuiltClientManifest(prebuiltDir, pluginId);
  return materializePrebuiltBundle(prebuiltDir, moduleRef, assertPrebuiltEntryIntegrity(rootReal, prebuiltDir, moduleRef, manifest, pluginId), chunk, pluginId);
}

/** Validate `manifest.json` and every declared entry/chunk file inside `prebuiltDir`. */
export function verifyPrebuiltClientDir(prebuiltDir: string, pluginId = 'prebuilt'): LoadedPrebuiltClientManifest {
  const loaded = readPrebuiltClientManifest(prebuiltDir, pluginId);
  for (const moduleRef of Object.keys(loaded.manifest.modules)) {
    assertPrebuiltEntryIntegrity(loaded.rootReal, prebuiltDir, moduleRef, loaded.manifest, pluginId);
  }
  return loaded;
}
