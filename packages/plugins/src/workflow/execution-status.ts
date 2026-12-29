import type { ConversationSummary } from '@helmx/protocol/browser'
import type { WorkflowNodeState, WorkflowRunSummary } from '../contracts-types.js'

export type ExecutionStatus = 'blocked' | 'working' | 'aborted' | 'error' | 'done' | 'pending'
export type ExecutionNodeKind = 'workflow' | 'agent' | 'action'
export interface ExecutionAggregate { status: ExecutionStatus; total: number; done: number; running: number; blocked: number; error: number; aborted: number }
export type ExecutionConversation = Pick<ConversationSummary, 'id' | 'parentConversationId' | 'parentToolCallId' | 'createdAt' | 'status' | 'pendingAskCount' | 'runStartedAt' | 'pendingAskSince'>
export interface ExecutionNode<T extends ExecutionConversation = ConversationSummary> {
  key: string; kind: ExecutionNodeKind; conversationId?: number; run?: WorkflowRunSummary; runNode?: WorkflowNodeState
  summary?: T; label?: string; status: ExecutionStatus; children: ExecutionNode<T>[]; aggregated: ExecutionAggregate; updatedAt: number; settledAt: number
}

export interface WorkflowTaskNode extends Omit<ExecutionNode, 'summary' | 'run' | 'children'> {
  runId?: string
  nodeIndex?: number
  children: WorkflowTaskNode[]
}

const STATUS_META: Record<ExecutionStatus, { bucket: number; light: string; node: WorkflowNodeState['status']; active: boolean }> = {
  blocked: { bucket: 0, light: 'blocked', node: 'running', active: true },
  working: { bucket: 1, light: 'running', node: 'running', active: true },
  error: { bucket: 2, light: 'failed', node: 'failed', active: false },
  aborted: { bucket: 2, light: 'aborted', node: 'aborted', active: false },
  pending: { bucket: 2, light: 'pending', node: 'pending', active: false },
  done: { bucket: 2, light: 'completed', node: 'done', active: false },
}
const RUN_STATUS_MAP: Record<WorkflowRunSummary['status'], ExecutionStatus> = { running: 'working', completed: 'done', aborted: 'aborted', failed: 'error' }
const NODE_STATUS_MAP: Record<WorkflowNodeState['status'], ExecutionStatus> = { running: 'working', done: 'done', aborted: 'aborted', failed: 'error', pending: 'pending' }
export const NODE_TO_TOOL_STATUS: Record<WorkflowNodeState['status'], 'running' | 'done' | 'error' | 'unknown'> = { running: 'running', done: 'done', failed: 'error', aborted: 'unknown', pending: 'unknown' }
const TOOL_STATUS_MAP: Record<'running' | 'done' | 'error' | 'unknown', ExecutionStatus> = { running: 'working', done: 'done', error: 'error', unknown: 'pending' }
export const STATUS_PRIORITY: Record<ExecutionStatus, number> = { blocked: 0, working: 1, error: 2, aborted: 3, pending: 4, done: 5 }

export const isActiveExecutionStatus = (s: ExecutionStatus): boolean => STATUS_META[s].active
export const executionListSortBucket = (s: ExecutionStatus): number => STATUS_META[s].bucket
export const executionLightStatus = (s: ExecutionStatus): string => STATUS_META[s]?.light ?? 'pending'
export const isResumableFailedRun = (run: WorkflowRunSummary): boolean =>
  run.status === 'failed' && run.resumable === true && run.resumedByRunId === undefined
