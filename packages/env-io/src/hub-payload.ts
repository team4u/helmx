/**
 * Hub payload staging (`./hub-payload` subpath, isolated so `tar` stays out of `dist-node`):
 * safe npm-pack unpacking, program/data isolation, release staging + self-check, and `update-ready.json`.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import * as tar from 'tar';
import { atomicWriteJson } from './atomic-write.js';
import { isPathInside, nativeRealpathSync, normalizeContainmentPath, resolveInsideRelease } from './path-containment.js';
import {
  assertStrictSemver,
  downloadVerifiedTarball,
  fetchLatestVersion,
  readStateJson,
  runControlledProcess,
  runNpm,
  stageRelease as engineStageRelease,
  type StageExtractor,
  type StagedRelease,
} from './update/index.js';
import { tailOutputLines } from './update/npm-runner.js';

export { resolveInsideRelease };

const ALLOWED_ENTRY_TYPES = new Set(['File', 'Directory']);
const CHECK_OUTPUT_LIMIT = 400_000;
const DIAG_LINES = 40;
export const NPM_INSTALL_TIMEOUT_MS = 300_000;
export const PAYLOAD_CHECK_TIMEOUT_MS = 120_000;
const NODE_ENGINES_PATTERN = /^>=\s*(\d+)\.(\d+)\.(\d+)$/;
const MAX_ISOLATION_SYMLINK_HOPS = 40;

const msgOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function tarPathViolation(name: string): string | null {
  if (name.includes('\\')) return `entry "${name}" contains a backslash`;
  if (name !== 'package/' && !name.startsWith('package/')) return `entry "${name}" is outside the package/ root`;
  const segments = name.split('/');
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (seg === '' && i === segments.length - 1) continue;
    if (seg === '' || seg === '.' || seg === '..') return `entry "${name}" contains a forbidden path segment`;
  }
  return null;
}

function tarEntryViolation(name: string, type: string): string | null {
  if (!ALLOWED_ENTRY_TYPES.has(type)) return `entry "${name}" has type ${type}; only regular files and directories are allowed`;
  return tarPathViolation(name);
}

async function assertTreeIsPlainFiles(dir: string): Promise<void> {
  for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await assertTreeIsPlainFiles(full);
    else if (!entry.isFile()) throw new Error(`unpacked tree contains a non-regular member: ${full}`);
  }
}

/** Unpack an npm-pack tarball into `destDir` stripping `package/`, enforcing strict path/type checks. */
export async function unpackPayloadTarball(tarballPath: string, destDir: string): Promise<void> {
  const warnings: string[] = [];
  const members: { name: string; rawName: string | undefined; type: string }[] = [];
  try {
    await tar.list({
      file: tarballPath,
      onentry: (e) => { members.push({ name: e.path, rawName: e.header.path, type: e.type }); },
      onwarn: (code, message) => { warnings.push(`${code}: ${message}`); },
    });
  } catch (error) {
    throw new Error(`payload tarball is unreadable (${tarballPath}): ${msgOf(error)}`);
  }
  if (warnings.length > 0) {
    throw new Error(`payload tarball raised parser warnings and is refused: ${warnings[0]}${warnings.length > 1 ? ` (+${warnings.length - 1} more)` : ''}`);
  }
  if (members.length === 0) throw new Error('payload tarball contains no entries');
  if (!members.some((m) => m.type === 'File')) throw new Error('payload tarball contains no regular files');
  let sawPackageJson = false;
  for (const m of members) {
    const violation = (m.rawName !== undefined ? tarEntryViolation(m.rawName, m.type) : null) ?? tarEntryViolation(m.name, m.type);
    if (violation !== null) throw new Error(`payload tarball security check failed: ${violation}`);
    if (m.name === 'package/package.json') sawPackageJson = true;
  }
  if (!sawPackageJson) throw new Error('payload tarball has no package/package.json member');

  const extractWarnings: string[] = [];
  try {
    await tar.extract({
      file: tarballPath, cwd: destDir, strip: 1,
      filter: (name) => tarPathViolation(name) === null,
      onwarn: (code, message) => { extractWarnings.push(`${code}: ${message}`); },
    });
  } catch (error) {
    throw new Error(`payload tarball failed to extract into ${destDir}: ${msgOf(error)}`);
  }
  if (extractWarnings.length > 0) throw new Error(`payload extraction raised parser warnings and is refused: ${extractWarnings[0]}`);
  await assertTreeIsPlainFiles(destDir);
}

