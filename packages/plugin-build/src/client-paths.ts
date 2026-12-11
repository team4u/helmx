/**
 * Path containment, package-root discovery, hashing, and deterministic cache naming
 * primitives for `@helmx/plugin-build`.
 */
import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { HelmxError } from '@helmx/protocol';
import {
  isLexicallyOutsideDir,
  isOutsideBase,
  nativeRealpathSync,
  normalizeContainmentPath,
  resolveNearestRealpathSync,
} from '@helmx/env-io';

export {
  isLexicallyOutsideDir,
  isOutsideBase,
  nativeRealpathSync,
  normalizeContainmentPath,
  resolveNearestRealpathSync,
};

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function isMissingErrno(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

export function realPathOrThrow(p: string, message: string): string {
  try {
    const st = statSync(p);
    if (!st.isFile() && !st.isDirectory()) {
      throw new HelmxError('client_root_invalid', message, 400, { path: p });
    }
    return realpathSync(p);
  } catch (err) {
    if (err instanceof HelmxError) throw err;
    if (isMissingErrno(err)) {
      throw new HelmxError('client_root_invalid', message, 400, { path: p });
    }
    throw err;
  }
}

export function realpathOrNull(p: string): string | null {
  try {
    return realpathSync(p);
  } catch (err) {
    if (isMissingErrno(err)) return null;
    throw err;
  }
}

export function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch (err) {
    if (isMissingErrno(err)) return false;
    throw err;
  }
}

export function isInside(rootReal: string, target: string): boolean {
  const rel = relative(rootReal, target);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

/** Returns true when `targetReal` lies under a `node_modules` directory nested inside `rootReal`. */
export function isInsideClientNodeModules(rootReal: string, targetReal: string): boolean {
  const rel = relative(rootReal, targetReal);
  if (rel === '' || rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel)) return false;
  return rel.split(sep).includes('node_modules');
}

/** Returns true when `targetReal` is a local source file inside `rootReal` (excluding any nested `node_modules`). */
export function isInsideClientSource(rootReal: string, targetReal: string): boolean {
  return isInside(rootReal, targetReal) && !isInsideClientNodeModules(rootReal, targetReal);
}

export function assertEntryInsideRoot(pluginId: string, rootReal: string, moduleRef: string): string {
  const absPath = join(rootReal, moduleRef);
  let real: string;
  try {
    const st = statSync(absPath);
    if (!st.isFile()) {
      throw new HelmxError('client_root_invalid', `plugin ${pluginId} client module is not a regular file: ${moduleRef}`, 400, {
        pluginId,
        module: moduleRef,
      });
    }
    real = realpathSync(absPath);
  } catch (err) {
    if (err instanceof HelmxError) throw err;
    if (isMissingErrno(err)) {
      throw new HelmxError('client_root_invalid', `plugin ${pluginId} client module is missing: ${moduleRef}`, 400, {
        pluginId,
        module: moduleRef,
      });
    }
    throw err;
  }
  if (!isInsideClientSource(rootReal, real)) {
    throw new HelmxError(
      'client_module_out_of_root',
      `plugin ${pluginId} client module escapes clientRoot (possible symlink escape or node_modules entry): ${moduleRef}`,
      400,
      { pluginId, module: moduleRef },
    );
  }
  return real;
}

/**
 * Finds the owning package root directory containing `package.json` for `fileReal`, or `null`
 * when no valid package root exists. Never returns `fileReal` itself and never walks above a
 * `node_modules` directory into an ancestor workspace's `package.json`.
 */
