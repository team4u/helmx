/**
 * Native Node.js ESM preload (`--import=...` on Vitest fork workers) loaded outside `vite-node`
 * so dynamic `import()` and `import.meta.resolve(specifier, parentUrl)` keep exact Node 24
 * semantics for external `/tmp` plugins (`module.registerHooks`) and `blob:nodedata:` URLs.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const repoRootWithSep = repoRoot.endsWith(path.sep) ? repoRoot : `${repoRoot}${path.sep}`;

/**
 * @param {string} filePath
 * @returns {boolean}
 */
function isInsideRepo(filePath) {
  const resolved = path.resolve(filePath);
  return resolved === repoRoot || resolved.startsWith(repoRootWithSep);
}

/**
 * @param {unknown} specifier
 * @returns {boolean}
 */
function shouldUseNativeImport(specifier) {
  if (typeof specifier !== 'string') return false;
  if (specifier.startsWith('blob:') || specifier.startsWith('data:')) return true;
  if (specifier.startsWith('file:')) {
    if (specifier.includes('?helmxgen=')) return true;
    try {
      const url = new URL(specifier);
      return !isInsideRepo(fileURLToPath(url));
    } catch {
      return false;
    }
  }
  if (path.isAbsolute(specifier) && !isInsideRepo(specifier)) return true;
  return false;
}

const g = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (globalThis));
g.__helmxMetaResolve = (/** @type {string} */ specifier, /** @type {string} */ parentUrl) =>
  import.meta.resolve(specifier, parentUrl);
g.__helmxDynamicImport = (
  /** @type {unknown} */ specifier,
  /** @type {(u: unknown) => Promise<unknown>} */ fallbackImport,
) => {
  if (shouldUseNativeImport(specifier)) {
    return import(/** @type {string} */ (specifier));
  }
  return fallbackImport(specifier);
};
