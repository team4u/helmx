/**
 * Standalone single-artifact plugin bundler (`buildPluginStandaloneBundle`):
 * produces a zero-runtime-dependency UTF-8 plugin directory (`plugin.json` + `index.mjs` + optional `dist-client/`).
 */
import { mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  HelmxError,
  PREBUILT_CLIENT_DIR_NAME,
  PREBUILT_CLIENT_MANIFEST_FILE,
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
import { verifyPrebuiltClientDir } from '@helmx/env-io';
import { build as esbuildBuild, type Plugin as EsbuildPlugin } from 'esbuild';
import { compressAsset, writeBundleFile } from './client-artifacts.js';
import {
  assertContainedInPluginDir,
  describeError,
  isInside,
  isMissingErrno,
  isOutsideBase,
  nativeRealpathSync,
  normalizeContainmentPath,
  realpathOrNull,
  resolveNearestRealpathSync,
  type PluginContainmentErrorOptions,
} from './client-paths.js';
import {
  dedupePreserveOrder,
  inspectPluginDirManifest,
  probeContainedPluginEntry,
  readManifestClientDependencies,
  readManifestDependencies,
  readManifestStringField,
  resolveDeclaredPrebuiltClientPath,
  resolvePluginEntryFromManifest,
  type InspectedPluginDirManifest,
} from './plugin-manifest.js';
import {
  assertOutDirDoesNotEncloseRoot,
  buildPluginClientBundleDir,
  discoverClientModules,
  isPrebuiltArtifactFileName,
  resolveOutDirReal,
  withStagedOutDir,
} from './prebuilt-client.js';

export const STANDALONE_BUNDLE_SIZE_WARNING_BYTES = 512 * 1024;
const BACKEND_ENTRY_FILE = 'index.mjs';
const VIRTUAL_ENTRY_SPEC = '__helmx_standalone_plugin_entry__';
const EXTERNAL_PLUGIN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const BINARY_MODULE_EXT_RE = /\.(?:node|wasm|so|dylib|dll)(?:[?#].*)?$/i;
const COPIED_PREBUILT_FILE_RE = /^[A-Za-z0-9._-]+\.(?:mjs|js)(?:\.gz)?$/i;
const DYNAMIC_NATIVE_LOADERS = new Set(['bindings', 'node-gyp-build', 'prebuild-install', 'node-pre-gyp', '@mapbox/node-pre-gyp', 'cmake-js']);
const NODE_BUILTIN_SET = new Set(builtinModules.flatMap((m) => (m.startsWith('node:') ? [m, m.slice(5)] : [m, `node:${m}`])));
const CONTAINMENT_OPTS: PluginContainmentErrorOptions = { errorCode: 'invalid_plugin_definition', dirDetailKey: 'pluginDir', pathDetailKey: 'path' };

interface ResolvedSourcePlugin {
  dirAbs: string;
  dirReal: string;
  entryReal: string;
  manifest: InspectedPluginDirManifest;
  pluginId: string;
  name?: LocalizedText;
  description?: LocalizedText;
  version?: string;
  dependencies: string[];
  clientDependencies: string[];
  manifestClientRoot?: string;
}

const isValidExternalPluginId = (id: string) => EXTERNAL_PLUGIN_ID_RE.test(id) && !isReservedPluginNamespace(id);

function assertValidExternalPluginId(id: unknown, dirAbs: string, source: string): string {
  if (typeof id !== 'string') {
    throw new HelmxError('invalid_plugin_definition', `External plugin ${dirAbs} ${source} must be a non-empty string`, 400, { pluginDir: dirAbs, source });
  }
  const trimmed = id.trim();
  if (!isValidExternalPluginId(trimmed)) {
    throw new HelmxError(
      'invalid_plugin_definition',
      `External plugin ${dirAbs} ${source} is invalid (must match ${EXTERNAL_PLUGIN_ID_RE}; reserved namespaces, ':', '/', '@', and '.' are forbidden): ${id}`,
      400,
      { pluginDir: dirAbs, pluginId: id, source },
    );
  }
  return trimmed;
}

function resolveSourcePlugin(options: BuildPluginStandaloneBundleOptions): ResolvedSourcePlugin {
  if (typeof options.pluginDir !== 'string' || !options.pluginDir.trim()) {
    throw new HelmxError('invalid_plugin_definition', 'buildPluginStandaloneBundle requires a non-empty pluginDir', 400);
  }
  const dirAbs = resolve(options.pluginDir);
  let dirReal: string;
  try {
    if (!statSync(dirAbs).isDirectory()) throw new HelmxError('invalid_plugin_definition', `Plugin source path is not a directory: ${options.pluginDir}`, 400, { pluginDir: options.pluginDir });
    dirReal = nativeRealpathSync(dirAbs);
  } catch (err) {
    if (err instanceof HelmxError) throw err;
    throw new HelmxError('invalid_plugin_definition', `Plugin source directory is not accessible (${options.pluginDir}): ${describeError(err)}`, 400, { pluginDir: options.pluginDir });
  }

  const manifest = inspectPluginDirManifest(dirAbs, {
    dirAbs,
    dirReal,
    dirDetailKey: 'pluginDir',
    pathDetailKey: 'path',
    ioErrorCode: 'plugin_manifest_invalid',
    ioErrorStatus: 400,
    manifestErrorCode: 'plugin_manifest_invalid',
    manifestErrorStatus: 400,
    allowNonObjectPackageJson: false,
  });
  const entryReal = resolvePluginEntryFromManifest(manifest, {
    missingStatus: 400,
    readFailureCode: 'plugin_manifest_invalid',
    readFailureStatus: 400,
    dirDetailKey: 'pluginDir',
    pluginJsonMainMode: 'standalone',
  });
  const { pluginJson, helmxField, packageJson } = manifest;
  const pkgName = packageJson?.['name'];
  const pluginId =
    options.pluginId !== undefined
      ? assertValidExternalPluginId(options.pluginId, dirAbs, 'pluginId')
      : pluginJson?.['id'] !== undefined
        ? assertValidExternalPluginId(pluginJson['id'], dirAbs, 'plugin.json id')
        : helmxField?.['id'] !== undefined
          ? assertValidExternalPluginId(helmxField['id'], dirAbs, 'package.json helmx.id')
          : typeof pkgName === 'string' && isValidExternalPluginId(pkgName.trim())
            ? pkgName.trim()
            : assertValidExternalPluginId(basename(dirAbs), dirAbs, 'directory name fallback pluginId');

  const name = parseNonEmptyLocalizedText(pluginJson?.['name']) ?? parseNonEmptyLocalizedText(helmxField?.['name']);
  const description =
    parseNonEmptyLocalizedText(pluginJson?.['description']) ??
    parseNonEmptyLocalizedText(helmxField?.['description']) ??
    parseNonEmptyLocalizedText(packageJson?.['description']);
  const rawVersion = pluginJson?.['version'] ?? helmxField?.['version'] ?? packageJson?.['version'];
  const version = typeof rawVersion === 'string' && rawVersion.trim() ? rawVersion.trim() : undefined;
  const manifestClientRoot = readManifestStringField(manifest, 'clientRoot');
  readManifestStringField(manifest, 'clientDist');

  return {
    dirAbs,
    dirReal,
    entryReal,
    manifest,
    pluginId,
    ...(name !== undefined ? { name } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(version !== undefined ? { version } : {}),
    dependencies: readManifestDependencies(manifest),
    clientDependencies: readManifestClientDependencies(manifest),
    ...(manifestClientRoot !== undefined ? { manifestClientRoot } : {}),
  };
}

type ClientBuildPlan =
  | { readonly kind: 'compile'; readonly clientRootReal: string; readonly explicitModules?: readonly string[]; readonly excludeBackendInputs: boolean }
  | { readonly kind: 'copy-prebuilt'; readonly prebuiltDirReal: string; readonly manifest: PrebuiltClientManifest; readonly assetRelFiles: string[] }
  | { readonly kind: 'none' };

function resolveClientPlan(source: ResolvedSourcePlugin, skipOutReal: string | undefined): ClientBuildPlan {
  const { dirAbs, dirReal, pluginId, manifest, manifestClientRoot, entryReal } = source;
  if (manifestClientRoot !== undefined) {
    const resolvedRoot = resolve(dirAbs, manifestClientRoot);
    assertContainedInPluginDir(dirAbs, dirAbs, dirReal, manifestClientRoot, resolvedRoot, 'clientRoot', CONTAINMENT_OPTS);
    let clientRootReal: string;
    try {
      if (!statSync(resolvedRoot).isDirectory()) throw new HelmxError('client_root_invalid', `Plugin ${pluginId} clientRoot is not a directory: ${manifestClientRoot}`, 400, { pluginId, clientRoot: manifestClientRoot });
      clientRootReal = nativeRealpathSync(resolvedRoot);
    } catch (err) {
      if (err instanceof HelmxError) throw err;
      throw new HelmxError('client_root_invalid', `Plugin ${pluginId} clientRoot is missing or inaccessible: ${manifestClientRoot}`, 400, { pluginId, clientRoot: manifestClientRoot });
    }
    return { kind: 'compile', clientRootReal, excludeBackendInputs: normalizeContainmentPath(clientRootReal) === normalizeContainmentPath(dirReal) };
  }

  const probe = (name: string, msg: (d: string) => string) =>
    probeContainedPluginEntry(manifest, name, 'clientRoot', { containment: CONTAINMENT_OPTS, inspectErrorCode: 'client_root_invalid', inspectErrorMessage: (_p, d) => msg(d), inspectErrorDetails: { pluginId } });

  const defaultClient = probe('client', (d) => `Plugin ${pluginId} default client directory cannot be inspected: ${d}`);
  if (defaultClient?.stats.isDirectory() && discoverClientModules(defaultClient.realPath, skipOutReal).length) {
    return { kind: 'compile', clientRootReal: defaultClient.realPath, excludeBackendInputs: false };
  }

  const prebuiltDir = resolveDeclaredPrebuiltClientPath(manifest, {
    containment: CONTAINMENT_OPTS,
    inspectErrorMessage: (_p, d) => `Plugin ${pluginId} ${PREBUILT_CLIENT_DIR_NAME} cannot be accessed: ${d}`,
    inspectErrorDetails: { pluginId },
  });
  if (prebuiltDir !== undefined) {
    const { rootReal, manifest: prebuiltManifest } = verifyPrebuiltClientDir(prebuiltDir, pluginId);
    const assetRelFiles = dedupePreserveOrder(
      Object.values(prebuiltManifest.modules).flatMap((e) => [e.entryFile, ...(e.chunks ?? []).map((c) => prebuiltChunkFileName(e.entryFile, c, pluginId))]),
    ).sort(compareCodeUnit);
    return { kind: 'copy-prebuilt', prebuiltDirReal: nativeRealpathSync(rootReal), manifest: prebuiltManifest, assetRelFiles };
  }

  const rootClient = probe('client.tsx', (d) => `Plugin ${pluginId} client.tsx cannot be inspected: ${d}`);
  if (rootClient?.stats.isFile() && normalizeContainmentPath(rootClient.realPath) !== normalizeContainmentPath(entryReal)) {
    return { kind: 'compile', clientRootReal: dirReal, explicitModules: ['client.tsx'], excludeBackendInputs: false };
  }
  return { kind: 'none' };
}

function assertStandaloneOutDirSafe(pluginId: string, source: ResolvedSourcePlugin, clientPlan: ClientBuildPlan, outDir: string, outReal: string): void {
  assertOutDirDoesNotEncloseRoot(pluginId, `pluginDir (${source.dirAbs})`, source.dirReal, outDir, outReal, { details: { pluginDir: source.dirAbs } });
  if (clientPlan.kind === 'compile') {
    assertOutDirDoesNotEncloseRoot(pluginId, 'clientRoot', clientPlan.clientRootReal, outDir, outReal, { reason: 'refusing build to prevent erasing client source files' });
  } else if (clientPlan.kind === 'copy-prebuilt' && (!isOutsideBase(outReal, clientPlan.prebuiltDirReal) || !isOutsideBase(clientPlan.prebuiltDirReal, outReal))) {
    throw new HelmxError('invalid_plugin_definition', `Plugin ${pluginId} bundle outDir (${outDir}) overlaps source prebuilt client directory; refusing build`, 400, { pluginId, outDir });
  }

  const failUnexpected = (unexpectedEntry: string) => {
    throw new HelmxError(
      'invalid_plugin_definition',
      `Plugin ${pluginId} bundle outDir (${outDir}) already exists and contains non-bundle entry "${unexpectedEntry}"; refusing build to prevent erasing existing files`,
      400,
      { pluginId, outDir, unexpectedEntry },
    );
  };
  let entries;
  try {
    entries = readdirSync(outReal, { withFileTypes: true });
  } catch (err) {
    if (isMissingErrno(err)) return;
    throw err;
  }
  const verifySub = (dir: string, relPrefix: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const rel = relPrefix ? `${relPrefix}/${e.name}` : `${PREBUILT_CLIENT_DIR_NAME}/${e.name}`;
      if (e.isDirectory()) verifySub(join(dir, e.name), rel);
      else if (!e.isFile() || (!isPrebuiltArtifactFileName(e.name) && !COPIED_PREBUILT_FILE_RE.test(e.name))) failUnexpected(rel);
    }
  };
  for (const e of entries) {
    if (e.isFile() && (e.name === 'plugin.json' || e.name === BACKEND_ENTRY_FILE)) continue;
    if (e.isDirectory() && e.name === PREBUILT_CLIENT_DIR_NAME) verifySub(join(outReal, e.name), '');
    else failUnexpected(e.name);
  }
}

const isAllowedBackendExternal = (s: string) => s.startsWith('node:') || NODE_BUILTIN_SET.has(s) || s === '@helmx/protocol' || s.startsWith('@helmx/protocol/');
const barePackageName = (s: string) => (s.startsWith('@') ? s.split('/').slice(0, 2).join('/') : (s.split('/')[0] ?? s));
const isInsideNodeModules = (p: string) => p.split(sep).includes('node_modules');

function buildUnsupportedError(pluginId: string, modules: ReadonlyArray<string>, detail?: string): HelmxError {
  const unique = dedupePreserveOrder(modules);
  return new HelmxError(
    'plugin_bundle_unsupported',
    `Plugin ${pluginId} cannot be statically bundled into a standalone artifact due to native binary or unsupported dynamic module(s): ${unique.join(', ')}${detail ? ` (${detail})` : ''}; use "reference" mode (npm:/git:) instead`,
    422,
    { pluginId, modules: unique },
  );
}

async function bundleBackendEntry(source: ResolvedSourcePlugin, hasClient: boolean): Promise<{ code: string; localInputReals: Set<string> }> {
  const { pluginId, dirReal, entryReal } = source;
  const dirCmp = normalizeContainmentPath(dirReal);
  const virtualEntryCode = [
    `import * as __helmx_mod from ${JSON.stringify(VIRTUAL_ENTRY_SPEC)};`,
    `const __helmx_raw = __helmx_mod.default ?? __helmx_mod.plugin;`,
    `function __helmx_wrap(raw) {`,
    `  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return raw;`,
    `  const next = { ...raw };`,
    `  if (typeof raw.definePlugin === 'function' && !Object.prototype.hasOwnProperty.call(next, 'definePlugin')) next.definePlugin = raw.definePlugin.bind(raw);`,
    `  delete next.clientRoot; delete next.npmDependencies;`,
    hasClient ? `  next.prebuiltClientDir = ${JSON.stringify(`./${PREBUILT_CLIENT_DIR_NAME}`)};` : `  delete next.prebuiltClientDir;`,
    `  return next;`,
    `}`,
    `export default __helmx_wrap(__helmx_raw);`,
  ].join('\n');

  const unsupportedModules: string[] = [];
  let escapeError: HelmxError | undefined;
  const rejectNative = (displayPath: string) => (unsupportedModules.push(displayPath), { errors: [{ text: `Native binary module "${displayPath}" cannot be statically bundled; use "reference" mode instead` }] });
  const rejectEscape = (msg: string, details: Record<string, unknown>) => ((escapeError = new HelmxError('plugin_manifest_invalid', msg, 400, details)), { errors: [{ text: escapeError.message }] });

  const backendPolicyPlugin: EsbuildPlugin = {
    name: 'helmx-standalone-backend-policy',
    setup(b) {
      b.onResolve({ filter: /^__helmx_standalone_plugin_entry__$/ }, () => ({ path: entryReal }));
      b.onResolve({ filter: /.*/ }, async (args) => {
        if (args.pluginData?.helmxChecked === true) return null;
        if (args.path === VIRTUAL_ENTRY_SPEC) return { path: entryReal };
        if (isAllowedBackendExternal(args.path)) return { path: args.path, external: true };
        if (args.path.startsWith('@helmx/')) {
          unsupportedModules.push(args.path);
          return { errors: [{ text: `Private host package "${args.path}" cannot be bundled into standalone external plugins (only @helmx/protocol is permitted)` }] };
        }
        if (BINARY_MODULE_EXT_RE.test(args.path)) {
          return rejectNative(args.path.startsWith('.') && args.resolveDir ? relative(dirReal, resolve(args.resolveDir, args.path)) || args.path : args.path);
        }
        if (!args.path.startsWith('.') && !isAbsolute(args.path) && DYNAMIC_NATIVE_LOADERS.has(barePackageName(args.path))) {
          unsupportedModules.push(args.path);
          return { errors: [{ text: `Dynamic native addon loader "${args.path}" cannot be statically bundled; use "reference" mode instead` }] };
        }

        const isFileUrl = args.path.startsWith('file:');
        const isLocal = args.path === '.' || args.path === '..' || /^(?:\.\.?[\\/]|[A-Za-z]:[\\/])/.test(args.path) || isAbsolute(args.path);
        const importerReal = args.importer && !args.importer.startsWith('<') ? realpathOrNull(args.importer) : null;
        if (!(isLocal || isFileUrl) || !importerReal || !isInside(dirCmp, normalizeContainmentPath(importerReal)) || isInsideNodeModules(relative(dirReal, importerReal))) return null;

        let resolveSpec = args.path;
        let candidateAbs: string;
        if (isFileUrl) {
          try {
            candidateAbs = resolve(fileURLToPath(args.path));
          } catch {
            return rejectEscape(`Plugin ${pluginId} file URL import "${args.path}" is invalid`, { pluginId, specifier: args.path });
          }
          if (BINARY_MODULE_EXT_RE.test(candidateAbs)) return rejectNative(!isOutsideBase(dirReal, candidateAbs) ? relative(dirReal, candidateAbs) || args.path : args.path);
          resolveSpec = candidateAbs;
        } else {
          candidateAbs = isAbsolute(args.path) || /^[A-Za-z]:[\\/]/.test(args.path) ? resolve(args.path) : resolve(args.resolveDir || dirname(importerReal), args.path);
        }

        const nearest = resolveNearestRealpathSync(candidateAbs);
        if (nearest.kind !== 'ok' || isOutsideBase(dirReal, nearest.real)) {
          return rejectEscape(`Plugin ${pluginId} import "${args.path}" escapes plugin directory (${candidateAbs})`, { pluginId, specifier: args.path, target: candidateAbs });
        }
        const resolved = await b.resolve(resolveSpec, { importer: args.importer, kind: args.kind, resolveDir: args.resolveDir, pluginData: { helmxChecked: true } });
        if (resolved.errors.length) return resolved;
        if (BINARY_MODULE_EXT_RE.test(resolved.path)) return rejectNative(relative(dirReal, resolved.path) || resolved.path);
        const targetReal = realpathOrNull(resolved.path) ?? resolve(resolved.path);
        if (isOutsideBase(dirReal, targetReal) && !isInsideNodeModules(relative(dirReal, resolved.path))) {
          return rejectEscape(`Plugin ${pluginId} import "${args.path}" escapes plugin directory (${targetReal})`, { pluginId, specifier: args.path, target: targetReal });
        }
        return resolved;
      });
      b.onLoad({ filter: BINARY_MODULE_EXT_RE }, (args) => rejectNative(!isOutsideBase(dirReal, args.path) ? relative(dirReal, args.path) : args.path));
    },
  };

  let result: Awaited<ReturnType<typeof esbuildBuild>>;
  try {
    result = await esbuildBuild({
      stdin: { contents: virtualEntryCode, resolveDir: dirReal, sourcefile: '__helmx_standalone_entry__.mjs', loader: 'js' },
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
    if (unsupportedModules.length) throw buildUnsupportedError(pluginId, unsupportedModules);
    if (escapeError) throw escapeError;
    const esbuildErrors = (err as { errors?: Array<{ text?: string }> }).errors ?? [];
    const nativeMatches = esbuildErrors.map((e) => e.text ?? '').filter((t) => /\.node\b/i.test(t) || /No loader is configured for "\.(?:node|wasm|so|dylib|dll)"/i.test(t));
    if (nativeMatches.length) throw buildUnsupportedError(pluginId, nativeMatches);
    throw new HelmxError('plugin_bundle_failed', `Failed to bundle backend entry for plugin ${pluginId}: ${describeError(err)}`, 422, {
      pluginId,
      errors: esbuildErrors.map((e) => e.text).filter(Boolean),
    });
  }

  if (unsupportedModules.length) throw buildUnsupportedError(pluginId, unsupportedModules);
  const badWarnings = result.warnings.filter((w) => (w.id === 'empty-glob' && /\.node\b/i.test(w.text)) || w.id === 'unsupported-dynamic-import' || w.id === 'unsupported-require-call');
  if (badWarnings.length) throw buildUnsupportedError(pluginId, badWarnings.map((w) => w.text));

  const outputFile = result.outputFiles?.[0];
  const metafile = result.metafile;
  if (!outputFile || !metafile) throw new HelmxError('plugin_bundle_failed', `Backend esbuild produced no output for plugin ${pluginId}`, 500, { pluginId });

  const unexpectedExternals = Object.values(metafile.outputs).flatMap((o) =>
    (o.imports ?? []).filter((i) => i.external === true && !isAllowedBackendExternal(i.path)).map((i) => i.path),
  );
  if (unexpectedExternals.length) throw buildUnsupportedError(pluginId, unexpectedExternals, 'unbundled external dependency');

  const localInputReals = new Set<string>([normalizeContainmentPath(entryReal)]);
  for (const inputPath of Object.keys(metafile.inputs)) {
    if (inputPath.startsWith('<') || inputPath.includes(':')) continue;
    const abs = resolve(dirReal, inputPath);
    const real = realpathOrNull(abs);
    const target = real ?? abs;
    if (isOutsideBase(dirReal, target) && !isInsideNodeModules(abs) && !isInsideNodeModules(target)) {
      throw new HelmxError('plugin_manifest_invalid', `Plugin ${pluginId} bundled input escapes plugin directory: ${target}`, 400, { pluginId, target });
    }
    if (real) {
      const realCmp = normalizeContainmentPath(real);
      if (isInside(dirCmp, realCmp) && !isInsideNodeModules(relative(dirReal, real))) localInputReals.add(realCmp);
    }
  }

  const code = outputFile.text.includes('Dynamic require of "')
    ? `import{createRequire as __helmx_createRequire}from"node:module";const require=__helmx_createRequire(import.meta.url);\n${outputFile.text}`
    : outputFile.text;
  return { code, localInputReals };
}

export async function buildPluginStandaloneBundle(options: BuildPluginStandaloneBundleOptions): Promise<BuildPluginStandaloneBundleResult> {
  const emitGzip = options.emitGzip ?? false;
  const source = resolveSourcePlugin(options);
  const { pluginId } = source;
  const outReal = resolveOutDirReal(pluginId, options.outDir);
  const skipOutReal = isInside(normalizeContainmentPath(source.dirReal), normalizeContainmentPath(outReal)) ? outReal : undefined;
  const clientPlan = resolveClientPlan(source, skipOutReal);

  assertStandaloneOutDirSafe(pluginId, source, clientPlan, options.outDir, outReal);
  const hasClient = clientPlan.kind !== 'none';
  const backend = await bundleBackendEntry(source, hasClient);
  const resolvedOut = resolve(options.outDir);

  const { files, totalBytes } = await withStagedOutDir(pluginId, resolvedOut, async (stagingOut) => {
    mkdirSync(stagingOut, { recursive: true });
    if (clientPlan.kind === 'compile') {
      let targetModules: readonly string[] | undefined = clientPlan.explicitModules;
      if (targetModules === undefined && clientPlan.excludeBackendInputs) {
        const filtered = discoverClientModules(clientPlan.clientRootReal, skipOutReal).filter((rel) => {
          const real = realpathOrNull(join(clientPlan.clientRootReal, rel));
          if (!real) return true;
          const realCmp = normalizeContainmentPath(real);
          return realCmp !== normalizeContainmentPath(source.entryReal) && (rel.endsWith('.tsx') || !backend.localInputReals.has(realCmp));
        });
        if (!filtered.length) throw new HelmxError('client_root_invalid', `Plugin ${pluginId} has no frontend .ts/.tsx entry modules under clientRoot`, 400, { pluginId });
        targetModules = filtered;
      }
      const npmRoots: PluginClientNpmRoot[] = source.clientDependencies.length ? [{ specifiers: source.clientDependencies, packageRoot: source.dirReal }] : [];
      await buildPluginClientBundleDir({
        pluginId,
        clientRoot: clientPlan.clientRootReal,
        outDir: join(stagingOut, PREBUILT_CLIENT_DIR_NAME),
        ...(targetModules ? { modules: targetModules } : {}),
        ...(npmRoots.length ? { npmRoots } : {}),
        emitGzip,
      });
    } else if (clientPlan.kind === 'copy-prebuilt') {
      const destClientDir = join(stagingOut, PREBUILT_CLIENT_DIR_NAME);
      mkdirSync(destClientDir, { recursive: true });
      for (const relFile of clientPlan.assetRelFiles) {
        const destPath = join(destClientDir, relFile);
        mkdirSync(dirname(destPath), { recursive: true });
        const text = readFileSync(join(clientPlan.prebuiltDirReal, relFile), 'utf8');
        await writeBundleFile(destPath, text);
        if (emitGzip) await writeBundleFile(`${destPath}.gz`, await compressAsset(Buffer.from(text, 'utf8')));
      }
      await writeBundleFile(join(destClientDir, PREBUILT_CLIENT_MANIFEST_FILE), `${JSON.stringify(clientPlan.manifest, null, 2)}\n`);
    }

    await writeBundleFile(join(stagingOut, BACKEND_ENTRY_FILE), backend.code);
    const slimManifest: Record<string, unknown> = {
      id: source.pluginId,
      ...(source.name !== undefined ? { name: source.name } : {}),
      ...(source.description !== undefined ? { description: source.description } : {}),
      ...(source.version !== undefined ? { version: source.version } : {}),
      main: BACKEND_ENTRY_FILE,
      ...(hasClient ? { clientDist: `./${PREBUILT_CLIENT_DIR_NAME}` } : {}),
      ...(source.dependencies.length ? { dependencies: [...source.dependencies] } : {}),
    };
    await writeBundleFile(join(stagingOut, 'plugin.json'), `${JSON.stringify(slimManifest, null, 2)}\n`);

    const collectedFiles: string[] = [];
    let bytes = 0;
    const walk = (absDir: string, relPrefix: string): void => {
      for (const e of readdirSync(absDir, { withFileTypes: true }).sort((a, b) => compareCodeUnit(a.name, b.name))) {
        const abs = join(absDir, e.name);
        const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
        if (e.isDirectory()) walk(abs, rel);
        else if (e.isFile()) {
          collectedFiles.push(rel);
          bytes += statSync(abs).size;
        }
      }
    };
    walk(stagingOut, '');
    collectedFiles.sort(compareCodeUnit);

    if (options.verifyDir) {
      try {
        await options.verifyDir(stagingOut);
      } catch (err) {
        if (err instanceof HelmxError && err.code === 'plugin_bundle_doctor_failed') throw err;
        throw new HelmxError('plugin_bundle_doctor_failed', `Standalone plugin bundle verification failed for ${pluginId}: ${describeError(err)}`, 422, {
          pluginId,
          outDir: resolvedOut,
          cause: err instanceof HelmxError ? { code: err.code, message: err.message, details: err.details } : describeError(err),
        });
      }
    }
    return { files: collectedFiles, totalBytes: bytes };
  });

  const sizeWarning =
    totalBytes > STANDALONE_BUNDLE_SIZE_WARNING_BYTES
      ? `Standalone bundle for plugin ${pluginId} is ${(totalBytes / 1024).toFixed(1)} KiB (exceeds ${STANDALONE_BUNDLE_SIZE_WARNING_BYTES / 1024} KiB threshold); consider trimming dependencies or publishing via "reference" mode (npm:/git:)`
      : undefined;
  return { pluginId, outDir: resolvedOut, files, totalBytes, hasClient, ...(sizeWarning ? { sizeWarning } : {}) };
}
