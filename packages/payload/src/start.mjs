#!/usr/bin/env node
/**
 * Zero-dependency Hub payload launcher (`node start.mjs <check|start>`).
 * Exit codes: 0 ok, 1 usage/corrupt layout, 3 missing runtime deps or failed capability probe.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';

const payloadRoot = path.dirname(fileURLToPath(import.meta.url));
const EXIT_ERROR = 1;
const EXIT_DEPS_MISSING = 3;
const INSTALL_HINT = '[payload] this directory does not bundle node_modules; run `npm install --omit=dev --ignore-scripts` in the payload root and retry.';
const ENTRY_DEFAULTS = [
  ['hub', 'node_modules/@helmx/hub/dist/main.js'],
  ['hubHttp', 'node_modules/@helmx/hub-http/dist/index.js'],
  ['kernel', 'node_modules/@helmx/kernel/dist/index.js'],
  ['platform', 'node_modules/@helmx/platform/dist/index.js'],
  ['plugins', 'node_modules/@helmx/plugins/dist/index.js'],
  ['pluginBuild', 'node_modules/@helmx/plugin-build/dist/index.js'],
  ['envFabric', 'node_modules/@helmx/envfabric/dist/index.js'],
  ['envIo', 'node_modules/@helmx/env-io/dist/index.js'],
  ['protocol', 'node_modules/@helmx/protocol/dist/index.js'],
  ['cli', 'cli/dist/index.js'],
];

const errMsg = (err) => (err instanceof Error ? err.message : String(err));

function assertEntryPath(key, rel) {
  if (typeof rel !== 'string' || rel.length === 0) return [`- ${key}: path must be a non-empty string`];
  const problems = [];
  if (path.isAbsolute(rel) || rel.includes('\\')) problems.push(`- ${key} (${rel}): must be a relative POSIX path`);
  const segments = rel.split('/');
  if (segments.includes('..') || segments.includes('')) problems.push(`- ${key} (${rel}): '..' and empty segments are forbidden`);
  if (!path.resolve(payloadRoot, rel).startsWith(`${payloadRoot}${path.sep}`)) problems.push(`- ${key} (${rel}): resolves outside payload root`);
  return problems;
}

function loadManifest() {
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(path.join(payloadRoot, 'manifest.json'), 'utf-8'));
  } catch (err) {
    console.error(`[payload] manifest.json missing or invalid: ${errMsg(err)}`);
    process.exit(EXIT_ERROR);
  }
  if (manifest.formatVersion !== 1) {
    console.error(`[payload] unsupported manifest.formatVersion: ${String(manifest.formatVersion)} (expected 1)`);
    process.exit(EXIT_ERROR);
  }
  const entries = manifest.entries ?? {};
  const checksums = manifest.entryChecksums ?? {};
  const entryKeys = Object.keys(entries).sort();
  const checksumKeys = Object.keys(checksums).sort();
  if (entryKeys.length === 0 || JSON.stringify(entryKeys) !== JSON.stringify(checksumKeys)) {
    console.error(`[payload] manifest.entries and entryChecksums keys mismatch or are empty: ${entryKeys} vs ${checksumKeys}`);
    process.exit(EXIT_ERROR);
  }
  const pathProblems = Object.entries(entries).flatMap(([k, rel]) => assertEntryPath(k, rel));
  if (pathProblems.length > 0) {
    console.error(`[payload] manifest.entries path check failed:\n${pathProblems.join('\n')}`);
    process.exit(EXIT_ERROR);
  }
  return { manifest, entries, checksums };
}

function assertRuntimeInstalled(entries) {
  const missing = Object.entries(entries).filter(([, rel]) => rel.split('/').includes('node_modules') && !existsSync(path.resolve(payloadRoot, rel)));
  if (missing.length === 0) return;
  console.error(`[payload] runtime packages not installed yet (${missing.length} manifest entries missing under node_modules/, first: ${missing[0][1]})`);
  console.error(INSTALL_HINT);
  process.exit(EXIT_DEPS_MISSING);
}

function checkLayout(entries, checksums, version) {
  const problems = [];
  for (const [key, rel] of Object.entries(entries)) {
    try {
      const actual = createHash('sha256').update(readFileSync(path.resolve(payloadRoot, rel))).digest('hex');
      if (actual !== checksums[key]) problems.push(`- ${key} (${rel}): checksum mismatch (expected ${checksums[key]}, actual ${actual})`);
    } catch {
      problems.push(`- ${key} (${rel}): file missing or unreadable`);
    }
  }
  if (problems.length > 0) {
    console.error(`[payload] layout validation failed:\n${problems.join('\n')}`);
    process.exit(EXIT_ERROR);
  }
  console.log(`[payload] layout validated: ${Object.keys(entries).length} entry checksums match (version ${String(version)})`);
}

function canResolveFrom(req, entry, name) {
  for (const spec of [name, `${name}/package.json`]) {
    try { req.resolve(spec); return true; } catch { /* try next */ }
  }
  // ESM-only packages (e.g. @earendil-works/*) fail CJS require.resolve; walk parent node_modules.
  for (let cur = path.dirname(entry); ; ) {
    if (existsSync(path.join(cur, 'node_modules', name, 'package.json'))) return true;
    const parent = path.dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
}

