/**
 * Filesystem hashing primitives shared by the incremental build-fingerprint scripts
 * (packages/plugins/scripts/copy-plugin-clients.mjs and packages/web/scripts/build-web.mjs).
 *
 * Why shared: both scripts hash their build inputs into SHA-256 digests to skip unchanged work, and the
 * digest layout (`file:` / `dir:` / `missing:` labels, sorted POSIX relative paths, missing inputs hashed
 * as markers instead of throwing) must stay byte-identical so a digest computed by one script keeps
 * meaning the same thing in the other. Pure node:fs + node:crypto, no workspace dependencies.
 */
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';

/** @typedef {import('node:crypto').Hash} Hash */

/**
 * @typedef {object} CollectFilesOptions
 * @property {ReadonlySet<string> | null} [ignoredDirNames] Directory names pruned at every depth.
 * @property {ReadonlySet<string> | null} [skipTopLevelDirs] Directory names pruned only directly under the root directory.
 * @property {(relativeDir: string) => boolean} [skipDir] Check paths relative to the collected root.
 * @property {readonly string[] | null} [extensions] When set, keep only files ending with one of these suffixes.
 */

/** OS metadata files that are never build inputs or outputs. @type {ReadonlySet<string>} */
export const IGNORED_FILE_NAMES = new Set(['.DS_Store']);

/** @param {string} filePath @returns {boolean} */
export function isRegularFile(filePath) {
  try {
    return lstatSync(filePath).isFile();
  } catch {
    return false;
  }
}

/** @param {string} dirPath @returns {boolean} */
export function isRealDirectory(dirPath) {
  try {
    return lstatSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

/** @param {string} a @param {string} b @returns {number} */
export function compareAscii(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Recursively collects regular files under `rootDir` as sorted POSIX relative paths; symbolic links are
 * never followed. `ignoredDirNames` prunes matching directories at every depth, `skipTopLevelDirs` only
 * directly under `rootDir`, and `extensions` keeps only files ending with one of the suffixes.
 * @param {string} rootDir
 * @param {CollectFilesOptions} [options]
 * @returns {string[]}
 */
export function collectFilesSorted(rootDir, options = {}) {
  if (!isRealDirectory(rootDir)) return [];
  const ignoredDirNames = options.ignoredDirNames ?? null;
  const skipTopLevelDirs = options.skipTopLevelDirs ?? null;
  const extensionFilter = options.extensions ?? null;
  const results = [];
  const walk = (dir, prefix, depth) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => compareAscii(a.name, b.name));
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        if (ignoredDirNames && ignoredDirNames.has(ent.name)) continue;
        if (depth === 0 && skipTopLevelDirs && skipTopLevelDirs.has(ent.name)) continue;
        const child = prefix === '' ? ent.name : `${prefix}/${ent.name}`;
        if (!options.skipDir?.(child)) walk(join(dir, ent.name), child, depth + 1);
      } else if (ent.isFile()) {
        if (IGNORED_FILE_NAMES.has(ent.name)) continue;
        if (extensionFilter && !extensionFilter.some((ext) => ent.name.endsWith(ext))) continue;
        results.push(prefix === '' ? ent.name : `${prefix}/${ent.name}`);
      }
    }
  };
  walk(rootDir, '', 0);
  return results.sort(compareAscii);
}

const PNPM_MODULES_SUFFIX = `${sep}node_modules${sep}.modules.yaml`;

/**
 * pnpm 12 serializes node_modules/.modules.yaml as JSON. Only the top-level prune
 * timestamp varies per fresh install. Keep unknown formats byte-sensitive.
 * @param {string} absPath
 */
export function readFingerprintBytes(absPath) {
  const bytes = readFileSync(absPath);
  if (!absPath.endsWith(PNPM_MODULES_SUFFIX)) return bytes;
  try {
    const manifest = JSON.parse(bytes.toString('utf8'));
    if (typeof manifest?.prunedAt === 'string') {
      delete manifest.prunedAt;
      return Buffer.from(JSON.stringify(manifest));
    }
  } catch {
    // No normalization for a non-JSON manifest.
  }
  return bytes;
}

/**
 * Hashes one file into `hash` under `label`; a missing file is hashed as a marker so a digest still changes.
 * @param {Hash} hash @param {string} label @param {string} absPath @returns {void}
 */
export function hashFileInto(hash, label, absPath) {
  if (!isRegularFile(absPath)) {
    hash.update(`missing:${label}\0`);
    return;
  }
  const bytes = readFingerprintBytes(absPath);
  hash.update(`file:${label}:${bytes.byteLength}\0`);
  hash.update(bytes);
  hash.update('\0');
}

/**
 * Hashes every file under `rootDir` (via collectFilesSorted, same options) into `hash`.
 * @param {Hash} hash @param {string} label @param {string} rootDir
 * @param {CollectFilesOptions} [options] @returns {void}
 */
export function hashDirectoryInto(hash, label, rootDir, options = {}) {
  if (!isRealDirectory(rootDir)) {
    hash.update(`missing-dir:${label}\0`);
    return;
  }
  const files = collectFilesSorted(rootDir, options);
  hash.update(`dir:${label}:${files.length}\0`);
  for (const rel of files) {
    hashFileInto(hash, `${label}/${rel}`, join(rootDir, rel));
  }
}
