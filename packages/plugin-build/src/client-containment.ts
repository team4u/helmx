/**
 * Esbuild plugins and containment/resolution policy for `client.tsx` compilation:
 * shared dependency shims, `clientRoot`/controlled-npm realpath containment, and CSS asset policy.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { PLUGIN_CLIENT_CSS_EXPORT, isAbsoluteTargetPath, type PluginClientNpmRoot } from '@helmx/protocol';
import type { OnResolveResult, Plugin as EsbuildPlugin } from 'esbuild';
import { findPackageDirOf, isInside, isInsideClientNodeModules, isInsideClientSource, isRegularFile, realpathOrNull } from './client-paths.js';

export const CLIENT_SHARED_EXTERNALS = [
  'react',
  'react-dom',
  'react-dom/client',
  'react/jsx-runtime',
  'lucide-react',
  '@helmx/ui',
  '@helmx/plugin-client',
] as const;

export const CLIENT_SHARED_GLOBALS: Readonly<Record<string, string>> = Object.freeze({
  react: '__helmx_shared_react',
  'react-dom': '__helmx_shared_react_dom',
  'react-dom/client': '__helmx_shared_react_dom_client',
  'react/jsx-runtime': '__helmx_shared_react_jsx_runtime',
  'lucide-react': '__helmx_shared_lucide_react',
  '@helmx/ui': '__helmx_shared_ui',
  '@helmx/plugin-client': '__helmx_shared_plugin_client',
});

const esbuildErr = (text: string): OnResolveResult => ({ errors: [{ text }] });
const isRelativeSpec = (s: string) => s === '.' || s === '..' || /^\.\.?[\\/]/.test(s);
const isSimpleInternalRelative = (s: string) => (s.startsWith('./') || s.startsWith('.\\')) && !s.split(/[\\/]/).some((p) => p === '..' || p === 'node_modules');
const isSafeCssSubpath = (sub: string): boolean => {
  if (!sub || !/\.css$/i.test(sub) || sub.includes('\\')) return false;
  return sub.split('/').every((p) => p.length > 0 && p !== '.' && p !== '..' && p !== 'node_modules');
};

export function appendCssExport(js: string, css: string): string {
  if (!css.length) return js;
  let binding = '__helmxCssText';
  while (js.includes(binding)) binding += '_';
  return `${js}\nconst ${binding} = ${JSON.stringify(css)};\nexport { ${binding} as ${PLUGIN_CLIENT_CSS_EXPORT} };\n`;
}

export function sharedShimPlugin(): EsbuildPlugin {
  return {
    name: 'helmx-shared-shim',
    setup(b) {
      for (const spec of CLIENT_SHARED_EXTERNALS) {
        b.onResolve({ filter: new RegExp(`^${spec.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }, () => ({ path: spec, namespace: 'helmx-shared' }));
      }
      b.onLoad({ filter: /.*/, namespace: 'helmx-shared' }, (args) => {
        const g = CLIENT_SHARED_GLOBALS[args.path];
        return g ? { contents: `module.exports = (globalThis.${g});`, loader: 'js' } : { errors: [{ text: `unknown shared dependency specifier: ${args.path}` }] };
      });
    },
  };
}

function memo<V>(map: Map<string, V>, key: string, compute: (k: string) => V): V {
  if (map.has(key)) return map.get(key)!;
  const val = compute(key);
  map.set(key, val);
  return val;
}

function isSymlinkFreePackageDir(pkgReal: string): boolean {
  const stack = [pkgReal];
  while (stack.length) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) return false;
      if (ent.isDirectory() && ent.name !== 'node_modules') stack.push(join(dir, ent.name));
    }
  }
  return true;
}

function splitNpmSpecifier(spec: string): { pkg: string; sub: string } {
  const parts = spec.split('/');
  const n = spec.startsWith('@') ? 2 : 1;
  return { pkg: parts.slice(0, n).join('/'), sub: parts.slice(n).join('/') };
}

function readExportTarget(val: unknown): string | null {
  if (typeof val === 'string') return val;
  if (val && typeof val === 'object' && !Array.isArray(val)) {
    const def = (val as Record<string, unknown>)['default'];
    return typeof def === 'string' ? def : null;
  }
  return null;
}