function resolveProdDeps(entries) {
  let deps = {};
  try {
    deps = JSON.parse(readFileSync(path.join(payloadRoot, 'package.json'), 'utf-8')).dependencies ?? {};
  } catch (err) {
    console.error(`[payload] root package.json missing or invalid: ${errMsg(err)}`);
    process.exit(EXIT_ERROR);
  }
  const bases = ENTRY_DEFAULTS.map(([name, fallback]) => {
    const entry = path.resolve(payloadRoot, entries[name] ?? fallback);
    return [name, entry, createRequire(entry)];
  });
  const names = Object.keys(deps).sort();
  const missing = [];
  for (const name of names) {
    for (const [base, entry, req] of bases) {
      if (!canResolveFrom(req, entry, name)) missing.push(`${name} (from ${base} entry)`);
    }
  }
  return { total: names.length, missing };
}

async function probeRuntimeCapabilities(entries) {
  const failures = [];
  try {
    await import('node:sqlite');
  } catch (err) {
    failures.push(`node:sqlite unavailable (Node version too old or built without sqlite): ${errMsg(err)}`);
  }
  try {
    const esbuild = createRequire(path.resolve(payloadRoot, entries.hub ?? 'hub/dist/main.js'))('esbuild');
    const out = await esbuild.transform('const answer = 42\n', { loader: 'js' });
    if (typeof out?.code !== 'string' || !out.code.includes('answer')) throw new Error('unexpected transform output');
  } catch (err) {
    failures.push(`esbuild check failed (platform native binary missing or unusable): ${errMsg(err)}`);
  }
  return failures;
}

async function runPreflight(logSuccess) {
  const { manifest, entries, checksums } = loadManifest();
  assertRuntimeInstalled(entries);
  checkLayout(entries, checksums, manifest.version);
  const result = resolveProdDeps(entries);
  if (result.missing.length > 0) {
    console.error(`[payload] missing runtime dependencies (${result.missing.length}): ${result.missing.join(', ')}`);
    console.error(INSTALL_HINT);
    process.exit(EXIT_DEPS_MISSING);
  }
  if (logSuccess) console.log(`[payload] all production dependencies resolved (${result.total}/${result.total} across ${ENTRY_DEFAULTS.length} entry points)`);
  const failures = await probeRuntimeCapabilities(entries);
  if (failures.length > 0) {
    console.error(`[payload] runtime capability check failed:\n${failures.map((f) => `- ${f}`).join('\n')}`);
    process.exit(EXIT_DEPS_MISSING);
  }
  if (logSuccess) console.log('[payload] runtime capability check passed (node:sqlite + esbuild transform)');
  return entries;
}

const command = process.argv[2];
if (command === 'check') {
  await runPreflight(true);
  process.exit(0);
} else if (command === 'start') {
  const entries = await runPreflight(false);
  const childEnv = { ...process.env };
  childEnv.HELMX_CLI_ENTRY ??= path.resolve(payloadRoot, entries.cli);
  if (childEnv.HELMX_WEB_DIST_DIR === undefined && existsSync(path.join(payloadRoot, 'web/dist'))) {
    childEnv.HELMX_WEB_DIST_DIR = path.resolve(payloadRoot, 'web/dist');
  }
  if (childEnv.HELMX_HUB_CHANGELOG === undefined && existsSync(path.join(payloadRoot, 'CHANGELOG.md'))) {
    childEnv.HELMX_HUB_CHANGELOG = path.resolve(payloadRoot, 'CHANGELOG.md');
  }
  const child = spawn(process.execPath, [path.resolve(payloadRoot, entries.hub)], { stdio: 'inherit', env: childEnv });
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
  child.on('exit', (code, signal) => process.exit(code ?? (signal ? 128 : EXIT_ERROR)));
} else {
  console.error('Usage: node start.mjs <check|start>');
  process.exit(EXIT_ERROR);
}
