export { SIGNAL_EXIT_CODES, signalToExitCode } from './process-supervisor.mjs'

export declare const DEFAULT_SUITE_TIMEOUT_MS: number
export declare const ISOLATED_SUITE_TIMEOUT_MS: number
export declare const DEFAULT_TEST_HEAP_MB: number

export declare function formatDiag(prefix: string, message: string): string
export declare function createDiagLogger(prefix: string, write?: (line: string) => void): (message: string) => void
export declare function parseSuiteTimeoutMs(raw: string | undefined, defaultMs?: number): number
export declare function suiteTimeoutMs(opts?: {
  env?: NodeJS.ProcessEnv
  prefix?: string
  defaultMs?: number
  onInvalid?: (message: string) => never
}): number
export declare function pnpmFallbackNodePath(repoRoot: string): string
export declare function resolveVitestCli(repoRoot: string): string
export declare function buildTestWorkerEnv(opts: {
  repoRoot: string
  baseEnv?: NodeJS.ProcessEnv
  forceIsolate?: boolean
  useDist?: boolean
}): NodeJS.ProcessEnv
