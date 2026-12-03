/**
 * Standalone single-artifact plugin bundler (`buildPluginStandaloneBundle`):
 * produces a zero-runtime-dependency, pure UTF-8 text plugin directory containing:
 * - `index.mjs`: minified Node ESM backend bundle (inlining pure-JS npm deps, stripping
 *   source-only `clientRoot`/`npmDependencies`, and injecting `prebuiltClientDir: './dist-client'`
 *   when frontend assets exist);
 * - `dist-client/` (optional): plaintext prebuilt frontend artifacts (no `.gz` by default);
 * - `plugin.json`: slim manifest (`id`, `name`, `description`, `version`, `main: "index.mjs"`,
 *   optional `clientDist: "./dist-client"`, optional inter-plugin `dependencies`; never emits
 *   `package.json` or `clientDependencies`).
 */
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  HelmxError,
  PREBUILT_CLIENT_DIR_NAME,
  PREBUILT_CLIENT_MANIFEST_FILE,
  assertPrebuiltClientManifest,
  compareCodeUnit,
  isReservedPluginNamespace,
  parseNonEmptyLocalizedText,
  prebuiltChunkFileName,
  type BuildPluginStandaloneBundleOptions,
  type BuildPluginStandaloneBundleResult,
  type LocalizedText,
  type PluginClientNpmRoot,
  type PrebuiltClientManifest,
} from '@helmx/protocol';
import { build as esbuildBuild, type Metafile, type Plugin as EsbuildPlugin } from 'esbuild';
import { isInside, realpathOrNull } from './client-paths.js';
import {
  buildPluginClientBundleDir,
  compressAsset,
  discoverClientModules,
  isPrebuiltArtifactFileName,
  nativeRealpathSync,
  normalizeContainmentPath,
  resolveOutDirReal,
  swapStagingIntoPlace,
  writeBundleFile,
} from './prebuilt-client.js';

/** Default size warning threshold (512 KiB) for standalone plugin bundles. */
export const STANDALONE_BUNDLE_SIZE_WARNING_BYTES = 512 * 1024;

const STANDALONE_BACKEND_ENTRY_FILE = 'index.mjs';
const VIRTUAL_ENTRY_SPEC = '__helmx_standalone_plugin_entry__';
const MANIFEST_PLUGIN_ID_PATTERN = /^[A-Za-z0-9:_-]+$/;
/** External plugin ID pattern: starts with alphanumeric, allows `[A-Za-z0-9_-]` up to 128 chars (no `:` or path/scope characters). */
const EXTERNAL_PLUGIN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const CLIENT_DEP_SPEC_PATTERN = /^(@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9._~-]+)*$/;
const BINARY_MODULE_EXT_RE = /\.(?:node|wasm|so|dylib|dll)(?:[?#].*)?$/i;
const COPIED_PREBUILT_FILE_RE = /^[A-Za-z0-9._-]+\.(?:mjs|js)(?:\.gz)?$/i;

/** Packages whose sole purpose is dynamically loading `.node` native addons from disk at runtime. */
const DYNAMIC_NATIVE_LOADERS = new Set([
  'bindings',
  'node-gyp-build',
  'prebuild-install',
  'node-pre-gyp',
  '@mapbox/node-pre-gyp',
  'cmake-js',
]);

const NODE_BUILTIN_SET: ReadonlySet<string> = (() => {
  const set = new Set<string>();
  for (const mod of builtinModules) {
    set.add(mod);
    if (mod.startsWith('node:')) {
      set.add(mod.slice('node:'.length));
    } else {
      set.add(`node:${mod}`);
    }
  }
  return set;
})();

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isMissingErrno(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function isOutsideBase(base: string, target: string): boolean {
  const rel = relative(normalizeContainmentPath(base), normalizeContainmentPath(target));
  return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

function isLexicallyOutsideDir(
  dirAbs: string,
  dirReal: string,
  rawPath: string,
  resolvedPath: string,
): boolean {
  if (!isAbsolute(rawPath)) {
    return isOutsideBase(dirAbs, resolvedPath);
  }
  return isOutsideBase(dirAbs, resolvedPath) && isOutsideBase(dirReal, resolvedPath);
}

function resolveNearestRealpathSync(
  target: string,
): { kind: 'ok'; real: string } | { kind: 'dangling-symlink' } | { kind: 'symlink-loop' } {
  let cur = resolve(target);
  const trailing: string[] = [];
  let hops = 0;
  for (;;) {
    try {
      const ancestorReal = nativeRealpathSync(cur);
      return {
        kind: 'ok',
        real: trailing.length > 0 ? join(ancestorReal, ...trailing) : ancestorReal,
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ELOOP') return { kind: 'symlink-loop' };
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
      try {
        if (lstatSync(cur).isSymbolicLink()) return { kind: 'dangling-symlink' };
      } catch (lstatErr) {
        if ((lstatErr as NodeJS.ErrnoException).code === 'ELOOP') return { kind: 'symlink-loop' };
      }
      const parent = dirname(cur);
      if (parent === cur) throw err;
      trailing.unshift(basename(cur));
      cur = parent;
      if (++hops > 4096) throw err;
    }
  }
}

function assertContainedInPluginDir(
  dirAbs: string,
  dirReal: string,
  rawPath: string,
  resolvedPath: string,
  fieldLabel: string,
  errorCode: 'plugin_manifest_invalid' | 'invalid_plugin_definition' = 'plugin_manifest_invalid',
): void {
  if (isLexicallyOutsideDir(dirAbs, dirReal, rawPath, resolvedPath)) {
    throw new HelmxError(
      errorCode,
      `External plugin ${dirAbs} ${fieldLabel} escapes plugin directory: ${rawPath}`,
      400,
      { pluginDir: dirAbs, field: fieldLabel, path: rawPath },
    );
  }
  let resolved: ReturnType<typeof resolveNearestRealpathSync>;
  try {
    resolved = resolveNearestRealpathSync(resolvedPath);
  } catch (err) {
    throw new HelmxError(
      errorCode,
      `External plugin ${dirAbs} ${fieldLabel} cannot be resolved: ${describeError(err)}`,
      400,
      { pluginDir: dirAbs, field: fieldLabel, path: rawPath },
    );
  }
  if (
    resolved.kind === 'dangling-symlink' ||
    resolved.kind === 'symlink-loop' ||
    isOutsideBase(dirReal, resolved.real)
  ) {
    throw new HelmxError(
      errorCode,
      `External plugin ${dirAbs} ${fieldLabel} symlink escapes plugin directory: ${rawPath}`,
      400,
      { pluginDir: dirAbs, field: fieldLabel, path: rawPath },
    );
  }
}

function readOptionalJsonObject(
  dirAbs: string,
  dirReal: string,
  fileName: 'plugin.json' | 'package.json',
): Record<string, unknown> | undefined {
  const filePath = join(dirAbs, fileName);
  try {
    lstatSync(filePath);
  } catch (err) {
    if (isMissingErrno(err)) return undefined;
    throw new HelmxError(
      'plugin_manifest_invalid',
      `External plugin ${dirAbs} ${fileName} cannot be accessed: ${describeError(err)}`,
      400,
      { pluginDir: dirAbs, fileName },
    );
  }
  assertContainedInPluginDir(dirAbs, dirReal, fileName, filePath, fileName, 'plugin_manifest_invalid');
  let raw: string;
  try {
    const st = statSync(filePath);
    if (!st.isFile()) {
      throw new HelmxError(
        'plugin_manifest_invalid',
        `External plugin ${dirAbs} ${fileName} is not a regular file`,
        400,
        { pluginDir: dirAbs, fileName },
      );
    }
    raw = readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err instanceof HelmxError) throw err;
    throw new HelmxError(
      'plugin_manifest_invalid',
      `Failed to read external plugin ${fileName} in ${dirAbs}: ${describeError(err)}`,
      400,
      { pluginDir: dirAbs, fileName },
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new HelmxError(
      'plugin_manifest_invalid',
      `External plugin ${fileName} in ${dirAbs} is not valid JSON: ${describeError(err)}`,
      400,
      { pluginDir: dirAbs, fileName },
    );
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new HelmxError(
      'plugin_manifest_invalid',
      `External plugin ${fileName} in ${dirAbs} must be a JSON object`,
      400,
      { pluginDir: dirAbs, fileName },
    );
  }
  return parsed as Record<string, unknown>;
}

function isValidClientDepSpec(spec: string): boolean {
  if (spec.length === 0 || spec.length > 214) return false;
  if (spec.startsWith('.') || spec.startsWith('/') || spec.includes('\\')) return false;
  if (/\s/.test(spec)) return false;
  if (spec.split('/').includes('..')) return false;
  return CLIENT_DEP_SPEC_PATTERN.test(spec);
}

function parseManifestStringField(
  dirAbs: string,
  obj: Record<string, unknown> | undefined,
  sourceLabel: string,
  field: string,
): string | undefined {
  const value = obj?.[field];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length === 0) {
    throw new HelmxError(
      'plugin_manifest_invalid',
      `External plugin ${dirAbs} ${sourceLabel}.${field} must be a non-empty string`,
      400,
      { pluginDir: dirAbs, field },
    );
  }
  return value;
}

function parseManifestDependencies(
  dirAbs: string,
  sourceLabel: string,
  raw: unknown,
): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.some((v) => typeof v !== 'string' || !MANIFEST_PLUGIN_ID_PATTERN.test(v))) {
    throw new HelmxError(
      'plugin_manifest_invalid',
      `External plugin ${dirAbs} ${sourceLabel} must be an array of plugin IDs (letters, digits, :, _, - only)`,
      400,
      { pluginDir: dirAbs, source: sourceLabel },
    );
  }
  return raw as string[];
}

function parseManifestClientDependencies(
  dirAbs: string,
  sourceLabel: string,
  raw: unknown,
): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.some((v) => typeof v !== 'string' || !isValidClientDepSpec(v))) {
    throw new HelmxError(
      'plugin_manifest_invalid',
      `External plugin ${dirAbs} ${sourceLabel} must be an array of valid npm specifiers`,
      400,
      { pluginDir: dirAbs, source: sourceLabel },
    );
  }
  return raw as string[];
}

