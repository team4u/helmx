/**
 * Build-time helper for pnpm installed dependency closure (read-only).
 */
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';

export function resolveDepRealDir(fromPkgDir, name, optional) {
  try {
    for (let cur = realpathSync(fromPkgDir); ; ) {
      try {
        const direct = path.join(cur, 'node_modules', name);
        const st = lstatSync(direct);
        if (st.isSymbolicLink() || st.isDirectory()) {
          const realDir = realpathSync(direct);
          return { realDir, pkgJson: JSON.parse(readFileSync(path.join(realDir, 'package.json'), 'utf-8')) };
        }
      } catch { /* walk upward */ }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    throw new Error('not found');
  } catch {
    return optional ? null : { error: `dependency ${name} is not installed at ${fromPkgDir} (run pnpm install first)` };
  }
}

export function resolveInstalledExactVersion(repoRoot, pkgDir, name, description = 'dependency') {
  const resolved = resolveDepRealDir(pkgDir, name, false);
  if (resolved.error) {
    console.error(`[payload] ${description} ${name} not installed or unresolvable (${path.relative(repoRoot, pkgDir)}/node_modules/${name}): ${resolved.error}. Run pnpm install at the repository root first.`);
    process.exit(1);
  }
  const { version } = resolved.pkgJson;
  if (typeof version !== 'string' || version.length === 0) {
    console.error(`[payload] package.json of ${description} ${name} is missing a version`);
    process.exit(1);
  }
  return version;
}

export function prodDepEntries(pkgJson) {
  const meta = pkgJson.peerDependenciesMeta ?? {};
  return [
    ...Object.keys(pkgJson.dependencies ?? {}).map((name) => ({ name, optional: false })),
    ...Object.keys(pkgJson.optionalDependencies ?? {}).map((name) => ({ name, optional: true })),
    ...Object.keys(pkgJson.peerDependencies ?? {}).map((name) => ({ name, optional: meta[name]?.optional === true })),
  ];
}

const cmp = (a, b) => (a[0] - b[0]) || (a[1] - b[1]) || ((a[2] ?? 0) - (b[2] ?? 0));

export function looseSatisfies(version, range) {
  if (range === '*' || range === '' || range === 'latest') return true;
  const clean = (v) => v.replace(/^[=v\s]+/, '');
  if (range.includes(' ')) return range.split(/\s+/).every((part) => looseSatisfies(version, part));
  const v = clean(version).split('.').map(Number);
  const c = clean(range);
  const m = /^(\^|~|>=|<=)?(.*)$/.exec(c);
  if (!m) return false;
  const r = m[2].split('.').map((x) => Number.parseInt(x, 10));
  if (r.some(Number.isNaN) || v.some(Number.isNaN)) return clean(version) === c;
  const op = m[1] ?? '=';
  if (op === '=') return v.join('.') === r.join('.');
  if (op === '^') return v[0] === r[0] && cmp(v, r) >= 0;
  if (op === '~') return v[0] === r[0] && v[1] === r[1] && cmp(v, r) >= 0;
  return op === '>=' ? cmp(v, r) >= 0 : cmp(v, r) <= 0;
}

export function scanPeerOverrides(rootEntries) {
  const rootVersion = new Map(rootEntries.map((e) => [e.name, e.version]));
  const overrides = new Map();
  const visited = new Set();
  const queue = rootEntries.map((e) => resolveDepRealDir(e.fromPkgDir, e.name, false)).filter((r) => !r.error);
  while (queue.length > 0) {
    const { realDir, pkgJson } = queue.shift();
    if (visited.has(realDir)) continue;
    visited.add(realDir);
    for (const [peerName, spec] of Object.entries(pkgJson.peerDependencies ?? {})) {
      const root = rootVersion.get(peerName);
      if (root !== undefined && !looseSatisfies(root, spec)) overrides.set(peerName, root);
    }
    for (const { name, optional } of prodDepEntries(pkgJson)) {
      const resolved = resolveDepRealDir(realDir, name, optional);
      if (resolved && !resolved.error) queue.push(resolved);
    }
  }
  return overrides;
}
