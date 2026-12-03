/**
 * Prebuilt plugin client directory reader (`dist-client/`): validates `manifest.json`, resolves
 * every declared entry/chunk file with strict containment (regular files inside the realpath'd
 * root; symlink escapes and dangling symlinks reject explicitly), and materializes plaintext /
 * gzip bundles. Pure `node:fs` over the browser-safe `PrebuiltClientManifest` contract.
 *
 * Shared by the Hub host (`@helmx/kernel` `UiRegistry`, which serves prebuilt modules) and the
 * external plugin management implementation (`@helmx/plugin-build` loader / doctor, which verify
 * declared prebuilt directories without a live host), so neither consumer depends on the other.
 */
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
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

/** Result of reading and validating a prebuilt `dist-client/manifest.json`. */
export interface LoadedPrebuiltClientManifest {
  rootReal: string;
  manifest: PrebuiltClientManifest;
}

function resolvePrebuiltFileSafe(
  rootReal: string,
  prebuiltDir: string,
  relPath: string,
  label: string,
  pluginId: string,
): string {
  const candidate = resolve(rootReal, relPath);
  let real: string;
  try {
    real = realpathSync(candidate);
  } catch {
    let isSymlink = false;
    try {
      isSymlink = lstatSync(candidate).isSymbolicLink();
    } catch {
      // ENOENT
    }
    throw new HelmxError(
      'prebuilt_client_invalid',
      `Prebuilt client ${label} file ${isSymlink ? 'is a dangling symlink' : 'is missing'} for plugin ${pluginId}: ${relPath}`,
      400,
      { pluginId, prebuiltDir, relPath },
    );
  }
  const rel = relative(rootReal, real);
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new HelmxError(
      'client_module_out_of_root',
      `Prebuilt client ${label} escapes prebuiltClientDir (${prebuiltDir}): ${relPath}`,
      400,
      { pluginId, prebuiltDir, relPath },
    );
  }
  let stat;
  try {
    stat = statSync(real);
  } catch {
    throw new HelmxError(
      'prebuilt_client_invalid',
      `Prebuilt client ${label} file cannot be read for plugin ${pluginId}: ${relPath}`,
      400,
      { pluginId, prebuiltDir, relPath },
    );
  }
  if (!stat.isFile()) {
    throw new HelmxError(
      'prebuilt_client_invalid',
      `Prebuilt client ${label} is not a regular file for plugin ${pluginId}: ${relPath}`,
      400,
      { pluginId, prebuiltDir, relPath },
    );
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
  const gzCandidate = resolve(rootReal, gzRel);
  try {
    lstatSync(gzCandidate);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new HelmxError(
      'prebuilt_client_invalid',
      `Prebuilt client ${label}.gz stat failed for plugin ${pluginId}: ${err instanceof Error ? err.message : String(err)}`,
      400,
      { pluginId, prebuiltDir, relPath: gzRel },
    );
  }
  return resolvePrebuiltFileSafe(rootReal, prebuiltDir, gzRel, `${label}.gz`, pluginId);
}

/**
 * Read and strictly validate `manifest.json` inside a plugin's prebuilt `dist-client` directory.
 * Rejects missing directories, symlink escapes out of `prebuiltDir`, corrupt JSON, and schema violations.
 */
export function readPrebuiltClientManifest(
  prebuiltDir: string,
  pluginId = 'prebuilt',
): LoadedPrebuiltClientManifest {
  let rootStat;
  try {
    rootStat = statSync(prebuiltDir);
  } catch {
    throw new HelmxError(
      'prebuilt_client_invalid',
      `Prebuilt client directory does not exist for plugin ${pluginId}: ${prebuiltDir}`,
      400,
      { pluginId, prebuiltDir },
    );
  }
  if (!rootStat.isDirectory()) {
    throw new HelmxError(
      'prebuilt_client_invalid',
      `Prebuilt client directory is not a directory for plugin ${pluginId}: ${prebuiltDir}`,
      400,
      { pluginId, prebuiltDir },
    );
  }
  const rootReal = realpathSync(prebuiltDir);
  const manifestReal = resolvePrebuiltFileSafe(
    rootReal,
    prebuiltDir,
    PREBUILT_CLIENT_MANIFEST_FILE,
    PREBUILT_CLIENT_MANIFEST_FILE,
    pluginId,
  );
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(manifestReal, 'utf-8'));
  } catch (err) {
    throw new HelmxError(
      'prebuilt_client_invalid',
      `Prebuilt client manifest JSON parse failed in ${prebuiltDir}: ${err instanceof Error ? err.message : String(err)}`,
      400,
      { pluginId, prebuiltDir },
    );
  }
  return { rootReal, manifest: assertPrebuiltClientManifest(raw, prebuiltDir) };
}

