/**
 * dsl/runtime-shared.ts — Context contract and primitives shared by the host-side runtime modules
 * (agent config / replay / execute, action execute): the per-run `RuntimeSharedContext`, journal
 * record shapes, error text extraction, and the two-phase restart ready gate.
 */
import { errorMessageOf } from '@helmx/protocol'
import type { WorkflowNodeState } from '../../contracts.js'
import type { JournalReplay } from './journal.js'
import type { Semaphore } from './semaphore.js'
import type { JournalWriteInput, RunWorkflowOptions, WorkflowJournalEntry } from './types.js'

export { errorMessageOf }

export interface CompletedChild {
  agentId: string
  label: string
  agentType: string
  workflowRootPath: string
  model?: string
  isolation?: 'worktree'
  resumeRef?: string
  replayed?: true
}

/** Records one `agent` terminal row of this run; the scope is supplied by the caller. */
export type RecordAgentAttempt = (
  entry: Omit<Extract<JournalWriteInput, { type: 'agent' }>, 'type' | 'seq' | 'scopePath' | 'scopeCallIndex'>,
) => Promise<void>

export type ActionJournalPayload =
  | Omit<Extract<JournalWriteInput, { type: 'action' }>, 'scopePath' | 'scopeCallIndex'>
  | Omit<Extract<JournalWriteInput, { type: 'action_started' }>, 'scopePath' | 'scopeCallIndex'>

/** Fatal answer for a call whose run was aborted or stopped before the call could proceed. */
export function respondWorkflowAborted(ctx: RuntimeSharedContext, callId: number): void {
  ctx.respond(callId, false, undefined, 'Workflow aborted.', true)
}

/**
 * Settles any remaining in-flight (`running` / `pending`) nodes when a workflow run terminates
 * non-completed (aborted, fatal error, or unrecoverable crash recovery), preserving already-settled
 * nodes and `startedAt`-based `durationMs` without synthesizing bogus durations for `pending` nodes.
 */
export function settleInflightNodes(
  nodes: readonly WorkflowNodeState[],
  settlement: {
    status: 'aborted' | 'failed'
    settledAt: number
    error?: string
  },
): WorkflowNodeState[] {
  const { status, settledAt, error } = settlement
  return nodes.map((node) => {
    if (node.status !== 'running' && node.status !== 'pending') return node
    const durationMs =
      node.startedAt !== undefined ? Math.max(0, settledAt - node.startedAt) : undefined
    return {
      ...node,
      status,
      settledAt,
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(error !== undefined ? { error } : {}),
    }
  })
}

export async function waitReadyGate(
  gate: Promise<void> | undefined,
  onEnter: () => void,
  onLeave: () => void,
): Promise<void> {
  if (gate === undefined) return
  onEnter()
  try {
    await gate
  } finally {
    onLeave()
  }
}

export interface RuntimeSharedContext {
  options: RunWorkflowOptions
  host: RunWorkflowOptions['host']
  redactText: (text: string) => string
  semaphore: Semaphore
  replay: JournalReplay
  inheritedEntries?: ReadonlySet<WorkflowJournalEntry>
  inPlaceResume: boolean
  retryFailedCalls: boolean
  appendJournal: NonNullable<RunWorkflowOptions['journal']>['append']
  agentCap: number
  actionCap: number
  nodesByIndex: Map<number, WorkflowNodeState>
  inflightAgents: Set<string>
  inflightActions: Set<Promise<void>>
  inflightActionWrites: Set<Promise<void>>
  completedByLabel: Map<string, CompletedChild>
  openLaunches: Map<number, string>
  nodeIndexByCallId: Map<number, number>
  pendingNativeReattaches: Set<string>
  isAborted: () => boolean
  isWorkerStopped: () => boolean
  isSettled: () => boolean
  isSuspended: () => boolean
  nextCallIndex: () => number
  agentCount: () => number
  incrementAgentCount: () => void
  actionCount: () => number
  incrementActionCount: () => void
  incrementReplayedCount: () => void
  emitNode: (index: number, node: WorkflowNodeState) => void
  recordAgentBestEffort: (entry: JournalWriteInput) => Promise<void>
  respond: (callId: number, ok: boolean, value?: unknown, error?: string, fatal?: boolean) => void
  enterReadyGate: () => void
  leaveReadyGate: () => void
  enterNativeReattachSetup: () => void
  leaveNativeReattachSetup: () => void
  fireReattachHorizon: () => void
}
