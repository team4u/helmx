/**
 * Lexical and realpath containment helpers shared by update staging, payload, and plugin loading.
 */
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';

export function isPathInside(root: string, candidate: string): boolean {
  if (candidate === root) return true;
  return candidate.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);
}

export function resolveRelativeInside(root: string, relative: string, label: string): string {
  if (typeof relative !== 'string' || relative === '') throw new Error(`${label} is not a non-empty string`);
  if (path.isAbsolute(relative)) throw new Error(`${label} is absolute, expected relative: ${relative}`);
  const resolved = path.resolve(root, relative);
  if (!isPathInside(root, resolved)) throw new Error(`${label} escapes staging directory: ${relative} (resolved to ${resolved})`);
  return resolved;
}

export function resolveInsideRelease(releaseRoot: string, relative: string, label: string): string {
  if (typeof relative !== 'string' || relative === '') throw new Error(`${label} must be a non-empty path`);
  const resolved = path.resolve(releaseRoot, relative);
  if (!isPathInside(releaseRoot, resolved)) throw new Error(`${label} escapes the release directory: ${relative} (resolved to ${resolved})`);
  return resolved;
}

export const nativeRealpathSync: (target: string) => string = realpathSync.native ?? realpathSync;

export const normalizeContainmentPath = (targetPath: string): string =>
  process.platform === 'win32' ? targetPath.toLowerCase() : targetPath;

export function isOutsideBase(base: string, target: string, options?: { caseAware?: boolean }): boolean {
  const b = options?.caseAware === false ? base : normalizeContainmentPath(base);
  const t = options?.caseAware === false ? target : normalizeContainmentPath(target);
  const rel = path.relative(b, t);
  return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

export function isLexicallyOutsideDir(
  dirAbs: string,
  dirReal: string | undefined,
  rawPath: string,
  resolvedPath: string,
  options?: { caseAware?: boolean },
): boolean {
  if (!path.isAbsolute(rawPath)) return isOutsideBase(dirAbs, resolvedPath, options);
  return isOutsideBase(dirAbs, resolvedPath, options) && (dirReal === undefined || isOutsideBase(dirReal, resolvedPath, options));
}

export type NearestRealpathResult =
  | { kind: 'ok'; real: string; existingAncestor: string; trailing: readonly string[] }
  | { kind: 'dangling-symlink' }
  | { kind: 'symlink-loop' };

export function resolveNearestRealpathSync(target: string): NearestRealpathResult {
  let cur = path.resolve(target);
  const trailing: string[] = [];
  for (let hops = 0; ; hops += 1) {
    try {
      const existingAncestor = nativeRealpathSync(cur);
      return {
        kind: 'ok',
        real: trailing.length > 0 ? path.join(existingAncestor, ...trailing) : existingAncestor,
        existingAncestor,
        trailing,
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
      const parent = path.dirname(cur);
      if (parent === cur || hops >= 4096) throw err;
      trailing.unshift(path.basename(cur));
      cur = parent;
    }
  }
}
