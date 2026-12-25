import type { WorkspacePackage } from './workspace-meta.mjs'

export interface TestCasUnit {
  id: string
  kind: 'package' | 'repo-guards'
  entries?: Record<string, string>
  fingerprint: string
  files: string[]
}

export interface TestCasPlan {
  casRoot: string | null
  enabled: boolean
  allowWrite: boolean
  totalFiles: number
  units: TestCasUnit[]
  cachedUnits: TestCasUnit[]
  missedUnits: TestCasUnit[]
  filesToRun: string[]
  runAll: boolean
  computeMs: number
}

export interface PlanTestCasRunOptions {
  repoRoot: string
  env?: NodeJS.ProcessEnv
  force?: boolean
  casRoot?: string | null
  useDist?: boolean
  forceIsolate?: boolean
  extraDeps?: Readonly<Record<string, readonly string[]>>
  repoWideGuardFiles?: readonly string[]
}

export declare const TEST_CAS_SCHEMA_VERSION: number
export declare const TEST_CAS_NAMESPACE: string
export declare const REPO_GUARDS_UNIT_ID: string
export declare const REPO_WIDE_GUARD_FILES: readonly string[]
export declare const EXTRA_PACKAGE_TEST_DEPS: Readonly<Record<string, readonly string[]>>

export declare function forwardTestDependencyClosure(
  pkgDir: string,
  pkgs: WorkspacePackage[],
  extraDeps?: Readonly<Record<string, readonly string[]>>,
): string[]

export declare function planTestCasRun(opts: PlanTestCasRunOptions): TestCasPlan
export declare function recordTestCasPass(plan: TestCasPlan): number
