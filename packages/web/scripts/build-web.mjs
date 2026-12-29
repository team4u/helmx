#!/usr/bin/env node
/**
 * Deterministic incremental build wrapper for @helmx/web (`vite build`).
 *
 * Why: `packages/web` is built as part of `pnpm build` and `pnpm test:all` / `test:integration`.
 * Vite always re-bundles from scratch (~4.5s) even when zero inputs changed. This wrapper hashes
 * every real build input (web src/public/index.html/vite.config/package.json/tsconfig.json,
 * workspace browser inputs protocol/src, ui/src & plugin-client/src, pnpm-lock.yaml, VITE_* build env,
 * and this script) and verifies dist/index.html + every referenced asset + every previously
 * emitted dist file exists with matching byte size. Any input change, missing output, `--force`,
 * or `HELMX_CLEAN_DIST=1` runs a full `vite build`.
 */
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import {
  collectFilesSorted,
  hashDirectoryInto,
  hashFileInto,
  isRealDirectory,
  isRegularFile,
} from '../../../scripts/lib/fs-hash.mjs';
import {
  resolveSharedCasRoot,
  restoreDirectoryFromCas,
  restoreFileFromCas,
  saveDirectoryToCas,
  saveFileToCas,
} from '../../../scripts/lib/shared-cas.mjs';
import { withFlight } from '../../../scripts/lib/singleflight.mjs';
import { withWorkBudget } from '../../../scripts/lib/worktree-concurrency.mjs';

const SCHEMA_VERSION = 2;
/** Dependency, VCS and nested dist directories are never web build inputs or outputs (pruned at every depth). */
const IGNORED_DIR_NAMES = new Set(['node_modules', '.git', 'dist']);
const TREE_OPTIONS = { ignoredDirNames: IGNORED_DIR_NAMES };

const defaultPkgRoot = resolve(import.meta.dirname, '..');
const defaultRepoRoot = resolve(defaultPkgRoot, '../..');

/**
 * Computes a deterministic SHA-256 fingerprint across every input that can affect `vite build`
 * for `@helmx/web`.
 */
export function computeWebBuildFingerprint(options = {}) {
  const pkgRoot = resolve(options.pkgRoot ?? defaultPkgRoot);
  const repoRoot = resolve(options.repoRoot ?? resolve(pkgRoot, '../..'));
  const env = options.env ?? process.env;
  const scriptPath = options.scriptPath ?? import.meta.filename;

  const hash = createHash('sha256');
  hash.update(`web-build-schema:${SCHEMA_VERSION}\0`);

  hashDirectoryInto(hash, 'web/src', join(pkgRoot, 'src'), TREE_OPTIONS);
  hashDirectoryInto(hash, 'web/public', join(pkgRoot, 'public'), TREE_OPTIONS);
  hashFileInto(hash, 'web/index.html', join(pkgRoot, 'index.html'));
  hashFileInto(hash, 'web/vite.config.ts', join(pkgRoot, 'vite.config.ts'));
  hashFileInto(hash, 'web/package.json', join(pkgRoot, 'package.json'));
  hashFileInto(hash, 'web/tsconfig.json', join(pkgRoot, 'tsconfig.json'));
  hashFileInto(hash, 'web/scripts/build-web.mjs', scriptPath);

  hashDirectoryInto(hash, 'protocol/src', join(repoRoot, 'packages/protocol/src'), TREE_OPTIONS);
  hashFileInto(hash, 'protocol/package.json', join(repoRoot, 'packages/protocol/package.json'));
  hashDirectoryInto(hash, 'ui/src', join(repoRoot, 'packages/ui/src'), TREE_OPTIONS);
  hashFileInto(hash, 'ui/package.json', join(repoRoot, 'packages/ui/package.json'));
  hashDirectoryInto(hash, 'plugin-client/src', join(repoRoot, 'packages/plugin-client/src'), TREE_OPTIONS);
  hashFileInto(hash, 'plugin-client/package.json', join(repoRoot, 'packages/plugin-client/package.json'));
  hashFileInto(hash, 'pnpm-lock.yaml', join(repoRoot, 'pnpm-lock.yaml'));

  // Vite inlines import.meta.env.VITE_* into production builds; VITE_HOST only affects dev server.
  const viteEnvEntries = Object.entries(env)
    .filter(([key, val]) => key.startsWith('VITE_') && key !== 'VITE_HOST' && typeof val === 'string')
    .sort(([a], [b]) => a.localeCompare(b));
  hash.update(`vite-env:${viteEnvEntries.length}\0`);
  for (const [key, val] of viteEnvEntries) {
    hash.update(`${key}=${val}\0`);
  }

  return hash.digest('hex');
}