function assertEntryRegularFile(
  dirAbs: string,
  dirReal: string,
  rawMain: string,
  fieldLabel: string,
): string {
  const entryAbs = resolve(dirAbs, rawMain);
  if (isLexicallyOutsideDir(dirAbs, dirReal, rawMain, entryAbs)) {
    throw new HelmxError(
      'plugin_manifest_invalid',
      `External plugin ${dirAbs} ${fieldLabel} escapes plugin directory: ${rawMain}`,
      400,
      { pluginDir: dirAbs, main: rawMain },
    );
  }
  let real: string;
  let isFile: boolean;
  try {
    real = nativeRealpathSync(entryAbs);
    isFile = statSync(real).isFile();
  } catch (err) {
    if (isMissingErrno(err)) {
      throw new HelmxError(
        'plugin_entry_missing',
        `External plugin ${dirAbs} entry file is missing: ${rawMain}`,
        400,
        { pluginDir: dirAbs, main: rawMain },
      );
    }
    throw new HelmxError(
      'plugin_manifest_invalid',
      `External plugin ${dirAbs} entry cannot be read (${rawMain}): ${describeError(err)}`,
      400,
      { pluginDir: dirAbs, main: rawMain },
    );
  }
  if (!isFile) {
    throw new HelmxError(
      'plugin_entry_missing',
      `External plugin ${dirAbs} entry is not a regular file: ${rawMain}`,
      400,
      { pluginDir: dirAbs, main: rawMain },
    );
  }
  if (isOutsideBase(dirReal, real)) {
    throw new HelmxError(
      'plugin_manifest_invalid',
      `External plugin ${dirAbs} ${fieldLabel} (resolved symlink) escapes plugin directory: ${rawMain}`,
      400,
      { pluginDir: dirAbs, main: rawMain },
    );
  }
  return real;
}

interface ResolvedSourcePlugin {
  dirAbs: string;
  dirReal: string;
  entryReal: string;
  pluginId: string;
  name?: LocalizedText;
  description?: LocalizedText;
  version?: string;
  dependencies: string[];
  clientDependencies: string[];
  manifestClientRoot?: string;
  manifestClientDist?: string;
}

function isValidExternalPluginId(id: string): boolean {
  return EXTERNAL_PLUGIN_ID_PATTERN.test(id) && !isReservedPluginNamespace(id);
}

function assertValidExternalPluginId(id: unknown, dirAbs: string, sourceLabel: string): string {
  if (typeof id !== 'string') {
    throw new HelmxError(
      'invalid_plugin_definition',
      `External plugin ${dirAbs} ${sourceLabel} must be a non-empty string`,
      400,
      { pluginDir: dirAbs, source: sourceLabel },
    );
  }
  const trimmed = id.trim();
  if (!isValidExternalPluginId(trimmed)) {
    throw new HelmxError(
      'invalid_plugin_definition',
      `External plugin ${dirAbs} ${sourceLabel} is invalid (must match ${EXTERNAL_PLUGIN_ID_PATTERN}; reserved namespaces, ':', '/', '@', and '.' are forbidden): ${id}`,
      400,
      { pluginDir: dirAbs, pluginId: id, source: sourceLabel },
    );
  }
  return trimmed;
}

function resolveValidatedPluginId(
  options: BuildPluginStandaloneBundleOptions,
  dirAbs: string,
  pluginJson: Record<string, unknown> | undefined,
  helmxField: Record<string, unknown> | undefined,
  packageJson: Record<string, unknown> | undefined,
): string {
  if (options.pluginId !== undefined) {
    return assertValidExternalPluginId(options.pluginId, dirAbs, 'pluginId');
  }
  if (pluginJson?.['id'] !== undefined) {
    return assertValidExternalPluginId(pluginJson['id'], dirAbs, 'plugin.json id');
  }
  if (helmxField?.['id'] !== undefined) {
    return assertValidExternalPluginId(helmxField['id'], dirAbs, 'package.json helmx.id');
  }
  const pkgName = packageJson?.['name'];
  if (typeof pkgName === 'string' && isValidExternalPluginId(pkgName.trim())) {
    return pkgName.trim();
  }
  return assertValidExternalPluginId(basename(dirAbs), dirAbs, 'directory name fallback pluginId');
}

