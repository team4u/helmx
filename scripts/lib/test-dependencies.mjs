/** Narrow only the owning package's TypeScript inputs. All other workspace packages,
 * test fixtures, assets and compiler settings stay in the shared package key. */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { readCasJson, writeCasJson } from './shared-cas.mjs';
import { collectFilesSorted, hashFileInto } from './fs-hash.mjs';
import { PACKAGE_TIERS, TEST_SUFFIXES } from './test-tiers.mjs';

// Known leaf imports whose versions are already in the global key. In particular,
// fs, child_process, worker_threads, module and arbitrary third-party loaders are opaque.
const LEAF_IMPORTS = new Set([
  'vitest', 'node:assert', 'node:assert/strict', 'node:path', 'node:url', 'node:events',
  'react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', 'react-dom/server',
  'react-markdown', 'remark-gfm', 'remark-breaks', 'remark-parse', 'unified', 'diff', 'fflate',
  'typebox', 'typebox/compile', 'typebox/value', 'fast-sha256',
  'zustand', 'zustand/vanilla', 'zustand/react/shallow', 'zustand/vanilla/shallow', 'zustand/middleware',
]);

const OPAQUE = new Set([
  'require', 'eval', 'Function', 'Worker', '__filename', '__dirname',
  'createRequire', 'importActual', 'importMock', 'doMock', 'mock', 'getBuiltinModule',
  'readFileSync', 'spawn', 'spawnSync', 'execFile', 'execFileSync',
]);

function importsOf(file, bytes) {
  const source = ts.createSourceFile(file, bytes.toString('utf8'), ts.ScriptTarget.Latest);
  if (Reflect.get(source, 'parseDiagnostics')?.length !== 0) return null;
  const imports = [];
  function opaque(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const typeOnly = ts.isImportDeclaration(node) ? node.importClause?.isTypeOnly : node.isTypeOnly;
      if (node.moduleSpecifier && !typeOnly) {
        if (!ts.isStringLiteral(node.moduleSpecifier)) return true;
        imports.push(node.moduleSpecifier.text);
      }
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const arg = node.arguments[0];
      if (!arg || !ts.isStringLiteral(arg)) return true;
      imports.push(arg.text);
    } else if (ts.isImportEqualsDeclaration(node) || ts.isMetaProperty(node) ||
        (ts.isIdentifier(node) && OPAQUE.has(node.text)) ||
        (ts.isPropertyAccessExpression(node) && node.name.text === 'binding')) return true;
    return ts.forEachChild(node, opaque);
  }
  return opaque(source) ? null : imports;
}

// Only syntax is reusable. Resolve every edge against this checkout's inventory,
// so adding or removing a file cannot leave a stale resolution in another worktree.
export function testImportCache(casRoot, globalHash, bypassRead) {
  const address = { casRoot, namespace: 'test-imports', key: globalHash };
  const record = /** @type {{ entries: Record<string, string[] | null>, digest: string } | null} */ (
    bypassRead ? null : readCasJson(address)
  );
  const checksum = entries => createHash('sha256').update(JSON.stringify(entries)).digest('hex');
  const prior = record?.entries && record.digest === checksum(record.entries) ? record.entries : {};
  const entries = {};
  let changed = false;
  return {
    get(file, bytes, hash, scan) {
      const key = scan ? `scan:${hash}` : hash;
      if (prior[key] === undefined) {
        changed = true;
        entries[key] = scan
          ? ts.preProcessFile(bytes.toString('utf8'), true, true).importedFiles.map(item => item.fileName)
          : importsOf(file, bytes);
      } else entries[key] = prior[key];
      return entries[key];
    },
    save() {
      if (changed) writeCasJson({ ...address, value: { entries, digest: checksum(entries) } });
    },
  };
}

/** @param {string} root @param {string} pkg @param {ReadonlySet<string>} ignoredDirNames
 * @param {ReturnType<typeof testImportCache> | null} cache @param {string[]} closure */
