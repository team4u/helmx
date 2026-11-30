/**
 * Lexical path containment shared by the update engine, Hub payload staging and the Hub
 * install/data isolation guard (one rule instead of per-site `startsWith(base + sep)` copies).
 *
 * Rule: `candidate` is inside `root` when it equals `root` or continues after a path separator
 * (`'/a'` contains `'/a'` and `'/a/b'`, never `'/ab'`). It is a pure string rule over absolute
 * paths: no filesystem probing, no symlink resolution and no case folding — each caller owns its
 * realpath policy (the Hub host may be case-insensitive).
 */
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