function dedupePreserveOrder(items: ReadonlyArray<string>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function resolveSourcePlugin(options: BuildPluginStandaloneBundleOptions): ResolvedSourcePlugin {
  if (typeof options.pluginDir !== 'string' || options.pluginDir.trim().length === 0) {
    throw new HelmxError('invalid_plugin_definition', 'buildPluginStandaloneBundle requires a non-empty pluginDir', 400);
  }
  const dirAbs = resolve(options.pluginDir);
  let dirReal: string;
  try {
    const st = statSync(dirAbs);
    if (!st.isDirectory()) {
      throw new HelmxError('invalid_plugin_definition', `Plugin source path is not a directory: ${options.pluginDir}`, 400, {
        pluginDir: options.pluginDir,
      });
    }
    dirReal = nativeRealpathSync(dirAbs);
  } catch (err) {
    if (err instanceof HelmxError) throw err;
    throw new HelmxError(
      'invalid_plugin_definition',
      `Plugin source directory is not accessible (${options.pluginDir}): ${describeError(err)}`,
      400,
      { pluginDir: options.pluginDir },
    );
  }

  const pluginJson = readOptionalJsonObject(dirAbs, dirReal, 'plugin.json');
  const packageJson = readOptionalJsonObject(dirAbs, dirReal, 'package.json');
  const helmxRaw = packageJson?.['helmx'];
  if (
    helmxRaw !== undefined &&
    (typeof helmxRaw !== 'object' || helmxRaw === null || Array.isArray(helmxRaw))
  ) {
    throw new HelmxError(
      'plugin_manifest_invalid',
      `External plugin ${dirAbs} package.json helmx field must be an object`,
      400,
      { pluginDir: dirAbs },
    );
  }
  const helmxField = helmxRaw as Record<string, unknown> | undefined;

  let entryReal: string;
  if (pluginJson !== undefined) {
    const main = parseManifestStringField(dirAbs, pluginJson, 'plugin.json', 'main');
    if (main === undefined) {
      throw new HelmxError(
        'plugin_manifest_invalid',
        `External plugin ${dirAbs} plugin.json must declare a non-empty string "main" entrypoint`,
        400,
        { pluginDir: dirAbs },
      );
    }
    entryReal = assertEntryRegularFile(dirAbs, dirReal, main, 'plugin.json main');
  } else {
    if (helmxField === undefined) {
      throw new HelmxError(
        'plugin_manifest_missing',
        `External plugin ${dirAbs} is missing an explicit manifest (requires plugin.json or package.json#helmx with "main")`,
        400,
        { pluginDir: dirAbs },
      );
    }
    const mainSpec = parseManifestStringField(dirAbs, helmxField, 'package.json helmx', 'main');
    if (mainSpec === undefined) {
      throw new HelmxError(
        'plugin_manifest_invalid',
        `External plugin ${dirAbs} package.json helmx manifest must declare a non-empty string "main" entrypoint`,
        400,
        { pluginDir: dirAbs },
      );
    }
    if (isLexicallyOutsideDir(dirAbs, dirReal, mainSpec, resolve(dirAbs, mainSpec))) {
      throw new HelmxError(
        'plugin_manifest_invalid',
        `External plugin ${dirAbs} package.json helmx.main escapes plugin directory: ${mainSpec}`,
        400,
        { pluginDir: dirAbs, main: mainSpec },
      );
    }
    const tsCandidate = mainSpec.replace(/\.js$/, '.ts').replace(/\.mjs$/, '.mts').replace(/\.cjs$/, '.cts');
    if (tsCandidate !== mainSpec) {
      try {
        entryReal = assertEntryRegularFile(dirAbs, dirReal, tsCandidate, 'package.json helmx.main');
      } catch (err) {
        if (!(err instanceof HelmxError) || err.code !== 'plugin_entry_missing') throw err;
        entryReal = assertEntryRegularFile(dirAbs, dirReal, mainSpec, 'package.json helmx.main');
      }
    } else {
      entryReal = assertEntryRegularFile(dirAbs, dirReal, mainSpec, 'package.json helmx.main');
    }
  }

  const rawId = resolveValidatedPluginId(options, dirAbs, pluginJson, helmxField, packageJson);

  const name =
    parseNonEmptyLocalizedText(pluginJson?.['name']) ??
    parseNonEmptyLocalizedText(helmxField?.['name']);
  const description =
    parseNonEmptyLocalizedText(pluginJson?.['description']) ??
    parseNonEmptyLocalizedText(helmxField?.['description']) ??
    parseNonEmptyLocalizedText(packageJson?.['description']);
  const rawVersion = pluginJson?.['version'] ?? helmxField?.['version'] ?? packageJson?.['version'];
  const version = typeof rawVersion === 'string' && rawVersion.trim().length > 0 ? rawVersion.trim() : undefined;

  const dependencies = dedupePreserveOrder([
    ...parseManifestDependencies(dirAbs, 'plugin.json dependencies', pluginJson?.['dependencies']),
    ...parseManifestDependencies(dirAbs, 'package.json helmx.dependencies', helmxField?.['dependencies']),
  ]);
  const clientDependencies = dedupePreserveOrder([
    ...parseManifestClientDependencies(dirAbs, 'plugin.json clientDependencies', pluginJson?.['clientDependencies']),
    ...parseManifestClientDependencies(
      dirAbs,
      'package.json helmx.clientDependencies',
      helmxField?.['clientDependencies'],
    ),
  ]);

  const manifestClientRoot =
    parseManifestStringField(dirAbs, pluginJson, 'plugin.json', 'clientRoot') ??
    parseManifestStringField(dirAbs, helmxField, 'package.json helmx', 'clientRoot');
  const manifestClientDist =
    parseManifestStringField(dirAbs, pluginJson, 'plugin.json', 'clientDist') ??
    parseManifestStringField(dirAbs, helmxField, 'package.json helmx', 'clientDist');

  return {
    dirAbs,
    dirReal,
    entryReal,
    pluginId: rawId,
    ...(name !== undefined ? { name } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(version !== undefined ? { version } : {}),
    dependencies,
    clientDependencies,
    ...(manifestClientRoot !== undefined ? { manifestClientRoot } : {}),
    ...(manifestClientDist !== undefined ? { manifestClientDist } : {}),
  };
}

// ---------------------------------------------------------------------------
// Prebuilt client verification & copy (for already-prebuilt source plugins)
// ---------------------------------------------------------------------------

interface VerifiedPrebuiltSource {
  prebuiltDirReal: string;
  manifest: PrebuiltClientManifest;
  /** Verified unique relative POSIX file paths inside `prebuiltDirReal` (excluding `manifest.json` and `.gz`). */
  assetRelFiles: string[];
}

function resolvePrebuiltAssetFileReal(
  prebuiltRootReal: string,
  prebuiltDirLabel: string,
  relPath: string,
  label: string,
  pluginId: string,
): string {
  const abs = resolve(prebuiltRootReal, relPath);
  if (isOutsideBase(prebuiltRootReal, abs)) {
    throw new HelmxError(
      'prebuilt_client_invalid',
      `Prebuilt client ${label} for plugin ${pluginId} escapes ${prebuiltDirLabel}: ${relPath}`,
      400,
      { pluginId, prebuiltDir: prebuiltDirLabel, path: relPath },
    );
  }
  let real: string;
  let isFile: boolean;
  try {
    real = nativeRealpathSync(abs);
    isFile = statSync(real).isFile();
  } catch (err) {
    throw new HelmxError(
      'prebuilt_client_invalid',
      `Prebuilt client ${label} for plugin ${pluginId} is missing or unreadable (${relPath}): ${describeError(err)}`,
      400,
      { pluginId, prebuiltDir: prebuiltDirLabel, path: relPath },
    );
  }
  if (!isFile || isOutsideBase(prebuiltRootReal, real)) {
    throw new HelmxError(
      'prebuilt_client_invalid',
      `Prebuilt client ${label} for plugin ${pluginId} must be a regular file inside ${prebuiltDirLabel}: ${relPath}`,
      400,
      { pluginId, prebuiltDir: prebuiltDirLabel, path: relPath },
    );
  }
  return real;
}

function loadAndVerifyPrebuiltSourceDir(
  prebuiltDir: string,
  pluginId: string,
): VerifiedPrebuiltSource {
  let prebuiltDirReal: string;
  try {
    const st = statSync(prebuiltDir);
    if (!st.isDirectory()) {
      throw new HelmxError(
        'prebuilt_client_invalid',
        `Prebuilt client directory for plugin ${pluginId} is not a directory: ${prebuiltDir}`,
        400,
        { pluginId, prebuiltDir },
      );
    }
    prebuiltDirReal = nativeRealpathSync(prebuiltDir);
  } catch (err) {
    if (err instanceof HelmxError) throw err;
    throw new HelmxError(
      'prebuilt_client_invalid',
      `Prebuilt client directory for plugin ${pluginId} is inaccessible (${prebuiltDir}): ${describeError(err)}`,
      400,
      { pluginId, prebuiltDir },
    );
  }

  const manifestReal = resolvePrebuiltAssetFileReal(
    prebuiltDirReal,
    prebuiltDir,
    PREBUILT_CLIENT_MANIFEST_FILE,
    PREBUILT_CLIENT_MANIFEST_FILE,
    pluginId,
  );
  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(readFileSync(manifestReal, 'utf8'));
  } catch (err) {
    throw new HelmxError(
      'prebuilt_client_invalid',
      `Prebuilt client manifest in ${prebuiltDir} is not valid JSON: ${describeError(err)}`,
      400,
      { pluginId, prebuiltDir },
    );
  }
  const manifest = assertPrebuiltClientManifest(rawManifest, prebuiltDir);
  const seen = new Set<string>();
  const assetRelFiles: string[] = [];
  for (const [moduleRef, entry] of Object.entries(manifest.modules)) {
    if (!seen.has(entry.entryFile)) {
      resolvePrebuiltAssetFileReal(
        prebuiltDirReal,
        prebuiltDir,
        entry.entryFile,
        `modules[${moduleRef}].entryFile`,
        pluginId,
      );
      seen.add(entry.entryFile);
      assetRelFiles.push(entry.entryFile);
    }
    for (const chunkName of entry.chunks ?? []) {
      const chunkRel = prebuiltChunkFileName(entry.entryFile, chunkName, pluginId);
      if (!seen.has(chunkRel)) {
        resolvePrebuiltAssetFileReal(
          prebuiltDirReal,
          prebuiltDir,
          chunkRel,
          `modules[${moduleRef}].chunk(${chunkName})`,
          pluginId,
        );
        seen.add(chunkRel);
        assetRelFiles.push(chunkRel);
      }
    }
  }
  assetRelFiles.sort(compareCodeUnit);
  return { prebuiltDirReal, manifest, assetRelFiles };
}

async function copyPrebuiltClientDir(
  verified: VerifiedPrebuiltSource,
  destClientDir: string,
  emitGzip: boolean,
): Promise<void> {
  mkdirSync(destClientDir, { recursive: true });
  for (const relFile of verified.assetRelFiles) {
    const srcPath = join(verified.prebuiltDirReal, relFile);
    const destPath = join(destClientDir, relFile);
    mkdirSync(dirname(destPath), { recursive: true });
    const text = readFileSync(srcPath, 'utf8');
    await writeBundleFile(destPath, text);
    if (emitGzip) {
      const gz = await compressAsset(Buffer.from(text, 'utf8'));
      await writeBundleFile(`${destPath}.gz`, gz);
    }
  }
  const manifestText = `${JSON.stringify(verified.manifest, null, 2)}\n`;
  await writeBundleFile(join(destClientDir, PREBUILT_CLIENT_MANIFEST_FILE), manifestText);
}

// ---------------------------------------------------------------------------
// Client plan resolution (compile from clientRoot vs copy prebuilt vs backend-only)
// ---------------------------------------------------------------------------

type ClientBuildPlan =
  | {
      readonly kind: 'compile';
      readonly clientRootReal: string;
      readonly explicitModules?: readonly string[];
      readonly excludeBackendInputs: boolean;
    }
  | {
      readonly kind: 'copy-prebuilt';
      readonly verified: VerifiedPrebuiltSource;
    }
  | {
      readonly kind: 'none';
    };

function resolveClientPlan(
  source: ResolvedSourcePlugin,
  skipOutReal: string | undefined,
): ClientBuildPlan {
  const { dirAbs, dirReal, pluginId, manifestClientRoot, manifestClientDist, entryReal } = source;
  const dirCmp = normalizeContainmentPath(dirReal);

  // 1. Explicit manifest `clientRoot` takes highest priority (always compile fresh from source).
  if (manifestClientRoot !== undefined) {
    const resolvedRoot = resolve(dirAbs, manifestClientRoot);
    assertContainedInPluginDir(dirAbs, dirReal, manifestClientRoot, resolvedRoot, 'clientRoot', 'invalid_plugin_definition');
    let clientRootReal: string;
    try {
      const st = statSync(resolvedRoot);
      if (!st.isDirectory()) {
        throw new HelmxError(
          'client_root_invalid',
          `Plugin ${pluginId} clientRoot is not a directory: ${manifestClientRoot}`,
          400,
          { pluginId, clientRoot: manifestClientRoot },
        );
      }
      clientRootReal = nativeRealpathSync(resolvedRoot);
    } catch (err) {
      if (err instanceof HelmxError) throw err;
      throw new HelmxError(
        'client_root_invalid',
        `Plugin ${pluginId} clientRoot is missing or inaccessible: ${manifestClientRoot}`,
        400,
        { pluginId, clientRoot: manifestClientRoot },
      );
    }
    return {
      kind: 'compile',
      clientRootReal,
      excludeBackendInputs: normalizeContainmentPath(clientRootReal) === dirCmp,
    };
  }

  // 2. Conventional `./client` source directory (reject escaping/dangling symlinks loudly).
  const defaultClientDir = join(dirAbs, 'client');
  let defaultClientExists = true;
  try {
    lstatSync(defaultClientDir);
  } catch (err) {
    if (isMissingErrno(err)) defaultClientExists = false;
    else {
      throw new HelmxError(
        'client_root_invalid',
        `Plugin ${pluginId} default client directory cannot be inspected: ${describeError(err)}`,
        400,
        { pluginId },
      );
    }
  }
  if (defaultClientExists) {
    assertContainedInPluginDir(dirAbs, dirReal, 'client', defaultClientDir, 'clientRoot', 'invalid_plugin_definition');
    const st = statSync(defaultClientDir);
    if (st.isDirectory()) {
      const clientRootReal = nativeRealpathSync(defaultClientDir);
      const discovered = discoverClientModules(clientRootReal, skipOutReal);
      if (discovered.length > 0) {
        return {
          kind: 'compile',
          clientRootReal,
          excludeBackendInputs: false,
        };
      }
    }
  }

  // 3. Prebuilt client artifact directory (`clientDist` in manifest or conventional `dist-client/`).
  if (manifestClientDist !== undefined) {
    const resolvedDist = resolve(dirAbs, manifestClientDist);
    assertContainedInPluginDir(dirAbs, dirReal, manifestClientDist, resolvedDist, 'clientDist', 'invalid_plugin_definition');
    return {
      kind: 'copy-prebuilt',
      verified: loadAndVerifyPrebuiltSourceDir(resolvedDist, pluginId),
    };
  }
  const defaultDistDir = join(dirAbs, PREBUILT_CLIENT_DIR_NAME);
  let defaultDistExists = true;
  try {
    lstatSync(defaultDistDir);
  } catch (err) {
    if (isMissingErrno(err)) defaultDistExists = false;
    else {
      throw new HelmxError(
        'prebuilt_client_invalid',
        `Plugin ${pluginId} ${PREBUILT_CLIENT_DIR_NAME} cannot be accessed: ${describeError(err)}`,
        400,
        { pluginId },
      );
    }
  }
  if (defaultDistExists) {
    assertContainedInPluginDir(
      dirAbs,
      dirReal,
      PREBUILT_CLIENT_DIR_NAME,
      defaultDistDir,
      PREBUILT_CLIENT_DIR_NAME,
      'invalid_plugin_definition',
    );
    return {
      kind: 'copy-prebuilt',
      verified: loadAndVerifyPrebuiltSourceDir(defaultDistDir, pluginId),
    };
  }

  // 4. Conventional root-level `client.tsx` (when not the backend entry itself).
  const rootClientTsx = join(dirAbs, 'client.tsx');
  let rootClientExists = true;
  try {
    lstatSync(rootClientTsx);
  } catch (err) {
    if (isMissingErrno(err)) rootClientExists = false;
    else {
      throw new HelmxError(
        'client_root_invalid',
        `Plugin ${pluginId} client.tsx cannot be inspected: ${describeError(err)}`,
        400,
        { pluginId },
      );
    }
  }
  if (rootClientExists) {
    assertContainedInPluginDir(dirAbs, dirReal, 'client.tsx', rootClientTsx, 'clientRoot', 'invalid_plugin_definition');
    const st = statSync(rootClientTsx);
    if (st.isFile() && normalizeContainmentPath(nativeRealpathSync(rootClientTsx)) !== normalizeContainmentPath(entryReal)) {
      return {
        kind: 'compile',
        clientRootReal: dirReal,
        explicitModules: ['client.tsx'],
        excludeBackendInputs: false,
      };
    }
  }

  return { kind: 'none' };
}

// ---------------------------------------------------------------------------
// Output directory safety guards
// ---------------------------------------------------------------------------

function assertStandaloneOutDirSafe(
  pluginId: string,
  source: ResolvedSourcePlugin,
  clientPlan: ClientBuildPlan,
  outDir: string,
  outReal: string,
): void {
  const outCmp = normalizeContainmentPath(outReal);
  const pluginCmp = normalizeContainmentPath(source.dirReal);
  // Reject outDir equal to or enclosing pluginDir (would erase plugin source files).
  if (outCmp === pluginCmp || isInside(outCmp, pluginCmp)) {
    throw new HelmxError(
      'invalid_plugin_definition',
      `Plugin ${pluginId} bundle outDir (${outDir}) equals or encloses pluginDir (${source.dirAbs}); refusing build to prevent erasing source files`,
      400,
      { pluginId, pluginDir: source.dirAbs, outDir },
    );
  }
  if (clientPlan.kind === 'compile') {
    const rootCmp = normalizeContainmentPath(clientPlan.clientRootReal);
    if (outCmp === rootCmp || isInside(outCmp, rootCmp)) {
      throw new HelmxError(
        'invalid_plugin_definition',
        `Plugin ${pluginId} bundle outDir (${outDir}) equals or encloses clientRoot; refusing build to prevent erasing client source files`,
        400,
        { pluginId, outDir },
      );
    }
  } else if (clientPlan.kind === 'copy-prebuilt') {
    const prebuiltCmp = normalizeContainmentPath(clientPlan.verified.prebuiltDirReal);
    if (outCmp === prebuiltCmp || isInside(outCmp, prebuiltCmp) || isInside(prebuiltCmp, outCmp)) {
      throw new HelmxError(
        'invalid_plugin_definition',
        `Plugin ${pluginId} bundle outDir (${outDir}) overlaps source prebuilt client directory; refusing build`,
        400,
        { pluginId, outDir },
      );
    }
  }

  // If outDir already exists, ensure it is empty or contains only prior standalone bundle artifacts.
  let entries;
  try {
    entries = readdirSync(outReal, { withFileTypes: true });
  } catch (err) {
    if (isMissingErrno(err)) return;
    throw err;
  }
  for (const entry of entries) {
    if (entry.isFile() && (entry.name === 'plugin.json' || entry.name === STANDALONE_BACKEND_ENTRY_FILE)) {
      continue;
    }
    if (entry.isDirectory() && entry.name === PREBUILT_CLIENT_DIR_NAME) {
      assertPrebuiltSubdirArtifactsOnly(pluginId, outDir, join(outReal, entry.name));
      continue;
    }
    throw new HelmxError(
      'invalid_plugin_definition',
      `Plugin ${pluginId} bundle outDir (${outDir}) already exists and contains non-bundle entry "${entry.name}"; refusing build to prevent erasing existing files`,
      400,
      { pluginId, outDir, unexpectedEntry: entry.name },
    );
  }
}

function assertPrebuiltSubdirArtifactsOnly(pluginId: string, outDir: string, distClientDir: string): void {
  const visit = (dir: string, relPrefix: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const rel = relPrefix === '' ? `${PREBUILT_CLIENT_DIR_NAME}/${entry.name}` : `${relPrefix}/${entry.name}`;
      if (entry.isDirectory()) {
        visit(join(dir, entry.name), rel);
        continue;
      }
      if (
        entry.isFile() &&
        (isPrebuiltArtifactFileName(entry.name) || COPIED_PREBUILT_FILE_RE.test(entry.name))
      ) {
        continue;
      }
      throw new HelmxError(
        'invalid_plugin_definition',
        `Plugin ${pluginId} bundle outDir (${outDir}) already exists and contains non-bundle entry "${rel}"; refusing build to prevent erasing existing files`,
        400,
        { pluginId, outDir, unexpectedEntry: rel },
      );
    }
  };
  visit(distClientDir, '');
}