/**
 * Plugin-level shared contract files: `clientRoot` is `<pluginDir>/client`; a client module may import a
 * **direct child `.ts`/`.js` file of `<pluginDir>`** (e.g. `../contracts.js`; `.js` covers compiled dist layout) so that the
 * browser bundle and the server-side plugin entry share one pure-TS contract (no React, no CSS). Restricted to direct
 * children to keep the boundary tight: no deeper `../`, no `node_modules`, no `.tsx`/`.css`, and only when the importer
 * itself lives inside `clientRoot` or is a shared contract file (so a shared contract may import a sibling shared contract).
 * Symlink escapes still resolve through realpath and therefore fall outside `<pluginDir>`.
 *
 * Specifier rule for authors: client modules must reference a shared contract with a `.js` specifier (`../contracts.js`).
 * Source layout resolves it to the `.ts` file via TS/esbuild; the dist precompile layout (`dist/<plugin>/client` as clientRoot)
 * only has the tsc-emitted `.js` on disk, so a `.ts` specifier would fail `pnpm build` (see client-containment.test.ts).
 */
const SHARED_CONTRACT_EXT = /\.(?:ts|js)$/i;
/** Whether `real` is a plugin-level shared contract: a direct child `.ts`/`.js` of `dirname(clientRoot)` (exported for client-cache hashing). */
export function isPluginSharedContract(rootReal: string, real: string | null): boolean {
  if (!real) return false;
  const pluginDir = dirname(rootReal);
  if (pluginDir === rootReal || pluginDir === dirname(pluginDir)) return false;
  return dirname(real) === pluginDir && isRegularFile(real) && !isInsideClientNodeModules(pluginDir, real) && SHARED_CONTRACT_EXT.test(real);
}

