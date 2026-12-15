/**
 * Two-pass esbuild bundler for plugin `client.tsx` modules:
 * Pass 1 bundles with `splitting: true`, containment/CSS/shared-shim plugins, and build-time CSS scoping;
 * Pass 2 minifies single-entry bundles or emits namespace-bridged async chunks for Blob-URL lazy loading.
 */
import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { HelmxError, PLUGIN_CLIENT_CSS_EXPORT, type PluginClientNpmRoot } from '@helmx/protocol';
import { build, transform } from 'esbuild';
import { compressAsset } from './client-artifacts.js';
import {
  collectDynamicUnits,
  collectSharedAsyncChunks,
  collectStaticImportClosure,
  computeChunkPreloads,
  findEntryOutput,
  type ChunkGraphNode,
} from './client-chunk-graph.js';
import { buildDepsList, collectLocalDependencies, collectNpmDependencies, type DepsListFile } from './client-cache.js';
import { appendCssExport, containmentPlugin, cssPolicyPlugin, sharedShimPlugin } from './client-containment.js';
import { describeError } from './client-paths.js';
import { scopePluginCss } from './plugin-css-scope.js';

export interface BuiltClientArtifacts {
  mainJs: string;
  entryExports: string[];
  list: DepsListFile;
  chunks: Record<string, { code: string; gzipped?: Uint8Array }>;
}

const PASS2_OPTIONS = {
  format: 'esm',
  target: 'es2022',
  sourcemap: false,
  minifyWhitespace: true,
  minifyIdentifiers: true,
  minifySyntax: true,
  logLevel: 'silent',
} as const;

const wrapCompileError = (pluginId: string, moduleRef: string, phase: string, err: unknown): HelmxError =>
  err instanceof HelmxError
    ? err
    : new HelmxError('client_compile_failed', `plugin ${pluginId} ${phase} ${moduleRef} failed: ${describeError(err)}`, 422, { pluginId, module: moduleRef });

