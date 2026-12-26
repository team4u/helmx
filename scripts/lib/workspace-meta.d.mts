export interface WorkspacePackage {
  name: string
  dir: string
  workspaceDeps: string[]
  prodDeps?: string[]
  devDeps?: string[]
}

export type { TestTier } from './test-tiers.mjs'
export { PACKAGE_TIERS, TEST_SUFFIXES } from './test-tiers.mjs'

export declare const FULL_TIER_TRIGGERS: Set<string>
export declare const EXTRA_PACKAGE_TEST_DEPS: Readonly<Record<string, readonly string[]>>
export declare function loadWorkspacePackages(repoRoot: string, extraDeps?: Readonly<Record<string, readonly string[]>>): WorkspacePackage[]
export declare function reverseClosure(seedDirs: string[], pkgs: WorkspacePackage[]): Set<string>
export declare function classifyChange(file: string): {
  pkg: string | null
  kind: 'test' | 'source' | 'root-trigger' | 'outside'
}
export declare function computeAffectedPackages(
  files: string[],
  pkgs: WorkspacePackage[],
): { affected: Set<string>; fullTier: boolean; outside: string[]; cssOnly: boolean }
export declare function testFilesOfPackage(repoRoot: string, pkgDir: string): string[]
export declare function planCheckCommands(input: {
  affectedDirs: string[]
  testFiles: string[]
  pm: { cmd: string; args: string[] }
  execPath: string
  repoRoot: string
  cssOnly?: boolean
}): Array<{ cmd: string; args: string[]; label: string }>