// ---------------------------------------------------------------------------
// Backend ESM single-file esbuild bundler
// ---------------------------------------------------------------------------

function isAllowedBackendExternal(specifier: string): boolean {
  return (
    specifier.startsWith('node:') ||
    NODE_BUILTIN_SET.has(specifier) ||
    specifier === '@helmx/protocol' ||
    specifier.startsWith('@helmx/protocol/')
  );
}

function barePackageName(specifier: string): string {
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  return specifier.split('/')[0] ?? specifier;
}

function isInsideNodeModules(filePath: string): boolean {
  return filePath.split(sep).includes('node_modules');
}

function buildUnsupportedError(pluginId: string, modules: ReadonlyArray<string>, detail?: string): HelmxError {
  const unique = dedupePreserveOrder(modules);
  const list = unique.join(', ');
  const suffix = detail ? ` (${detail})` : '';
  return new HelmxError(
    'plugin_bundle_unsupported',
    `Plugin ${pluginId} cannot be statically bundled into a standalone artifact due to native binary or unsupported dynamic module(s): ${list}${suffix}; use "reference" mode (npm:/git:) instead`,
    422,
    { pluginId, modules: unique },
  );
}

interface BackendBundleOutput {
  code: string;
  /** Canonical realpaths of local source files (inside `dirReal`, outside `node_modules`) pulled into the backend graph. */
  localInputReals: Set<string>;
}

