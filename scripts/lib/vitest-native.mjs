/** Native ESM keeps application modules, dynamically loaded plugins and test helpers in
 * the same module graph. Always leave third-party code and external plugin loaders alone. */
import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'oxc-transform';

const packages = new URL('../../packages/', import.meta.url).href;
const useDist = process.env.VITEST_USE_DIST === '1';
const built = /^(?:protocol|env-io|envfabric|platform|plugin-build|kernel|hub-http|plugins)\/src\//;
const workspace = (url) => url?.startsWith(packages) && !url.slice(packages.length).includes('/node_modules/');

registerHooks({
  resolve(specifier, context, next) {
    const parent = context.parentURL;
    if (!workspace(parent)) return next(specifier, context);
    // Entry files have independent CAS records. Shared fixtures belong in a helper module.
    if (/\.test(?:\.[jt]sx?)?$/.test(specifier)) throw new Error(`Test entry imported by ${parent}: ${specifier}`);
    if (specifier.startsWith('@helmx/')) {
      const [, pkg, ...parts] = specifier.split('/');
      // Source-mode tests exercise undeclared client entries that aren't shipped in dist-client.
      if (pkg === 'test-kit' || (!useDist && (pkg === 'plugins' || pkg === 'kernel' || pkg === 'platform'))) {
        return next(`${packages}${pkg}/src/${parts.join('/') || 'index'}.ts`, context);
      }
    }
    if (specifier.startsWith('.') && specifier.endsWith('.js')) {
      const url = new URL(specifier, parent).href;
      if (workspace(url)) {
        const rel = url.slice(packages.length);
        // An explicit .ts plugin entry requests a source build, including its relative assets.
        if (useDist && built.test(rel) && !rel.includes('/client/') && !parent.startsWith(`${packages}plugins/src/`)) {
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
    return next(specifier, context);
  },
  load(url, context, next) {
    // Match Vitest's default CSS stub for side-effect imports, including xterm's stylesheet.
    if (url.startsWith('file:') && url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: '' };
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
