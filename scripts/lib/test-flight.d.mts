import type { TestCasPlan } from './test-cas.mjs'

export declare function runTestFlights(
  plan: TestCasPlan,
  files: string[],
  run: (batch: string[]) => Promise<number>,
  signal?: AbortSignal,
): Promise<number>
