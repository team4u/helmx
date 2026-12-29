export declare const SIGNAL_EXIT_CODES: Readonly<{
  SIGHUP: 129
  SIGINT: 130
  SIGQUIT: 131
  SIGTERM: 143
}>

export declare const DEFAULT_GROUP_POLL_MS: number
export declare const DEFAULT_KILL_GRACE_MS: number
export declare const DEFAULT_WATCHDOG_ESCALATION_MS: number

export interface TaskkillResult {
  code: number | null
  output: string
  error: Error | null
}

export interface TerminateProcessTreeOptions {
  signal?: NodeJS.Signals
  graceMs?: number
  label?: string
  captureTaskkillOutput?: boolean
  onDiag?: (msg: string) => void
  unrefGraceTimer?: boolean
  platform?: NodeJS.Platform
}

export interface WatchDrainOptions {
  isDrained: () => boolean
  onDrained: () => void
  pollMs?: number
  lastResortMs?: number
  unrefLastResort?: boolean
  onLastResort?: () => void
  checkImmediately?: boolean
}

export interface ParentDeathWatchdogHandle {
  active: boolean
  pid: number | null
  track: (pid: number | null | undefined) => void
  untrack: (pid: number | null | undefined) => void
  disarm: () => void
}

export declare function signalToExitCode(signal: NodeJS.Signals | string | null | undefined): number
export declare function groupAlive(pid: number | null | undefined, platform?: NodeJS.Platform): boolean
export declare function anyGroupAlive(pids: Iterable<number>, platform?: NodeJS.Platform): boolean
export declare function killProcessGroup(
  pid: number | null | undefined,
  signal?: NodeJS.Signals,
  platform?: NodeJS.Platform,
): boolean
export declare function taskkillTree(
  pid: number | null | undefined,
  opts?: { label?: string; captureOutput?: boolean; onDiag?: (msg: string) => void },
): Promise<TaskkillResult>
export declare function terminateProcessTrees(
  pids: Iterable<number | null | undefined>,
  opts?: TerminateProcessTreeOptions,
): {
  graceTimer: ReturnType<typeof setTimeout> | null
  taskkillPromise: Promise<TaskkillResult[]> | null
  cancel: () => void
}
export declare function terminateProcessTree(
  pid: number | null | undefined,
  opts?: TerminateProcessTreeOptions,
): {
  graceTimer: ReturnType<typeof setTimeout> | null
  taskkillPromise: Promise<TaskkillResult> | null
  cancel: () => void
}
export declare function watchDrain(opts: WatchDrainOptions): {
  cancel: () => void
  checkNow: () => boolean
}
export declare function buildParentDeathWatchdogScript(escalationMs?: number): string
export declare function createParentDeathWatchdog(opts?: {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  escalationMs?: number
  execPath?: string
}): ParentDeathWatchdogHandle

export interface ChildSupervision {
  label: string
  signals: NodeJS.Signals[]
  signal?: AbortSignal
  timeout?: { ms: number; reason: string }
  cleanupGraceMs: number
  drainOnFailure?: boolean
  lastResortMs: number
  pollMs?: number
  onStop: (reason: string) => void
}
export interface ChildExit {
  code: number
  signal?: NodeJS.Signals | null
  stop?: 'drained' | 'forced'
}
export declare function superviseChild(child: import('node:child_process').ChildProcess, opts: ChildSupervision): Promise<ChildExit>
