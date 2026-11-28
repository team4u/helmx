#!/usr/bin/env node
/**
 * pnpm check:hygiene — static test hygiene checks (TypeScript Compiler API, zero new deps).
 *
 * Rules are documented in the scripts/lib/test-hygiene.mjs header comment:
 *   timeout-missing / subtest-timeout-missing / skip-without-reason / suite-timeout-env /
 *   unsafe-dom-assert / hook-timeout-missing / cross-package-test-helper（AGENTS §5）。
 *   hover-media-gate（scripts/lib/css-hygiene.mjs，AGENTS §5：:hover 规则必须门禁进 @media (hover: hover) 或显式 (hover: none)；逗号 OR 列表与 not 分支不算门禁）。
 *   no-native-select / no-search-input / no-ui-emoji / no-raw-control-class（scripts/lib/ui-hygiene.mjs，.helmx/skills/helmx-ui/SKILL.md：业务 TSX 禁原生 <select>、禁 <input type="search">、禁 UI Emoji、禁原生标签绕过 SDK 直写 .btn/.input 类名）。
 * All rules run uniformly in both whole-repo mode and --changed/--files mode.
 * `cross-package-test-helper` uses a whole-repo per-file ratchet (`scripts/lib/hygiene-baseline.json`):
 * any file exceeding its baseline count (default 0) fails; shrinking below baseline prints a ratchet
 * hint in whole-repo mode. Every other rule has zero baseline exemption and fails unconditionally.
 *
 * Static per-file AST and CSS results are cached on disk (`node_modules/.cache/helmx-test-hygiene-cache.json`)
 * keyed by `(mtimeMs, size)` and invalidated automatically whenever the schema version, the
 * hygiene rule scripts, or `scripts/lib/hygiene-baseline.json` change. Warm whole-repo runs avoid
 * loading TypeScript completely.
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
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectChangedFiles, GitChangeError } from './lib/git-changes.mjs';
import { collectSourceCssFiles, findUngatedHoverRules } from './lib/css-hygiene.mjs';
import { analyzeUiSource, collectSourceUiFiles } from './lib/ui-hygiene.mjs';
import {
  analyzeTestSource,
  applyCrossHelperBaseline,
  collectAllTestFiles,
  isTestFilePath,
  parseTestSourceFile,
  resolveInRepoRelativePath,
  toPosixPath,
} from './lib/test-hygiene.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HYGIENE_CACHE_SCHEMA_VERSION = 3;
const HYGIENE_CACHE_PATH = path.join(repoRoot, 'node_modules', '.cache', 'helmx-test-hygiene-cache.json');
const HYGIENE_BASELINE_REL = 'scripts/lib/hygiene-baseline.json';
const HYGIENE_BASELINE_PATH = path.join(repoRoot, HYGIENE_BASELINE_REL);
const RULE_SOURCE_FILES = [
  'scripts/check-test-hygiene.mjs',
  'scripts/lib/test-hygiene.mjs',
  'scripts/lib/css-hygiene.mjs',
  'scripts/lib/ui-hygiene.mjs',
  HYGIENE_BASELINE_REL,
];

function tryRealpathNative(filePath) {
  try {
    return realpathSync.native(filePath);
  } catch {
    return filePath;
  }
}

function statFingerprint(absPath) {
  try {
    const st = statSync(absPath);
    if (!st.isFile()) return null;
    return { mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return null;
  }
}

function computeRuleFingerprints() {
  /** @type {Record<string, { mtimeMs: number, size: number }>} */
  const out = {};
  for (const rel of RULE_SOURCE_FILES) {
    const fp = statFingerprint(path.join(repoRoot, rel));
    if (!fp) return null;
    out[rel] = fp;
  }
  return out;
}

function ruleFingerprintsMatch(expected, actual) {
  if (!expected || !actual || typeof actual !== 'object') return false;
  for (const rel of RULE_SOURCE_FILES) {
    const a = expected[rel];
    const b = actual[rel];
    if (!a || !b || a.mtimeMs !== b.mtimeMs || a.size !== b.size) return false;
  }
  return true;
}

