/**
 * Path containment, package-root discovery, hashing, and deterministic cache naming primitives.
 */
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { HelmxError } from '@helmx/protocol';
import {
  isLexicallyOutsideDir,
  isOutsideBase,
  nativeRealpathSync,
  normalizeContainmentPath,
  resolveNearestRealpathSync,
} from '@helmx/env-io';

export { isLexicallyOutsideDir, isOutsideBase, nativeRealpathSync, normalizeContainmentPath, resolveNearestRealpathSync };

export const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
export const describeError = (err: unknown): string => (err instanceof Error ? err.message : String(err));
export const isMissingErrno = (err: unknown): boolean => {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
};

export function realPathOrThrow(p: string, message: string): string {
  try {
    const st = statSync(p);
    if (!st.isFile() && !st.isDirectory()) throw new HelmxError('client_root_invalid', message, 400, { path: p });
    return nativeRealpathSync(p);
  } catch (err) {
    if (err instanceof HelmxError) throw err;
    if (isMissingErrno(err)) throw new HelmxError('client_root_invalid', message, 400, { path: p });
    throw err;
  }
}

export function realpathOrNull(p: string): string | null {
  try {
    return nativeRealpathSync(p);
  } catch (err) {
    if (isMissingErrno(err)) return null;
    throw err;
  }
}

export function isRegularFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch (err) {
    if (isMissingErrno(err)) return false;
    throw err;
  }
}

export const isInside = (rootReal: string, target: string): boolean => !isOutsideBase(rootReal, target, { caseAware: false });
export const isInsideClientNodeModules = (rootReal: string, targetReal: string): boolean => {
  if (!isInside(rootReal, targetReal)) return false;
  const rel = relative(rootReal, targetReal);
  return rel !== '' && rel.split(sep).includes('node_modules');
};
export const isInsideClientSource = (rootReal: string, targetReal: string): boolean =>
  isInside(rootReal, targetReal) && !isInsideClientNodeModules(rootReal, targetReal);

export function assertEntryInsideRoot(pluginId: string, rootReal: string, moduleRef: string): string {
  const absPath = join(rootReal, moduleRef);
  let real: string;
  try {
    if (!statSync(absPath).isFile()) {
      throw new HelmxError('client_root_invalid', `plugin ${pluginId} client module is not a regular file: ${moduleRef}`, 400, { pluginId, module: moduleRef });
    }
    real = nativeRealpathSync(absPath);
  } catch (err) {
    if (err instanceof HelmxError) throw err;
    if (isMissingErrno(err)) throw new HelmxError('client_root_invalid', `plugin ${pluginId} client module is missing: ${moduleRef}`, 400, { pluginId, module: moduleRef });
    throw err;
  }
  if (!isInsideClientSource(rootReal, real)) {
    throw new HelmxError('client_module_out_of_root', `plugin ${pluginId} client module escapes clientRoot (possible symlink escape or node_modules entry): ${moduleRef}`, 400, {
      pluginId,
      module: moduleRef,
    });
  }
  return real;
}

