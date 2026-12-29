/** Select local tests from the same committed, staged, unstaged and untracked inputs as check:changed. */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { preProcessFile } from 'typescript';
import { transformSync } from 'oxc-transform';
import { collectFilesSorted, isRealDirectory } from './fs-hash.mjs';
import { collectChangedFiles, GitChangeError } from './git-changes.mjs';
import { classifyChange, loadWorkspacePackages, reverseClosure } from './workspace-meta.mjs';
import { REPO_WIDE_GUARD_FILES } from './test-cas.mjs';

const moduleId = file => file.replace(/\.[jt]sx?$/, '');

function* modules(root, dir) {
  for (const rel of collectFilesSorted(path.join(root, dir), { extensions: ['.ts', '.tsx'] })) {
    const file = `${dir}/${rel}`;
    const source = readFileSync(path.join(root, file), 'utf8');
    // Static checks cover type-only edges. Use the test loader's transform for runtime dependencies.
    const result = transformSync(file, source, { sourceType: 'module', jsx: { runtime: 'automatic' } });
    if (result.errors.length) throw new SyntaxError(`${file}: ${result.errors[0].message}`);
    const imports = preProcessFile(result.code, true, true).importedFiles.map(({ fileName }) => fileName);
    yield { file, source, imports };
  }
}

// Plugins can share implementation modules across directories. Follow the actual file edges
// before looking for consumers that load clients or invoke actions by plugin name.
function affectedPlugins(root, changed) {
  const dir = 'packages/plugins/src';
  const consumers = new Map();
  for (const { file, imports } of modules(root, dir)) {
    const rel = path.posix.relative(dir, file);
    for (const fileName of imports) {
      if (!fileName.startsWith('.')) continue;
      const dep = moduleId(path.posix.join(path.posix.dirname(rel), fileName));
      if (!consumers.has(dep)) consumers.set(dep, new Set());
      consumers.get(dep).add(moduleId(rel));
    }
  }
  for (const file of changed) for (const importer of consumers.get(file) ?? []) changed.add(importer);
  return new Set([...changed].map(file => file.split('/')[0]).filter(name => name !== 'index'));
}

/** A test-only import affects that test and the tests sharing its fixture, not the whole package.
 * If no entry reaches an edited fixture (e.g. a spawned child), run the package. */
function consumerTests(root, pkg, helpers, dependencies, plugins) {
  const dir = `packages/${pkg}/test`;
  const consumers = new Map();
  const touched = new Set(helpers.map(moduleId));
  // Subprocess entry points are passed to Node as paths, not imported by the test.
  if (dependencies.has('cli')) {
    if (pkg === 'plugins') touched.add(`${dir}/helpers/workflow-recovery-harness`);
    if (pkg === 'hub') touched.add(`${dir}/cli-bin-shim.test`);
  }
  for (const { file, imports, source } of modules(root, dir)) {
    const id = moduleId(file);
    for (const fileName of imports) {
      if (!fileName.startsWith('.') && !fileName.startsWith('@helmx/')) continue;
      const dependency = fileName.startsWith('.') ? moduleId(path.posix.join(path.posix.dirname(file), fileName))
        : fileName.replace(/^@helmx\/([^/]+)/, 'packages/$1/src');
      if (dependency.startsWith(`${dir}/`)) {
        if (!consumers.has(dependency)) consumers.set(dependency, new Set());
        consumers.get(dependency).add(id);
      } else if (dependencies.has(dependency.split('/')[1])) touched.add(id);
    }
    if (plugins.size && imports.includes('@helmx/plugins')) touched.add(id);
    // Plugin clients are also loaded by directory or by a runtime identifier.
    for (const name of plugins) {
      if (source.includes(`builtin:${name}`) || source.includes(`plugins/src/${name}`) ||
          source.includes(`@helmx/plugins/${name}`) || source.includes(`../src/${name}`)) touched.add(id);
    }
  }
  for (const id of touched) {
    if (id.endsWith('.test')) continue;
    if (!consumers.has(id)) return null;
    for (const consumer of consumers.get(id)) touched.add(consumer);
  }
  return touched;
}

/** @param {string} repoRoot @param {string[]} files */
export function localTestFilter(repoRoot, files) {
  if (!files.length) return undefined;
  const packages = loadWorkspacePackages(repoRoot);
  const tests = new Set(REPO_WIDE_GUARD_FILES.map(moduleId));
  const sources = new Set();
  const pluginFiles = new Set();
  const helpers = new Map();
  let scripts = false;
  for (const file of files) {
    const { pkg, kind } = classifyChange(file);
    if (kind === 'test') tests.add(moduleId(file));
    else if (pkg && file.startsWith(`packages/${pkg}/test/helpers/`) && /\.tsx?$/.test(file)) {
      if (!helpers.has(pkg)) helpers.set(pkg, []);
      helpers.get(pkg).push(file);
    } else if (/^scripts\/(?:verify|lib\/(?:test-cas|test-dependencies|verify-scope))\.(?:mjs|d\.mts)$/.test(file)) {
      scripts = true;
    } else if (kind === 'source' && pkg && packages.some(p => p.dir === pkg) && !file.endsWith('/package.json')) {
      const name = /^packages\/plugins\/src\/([a-z0-9-]+)(?:\/|\.ts$)/.exec(file)?.[1];
      if (name && isRealDirectory(path.join(repoRoot, 'packages/plugins/src', name))) pluginFiles.add(moduleId(file.slice('packages/plugins/src/'.length)));
      else sources.add(pkg);
    } else if (!/^(?:docs\/|README|AGENTS\.md)/.test(file)) return undefined;
  }
  const runtime = reverseClosure([...sources], packages.map(p => ({ ...p, devDeps: [] })));
  const affected = reverseClosure([...sources], packages);
  const whole = new Set(runtime);
  const plugins = pluginFiles.size ? affectedPlugins(repoRoot, pluginFiles) : new Set();
  const pluginHosts = plugins.size ? ['plugins', 'web'] : [];
  if (plugins.size) {
    whole.add('hub');
    whole.add('payload');
  }
  for (const pkg of new Set([...affected, ...helpers.keys(), ...pluginHosts])) {
    if (whole.has(pkg)) continue;
    // Packaging and shared plugin inputs can reach tests without an import edge.
    if (affected.has(pkg) && (pkg === 'payload' || sources.has('test-kit') || runtime.has('plugins'))) {
      whole.add(pkg);
      continue;
    }
    const consumers = consumerTests(repoRoot, pkg, helpers.get(pkg) ?? [], affected.has(pkg) ? runtime : new Set(), plugins);
    if (!consumers?.size) whole.add(pkg);
    else for (const file of consumers) tests.add(file);
  }
  return file => tests.has(moduleId(file)) || whole.has(file.split('/')[1]) ||
    (scripts && file.startsWith('packages/cli/test/scripts/'));
}

/** @param {string} repoRoot */
export function resolveLocalTestFilter(repoRoot) {
  try {
    const { files } = collectChangedFiles({ cwd: repoRoot });
    return localTestFilter(repoRoot, files.map(f => f.path));
  } catch (error) {
    if (!(error instanceof GitChangeError)) throw error;
    console.error(`[verify] running all suites: ${error.message}`);
    return undefined;
  }
}
