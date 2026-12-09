/**
 * Two-pass esbuild bundler for plugin `client.tsx` modules:
 * - Pass 1 runs in-memory esbuild with `splitting: true` and containment/CSS/shared-shim plugins:
 *   esbuild itself partitions the graph (entry, `import()` units, shared chunks), bundles CSS, and
 *   resolves shared dependencies onto `globalThis.__helmx_shared_*`; the merged CSS is scoped at build
 *   time via `scopePluginCss(rawCss, pluginId)` and exported as `__helmxClientCss`;
 * - Pass 2 minifies the entry (a single self-contained bundle when no dynamic imports exist) or
 *   emits namespace-bridged async chunks (`__helmx_chunk_share` + `__helmx_import_chunk`) for
 *   Bearer-safe Blob URL lazy loading (Blob URLs cannot resolve relative chunk imports).
 */
import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { gzip, gzipSync } from 'node:zlib';
import { HelmxError, PLUGIN_CLIENT_CSS_EXPORT, type PluginClientNpmRoot } from '@helmx/protocol';
import { build, transform } from 'esbuild';
import {
  collectDynamicUnits,
  collectSharedAsyncChunks,
  collectStaticImportClosure,
  computeChunkPreloads,
  findEntryOutput,
  type ChunkGraphNode,
} from './client-chunk-graph.js';
import {
  buildDepsList,
  collectLocalDependencies,
  collectNpmDependencies,
  type DepsListFile,
} from './client-cache.js';
import {
  appendCssExport,
  containmentPlugin,
  cssPolicyPlugin,
  sharedShimPlugin,
} from './client-containment.js';
import { scopePluginCss } from './plugin-css-scope.js';

export interface BuiltClientArtifacts {
  mainJs: string;
  entryExports: string[];
  list: DepsListFile;
  chunks: Record<string, { code: string; gzipped?: Uint8Array }>;
}

function wrapCompileError(pluginId: string, moduleRef: string, phase: string, err: unknown): HelmxError {
  if (err instanceof HelmxError) return err;
  const message = err instanceof Error ? err.message : String(err);
  return new HelmxError('client_compile_failed', `plugin ${pluginId} ${phase} ${moduleRef} failed: ${message}`, 422, {
    pluginId,
    module: moduleRef,
  });
}

