#!/usr/bin/env node
/**
 * Build asset completion & incremental frontend precompilation:
 * 1. Syncs src/<name>/client or a flat client.tsx and adjacent styles to dist/<name>/client;
 * 2. Precompiles every built-in UI plugin's declared client modules into dist/<name>/dist-client/
 *    (manifest.json + hashed entry/chunks + pre-gzipped .gz files) via @helmx/plugin-build so
 *    runtime hosts and @helmx/payload require zero esbuild or mermaid runtime dependencies.
 *
 * Two-layer incremental fingerprint cache (SCHEMA_VERSION = 3):
 * - Layer 1 (Fast Path): verifies `backendDiscoveryHash` (dist/index.js, dist/asset-paths.js,
 *   dist/contracts.js, and dist/<name>.js / dist/<name>/**.js), `clientPluginDirs`, per-plugin
 *   build fingerprints, and on-disk dist-client manifests/sizes — skipping `import('dist/index.js')`
 *   and `@helmx/plugin-build` (esbuild) completely when unchanged.
 * - Layer 2 (Slow Path): when backend JS changed, imports `dist/index.js` and re-extracts live
 *   `refs` per plugin, then evaluates each plugin's build fingerprint:
 *   - Shared build inputs: dependency fields of `packages/plugins/package.json` (ignoring version/meta),
 *     `copy-plugin-clients.mjs`, `packages/plugin-build/dist/**.{js,mjs,cjs}`,
 *     `packages/protocol/dist/{plugin-build,plugin-config-schema,ui}.js`, and `pnpm-lock.yaml`.
 *   - Per-plugin build inputs: client source files, live `refs`, and `dist/<name>.js` ONLY for
 *     plugins using source-mode `npmDependencies` (e.g. `builtin:mermaid`).
 *   - Unchanged plugins stay cached even if unrelated backend files or protocol DTOs changed; changed
 *     plugins wipe dist-client BEFORE re-calling factory() and compile in parallel via esbuild.
 * - Passing --force or setting HELMX_CLEAN_DIST=1 bypasses the cache and rebuilds all plugins.
 */
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  PREBUILT_CLIENT_DIR_NAME,
  PREBUILT_CLIENT_MANIFEST_FILE,
  UI_CLIENT_REF_FIELDS,
  assertPrebuiltClientManifest,
  clientNpmRootsOf,
  prebuiltChunkFileName,
  resolvePluginConfig,
} from '@helmx/protocol';
import {
  IGNORED_FILE_NAMES,
  collectFilesSorted,
  compareAscii,
  hashDirectoryInto,
  hashFileInto,
  isRealDirectory,
  isRegularFile,
} from '../../../scripts/lib/fs-hash.mjs';
import { hasFlatPluginClient, isFlatPluginClientFile } from '../../../scripts/lib/prune-dist.mjs';
import {
  resolveSharedCasRoot,
  restoreDirectoryFromCas,
  saveDirectoryToCas,
} from '../../../scripts/lib/shared-cas.mjs';
import { withFlight } from '../../../scripts/lib/singleflight.mjs';
import { withWorkBudget } from '../../../scripts/lib/worktree-concurrency.mjs';

const SCHEMA_VERSION = 3;
const PACKAGE_DEP_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies', 'overrides'];

const defaultPkgRoot = resolve(import.meta.dirname, '..');