export function resolveRegistryUrlForEnv(env: NodeJS.ProcessEnv, explicit?: string): string {
  const value = explicit ?? env.HELMX_NPM_REGISTRY ?? 'https://registry.npmjs.org';
  if (!/^https?:\/\//.test(value)) throw new Error(`invalid npm registry URL: "${value}" (expected http(s)://…)`);
  return value.replace(/\/+$/, '');
}

function resolveCanonicalIsolationPathSync(targetPath: string): string {
  let cur = path.resolve(targetPath);
  let trailing: string[] = [];
  let hops = 0;
  for (;;) {
    try {
      const real = nativeRealpathSync(cur);
      return trailing.length > 0 ? path.join(real, ...trailing) : real;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ELOOP') throw new Error(`cannot resolve path "${targetPath}" for install isolation check: symlink loop detected`);
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
      let linkTarget: string | undefined;
      try {
        if (fs.lstatSync(cur).isSymbolicLink()) linkTarget = fs.readlinkSync(cur);
      } catch (lstatError) {
        const lc = (lstatError as NodeJS.ErrnoException).code;
        if (lc !== 'ENOENT' && lc !== 'ENOTDIR') throw lstatError;
      }
      if (linkTarget !== undefined) {
        if (++hops > MAX_ISOLATION_SYMLINK_HOPS) {
          throw new Error(`cannot resolve path "${targetPath}" for install isolation check: too many symlink levels`);
        }
        const resolvedTarget = path.resolve(path.dirname(cur), linkTarget);
        cur = trailing.length > 0 ? path.join(resolvedTarget, ...trailing) : resolvedTarget;
        trailing = [];
        continue;
      }
      const parent = path.dirname(cur);
      if (parent === cur) return trailing.length > 0 ? path.join(cur, ...trailing) : cur;
      trailing.unshift(path.basename(cur));
      cur = parent;
    }
  }
}

export function assertInstallIsolation(installRoot: string, dataDir: string | undefined, env: NodeJS.ProcessEnv): void {
  const data = path.resolve(dataDir ?? (env.HELMX_DATA_DIR || path.join(os.homedir(), '.helmx')));
  const program = path.resolve(installRoot);
  const dataLex = normalizeContainmentPath(data);
  const programLex = normalizeContainmentPath(program);
  const dataReal = normalizeContainmentPath(resolveCanonicalIsolationPathSync(data));
  const programReal = normalizeContainmentPath(resolveCanonicalIsolationPathSync(program));
  if (
    isPathInside(dataLex, programLex) || isPathInside(programLex, dataLex) ||
    isPathInside(dataReal, programReal) || isPathInside(programReal, dataReal)
  ) {
    throw new Error(
      `install root (${program}) and Hub data directory (${data}) must not overlap: program releases/state and user data are strictly separate trees (check HELMX_HUB_INSTALL_ROOT vs HELMX_DATA_DIR/--data-dir)`,
    );
  }
}

export interface StageHubOptions {
  env?: NodeJS.ProcessEnv;
  core?: HubUpdateCore;
  root: string;
  version: string;
  pkgName: string;
  dataDir: string;
  registryUrl?: string;
  tarballPath?: string;
  force?: boolean;
  fetchFn?: typeof fetch;
  npmInstallTimeoutMs?: number;
  payloadCheckTimeoutMs?: number;
  nodeVersion?: string;
}

export interface StagedHubRelease {
  version: string;
  releaseDir: string;
  entryPath: string;
  reusedCached: boolean;
}

async function runPayloadSelfCheck(entry: string, timeoutMs: number): Promise<void> {
  let result;
  try {
    result = await runControlledProcess(process.execPath, [entry, 'check'], {
      cwd: path.dirname(entry), timeoutMs, maxOutputChars: CHECK_OUTPUT_LIMIT,
    });
  } catch (error) {
    throw new Error(`payload self-check failed to run (${entry}): ${msgOf(error)}`);
  }
  if (result.timedOut) {
    throw new Error(`payload self-check failed to run (${entry}): payload self-check timed out (${timeoutMs}ms) and was terminated`);
  }
  if (result.code !== 0) {
    throw new Error(`payload self-check failed with exit code ${result.code}; last ${DIAG_LINES} lines:\n${tailOutputLines(`${result.stdout}\n${result.stderr}`, DIAG_LINES)}`);
  }
}

function assertNodeEngines(nodeEngines: unknown, manifestPath: string, nodeVersion: string): void {
  if (typeof nodeEngines !== 'string') throw new Error(`manifest.json nodeEngines must be a string (${manifestPath}): got ${JSON.stringify(nodeEngines)}`);
  const match = NODE_ENGINES_PATTERN.exec(nodeEngines.trim());
  if (match === null) throw new Error(`manifest.json nodeEngines is not a supported ">=x.y.z" floor (${manifestPath}): "${nodeEngines}"`);
  const floor = [Number(match[1]), Number(match[2]), Number(match[3])] as const;
  const curMatch = /^(\d+)\.(\d+)\.(\d+)/.exec(nodeVersion);
  if (curMatch === null) throw new Error(`cannot parse the running Node version: "${nodeVersion}"`);
  const current = [Number(curMatch[1]), Number(curMatch[2]), Number(curMatch[3])] as const;
  for (let i = 0; i < 3; i += 1) {
    if (current[i]! < floor[i]!) {
      throw new Error(`payload requires Node >= ${floor.join('.')} but this launcher runs Node ${nodeVersion}; update the launcher's Node runtime before installing this release`);
    }
    if (current[i]! > floor[i]!) break;
  }
}

async function readCheckedJson(file: string, label: string, pkgName: string, version: string): Promise<Record<string, unknown>> {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(await fsp.readFile(file, 'utf8')) as Record<string, unknown>;
  } catch (error) {
    throw new Error(`unpacked payload ${label} unreadable (${file}): ${msgOf(error)}`);
  }
  if (parsed.name !== pkgName || parsed.version !== version) {
    throw new Error(`unpacked payload ${label === 'package.json' ? 'package' : 'manifest'} mismatch: expected ${pkgName}@${version}, got ${String(parsed.name)}@${String(parsed.version)} (${file})`);
  }
  return parsed;
}