/**
 * Extracts local asset paths referenced via `src="..."` or `href="..."` in built `dist/index.html`.
 * Returns normalized dist-relative POSIX paths (or marks invalid traversal paths as invalid).
 */
export function extractIndexAssetPaths(indexHtml) {
  const assets = new Set();
  const attrPattern = /\b(?:src|href)\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
  let match;
  while ((match = attrPattern.exec(indexHtml)) !== null) {
    const raw = (match[1] ?? match[2] ?? '').trim();
    if (!raw) continue;
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(raw)) continue;
    const stripped = raw.split(/[?#]/, 1)[0] ?? '';
    if (!stripped) continue;
    const normalized = stripped.replace(/^\/+/, '');
    if (!normalized) continue;
    assets.add(normalized);
  }
  return [...assets].sort();
}

function isSafeRelativeAsset(relPath) {
  if (typeof relPath !== 'string' || relPath.length === 0) return false;
  if (relPath.startsWith('/') || relPath.includes('\\')) return false;
  const parts = relPath.split('/');
  return parts.every((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
}

/** Collects every regular file inside `distDir` as sorted `{ path, size }` entries. */
function snapshotDistOutputs(distDir) {
  const files = collectFilesSorted(distDir, TREE_OPTIONS);
  return files.map((rel) => ({
    path: rel,
    size: statSync(join(distDir, rel)).size,
  }));
}

/**
 * Verifies `dist/index.html`, every local asset referenced by `dist/index.html`, every file in
 * `public/`, and every recorded output entry exist on disk with matching byte size.
 */
export function verifyWebDistOutputs(distDir, options = {}) {
  const indexPath = join(distDir, 'index.html');
  if (!isRegularFile(indexPath)) {
    return { ok: false, reason: 'missing dist/index.html' };
  }

  const indexHtml = readFileSync(indexPath, 'utf8');
  const referencedAssets = extractIndexAssetPaths(indexHtml);
  for (const rel of referencedAssets) {
    if (!isSafeRelativeAsset(rel)) {
      return { ok: false, reason: `unsafe asset path in dist/index.html: ${rel}` };
    }
    if (!isRegularFile(join(distDir, rel))) {
      return { ok: false, reason: `missing asset referenced by dist/index.html: ${rel}` };
    }
  }

  if (options.publicDir && isRealDirectory(options.publicDir)) {
    for (const rel of collectFilesSorted(options.publicDir, TREE_OPTIONS)) {
      if (!isRegularFile(join(distDir, rel))) {
        return { ok: false, reason: `missing public asset in dist: ${rel}` };
      }
    }
  }

  if (Array.isArray(options.expectedOutputs)) {
    if (options.expectedOutputs.length === 0) {
      return { ok: false, reason: 'empty cached output manifest' };
    }
    for (const item of options.expectedOutputs) {
      if (!item || typeof item.path !== 'string' || typeof item.size !== 'number' || !isSafeRelativeAsset(item.path)) {
        return { ok: false, reason: 'invalid cached output manifest entry' };
      }
      const abs = join(distDir, item.path);
      if (!isRegularFile(abs)) {
        return { ok: false, reason: `missing output file: ${item.path}` };
      }
      if (statSync(abs).size !== item.size) {
        return { ok: false, reason: `size mismatch for output file: ${item.path}` };
      }
    }
  }

  return { ok: true, referencedAssets };
}

function readCacheRecord(cacheFile) {
  if (!isRegularFile(cacheFile)) return null;
  try {
    const parsed = JSON.parse(readFileSync(cacheFile, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.schemaVersion !== SCHEMA_VERSION) return null;
    if (typeof parsed.fingerprint !== 'string' || parsed.fingerprint.length === 0) return null;
    if (!Array.isArray(parsed.outputs)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeCacheRecordAtomic(cacheFile, record) {
  mkdirSync(dirname(cacheFile), { recursive: true });
  const tmpFile = `${cacheFile}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpFile, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  renameSync(tmpFile, cacheFile);
}

/**
 * Pre-bundles the lazy external-plugin `lucide-react` namespace once per installed version using
 * esbuild (~95ms vs Rollup transforming 1,600+ icon modules on every Vite build) and caches the
 * artifact in local + cross-worktree CAS. Preserves the exact `globalThis.__helmx_shared_react`
 * singleton and `import('lucide-react')` lazy browser semantics.
 */
async function ensurePrebuiltLucideVendor({ pkgRoot, repoRoot, casRoot, flightRoot, force, signal }) {
  let lucideVersion = 'unknown';
  let esbuildMod;
  try {
    const webReq = createRequire(join(pkgRoot, 'package.json'));
    const lucidePkg = JSON.parse(readFileSync(webReq.resolve('lucide-react/package.json'), 'utf8'));
    if (typeof lucidePkg?.version === 'string') lucideVersion = lucidePkg.version;
    try {
      esbuildMod = webReq('esbuild');
    } catch {
      const pbReq = createRequire(join(repoRoot, 'packages', 'plugin-build', 'package.json'));
      esbuildMod = pbReq('esbuild');
    }
  } catch {
    return null;
  }

  const vendorKey = createHash('sha256')
    .update(`lucide-vendor-v2\0${lucideVersion}\0${esbuildMod.version ?? ''}\0`)
    .digest('hex')
    .slice(0, 16);
  const fileName = `vendor-lucide-${vendorKey}.js`;
  const localCacheFile = join(repoRoot, 'node_modules', '.cache', 'helmx-build', fileName);

  const vendor = { fileName, url: `/assets/${fileName}`, localCacheFile };
  const cas = { casRoot, namespace: 'web-lucide-vendor', key: vendorKey };
  const restore = () => isRegularFile(localCacheFile) || restoreFileFromCas({ ...cas, destFile: localCacheFile });
  if (!force && restore()) return vendor;

  return withFlight({ casRoot: flightRoot, key: `${cas.namespace}:${cas.key}`, signal }, async () => {
    if (flightRoot && restore()) return vendor;
    const built = await esbuildMod.build({
      stdin: {
        contents: "export * from 'lucide-react';",
        resolveDir: pkgRoot,
        loader: 'js',
      },
      bundle: true,
      minify: true,
      format: 'esm',
      platform: 'browser',
      mainFields: ['module', 'browser', 'main'],
      target: 'es2023',
      write: false,
      plugins: [
        {
          name: 'helmx-shared-react-shim',
          setup(b) {
            b.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'helmx-shared-react' }));
            b.onLoad({ filter: /.*/, namespace: 'helmx-shared-react' }, () => ({
              contents: 'module.exports = globalThis.__helmx_shared_react;',
              loader: 'js',
            }));
          },
        },
      ],
    });
    const out = built.outputFiles?.[0];
    if (!out) return null;
    mkdirSync(dirname(localCacheFile), { recursive: true });
    const tmp = `${localCacheFile}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, out.contents);
    renameSync(tmp, localCacheFile);
    saveFileToCas({ ...cas, srcFile: localCacheFile, maxEntries: 4 });
    return vendor;
  });
}

/**
 * Runs `@helmx/web` build with deterministic fingerprint skipping.
 */
export async function runWebBuild(options = {}) {
  const pkgRoot = resolve(options.pkgRoot ?? defaultPkgRoot);
  const repoRoot = resolve(options.repoRoot ?? resolve(pkgRoot, '../..'));
  const distDir = resolve(options.distDir ?? join(pkgRoot, 'dist'));
  const publicDir = join(pkgRoot, 'public');
  const cacheFile = resolve(
    options.cacheFile ?? join(repoRoot, 'node_modules', '.cache', 'helmx-build', 'web-build-fingerprint.json'),
  );
  const env = options.env ?? process.env;
  const argv = options.argv ?? [];
  const force = options.force === true || argv.includes('--force') || argv.includes('-f') || env.HELMX_CLEAN_DIST === '1';
  const quiet = options.quiet === true;
  const casRoot = options.casRoot !== undefined && env.HELMX_SHARED_CAS !== '0'
    ? options.casRoot
    : resolveSharedCasRoot(repoRoot, env);

  const fingerprint = computeWebBuildFingerprint({ pkgRoot, repoRoot, env });
  const cas = { casRoot, namespace: 'web-dist', key: fingerprint };
  const flightRoot = force || env.CI === 'true' || env.CI === '1' ? null : casRoot;

  function restore() {
    const cached = readCacheRecord(cacheFile);
    if (cached && cached.fingerprint === fingerprint) {
      const check = verifyWebDistOutputs(distDir, {
        publicDir,
        expectedOutputs: cached.outputs,
      });
      if (check.ok) {
        if (!quiet) {
          console.log(
            `[web] build up-to-date (${fingerprint.slice(0, 12)}, ${cached.outputs.length} files verified), skipping vite build`,
          );
        }
        return {
          status: 'cached',
          fingerprint,
          outputCount: cached.outputs.length,
        };
      }
    }

    const restored = restoreDirectoryFromCas({ ...cas, destDir: distDir });
    if (restored) {
      const check = verifyWebDistOutputs(distDir, { publicDir });
      if (check.ok) {
        const outputs = snapshotDistOutputs(distDir);
        writeCacheRecordAtomic(cacheFile, {
          schemaVersion: SCHEMA_VERSION,
          fingerprint,
          outputs,
        });
        if (!quiet) {
          console.log(
            `[web] restored dist from shared cache (${fingerprint.slice(0, 12)}, ${outputs.length} files), skipping vite build`,
          );
        }
        return {
          status: 'cached',
          fingerprint,
          outputCount: outputs.length,
        };
      }
    }
    return null;
  }

  if (!force) {
    const hit = restore();
    if (hit) return hit;
  } else {
    rmSync(cacheFile, { force: true });
    rmSync(distDir, { recursive: true, force: true });
  }

  // Finish the independent vendor flight before acquiring the dist flight.
  const signal = options.signal;
  const lucideVendor = options.runVite === undefined
    ? await ensurePrebuiltLucideVendor({ pkgRoot, repoRoot, casRoot, flightRoot, force, signal })
    : null;

  const runVite =
    options.runVite ??
    (async () => {
      const prevVendorUrl = process.env.HELMX_LUCIDE_VENDOR_URL;
      if (lucideVendor) {
        process.env.HELMX_LUCIDE_VENDOR_URL = lucideVendor.url;
      } else {
        delete process.env.HELMX_LUCIDE_VENDOR_URL;
      }
      try {
        const { build } = await import('vite');
        await build({
          root: pkgRoot,
          configFile: join(pkgRoot, 'vite.config.ts'),
        });
      } finally {
        if (prevVendorUrl === undefined) delete process.env.HELMX_LUCIDE_VENDOR_URL;
        else process.env.HELMX_LUCIDE_VENDOR_URL = prevVendorUrl;
      }
      if (lucideVendor && existsSync(lucideVendor.localCacheFile)) {
        const destAsset = join(distDir, 'assets', lucideVendor.fileName);
        mkdirSync(dirname(destAsset), { recursive: true });
        copyFileSync(lucideVendor.localCacheFile, destAsset);
      }
    });

  const checkInputs = () => {
    if (computeWebBuildFingerprint({ pkgRoot, repoRoot, env }) !== fingerprint) {
      throw new Error('Web inputs changed during the build. Rerun the build.');
    }
  };
  const build = () => withWorkBudget({ repoRoot, env, signal, weight: 2 }, () =>
    buildWebDist({ runVite, checkInputs, distDir, publicDir, cacheFile, cas, force, quiet }));
  if (!flightRoot) return build();
  return withFlight({ casRoot, key: `${cas.namespace}:${cas.key}`, signal }, () => {
    checkInputs();
    return restore() ?? build();
  });
}

async function buildWebDist({ runVite, checkInputs, distDir, publicDir, cacheFile, cas, force, quiet }) {
  const fingerprint = cas.key;
  try {
    await runVite();
    checkInputs();
  } catch (err) {
    rmSync(cacheFile, { force: true });
    throw err;
  }

  const postCheck = verifyWebDistOutputs(distDir, { publicDir });
  if (!postCheck.ok) {
    rmSync(cacheFile, { force: true });
    throw new Error(`[web] vite build produced incomplete dist output: ${postCheck.reason}`);
  }

  const outputs = snapshotDistOutputs(distDir);
  writeCacheRecordAtomic(cacheFile, {
    schemaVersion: SCHEMA_VERSION,
    fingerprint,
    outputs,
  });
  saveDirectoryToCas({ ...cas, srcDir: distDir, maxEntries: 6 });

  if (!quiet) {
    console.log(
      `[web] built dist (${fingerprint.slice(0, 12)}, ${outputs.length} files${force ? ', forced' : ''})`,
    );
  }

  return {
    status: 'built',
    fingerprint,
    outputCount: outputs.length,
  };
}

if (import.meta.main) {
  try {
    await runWebBuild({ argv: process.argv.slice(2) });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