/** Runs Pass 1 + Pass 2 esbuild compilation and returns the converged bundle artifacts + manifest. */
export async function compileClientBundle(params: {
  pluginId: string;
  rootReal: string;
  entryReal: string;
  moduleRef: string;
  stagingDir: string;
  npmRoots: ReadonlyArray<PluginClientNpmRoot>;
}): Promise<BuiltClientArtifacts> {
  const { pluginId, rootReal, entryReal, moduleRef, stagingDir, npmRoots } = params;

  let pass1Result: Awaited<ReturnType<typeof build>>;
  try {
    pass1Result = await build({
      entryPoints: [entryReal],
      bundle: true,
      splitting: true,
      format: 'esm',
      target: 'es2022',
      platform: 'browser',
      jsx: 'automatic',
      write: false,
      sourcemap: false,
      metafile: true,
      absWorkingDir: rootReal,
      outdir: join(stagingDir, '__virtual_out__'),
      logLevel: 'silent',
      plugins: [
        sharedShimPlugin(),
        containmentPlugin(pluginId, rootReal, entryReal, npmRoots),
        cssPolicyPlugin(pluginId),
      ],
    });
  } catch (err) {
    throw wrapCompileError(pluginId, moduleRef, 'compile', err);
  }

  const pass1Metafile = pass1Result.metafile;
  const pass1OutputFiles = pass1Result.outputFiles;
  if (!pass1Metafile || !pass1OutputFiles) {
    throw new HelmxError('client_compile_failed', `plugin ${pluginId} Pass 1 build produced no metafile or outputFiles`, 500);
  }

  // Guard the compiler-reserved CSS export name against accidental collision.
  if (Object.values(pass1Metafile.outputs).some((file) => file.exports?.includes(PLUGIN_CLIENT_CSS_EXPORT))) {
    throw new HelmxError(
      'client_compile_failed',
      `plugin ${pluginId} module ${moduleRef} uses reserved compiler export name "${PLUGIN_CLIENT_CSS_EXPORT}"; please rename that export`,
      422,
      { pluginId, module: moduleRef, reservedExport: PLUGIN_CLIENT_CSS_EXPORT },
    );
  }

  const virtualFiles = new Map<string, string>();
  const metaByBase = new Map<string, ChunkGraphNode>();
  const cssFiles: string[] = [];
  for (const f of pass1OutputFiles) {
    const b = basename(f.path);
    if (b.endsWith('.css')) cssFiles.push(f.text);
    else if (b.endsWith('.js')) virtualFiles.set(b, f.text);
  }
  for (const [outPath, meta] of Object.entries(pass1Metafile.outputs)) {
    if (outPath.endsWith('.js')) metaByBase.set(basename(outPath), meta);
  }
  // Pass 1 is a single-entry build: without `import()` targets esbuild emits exactly one JS output.
  const entryBaseName = findEntryOutput(metaByBase, moduleRef);
  if (entryBaseName === undefined || virtualFiles.size !== metaByBase.size) {
    throw new HelmxError('client_compile_failed', `plugin ${pluginId} compile ${moduleRef} could not uniquely locate entry JS output`, 500, {
      pluginId,
      module: moduleRef,
    });
  }

  const rawCss = cssFiles.join('\n');
  const css = rawCss.length > 0 ? scopePluginCss(rawCss, pluginId) : '';
  const hasCss = css.length > 0;
  const dependencies = collectLocalDependencies(pass1Metafile, rootReal);
  const npmDeps = collectNpmDependencies(pass1Metafile, rootReal, npmRoots);
  const baseClosure = collectStaticImportClosure(metaByBase, entryBaseName);
  const dynamicTargets = collectDynamicUnits(metaByBase, entryBaseName);
  const entryExports = [...(metaByBase.get(entryBaseName)?.exports ?? []), ...(hasCss ? [PLUGIN_CLIENT_CSS_EXPORT] : [])];

  // Fast path: no dynamic imports -> the single Pass 1 output only needs minification.
  if (dynamicTargets.size === 0) {
    const mainJs = appendCssExport(await minifyJs(pluginId, moduleRef, virtualFiles.get(entryBaseName)!, entryBaseName), css);
    const list = buildDepsList({
      pluginId,
      rootReal,
      moduleRef,
      dependencies,
      npmDeps,
      npmRoots,
      entryExports,
      hasCss,
    });
    return { mainJs, entryExports, list, chunks: {} };
  }

  // Split path: shared async chunks become standalone namespace-bridge files that dynamic units preload.
  const sharedAsyncChunks = collectSharedAsyncChunks(metaByBase, baseClosure);
  const list = buildDepsList({
    pluginId,
    rootReal,
    moduleRef,
    dependencies,
    npmDeps,
    npmRoots,
    entryExports,
    chunks: [...sharedAsyncChunks, ...dynamicTargets],
    hasCss,
  });

  const { mainJs, chunks } = await convergeSplitBundles({
    pluginId,
    moduleRef,
    contentHash: list.contentHash,
    entryBaseName,
    css,
    virtualFiles,
    metaByBase,
    baseClosure,
    sharedAsyncChunks,
    dynamicTargets,
  });

  return { mainJs, entryExports, list, chunks };
}

const gzipAsync = promisify(gzip);
const ASYNC_GZIP_THRESHOLD_BYTES = 32 * 1024;

/** Shared Pass 2 output options: ES2022 ESM, minified, no sourcemap. */
const PASS2_OPTIONS = {
  format: 'esm',
  target: 'es2022',
  sourcemap: false,
  minifyWhitespace: true,
  minifyIdentifiers: true,
  minifySyntax: true,
  logLevel: 'silent',
} as const;

