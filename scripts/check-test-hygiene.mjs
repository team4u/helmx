#!/usr/bin/env node
/**
 * pnpm check:hygiene — static test hygiene checks (TypeScript Compiler API, zero new deps).
 *
 * Rules are documented in the scripts/lib/test-hygiene.mjs header comment:
 *   no-node-test-import / skip-without-reason / suite-timeout-env /
 *   unsafe-dom-assert / cross-package-test-helper（AGENTS §5）。
 *   hover-media-gate / focus-ring-erasure / ellipsis-vertical-clip（packages/plugin-build/src/plugin-ui-hygiene.ts，AGENTS §5 & docs/conventions/web-frontend.md：:hover 规则必须门禁进 @media (hover: hover) 或显式 (hover: none)；:focus-visible 禁同时擦除 outline 与 box-shadow 且无显式焦点框或同表委托环；单行 text-overflow: ellipsis 必须用 overflow-x: clip + min-width: 0 且禁紧缩行高 < 1.35）。
 *   no-native-select / no-search-input / no-ui-emoji / no-raw-control-class / no-positive-tabindex / no-nested-interactive / no-unconditional-keydown-stop / no-raw-global-keydown-in-plugin（packages/plugin-build/src/plugin-ui-hygiene.ts，.helmx/skills/helmx-ui/SKILL.md：业务 TSX 禁原生 <select>、禁 <input type="search">、禁 UI Emoji、禁原生标签绕过 SDK 直写 .btn/.input 类名、禁正数 tabIndex、禁静态嵌套交互元素、禁 onKeyDown 无条件 stopPropagation、插件客户端禁裸 window/document keydown/keyup 监听）。
 * All rules run uniformly in both whole-repo mode and --changed/--files mode with zero
 * baseline exemptions and fail unconditionally.
 *
 * Static per-file AST and CSS results are cached on disk (`node_modules/.cache/helmx-test-hygiene-cache.json`)
 * keyed by content SHA-256 and invalidated automatically whenever the schema version or the
 * hygiene rule scripts change. Warm whole-repo runs avoid
 * loading TypeScript, @babel/parser, and PostCSS completely.
 *
 * Usage (pnpm needs the -- separator; this script accepts and skips a leading literal --
 * that pnpm passes through verbatim):
 *   pnpm check:hygiene                       # every *.test.ts / *.test.tsx under all packages' test dirs
 *   pnpm check:hygiene -- --changed          # only test files inside the change set (baseline rules as check-changed)
 *   pnpm check:hygiene -- --changed --base main
 *   pnpm check:hygiene -- --files <path...>  # explicit file list (must live inside this repo; outside paths rejected)
 *
 * Exit codes: 0 clean; 1 violations found; 2 usage/baseline error. No HELMX_* env vars are
 * injected.
 */
import { hash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectChangedFiles, GitChangeError } from './lib/git-changes.mjs';
import { resolveSharedCasRoot, restoreFileFromCas, saveFileToCas } from './lib/shared-cas.mjs';
import { acquireFlight } from './lib/singleflight.mjs';
import { scanPluginCssUiHygiene, scanPluginTsxUiHygiene } from '../packages/plugin-build/src/plugin-ui-hygiene.ts';
import {
  analyzeTestSource,
  collectAllTestFiles,
  collectSourceCssFiles,
  collectSourceUiFiles,
  isTestFilePath,
  parseTestSourceFile,
  resolveInRepoRelativePath,
  toPosixPath,
} from './lib/test-hygiene.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HYGIENE_CACHE_SCHEMA_VERSION = 8;
const HYGIENE_CACHE_PATH = path.join(repoRoot, 'node_modules', '.cache', 'helmx-test-hygiene-cache.json');
const RULE_SOURCE_FILES = [
  'pnpm-lock.yaml',
  'scripts/check-test-hygiene.mjs',
  'scripts/lib/test-hygiene.mjs',
  'packages/plugin-build/src/plugin-ui-hygiene.ts',
];

function tryRealpathNative(filePath) {
  try {
    return realpathSync.native(filePath);
  } catch {
    return filePath;
  }
}

