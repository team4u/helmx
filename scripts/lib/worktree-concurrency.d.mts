export declare function scaleBudgetForActivePeers(
  baseBudget: number,
  activePeers: number,
  minBudget?: number,
): number;

export interface AcquireWorktreeRunnerBudgetOptions {
  repoRoot: string;
  kind: 'test-suites' | 'typecheck';
  baseBudget: number;
  minBudget?: number;
  explicitOverride?: boolean;
  env?: NodeJS.ProcessEnv;
  cacheRoot?: string | null;
  pid?: number;
  ppid?: number;
  isAlive?: (pid: number) => boolean;
}

export interface WorktreeRunnerBudgetLease {
  budget: number;
  activePeers: number;
  nested: boolean;
  release: () => void;
}

export declare function acquireWorktreeRunnerBudget(
  opts: AcquireWorktreeRunnerBudgetOptions,
): WorktreeRunnerBudgetLease;