async function bundleBackendEntry(
  source: ResolvedSourcePlugin,
  hasClient: boolean,
): Promise<BackendBundleOutput> {
  const { pluginId, dirReal, entryReal } = source;
  const dirCmp = normalizeContainmentPath(dirReal);

  const virtualEntryCode = [
    `import * as __helmx_mod from ${JSON.stringify(VIRTUAL_ENTRY_SPEC)};`,
    `const __helmx_raw = __helmx_mod.default ?? __helmx_mod.plugin;`,
    `function __helmx_wrap(raw) {`,
    `  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return raw;`,
    `  const next = { ...raw };`,
    `  if (typeof raw.definePlugin === 'function' && !Object.prototype.hasOwnProperty.call(next, 'definePlugin')) {`,
    `    next.definePlugin = raw.definePlugin.bind(raw);`,
    `  }`,
    `  delete next.clientRoot;`,
    `  delete next.npmDependencies;`,
    hasClient
      ? `  next.prebuiltClientDir = ${JSON.stringify(`./${PREBUILT_CLIENT_DIR_NAME}`)};`
      : `  delete next.prebuiltClientDir;`,
    `  return next;`,
    `}`,
    `export default __helmx_wrap(__helmx_raw);`,
  ].join('\n');

  const unsupportedModules: string[] = [];
  let escapeError: HelmxError | undefined;

  const backendPolicyPlugin: EsbuildPlugin = {
    name: 'helmx-standalone-backend-policy',
    setup(b) {
      b.onResolve({ filter: /^__helmx_standalone_plugin_entry__$/ }, () => ({
        path: entryReal,
      }));

      b.onResolve({ filter: /.*/ }, async (args) => {
        if (args.pluginData?.helmxChecked === true) return null;
        if (args.path === VIRTUAL_ENTRY_SPEC) return { path: entryReal };

        // Allowed runtime externals: node:* / Node builtins / @helmx/protocol(/*).
        if (isAllowedBackendExternal(args.path)) {
          return { path: args.path, external: true };
        }

        // Private host @helmx/* packages are strictly forbidden in external plugins.
        if (args.path.startsWith('@helmx/')) {
          unsupportedModules.push(args.path);
          return {
            errors: [
              {
                text: `Private host package "${args.path}" cannot be bundled into standalone external plugins (only @helmx/protocol is permitted)`,
              },
            ],
          };
        }

        // Native binary extensions (.node / .wasm / shared libraries) cannot be bundled into pure UTF-8 text.
        if (BINARY_MODULE_EXT_RE.test(args.path)) {
          const displayPath =
            args.path.startsWith('.') && args.resolveDir
              ? relative(dirReal, resolve(args.resolveDir, args.path)) || args.path
              : args.path;
          unsupportedModules.push(displayPath);
          return {
            errors: [
              {
                text: `Native binary module "${displayPath}" cannot be statically bundled; use "reference" mode instead`,
              },
            ],
          };
        }

        // Dynamic native addon loader packages cannot work inside a single-file bundle without disk .node binaries.
        if (!args.path.startsWith('.') && !isAbsolute(args.path) && DYNAMIC_NATIVE_LOADERS.has(barePackageName(args.path))) {
          unsupportedModules.push(args.path);
          return {
            errors: [
              {
                text: `Dynamic native addon loader "${args.path}" cannot be statically bundled; use "reference" mode instead`,
              },
            ],
          };
        }

        // Enforce plugin-directory containment on all local/relative/absolute/file-URL imports from plugin source files.
        const isFileUrl = args.path.startsWith('file:');
        const isLocalPath =
          args.path === '.' ||
          args.path === '..' ||
          args.path.startsWith('./') ||
          args.path.startsWith('../') ||
          args.path.startsWith('.\\') ||
          args.path.startsWith('..\\') ||
          isAbsolute(args.path) ||
          /^[A-Za-z]:[\\/]/.test(args.path);
        const importerReal = args.importer && !args.importer.startsWith('<') ? realpathOrNull(args.importer) : null;
        const fromLocalSource =
          importerReal !== null &&
          isInside(dirCmp, normalizeContainmentPath(importerReal)) &&
          !isInsideNodeModules(relative(dirReal, importerReal));
        if ((isLocalPath || isFileUrl) && fromLocalSource) {
          let resolveSpec = args.path;
          let candidateAbs: string;
          if (isFileUrl) {
            try {
              candidateAbs = resolve(fileURLToPath(args.path));
            } catch {
              escapeError = new HelmxError(
                'plugin_manifest_invalid',
                `Plugin ${pluginId} file URL import "${args.path}" is invalid`,
                400,
                { pluginId, specifier: args.path },
              );
              return { errors: [{ text: escapeError.message }] };
            }
            if (BINARY_MODULE_EXT_RE.test(candidateAbs)) {
              const displayBinary = !isOutsideBase(dirReal, candidateAbs)
                ? relative(dirReal, candidateAbs) || args.path
                : args.path;
              unsupportedModules.push(displayBinary);
              return {
                errors: [
                  {
                    text: `Native binary module "${displayBinary}" cannot be statically bundled; use "reference" mode instead`,
                  },
                ],
              };
            }
            resolveSpec = candidateAbs;
          } else {
            candidateAbs =
              isAbsolute(args.path) || /^[A-Za-z]:[\\/]/.test(args.path)
                ? resolve(args.path)
                : resolve(args.resolveDir || dirname(importerReal), args.path);
          }

          const candidateNearest = resolveNearestRealpathSync(candidateAbs);
          if (
            candidateNearest.kind !== 'ok' ||
            isOutsideBase(dirReal, candidateNearest.real)
          ) {
            escapeError = new HelmxError(
              'plugin_manifest_invalid',
              `Plugin ${pluginId} import "${args.path}" escapes plugin directory (${candidateAbs})`,
              400,
              { pluginId, specifier: args.path, target: candidateAbs },
            );
            return { errors: [{ text: escapeError.message }] };
          }

          const resolved = await b.resolve(resolveSpec, {
            importer: args.importer,
            kind: args.kind,
            resolveDir: args.resolveDir,
            pluginData: { helmxChecked: true },
          });
          if (resolved.errors.length > 0) return resolved;
          if (BINARY_MODULE_EXT_RE.test(resolved.path)) {
            const relBinary = relative(dirReal, resolved.path) || resolved.path;
            unsupportedModules.push(relBinary);
            return {
              errors: [
                {
                  text: `Native binary module "${relBinary}" cannot be statically bundled; use "reference" mode instead`,
                },
              ],
            };
          }
          const targetReal = realpathOrNull(resolved.path) ?? resolve(resolved.path);
          if (
            isOutsideBase(dirReal, targetReal) &&
            !isInsideNodeModules(relative(dirReal, resolved.path))
          ) {
            escapeError = new HelmxError(
              'plugin_manifest_invalid',
              `Plugin ${pluginId} import "${args.path}" escapes plugin directory (${targetReal})`,
              400,
              { pluginId, specifier: args.path, target: targetReal },
            );
            return { errors: [{ text: escapeError.message }] };
          }
          return resolved;
        }

        return null;
      });

      // Catch extensionless requires or package.json#main entries that resolve to native binary files.
      b.onLoad({ filter: BINARY_MODULE_EXT_RE }, (args) => {
        const displayPath = !isOutsideBase(dirReal, args.path) ? relative(dirReal, args.path) : args.path;
        unsupportedModules.push(displayPath);
        return {
          errors: [
            {
              text: `Native binary module "${displayPath}" cannot be statically bundled; use "reference" mode instead`,
            },
          ],
        };
      });
    },
  };

  let result: Awaited<ReturnType<typeof esbuildBuild>>;
  try {
    result = await esbuildBuild({
      stdin: {
        contents: virtualEntryCode,
        resolveDir: dirReal,
        sourcefile: '__helmx_standalone_entry__.mjs',
        loader: 'js',
      },
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'es2022',
      minify: true,
      sourcemap: false,
      write: false,
      metafile: true,
      absWorkingDir: dirReal,
      logLevel: 'silent',
      plugins: [backendPolicyPlugin],
    });
  } catch (err) {
    if (unsupportedModules.length > 0) {
      throw buildUnsupportedError(pluginId, unsupportedModules);
    }
    if (escapeError !== undefined) {
      throw escapeError;
    }
    const esbuildErrors = (err as { errors?: Array<{ text?: string }> }).errors ?? [];
    const nativeMatches = esbuildErrors
      .map((e) => e.text ?? '')
      .filter((text) => /\.node\b/i.test(text) || /No loader is configured for "\.(?:node|wasm|so|dylib|dll)"/i.test(text));
    if (nativeMatches.length > 0) {
      throw buildUnsupportedError(pluginId, nativeMatches);
    }
    throw new HelmxError(
      'plugin_bundle_failed',
      `Failed to bundle backend entry for plugin ${pluginId}: ${describeError(err)}`,
      422,
      { pluginId, errors: esbuildErrors.map((e) => e.text).filter(Boolean) },
    );
  }

  if (unsupportedModules.length > 0) {
    throw buildUnsupportedError(pluginId, unsupportedModules);
  }

  // Catch unbundleable dynamic `.node` globs or unsupported dynamic require/import warnings.
  const unsupportedWarnings = result.warnings.filter(
    (w) =>
      (w.id === 'empty-glob' && /\.node\b/i.test(w.text)) ||
      w.id === 'unsupported-dynamic-import' ||
      w.id === 'unsupported-require-call',
  );
  if (unsupportedWarnings.length > 0) {
    throw buildUnsupportedError(
      pluginId,
      unsupportedWarnings.map((w) => w.text),
    );
  }

  const outputFile = result.outputFiles?.[0];
  const metafile = result.metafile;
  if (outputFile === undefined || metafile === undefined) {
    throw new HelmxError(
      'plugin_bundle_failed',
      `Backend esbuild produced no output for plugin ${pluginId}`,
      500,
      { pluginId },
    );
  }

  // Verify every external import remaining in the bundle is strictly allowlisted.
  const unexpectedExternals: string[] = [];
  for (const output of Object.values(metafile.outputs)) {
    for (const imp of output.imports ?? []) {
      if (imp.external === true && !isAllowedBackendExternal(imp.path)) {
        unexpectedExternals.push(imp.path);
      }
    }
  }
  if (unexpectedExternals.length > 0) {
    throw buildUnsupportedError(pluginId, unexpectedExternals, 'unbundled external dependency');
  }

  // Defense-in-depth: confirm no non-node_modules input file outside `dirReal` entered the bundle graph.
  for (const inputPath of Object.keys(metafile.inputs)) {
    if (inputPath.startsWith('<') || inputPath.includes(':')) continue;
    const abs = resolve(dirReal, inputPath);
    const real = realpathOrNull(abs) ?? abs;
    if (isOutsideBase(dirReal, real) && !isInsideNodeModules(abs) && !isInsideNodeModules(real)) {
      throw new HelmxError(
        'plugin_manifest_invalid',
        `Plugin ${pluginId} bundled input escapes plugin directory: ${real}`,
        400,
        { pluginId, target: real },
      );
    }
  }

  let code = outputFile.text;
  // When CJS third-party dependencies are inlined into ESM output and call `require('node:...')`,
  // esbuild emits its dynamic-require shim which needs a module-scoped `require` binding in ESM.
  if (code.includes('Dynamic require of "')) {
    code = `import{createRequire as __helmx_createRequire}from"node:module";const require=__helmx_createRequire(import.meta.url);\n${code}`;
  }

  const localInputReals = collectLocalBackendInputReals(metafile, dirReal, entryReal);
  return { code, localInputReals };
}

