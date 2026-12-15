/**
 * Prebuilt client bundle builder (`buildPluginClientBundleDir`): compiles plugin client entry
 * modules into a static `dist-client/` directory with `manifest.json`, `.mjs`/`.js`, and `.gz` siblings.
 */
import { randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import {
  HelmxError,
  PREBUILT_CLIENT_MANIFEST_FILE,
  PREBUILT_CLIENT_MANIFEST_VERSION,
  assertModuleRefShape,
  assertPrebuiltClientManifest,
  compareCodeUnit,
  type BuildPluginClientBundleDirOptions,
  type BuildPluginClientBundleDirResult,
  type PrebuiltClientManifest,
  type PrebuiltClientModuleEntry,
} from '@helmx/protocol';
import { swapDirectoryAtomically } from '@helmx/env-io';
import { writeBundleFile, writePrebuiltModuleArtifacts } from './client-artifacts.js';
import { compileClientBundle } from './client-bundler.js';
import {
  assertEntryInsideRoot,
  describeError,
  isMissingErrno,
  isOutsideBase,
  nativeRealpathSync,
  normalizeContainmentPath,
  realPathOrThrow,
  resolveNearestRealpathSync,
  safeFileName,
} from './client-paths.js';
import { dedupePreserveOrder } from './plugin-manifest.js';

export { nativeRealpathSync, normalizeContainmentPath };

const CLIENT_ENTRY_PATTERN = /\.(ts|tsx)$/;
const DECLARATION_FILE_PATTERN = /\.d\.[cm]?ts$/i;
const PREBUILT_ARTIFACT_FILE_PATTERN =
  /^[A-Za-z0-9._-]+-[0-9a-f]{6}\.[0-9a-f]{16,64}(?:\.mjs(?:\.gz)?|\.chunk\.[A-Za-z0-9._-]+\.js(?:\.gz)?)$/i;

export const isPrebuiltArtifactFileName = (name: string): boolean =>
  name === PREBUILT_CLIENT_MANIFEST_FILE || PREBUILT_ARTIFACT_FILE_PATTERN.test(name);

export function discoverClientModules(clientRootReal: string, skipDirReal?: string): string[] {
  const skipCmp = skipDirReal !== undefined ? normalizeContainmentPath(skipDirReal) : undefined;
  const found: string[] = [];
  const visit = (dir: string, relPrefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => compareCodeUnit(a.name, b.name))) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const abs = join(dir, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (skipCmp === undefined || normalizeContainmentPath(nativeRealpathSync(abs)) !== skipCmp) visit(abs, rel);
      } else if ((entry.isFile() || entry.isSymbolicLink()) && CLIENT_ENTRY_PATTERN.test(entry.name) && !DECLARATION_FILE_PATTERN.test(entry.name)) {
        found.push(rel);
      }
    }
  };
  visit(clientRootReal, '');
  return found;
}

export async function swapStagingIntoPlace(pluginId: string, stagingOut: string, resolvedOut: string): Promise<void> {
  const backupOut = `${stagingOut}.prev`;
  await swapDirectoryAtomically(stagingOut, resolvedOut, backupOut, {
    formatRestoreError: ({ swapError, restoreError }) =>
      new HelmxError(
        'client_compile_failed',
        `prebuilt client swap failed (${describeError(swapError)}); backup restore failed (${describeError(restoreError)}); previous bundle preserved at ${backupOut}`,
        500,
        { pluginId, outDir: resolvedOut, backupOut },
      ),
  });
}

export async function withStagedOutDir<T>(pluginId: string, resolvedOut: string, buildFn: (stagingOut: string) => Promise<T>): Promise<T> {
  const stagingOut = join(dirname(resolvedOut), `.${basename(resolvedOut)}.staging-${process.pid}-${randomUUID().slice(0, 8)}`);
  try {
    const result = await buildFn(stagingOut);
    await swapStagingIntoPlace(pluginId, stagingOut, resolvedOut);
    return result;
  } finally {
    rmSync(stagingOut, { recursive: true, force: true });
  }
}

export function resolveOutDirReal(pluginId: string, outDir: string): string {
  const fail = (msg: string) => new HelmxError('invalid_plugin_definition', msg, 400, { pluginId, outDir });
  if (typeof outDir !== 'string' || !outDir.trim()) throw fail(`plugin ${pluginId} outDir must be a non-empty path`);
  const resolvedOut = resolve(outDir);
  try {
    if (lstatSync(resolvedOut).isSymbolicLink()) throw fail(`plugin ${pluginId} outDir cannot be a symbolic link: ${outDir}`);
  } catch (err) {
    if (err instanceof HelmxError) throw err;
    if ((err as NodeJS.ErrnoException).code === 'ELOOP') throw fail(`plugin ${pluginId} outDir contains a symlink loop: ${outDir}`);
    if (!isMissingErrno(err)) throw err;
  }
  let resolved: ReturnType<typeof resolveNearestRealpathSync>;
  try {
    resolved = resolveNearestRealpathSync(resolvedOut);
  } catch (err) {
    if (isMissingErrno(err)) throw fail(`plugin ${pluginId} outDir cannot resolve ancestor: ${outDir}`);
    throw err;
  }
  if (resolved.kind === 'symlink-loop') throw fail(`plugin ${pluginId} outDir contains a symlink loop: ${outDir}`);
  if (resolved.kind === 'dangling-symlink') throw fail(`plugin ${pluginId} outDir points through a dangling symlink: ${outDir}`);
  if (!statSync(resolved.existingAncestor).isDirectory()) {
    throw fail(`plugin ${pluginId} outDir ${resolved.trailing.length === 0 ? 'is not a directory' : 'parent is not a directory'}: ${outDir}`);
  }
  if (dirname(resolved.real) === resolved.real || dirname(resolvedOut) === resolvedOut) throw fail(`plugin ${pluginId} outDir cannot be a filesystem root: ${outDir}`);
  return resolved.real;
}

