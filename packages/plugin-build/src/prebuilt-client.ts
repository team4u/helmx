/**
 * Prebuilt client bundle builder (`buildPluginClientBundleDir`):
 * compiles a plugin's client entrypoint modules into a static, self-contained `dist-client/`
 * directory (entry `.mjs` + `.mjs.gz`, split chunks `.js` + `.js.gz`, and `manifest.json`)
 * sharing the exact `__helmx_shared_*` and `__helmx_import_chunk` ABI of `compilePluginClientModule`.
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
  type PluginClientNpmRoot,
  type PrebuiltClientManifest,
  type PrebuiltClientModuleEntry,
} from '@helmx/protocol';
import { swapDirectoryAtomically } from '@helmx/env-io';
import { writeBundleFile, writePrebuiltModuleArtifacts } from './client-artifacts.js';
import { compileClientBundle } from './client-bundler.js';
import {
  assertEntryInsideRoot,
  isOutsideBase,
  nativeRealpathSync,
  normalizeContainmentPath,
  realPathOrThrow,
  resolveNearestRealpathSync,
  safeFileName,
} from './client-paths.js';
import { dedupePreserveOrder } from './plugin-manifest.js';

export { nativeRealpathSync, normalizeContainmentPath };

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const CLIENT_ENTRY_PATTERN = /\.(ts|tsx)$/;
const DECLARATION_FILE_PATTERN = /\.d\.[cm]?ts$/i;

/** Scans `clientRoot` recursively for non-declaration `.ts`/`.tsx` entry modules (POSIX relative paths). */
export function discoverClientModules(clientRootReal: string, skipDirReal?: string): string[] {
  const skipCmp = skipDirReal !== undefined ? normalizeContainmentPath(skipDirReal) : undefined;
  const found: string[] = [];
  const visit = (dir: string, relPrefix: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => compareCodeUnit(a.name, b.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const abs = join(dir, entry.name);
      const rel = relPrefix === '' ? entry.name : `${relPrefix}/${entry.name}`;
      if (entry.isDirectory()) {
        if (skipCmp !== undefined && normalizeContainmentPath(nativeRealpathSync(abs)) === skipCmp) continue;
        visit(abs, rel);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        if (CLIENT_ENTRY_PATTERN.test(entry.name) && !DECLARATION_FILE_PATTERN.test(entry.name)) {
          found.push(rel);
        }
      }
    }
  };
  visit(clientRootReal, '');
  return found;
}

/** Validates `clientRoot` and returns its real path (`client_root_invalid` when missing or not a directory). */
function resolveClientRootReal(pluginId: string, clientRoot: string): string {
  const rootReal = realPathOrThrow(clientRoot, `plugin ${pluginId} clientRoot is missing or inaccessible: ${clientRoot}`);
  if (!statSync(rootReal).isDirectory()) {
    throw new HelmxError('client_root_invalid', `plugin ${pluginId} clientRoot is not a directory: ${clientRoot}`, 400, {
      pluginId,
      clientRoot,
    });
  }
  return rootReal;
}

/** Validates an explicit `modules` list, rejecting an empty list and deduplicating while preserving caller order. */
function resolveExplicitModules(pluginId: string, modules: ReadonlyArray<string>): string[] {
  if (modules.length === 0) {
    throw new HelmxError(
      'invalid_client_module',
      `plugin ${pluginId} buildPluginClientBundleDir modules list cannot be empty`,
      400,
      { pluginId },
    );
  }
  for (const moduleRef of modules) {
    assertModuleRefShape(pluginId, moduleRef);
  }
  return dedupePreserveOrder(modules);
}

/** Picks the entry modules to build: the explicit `modules` list, or every non-declaration `.ts`/`.tsx` under `clientRoot`. */
function resolveTargetModules(
  pluginId: string,
  clientRoot: string,
  rootReal: string,
  modules: ReadonlyArray<string> | undefined,
  skipOutReal?: string,
): string[] {
  if (modules !== undefined) return resolveExplicitModules(pluginId, modules);
  const discovered = discoverClientModules(rootReal, skipOutReal);
  if (discovered.length === 0) {
    throw new HelmxError(
      'client_root_invalid',
      `plugin ${pluginId} has no .ts/.tsx entry modules in clientRoot: ${clientRoot}`,
      400,
      { pluginId, clientRoot },
    );
  }
  return discovered;
}

interface ResolvedClientEntry {
  moduleRef: string;
  entryReal: string;
}

interface PrebuiltBuildContext {
  pluginId: string;
  rootReal: string;
  npmRoots: ReadonlyArray<PluginClientNpmRoot>;
  /** Sibling staging directory receiving all artifacts before they are swapped into `outDir`. */
  stagingOut: string;
  /** Whether to emit binary `.gz` siblings alongside plaintext `.mjs`/`.js` files. */
  emitGzip: boolean;
}