/** Minifies one already-bundled Pass 1 output (syntax only; no module resolution). */
async function minifyJs(pluginId: string, moduleRef: string, code: string, sourcefile: string): Promise<string> {
  try {
    return (await transform(code, { ...PASS2_OPTIONS, loader: 'js', sourcefile })).code;
  } catch (err) {
    throw wrapCompileError(pluginId, moduleRef, 'minify', err);
  }
}

/**
 * Pass 2 of the split path. Every Pass 1 chunk becomes a self-contained Blob-URL unit whose cross-chunk
 * bindings go through `globalThis.__helmx_chunk_share` (keyed by plugin / module / content hash / chunk):
 * - the main unit inlines the entry's static closure and registers each of those chunk namespaces via
 *   `import * as ns` bridges (esbuild then keeps every export kind and plugin instances stay isolated);
 * - a shared async chunk unit is its own namespace bridge (registered when preloaded);
 * - a dynamic unit reads the chunks it needs through generated proxy modules and calls
 *   `globalThis.__helmx_import_chunk(pluginId, moduleRef, hash, chunk, preloads)` for dynamic imports.
 */
async function convergeSplitBundles(params: {
  pluginId: string;
  moduleRef: string;
  contentHash: string;
  entryBaseName: string;
  css: string;
  virtualFiles: Map<string, string>;
  metaByBase: ReadonlyMap<string, ChunkGraphNode>;
  baseClosure: ReadonlySet<string>;
  sharedAsyncChunks: ReadonlySet<string>;
  dynamicTargets: ReadonlySet<string>;
}): Promise<{ mainJs: string; chunks: Record<string, { code: string; gzipped?: Uint8Array }> }> {
  const { pluginId, moduleRef, contentHash, entryBaseName, css, virtualFiles, metaByBase, baseClosure, sharedAsyncChunks, dynamicTargets } = params;
  const chunkDeps: Record<string, string[]> = {};
  for (const target of dynamicTargets) chunkDeps[target] = computeChunkPreloads(metaByBase, sharedAsyncChunks, target);
  const allUnits = new Set<string>([...sharedAsyncChunks, ...dynamicTargets]);
  const shareKey = (file: string): string => JSON.stringify(`${pluginId}\0${moduleRef}\0${contentHash}\0${file}`);
  const bridgeOf = (file: string): string => `__helmx_ns__:${file}`;
  for (const file of new Set([...baseClosure, ...sharedAsyncChunks])) {
    if (file === entryBaseName) continue;
    virtualFiles.set(
      bridgeOf(file),
      `import * as __helmx_ns from ${JSON.stringify(`__helmx_chunk__:${file}`)};\n` +
        `;(globalThis.__helmx_chunk_share ??= {})[${shareKey(file)}] = __helmx_ns;\n`,
    );
  }
  const mainRegistrations = [...baseClosure]
    .filter((file) => file !== entryBaseName)
    .map((file) => `import ${JSON.stringify(bridgeOf(file))};`)
    .join('\n');

  // esbuild keeps dynamic imports of external paths verbatim; the per-build prefix lets the rewrite
  // below target exactly those calls and never a user string literal.
  const dynPrefix = `__HELMX_DYN_${randomUUID().replace(/-/g, '')}__:`;
  const dynImportPattern = new RegExp(`import\\s*\\(\\s*(["'\`])${dynPrefix}([^"'\`]+)\\1\\s*\\)`, 'g');

  async function bundleUnit(unitName: string, isMain: boolean): Promise<string> {
    const isSharedBridge = !isMain && sharedAsyncChunks.has(unitName);
    let unitCode = virtualFiles.get(isSharedBridge ? bridgeOf(unitName) : unitName);
    if (unitCode === undefined) {
      throw new HelmxError('client_compile_failed', `Missing virtual file ${unitName}`, 500);
    }
    if (isMain && mainRegistrations.length > 0) unitCode = `${mainRegistrations}\n${unitCode}`;
    const res = await build({
      stdin: { contents: unitCode, loader: 'js', sourcefile: unitName },
      bundle: true,
      platform: 'browser',
      ...PASS2_OPTIONS,
      write: false,
      plugins: [
        {
          name: 'pass2-resolver',
          setup(b) {
            b.onResolve({ filter: /.*/ }, (args) => {
              if (args.kind === 'dynamic-import') {
                return { path: `${dynPrefix}${basename(args.path)}`, external: true };
              }
              if (args.kind !== 'import-statement') return null;
              if (args.path.startsWith('__helmx_ns__:')) return { path: args.path, namespace: 'vfs' };
              if (args.path.startsWith('__helmx_chunk__:')) {
                return { path: basename(args.path.slice('__helmx_chunk__:'.length)), namespace: 'vfs' };
              }
              const target = basename(args.path);
              // Units never inline chunks owned by the main unit or by a standalone shared chunk: they
              // consume the single registered instance through a proxy instead.
              if (!isMain && (baseClosure.has(target) || sharedAsyncChunks.has(target)) && target !== unitName) {
                return { path: target, namespace: 'proxy' };
              }
              return { path: target, namespace: 'vfs' };
            });
            b.onLoad({ filter: /.*/, namespace: 'proxy' }, (args) => {
              const exports = metaByBase.get(args.path)?.exports ?? [];
              const proxy = [
                `const __s = globalThis.__helmx_chunk_share?.[${shareKey(args.path)}];`,
                `if (!__s) throw new Error(${JSON.stringify(`Missing shared plugin chunk namespace: ${args.path}`)});`,
                ...exports.map((exp) => (exp === 'default' ? 'export default __s["default"];' : `export const ${exp} = __s[${JSON.stringify(exp)}];`)),
                ...(exports.length === 0 ? ['export {};'] : []),
              ];
              return { contents: proxy.join('\n'), loader: 'js' };
            });
            b.onLoad({ filter: /.*/, namespace: 'vfs' }, (args) => {
              const content = virtualFiles.get(args.path);
              return content === undefined ? { errors: [{ text: `Missing virtual file: ${args.path}` }] } : { contents: content, loader: 'js' };
            });
          },
        },
      ],
    });
    const output = res.outputFiles[0]!.text.replace(dynImportPattern, (_match, _quote: string, target: string) => {
      if (!allUnits.has(target)) {
        throw new HelmxError('client_compile_failed', `Unknown dynamic chunk target "${target}" in ${moduleRef}`, 500, {
          pluginId,
          module: moduleRef,
          target,
        });
      }
      return `globalThis.__helmx_import_chunk(${JSON.stringify(pluginId)}, ${JSON.stringify(moduleRef)}, ${JSON.stringify(contentHash)}, ${JSON.stringify(target)}, ${JSON.stringify(chunkDeps[target] ?? [])})`;
    });
    if (output.includes(dynPrefix)) {
      throw new HelmxError(
        'client_compile_failed',
        `Unrewritten dynamic import marker remained in converged bundle for ${moduleRef}`,
        500,
        { pluginId, module: moduleRef, unitName },
      );
    }
    return output;
  }

  let mainJs: string;
  try {
    mainJs = appendCssExport(await bundleUnit(entryBaseName, true), css);
  } catch (err) {
    throw wrapCompileError(pluginId, moduleRef, 'main bundle convergence', err);
  }

  const chunks: Record<string, { code: string; gzipped?: Uint8Array }> = {};
  try {
    await Promise.all(
      Array.from(allUnits).map(async (unitName) => {
        const code = await bundleUnit(unitName, false);
        const codeBuf = Buffer.from(code, 'utf8');
        const gzipped = codeBuf.byteLength >= ASYNC_GZIP_THRESHOLD_BYTES ? await gzipAsync(codeBuf) : gzipSync(codeBuf);
        chunks[unitName] = { code, gzipped };
      }),
    );
  } catch (err) {
    throw wrapCompileError(pluginId, moduleRef, 'chunk convergence', err);
  }

  return { mainJs, chunks };
}