/** @returns {Record<string, number>} */
function loadCrossHelperBaseline() {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(HYGIENE_BASELINE_PATH, 'utf8'));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[check-hygiene] Failed to read ${HYGIENE_BASELINE_REL}: ${msg}`);
    process.exit(2);
  }
  const section = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed['cross-package-test-helper'] : null;
  if (!section || typeof section !== 'object' || Array.isArray(section)) {
    console.error(`[check-hygiene] Invalid ${HYGIENE_BASELINE_REL}: expected top-level "cross-package-test-helper" object`);
    process.exit(2);
  }
  /** @type {Record<string, number>} */
  const map = {};
  for (const [key, value] of Object.entries(section)) {
    if (typeof key !== 'string' || key.length === 0 || key.includes('\\') || typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
      console.error(`[check-hygiene] Invalid baseline entry in ${HYGIENE_BASELINE_REL}: ${JSON.stringify(key)} -> ${JSON.stringify(value)}`);
      process.exit(2);
    }
    map[key] = value;
  }
  return map;
}

function loadHygieneCache(ruleFingerprints) {
  const empty = {
    schemaVersion: HYGIENE_CACHE_SCHEMA_VERSION,
    ruleFingerprints,
    testEntries: {},
    cssEntries: {},
    uiEntries: {},
  };
  if (!ruleFingerprints || !existsSync(HYGIENE_CACHE_PATH)) return empty;
  try {
    const parsed = JSON.parse(readFileSync(HYGIENE_CACHE_PATH, 'utf8'));
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.schemaVersion !== HYGIENE_CACHE_SCHEMA_VERSION ||
      !ruleFingerprintsMatch(ruleFingerprints, parsed.ruleFingerprints) ||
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
      ruleFingerprints,
      testEntries: parsed.testEntries,
      cssEntries: parsed.cssEntries,
      uiEntries: parsed.uiEntries,
    };
  } catch {
    return empty;
  }
}

function saveHygieneCache(cache) {
  if (!cache.ruleFingerprints) return;
  try {
    mkdirSync(path.dirname(HYGIENE_CACHE_PATH), { recursive: true });
    const tmp = `${HYGIENE_CACHE_PATH}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    writeFileSync(tmp, JSON.stringify(cache), 'utf8');
    renameSync(tmp, HYGIENE_CACHE_PATH);
  } catch {
    // Cache persistence is best-effort and must never fail the hygiene check.
  }
}

function isValidTestCacheEntry(entry, fp) {
  if (!entry || typeof entry !== 'object' || !fp) return false;
  if (entry.mtimeMs !== fp.mtimeMs || entry.size !== fp.size) return false;
  if (!Array.isArray(entry.violations) || !entry.stats || typeof entry.stats !== 'object') return false;
  return (
    typeof entry.stats.testCalls === 'number' &&
    typeof entry.stats.skipCalls === 'number' &&
    typeof entry.stats.todoCalls === 'number' &&
    typeof entry.stats.subtestCalls === 'number' &&
    typeof entry.stats.hookCalls === 'number' &&
    typeof entry.stats.helperImports === 'number'
  );
}

