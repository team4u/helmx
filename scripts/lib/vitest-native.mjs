/** Native ESM keeps application modules, dynamically loaded plugins and test helpers in
 * the same module graph. Always leave third-party code and external plugin loaders alone. */
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { transformSync } from 'oxc-transform';

const packages = new URL('../../packages/', import.meta.url).href;
const useDist = process.env.VITEST_USE_DIST === '1';
const built = /^(?:protocol|env-io|envfabric|platform|plugin-build|kernel|hub-http)\/src\//;
const workspace = (url) => url?.startsWith(packages) && !url.slice(packages.length).includes('/node_modules/');

function resolveWorkspaceLink(resolved) {
  const { url } = resolved;
  if (!url.startsWith(packages) || !url.includes('/node_modules/@helmx/') || !/\.tsx?$/.test(url)) return resolved;
  // A linked source export must reach the workspace transform before Node sees it as node_modules TypeScript.
  const canonical = pathToFileURL(realpathSync.native(fileURLToPath(url))).href;
  return workspace(canonical) ? { ...resolved, url: canonical } : resolved;
}

/** @type {import('node:module').ResolveHookSync} */
function resolveDependency(specifier, context, next) {
  const parent = context.parentURL;
  if (specifier.startsWith('@helmx/')) {
    const [, pkg, ...parts] = specifier.split('/');
    // Plugin tests compile undeclared client entries and share contracts with frontend sources.
    if (pkg === 'test-kit' || pkg === 'plugins' || (!useDist && (pkg === 'kernel' || pkg === 'platform'))) {
      return next(`${packages}${pkg}/src/${parts.join('/') || 'index'}.ts`, context);
    }
  }
  if (specifier.startsWith('.') && specifier.endsWith('.js')) {
    const url = new URL(specifier, parent).href;
    if (workspace(url)) {
      const rel = url.slice(packages.length);
      if (useDist && built.test(rel)) {
        return next(packages + rel.replace('/src/', '/dist/'), context);
      }
      if (!rel.includes('/dist/')) {
        for (const ext of ['ts', 'tsx']) {
          const source = url.slice(0, -2) + ext;
          if (existsSync(new URL(source))) return next(source, context);
        }
      }
    }
  }
  return resolveWorkspaceLink(next(specifier, context));
}

// Node's ESM cache keys resolutions by importing file. Sibling modules in the
// fixed workspace tree share the same lookup directory. Keep Node's frozen
// import conditions as the cache boundary and leave mutable fixtures alone.
/** @type {WeakMap<string[], Map<string, import('node:module').ResolveFnOutput>>} */
const resolutions = new WeakMap();
const staticTree = /^[^/]+\/(?:src|dist)\/[^?#]+$/;
const workspaceImport = /^(?:\.{1,2}\/[-\w./]+\.js|@helmx\/[-\w./]+)$/;

registerHooks({
  resolve(specifier, context, next) {
    const parent = context.parentURL;
    if (!workspace(parent)) return resolveWorkspaceLink(next(specifier, context));
    // Entry files have independent CAS records. Shared fixtures belong in a helper module.
    if (/\.test(?:\.[jt]sx?)?$/.test(specifier)) throw new Error(`Test entry imported by ${parent}: ${specifier}`);
    // CSS is a side effect only in browser modules. Preserve native import errors elsewhere.
    if (specifier.endsWith('.css') && /^(?:(?:web|ui|plugin-client)\/src|plugins\/src\/[^/]+\/client)\//.test(parent.slice(packages.length))) {
      const resolved = next(specifier, context);
      return { url: `data:text/javascript,export%20{}#${encodeURIComponent(resolved.url)}`, shortCircuit: true };
    }
    const { conditions, importAttributes } = context;
    if (!workspaceImport.test(specifier) || !staticTree.test(parent.slice(packages.length)) ||
        !Array.isArray(conditions) || !Object.isFrozen(conditions) || Object.keys(importAttributes ?? {}).length) {
      return resolveDependency(specifier, context, next);
    }
    let cache = resolutions.get(conditions);
    if (!cache) {
      cache = new Map();
      resolutions.set(conditions, cache);
    }
    const key = `${parent.slice(0, parent.lastIndexOf('/'))}\0${specifier}`;
    const hit = cache.get(key);
    if (hit) return { ...hit, shortCircuit: true };
    const resolved = resolveDependency(specifier, context, next);
    if (workspace(resolved.url) && staticTree.test(resolved.url.slice(packages.length))) {
      cache.set(key, { ...resolved });
    }
    return resolved;
  },
  load(url, context, next) {
    if (!workspace(url) || !/\.tsx?$/.test(url)) return next(url, context);
    const file = fileURLToPath(url);
    const result = transformSync(file, readFileSync(file, 'utf8'), {
      sourceType: 'module', jsx: { runtime: 'automatic' }, sourcemap: true,
    });
    if (result.errors.length) throw new SyntaxError(`${file}: ${result.errors[0].message}`);
    const map = Buffer.from(JSON.stringify(result.map)).toString('base64');
    return { format: 'module', shortCircuit: true, source: `${result.code}\n//# sourceMappingURL=data:application/json;base64,${map}` };
  },
});
