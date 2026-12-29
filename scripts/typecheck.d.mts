export declare const nativeTscBin: string
export declare const nativeTscVersion: string

export interface TypecheckTarget {
  label: string
  project: string
}

export interface TypecheckTargetResult {
  target: TypecheckTarget
  skipped: boolean
  code: number
}

export interface RunParallelTypecheckOptions {
  repoRoot?: string
  execPath?: string
  tscBin?: string
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
  handleSignals?: boolean
  force?: boolean
  targets?: ReadonlyArray<TypecheckTarget>
  cachePath?: string
  casRoot?: string | null
  concurrency?: number
  onTargetResult?: (result: TypecheckTargetResult) => void
}

export declare const DEFAULT_TYPECHECK_CONCURRENCY: number
export declare class TypecheckArgError extends Error {}
export declare function parseTypecheckArgs(argv?: string[]): { force: boolean }
export declare const EARLY_TYPECHECK_TARGETS: ReadonlyArray<TypecheckTarget>
export declare const POST_TSC_TYPECHECK_TARGETS: ReadonlyArray<TypecheckTarget>
export declare const TYPECHECK_TARGETS: ReadonlyArray<TypecheckTarget>
export declare function runParallelTypecheck(options?: RunParallelTypecheckOptions): Promise<number>