function readSource(rel) {
  try {
    return readFileSync(path.resolve(repoRoot, rel));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[check-hygiene] cannot read ${rel}: ${msg}`);
    process.exit(2);
  }
}

function loadHygieneCache(rulesHash) {
  const empty = {
    schemaVersion: HYGIENE_CACHE_SCHEMA_VERSION,
    rulesHash,
    testEntries: {},
    cssEntries: {},
    uiEntries: {},
  };
  if (!existsSync(HYGIENE_CACHE_PATH)) return empty;
  try {
    const parsed = JSON.parse(readFileSync(HYGIENE_CACHE_PATH, 'utf8'));
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.schemaVersion !== HYGIENE_CACHE_SCHEMA_VERSION ||
      parsed.rulesHash !== rulesHash ||
      !parsed.testEntries ||
      typeof parsed.testEntries !== 'object' ||
      Array.isArray(parsed.testEntries) ||
      !parsed.cssEntries ||
      typeof parsed.cssEntries !== 'object' ||
      Array.isArray(parsed.cssEntries) ||
      !parsed.uiEntries ||
      typeof parsed.uiEntries !== 'object' ||
      Array.isArray(parsed.uiEntries)
    ) {
      return empty;
    }
    return {
      schemaVersion: HYGIENE_CACHE_SCHEMA_VERSION,
      rulesHash,
      testEntries: parsed.testEntries,
      cssEntries: parsed.cssEntries,
      uiEntries: parsed.uiEntries,
    };
  } catch {
    return empty;
  }
}

function saveHygieneCache(cache) {
  try {
    mkdirSync(path.dirname(HYGIENE_CACHE_PATH), { recursive: true });
    const tmp = `${HYGIENE_CACHE_PATH}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    writeFileSync(tmp, JSON.stringify(cache), 'utf8');
    renameSync(tmp, HYGIENE_CACHE_PATH);
  } catch {
    // Cache persistence is best-effort and must never fail the hygiene check.
  }
}

function isValidTestCacheEntry(entry, digest) {
  if (entry?.digest !== digest) return false;
  if (!Array.isArray(entry.violations) || !entry.stats || typeof entry.stats !== 'object') return false;
  return (
    typeof entry.stats.testCalls === 'number' &&
    typeof entry.stats.skipCalls === 'number' &&
    typeof entry.stats.todoCalls === 'number' &&
    typeof entry.stats.helperImports === 'number'
  );
}

function cachedUiViolations(entries, rel, scan) {
  const source = readSource(rel);
  const digest = hash('sha256', source);
  const key = toPosixPath(rel);
  const entry = entries[key];
  if (entry?.digest === digest && Array.isArray(entry.violations)) return entry.violations;
  const violations = scan(rel, source.toString('utf8'));
  entries[key] = { digest, violations };
  cacheDirty = true;
  return violations;
}

function isCacheableRepoFile(rel) {
  const posix = toPosixPath(rel);
  return !path.isAbsolute(rel) && !posix.startsWith('node_modules/');
}

function usage() {
  console.error(`Usage: node scripts/check-test-hygiene.mjs [--changed [--base <ref>]] [--files <path...>]
  (default)      check every test file in the repo
  --changed      check only test files inside the change set (committed ∪ worktree ∪ untracked)
  --base <ref>   only with --changed; baseline semantics identical to check-changed
  --files p...   explicit file list to check (must live inside this repo, relative or absolute; outside paths rejected)
Note: when invoked through pnpm, arguments must be separated with -- (e.g. pnpm check:hygiene -- --files x.test.ts);
      a leading literal -- is ignored by this script; a direct node scripts/check-test-hygiene.mjs call needs no --.`);
}

