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
  onTargetResult?: (result: TypecheckTargetResult) => void
}

export declare class TypecheckArgError extends Error {}
export declare function parseTypecheckArgs(argv?: string[]): { force: boolean }
export declare const TYPECHECK_TARGETS: ReadonlyArray<TypecheckTarget>
export declare function runParallelTypecheck(options?: RunParallelTypecheckOptions): Promise<number>