function isValidCssCacheEntry(entry, fp) {
  return Boolean(
    entry &&
      typeof entry === 'object' &&
      fp &&
      entry.mtimeMs === fp.mtimeMs &&
      entry.size === fp.size &&
      Array.isArray(entry.violations),
  );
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

const crossHelperBaseline = loadCrossHelperBaseline();

// Lazy-load TypeScript only on cache miss so warm runs skip loading tsc completely.
const requireFromRoot = createRequire(path.join(repoRoot, 'package.json'));
let cachedTs = null;
const getTs = () => {
  if (!cachedTs) cachedTs = requireFromRoot('typescript');
  return cachedTs;
};

const ruleFingerprints = computeRuleFingerprints();
const cache = loadHygieneCache(ruleFingerprints);
let cacheDirty = false;

/** @type {Array<{ file: string, line: number, rule: string, message: string }>} */
const allViolations = [];
const totals = { testCalls: 0, skipCalls: 0, todoCalls: 0, subtestCalls: 0, hookCalls: 0, helperImports: 0 };
/** @type {string[]} */
const ratchetHints = [];

for (const rel of files) {
  const abs = path.isAbsolute(rel) ? rel : path.join(repoRoot, rel);
  const cacheKey = toPosixPath(rel);
  const canCache = isCacheableRepoFile(rel);
  const fp = canCache ? statFingerprint(abs) : null;
  const cachedEntry = canCache ? cache.testEntries[cacheKey] : null;
  const staticHit = Boolean(canCache && isValidTestCacheEntry(cachedEntry, fp));

  let report;
  if (staticHit) {
    report = { violations: cachedEntry.violations, stats: cachedEntry.stats };
  } else {
    let source;
    try {
      source = readFileSync(abs, 'utf8');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[check-hygiene] cannot read ${rel}: ${msg}`);
      process.exit(2);
    }
    const ts = getTs();
    const sourceFile = parseTestSourceFile(ts, rel, source);
    report = analyzeTestSource(ts, rel, source, sourceFile);
    if (canCache && fp) {
      cache.testEntries[cacheKey] = {
        mtimeMs: fp.mtimeMs,
        size: fp.size,
        violations: report.violations,
        stats: report.stats,
      };
      cacheDirty = true;
    }
  }

  const ratcheted = applyCrossHelperBaseline(cacheKey, report.violations, crossHelperBaseline);
  if (isWholeRepoMode && ratcheted.tighterBy > 0) {
    ratchetHints.push(
      `${cacheKey} has ${ratcheted.crossHelperCount} cross-package test helper import(s) (baseline allows ${ratcheted.allowed}); tighten ${HYGIENE_BASELINE_REL}`,
    );
  }
  allViolations.push(...ratcheted.violations);
  totals.testCalls += report.stats.testCalls;
  totals.skipCalls += report.stats.skipCalls;
  totals.todoCalls += report.stats.todoCalls;
  totals.subtestCalls += report.stats.subtestCalls;
  totals.hookCalls += report.stats.hookCalls;
  totals.helperImports += report.stats.helperImports;
}

// CSS :hover 门禁与模式无关：源码样式表体量很小，--changed/--files 模式下同样全量扫描。
const cssFiles = collectSourceCssFiles(repoRoot);
let ungatedHoverRules = 0;
for (const rel of cssFiles) {
  const abs = path.join(repoRoot, rel);
  const cacheKey = toPosixPath(rel);
  const fp = statFingerprint(abs);
  const cachedCss = cache.cssEntries[cacheKey];
  let cssViolations;
  if (isValidCssCacheEntry(cachedCss, fp)) {
    cssViolations = cachedCss.violations;
  } else {
    let source;
    try {
      source = readFileSync(abs, 'utf8');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[check-hygiene] cannot read ${rel}: ${msg}`);
      process.exit(2);
    }
    cssViolations = findUngatedHoverRules(source);
    if (fp) {
      cache.cssEntries[cacheKey] = {
        mtimeMs: fp.mtimeMs,
        size: fp.size,
        violations: cssViolations,
      };
      cacheDirty = true;
    }
  }
  for (const violation of cssViolations) {
    ungatedHoverRules += 1;
    allViolations.push({
      file: rel,
      line: violation.line,
      rule: 'hover-media-gate',
      message: `":hover" rule must sit inside @media (hover: hover) (touch screens keep :hover stuck after a tap) or an explicit @media (hover: none) override: ${violation.selector}`,
    });
  }
}

// 业务 UI TSX 卫生门禁与模式无关：与 CSS 门禁一致，--changed/--files 模式下同样全量扫描并走磁盘缓存。
const uiFiles = collectSourceUiFiles(repoRoot);
let uiViolationCount = 0;
for (const rel of uiFiles) {
  const abs = path.join(repoRoot, rel);
  const cacheKey = toPosixPath(rel);
  const fp = statFingerprint(abs);
  const cachedUi = cache.uiEntries[cacheKey];
  let uiViolations;
  if (isValidCssCacheEntry(cachedUi, fp)) {
    uiViolations = cachedUi.violations;
  } else {
    let source;
    try {
      source = readFileSync(abs, 'utf8');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[check-hygiene] cannot read ${rel}: ${msg}`);
      process.exit(2);
    }
    const ts = getTs();
    uiViolations = analyzeUiSource(ts, rel, source).violations;
    if (fp) {
      cache.uiEntries[cacheKey] = {
        mtimeMs: fp.mtimeMs,
        size: fp.size,
        violations: uiViolations,
      };
      cacheDirty = true;
    }
  }
  for (const violation of uiViolations) {
    uiViolationCount += 1;
    allViolations.push(violation);
  }
}

if (isWholeRepoMode) {
  const activeTests = new Set(files.map(toPosixPath));
  for (const [baselineRel, allowed] of Object.entries(crossHelperBaseline)) {
    if (allowed > 0 && !activeTests.has(baselineRel)) {
      ratchetHints.push(`${baselineRel} no longer exists (baseline allows ${allowed}); remove it from ${HYGIENE_BASELINE_REL}`);
    }
  }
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

for (const hint of ratchetHints) {
  console.error(`[check-hygiene] ratchet: ${hint}`);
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
    ` t.test subtests: ${totals.subtestCalls}; hooks: ${totals.hookCalls}; cross-package test helper imports: ${totals.helperImports};` +
    ` css files: ${cssFiles.length}, css hover rules ungated: ${ungatedHoverRules};` +
    ` ui files: ${uiFiles.length}, ui violations: ${uiViolationCount}`,
);
if (allViolations.length > 0) {
  console.error(`[check-hygiene] ${allViolations.length} violation(s) (${ruleSummary}), exiting 1`);
  process.exit(1);
}
console.error('[check-hygiene] clean, exiting 0');
process.exit(0);