export interface VerifiedPrebuiltEntry {
  entry: PrebuiltClientModuleEntry;
  entryReal: string;
  entryGzReal?: string;
  chunkPaths: Map<string, { real: string; gzReal?: string }>;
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
    throw new HelmxError(
      'prebuilt_client_invalid',
      `Prebuilt client manifest for plugin ${pluginId} does not contain declared module ${moduleRef}`,
      404,
      { pluginId, prebuiltDir, module: moduleRef },
    );
  }
  const entryReal = resolvePrebuiltFileSafe(
    rootReal,
    prebuiltDir,
    entry.entryFile,
    `entryFile(${moduleRef})`,
    pluginId,
  );
  const entryGzReal = resolveOptionalPrebuiltGzipSafe(
    rootReal,
    prebuiltDir,
    entry.entryFile,
    `entryFile(${moduleRef})`,
    pluginId,
  );
  const chunkPaths = new Map<string, { real: string; gzReal?: string }>();
  for (const chunkName of entry.chunks ?? []) {
    const chunkRel = prebuiltChunkFileName(entry.entryFile, chunkName, pluginId);
    const real = resolvePrebuiltFileSafe(rootReal, prebuiltDir, chunkRel, `chunk(${chunkName})`, pluginId);
    const gzReal = resolveOptionalPrebuiltGzipSafe(
      rootReal,
      prebuiltDir,
      chunkRel,
      `chunk(${chunkName})`,
      pluginId,
    );
    chunkPaths.set(chunkName, { real, gzReal });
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
      throw new HelmxError(
        'client_chunk_not_found',
        `plugin ${pluginId} module ${moduleRef} did not generate chunk: ${chunk}`,
        404,
        { pluginId, prebuiltDir, module: moduleRef, chunk },
      );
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
    const chunkCache = new Map<string, { code: string; gzipped?: Uint8Array }>();
    for (const [chunkName, target] of chunkPaths) {
      Object.defineProperty(chunks, chunkName, {
        enumerable: true,
        configurable: true,
        get: () => {
          const cached = chunkCache.get(chunkName);
          if (cached) return cached;
          const payload: { code: string; gzipped?: Uint8Array } = {
            code: readFileSync(target.real, 'utf-8'),
            ...(target.gzReal !== undefined ? { gzipped: readFileSync(target.gzReal) } : {}),
          };
          chunkCache.set(chunkName, payload);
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

/**
 * Pure file reader for prebuilt `dist-client` bundles (zero `esbuild` dependency).
 * Validates `manifest.json` schema, containment inside `prebuiltDir`, and backing file presence.
 */
export function readPrebuiltClientBundle(
  prebuiltDir: string,
  moduleRef: string,
  chunk?: string,
  pluginId = 'prebuilt',
): PluginClientBundle {
  assertModuleRefShape(pluginId, moduleRef);
  if (chunk !== undefined) {
    assertPrebuiltChunkName(pluginId, chunk);
  }
  const { rootReal, manifest } = readPrebuiltClientManifest(prebuiltDir, pluginId);
  const verified = assertPrebuiltEntryIntegrity(rootReal, prebuiltDir, moduleRef, manifest, pluginId);
  return materializePrebuiltBundle(prebuiltDir, moduleRef, verified, chunk, pluginId);
}

/**
 * Validates `manifest.json` and every declared entry/chunk file inside a prebuilt `dist-client` directory.
 */
export function verifyPrebuiltClientDir(prebuiltDir: string, pluginId = 'prebuilt'): LoadedPrebuiltClientManifest {
  const loaded = readPrebuiltClientManifest(prebuiltDir, pluginId);
  for (const moduleRef of Object.keys(loaded.manifest.modules)) {
    assertPrebuiltEntryIntegrity(loaded.rootReal, prebuiltDir, moduleRef, loaded.manifest, pluginId);
  }
  return loaded;
}