export function findPackageDirOf(fileReal: string): string | null {
  const normalized = resolve(fileReal);
  const nmMarker = `${sep}node_modules${sep}`;
  const lastNm = normalized.lastIndexOf(nmMarker);
  if (lastNm !== -1) {
    const afterNm = normalized.slice(lastNm + nmMarker.length);
    const parts = afterNm.split(sep).filter(Boolean);
    if (parts.length < 2) return null;
    const first = parts[0]!;
    if (first.startsWith('.')) return null;
    const pkgSegments = first.startsWith('@') ? 2 : 1;
    if (parts.length <= pkgSegments) return null;
    const candidate = join(normalized.slice(0, lastNm + nmMarker.length), ...parts.slice(0, pkgSegments));
    return isRegularFile(join(candidate, 'package.json')) ? candidate : null;
  }
  let dir = dirname(normalized);
  for (;;) {
    if (basename(dir) === 'node_modules') return null;
    if (isRegularFile(join(dir, 'package.json'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** Deterministic filesystem-safe directory name for a plugin ID. */
export function safeDirName(pluginId: string): string {
  const safe = pluginId.replace(/[^A-Za-z0-9_-]/g, '_');
  const suffix = createHash('sha1').update(pluginId).digest('hex').slice(0, 6);
  return `${safe}-${suffix}`;
}

/** Deterministic filesystem-safe file prefix for a moduleRef. */
export function safeFileName(moduleRef: string): string {
  const safe = moduleRef.replace(/[^A-Za-z0-9._-]+/g, '_');
  const suffix = createHash('sha1').update(moduleRef).digest('hex').slice(0, 6);
  return `${safe}-${suffix}`;
}

export interface PluginContainmentErrorOptions {
  readonly errorCode?: 'plugin_manifest_invalid' | 'invalid_plugin_definition';
  readonly accessErrorCode?: 'plugin_manifest_invalid' | 'invalid_plugin_definition' | 'read_failed';
  readonly subjectPrefix?: string;
  readonly dirDetailKey?: 'dirPath' | 'pluginDir';
  readonly pathDetailKey?: string;
  readonly caseAware?: boolean;
}

/** Assert `resolvedPath` stays lexically AND canonically (nearest existing ancestor realpath) inside `dirReal`. */
export function assertContainedInPluginDir(
  dirLabel: string,
  dirAbs: string,
  dirReal: string,
  rawPath: string,
  resolvedPath: string,
  fieldLabel: string,
  options: PluginContainmentErrorOptions = {},
): void {
  const code = options.errorCode ?? 'invalid_plugin_definition';
  const accessCode = options.accessErrorCode ?? code;
  const prefix = options.subjectPrefix ?? 'External plugin';
  const dirKey = options.dirDetailKey ?? 'dirPath';
  const pathKey = options.pathDetailKey ?? fieldLabel;
  const caseAware = options.caseAware ?? true;
  const details = { [dirKey]: dirLabel, field: fieldLabel, [pathKey]: rawPath };
  if (isLexicallyOutsideDir(dirAbs, dirReal, rawPath, resolvedPath, { caseAware })) {
    throw new HelmxError(code, `${prefix} ${dirLabel} ${fieldLabel} escapes plugin directory: ${rawPath}`, 400, details);
  }
  let resolved: ReturnType<typeof resolveNearestRealpathSync>;
  try {
    resolved = resolveNearestRealpathSync(resolvedPath);
  } catch (err) {
    throw new HelmxError(
      accessCode,
      `${prefix} ${dirLabel} ${fieldLabel} cannot be accessed: ${err instanceof Error ? err.message : String(err)}`,
      400,
      details,
    );
  }
  if (
    resolved.kind === 'dangling-symlink' ||
    resolved.kind === 'symlink-loop' ||
    isOutsideBase(dirReal, resolved.real, { caseAware })
  ) {
    throw new HelmxError(code, `${prefix} ${dirLabel} ${fieldLabel} symlink escapes plugin directory: ${rawPath}`, 400, details);
  }
  if (resolved.trailing.length > 0) {
    let ancestorIsDir: boolean;
    try {
      ancestorIsDir = statSync(resolved.existingAncestor).isDirectory();
    } catch (err) {
      throw new HelmxError(
        accessCode,
        `${prefix} ${dirLabel} ${fieldLabel} cannot be accessed: ${err instanceof Error ? err.message : String(err)}`,
        400,
        details,
      );
    }
    if (!ancestorIsDir) {
      throw new HelmxError(code, `${prefix} ${dirLabel} ${fieldLabel} parent is not a directory: ${rawPath}`, 400, details);
    }
  }
}

/** Verify a manifest-declared plugin entrypoint is a contained regular file inside `dirReal`. */
export function assertPluginEntryRegularFile(
  dirLabel: string,
  dirAbs: string,
  dirReal: string,
  rawMain: string,
  fieldLabel: string,
  options: {
    readonly missingStatus?: number;
    readonly readFailureCode?: 'plugin_scan_failed' | 'plugin_manifest_invalid';
    readonly readFailureStatus?: number;
    readonly dirDetailKey?: 'dirPath' | 'pluginDir';
    readonly caseAware?: boolean;
  } = {},
): string {
  const dirKey = options.dirDetailKey ?? 'dirPath';
  const caseAware = options.caseAware ?? true;
  const entryAbs = resolve(dirAbs, rawMain);
  if (isLexicallyOutsideDir(dirAbs, dirReal, rawMain, entryAbs, { caseAware })) {
    throw new HelmxError(
      'plugin_manifest_invalid',
      `External plugin ${dirLabel} ${fieldLabel} escapes plugin directory: ${rawMain}`,
      400,
      { [dirKey]: dirLabel, main: rawMain },
    );
  }
  let real: string;
  let isFile: boolean;
  try {
    real = nativeRealpathSync(entryAbs);
    isFile = statSync(real).isFile();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (isMissingErrno(err)) {
      throw new HelmxError(
        'plugin_entry_missing',
        `External plugin ${dirLabel} entry file is missing: ${rawMain}`,
        options.missingStatus ?? 500,
        { [dirKey]: dirLabel, main: rawMain },
      );
    }
    throw new HelmxError(
      options.readFailureCode ?? 'plugin_scan_failed',
      `External plugin ${dirLabel} entry cannot be read (${rawMain}): ${err instanceof Error ? err.message : String(err)}`,
      options.readFailureStatus ?? 500,
      { [dirKey]: dirLabel, main: rawMain, ...(code !== undefined ? { code } : {}) },
    );
  }
  if (!isFile) {
    throw new HelmxError(
      'plugin_entry_missing',
      `External plugin ${dirLabel} entry is not a regular file: ${rawMain}`,
      options.missingStatus ?? 500,
      { [dirKey]: dirLabel, main: rawMain },
    );
  }
  if (isOutsideBase(dirReal, real, { caseAware })) {
    throw new HelmxError(
      'plugin_manifest_invalid',
      `External plugin ${dirLabel} ${fieldLabel} (resolved symlink) escapes plugin directory: ${rawMain}`,
      400,
      { [dirKey]: dirLabel, main: rawMain },
    );
  }
  return real;
}