async function verifyPayloadLayout(releaseRoot: string, pkgName: string, version: string, nodeVersion: string): Promise<string> {
  await readCheckedJson(path.join(releaseRoot, 'package.json'), 'package.json', pkgName, version);
  const entry = path.join(releaseRoot, 'start.mjs');
  const manifest = path.join(releaseRoot, 'manifest.json');
  for (const [label, file] of [['start.mjs entry', entry], ['manifest.json contract', manifest]] as const) {
    try { await fsp.access(file); } catch { throw new Error(`unpacked payload is missing its ${label}: ${file}`); }
  }
  const manifestJson = await readCheckedJson(manifest, 'manifest.json', pkgName, version);
  assertNodeEngines(manifestJson.nodeEngines, manifest, nodeVersion);
  return 'start.mjs';
}

export async function stageHubRelease(options: StageHubOptions): Promise<StagedHubRelease> {
  const { version, pkgName } = options;
  const core = options.core ?? defaultHubUpdateCore();
  assertStrictSemver(version);
  assertInstallIsolation(options.root, options.dataDir, options.env ?? process.env);
  const registryUrl = resolveRegistryUrlForEnv(options.env ?? process.env, options.registryUrl);
  const npmInstallTimeoutMs = options.npmInstallTimeoutMs ?? NPM_INSTALL_TIMEOUT_MS;
  const payloadCheckTimeoutMs = options.payloadCheckTimeoutMs ?? PAYLOAD_CHECK_TIMEOUT_MS;
  const nodeVersion = options.nodeVersion ?? process.versions.node;

  const extractor = async (stagingDir: string): Promise<Record<string, string>> => {
    const dest = path.join(stagingDir, '.downloads', 'payload.tgz');
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    if (options.tarballPath !== undefined) {
      const resolved = path.resolve(options.tarballPath);
      try {
        if (!(await fsp.stat(resolved)).isFile()) throw new Error('not a regular file');
        await fsp.copyFile(resolved, dest);
      } catch (error) {
        throw new Error(`invalid --tarball path ${resolved}: ${msgOf(error)}`);
      }
    } else {
      await core.downloadVerifiedTarball(registryUrl, pkgName, version, dest, options.fetchFn);
    }
    await unpackPayloadTarball(dest, stagingDir);
    await fsp.rm(path.join(stagingDir, '.downloads'), { recursive: true, force: true });
    await core.runNpm(['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--registry', registryUrl], stagingDir, npmInstallTimeoutMs);
    const entryRelative = await verifyPayloadLayout(stagingDir, pkgName, version, nodeVersion);
    await runPayloadSelfCheck(resolveInsideRelease(stagingDir, entryRelative, 'payload entry path'), payloadCheckTimeoutMs);
    return { entryPath: entryRelative };
  };

  const staged = await core.stageRelease(options.root, version, extractor, { ...(options.force ? { force: true } : {}) });
  const entryPath = staged.entries['entryPath'];
  if (entryPath === undefined) {
    throw new Error(`staged release has no "entryPath" entry (got: ${Object.keys(staged.entries).join(', ') || 'none'})`);
  }
  if (staged.reused) {
    const verifiedEntry = await verifyPayloadLayout(staged.releaseDir, pkgName, version, nodeVersion);
    const resolvedEntry = resolveInsideRelease(staged.releaseDir, entryPath, 'payload entry path');
    if (resolvedEntry !== path.join(staged.releaseDir, verifiedEntry)) {
      throw new Error(`cached candidate shape drifted: marker entry is "${entryPath}" but the payload layout verifies as "${verifiedEntry}" (${staged.releaseDir})`);
    }
    await runPayloadSelfCheck(resolvedEntry, payloadCheckTimeoutMs);
  }
  return { version: staged.version, releaseDir: staged.releaseDir, entryPath, reusedCached: staged.reused };
}