/**
 * Compiles one entry module into the staging directory (prebuilt layout: entry `.mjs`, split chunks,
 * optional `.gz` siblings) and returns its manifest entry together with the bytes written.
 */
async function compileAndWriteModule(
  ctx: PrebuiltBuildContext,
  entry: ResolvedClientEntry,
): Promise<{ manifestEntry: PrebuiltClientModuleEntry; bytes: number }> {
  const built = await compileClientBundle({
    pluginId: ctx.pluginId,
    rootReal: ctx.rootReal,
    entryReal: entry.entryReal,
    moduleRef: entry.moduleRef,
    stagingDir: ctx.stagingOut,
    npmRoots: ctx.npmRoots,
  });
  const { entry: manifestEntry, bytes } = await writePrebuiltModuleArtifacts({
    dir: ctx.stagingOut,
    pluginId: ctx.pluginId,
    entryFile: `${safeFileName(entry.moduleRef)}.${built.list.contentHash}.mjs`,
    contentHash: built.list.contentHash,
    mainJs: built.mainJs,
    exports: built.entryExports,
    chunks: built.chunks,
    emitGzip: ctx.emitGzip,
  });
  return { manifestEntry, bytes };
}

/**
 * Atomically replaces `resolvedOut` with `stagingOut`: the previous bundle is first moved aside to
 * `<stagingOut>.prev` and restored when the swap fails midway, so `outDir` never ends up missing.
 */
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

/**
 * Canonically resolves `outDir`: when `outDir` does not exist yet, walks up to the nearest
 * existing directory ancestor, takes its canonical realpath, and appends the missing trailing
 * segments. Rejects symlinks, dangling symlinks, symlink loops, non-directory components, and filesystem roots.
 */
export function resolveOutDirReal(pluginId: string, outDir: string): string {
  if (typeof outDir !== 'string' || outDir.trim().length === 0) {
    throw new HelmxError('invalid_plugin_definition', `plugin ${pluginId} outDir must be a non-empty path`, 400, {
      pluginId,
      outDir,
    });
  }
  const resolvedOut = resolve(outDir);
  // Reject replacing a symlink itself (swapStagingIntoPlace would delete the symlink and substitute a directory).
  try {
    if (lstatSync(resolvedOut).isSymbolicLink()) {
      throw new HelmxError(
        'invalid_plugin_definition',
        `plugin ${pluginId} outDir cannot be a symbolic link: ${outDir}`,
        400,
        { pluginId, outDir },
      );
    }
  } catch (err) {
    if (err instanceof HelmxError) throw err;
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ELOOP') {
      throw new HelmxError('invalid_plugin_definition', `plugin ${pluginId} outDir contains a symlink loop: ${outDir}`, 400, {
        pluginId,
        outDir,
      });
    }
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
  }

  let resolved: ReturnType<typeof resolveNearestRealpathSync>;
  try {
    resolved = resolveNearestRealpathSync(resolvedOut);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new HelmxError('invalid_plugin_definition', `plugin ${pluginId} outDir cannot resolve ancestor: ${outDir}`, 400, {
        pluginId,
        outDir,
      });
    }
    throw err;
  }
  if (resolved.kind === 'symlink-loop') {
    throw new HelmxError('invalid_plugin_definition', `plugin ${pluginId} outDir contains a symlink loop: ${outDir}`, 400, {
      pluginId,
      outDir,
    });
  }
  if (resolved.kind === 'dangling-symlink') {
    throw new HelmxError('invalid_plugin_definition', `plugin ${pluginId} outDir points through a dangling symlink: ${outDir}`, 400, {
      pluginId,
      outDir,
    });
  }
  if (!statSync(resolved.existingAncestor).isDirectory()) {
    throw new HelmxError(
      'invalid_plugin_definition',
      `plugin ${pluginId} outDir ${resolved.trailing.length === 0 ? 'is not a directory' : 'parent is not a directory'}: ${outDir}`,
      400,
      { pluginId, outDir },
    );
  }
  if (dirname(resolved.real) === resolved.real || dirname(resolvedOut) === resolvedOut) {
    throw new HelmxError(
      'invalid_plugin_definition',
      `plugin ${pluginId} outDir cannot be a filesystem root: ${outDir}`,
      400,
      { pluginId, outDir },
    );
  }
  return resolved.real;
}

const PREBUILT_ARTIFACT_FILE_PATTERN =
  /^[A-Za-z0-9._-]+-[0-9a-f]{6}\.[0-9a-f]{16,64}(?:\.mjs(?:\.gz)?|\.chunk\.[A-Za-z0-9._-]+\.js(?:\.gz)?)$/i;

export function isPrebuiltArtifactFileName(name: string): boolean {
  return name === PREBUILT_CLIENT_MANIFEST_FILE || PREBUILT_ARTIFACT_FILE_PATTERN.test(name);
}