function collectLocalBackendInputReals(
  metafile: Metafile,
  dirReal: string,
  entryReal: string,
): Set<string> {
  const reals = new Set<string>([normalizeContainmentPath(entryReal)]);
  const dirCmp = normalizeContainmentPath(dirReal);
  for (const inputPath of Object.keys(metafile.inputs)) {
    if (inputPath.startsWith('<') || inputPath.includes(':')) continue;
    const abs = resolve(dirReal, inputPath);
    const real = realpathOrNull(abs);
    if (real === null) continue;
    const realCmp = normalizeContainmentPath(real);
    if (isInside(dirCmp, realCmp) && !isInsideNodeModules(relative(dirReal, real))) {
      reals.add(realCmp);
    }
  }
  return reals;
}

// ---------------------------------------------------------------------------
// File enumeration & slim manifest builder
// ---------------------------------------------------------------------------

function buildSlimManifest(source: ResolvedSourcePlugin, hasClient: boolean): Record<string, unknown> {
  const manifest: Record<string, unknown> = {
    id: source.pluginId,
  };
  if (source.name !== undefined) manifest['name'] = source.name;
  if (source.description !== undefined) manifest['description'] = source.description;
  if (source.version !== undefined) manifest['version'] = source.version;
  manifest['main'] = STANDALONE_BACKEND_ENTRY_FILE;
  if (hasClient) {
    manifest['clientDist'] = `./${PREBUILT_CLIENT_DIR_NAME}`;
  }
  if (source.dependencies.length > 0) {
    manifest['dependencies'] = [...source.dependencies];
  }
  return manifest;
}