export function indexTestInputs(root, pkg, ignoredDirNames, cache, closure) {
  const prefix = `packages/${pkg}/`;
  const shared = createHash('sha256');
  const sources = createHash('sha256');
  const fixtures = createHash('sha256');
  const modules = new Map();
  const unit = cache && PACKAGE_TIERS[pkg] !== 'integration';
  for (const rel of collectFilesSorted(path.join(root, prefix), { ignoredDirNames })) {
    const file = prefix + rel;
    const test = rel.startsWith('test/');
    if (test && TEST_SUFFIXES.some(suffix => rel.endsWith(suffix))) continue;
    if (unit && /^(?:src|test)\/.*\.tsx?$/.test(rel) && !rel.endsWith('.d.ts')) {
      const bytes = readFileSync(path.join(root, file));
      const hash = createHash('sha256').update(file).update('\0').update(bytes).digest('hex');
      modules.set(file, { bytes, hash });
      (test ? fixtures : sources).update(hash);
    } else {
      hashFileInto(test ? fixtures : shared, file, path.join(root, file));
    }
  }
  const common = shared.digest('hex');
  const full = sources.update(common).digest('hex');
  const parsed = new Map();

  function edges(file, bytes, hash, scan = false) {
    const imports = cache.get(file, bytes, hash, scan);
    if (!imports) return null;
    const deps = [];
    for (const specifier of imports) {
      if (scan && !specifier.startsWith('.')) continue;
      if (LEAF_IMPORTS.has(specifier)) continue;
      // vitest-native stubs CSS imports. Styles themselves stay in the shared key.
      if (/^\.{1,2}\/[\w./-]+\.css$/.test(specifier) && file.startsWith(`${prefix}src/`)) continue;
      const workspace = /^@helmx\/(protocol(?:\/browser)?|test-kit(?:\/dom)?|ui|plugin-client(?:\/pure)?)$/.exec(specifier);
      if (workspace) {
        const dep = workspace[1].split('/')[0];
        if (dep !== pkg && closure.includes(dep)) continue;
      }
      if (!/^\.{1,2}\/[\w./-]+\.(?:js|tsx?)$/.test(specifier)) return null;
      const target = path.posix.join(path.posix.dirname(file), specifier);
      // vitest-native resolves .js to .ts then .tsx. Ambiguous pairs and missing
      // targets stay coarse, including cross-package paths and test entry imports.
      const candidates = target.endsWith('.js') ? [target.slice(0, -2) + 'ts', target.slice(0, -2) + 'tsx'] : [target];
      const found = candidates.filter(candidate => modules.has(candidate));
      if (found.length !== 1) return null;
      deps.push(found[0]);
    }
    return deps;
  }

  function reachableHash(direct) {
    const seen = new Set(direct);
    const hashes = [];
    for (const dep of seen) {
      const mod = modules.get(dep);
      if (dep.startsWith(`${prefix}src/`)) hashes.push(mod.hash);
      if (!parsed.has(dep)) parsed.set(dep, edges(dep, mod.bytes, mod.hash));
      const next = parsed.get(dep);
      if (!next) return full;
      for (const child of next) seen.add(child);
    }
    return hashes.length ? createHash('sha256').update(hashes.sort().join('')).digest('hex') : full;
  }

  function testSources(file, bytes, hash) {
    if (!unit || path.posix.dirname(file) !== `${prefix}test` || /\.integration\.test\./.test(file)) return full;
    // Many large DOM tests share an opaque harness. A cheap scan may reject a narrow
    // key early, but only the complete syntax tree can authorize one.
    if (bytes.length > 4096) {
      const hints = edges(file, bytes, hash, true);
      if (hints?.length && reachableHash(hints) === full) return full;
    }
    const direct = edges(file, bytes, hash);
    return direct ? reachableHash(direct) : full;
  }

  // vitest-dom-setup imports this module before every DOM test, including other packages.
  const clock = 'packages/web/src/lib/server-clock.ts';
  const domSetup = modules.has(clock) ? reachableHash([clock]) : 'missing';
  return { common, full, fixtures: fixtures.digest('hex'), testSources, domSetup };
}
