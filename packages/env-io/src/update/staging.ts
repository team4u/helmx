/**
 * Immutable release staging under `releases/<version>/<uuid>/` with `.complete` cache revalidation.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { randomUUID } from 'node:crypto';
import { atomicWriteJson } from '../atomic-write.js';
import { isPathInside, resolveRelativeInside } from '../path-containment.js';
import { UpgradeRejectedError } from './errors.js';
import { runNpm } from './npm-runner.js';
import { downloadVerifiedTarball, resolveRegistryUrl } from './registry.js';
import { assertStrictSemver } from './semver.js';
import { readStateJson } from './state.js';

const NPM_INSTALL_TIMEOUT_MS = 300_000;

export interface NpmPackageSpec {
  name: string;
  requiredFiles?: string[];
  requiredBins?: string[];
}

export interface ReleaseLayout {
  packages: NpmPackageSpec[];
  resolveEntries(root: string): Promise<Record<string, string>> | Record<string, string>;
}

export interface StagedRelease {
  version: string;
  releaseDir: string;
  entries: Record<string, string>;
  reused: boolean;
}

export type StageExtractor = (stagingDir: string, targetVersion: string) => Promise<Record<string, string>>;

export interface StageReleaseOptions {
  registryUrl?: string;
  fetchFn?: typeof fetch;
  npmInstallArgs?: string[];
  force?: boolean;
  stageExtractor?: StageExtractor;
}

interface CompleteMarker {
  version: string;
  candidateDir: string;
  entries: Record<string, string>;
  completedAt: string;
  origin: 'npm' | 'extractor';
}

const fileExists = (p: string): Promise<boolean> => fs.access(p).then(() => true, () => false);

function validateCompleteMarker(raw: unknown): CompleteMarker {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('expected JSON object');
  const rec = raw as Record<string, unknown>;
  const str = (key: string): string => {
    const value = rec[key];
    if (typeof value !== 'string' || value === '') throw new Error(`field ${key} is missing or not a non-empty string`);
    return value;
  };
  if (rec['origin'] !== 'npm' && rec['origin'] !== 'extractor') throw new Error(`invalid field origin: ${JSON.stringify(rec['origin'])}`);
  const entriesRaw = rec['entries'];
  if (entriesRaw === null || typeof entriesRaw !== 'object' || Array.isArray(entriesRaw)) throw new Error('field entries is missing or not an object');
  const entries: Record<string, string> = {};
  for (const [k, v] of Object.entries(entriesRaw)) {
    if (typeof v !== 'string' || v === '') throw new Error(`field entries.${k} is missing or not a non-empty string`);
    entries[k] = v;
  }
  return { version: str('version'), candidateDir: str('candidateDir'), entries, completedAt: str('completedAt'), origin: rec['origin'] };
}

async function validateInstalledPackage(spec: NpmPackageSpec, stagingDir: string, version: string): Promise<void> {
  const pkgDir = path.join(stagingDir, 'node_modules', ...spec.name.split('/'));
  const pkgJsonPath = path.join(pkgDir, 'package.json');
  let pkgJson: Record<string, unknown>;
  try {
    pkgJson = JSON.parse(await fs.readFile(pkgJsonPath, 'utf8')) as Record<string, unknown>;
  } catch (error) {
    throw new Error(`installed package ${spec.name} package.json unreadable (${pkgJsonPath}): ${error instanceof Error ? error.message : String(error)}`);
  }
  if (pkgJson.name !== spec.name || pkgJson.version !== version) {
    throw new Error(`installed package name/version mismatch: expected ${spec.name}@${version}, got ${String(pkgJson.name)}@${String(pkgJson.version)} (${pkgJsonPath})`);
  }
  for (const requiredFile of spec.requiredFiles ?? []) {
    const file = path.join(pkgDir, requiredFile);
    if (!(await fileExists(file))) throw new Error(`installed artifact missing ${spec.name} required file ${requiredFile}: ${file}`);
  }
  const bin = pkgJson['bin'];
  for (const binName of spec.requiredBins ?? []) {
    const binTarget =
      typeof bin === 'string' && binName === spec.name.split('/').pop()
        ? bin
        : bin && typeof bin === 'object' && typeof (bin as Record<string, unknown>)[binName] === 'string'
          ? (bin as Record<string, string>)[binName]
          : undefined;
    if (binTarget === undefined) throw new Error(`${spec.name} package.json missing bin declaration for "${binName}" (${pkgJsonPath})`);
    const resolvedBin = path.resolve(pkgDir, binTarget);
    if (!(await fileExists(resolvedBin))) throw new Error(`${spec.name} bin target file missing: ${resolvedBin}`);
  }
}

async function resolveLayoutEntries(root: string, layout: ReleaseLayout): Promise<Record<string, string>> {
  const raw = await layout.resolveEntries(root);
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('release layout resolveEntries must return an object of relative entry paths');
  }
  const entries: Record<string, string> = {};
  for (const [k, rel] of Object.entries(raw)) entries[k] = resolveRelativeInside(root, rel, `resolveEntries entries.${k}`);
  if (Object.keys(entries).length === 0) throw new Error('release layout resolveEntries must return at least one entry path');
  return entries;
}

async function revalidateCachedRelease(
  stateDir: string,
  targetVersion: string,
  marker: CompleteMarker,
  layout: ReleaseLayout | undefined,
): Promise<StagedRelease> {
  const versionRoot = path.resolve(stateDir, 'releases', targetVersion);
  const recordedInside = (base: string, candidate: string, label: string): string => {
    const resolved = path.resolve(candidate);
    if (!isPathInside(base, resolved)) {
      throw new Error(`.complete cache ${label} lies outside immutable release dir: ${candidate} (expected under ${base})`);
    }
    return resolved;
  };
  const candidateDir = recordedInside(versionRoot, marker.candidateDir, 'candidateDir');
  const entries: Record<string, string> = {};
  for (const [key, value] of Object.entries(marker.entries)) {
    entries[key] = recordedInside(candidateDir, value, `entry ${key}`);
    if (!(await fileExists(entries[key]!))) {
      throw new Error(`.complete cache reuse failed: missing entry file entries.${key}: ${entries[key]}`);
    }
  }
  if (marker.origin !== 'npm' || layout === undefined) {
    return { version: targetVersion, releaseDir: candidateDir, entries, reused: true };
  }
  for (const spec of layout.packages) await validateInstalledPackage(spec, candidateDir, targetVersion);
  const resolved = await resolveLayoutEntries(candidateDir, layout);
  for (const key of Object.keys(resolved)) {
    if (entries[key] !== resolved[key]) {
      throw new Error(`.complete cache reuse failed: entries.${key} disagrees with layout resolution (marker ${entries[key]}, resolved ${resolved[key]})`);
    }
  }
  for (const key of Object.keys(entries)) {
    if (resolved[key] === undefined) throw new Error(`.complete cache reuse failed: entries.${key} missing from layout resolution`);
  }
  return { version: targetVersion, releaseDir: candidateDir, entries, reused: true };
}

/** Stage an immutable verified release under `<stateDir>/releases/<targetVersion>/<uuid>/`. */
export async function stageRelease(
  stateDir: string,
  targetVersion: string,
  layout?: ReleaseLayout,
  options?: StageReleaseOptions,
): Promise<StagedRelease> {
  assertStrictSemver(targetVersion, 'targetVersion');
  if (options?.stageExtractor === undefined && layout === undefined) {
    throw new UpgradeRejectedError('stageRelease rejected: neither a release layout (npm staging) nor a stageExtractor was provided');
  }
  const versionRoot = path.join(stateDir, 'releases', targetVersion);
  const completePath = path.join(versionRoot, '.complete');
  if (!options?.force) {
    const cached = await readStateJson(completePath, validateCompleteMarker, '.complete');
    if (cached && cached.version === targetVersion) return await revalidateCachedRelease(stateDir, targetVersion, cached, layout);
  }

  await fs.mkdir(versionRoot, { recursive: true });
  const stagingDir = path.join(versionRoot, `.staging-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}`);
  try {
    await fs.mkdir(stagingDir, { recursive: true });
    let relativeEntries: Record<string, string>;
    if (options?.stageExtractor) {
      const extracted = await options.stageExtractor(stagingDir, targetVersion);
      if (extracted === null || typeof extracted !== 'object' || Array.isArray(extracted)) {
        throw new Error('stageExtractor must return an object of relative entry paths');
      }
      relativeEntries = {};
      for (const [key, rel] of Object.entries(extracted)) {
        const abs = resolveRelativeInside(stagingDir, rel, `stageExtractor entries.${key}`);
        if (!(await fileExists(abs))) throw new Error(`stageExtractor entries.${key} target missing: ${abs}`);
        relativeEntries[key] = path.relative(stagingDir, abs);
      }
      if (Object.keys(relativeEntries).length === 0) throw new Error('stageExtractor must return at least one entry path');
    } else {
      const registryUrl = resolveRegistryUrl(options?.registryUrl);
      const downloads = path.join(stagingDir, '.downloads');
      await fs.mkdir(downloads, { recursive: true });
      const tarballPaths: string[] = [];
      for (const pkgSpec of layout!.packages) {
        const tarballPath = path.join(downloads, `${pkgSpec.name.replace('/', '+')}-${targetVersion}.tgz`);
        await downloadVerifiedTarball(registryUrl, pkgSpec.name, targetVersion, tarballPath, options?.fetchFn ?? fetch);
        tarballPaths.push(tarballPath);
      }
      await fs.writeFile(path.join(stagingDir, 'package.json'), JSON.stringify({ name: 'helmx-update-staging', private: true }, null, 2) + '\n', 'utf8');
      await runNpm(
        ['install', ...tarballPaths, '--omit=dev', '--no-audit', '--no-fund', ...(options?.npmInstallArgs ?? []), '--registry', registryUrl],
        stagingDir,
        NPM_INSTALL_TIMEOUT_MS,
      );
      for (const spec of layout!.packages) await validateInstalledPackage(spec, stagingDir, targetVersion);
      const absEntries = await resolveLayoutEntries(stagingDir, layout!);
      relativeEntries = {};
      for (const [key, abs] of Object.entries(absEntries)) {
        const rel = path.relative(stagingDir, abs);
        const verified = resolveRelativeInside(stagingDir, rel, `stageViaNpm entries.${key}`);
        if (!(await fileExists(verified))) throw new Error(`staged entries.${key} target missing after npm staging: ${verified}`);
        relativeEntries[key] = rel;
      }
    }

    const candidateDir = path.join(versionRoot, randomUUID());
    await fs.rename(stagingDir, candidateDir);
    const entries: Record<string, string> = {};
    for (const [key, rel] of Object.entries(relativeEntries)) entries[key] = path.join(candidateDir, rel);
    await atomicWriteJson(completePath, {
      version: targetVersion, candidateDir, entries, completedAt: new Date().toISOString(),
      origin: options?.stageExtractor ? 'extractor' : 'npm',
    } satisfies CompleteMarker, { mode: 0o600 });
    return { version: targetVersion, releaseDir: candidateDir, entries, reused: false };
  } catch (error) {
    try {
      await fs.rm(stagingDir, { recursive: true, force: true });
    } catch (rmError) {
      if (error instanceof Error) {
        error.message += `; staging cleanup failed (${rmError instanceof Error ? rmError.message : String(rmError)}), leftover directory requires manual removal: ${stagingDir}`;
      }
    }
    throw error;
  }
}