function collectOutputFilesAndBytes(rootDir: string): { files: string[]; totalBytes: number } {
  const files: string[] = [];
  let totalBytes = 0;
  const visit = (absDir: string, relPrefix: string): void => {
    const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) => compareCodeUnit(a.name, b.name));
    for (const entry of entries) {
      const abs = join(absDir, entry.name);
      const rel = relPrefix === '' ? entry.name : `${relPrefix}/${entry.name}`;
      if (entry.isDirectory()) {
        visit(abs, rel);
      } else if (entry.isFile()) {
        files.push(rel);
        totalBytes += statSync(abs).size;
      }
    }
  };
  visit(rootDir, '');
  files.sort(compareCodeUnit);
  return { files, totalBytes };
}

// ---------------------------------------------------------------------------
// Public entrypoint
// ---------------------------------------------------------------------------

/**
 * Bundles an external plugin directory into a standalone, zero-dependency, pure UTF-8 text
 * artifact directory (`plugin.json` + `index.mjs` + optional plaintext `dist-client/`).
 */
export async function buildPluginStandaloneBundle(
  options: BuildPluginStandaloneBundleOptions,
): Promise<BuildPluginStandaloneBundleResult> {
  const emitGzip = options.emitGzip ?? false;
  const source = resolveSourcePlugin(options);
  const { pluginId } = source;
  const outReal = resolveOutDirReal(pluginId, options.outDir);

  const dirCmp = normalizeContainmentPath(source.dirReal);
  const outCmp = normalizeContainmentPath(outReal);
  const skipOutReal = isInside(dirCmp, outCmp) ? outReal : undefined;
  const clientPlan = resolveClientPlan(source, skipOutReal);

  assertStandaloneOutDirSafe(pluginId, source, clientPlan, options.outDir, outReal);

  const hasClient = clientPlan.kind !== 'none';
  // Bundle backend in memory first so native binary / syntax errors fail fast before touching disk.
  const backend = await bundleBackendEntry(source, hasClient);

  const resolvedOut = resolve(options.outDir);
  const stagingOut = join(
    dirname(resolvedOut),
    `.${basename(resolvedOut)}.staging-${process.pid}-${randomUUID().slice(0, 8)}`,
  );

  try {
    mkdirSync(stagingOut, { recursive: true });

    if (clientPlan.kind === 'compile') {
      let targetModules: readonly string[] | undefined = clientPlan.explicitModules;
      if (targetModules === undefined && clientPlan.excludeBackendInputs) {
        const discovered = discoverClientModules(clientPlan.clientRootReal, skipOutReal);
        const filtered = discovered.filter((rel) => {
          const real = realpathOrNull(join(clientPlan.clientRootReal, rel));
          if (real === null) return true;
          const realCmp = normalizeContainmentPath(real);
          if (realCmp === normalizeContainmentPath(source.entryReal)) return false;
          if (!rel.endsWith('.tsx') && backend.localInputReals.has(realCmp)) return false;
          return true;
        });
        if (filtered.length === 0) {
          throw new HelmxError(
            'client_root_invalid',
            `Plugin ${pluginId} has no frontend .ts/.tsx entry modules under clientRoot`,
            400,
            { pluginId },
          );
        }
        targetModules = filtered;
      }
      const npmRoots: PluginClientNpmRoot[] =
        source.clientDependencies.length > 0
          ? [{ specifiers: source.clientDependencies, packageRoot: source.dirReal }]
          : [];
      await buildPluginClientBundleDir({
        pluginId,
        clientRoot: clientPlan.clientRootReal,
        outDir: join(stagingOut, PREBUILT_CLIENT_DIR_NAME),
        ...(targetModules !== undefined ? { modules: targetModules } : {}),
        ...(npmRoots.length > 0 ? { npmRoots } : {}),
        emitGzip,
      });
    } else if (clientPlan.kind === 'copy-prebuilt') {
      await copyPrebuiltClientDir(
        clientPlan.verified,
        join(stagingOut, PREBUILT_CLIENT_DIR_NAME),
        emitGzip,
      );
    }

    await writeBundleFile(join(stagingOut, STANDALONE_BACKEND_ENTRY_FILE), backend.code);
    const slimManifest = buildSlimManifest(source, hasClient);
    await writeBundleFile(join(stagingOut, 'plugin.json'), `${JSON.stringify(slimManifest, null, 2)}\n`);

    const { files, totalBytes } = collectOutputFilesAndBytes(stagingOut);

    if (options.verifyDir !== undefined) {
      try {
        await options.verifyDir(stagingOut);
      } catch (err) {
        if (err instanceof HelmxError && err.code === 'plugin_bundle_doctor_failed') {
          throw err;
        }
        throw new HelmxError(
          'plugin_bundle_doctor_failed',
          `Standalone plugin bundle verification failed for ${pluginId}: ${describeError(err)}`,
          422,
          {
            pluginId,
            outDir: resolvedOut,
            ...(err instanceof HelmxError
              ? { cause: { code: err.code, message: err.message, details: err.details } }
              : { cause: describeError(err) }),
          },
        );
      }
    }

    await swapStagingIntoPlace(pluginId, stagingOut, resolvedOut);

    const sizeWarning =
      totalBytes > STANDALONE_BUNDLE_SIZE_WARNING_BYTES
        ? `Standalone bundle for plugin ${pluginId} is ${(totalBytes / 1024).toFixed(1)} KiB (exceeds ${STANDALONE_BUNDLE_SIZE_WARNING_BYTES / 1024} KiB threshold); consider trimming dependencies or publishing via "reference" mode (npm:/git:)`
        : undefined;

    return {
      pluginId,
      outDir: resolvedOut,
      files,
      totalBytes,
      hasClient,
      ...(sizeWarning !== undefined ? { sizeWarning } : {}),
    };
  } finally {
    if (existsSync(stagingOut)) {
      rmSync(stagingOut, { recursive: true, force: true });
    }
  }
}