export interface HubUpdateCore {
  fetchLatestVersion(pkgName: string, options?: { registryUrl?: string; fetchFn?: typeof fetch; tag?: string }): Promise<string>;
  downloadVerifiedTarball(registryUrl: string, pkgName: string, version: string, destPath: string, fetchImpl?: typeof fetch): Promise<void>;
  runNpm(args: readonly string[], cwd: string, timeoutMs: number): Promise<void>;
  stageRelease(root: string, version: string, extractor: (stagingDir: string) => Promise<Record<string, string>>, options?: { force?: boolean }): Promise<StagedRelease>;
}

export function defaultHubUpdateCore(): HubUpdateCore {
  return {
    fetchLatestVersion: (pkgName, options) =>
      fetchLatestVersion(resolveRegistryUrlForEnv(process.env, options?.registryUrl), pkgName, options?.fetchFn ?? fetch, options?.tag ?? 'latest'),
    downloadVerifiedTarball: (registryUrl, pkgName, version, destPath, fetchImpl) =>
      downloadVerifiedTarball(registryUrl, pkgName, version, destPath, fetchImpl ?? fetch),
    runNpm: (args, cwd, timeoutMs) => runNpm([...args], cwd, timeoutMs),
    stageRelease: (root, version, extractor, options) =>
      engineStageRelease(root, version, undefined, { stageExtractor: extractor as StageExtractor, ...(options?.force ? { force: true } : {}) }),
  };
}

export interface UpdateReadyRecord {
  version: string;
  entryPath: string;
  releaseDir: string;
  tag: string;
  stagedAt: string;
}

function validateUpdateReady(raw: unknown): UpdateReadyRecord {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('expected JSON object');
  const rec = raw as Record<string, unknown>;
  const str = (key: string): string => {
    const v = rec[key];
    if (typeof v !== 'string' || v === '') throw new Error(`expected field "${key}" to be a non-empty string`);
    return v;
  };
  const record: UpdateReadyRecord = { version: str('version'), entryPath: str('entryPath'), releaseDir: str('releaseDir'), tag: str('tag'), stagedAt: str('stagedAt') };
  assertStrictSemver(record.version);
  return record;
}

export const updateReadyPath = (root: string): string => path.join(root, 'update-ready.json');
export const readUpdateReady = (root: string): Promise<UpdateReadyRecord | null> =>
  readStateJson(updateReadyPath(root), validateUpdateReady, 'update-ready.json');

export async function writeUpdateReady(root: string, record: UpdateReadyRecord): Promise<void> {
  validateUpdateReady(record);
  await atomicWriteJson(updateReadyPath(root), record, { mode: 0o600 });
}

export async function clearUpdateReady(root: string): Promise<boolean> {
  try { await fsp.rm(updateReadyPath(root), { force: true }); return true; } catch { return false; }
}
