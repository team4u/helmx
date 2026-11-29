#!/usr/bin/env node
/**
 * Chunk planner for `.github/workflows/windows-triage.yml` (workflow_dispatch only).
 *
 * Why it exists: the CI job `windows-latest (integration)` runs every integration file under a
 * single 600s suite budget (`scripts/test-suites.mjs`), so a few hung files get the whole run
 * killed (exit 124) before most files execute — leaving no complete Windows failure list. The
 * triage workflow instead runs each chunk on its own windows-latest runner with the full suite
 * budget, so every file gets its own verdict.
 *
 * Enumeration mirrors `testFilesOf` in `scripts/test-suites.mjs` exactly (same `SUITES` table, same
 * top-level `*.test.ts(x)` scan of `packages/<pkg>/test/` or of a path entry's own directory, same
 * sort), so a whole-suite plan covers precisely the files `pnpm test:<suite>:run` would run. Keep the
 * two in sync whenever the tier layout changes.
 *
 * Output: a single stdout line
 *   chunks={"include":[{"name":"unit","files":"__unit__"},{"name":"int-01","files":"a b c"},...]}
 * meant for `>> "$GITHUB_OUTPUT"`; `files` is space-separated repo-relative paths and `__unit__`
 * stands for the whole unit tier. The human-readable plan goes to stderr. Invalid input exits 2.
 *
 * Usage: node scripts/triage-plan.mjs [--suite unit|integration] [--chunk-size <n>] [--include-unit]
 *          [--files "<comma/whitespace separated paths>"] [files...]
 *   - explicit files (positional or --files; blank means the whole suite) must exist inside the repo
 *     and end in `.test.ts` / `.test.tsx`; they are deduplicated and sorted.
 */
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SUITES, TEST_SUFFIXES } from './lib/test-tiers.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packagesDir = path.join(repoRoot, 'packages');
const UNIT_CHUNK_NAME = 'unit';
const UNIT_CHUNK_FILES = '__unit__';
const DEFAULT_SUITE = 'integration';
const DEFAULT_CHUNK_SIZE = 15;
// GitHub Actions rejects a matrix with more than 256 jobs (256 for include-only matrices).
const MAX_MATRIX_JOBS = 256;

const USAGE =
  'usage: node scripts/triage-plan.mjs [--suite unit|integration] [--chunk-size <n>] [--include-unit] [--files "<paths>"] [files...]';

/** @param {string} message */
const log = (message) => console.error(`[triage-plan] ${message}`);

/**
 * A package entry ('kernel') lists that package's top-level test/ files; a path entry
 * ('cli/test/launcher', packages/-relative) lists the subdirectory it names. Mirrors testFilesOf
 * in scripts/test-suites.mjs; returns repo-root-relative paths in the same order.
 * @param {string} entry
 * @returns {string[]}
 */
function testFilesOf(entry) {
  const relDir = entry.includes('/') ? entry : path.join(entry, 'test');
  let entries;
  try {
    entries = readdirSync(path.join(packagesDir, relDir), { withFileTypes: true });
  } catch (err) {
    throw new Error(`cannot read packages/${relDir}: ${err.message}`);
  }
  return entries
    .filter((e) => e.isFile() && TEST_SUFFIXES.some((s) => e.name.endsWith(s)))
    .map((e) => path.join('packages', relDir, e.name))
    .sort();
}

/**
 * @param {string[]} argv
 * @returns {{ suite: string, chunkSize: number, includeUnit: boolean, explicitFiles: string[] }}
 */