export async function compileClientBundle(params: {
  pluginId: string;
  rootReal: string;
  entryReal: string;
  moduleRef: string;
  stagingDir: string;
  npmRoots: ReadonlyArray<PluginClientNpmRoot>;
}): Promise<BuiltClientArtifacts> {
  const { pluginId, rootReal, entryReal, moduleRef, stagingDir, npmRoots } = params;
  let pass1: Awaited<ReturnType<typeof build>>;
  try {
    pass1 = await build({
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
      plugins: [sharedShimPlugin(), containmentPlugin(pluginId, rootReal, entryReal, npmRoots), cssPolicyPlugin(pluginId)],
    });
  } catch (err) {
    throw wrapCompileError(pluginId, moduleRef, 'compile', err);
  }

  const { metafile, outputFiles } = pass1;
  if (!metafile || !outputFiles) throw new HelmxError('client_compile_failed', `plugin ${pluginId} Pass 1 build produced no metafile or outputFiles`, 500);
  if (Object.values(metafile.outputs).some((f) => f.exports?.includes(PLUGIN_CLIENT_CSS_EXPORT))) {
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
  for (const f of outputFiles) {
    const b = basename(f.path);
    if (b.endsWith('.css')) cssFiles.push(f.text);
    else if (b.endsWith('.js')) virtualFiles.set(b, f.text);
  }
  for (const [outPath, meta] of Object.entries(metafile.outputs)) if (outPath.endsWith('.js')) metaByBase.set(basename(outPath), meta);

  const entryBaseName = findEntryOutput(metaByBase, moduleRef);
  if (!entryBaseName || virtualFiles.size !== metaByBase.size) {
    throw new HelmxError('client_compile_failed', `plugin ${pluginId} compile ${moduleRef} could not uniquely locate entry JS output`, 500, { pluginId, module: moduleRef });
  }

  const rawCss = cssFiles.join('\n');
  const css = rawCss ? scopePluginCss(rawCss, pluginId) : '';
  const hasCss = css.length > 0;
  const dependencies = collectLocalDependencies(metafile, rootReal);
  const npmDeps = collectNpmDependencies(metafile, rootReal, npmRoots);
  const baseClosure = collectStaticImportClosure(metaByBase, entryBaseName);
  const dynamicTargets = collectDynamicUnits(metaByBase, entryBaseName);
  const entryExports = [...(metaByBase.get(entryBaseName)?.exports ?? []), ...(hasCss ? [PLUGIN_CLIENT_CSS_EXPORT] : [])];

  if (!dynamicTargets.size) {
    let minified: string;
    try {
      minified = (await transform(virtualFiles.get(entryBaseName)!, { ...PASS2_OPTIONS, loader: 'js', sourcefile: entryBaseName })).code;
    } catch (err) {
      throw wrapCompileError(pluginId, moduleRef, 'minify', err);
    }
    return {
      mainJs: appendCssExport(minified, css),
      entryExports,
      list: buildDepsList({ pluginId, rootReal, moduleRef, dependencies, npmDeps, npmRoots, hasCss }),
      chunks: {},
    };
  }

  const sharedAsyncChunks = collectSharedAsyncChunks(metaByBase, baseClosure);
  const list = buildDepsList({ pluginId, rootReal, moduleRef, dependencies, npmDeps, npmRoots, chunks: [...sharedAsyncChunks, ...dynamicTargets], hasCss });
  const contentHash = list.contentHash;
  const chunkDeps = Object.fromEntries([...dynamicTargets].map((t) => [t, computeChunkPreloads(metaByBase, sharedAsyncChunks, t)]));
  const allUnits = new Set<string>([...sharedAsyncChunks, ...dynamicTargets]);
  const shareKey = (file: string) => JSON.stringify(`${pluginId}\0${moduleRef}\0${contentHash}\0${file}`);
  const bridgeOf = (file: string) => `__helmx_ns__:${file}`;

  for (const file of new Set([...baseClosure, ...sharedAsyncChunks])) {
    if (file === entryBaseName) continue;
    virtualFiles.set(bridgeOf(file), `import * as __helmx_ns from ${JSON.stringify(`__helmx_chunk__:${file}`)};\n;(globalThis.__helmx_chunk_share ??= {})[${shareKey(file)}] = __helmx_ns;\n`);
  }
  const mainRegistrations = [...baseClosure].filter((f) => f !== entryBaseName).map((f) => `import ${JSON.stringify(bridgeOf(f))};`).join('\n');
  const dynPrefix = `__HELMX_DYN_${randomUUID().replace(/-/g, '')}__:`;
  const dynImportPattern = new RegExp(`import\\s*\\(\\s*(["'\`])${dynPrefix}([^"'\`]+)\\1\\s*\\)`, 'g');

  async function bundleUnit(unitName: string, isMain: boolean): Promise<string> {
    const raw = virtualFiles.get(!isMain && sharedAsyncChunks.has(unitName) ? bridgeOf(unitName) : unitName);
    if (raw === undefined) throw new HelmxError('client_compile_failed', `Missing virtual file ${unitName}`, 500);
    const res = await build({
      stdin: { contents: isMain && mainRegistrations ? `${mainRegistrations}\n${raw}` : raw, loader: 'js', sourcefile: unitName },
      bundle: true,
      platform: 'browser',
      ...PASS2_OPTIONS,
      write: false,
      plugins: [
        {
          name: 'pass2-resolver',
          setup(b) {
            b.onResolve({ filter: /.*/ }, (args) => {
              if (args.kind === 'dynamic-import') return { path: `${dynPrefix}${basename(args.path)}`, external: true };
              if (args.kind !== 'import-statement') return null;
              if (args.path.startsWith('__helmx_ns__:')) return { path: args.path, namespace: 'vfs' };
              if (args.path.startsWith('__helmx_chunk__:')) return { path: basename(args.path.slice('__helmx_chunk__:'.length)), namespace: 'vfs' };
              const target = basename(args.path);
              return !isMain && (baseClosure.has(target) || sharedAsyncChunks.has(target)) && target !== unitName
                ? { path: target, namespace: 'proxy' }
                : { path: target, namespace: 'vfs' };
            });
            b.onLoad({ filter: /.*/, namespace: 'proxy' }, (args) => {
              const exports = metaByBase.get(args.path)?.exports ?? [];
              const lines = [
                `const __s = globalThis.__helmx_chunk_share?.[${shareKey(args.path)}];`,
                `if (!__s) throw new Error(${JSON.stringify(`Missing shared plugin chunk namespace: ${args.path}`)});`,
                ...(exports.length ? exports.map((e) => (e === 'default' ? 'export default __s["default"];' : `export const ${e} = __s[${JSON.stringify(e)}];`)) : ['export {};']),
              ];
              return { contents: lines.join('\n'), loader: 'js' };
            });
            b.onLoad({ filter: /.*/, namespace: 'vfs' }, (args) => {
              const contents = virtualFiles.get(args.path);
              return contents === undefined ? { errors: [{ text: `Missing virtual file: ${args.path}` }] } : { contents, loader: 'js' };
            });
          },
        },
      ],
    });
    const output = res.outputFiles[0]!.text.replace(dynImportPattern, (_m, _q: string, target: string) => {
      if (!allUnits.has(target)) {
        throw new HelmxError('client_compile_failed', `Unknown dynamic chunk target "${target}" in ${moduleRef}`, 500, { pluginId, module: moduleRef, target });
      }
      return `globalThis.__helmx_import_chunk(${JSON.stringify(pluginId)}, ${JSON.stringify(moduleRef)}, ${JSON.stringify(contentHash)}, ${JSON.stringify(target)}, ${JSON.stringify(chunkDeps[target] ?? [])})`;
    });
    if (output.includes(dynPrefix)) {
      throw new HelmxError('client_compile_failed', `Unrewritten dynamic import marker remained in converged bundle for ${moduleRef}`, 500, { pluginId, module: moduleRef, unitName });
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
      [...allUnits].map(async (unitName) => {
        const code = await bundleUnit(unitName, false);
        chunks[unitName] = { code, gzipped: await compressAsset(Buffer.from(code, 'utf8')) };
      }),
    );
  } catch (err) {
    throw wrapCompileError(pluginId, moduleRef, 'chunk convergence', err);
  }
  return { mainJs, entryExports, list, chunks };
}
