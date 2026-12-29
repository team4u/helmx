export declare function withWorkBudget<T>(
  options: { repoRoot: string, env?: NodeJS.ProcessEnv, signal?: AbortSignal, weight?: number },
  run: () => T | Promise<T>,
): Promise<T>

export declare function acquireTestBudget(repoRoot: string, env?: NodeJS.ProcessEnv): Promise<() => void>
