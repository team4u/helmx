import type { ConversationSummary } from '@helmx/protocol/browser'
import type { WorkflowNodeState, WorkflowRunSummary } from '../contracts-types.js'

export type ExecutionStatus = 'blocked' | 'working' | 'aborted' | 'error' | 'done' | 'pending'
export type ExecutionNodeKind = 'workflow' | 'agent' | 'action'
export interface ExecutionAggregate { status: ExecutionStatus; total: number; done: number; running: number; blocked: number; error: number; aborted: number }
export interface ExecutionNode {
  key: string; kind: ExecutionNodeKind; conversationId?: number; run?: WorkflowRunSummary; runNode?: WorkflowNodeState
  summary?: ConversationSummary; label?: string; status: ExecutionStatus; children: ExecutionNode[]; aggregated: ExecutionAggregate; updatedAt: number; settledAt: number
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

export interface ExecutionListSortableItem { status: ExecutionStatus; updatedAt: number; createdAt?: number; id: string }

export function compareExecutionListItems(a: ExecutionListSortableItem, b: ExecutionListSortableItem): number {
  const bucketDiff = executionListSortBucket(a.status) - executionListSortBucket(b.status)
  if (bucketDiff !== 0) return bucketDiff
  const aC = a.createdAt ?? 0, bC = b.createdAt ?? 0
  if (isActiveExecutionStatus(a.status)) {
    if (aC !== bC) return bC - aC
  } else {
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt
    if (aC !== bC) return bC - aC
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

export function toSyntheticWorkflowNode(node: ExecutionNode, options?: { includeRunError?: boolean }): WorkflowNodeState {
  if (node.runNode !== undefined) return node.runNode
  return {
    id: node.key, kind: node.kind === 'action' ? 'action' : 'agent', label: node.label ?? node.run?.name ?? node.key, status: STATUS_META[node.status].node,
    ...(node.conversationId !== undefined ? { conversationId: node.conversationId } : {}),
    ...(options?.includeRunError && node.run?.error !== undefined ? { error: node.run.error } : {}),
  }
}

export function resolveRunDisplayStatus(run: Pick<WorkflowRunSummary, 'status' | 'carrierConversationId' | 'nodes'>, byId?: ReadonlyMap<number, Pick<ConversationSummary, 'status' | 'pendingAskCount'>>): ExecutionStatus {
  if (run.status === 'running' && byId) {
    for (const id of [run.carrierConversationId, ...(run.nodes ?? []).map((n) => n.conversationId)]) {
      const conv = id !== undefined ? byId.get(id) : undefined
      if (conv && (conv.pendingAskCount > 0 || conv.status === 'blocked')) return 'blocked'
    }
  }
  return statusFromRun(run)
}

export const sortWorkflowRunsForDisplay = (runs: ReadonlyArray<WorkflowRunSummary>, byId?: ReadonlyMap<number, Pick<ConversationSummary, 'status' | 'pendingAskCount'>>): WorkflowRunSummary[] =>
  [...runs].sort((a, b) => compareExecutionListItems({ status: resolveRunDisplayStatus(a, byId), updatedAt: a.updatedAt, createdAt: a.createdAt, id: a.id }, { status: resolveRunDisplayStatus(b, byId), updatedAt: b.updatedAt, createdAt: b.createdAt, id: b.id }))

export const aggregateStatuses = (statuses: ReadonlyArray<ExecutionStatus>): ExecutionStatus =>
  statuses.reduce<ExecutionStatus | undefined>((best, s) => (!best || STATUS_PRIORITY[s] < STATUS_PRIORITY[best] ? s : best), undefined) ?? 'pending'

export function statusFromConversation(summary: Pick<ConversationSummary, 'status' | 'pendingAskCount'> | undefined, run?: Pick<WorkflowRunSummary, 'status'>, toolStatus?: 'running' | 'done' | 'error' | 'unknown'): ExecutionStatus {
  if (summary !== undefined) {
    if (summary.status === 'blocked' || summary.pendingAskCount > 0) return 'blocked'
    if (summary.status === 'working' || run?.status === 'running') return 'working'
    if (run?.status === 'aborted') return 'aborted'
    if (run?.status === 'failed' || summary.status === 'error') return 'error'
    if (toolStatus === 'running') return 'working'
    if (toolStatus === 'error') return 'error'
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
