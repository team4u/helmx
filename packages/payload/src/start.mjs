#!/usr/bin/env node
/**
 * Zero-dependency Hub payload launcher (`node start.mjs <check|check-data|start>`).
 * Exit codes: 0 ok, 1 usage/corrupt layout, 3 missing runtime deps or failed capability probe.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';

const payloadRoot = path.dirname(fileURLToPath(import.meta.url));
const EXIT_ERROR = 1;
const EXIT_DEPS_MISSING = 3;
const INSTALL_HINT = '[payload] this directory does not bundle node_modules; run `npm install --omit=dev --ignore-scripts` in the payload root and retry.';
const ENTRY_DEFAULTS = [
  ['hub', 'node_modules/@helmx/hub/dist/main.js'],
  ...Object.entries({
    hubHttp: 'hub-http', kernel: 'kernel', platform: 'platform', plugins: 'plugins',
    pluginBuild: 'plugin-build', envFabric: 'envfabric', envIo: 'env-io', protocol: 'protocol',
  }).map(([key, dir]) => [key, `node_modules/@helmx/${dir}/dist/index.js`]),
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

function fail(message, code = EXIT_ERROR, hint) {
  console.error(`[payload] ${message}`);
  if (hint) console.error(hint);
  process.exit(code);
}

function readMetadata(file, label) {
  try {
    return JSON.parse(readFileSync(path.join(payloadRoot, file), 'utf-8'));
  } catch (err) {
    fail(`${label} missing or invalid: ${errMsg(err)}`);
  }
}

function loadManifest() {
  const manifest = readMetadata('manifest.json', 'manifest.json');
  if (manifest.formatVersion !== 1) fail(`unsupported manifest.formatVersion: ${String(manifest.formatVersion)} (expected 1)`);
  const entries = manifest.entries ?? {};
  const checksums = manifest.entryChecksums ?? {};
  const entryKeys = Object.keys(entries).sort();
  const checksumKeys = Object.keys(checksums).sort();
  if (entryKeys.length === 0 || JSON.stringify(entryKeys) !== JSON.stringify(checksumKeys)) {
    fail(`manifest.entries and entryChecksums keys mismatch or are empty: ${entryKeys} vs ${checksumKeys}`);
  }
  const pathProblems = Object.entries(entries).flatMap(([k, rel]) => assertEntryPath(k, rel));
  if (pathProblems.length) fail(`manifest.entries path check failed:\n${pathProblems.join('\n')}`);
  return manifest;
}

function checkLayout({ entries, entryChecksums, version }) {
  const files = Object.entries(entries);
  const missing = files.filter(([, rel]) => rel.split('/').includes('node_modules') && !existsSync(path.resolve(payloadRoot, rel)));
  if (missing.length) {
    fail(`runtime packages not installed yet (${missing.length} manifest entries missing under node_modules/, first: ${missing[0][1]})`, EXIT_DEPS_MISSING, INSTALL_HINT);
  }
  const problems = [];
  for (const [key, rel] of files) {
    try {
      const actual = createHash('sha256').update(readFileSync(path.resolve(payloadRoot, rel))).digest('hex');
      if (actual !== entryChecksums[key]) problems.push(`- ${key} (${rel}): checksum mismatch (expected ${entryChecksums[key]}, actual ${actual})`);
    } catch {
      problems.push(`- ${key} (${rel}): file missing or unreadable`);
    }
  }
  if (problems.length) fail(`layout validation failed:\n${problems.join('\n')}`);
  console.log(`[payload] layout validated: ${files.length} entry checksums match (version ${String(version)})`);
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
  const deps = readMetadata('package.json', 'root package.json').dependencies ?? {};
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

async function runPreflight(check) {
  const manifest = loadManifest();
  checkLayout(manifest);
  const { entries } = manifest;
  const { total, missing } = resolveProdDeps(entries);
  if (missing.length) {
    fail(`missing runtime dependencies (${missing.length}): ${missing.join(', ')}`, EXIT_DEPS_MISSING, INSTALL_HINT);
  }
  if (check) console.log(`[payload] all production dependencies resolved (${total}/${total} across ${ENTRY_DEFAULTS.length} entry points)`);
  const failures = await probeRuntimeCapabilities(entries);
  if (failures.length) fail(`runtime capability check failed:\n${failures.map(f => `- ${f}`).join('\n')}`, EXIT_DEPS_MISSING);
  if (check) console.log('[payload] runtime capability check passed (node:sqlite + esbuild transform)');
  const { STABLE_ACTIONS } = await import('@helmx/plugins/contracts');
  if (!isDeepStrictEqual(manifest.stableActions, STABLE_ACTIONS)) fail('Stable action contract snapshot mismatch');
  const { assertHubCandidate } = await import('@helmx/env-io');
  await assertHubCandidate(fileURLToPath(import.meta.url), manifest.version);
  return manifest;
}

const command = process.argv[2];
if (command !== 'check' && command !== 'check-data' && command !== 'start') {
  console.error('Usage: node start.mjs <check|check-data|start>');
  process.exit(EXIT_ERROR);
}
const { entries, version, dataFormats: formats } = await runPreflight(command === 'check');
if (command === 'check') process.exit(0);
if (command === 'check-data') {
  const dataDir = process.env.HELMX_DATA_DIR;
  if (!dataDir) fail('check-data requires HELMX_DATA_DIR');
  const { inspectHubData } = await import(pathToFileURL(path.resolve(payloadRoot, entries.hubDataCheck)).href);
  const generation = await inspectHubData(dataDir, formats);
  console.log(JSON.stringify({ version, dataDir, generation, formats }));
  process.exit(0);
}

const childEnv = { ...process.env };
childEnv.HELMX_CLI_ENTRY ??= path.resolve(payloadRoot, entries.cli);
for (const [key, rel] of [['HELMX_WEB_DIST_DIR', 'web/dist'], ['HELMX_HUB_CHANGELOG', 'CHANGELOG.md']]) {
  const file = path.join(payloadRoot, rel);
  if (childEnv[key] === undefined && existsSync(file)) childEnv[key] = file;
}
const child = spawn(process.execPath, [path.resolve(payloadRoot, entries.hub)], { stdio: 'inherit', env: childEnv });
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 128 : EXIT_ERROR)));
