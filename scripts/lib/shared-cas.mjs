/**
 * Cross-worktree content-addressed build & verification cache (`<git-common-dir>/helmx-cache/`).
 *
 * Why `<git-common-dir>/helmx-cache/`:
 * - Every linked Git worktree of the same repository shares one git common directory, keeping all
 *   caches strictly scoped to the repository (never writing to `~/.cache` or violating `~/.helmx`
 *   data isolation).
 * - Uses pure `node:fs` inspection of `.git` / `commondir` (zero `git` subprocess spawns).
 * - Non-git directories (such as temporary test fixtures) return `null` so shared CAS cleanly
 *   no-ops unless an explicit `casRoot` is injected.
 * - Materializes cached files via `copyFileSync(..., COPYFILE_FICLONE)` (kernel CoW reflink where
 *   supported, isolated copy elsewhere) rather than hardlinks, guaranteeing that an in-place
 *   overwrite in one worktree can never corrupt CAS entries or sibling worktrees.
 */
import { createHash } from 'node:crypto';
import {
  constants as fsConstants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { collectFilesSorted, compareAscii, isRealDirectory, isRegularFile } from './fs-hash.mjs';

export const SHARED_CAS_SCHEMA_VERSION = 1;
const DEFAULT_MAX_ENTRIES_PER_NAMESPACE = 8;
const STALE_TMP_MS = 10 * 60 * 1000;

function safeKeySegment(raw) {
  const cleaned = String(raw).replace(/[^a-zA-Z0-9._-]/g, '_');
  if (cleaned.length === 0 || cleaned === '.' || cleaned === '..') {
    return createHash('sha256').update(String(raw)).digest('hex').slice(0, 32);
  }
  return cleaned.length > 96 ? `${cleaned.slice(0, 64)}-${createHash('sha256').update(String(raw)).digest('hex').slice(0, 16)}` : cleaned;
}

function copyFileIsolated(src, dest) {
  mkdirSync(path.dirname(dest), { recursive: true });
  try {
    copyFileSync(src, dest, fsConstants.COPYFILE_FICLONE);
  } catch {
    copyFileSync(src, dest);
  }
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function touchMtimeBestEffort(targetPath) {
  try {
    const now = new Date();
    utimesSync(targetPath, now, now);
  } catch {
    // Non-fatal LRU touch
  }
}

/**
 * Resolve the absolute Git common directory for `repoRoot` using pure filesystem reads.
 * Returns `null` when `repoRoot` is not a Git working tree.
 * @param {string} repoRoot
 * @returns {string | null}
 */
export function resolveGitCommonDir(repoRoot) {
  const dotGit = path.join(path.resolve(repoRoot), '.git');
  let st;
  try {
    st = lstatSync(dotGit);
  } catch {
    return null;
  }
  if (st.isDirectory()) {
    return dotGit;
  }
  if (!st.isFile()) return null;
  let content;
  try {
    content = readFileSync(dotGit, 'utf8');
  } catch {
    return null;
  }
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(content);
  if (!match || !match[1]) return null;
  const gitDir = path.resolve(path.dirname(dotGit), match[1]);
  if (!isRealDirectory(gitDir)) return null;
  const commonDirFile = path.join(gitDir, 'commondir');
  if (isRegularFile(commonDirFile)) {
    try {
      const relCommon = readFileSync(commonDirFile, 'utf8').trim();
      if (relCommon.length > 0) {
        const resolved = path.resolve(gitDir, relCommon);
        if (isRealDirectory(resolved)) return resolved;
      }
    } catch {
      return null;
    }
  }
  return gitDir;
}

/**
 * Resolve the repository-scoped shared cache root (`<git-common-dir>/helmx-cache`).
 * Returns `null` when disabled (`HELMX_SHARED_CAS=0`) or outside a Git repository.
 * @param {string} repoRoot
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string | null}
 */
export function resolveSharedCacheRoot(repoRoot, env = process.env) {
  if (env.HELMX_SHARED_CAS === '0') return null;
  if (typeof env.HELMX_SHARED_CAS_DIR === 'string' && env.HELMX_SHARED_CAS_DIR.trim().length > 0) {
    return path.resolve(env.HELMX_SHARED_CAS_DIR.trim());
  }
  const commonDir = resolveGitCommonDir(repoRoot);
  if (!commonDir) return null;
  return path.join(commonDir, 'helmx-cache');
}

/**
 * Resolve the CAS subdirectory (`<sharedCacheRoot>/cas-v1`).
 * @param {string} repoRoot
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string | null}
 */
export function resolveSharedCasRoot(repoRoot, env = process.env) {
  const base = resolveSharedCacheRoot(repoRoot, env);
  return base ? path.join(base, `cas-v${SHARED_CAS_SCHEMA_VERSION}`) : null;
}

function pruneNamespaceDir(nsDir, maxEntries) {
  if (!Number.isInteger(maxEntries) || maxEntries <= 0 || !isRealDirectory(nsDir)) return;
  const now = Date.now();
  /** @type {Array<{ name: string, full: string, mtimeMs: number }>} */
  const entries = [];
  let rawEntries;
  try {
    rawEntries = readdirSync(nsDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of rawEntries) {
    const full = path.join(nsDir, ent.name);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (ent.name.startsWith('.tmp-')) {
      if (now - st.mtimeMs > STALE_TMP_MS) {
        try {
          rmSync(full, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup
        }
      }
      continue;
    }
    entries.push({ name: ent.name, full, mtimeMs: st.mtimeMs });
  }
  if (entries.length <= maxEntries) return;
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs || compareAscii(a.name, b.name));
  for (const stale of entries.slice(maxEntries)) {
    try {
      rmSync(stale.full, { recursive: true, force: true });
    } catch {
      // Best-effort eviction
    }
  }
}

function stageTmpPath(nsDir, keySeg) {
  return path.join(nsDir, `.tmp-${keySeg}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
}

function commitStagedEntry(stagingPath, finalPath) {
  try {
    renameSync(stagingPath, finalPath);
    return true;
  } catch {
    // Another concurrent worktree may have committed the exact same content-addressed key first.
    try {
      rmSync(stagingPath, { recursive: true, force: true });
    } catch {
      // Ignore cleanup race
    }
    return existsSync(finalPath);
  }
}

function isSafeRelPosix(rel) {
  if (typeof rel !== 'string' || rel.length === 0 || rel.startsWith('/') || rel.includes('\\')) return false;
  return rel.split('/').every((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
}

/**
 * Save a single file into the shared CAS under `(namespace, key)`.
 * @param {{ casRoot: string | null, namespace: string, key: string, srcFile: string, extra?: Record<string, unknown>, maxEntries?: number }} opts
 * @returns {boolean}
 */
export function saveFileToCas(opts) {
  const { casRoot, namespace, key, srcFile, extra = {}, maxEntries = DEFAULT_MAX_ENTRIES_PER_NAMESPACE } = opts;
  if (!casRoot || !isRegularFile(srcFile)) return false;
  try {
    const nsDir = path.join(casRoot, safeKeySegment(namespace));
    const keySeg = safeKeySegment(key);
    const entryDir = path.join(nsDir, keySeg);
    if (isRegularFile(path.join(entryDir, 'meta.json')) && isRegularFile(path.join(entryDir, 'payload.bin'))) {
      touchMtimeBestEffort(entryDir);
      return true;
    }
    mkdirSync(nsDir, { recursive: true });
    const staging = stageTmpPath(nsDir, keySeg);
    mkdirSync(staging, { recursive: true });
    const payloadPath = path.join(staging, 'payload.bin');
    copyFileIsolated(srcFile, payloadPath);
    const size = statSync(payloadPath).size;
    const sha256 = sha256File(payloadPath);
    writeFileSync(
      path.join(staging, 'meta.json'),
      `${JSON.stringify({ schemaVersion: SHARED_CAS_SCHEMA_VERSION, kind: 'file', key, size, sha256, extra })}\n`,
      'utf8',
    );
    const ok = commitStagedEntry(staging, entryDir);
    pruneNamespaceDir(nsDir, maxEntries);
    return ok;
  } catch {
    return false;
  }
}

/**
 * Restore a single file from the shared CAS into `destFile` with full SHA-256 verification.
 * @param {{ casRoot: string | null, namespace: string, key: string, destFile: string }} opts
 * @returns {{ size: number, sha256: string, extra: Record<string, unknown> } | null}
 */
export function restoreFileFromCas(opts) {
  const { casRoot, namespace, key, destFile } = opts;
  if (!casRoot) return null;
  try {
    const entryDir = path.join(casRoot, safeKeySegment(namespace), safeKeySegment(key));
    const metaPath = path.join(entryDir, 'meta.json');
    const payloadPath = path.join(entryDir, 'payload.bin');
    if (!isRegularFile(metaPath) || !isRegularFile(payloadPath)) return null;
    const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
    if (
      !meta ||
      meta.schemaVersion !== SHARED_CAS_SCHEMA_VERSION ||
      meta.kind !== 'file' ||
      meta.key !== key ||
      typeof meta.size !== 'number' ||
      typeof meta.sha256 !== 'string'
    ) {
      return null;
    }
    if (statSync(payloadPath).size !== meta.size || sha256File(payloadPath) !== meta.sha256) {
      return null;
    }
    mkdirSync(path.dirname(destFile), { recursive: true });
    const tmpDest = `${destFile}.${process.pid}.${Date.now()}.cas.tmp`;
    copyFileIsolated(payloadPath, tmpDest);
    try {
      renameSync(tmpDest, destFile);
    } catch (err) {
      rmSync(tmpDest, { force: true });
      throw err;
    }
    touchMtimeBestEffort(entryDir);
    return {
      size: meta.size,
      sha256: meta.sha256,
      extra: meta.extra && typeof meta.extra === 'object' ? meta.extra : {},
    };
  } catch {
    return null;
  }
}

/**
 * Save one or more named directories (`{ [slotName]: absSrcDir }`) atomically into CAS.
 * @param {{ casRoot: string | null, namespace: string, key: string, dirs: Record<string, string>, extra?: Record<string, unknown>, maxEntries?: number, collectOptions?: import('./fs-hash.mjs').CollectFilesOptions }} opts
 * @returns {boolean}
 */
export function saveMultiDirToCas(opts) {
  const {
    casRoot,
    namespace,
    key,
    dirs,
    extra = {},
    maxEntries = DEFAULT_MAX_ENTRIES_PER_NAMESPACE,
    collectOptions = {},
  } = opts;
  if (!casRoot) return false;
  const slotNames = Object.keys(dirs).sort(compareAscii);
  if (slotNames.length === 0) return false;
  for (const slot of slotNames) {
    if (!isRealDirectory(dirs[slot])) return false;
  }
  try {
    const nsDir = path.join(casRoot, safeKeySegment(namespace));
    const keySeg = safeKeySegment(key);
    const entryDir = path.join(nsDir, keySeg);
    if (isRegularFile(path.join(entryDir, 'meta.json'))) {
      touchMtimeBestEffort(entryDir);
      return true;
    }
    mkdirSync(nsDir, { recursive: true });
    const staging = stageTmpPath(nsDir, keySeg);
    mkdirSync(staging, { recursive: true });

    /** @type {Record<string, Array<{ path: string, size: number, sha256: string }>>} */
    const slotsMeta = {};
    for (const slot of slotNames) {
      const srcDir = dirs[slot];
      const relFiles = collectFilesSorted(srcDir, collectOptions);
      const slotDest = path.join(staging, 'slots', safeKeySegment(slot));
      mkdirSync(slotDest, { recursive: true });
      const fileEntries = [];
      for (const rel of relFiles) {
        const srcFile = path.join(srcDir, rel);
        const destFile = path.join(slotDest, rel);
        copyFileIsolated(srcFile, destFile);
        const size = statSync(destFile).size;
        const sha256 = sha256File(destFile);
        fileEntries.push({ path: rel, size, sha256 });
      }
      slotsMeta[slot] = fileEntries;
    }

    writeFileSync(
      path.join(staging, 'meta.json'),
      `${JSON.stringify({ schemaVersion: SHARED_CAS_SCHEMA_VERSION, kind: 'multi-dir', key, slots: slotsMeta, extra })}\n`,
      'utf8',
    );
    const ok = commitStagedEntry(staging, entryDir);
    pruneNamespaceDir(nsDir, maxEntries);
    return ok;
  } catch {
    return false;
  }
}

/**
 * Restore named directories (`{ [slotName]: absDestDir }`) from CAS after verifying every file's
 * size & SHA-256. Each destination directory is replaced atomically (or cleanly rebuilt) using
 * isolated copies.
 * @param {{ casRoot: string | null, namespace: string, key: string, dirs: Record<string, string>, replace?: boolean }} opts
 * @returns {{ slots: Record<string, Array<{ path: string, size: number, sha256: string }>>, extra: Record<string, unknown> } | null}
 */
export function restoreMultiDirFromCas(opts) {
  const { casRoot, namespace, key, dirs, replace = true } = opts;
  if (!casRoot) return null;
  const slotNames = Object.keys(dirs).sort(compareAscii);
  if (slotNames.length === 0) return null;
  try {
    const entryDir = path.join(casRoot, safeKeySegment(namespace), safeKeySegment(key));
    const metaPath = path.join(entryDir, 'meta.json');
    if (!isRegularFile(metaPath)) return null;
    const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
    if (
      !meta ||
      meta.schemaVersion !== SHARED_CAS_SCHEMA_VERSION ||
      meta.kind !== 'multi-dir' ||
      meta.key !== key ||
      !meta.slots ||
      typeof meta.slots !== 'object'
    ) {
      return null;
    }

    // Validate all slots in CAS before touching any destination directory.
    for (const slot of slotNames) {
      const files = meta.slots[slot];
      if (!Array.isArray(files)) return null;
      const slotSrc = path.join(entryDir, 'slots', safeKeySegment(slot));
      if (!isRealDirectory(slotSrc)) return null;
      for (const item of files) {
        if (
          !item ||
          typeof item.path !== 'string' ||
          typeof item.size !== 'number' ||
          typeof item.sha256 !== 'string' ||
          !isSafeRelPosix(item.path)
        ) {
          return null;
        }
        const abs = path.join(slotSrc, item.path);
        if (!isRegularFile(abs)) return null;
        if (statSync(abs).size !== item.size) return null;
        if (sha256File(abs) !== item.sha256) return null;
      }
    }

    // Materialize every slot cleanly into destination directories.
    for (const slot of slotNames) {
      const destDir = dirs[slot];
      const slotSrc = path.join(entryDir, 'slots', safeKeySegment(slot));
      const files = meta.slots[slot];
      if (replace) {
        rmSync(destDir, { recursive: true, force: true });
      }
      mkdirSync(destDir, { recursive: true });
      for (const item of files) {
        copyFileIsolated(path.join(slotSrc, item.path), path.join(destDir, item.path));
      }
    }

    touchMtimeBestEffort(entryDir);
    return {
      slots: meta.slots,
      extra: meta.extra && typeof meta.extra === 'object' ? meta.extra : {},
    };
  } catch {
    return null;
  }
}

/**
 * Convenience wrapper for saving a single directory into CAS.
 * @param {{ casRoot: string | null, namespace: string, key: string, srcDir: string, extra?: Record<string, unknown>, maxEntries?: number, collectOptions?: import('./fs-hash.mjs').CollectFilesOptions }} opts
 * @returns {boolean}
 */
export function saveDirectoryToCas(opts) {
  return saveMultiDirToCas({
    casRoot: opts.casRoot,
    namespace: opts.namespace,
    key: opts.key,
    dirs: { root: opts.srcDir },
    extra: opts.extra,
    maxEntries: opts.maxEntries,
    collectOptions: opts.collectOptions,
  });
}

/**
 * Convenience wrapper for restoring a single directory from CAS.
 * @param {{ casRoot: string | null, namespace: string, key: string, destDir: string, replace?: boolean }} opts
 * @returns {{ files: Array<{ path: string, size: number, sha256: string }>, extra: Record<string, unknown> } | null}
 */
export function restoreDirectoryFromCas(opts) {
  const res = restoreMultiDirFromCas({
    casRoot: opts.casRoot,
    namespace: opts.namespace,
    key: opts.key,
    dirs: { root: opts.destDir },
    replace: opts.replace,
  });
  if (!res) return null;
  return { files: res.slots.root ?? [], extra: res.extra };
}

/**
 * Persist a small JSON record under `(namespace, key)` atomically with bounded namespace eviction.
 * @param {{ casRoot: string | null, namespace: string, key: string, value: unknown, maxEntries?: number }} opts
 * @returns {boolean}
 */
export function writeCasJson(opts) {
  const { casRoot, namespace, key, value, maxEntries = DEFAULT_MAX_ENTRIES_PER_NAMESPACE } = opts;
  if (!casRoot) return false;
  try {
    const nsDir = path.join(casRoot, safeKeySegment(namespace));
    mkdirSync(nsDir, { recursive: true });
    const keySeg = safeKeySegment(key);
    const finalFile = path.join(nsDir, `${keySeg}.json`);
    const tmpFile = `${stageTmpPath(nsDir, keySeg)}.json`;
    writeFileSync(tmpFile, `${JSON.stringify(value)}\n`, 'utf8');
    try {
      renameSync(tmpFile, finalFile);
    } catch {
      rmSync(tmpFile, { force: true });
    }
    pruneNamespaceDir(nsDir, maxEntries);
    return existsSync(finalFile);
  } catch {
    return false;
  }
}

/**
 * Read a JSON record from `(namespace, key)`; returns `null` when missing or corrupt.
 * @param {{ casRoot: string | null, namespace: string, key: string }} opts
 * @returns {unknown}
 */
export function readCasJson(opts) {
  const { casRoot, namespace, key } = opts;
  if (!casRoot) return null;
  try {
    const finalFile = path.join(casRoot, safeKeySegment(namespace), `${safeKeySegment(key)}.json`);
    if (!isRegularFile(finalFile)) return null;
    const parsed = JSON.parse(readFileSync(finalFile, 'utf8'));
    touchMtimeBestEffort(finalFile);
    return parsed;
  } catch {
    return null;
  }
}