function parseArgs(argv) {
  /** @type {{ suite: string, chunkSize: number, includeUnit: boolean, explicitFiles: string[] }} */
  const opts = { suite: DEFAULT_SUITE, chunkSize: DEFAULT_CHUNK_SIZE, includeUnit: false, explicitFiles: [] };
  const splitList = (value) => value.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--suite') opts.suite = String(argv[++i] ?? '');
    else if (arg.startsWith('--suite=')) opts.suite = arg.slice('--suite='.length);
    else if (arg === '--chunk-size') opts.chunkSize = Number(argv[++i]);
    else if (arg.startsWith('--chunk-size=')) opts.chunkSize = Number(arg.slice('--chunk-size='.length));
    else if (arg === '--include-unit') opts.includeUnit = true;
    else if (arg === '--files') opts.explicitFiles.push(...splitList(String(argv[++i] ?? '')));
    else if (arg.startsWith('--files=')) opts.explicitFiles.push(...splitList(arg.slice('--files='.length)));
    else if (arg.startsWith('--')) throw new Error(`unknown option: ${arg}\n${USAGE}`);
    else opts.explicitFiles.push(...splitList(arg));
  }
  return opts;
}

/**
 * Validate explicit files: must live inside the repo, exist as regular files and be test files.
 * Returns deduplicated, sorted, POSIX-separated repo-relative paths.
 * @param {string[]} rawFiles
 * @returns {string[]}
 */
function resolveExplicitFiles(rawFiles) {
  const files = new Set();
  for (const rawFile of rawFiles) {
    const abs = path.resolve(repoRoot, rawFile.replace(/\\/g, '/'));
    const rel = path.relative(repoRoot, abs).split(path.sep).join('/');
    if (rel === '' || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) {
      throw new Error(`file path must live inside repository: ${rawFile}`);
    }
    const stat = statSync(abs, { throwIfNoEntry: false });
    if (!stat?.isFile()) throw new Error(`file does not exist: ${rel}`);
    if (!TEST_SUFFIXES.some((s) => rel.endsWith(s))) {
      throw new Error(`not a test file (*${TEST_SUFFIXES.join(' / *')}): ${rel}`);
    }
    files.add(rel);
  }
  return [...files].sort();
}

function main() {
  const { suite, chunkSize, includeUnit, explicitFiles } = parseArgs(process.argv.slice(2));
  if (!(suite in SUITES)) throw new Error(`--suite must be one of ${Object.keys(SUITES).join(', ')}: ${suite}`);
  if (!Number.isInteger(chunkSize) || chunkSize <= 0) {
    throw new Error(`--chunk-size must be a positive integer: ${chunkSize}`);
  }

  const files =
    explicitFiles.length > 0 ? resolveExplicitFiles(explicitFiles) : SUITES[suite].flatMap(testFilesOf);
  if (files.length === 0) {
    throw new Error(`suite ${suite} enumerated 0 test files; refusing to plan (directory layout change suspected)`);
  }

  /** @type {{ name: string, files: string }[]} */
  const include = [];
  if (includeUnit) include.push({ name: UNIT_CHUNK_NAME, files: UNIT_CHUNK_FILES });
  const chunks = [];
  for (let i = 0; i < files.length; i += chunkSize) chunks.push(files.slice(i, i + chunkSize));
  const width = Math.max(2, String(chunks.length).length);
  chunks.forEach((chunkFiles, index) => {
    include.push({ name: `int-${String(index + 1).padStart(width, '0')}`, files: chunkFiles.join(' ') });
  });
  if (include.length > MAX_MATRIX_JOBS) {
    throw new Error(
      `plan has ${include.length} matrix jobs, above the GitHub Actions limit of ${MAX_MATRIX_JOBS}; raise --chunk-size`,
    );
  }

  process.stdout.write(`chunks=${JSON.stringify({ include })}\n`);

  const source = explicitFiles.length > 0 ? `${files.length} explicit file(s)` : `suite ${suite}`;
  log(`${source} -> ${chunks.length} chunk(s) of <= ${chunkSize} file(s)${includeUnit ? ` + ${UNIT_CHUNK_NAME} chunk (${UNIT_CHUNK_FILES})` : ''}`);
  log(
    include
      .map((item) => `${item.name}=${item.files === UNIT_CHUNK_FILES ? 'unit-tier' : item.files.split(' ').length}`)
      .join(' '),
  );
}

try {
  main();
} catch (err) {
  log(err instanceof Error ? err.message : String(err));
  process.exit(2);
}