const argv = process.argv.slice(2);
const opts = { changed: false, base: null, files: [] };
let filesRequested = false;
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  // The leading -- separator passed through by pnpm: only skipped in the first position;
  // a -- anywhere else is reported as an unknown argument.
  if (a === '--' && i === 0) continue;
  if (a === '--changed') opts.changed = true;
  else if (a === '--base' && argv[i + 1]) {
    opts.base = argv[i + 1];
    i += 1;
  } else if (a.startsWith('--base=')) opts.base = a.slice('--base='.length);
  else if (a === '--files') {
    filesRequested = true;
    for (let j = i + 1; j < argv.length && !argv[j].startsWith('--'); j += 1) {
      opts.files.push(argv[j]);
      i = j;
    }
  } else {
    console.error(`[check-hygiene] Unknown argument: ${a}`);
    usage();
    process.exit(2);
  }
}
if (filesRequested && opts.files.length === 0) {
  console.error('[check-hygiene] --files requires at least one in-repository test path (refusing to scan the whole repository)');
  usage();
  process.exit(2);
}
if (opts.base && !opts.changed) {
  console.error('[check-hygiene] --base may only be combined with --changed');
  usage();
  process.exit(2);
}

// Scope resolution: whole repo / change set / explicit file list (out-of-repo paths are
// rejected; never silently check some other repository).
let scopeLabel;
let files;
const isWholeRepoMode = opts.files.length === 0 && !opts.changed;
if (opts.files.length > 0) {
  const repoRootReal = tryRealpathNative(repoRoot);
  files = opts.files.map((f) => {
    const abs = path.resolve(process.cwd(), f);
    const rel =
      resolveInRepoRelativePath(repoRoot, abs, repoRoot) ??
      resolveInRepoRelativePath(repoRootReal, tryRealpathNative(abs), repoRootReal);
    if (rel === null) {
      console.error(
        `[check-hygiene] Rejected path outside repository: ${f} (only tests in this repository are inspected; resolved to ${abs})`,
      );
      process.exit(2);
    }
    return rel;
  });
  scopeLabel = `explicit ${files.length} file(s)`;
} else if (opts.changed) {
  let changes;
  try {
    changes = collectChangedFiles({ base: opts.base, cwd: repoRoot });
  } catch (err) {
    if (err instanceof GitChangeError) {
      console.error(`[check-hygiene] ${err.message}`);
      process.exit(2);
    }
    throw err;
  }
  files = changes.files
    .map((f) => toPosixPath(f.path))
    .filter((p) => isTestFilePath(p) && existsSync(path.join(repoRoot, p)));
  scopeLabel = `change set, ${files.length} test file(s) (baseline ${changes.baseline.ref})`;
} else {
  files = collectAllTestFiles(repoRoot);
  scopeLabel = `whole repo, ${files.length} test file(s)`;
}

console.error(`[check-hygiene] scope: ${scopeLabel}`);

// Lazy-load TypeScript only on cache miss so warm runs skip loading tsc completely.
const requireFromRoot = createRequire(path.join(repoRoot, 'package.json'));
let cachedTs = null;
const getTs = () => {
  if (!cachedTs) cachedTs = requireFromRoot('typescript');
  return cachedTs;
};

const rulesHash = RULE_SOURCE_FILES.map((rel) => hash('sha256', readSource(rel))).join('');
// Seed a cold checkout with per-file analysis. Every file still needs a matching
// path and digest under the same rules, even when the seed came from another branch.
const shared = {
  casRoot: isWholeRepoMode && !existsSync(HYGIENE_CACHE_PATH) && !['1', 'true'].includes(process.env.CI)
    ? resolveSharedCasRoot(repoRoot) : null,
  namespace: 'hygiene', key: hash('sha256', rulesHash),
};
let publish = false;
if (shared.casRoot) {
  const release = await acquireFlight({ casRoot: shared.casRoot, key: `hygiene:${shared.key}` });
  if (restoreFileFromCas({ ...shared, destFile: HYGIENE_CACHE_PATH })) release();
  else {
    publish = true;
    process.once('exit', release);
  }
}
const cache = loadHygieneCache(rulesHash);
let cacheDirty = false;

/** @type {Array<{ file: string, line: number, rule: string, message: string }>} */
const allViolations = [];
const totals = { testCalls: 0, skipCalls: 0, todoCalls: 0, helperImports: 0 };