export function containmentPlugin(
  pluginId: string,
  rootReal: string,
  entryReal: string,
  npmRoots: ReadonlyArray<PluginClientNpmRoot> = [],
): EsbuildPlugin {
  const realpaths = new Map<string, string | null>([
    [rootReal, rootReal],
    [entryReal, entryReal],
  ]);
  const pkgDirs = new Map<string, string | null>();
  const pkgJsons = new Map<string, Record<string, unknown> | null>();
  const regFiles = new Map<string, boolean>();
  const cleanPkgs = new Map<string, boolean>();
  const authorizedNpmDirs = new Set<string>();

  const realpathOf = (p: string) => memo(realpaths, p, realpathOrNull);
  const pkgDirOf = (p: string) => memo(pkgDirs, p, findPackageDirOf);
  const isRegFile = (p: string) => memo(regFiles, p, isRegularFile);
  const isCleanPkg = (p: string) => memo(cleanPkgs, p, isSymlinkFreePackageDir);
  const pkgJsonOf = (p: string) =>
    memo(pkgJsons, p, (dir) => {
      try {
        const raw = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as unknown;
        return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
      } catch {
        return null;
      }
    });
  const isValidOwner = (pkgReal: string | null, fileReal: string): pkgReal is string =>
    pkgReal !== null && isInsideClientSource(pkgReal, fileReal) && isRegFile(join(pkgReal, 'package.json'));

  const authorizeDir = (pkgDir: string) => {
    const real = realpathOf(pkgDir);
    if (real) authorizedNpmDirs.add(real);
    return real;
  };
  const authorizedDirOf = (realPath: string): string | null => {
    let best: string | null = null;
    for (const dir of authorizedNpmDirs) {
      if (isInsideClientSource(dir, realPath) && (!best || dir.length > best.length)) best = dir;
    }
    return best;
  };

  const resolveDeclaredNpm = (spec: string): { path: string; pkgDir: string } | null => {
    const { pkg, sub } = splitNpmSpecifier(spec);
    const allowPkgCssSubpath = isSafeCssSubpath(sub);
    for (const root of npmRoots) {
      const exactMatch = root.specifiers.includes(spec);
      // Permit `.css` subpaths (e.g. `@xterm/xterm/css/xterm.css`) when the owning package itself is declared in `npmRoots`.
      if (!exactMatch && !(allowPkgCssSubpath && root.specifiers.includes(pkg))) continue;
      const nmReal = realpathOf(join(root.packageRoot, 'node_modules'));
      if (!nmReal) continue;
      const pkgCandidate = resolve(nmReal, pkg);
      const pkgReal = isInside(nmReal, pkgCandidate) ? realpathOf(pkgCandidate) : null;
      const pkgJson = pkgReal ? pkgJsonOf(pkgReal) : null;
      if (!pkgReal || !pkgJson) continue;
      const candidates: string[] = [];
      const exp = pkgJson['exports'];
      const hasExports = exp !== undefined && exp !== null;
      if (exp && typeof exp === 'object' && !Array.isArray(exp)) {
        const entry = (exp as Record<string, unknown>)[sub ? `./${sub}` : '.'];
        const condKeys = allowPkgCssSubpath ? ['style', 'import', 'default'] : ['import', 'default'];
        if (typeof entry === 'string') candidates.push(entry);
        else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
          for (const key of condKeys) {
            const hit = readExportTarget((entry as Record<string, unknown>)[key]);
            if (hit) candidates.push(hit);
          }
        }
      }
      if (!sub) {
        if (typeof pkgJson['module'] === 'string') candidates.push(pkgJson['module']);
        if (typeof pkgJson['main'] === 'string') candidates.push(pkgJson['main']);
      } else if (exactMatch || !hasExports) {
        candidates.push(`./${sub}`);
      }
      for (const rel of candidates) {
        if (!rel) continue;
        const real = realpathOf(join(pkgReal, rel.startsWith('./') ? rel.slice(2) : rel));
        if (!real || !isInside(pkgReal, real) || !isRegFile(real)) continue;
        if (!exactMatch && (!/\.css$/i.test(real) || !isInsideClientSource(pkgReal, real))) continue;
        return { path: real, pkgDir: pkgReal };
      }
    }
    return null;
  };

  const resolveTransitivePkg = (spec: string, resolveDir: string, resolvedPath: string, fileReal: string): string | null => {
    if (!spec.startsWith('#') && resolveDir) {
      const { pkg } = splitNpmSpecifier(spec);
      const parts = pkg.split('/').filter(Boolean);
      const valid = parts.length > 0 && !parts.some((p) => p === '.' || p === '..') && (pkg.startsWith('@') ? parts.length === 2 && parts[0]!.length > 1 : parts.length === 1);
      if (valid) {
        for (let dir = resolve(resolveDir); ; ) {
          const nmDir = join(dir, 'node_modules');
          const cand = resolve(nmDir, ...parts);
          const pkgReal = isInside(nmDir, cand) ? realpathOf(cand) : null;
          if (isValidOwner(pkgReal, fileReal)) return pkgReal;
          const parent = dirname(dir);
          if (parent === dir) break;
          dir = parent;
        }
      }
    }
    const normResolved = resolve(resolvedPath);
    const nmMarker = `${sep}node_modules${sep}`;
    if (!normResolved.includes(nmMarker) && !fileReal.includes(nmMarker)) return null;
    const pkgDir = normResolved.includes(nmMarker) ? ((lex) => (lex ? realpathOf(lex) : null))(pkgDirOf(normResolved)) : pkgDirOf(fileReal);
    return isValidOwner(pkgDir, fileReal) ? pkgDir : null;
  };

  return {
    name: 'helmx-containment',
    setup(b) {
      const resolveInternal = (args: Parameters<Parameters<typeof b.onResolve>[1]>[0]) =>
        b.resolve(args.path, { kind: args.kind, importer: args.importer, resolveDir: args.resolveDir, namespace: args.namespace, pluginData: { helmxContainmentInternal: true } });

      b.onResolve({ filter: /.*/ }, async (args) => {
        if ((args.pluginData as { helmxContainmentInternal?: boolean } | undefined)?.helmxContainmentInternal) return null;
        const importer = args.importer || 'entry';

        if (args.kind === 'entry-point') {
          const real = realpathOf(args.path);
          return real === entryReal && isInsideClientSource(rootReal, real)
            ? null
            : esbuildErr(`plugin ${pluginId} rejected unauthorized entry point (out of bounds): ${args.path}`);
        }
        if (
          args.kind === 'url-token' ||
          (args.kind === 'import-rule' && (/^(https?:)?\/\//i.test(args.path) || /^data:/i.test(args.path))) ||
          (CLIENT_SHARED_EXTERNALS as readonly string[]).includes(args.path)
        ) {
          return null;
        }
        if (isAbsolute(args.path) || isAbsoluteTargetPath(args.path)) {
          return esbuildErr(
            `plugin ${pluginId} rejected unauthorized absolute import "${args.path}" (imported by ${importer}): out of bounds absolute paths are not permitted; clientRoot only permits relative imports, shared dependencies (${CLIENT_SHARED_EXTERNALS.join(', ')}), and declared npm specifiers`,
          );
        }

        const importerReal = args.importer ? realpathOf(args.importer) : null;
        const importerNpmDir = importerReal ? authorizedDirOf(importerReal) : null;

        if (isRelativeSpec(args.path)) {
          if (importerNpmDir && args.resolveDir && isSimpleInternalRelative(args.path) && isCleanPkg(importerNpmDir)) {
            const rdReal = realpathOf(args.resolveDir);
            if (rdReal && isInsideClientSource(importerNpmDir, rdReal)) return null;
          }
          const resolved = await resolveInternal(args);
          if (resolved.errors.length || !resolved.path || resolved.external || (resolved.namespace && resolved.namespace !== 'file') || !isAbsolute(resolved.path)) return null;
          const real = realpathOf(resolved.path);
          if (real && isInsideClientSource(importerNpmDir ?? rootReal, real)) return null;
          // Plugin-level shared contract: the importer must live inside clientRoot, or itself be a shared contract file
          // (one hop: client -> <pluginDir>/spec-contract.ts -> <pluginDir>/data-contract.ts). Both stay within <pluginDir>.
          if (
            importerNpmDir === null && importerReal &&
            (isInsideClientSource(rootReal, importerReal) || isPluginSharedContract(rootReal, importerReal)) &&
            isPluginSharedContract(rootReal, real)
          ) return null;
          return esbuildErr(
            importerNpmDir
              ? `plugin ${pluginId} rejected out of bounds relative import (escapes authorized npm package via ../ or symlink): ${real ?? resolved.path}`
              : `plugin ${pluginId} rejected out of bounds relative import (escapes root via ../, symlink, or points to an undeclared npm file): ${real ?? resolved.path}`,
          );
        }

        if (importerNpmDir) {
          const resolved = await resolveInternal(args);
          if (resolved.errors.length || !resolved.path) {
            const peer = resolveDeclaredNpm(args.path);
            if (peer) {
              authorizeDir(peer.pkgDir);
              return { path: peer.path };
            }
            return null;
          }
          if (resolved.external || (resolved.namespace && resolved.namespace !== 'file') || !isAbsolute(resolved.path)) return null;
          const real = realpathOf(resolved.path);
          if (!real) return esbuildErr(`plugin ${pluginId} rejected out of bounds transitive dependency "${args.path}" (imported by ${importer}): ${resolved.path}`);
          const transitive = resolveTransitivePkg(args.path, args.resolveDir, resolved.path, real);
          if (transitive) {
            authorizeDir(transitive);
            return null;
          }
          if (isInsideClientSource(importerNpmDir, real) || authorizedDirOf(real) !== null) return null;
          return esbuildErr(
            `plugin ${pluginId} rejected unauthorized transitive dependency "${args.path}" (imported by ${importer}, resolved to ${real}): resolved outside a valid node_modules package`,
          );
        }

        const npm = resolveDeclaredNpm(args.path);
        if (npm) {
          authorizeDir(npm.pkgDir);
          return { path: npm.path };
        }
        const declared = npmRoots.find((r) => r.specifiers.includes(args.path));
        if (declared) {
          return esbuildErr(
            `plugin ${pluginId} cannot parse declared frontend dependency "${args.path}" inside ${join(declared.packageRoot, 'node_modules')} (dependency not installed or package entry missing); install this dependency in the plugin directory and retry (managed installs add it automatically during install/update)`,
          );
        }
        if (args.kind === 'import-rule') {
          const resolved = await resolveInternal(args);
          if (resolved.errors.length || !resolved.path) return null;
          const real = realpathOf(resolved.path);
          if (real && isInsideClientSource(rootReal, real)) return null;
          return esbuildErr(`plugin ${pluginId} rejected out of bounds stylesheet @import "${args.path}" (imported by ${importer}): ${real ?? resolved.path}`);
        }
        return esbuildErr(
          `plugin ${pluginId} must reject bare dependency "${args.path}" (imported by ${importer}): undeclared controlled npm dependency; clientRoot only permits relative imports, shared dependencies (${CLIENT_SHARED_EXTERNALS.join(', ')}), and declared npm specifiers`,
        );
      });

      b.onLoad({ filter: /.*/ }, (args) => {
        if (args.namespace !== 'file') return null;
        const real = realpathOf(args.path);
        return real && !isInsideClientSource(rootReal, real) && authorizedDirOf(real) === null && !isPluginSharedContract(rootReal, real)
          ? esbuildErr(`plugin ${pluginId} rejected out of bounds file (escapes root via ../, symlink escape, or undeclared npm resolution): ${real}`)
          : null;
      });
    },
  };
}

export function cssPolicyPlugin(pluginId: string): EsbuildPlugin {
  return {
    name: 'helmx-css-policy',
    setup(b) {
      b.onResolve({ filter: /.*/ }, (args) => {
        if (args.kind === 'url-token' && args.path.trim() && !/^(?:data:|https?:\/\/|\/\/)/i.test(args.path.trim())) {
          return esbuildErr(
            `plugin ${pluginId} stylesheet ${args.importer} asset reference "${args.path}" was rejected: local relative, root-relative, or fragment URLs resolve against the wrong host page base URL (plugins have no static asset endpoint); use an inline data: URL or an explicit https:// absolute URL instead`,
          );
        }
        if (args.kind === 'import-rule' && /^(https?:)?\/\//i.test(args.path)) {
          return esbuildErr(
            `plugin ${pluginId} stylesheet ${args.importer} remote @import "${args.path}" was rejected: remote stylesheets are outside local dependency validation and cache management; copy the stylesheet into clientRoot and import it relatively`,
          );
        }
        return null;
      });
    },
  };
}