function hashDependencyPackageJsonInto(hash, label, absPath) {
  if (!isRegularFile(absPath)) {
    hash.update(`missing:${label}\0`);
    return;
  }
  try {
    const parsed = JSON.parse(readFileSync(absPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      hashFileInto(hash, label, absPath);
      return;
    }
    const depsOnly = {};
    for (const field of PACKAGE_DEP_FIELDS) {
      const value = parsed[field];
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const sorted = {};
      for (const k of Object.keys(value).sort(compareAscii)) {
        sorted[k] = value[k];
      }
      depsOnly[field] = sorted;
    }
    const serialized = JSON.stringify(depsOnly);
    hash.update(`pkg-deps:${label}:${Buffer.byteLength(serialized, 'utf8')}\0${serialized}\0`);
  } catch {
    hashFileInto(hash, label, absPath);
  }
}

const flatClientFile = (entry) => entry.isFile() && isFlatPluginClientFile(entry.name);

/**
 * Mirrors `srcDir` into `destDir` incrementally: copies only new or byte-changed files and removes
 * stale files/directories that no longer exist in `srcDir`.
 * @param {string} srcDir
 * @param {string} destDir
 * @param {(entry: import('node:fs').Dirent) => boolean} [include]
 */
function syncClientDir(srcDir, destDir, include = () => true) {
  mkdirSync(destDir, { recursive: true });
  const srcEntries = new Map(
    readdirSync(srcDir, { withFileTypes: true })
      .filter((e) => !IGNORED_FILE_NAMES.has(e.name) && include(e))
      .map((e) => [e.name, e]),
  );

  for (const existing of readdirSync(destDir, { withFileTypes: true })) {
    const match = srcEntries.get(existing.name);
    const destPath = join(destDir, existing.name);
    if (!match || match.isDirectory() !== existing.isDirectory() || existing.isSymbolicLink()) {
      rmSync(destPath, { recursive: true, force: true });
    }
  }

  for (const [name, ent] of [...srcEntries.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const srcPath = join(srcDir, name);
    const destPath = join(destDir, name);
    if (ent.isDirectory()) {
      syncClientDir(srcPath, destPath);
    } else if (ent.isFile()) {
      if (isRegularFile(destPath)) {
        const srcBytes = readFileSync(srcPath);
        const destBytes = readFileSync(destPath);
        if (srcBytes.equals(destBytes)) continue;
      }
      copyFileSync(srcPath, destPath);
    }
  }
}

function makeNoopProxy() {
  const fn = () => {};
  const proxy = new Proxy(fn, {
    get(_target, prop) {
      if (prop === 'then') return undefined;
      return proxy;
    },
    apply() {
      return proxy;
    },
  });
  return proxy;
}

function captureClientRefs(def, pkgRoot) {
  const refs = [...(def.clientEntries ?? [])];
  let configState = {};
  const docStub = { get: () => ({}), set: () => {}, update: () => {}, flush: async () => {}, onChange: () => () => {} };
  const kvStub = { get: () => undefined, set: () => {}, delete: () => false, list: () => ({ items: [] }), clear: () => {}, flush: async () => {} };
  const uiProxy = new Proxy(
    {},
    {
      get(_t, _surface) {
        return (spec) => {
          for (const field of UI_CLIENT_REF_FIELDS) {
            const ref = spec?.[field];
            if (ref && typeof ref === 'object') refs.push({ module: String(ref.module ?? ''), export: String(ref.export ?? '') });
          }
        };
      },
    },
  );
  const noop = makeNoopProxy();
  const baseCtx = {
    pluginId: def.id,
    dataDir: pkgRoot,
    ui: uiProxy,
    doc: () => docStub,
    sessionDoc: () => docStub,
    kv: () => kvStub,
    configSchema: (schema) => {
      configState = resolvePluginConfig(schema, {});
    },
    getConfig: () => configState,
    onConfigChanged: () => () => {},
    host: noop,
  };
  const ctx = new Proxy(baseCtx, {
    get(target, prop) {
      if (prop in target) return target[prop];
      return noop;
    },
  });
  def.definePlugin(ctx);
  return refs;
}

/**
 * Computes a shared SHA-256 digest of workspace-wide build inputs that affect compiled client
 * bundles (hashed once per run and mixed into each plugin's build fingerprint).
 */
export function computeSharedInputsHash(options = {}) {
  const pkgRoot = resolve(options.pkgRoot ?? defaultPkgRoot);
  const repoRoot = resolve(options.repoRoot ?? resolve(pkgRoot, '../..'));
  const scriptPath = options.scriptPath ?? import.meta.filename;

  const hash = createHash('sha256');
  hash.update(`plugin-clients-shared-schema:${SCHEMA_VERSION}\0`);
  hashDependencyPackageJsonInto(hash, 'plugins/package.json:deps', join(pkgRoot, 'package.json'));
  hashFileInto(hash, 'plugins/scripts/copy-plugin-clients.mjs', scriptPath);
  hashDirectoryInto(hash, 'plugin-build/dist', join(repoRoot, 'packages/plugin-build/dist'), {
    extensions: ['.js', '.mjs', '.cjs'],
  });
  hashFileInto(hash, 'protocol/dist/plugin-build.js', join(repoRoot, 'packages/protocol/dist/plugin-build.js'));
  hashFileInto(hash, 'protocol/dist/plugin-config-schema.js', join(repoRoot, 'packages/protocol/dist/plugin-config-schema.js'));
  hashFileInto(hash, 'protocol/dist/ui.js', join(repoRoot, 'packages/protocol/dist/ui.js'));
  hashFileInto(hash, 'pnpm-lock.yaml', join(repoRoot, 'pnpm-lock.yaml'));
  return hash.digest('hex');
}

/**
 * Computes a SHA-256 digest of compiled backend plugin discovery inputs (used solely to decide
 * whether Layer 1 Fast Path may skip importing `dist/index.js`).
 */
export function computeBackendDiscoveryHash({ pkgRoot = defaultPkgRoot, clientPluginDirs = [] } = {}) {
  const distPlugins = join(resolve(pkgRoot), 'dist');
  const hash = createHash('sha256');
  hash.update(`plugin-clients-discovery-schema:${SCHEMA_VERSION}\0`);
  hashFileInto(hash, 'plugins/dist/index.js', join(distPlugins, 'index.js'));
  hashFileInto(hash, 'plugins/dist/asset-paths.js', join(distPlugins, 'asset-paths.js'));
  hashFileInto(hash, 'plugins/dist/contracts.js', join(distPlugins, 'contracts.js'));
  for (const dirName of [...clientPluginDirs].sort(compareAscii)) {
    hashFileInto(hash, `dist/${dirName}.js`, join(distPlugins, `${dirName}.js`));
    hashDirectoryInto(hash, `dist/${dirName}`, join(distPlugins, dirName), {
      skipTopLevelDirs: new Set(['client', PREBUILT_CLIENT_DIR_NAME]),
      extensions: ['.js', '.mjs', '.cjs'],
    });
  }
  return hash.digest('hex');
}

/**
 * Computes a deterministic SHA-256 build fingerprint for a single built-in plugin's prebuilt client.
 */
export function computePluginClientFingerprint({
  pkgRoot = defaultPkgRoot,
  pluginDirName,
  pluginId,
  refs,
  sharedInputsHash,
  includeEntryServerJs = false,
}) {
  const resolvedPkgRoot = resolve(pkgRoot);
  const srcPlugins = join(resolvedPkgRoot, 'src');
  const distPlugins = join(resolvedPkgRoot, 'dist');

  const hash = createHash('sha256');
  hash.update(`plugin-client-schema:${SCHEMA_VERSION}\0`);
  hash.update(`plugin:${pluginId}:${pluginDirName}\0`);
  hash.update(`shared:${sharedInputsHash}\0`);

  const sortedRefs = [...refs]
    .map((r) => `${r.module}\u001f${r.export}`)
    .sort();
  hash.update(`refs:${sortedRefs.length}\0${sortedRefs.join('\0')}\0`);

  const sourceDir = join(srcPlugins, pluginDirName);
  const clientDir = join(sourceDir, 'client');
  if (isRealDirectory(clientDir)) {
    hashDirectoryInto(hash, `src/${pluginDirName}/client`, clientDir);
  } else {
    for (const entry of readdirSync(sourceDir, { withFileTypes: true }).filter(flatClientFile).sort((a, b) => compareAscii(a.name, b.name))) {
      hashFileInto(hash, `src/${pluginDirName}/${entry.name}`, join(sourceDir, entry.name));
    }
  }
  // Plugin-level shared contracts (`src/<plugin>/<file>.ts` direct children imported by client modules via
  // the shared-contract containment rule, e.g. openui/{data,spec}-contract.ts) live outside `client/`,
  // so they must join the per-plugin fingerprint or a contract-only edit would reuse a stale dist-client bundle.
  for (const name of readdirSync(join(srcPlugins, pluginDirName)).sort(compareAscii)) {
    if (!name.endsWith('.ts') || !isRegularFile(join(srcPlugins, pluginDirName, name))) continue;
    hashFileInto(hash, `src/${pluginDirName}/${name}`, join(srcPlugins, pluginDirName, name));
  }
  if (includeEntryServerJs) {
    hashFileInto(hash, `dist/${pluginDirName}.js`, join(distPlugins, `${pluginDirName}.js`));
  }

  return hash.digest('hex');
}

/** Enumerates every file required on disk by a validated `PrebuiltClientManifest` (relative POSIX paths). */
function requiredFilesForManifest(manifest, pluginId) {
  const required = [PREBUILT_CLIENT_MANIFEST_FILE];
  for (const moduleRef of Object.keys(manifest.modules).sort()) {
    const entry = manifest.modules[moduleRef];
    required.push(entry.entryFile, `${entry.entryFile}.gz`);
    for (const chunkName of [...(entry.chunks ?? [])].sort()) {
      const chunkFile = prebuiltChunkFileName(entry.entryFile, chunkName, pluginId);
      required.push(chunkFile, `${chunkFile}.gz`);
    }
  }
  return required;
}

/**
 * Validates that `outDir` contains a valid `manifest.json` matching `refs` AND that every single
 * entry, chunk, and `.gz` file referenced by the manifest exists on disk (and matches cached sizes
 * when provided).
 */
export function verifyPrebuiltClientDir(outDir, pluginId, refs, expectedFileSizes = null) {
  const manifestPath = join(outDir, PREBUILT_CLIENT_MANIFEST_FILE);
  if (!isRegularFile(manifestPath)) {
    return { ok: false, reason: 'missing manifest.json' };
  }

  let manifest;
  try {
    const raw = JSON.parse(readFileSync(manifestPath, 'utf8'));
    manifest = assertPrebuiltClientManifest(raw, outDir);
  } catch (err) {
    return { ok: false, reason: `invalid manifest.json: ${err instanceof Error ? err.message : String(err)}` };
  }

  const expectedModules = [...new Set(refs.map((r) => r.module))].sort();
  const actualModules = Object.keys(manifest.modules).sort();
  if (
    expectedModules.length !== actualModules.length ||
    expectedModules.some((m, idx) => actualModules[idx] !== m)
  ) {
    return { ok: false, reason: 'manifest modules do not match declared client modules' };
  }

  for (const ref of refs) {
    const entry = manifest.modules[ref.module];
    if (!entry || !entry.exports.includes(ref.export)) {
      return { ok: false, reason: `manifest missing export ${ref.export} in ${ref.module}` };
    }
  }

  const requiredFiles = requiredFilesForManifest(manifest, pluginId).sort(compareAscii);
  const actualFiles = collectFilesSorted(outDir);
  if (
    actualFiles.length !== requiredFiles.length ||
    actualFiles.some((f, idx) => requiredFiles[idx] !== f)
  ) {
    return { ok: false, reason: 'prebuilt dist-client directory files do not match manifest.json' };
  }
  const fileSizes = {};
  let totalBytes = 0;
  for (const rel of requiredFiles) {
    const abs = join(outDir, rel);
    if (!isRegularFile(abs)) {
      return { ok: false, reason: `missing prebuilt artifact: ${rel}` };
    }
    const size = statSync(abs).size;
    if (expectedFileSizes && expectedFileSizes[rel] !== size) {
      return { ok: false, reason: `artifact byte size changed: ${rel}` };
    }
    fileSizes[rel] = size;
    totalBytes += size;
  }

  return { ok: true, manifest, fileSizes, totalBytes };
}

function readCacheFile(cacheFile) {
  if (!isRegularFile(cacheFile)) return { schemaVersion: SCHEMA_VERSION, plugins: {} };
  try {
    const parsed = JSON.parse(readFileSync(cacheFile, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== SCHEMA_VERSION) {
      return { schemaVersion: SCHEMA_VERSION, plugins: {} };
    }
    if (!parsed.plugins || typeof parsed.plugins !== 'object' || Array.isArray(parsed.plugins)) {
      return { schemaVersion: SCHEMA_VERSION, plugins: {} };
    }
    return parsed;
  } catch {
    return { schemaVersion: SCHEMA_VERSION, plugins: {} };
  }
}

function writeCacheFileAtomic(cacheFile, data) {
  mkdirSync(dirname(cacheFile), { recursive: true });
  const tmpFile = `${cacheFile}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpFile, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  renameSync(tmpFile, cacheFile);
}

/**
 * Copies plugin client sources and incrementally precompiles each built-in UI plugin's
 * `dist-client/` directory.
 */
export async function copyAndPrebuildPluginClients(options = {}) {
  const pkgRoot = resolve(options.pkgRoot ?? defaultPkgRoot);
  const repoRoot = resolve(options.repoRoot ?? resolve(pkgRoot, '../..'));
  const srcPlugins = join(pkgRoot, 'src');
  const distPlugins = join(pkgRoot, 'dist');
  const env = options.env ?? process.env;
  const argv = options.argv ?? [];
  const force =
    options.force === true || argv.includes('--force') || argv.includes('-f') || env.HELMX_CLEAN_DIST === '1';
  const quiet = options.quiet === true;
  const casRoot = options.casRoot !== undefined && env.HELMX_SHARED_CAS !== '0'
    ? options.casRoot
    : resolveSharedCasRoot(repoRoot, env);
  const cacheFile = resolve(
    options.cacheFile ??
      join(repoRoot, 'node_modules', '.cache', 'helmx-build', 'plugin-clients-fingerprint.json'),
  );
  const flightRoot = force || env.CI === 'true' || env.CI === '1' ? null : casRoot;

  if (!existsSync(distPlugins)) {
    throw new Error(`[plugins] ${distPlugins} is missing; run the tsc build first`);
  }

  // Step 1: Mirror each plugin's client files into dist/<name>/client without wiping valid
  // dist-client/ bundles (wiping happens selectively on cache miss or force), and prune stale
  // dist/<deleted>/client, dist/<deleted>/dist-client, or orphaned dist/<deleted> directories.
  const clientPluginDirs = [];
  let copied = 0;
  for (const entry of readdirSync(srcPlugins, { withFileTypes: true }).sort((a, b) => compareAscii(a.name, b.name))) {
    if (!entry.isDirectory()) continue;
    const sourceDir = join(srcPlugins, entry.name);
    const clientSrc = join(sourceDir, 'client');
    const clientDist = join(distPlugins, entry.name, 'client');
    if (isRealDirectory(clientSrc)) syncClientDir(clientSrc, clientDist);
    else if (hasFlatPluginClient(sourceDir)) syncClientDir(sourceDir, clientDist, flatClientFile);
    else continue;
    clientPluginDirs.push(entry.name);
    copied += 1;
  }

  const activeClientDirSet = new Set(clientPluginDirs);
  for (const distEntry of readdirSync(distPlugins, { withFileTypes: true })) {
    if (!distEntry.isDirectory() && !distEntry.isSymbolicLink()) continue;
    const distSubDir = join(distPlugins, distEntry.name);
    if (distEntry.isSymbolicLink()) {
      rmSync(distSubDir, { recursive: true, force: true });
      continue;
    }
    if (!activeClientDirSet.has(distEntry.name)) {
      const staleClient = join(distSubDir, 'client');
      const stalePrebuilt = join(distSubDir, PREBUILT_CLIENT_DIR_NAME);
      if (existsSync(staleClient)) rmSync(staleClient, { recursive: true, force: true });
      if (existsSync(stalePrebuilt)) rmSync(stalePrebuilt, { recursive: true, force: true });
      if (!isRealDirectory(join(srcPlugins, distEntry.name)) || readdirSync(distSubDir).length === 0) {
        if (!isRealDirectory(join(srcPlugins, distEntry.name))) {
          rmSync(distSubDir, { recursive: true, force: true });
        } else if (readdirSync(distSubDir).length === 0) {
          rmSync(distSubDir, { recursive: true, force: true });
        }
      }
    }
  }

  if (force) {
    rmSync(cacheFile, { force: true });
  }

  const priorCache = force ? { schemaVersion: SCHEMA_VERSION, plugins: {} } : readCacheFile(cacheFile);
  const sharedInputsHash = computeSharedInputsHash({ pkgRoot, repoRoot });
  const backendDiscoveryHash = computeBackendDiscoveryHash({ pkgRoot, clientPluginDirs });

  // Layer 1 (Fast Path): when backend discovery outputs and all client build fingerprints match,
  // skip loading dist/index.js and @helmx/plugin-build (esbuild) altogether.
  if (
    !force &&
    options.pluginsModule === undefined &&
    priorCache.backendDiscoveryHash === backendDiscoveryHash &&
    Array.isArray(priorCache.clientPluginDirs) &&
    priorCache.clientPluginDirs.length === clientPluginDirs.length &&
    priorCache.clientPluginDirs.every((dirName, idx) => dirName === clientPluginDirs[idx]) &&
    clientPluginDirs.length > 0
  ) {
    let allFastHit = true;
    let fastModules = 0;
    let fastBytes = 0;
    for (const dirName of clientPluginDirs) {
      const entry = priorCache.plugins?.[dirName];
      if (!entry || typeof entry.pluginId !== 'string' || !Array.isArray(entry.refs)) {
        allFastHit = false;
        break;
      }
      const fp = computePluginClientFingerprint({
        pkgRoot,
        pluginDirName: dirName,
        pluginId: entry.pluginId,
        refs: entry.refs,
        sharedInputsHash,
        includeEntryServerJs: entry.hasNpmDeps === true,
      });
      if (fp !== entry.fingerprint) {
        allFastHit = false;
        break;
      }
      const outDir = join(distPlugins, dirName, PREBUILT_CLIENT_DIR_NAME);
      const check = verifyPrebuiltClientDir(outDir, entry.pluginId, entry.refs, entry.fileSizes ?? null);
      if (!check.ok) {
        allFastHit = false;
        break;
      }
      fastModules += new Set(entry.refs.map((r) => r.module)).size;
      fastBytes += check.totalBytes;
    }
    if (allFastHit) {
      if (!quiet) {
        console.log(
          `[plugins] copied ${copied} client dirs and prebuilt ${clientPluginDirs.length} dist-client bundles (0 rebuilt, ${clientPluginDirs.length} cached; ${fastModules} modules, ${(fastBytes / 1024).toFixed(1)} KiB)`,
        );
      }
      return {
        copied,
        totalPlugins: clientPluginDirs.length,
        rebuilt: [],
        cached: [...clientPluginDirs],
        totalModules: fastModules,
        totalBytes: fastBytes,
      };
    }
  }

  const nextPluginsCache = {};

  // Layer 2 (Slow Path): load compiled plugin factories from dist/index.js, extract live refs,
  // keep cache-hit plugins intact, and compile only changed/invalid plugins in parallel.
  const entryUrl = pathToFileURL(join(distPlugins, 'index.js')).href;
  const importUrl = options.importCacheBust ? `${entryUrl}?t=${encodeURIComponent(String(options.importCacheBust))}` : entryUrl;
  const pluginsMod = options.pluginsModule ?? (await import(importUrl));

  const prebuiltDirs = new Set();
  const rebuilt = [];
  const cached = [];
  const rebuildQueue = [];
  let totalModules = 0;
  let totalBytes = 0;

  for (const [exportName, factory] of Object.entries(pluginsMod).sort(([a], [b]) => compareAscii(a, b))) {
    if (!exportName.startsWith('create') || !exportName.endsWith('Plugin') || typeof factory !== 'function') continue;

    const initialDef = factory();
    const initialRefs = captureClientRefs(initialDef, pkgRoot);
    if (initialRefs.length === 0) continue;
    if (!initialDef.clientRoot) {
      throw new Error(`[plugins] built-in plugin ${initialDef.id} (${exportName}) declared client refs without clientRoot`);
    }

    const clientDirName = basename(initialDef.clientRoot);
    const pluginDirName = clientDirName === 'client' ? basename(dirname(initialDef.clientRoot)) : clientDirName;
    const outDir = join(distPlugins, pluginDirName, PREBUILT_CLIENT_DIR_NAME);
    const cachedEntry = priorCache.plugins?.[pluginDirName];
    const hasNpmDeps =
      cachedEntry?.hasNpmDeps === true ||
      Object.keys(initialDef.npmDependencies ?? {}).length > 0;
    const fingerprint = computePluginClientFingerprint({
      pkgRoot,
      pluginDirName,
      pluginId: initialDef.id,
      refs: initialRefs,
      sharedInputsHash,
      includeEntryServerJs: hasNpmDeps,
    });

    if (!force && cachedEntry && cachedEntry.fingerprint === fingerprint) {
      const check = verifyPrebuiltClientDir(
        outDir,
        initialDef.id,
        initialRefs,
        cachedEntry.fileSizes ?? null,
      );
      if (check.ok) {
        prebuiltDirs.add(pluginDirName);
        cached.push(pluginDirName);
        const modules = [...new Set(initialRefs.map((r) => r.module))];
        totalModules += modules.length;
        totalBytes += check.totalBytes;
        nextPluginsCache[pluginDirName] = {
          pluginId: initialDef.id,
          refs: initialRefs,
          fingerprint,
          fileSizes: check.fileSizes,
          hasNpmDeps: cachedEntry.hasNpmDeps === true,
        };
        continue;
      }
    }

    // Cache miss or forced rebuild: wipe stale dist-client/ BEFORE re-invoking the plugin factory
    // so plugins like builtin:mermaid inspect source mode and attach build-time npmDependencies.
    rmSync(outDir, { recursive: true, force: true });
    const buildDef = factory();
    const buildRefs = captureClientRefs(buildDef, pkgRoot);
    if (!buildDef.clientRoot) {
      throw new Error(`[plugins] built-in plugin ${buildDef.id} (${exportName}) declared client refs without clientRoot`);
    }
    const buildHasNpmDeps = Object.keys(buildDef.npmDependencies ?? {}).length > 0;
    const buildFingerprint = computePluginClientFingerprint({
      pkgRoot,
      pluginDirName,
      pluginId: buildDef.id,
      refs: buildRefs,
      sharedInputsHash,
      includeEntryServerJs: buildHasNpmDeps,
    });
    rebuildQueue.push({ pluginDirName, outDir, buildDef, buildRefs, buildHasNpmDeps, buildFingerprint });
  }

  // Each task publishes and releases its own bundle before the batch joins. Drain peers even on error.
  const results = await Promise.allSettled(
    rebuildQueue.map(async (item) => {
      const { pluginDirName, outDir, buildDef, buildRefs, buildFingerprint } = item;
      const cas = { casRoot, namespace: 'plugin-client', key: `${pluginDirName}-${buildFingerprint}` };
      function checkInputs() {
        const current = computePluginClientFingerprint({
          pkgRoot, pluginDirName, pluginId: buildDef.id, refs: buildRefs,
          sharedInputsHash: computeSharedInputsHash({ pkgRoot, repoRoot }), includeEntryServerJs: item.buildHasNpmDeps,
        });
        if (current !== buildFingerprint) throw new Error(`[plugins] ${pluginDirName} changed during the build`);
      }
      function restore() {
        if (!restoreDirectoryFromCas({ ...cas, destDir: outDir })) return null;
        const postCheck = verifyPrebuiltClientDir(outDir, buildDef.id, buildRefs);
        if (postCheck.ok) return { item, postCheck, fromCache: true };
        rmSync(outDir, { recursive: true, force: true });
        return null;
      }

      if (!force) {
        const hit = restore();
        if (hit) return hit;
      }
      const flight = { casRoot: flightRoot, key: `${cas.namespace}:${cas.key}`, signal: options.signal };
      return withFlight(flight, async () => {
        if (flightRoot) {
          checkInputs();
          const hit = restore();
          if (hit) return hit;
        }
        const buildBundle = options.buildBundle ?? (await import('@helmx/plugin-build')).buildPluginClientBundleDir;
        const modules = [...new Set(buildRefs.map((r) => r.module))];
        const built = await withWorkBudget({ repoRoot, env, signal: options.signal }, () => buildBundle({
          pluginId: buildDef.id,
          clientRoot: buildDef.clientRoot,
          outDir,
          modules,
          npmRoots: clientNpmRootsOf(buildDef.npmDependencies),
        }));

        for (const ref of buildRefs) {
          const entry = built.manifest.modules[ref.module];
          if (!entry) {
            throw new Error(`[plugins] prebuilt manifest missing ${ref.module} for ${buildDef.id}`);
          }
          if (!entry.exports.includes(ref.export)) {
            throw new Error(
              `[plugins] prebuilt module ${ref.module} for ${buildDef.id} is missing export "${ref.export}" (exports: ${entry.exports.join(', ')})`,
            );
          }
        }

        const postCheck = verifyPrebuiltClientDir(outDir, buildDef.id, buildRefs);
        if (!postCheck.ok) {
          throw new Error(`[plugins] prebuilt dist-client verification failed for ${buildDef.id}: ${postCheck.reason}`);
        }

        checkInputs();
        saveDirectoryToCas({ ...cas, srcDir: outDir, maxEntries: 64 });
        return { item, postCheck, fromCache: false };
      });
    }),
  );

  for (const result of results) {
    if (result.status === 'rejected') throw result.reason;
    const { item, postCheck, fromCache } = result.value;
    const { pluginDirName, buildDef, buildRefs, buildFingerprint, buildHasNpmDeps } = item;
    nextPluginsCache[pluginDirName] = {
      pluginId: buildDef.id,
      refs: buildRefs,
      fingerprint: buildFingerprint,
      fileSizes: postCheck.fileSizes,
      hasNpmDeps: buildHasNpmDeps,
    };
    prebuiltDirs.add(pluginDirName);
    (fromCache ? cached : rebuilt).push(pluginDirName);
    totalModules += Object.keys(postCheck.manifest.modules).length;
    totalBytes += postCheck.totalBytes;
  }

  rebuilt.sort(compareAscii);
  cached.sort(compareAscii);

  const missingPrebuilt = clientPluginDirs.filter(
    (dirName) => !prebuiltDirs.has(dirName) || !existsSync(join(distPlugins, dirName, PREBUILT_CLIENT_DIR_NAME, PREBUILT_CLIENT_MANIFEST_FILE)),
  );
  if (missingPrebuilt.length > 0) {
    throw new Error(`[plugins] built-in UI plugin directories missing prebuilt dist-client: ${missingPrebuilt.join(', ')}`);
  }

  writeCacheFileAtomic(cacheFile, {
    schemaVersion: SCHEMA_VERSION,
    backendDiscoveryHash,
    clientPluginDirs,
    plugins: nextPluginsCache,
  });

  if (!quiet) {
    console.log(
      `[plugins] copied ${copied} client dirs and prebuilt ${prebuiltDirs.size} dist-client bundles (${rebuilt.length} rebuilt, ${cached.length} cached; ${totalModules} modules, ${(totalBytes / 1024).toFixed(1)} KiB)`,
    );
  }

  return {
    copied,
    totalPlugins: prebuiltDirs.size,
    rebuilt,
    cached,
    totalModules,
    totalBytes,
  };
}

if (import.meta.main) {
  try {
    await copyAndPrebuildPluginClients({ argv: process.argv.slice(2) });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