for (const rel of files) {
  const source = readSource(rel);
  const cacheKey = toPosixPath(rel);
  const digest = isCacheableRepoFile(rel) ? hash('sha256', source) : null;
  let report = cache.testEntries[cacheKey];
  if (!digest || !isValidTestCacheEntry(report, digest)) {
    const ts = getTs();
    const text = source.toString('utf8');
    report = analyzeTestSource(ts, rel, text, parseTestSourceFile(ts, rel, text));
    if (digest) {
      cache.testEntries[cacheKey] = { digest, violations: report.violations, stats: report.stats };
      cacheDirty = true;
    }
  }

  allViolations.push(...report.violations);
  totals.testCalls += report.stats.testCalls;
  totals.skipCalls += report.stats.skipCalls;
  totals.todoCalls += report.stats.todoCalls;
  totals.helperImports += report.stats.helperImports;
}

// CSS 卫生门禁（:hover 门禁 + :focus-visible 焦点环擦除）与模式无关：源码样式表体量很小，--changed/--files 模式下同样全量扫描。
const cssFiles = collectSourceCssFiles(repoRoot);
let ungatedHoverRules = 0;
let focusRingErasureRules = 0;
for (const rel of cssFiles) {
  const cssViolations = cachedUiViolations(cache.cssEntries, rel, scanPluginCssUiHygiene);
  for (const violation of cssViolations) {
    if (violation.rule === 'hover-media-gate') ungatedHoverRules += 1;
    else if (violation.rule === 'focus-ring-erasure') focusRingErasureRules += 1;
    allViolations.push(violation);
  }
}

// 业务 UI TSX 卫生门禁与模式无关：与 CSS 门禁一致，--changed/--files 模式下同样全量扫描并走磁盘缓存。
const uiFiles = collectSourceUiFiles(repoRoot);
let uiViolationCount = 0;
for (const rel of uiFiles) {
  const uiViolations = cachedUiViolations(cache.uiEntries, rel, scanPluginTsxUiHygiene);
  for (const violation of uiViolations) {
    uiViolationCount += 1;
    allViolations.push(violation);
  }
}

if (isWholeRepoMode) {
  const activeTests = new Set(files.map(toPosixPath));
  for (const key of Object.keys(cache.testEntries)) {
    if (!activeTests.has(key)) {
      delete cache.testEntries[key];
      cacheDirty = true;
    }
  }
  const activeCss = new Set(cssFiles.map(toPosixPath));
  for (const key of Object.keys(cache.cssEntries)) {
    if (!activeCss.has(key)) {
      delete cache.cssEntries[key];
      cacheDirty = true;
    }
  }
  const activeUi = new Set(uiFiles.map(toPosixPath));
  for (const key of Object.keys(cache.uiEntries)) {
    if (!activeUi.has(key)) {
      delete cache.uiEntries[key];
      cacheDirty = true;
    }
  }
}

if (cacheDirty) {
  saveHygieneCache(cache);
}

allViolations.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
for (const v of allViolations) {
  console.error(`[check-hygiene] ${v.file}:${v.line} [${v.rule}] ${v.message}`);
}

/** @type {Record<string, number>} */
const byRule = {};
for (const v of allViolations) byRule[v.rule] = (byRule[v.rule] ?? 0) + 1;
const ruleSummary = Object.entries(byRule)
  .map(([r, n]) => `${r} ${n}`)
  .join(' / ');
console.error(
  `[check-hygiene] stats: test/it ${totals.testCalls} (skip ${totals.skipCalls}, todo ${totals.todoCalls});` +
    ` cross-package test helper imports: ${totals.helperImports};` +
    ` css files: ${cssFiles.length}, css hover rules ungated: ${ungatedHoverRules}, css focus ring erasures: ${focusRingErasureRules};` +
    ` ui files: ${uiFiles.length}, ui violations: ${uiViolationCount}`,
);
if (allViolations.length > 0) {
  console.error(`[check-hygiene] ${allViolations.length} violation(s) (${ruleSummary}), exiting 1`);
  process.exit(1);
}
if (publish) saveFileToCas({ ...shared, srcFile: HYGIENE_CACHE_PATH });
console.error('[check-hygiene] clean, exiting 0');
process.exit(0);
