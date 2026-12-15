/**
 * `helmx-node` self-upgrade policy over the shared update engine in `@helmx/env-io`.
 */
import rawFs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { isStrictSemver, type NodeInstallMode, type NodeUpgradeCheckResult, type NodeUpgradeResult } from '@helmx/protocol';
import {
  UpgradeCommitUnconfirmedError,
  UpgradeCooldownError,
  UpgradeRejectedError,
  checkForUpdate,
  clearBlockedRelease,
  compareSemver,
  deleteCurrentRelease,
  filterRpcRegistryUrl,
  normalizeTargetVersion,
  performUpdate,
  readBlockedRelease,
  readCurrentRelease,
  runNpm,
  stageRelease,
  writeBlockedRelease,
  writeCurrentRelease,
  type BlockedReleaseRecord,
  type CheckForUpdateOptions,
  type CurrentReleaseRecord,
  type PerformUpdateOptions,
  type PreparedReplacement,
  type ReleaseLayout,
  type StageReleaseOptions,
  type StagedRelease,
  type UpdateSpec,
} from '@helmx/env-io';
import { detectNodeInstallMode } from '../service-entry.js';

export {
  UpgradeRejectedError,
  UpgradeCooldownError,
  UpgradeCommitUnconfirmedError,
  compareSemver,
  normalizeTargetVersion,
  filterRpcRegistryUrl,
  runNpm,
  readCurrentRelease,
  writeCurrentRelease,
  deleteCurrentRelease,
  readBlockedRelease,
  writeBlockedRelease,
  clearBlockedRelease,
};
export type { BlockedReleaseRecord, CheckForUpdateOptions, CurrentReleaseRecord, PreparedReplacement, StageReleaseOptions };
export type StagedNodeRelease = StagedRelease;
export type PreparedNodeReplacement = PreparedReplacement;
export type PerformNodeUpgradeOptions = PerformUpdateOptions;
export type CheckNodeUpgradeOptions = CheckForUpdateOptions & { installMode?: NodeInstallMode };

let cachedPackageVersion: string | undefined;

export function getNodeVersion(): string {
  const override = process.env.HELMX_VERSION_OVERRIDE?.trim();
  if (override) return override;
  if (!cachedPackageVersion) {
    const selfDir = path.dirname(fileURLToPath(import.meta.url));
    const pkgCandidates = [path.resolve(selfDir, '../package.json'), path.resolve(selfDir, '../../package.json')];
    const pkgPath = pkgCandidates.find((c) => rawFs.existsSync(c));
    if (pkgPath === undefined) throw new Error(`failed to locate node package.json (tried ${pkgCandidates.join(', ')})`);
    try {
      const parsed = JSON.parse(rawFs.readFileSync(pkgPath, 'utf8')) as { version?: unknown };
      if (typeof parsed.version !== 'string' || !isStrictSemver(parsed.version)) {
        throw new Error(`version field missing or invalid: ${JSON.stringify(parsed.version)}`);
      }
      cachedPackageVersion = parsed.version;
    } catch (error) {
      throw new Error(`failed to read node package version (${pkgPath}): ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return cachedPackageVersion;
}

export async function resolveEffectiveNodeVersion(
  dataDir: string,
  installMode: NodeInstallMode = detectNodeInstallMode(),
): Promise<string> {
  if (installMode === 'source') return getNodeVersion();
  return (await readCurrentRelease(dataDir))?.version ?? getNodeVersion();
}

const nodePackageName = (): string => process.env.HELMX_NPM_PACKAGE || '@helmx/node';

const makeNodeReleaseLayout = (): ReleaseLayout => {
  const nodePkg = nodePackageName();
  return {
    packages: [{ name: nodePkg, requiredFiles: ['dist/cli.js'] }],
    resolveEntries: () => ({ entryPath: path.join('node_modules', ...nodePkg.split('/'), 'dist', 'cli.js') }),
  };
};

const makeNodeUpdateSpec = (): UpdateSpec => ({
  packageName: nodePackageName(),
  getFallbackVersion: getNodeVersion,
  layout: makeNodeReleaseLayout(),
});

export async function checkNodeUpgrade(dataDir: string, options?: CheckNodeUpgradeOptions): Promise<NodeUpgradeCheckResult> {
  const { installMode, ...rest } = options ?? {};
  const currentVersion = rest.currentVersion ?? (await resolveEffectiveNodeVersion(dataDir, installMode));
  return checkForUpdate(dataDir, makeNodeUpdateSpec(), { ...rest, currentVersion });
}

export const stageReleaseFromNpm = (dataDir: string, targetVersion: string, options?: StageReleaseOptions): Promise<StagedNodeRelease> =>
  stageRelease(dataDir, targetVersion, makeNodeReleaseLayout(), options);

export const performNodeUpgrade = (dataDir: string, options?: PerformNodeUpgradeOptions): Promise<NodeUpgradeResult> =>
  performUpdate(dataDir, makeNodeUpdateSpec(), options);