export function findPackageDirOf(fileReal: string): string | null {
  const normalized = resolve(fileReal);
  const nmMarker = `${sep}node_modules${sep}`;
  const lastNm = normalized.lastIndexOf(nmMarker);
  if (lastNm !== -1) {
    const parts = normalized.slice(lastNm + nmMarker.length).split(sep).filter(Boolean);
    const first = parts[0];
    if (!first || first.startsWith('.')) return null;
    const pkgSegments = first.startsWith('@') ? 2 : 1;
    if (parts.length <= pkgSegments) return null;
    const candidate = join(normalized.slice(0, lastNm + nmMarker.length), ...parts.slice(0, pkgSegments));
    return isRegularFile(join(candidate, 'package.json')) ? candidate : null;
  }
  for (let dir = dirname(normalized); ; ) {
    if (basename(dir) === 'node_modules') return null;
    if (isRegularFile(join(dir, 'package.json'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

const safeHashedName = (raw: string, pattern: RegExp) => `${raw.replace(pattern, '_')}-${createHash('sha1').update(raw).digest('hex').slice(0, 6)}`;
export const safeDirName = (pluginId: string): string => safeHashedName(pluginId, /[^A-Za-z0-9_-]/g);
export const safeFileName = (moduleRef: string): string => safeHashedName(moduleRef, /[^A-Za-z0-9._-]+/g);

export interface PluginContainmentErrorOptions {
  readonly errorCode?: 'plugin_manifest_invalid' | 'invalid_plugin_definition';
  readonly accessErrorCode?: 'plugin_manifest_invalid' | 'invalid_plugin_definition' | 'read_failed';
  readonly subjectPrefix?: string;
  readonly dirDetailKey?: 'dirPath' | 'pluginDir';
  readonly pathDetailKey?: string;
  readonly caseAware?: boolean;
}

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
  const caseAware = options.caseAware ?? true;
  const details = { [options.dirDetailKey ?? 'dirPath']: dirLabel, field: fieldLabel, [options.pathDetailKey ?? fieldLabel]: rawPath };

  if (isLexicallyOutsideDir(dirAbs, dirReal, rawPath, resolvedPath, { caseAware })) {
    throw new HelmxError(code, `${prefix} ${dirLabel} ${fieldLabel} escapes plugin directory: ${rawPath}`, 400, details);
  }
  let resolved: ReturnType<typeof resolveNearestRealpathSync>;
  try {
    resolved = resolveNearestRealpathSync(resolvedPath);
  } catch (err) {
    throw new HelmxError(accessCode, `${prefix} ${dirLabel} ${fieldLabel} cannot be accessed: ${describeError(err)}`, 400, details);
  }
  if (resolved.kind !== 'ok' || isOutsideBase(dirReal, resolved.real, { caseAware })) {
    throw new HelmxError(code, `${prefix} ${dirLabel} ${fieldLabel} symlink escapes plugin directory: ${rawPath}`, 400, details);
  }
  if (resolved.trailing.length > 0) {
    let ancestorIsDir: boolean;
    try {
      ancestorIsDir = statSync(resolved.existingAncestor).isDirectory();
    } catch (err) {
      throw new HelmxError(accessCode, `${prefix} ${dirLabel} ${fieldLabel} cannot be accessed: ${describeError(err)}`, 400, details);
    }
    if (!ancestorIsDir) throw new HelmxError(code, `${prefix} ${dirLabel} ${fieldLabel} parent is not a directory: ${rawPath}`, 400, details);
  }
}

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
  const details = { [options.dirDetailKey ?? 'dirPath']: dirLabel, main: rawMain };
  const caseAware = options.caseAware ?? true;
  const entryAbs = resolve(dirAbs, rawMain);
  if (isLexicallyOutsideDir(dirAbs, dirReal, rawMain, entryAbs, { caseAware })) {
    throw new HelmxError('plugin_manifest_invalid', `External plugin ${dirLabel} ${fieldLabel} escapes plugin directory: ${rawMain}`, 400, details);
  }
  let real: string;
  let isFile: boolean;
  try {
    real = nativeRealpathSync(entryAbs);
    isFile = statSync(real).isFile();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (isMissingErrno(err)) {
      throw new HelmxError('plugin_entry_missing', `External plugin ${dirLabel} entry file is missing: ${rawMain}`, options.missingStatus ?? 500, details);
    }
    throw new HelmxError(
      options.readFailureCode ?? 'plugin_scan_failed',
      `External plugin ${dirLabel} entry cannot be read (${rawMain}): ${describeError(err)}`,
      options.readFailureStatus ?? 500,
      { ...details, ...(code !== undefined ? { code } : {}) },
    );
  }
  if (!isFile) throw new HelmxError('plugin_entry_missing', `External plugin ${dirLabel} entry is not a regular file: ${rawMain}`, options.missingStatus ?? 500, details);
  if (isOutsideBase(dirReal, real, { caseAware })) {
    throw new HelmxError('plugin_manifest_invalid', `External plugin ${dirLabel} ${fieldLabel} (resolved symlink) escapes plugin directory: ${rawMain}`, 400, details);
  }
  return real;
}
