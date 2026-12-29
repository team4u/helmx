/**
 * Public surface of `packages/cli/scripts/generate-sdk-types.mjs` for typed importers
 * (`packages/cli/test`). The CLI itself reaches the generator only through a computed dynamic
 * import (esbuild must never bundle `typescript`), so it declares the minimal shape it consumes.
 */
export interface SdkTypesBundleLike {
  formatVersion: number
  sdkVersion: string
  files: Record<string, string>
}

export interface SnapshotLocations {
  cliPkgRoot: string
  repoRoot: string
  scriptPath: string
  outFile: string
  outMapFile: string
  cacheFile: string
}

export interface SnapshotLocationsOptions {
  cliPkgRoot?: string
  repoRoot?: string
  scriptPath?: string
}

export interface VerifiedBuiltSdkTypesSnapshot extends SnapshotLocations {
  fingerprint: string
  fileCount: number
  payloadBytes: number
}

export interface WriteEmbeddedSdkTypesSnapshotOptions extends SnapshotLocationsOptions {
  casRoot?: string | null
  force?: boolean
}

export interface WriteEmbeddedSdkTypesSnapshotResult {
  cached: boolean
  outFile: string
  fileCount: number
  payloadBytes: number
}

export declare function buildSdkTypesBundle(options?: { repoRoot?: string; fromSource?: boolean }): SdkTypesBundleLike
export declare function computeInputsFingerprint(locations: SnapshotLocationsOptions): string
export declare function verifyBuiltSdkTypesSnapshot(
  options?: SnapshotLocationsOptions,
): VerifiedBuiltSdkTypesSnapshot | null
export declare function writeEmbeddedSdkTypesSnapshot(
  options?: WriteEmbeddedSdkTypesSnapshotOptions,
): WriteEmbeddedSdkTypesSnapshotResult