/**
 * Allows `outDir` strictly nested inside `targetReal` (e.g. `clientRoot: '.'` + default `dist-client/`),
 * while rejecting `outDir` equal to or enclosing `targetReal`.
 */
export function assertOutDirDoesNotEncloseRoot(
  pluginId: string,
  targetLabel: string,
  targetReal: string,
  outDir: string,
  outReal: string,
  options?: { readonly reason?: string; readonly details?: Record<string, unknown> },
): void {
  if (!isOutsideBase(outReal, targetReal)) {
    const reason = options?.reason ?? 'refusing build to prevent erasing source files';
    throw new HelmxError(
      'invalid_plugin_definition',
      `plugin ${pluginId} outDir (${outDir}) equals or encloses ${targetLabel}; ${reason}`,
      400,
      { pluginId, outDir, ...options?.details },
    );
  }
}

/**
 * Ensures an existing non-empty `outDir` contains only flat prebuilt bundle artifacts before
 * `swapStagingIntoPlace` replaces it, preventing accidental erasure of source or asset folders.
 */
function assertOutDirSafeToReplace(pluginId: string, outDir: string, outReal: string): void {
  let entries;
  try {
    entries = readdirSync(outReal, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !isPrebuiltArtifactFileName(entry.name)) {
      throw new HelmxError(
        'invalid_plugin_definition',
        `plugin ${pluginId} outDir (${outDir}) already exists and contains non-prebuilt entry "${entry.name}"; refusing build to prevent erasing existing files`,
        400,
        { pluginId, outDir, unexpectedEntry: entry.name },
      );
    }
  }
}

/**
 * Compiles one or more client entry modules under `clientRoot` into a standalone prebuilt directory
 * containing `manifest.json`, entry `.mjs` (with optional `.gz`), and all split chunks `.js` (with optional `.gz`).
 */
export async function buildPluginClientBundleDir(
  options: BuildPluginClientBundleDirOptions,
): Promise<BuildPluginClientBundleDirResult> {
  const { pluginId, clientRoot, outDir, npmRoots = [], emitGzip = true } = options;
  if (typeof pluginId !== 'string' || pluginId.length === 0) {
    throw new HelmxError('invalid_plugin_definition', 'buildPluginClientBundleDir requires a non-empty pluginId', 400);
  }
  const rootReal = resolveClientRootReal(pluginId, clientRoot);
  const rootNativeReal = nativeRealpathSync(rootReal);
  const outReal = resolveOutDirReal(pluginId, outDir);
  assertOutDirDoesNotEncloseRoot(pluginId, `clientRoot (${clientRoot})`, rootNativeReal, outDir, outReal, {
    details: { clientRoot },
  });
  assertOutDirSafeToReplace(pluginId, outDir, outReal);
  const skipOutReal = !isOutsideBase(rootNativeReal, outReal) ? outReal : undefined;
  const targetModules = resolveTargetModules(pluginId, clientRoot, rootReal, options.modules, skipOutReal);
  const resolvedEntries: ResolvedClientEntry[] = targetModules.map((moduleRef) => ({
    moduleRef,
    entryReal: assertEntryInsideRoot(pluginId, rootReal, moduleRef),
  }));

  const resolvedOut = resolve(outDir);
  // Sibling staging directory (unique per process) keeps partial builds invisible until the atomic swap.
  const stagingOut = join(dirname(resolvedOut), `.${basename(resolvedOut)}.staging-${process.pid}-${randomUUID().slice(0, 8)}`);
  const buildContext: PrebuiltBuildContext = { pluginId, rootReal, npmRoots, stagingOut, emitGzip };

  try {
    const manifestModules: Record<string, PrebuiltClientModuleEntry> = {};
    let totalBytes = 0;
    for (const entry of resolvedEntries) {
      const written = await compileAndWriteModule(buildContext, entry);
      manifestModules[entry.moduleRef] = written.manifestEntry;
      totalBytes += written.bytes;
    }

    const manifest = assertPrebuiltClientManifest(
      { version: PREBUILT_CLIENT_MANIFEST_VERSION, modules: manifestModules } satisfies PrebuiltClientManifest,
      stagingOut,
    );
    const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
    await writeBundleFile(join(stagingOut, PREBUILT_CLIENT_MANIFEST_FILE), manifestText);
    totalBytes += Buffer.byteLength(manifestText, 'utf8');

    await swapStagingIntoPlace(pluginId, stagingOut, resolvedOut);

    return {
      pluginId,
      clientRoot: rootReal,
      outDir: resolvedOut,
      manifestPath: join(resolvedOut, PREBUILT_CLIENT_MANIFEST_FILE),
      manifest,
      totalBytes,
    };
  } finally {
    // No-op once the staging directory was swapped into place or was never created (per-process unique path).
    rmSync(stagingOut, { recursive: true, force: true });
  }
}