export const statusFromRun = (run: Pick<WorkflowRunSummary, 'status'>): ExecutionStatus => RUN_STATUS_MAP[run.status] ?? 'error'
export const statusFromRunNode = (node: Pick<WorkflowNodeState, 'status'>): ExecutionStatus => NODE_STATUS_MAP[node.status] ?? 'pending'
export const firstPositiveTimestamp = (...values: Array<number | undefined>): number | undefined => values.find((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0)

export function toSyntheticWorkflowNode(node: ExecutionNode, options?: { includeRunError?: boolean }): WorkflowNodeState {
  if (node.runNode !== undefined) return node.runNode
  return {
    id: node.key, kind: node.kind === 'action' ? 'action' : 'agent', label: node.label ?? node.run?.name ?? node.key, status: STATUS_META[node.status].node,
    ...(node.conversationId !== undefined ? { conversationId: node.conversationId } : {}),
    ...(options?.includeRunError && node.run?.error !== undefined ? { error: node.run.error } : {}),
  }
}

type TurnTime = Pick<ConversationSummary, 'runStartedAt' | 'pendingAskSince'>

/** A settled node may still have a live descendant. Only discard evidence of a later turn on this conversation. */
export function executionTurn<T extends TurnTime>(summary: T | undefined, node?: Pick<WorkflowNodeState, 'settledAt'>, run?: Pick<WorkflowRunSummary, 'settledAt'>) {
  const end = node?.settledAt ?? run?.settledAt
  if (end !== undefined && Math.max(summary?.runStartedAt ?? 0, summary?.pendingAskSince ?? 0) > end) return
  return summary
}

export function resolveRunDisplayStatus(run: Pick<WorkflowRunSummary, 'status' | 'carrierConversationId' | 'nodes'>, byId?: ReadonlyMap<number, TurnTime & Pick<ConversationSummary, 'status' | 'pendingAskCount'>>): ExecutionStatus {
  if (run.status === 'running' && byId) {
    const waiting = (conv?: Pick<ConversationSummary, 'status' | 'pendingAskCount'>) => conv && (conv.pendingAskCount > 0 || conv.status === 'blocked')
    if (run.carrierConversationId !== undefined && waiting(byId.get(run.carrierConversationId))) return 'blocked'
    for (const node of run.nodes ?? []) {
      if (node.conversationId !== undefined && waiting(executionTurn(byId.get(node.conversationId), node))) return 'blocked'
    }
  }
  return statusFromRun(run)
}

export const aggregateStatuses = (statuses: ReadonlyArray<ExecutionStatus>): ExecutionStatus =>
  statuses.reduce<ExecutionStatus | undefined>((best, s) => (!best || STATUS_PRIORITY[s] < STATUS_PRIORITY[best] ? s : best), undefined) ?? 'pending'

export function statusFromConversation(summary: Pick<ConversationSummary, 'status' | 'pendingAskCount'> | undefined, run?: Pick<WorkflowRunSummary, 'status'>, toolStatus?: 'running' | 'done' | 'error' | 'unknown'): ExecutionStatus {
  // A child conversation can have a stale summary or be used again after its run settles.
  if (run !== undefined && run.status !== 'running') return statusFromRun(run)
  if (summary !== undefined) {
    if (summary.status === 'blocked' || summary.pendingAskCount > 0) return 'blocked'
    if (summary.status === 'working' || run?.status === 'running') return 'working'
    // Later turns lose runStartedAt on settlement. Their result cannot override a recorded step.
    if (toolStatus === 'done' || toolStatus === 'error') return toolStatus
    if (summary.status === 'error') return 'error'
    if (toolStatus === 'running') return 'working'
    if (summary.status === 'done' || summary.status === 'idle') return 'done'
  }
  if (run !== undefined) return statusFromRun(run)
  return toolStatus !== undefined ? TOOL_STATUS_MAP[toolStatus] : 'pending'
}

export function effectiveRunStatus(run: Pick<WorkflowRunSummary, 'status'>, subtree: ExecutionAggregate): ExecutionStatus {
  if (subtree.blocked > 0) return 'blocked'
  if (run.status === 'running' || subtree.running > 0) return 'working'
  if (run.status === 'aborted') return subtree.error > 0 ? 'error' : 'aborted'
  if (run.status === 'failed' || subtree.error > 0) return 'error'
  return run.status === 'completed' ? 'done' : 'pending'
}
