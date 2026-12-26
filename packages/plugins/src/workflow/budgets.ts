import { HelmxError } from '@helmx/protocol'

const MiB = 1024 * 1024
export const MAX_PROCESS_RUNS = 8
export const MAX_WORKER_MESSAGE_BYTES = 2 * MiB
export const MAX_WORKER_TRANSFER_BYTES = 16 * MiB
export const MAX_WORKER_PENDING_CALLS = 128
export const MAX_PROGRESS_BYTES = 256 * 1024
export const MAX_PROGRESS_ENTRIES = 4096
export const MAX_PROGRESS_LINE_BYTES = 8 * 1024
export const MAX_WORKFLOW_PHASES = 512
export const MAX_RUN_NODES_BYTES = 8 * MiB
export const MAX_JOURNAL_BYTES = 16 * MiB
export const MAX_JOURNAL_LINE_BYTES = 4 * MiB
export const MAX_JOURNAL_ROWS = 20_000
export const MAX_JOURNAL_ANCESTORS = 64
export const MAX_DETAIL_BYTES = 16 * MiB
export const MAX_DETAIL_CACHE_BYTES = 32 * MiB
export const RUN_SETUP_TIMEOUT_MS = 60_000
export const WORKFLOW_BUDGET_EXCEEDED = 'workflow_budget_exceeded'

export class WorkflowBudgetError extends HelmxError {
  constructor(message: string) {
    super(WORKFLOW_BUDGET_EXCEEDED, `[${WORKFLOW_BUDGET_EXCEEDED}] ${message}`, 413)
  }
}

// Runs inside the worker too. Bound the walk before JSON.stringify allocates its output.
// Counting each reference also bounds the expanded size of a shared object graph.
export function checkJsonBudget(value: unknown, limit: number, fail: () => never): void {
  let remaining = limit
  function spend(bytes: number): void {
    remaining -= bytes
    if (remaining < 0) fail()
  }
  function visit(entry: unknown, depth: number): void {
    if (depth > 64) fail()
    if (typeof entry === 'string') {
      if (entry.length > remaining) fail()
      spend(Buffer.byteLength(entry) + 2)
    } else if (entry !== null && typeof entry === 'object') {
      spend(2)
      if (Array.isArray(entry)) {
        for (let index = 0; index < entry.length; index++) {
          spend(1)
          visit(entry[index], depth + 1)
        }
      } else {
        for (const key in entry) {
          if (!Object.hasOwn(entry, key)) continue
          spend(1)
          visit(key, depth + 1)
          visit((entry as Record<string, unknown>)[key], depth + 1)
        }
      }
    } else {
      spend(1)
    }
  }
  visit(value, 0)
}

export function encodeBoundedJson(value: unknown, limit: number, label: string): string | undefined {
  const fail = (): never => { throw new WorkflowBudgetError(`${label} exceeds its JSON budget (${limit} bytes, depth 64)`) }
  checkJsonBudget(value, limit, fail)
  const encoded = JSON.stringify(value)
  if (encoded !== undefined && Buffer.byteLength(encoded) > limit) fail()
  return encoded
}

const processRuns = new Set<() => void>()

/** No waiting queue: nested dispatch can run while its parent holds a slot. */
export function tryReserveRun(): (() => void) | undefined {
  if (processRuns.size >= MAX_PROCESS_RUNS) return undefined
  const release = () => { processRuns.delete(release) }
  processRuns.add(release)
  return release
}

export function reserveRun(): () => void {
  const release = tryReserveRun()
  if (release === undefined) {
    throw new HelmxError('workflow_run_capacity', `工作流和后台子代理已达到进程运行上限（${MAX_PROCESS_RUNS}），请在已有运行结束后重试`, 429, { limit: MAX_PROCESS_RUNS })
  }
  return release
}