export function assertOutDirDoesNotEncloseRoot(
  pluginId: string,
  targetLabel: string,
  targetReal: string,
  outDir: string,
  outReal: string,
  options?: { readonly reason?: string; readonly details?: Record<string, unknown> },
): void {
  if (!isOutsideBase(outReal, targetReal)) {
    throw new HelmxError(
      'invalid_plugin_definition',
      `plugin ${pluginId} outDir (${outDir}) equals or encloses ${targetLabel}; ${options?.reason ?? 'refusing build to prevent erasing source files'}`,
      400,
      { pluginId, outDir, ...options?.details },
    );
  }
}

export async function buildPluginClientBundleDir(options: BuildPluginClientBundleDirOptions): Promise<BuildPluginClientBundleDirResult> {
  const { pluginId, clientRoot, outDir, npmRoots = [], emitGzip = true } = options;
  if (typeof pluginId !== 'string' || !pluginId) throw new HelmxError('invalid_plugin_definition', 'buildPluginClientBundleDir requires a non-empty pluginId', 400);
  const rootReal = realPathOrThrow(clientRoot, `plugin ${pluginId} clientRoot is missing or inaccessible: ${clientRoot}`);
  if (!statSync(rootReal).isDirectory()) throw new HelmxError('client_root_invalid', `plugin ${pluginId} clientRoot is not a directory: ${clientRoot}`, 400, { pluginId, clientRoot });
  const rootNativeReal = nativeRealpathSync(rootReal);
  const outReal = resolveOutDirReal(pluginId, outDir);
  assertOutDirDoesNotEncloseRoot(pluginId, `clientRoot (${clientRoot})`, rootNativeReal, outDir, outReal, { details: { clientRoot } });

  try {
    for (const entry of readdirSync(outReal, { withFileTypes: true })) {
      if (!entry.isFile() || !isPrebuiltArtifactFileName(entry.name)) {
        throw new HelmxError(
          'invalid_plugin_definition',
          `plugin ${pluginId} outDir (${outDir}) already exists and contains non-prebuilt entry "${entry.name}"; refusing build to prevent erasing existing files`,
          400,
          { pluginId, outDir, unexpectedEntry: entry.name },
        );
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }

  const skipOutReal = !isOutsideBase(rootNativeReal, outReal) ? outReal : undefined;
  let targetModules: string[];
  if (options.modules !== undefined) {
    if (!options.modules.length) throw new HelmxError('invalid_client_module', `plugin ${pluginId} buildPluginClientBundleDir modules list cannot be empty`, 400, { pluginId });
    for (const ref of options.modules) assertModuleRefShape(pluginId, ref);
    targetModules = dedupePreserveOrder(options.modules);
  } else {
    targetModules = discoverClientModules(rootReal, skipOutReal);
    if (!targetModules.length) throw new HelmxError('client_root_invalid', `plugin ${pluginId} has no .ts/.tsx entry modules in clientRoot: ${clientRoot}`, 400, { pluginId, clientRoot });
  }
  const resolvedEntries = targetModules.map((moduleRef) => ({ moduleRef, entryReal: assertEntryInsideRoot(pluginId, rootReal, moduleRef) }));
  const resolvedOut = resolve(outDir);

  const { manifest, totalBytes } = await withStagedOutDir(pluginId, resolvedOut, async (stagingOut) => {
    const manifestModules: Record<string, PrebuiltClientModuleEntry> = {};
    let bytesSum = 0;
    for (const { moduleRef, entryReal } of resolvedEntries) {
      const built = await compileClientBundle({ pluginId, rootReal, entryReal, moduleRef, stagingDir: stagingOut, npmRoots });
      const { entry, bytes } = await writePrebuiltModuleArtifacts({
        dir: stagingOut,
        pluginId,
        entryFile: `${safeFileName(moduleRef)}.${built.list.contentHash}.mjs`,
        contentHash: built.list.contentHash,
        mainJs: built.mainJs,
        exports: built.entryExports,
        chunks: built.chunks,
        emitGzip,
      });
      manifestModules[moduleRef] = entry;
      bytesSum += bytes;
    }
    const builtManifest = assertPrebuiltClientManifest({ version: PREBUILT_CLIENT_MANIFEST_VERSION, modules: manifestModules } satisfies PrebuiltClientManifest, stagingOut);
    const manifestText = `${JSON.stringify(builtManifest, null, 2)}\n`;
    await writeBundleFile(join(stagingOut, PREBUILT_CLIENT_MANIFEST_FILE), manifestText);
    return { manifest: builtManifest, totalBytes: bytesSum + Buffer.byteLength(manifestText, 'utf8') };
  });

  return { pluginId, clientRoot: rootReal, outDir: resolvedOut, manifestPath: join(resolvedOut, PREBUILT_CLIENT_MANIFEST_FILE), manifest, totalBytes };
}
