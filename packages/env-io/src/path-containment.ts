/**
 * Lexical path containment shared by the update engine, Hub payload staging and the Hub
 * install/data isolation guard (one rule instead of per-site `startsWith(base + sep)` copies).
 *
 * Rule: `candidate` is inside `root` when it equals `root` or continues after a path separator
 * (`'/a'` contains `'/a'` and `'/a/b'`, never `'/ab'`). It is a pure string rule over absolute
 * paths: no filesystem probing, no symlink resolution and no case folding — each caller owns its
 * realpath policy (the Hub host may be case-insensitive).
 */
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';

/** Component-boundary containment check over already-absolute paths (see module doc). */
export function isPathInside(root: string, candidate: string): boolean {
  if (candidate === root) return true;
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return candidate.startsWith(prefix);
}

/**
 * Resolve a consumer-declared entry (`ReleaseLayout.resolveEntries`, `StageExtractor`) inside
 * `root`: non-empty, never absolute, never escaping. An absolute input is a contract violation
 * and is rejected even when it points into `root`.
 */
export function resolveRelativeInside(root: string, relative: string, label: string): string {
  if (typeof relative !== 'string' || relative === '') {
    throw new Error(`${label} is not a non-empty string`);
  }
  if (path.isAbsolute(relative)) {
    throw new Error(`${label} is absolute, expected relative: ${relative}`);
  }
  const resolved = path.resolve(root, relative);
  if (!isPathInside(root, resolved)) {
    throw new Error(`${label} escapes staging directory: ${relative} (resolved to ${resolved})`);
  }
  return resolved;
}

/**
 * Resolve a recorded entry (`update-ready.json`, `.complete` markers: relative to the release
 * dir or absolute inside it) under `releaseRoot`; absolute inputs must still resolve into the
 * release (containment enforced).
 */
export function resolveInsideRelease(releaseRoot: string, relative: string, label: string): string {
  if (typeof relative !== 'string' || relative === '') {
    throw new Error(`${label} must be a non-empty path`);
  }
  const resolved = path.resolve(releaseRoot, relative);
  if (!isPathInside(releaseRoot, resolved)) {
    throw new Error(`${label} escapes the release directory: ${relative} (resolved to ${resolved})`);
  }
  return resolved;
}

export const nativeRealpathSync: (target: string) => string = realpathSync.native ?? realpathSync;

export function normalizeContainmentPath(targetPath: string): string {
  return process.platform === 'win32' ? targetPath.toLowerCase() : targetPath;
}

export function isOutsideBase(base: string, target: string, options?: { caseAware?: boolean }): boolean {
  const b = options?.caseAware === false ? base : normalizeContainmentPath(base);
  const t = options?.caseAware === false ? target : normalizeContainmentPath(target);
  const rel = path.relative(b, t);
  return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

/**
 * Checks lexical containment against `dirAbs` (and `dirReal` when `rawPath` is absolute) so
 * Windows 8.3 short paths (`RUNNER~1`) or symlinked parent dirs (`/var` -> `/private/var`) do not fail spuriously.
 */
export function isLexicallyOutsideDir(
  dirAbs: string,
  dirReal: string | undefined,
  rawPath: string,
  resolvedPath: string,
  options?: { caseAware?: boolean },
): boolean {
  if (!path.isAbsolute(rawPath)) {
    return isOutsideBase(dirAbs, resolvedPath, options);
  }
  return (
    isOutsideBase(dirAbs, resolvedPath, options) &&
    (dirReal === undefined || isOutsideBase(dirReal, resolvedPath, options))
  );
}

export type NearestRealpathResult =
  | { kind: 'ok'; real: string; existingAncestor: string; trailing: readonly string[] }
  | { kind: 'dangling-symlink' }
  | { kind: 'symlink-loop' };

/**
 * Resolve `target` to its canonical real path; when `target` does not yet exist, walk up to the
 * nearest existing ancestor and append missing trailing segments. Detects dangling symlinks and
 * `ELOOP` cycles explicitly rather than silently collapsing to the parent directory.
 */
export function resolveNearestRealpathSync(target: string): NearestRealpathResult {
  let cur = path.resolve(target);
  const trailing: string[] = [];
  let hops = 0;
  for (;;) {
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
      if (parent === cur) throw err;
      trailing.unshift(path.basename(cur));
      cur = parent;
      if (++hops > 4096) throw err;
    }
  }
}
