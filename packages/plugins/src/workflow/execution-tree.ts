/**
 * Unified execution tree builder (rooted strictly in `runs`).
 * One card = one child conversation; unclaimed resume attempts (`replayedFrom`) fold back into
 * the original run's claimed conversations via `foldResumeAttempt`.
 */
import type { ConversationSummary } from '@helmx/protocol/browser'
import type { WorkflowNodeState, WorkflowRunSummary } from '../contracts-types.js'
import {
  NODE_TO_TOOL_STATUS,
  aggregateStatuses,
  executionListSortBucket,
  executionTurn,
  firstPositiveTimestamp,
  isActiveExecutionStatus,
  statusFromConversation,
  statusFromRun,
  statusFromRunNode,
  type ExecutionAggregate,
  type ExecutionConversation,
  type ExecutionNode,
  type ExecutionStatus,
} from './execution-status.js'
import { matchWorkflowChildLink, workflowChildLinkKey, type WorkflowChildLink } from './task-scope.js'

const pairKey = (a: number | string, b: number | string): string => `${a}\0${b}`
const pushMap = <K, V>(map: Map<K, V[]>, k: K, v: V): void => {
  const l = map.get(k)
  if (l) l.push(v)
  else map.set(k, [v])
}
const getOrCreate = <K, V>(map: Map<K, V>, k: K, create: () => V): V => {
  let v = map.get(k)
  if (v === undefined) map.set(k, (v = create()))
  return v
}

function sumAggregates(children: ReadonlyArray<ExecutionNode<ExecutionConversation>>, self?: { status: ExecutionStatus; counts: boolean }): ExecutionAggregate {
  const c = self?.counts === true
  let total = c ? 1 : 0, done = c && self.status === 'done' ? 1 : 0, running = c && self.status === 'working' ? 1 : 0
  let blocked = c && self.status === 'blocked' ? 1 : 0, error = c && self.status === 'error' ? 1 : 0, aborted = c && self.status === 'aborted' ? 1 : 0
  const statuses: ExecutionStatus[] = self ? [self.status] : []
  for (const child of children) {
    const a = child.aggregated
    total += a.total
    done += a.done
    running += a.running
    blocked += a.blocked
    error += a.error
    aborted += a.aborted
    statuses.push(a.status)
  }
  return { status: aggregateStatuses(statuses), total, done, running, blocked, error, aborted }
}

const finalizeNode = <T extends ExecutionConversation>(node: Omit<ExecutionNode<T>, 'aggregated' | 'settledAt'>): ExecutionNode<T> => ({
  ...node,
  settledAt: node.children.reduce(
    (latest, child) => Math.max(latest, child.settledAt),
    firstPositiveTimestamp(node.runNode?.settledAt, node.run?.settledAt, node.run?.updatedAt, node.updatedAt) ?? 0,
  ),
  aggregated: sumAggregates(node.children, { status: node.status, counts: !(node.children.length > 0 && node.kind === 'workflow') }),
})
export const aggregateExecutionNodes = (nodes: ReadonlyArray<ExecutionNode>): ExecutionAggregate => sumAggregates(nodes)

function isStrongerOwner(candidate: WorkflowRunSummary, current: WorkflowRunSummary, preferredCallId?: string): boolean {
  const cRun = candidate.status === 'running'
  if (cRun !== (current.status === 'running')) return cRun
  if (candidate.createdAt !== current.createdAt) return candidate.createdAt > current.createdAt
  if (preferredCallId) {
    const cMatch = candidate.parentToolCallId === preferredCallId
    if (cMatch !== (current.parentToolCallId === preferredCallId)) return cMatch
  }
  return candidate.id > current.id
}

/** A resume can reuse one conversation across several steps of the same run. */
function preferStep(candidate: WorkflowNodeState, current: WorkflowNodeState): boolean {
  if (candidate.status !== current.status) {
    if (candidate.status === 'running' || current.status === 'running') return candidate.status === 'running'
    if (candidate.status === 'pending' || current.status === 'pending') return candidate.status === 'pending'
  }
  return (candidate.startedAt ?? candidate.settledAt ?? 0) >= (current.startedAt ?? current.settledAt ?? 0)
}

const runNodeLeaf = <T extends ExecutionConversation>(run: WorkflowRunSummary, node: WorkflowNodeState): ExecutionNode<T> =>
  finalizeNode<T>({
    key: `node:${run.id}:${node.id}`,
    kind: node.kind === 'action' ? 'action' : 'agent',
    ...(node.conversationId !== undefined ? { conversationId: node.conversationId } : {}),
    run, runNode: node, label: node.label, status: statusFromRunNode(node), updatedAt: run.updatedAt, children: [],
  })

export const buildLeafNodesForRun = (run: WorkflowRunSummary): ExecutionNode[] => (run.nodes ?? []).map((n) => runNodeLeaf<ConversationSummary>(run, n))

export interface BuildExecutionTreeInput<T extends ExecutionConversation = ConversationSummary> {
  rootConversationId: number
  conversations: ReadonlyArray<T>
  runs?: ReadonlyArray<WorkflowRunSummary>
  /** With scoped summaries, only an authoritative lookup can establish uniqueness. */
  resolveChildLink?: (parentConversationId: number, parentToolCallId: string) => WorkflowChildLink | undefined
}

interface TreeIndex<T extends ExecutionConversation> {
  convById: Map<number, T>
  runsByParent: Map<number, WorkflowRunSummary[]>
  dslConvOwner: Map<number, { run: WorkflowRunSummary; node: WorkflowNodeState }>
  dslClaimedByParent: Map<number, Set<number>>
  subagentClaimsByParent: Map<number, Map<number, WorkflowRunSummary[]>>
  subagentClaimedRunIds: Set<string>
  subagentClaimsByRunId: Map<string, { run: WorkflowRunSummary; ownerConvId: number; convIds: number[] }>
  foldedAttemptNodes: Map<string, WorkflowNodeState>
}

function indexExecutionTree<T extends ExecutionConversation>({ conversations, runs = [], resolveChildLink }: BuildExecutionTreeInput<T>): TreeIndex<T> {
  const idx: TreeIndex<T> = {
    convById: new Map(), runsByParent: new Map(),
    dslConvOwner: new Map(), dslClaimedByParent: new Map(), subagentClaimsByParent: new Map(),
    subagentClaimedRunIds: new Set(), subagentClaimsByRunId: new Map(), foldedAttemptNodes: new Map(),
  }
  const childrenByCall = new Map<string, number[]>()
  for (const c of conversations) {
    if (idx.convById.has(c.id)) continue
    idx.convById.set(c.id, c)
    if (!resolveChildLink && c.parentConversationId !== undefined && c.parentToolCallId) {
      pushMap(childrenByCall, workflowChildLinkKey(c.parentConversationId, c.parentToolCallId), c.id)
    }
  }
  const lookup = resolveChildLink ?? ((parent: number, call: string) => matchWorkflowChildLink(childrenByCall.get(workflowChildLinkKey(parent, call)) ?? []))
  const seenRunIds = new Set<string>(), subagentRuns: WorkflowRunSummary[] = []
  for (const run of runs) {
    if (seenRunIds.has(run.id)) continue
    seenRunIds.add(run.id)
    const ownerConvId = run.conversationId ?? run.carrierConversationId
    if (ownerConvId === undefined) continue
    pushMap(idx.runsByParent, ownerConvId, run)
    if (run.kind === 'subagent') {
      subagentRuns.push(run)
      const nodes = run.nodes ?? []
      const claimedIds = nodes.map((n) => n.conversationId).filter((id): id is number => id !== undefined)
      if (claimedIds.length === 0 && nodes.every((n) => n.executionId === undefined) && run.parentToolCallId) {
        const byCall = lookup(ownerConvId, run.parentToolCallId)
        if (byCall?.match === 'unique') claimedIds.push(byCall.conversationId)
      }
      if (claimedIds.length > 0) {
        idx.subagentClaimedRunIds.add(run.id)
        idx.subagentClaimsByRunId.set(run.id, { run, ownerConvId, convIds: claimedIds })
        const byConv = getOrCreate(idx.subagentClaimsByParent, ownerConvId, () => new Map())
        for (const id of claimedIds) pushMap(byConv, id, run)
      }
    } else {
      const claimed = getOrCreate(idx.dslClaimedByParent, ownerConvId, () => new Set())
      for (const node of run.nodes ?? []) {
        if (node.conversationId === undefined) continue
        claimed.add(node.conversationId)
        const prev = idx.dslConvOwner.get(node.conversationId)
        if (!prev || (prev.run === run ? preferStep(node, prev.node) : isStrongerOwner(run, prev.run))) {
          idx.dslConvOwner.set(node.conversationId, { run, node })
        }
      }
    }
  }
  // Second pass: fold unclaimed resume attempts into original run's claimed conversations.
  for (const attempt of subagentRuns) {
    if (attempt.replayedFrom === undefined || idx.subagentClaimedRunIds.has(attempt.id)) continue
    const attemptNode = attempt.nodes?.[0], claim = idx.subagentClaimsByRunId.get(attempt.replayedFrom)
    if (!attemptNode || !claim) continue
    const byConv = getOrCreate(idx.subagentClaimsByParent, claim.ownerConvId, () => new Map())
    for (const convId of claim.convIds) {
      const orig = claim.run.nodes?.find((n) => n.conversationId === convId) ?? claim.run.nodes?.[0]
      const worktree = attemptNode.worktree ?? orig?.worktree, executionId = attemptNode.executionId ?? orig?.executionId
      idx.foldedAttemptNodes.set(pairKey(attempt.id, convId), {
        ...attemptNode, conversationId: convId,
        ...(worktree !== undefined ? { worktree } : {}), ...(executionId !== undefined ? { executionId } : {}),
      })
      pushMap(byConv, convId, attempt)
    }
    idx.subagentClaimedRunIds.add(attempt.id)
  }
  return idx
}

export function buildExecutionTree<T extends ExecutionConversation>(input: BuildExecutionTreeInput<T>): ExecutionNode<T>[] {
  const { rootConversationId, runs } = input
  return !runs?.length ? [] : childrenOf(indexExecutionTree(input), rootConversationId, new Set([rootConversationId]))
}

const creationAnchorOf = (n: ExecutionNode<ExecutionConversation>): number => firstPositiveTimestamp(n.summary?.createdAt, n.run?.createdAt, n.runNode?.startedAt) ?? 0

export function compareSettledTasks(a: Pick<ExecutionNode, 'settledAt' | 'key'>, b: Pick<ExecutionNode, 'settledAt' | 'key'>): number {
  return b.settledAt - a.settledAt || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
}

function compareExecutionNodes(a: ExecutionNode<ExecutionConversation>, b: ExecutionNode<ExecutionConversation>): number {
  const bucketDiff = executionListSortBucket(a.aggregated.status) - executionListSortBucket(b.aggregated.status)
  if (bucketDiff !== 0) return bucketDiff
  if (!isActiveExecutionStatus(a.aggregated.status)) return compareSettledTasks(a, b)
  const anchorDiff = creationAnchorOf(b) - creationAnchorOf(a)
  if (anchorDiff !== 0) return anchorDiff
  if (a.conversationId !== undefined && b.conversationId !== undefined) { if (a.conversationId !== b.conversationId) return a.conversationId - b.conversationId }
  else if (a.conversationId !== undefined) return -1
  else if (b.conversationId !== undefined) return 1
  const aId = a.run?.id ?? a.key, bId = b.run?.id ?? b.key
  return aId !== bId ? (aId < bId ? -1 : 1) : a.key < b.key ? -1 : a.key > b.key ? 1 : 0
}

function conversationNode<T extends ExecutionConversation>(
  idx: TreeIndex<T>,
  m: { convId: number; summary: T | undefined; run: WorkflowRunSummary; runNode?: WorkflowNodeState; label?: string; status: ExecutionStatus },
  ancestry: ReadonlySet<number>,
): ExecutionNode<T> {
  return finalizeNode({
    key: `conv:${m.convId}`, kind: 'agent', conversationId: m.convId, run: m.run, status: m.status,
    ...(m.summary ? { summary: m.summary } : {}), ...(m.runNode ? { runNode: m.runNode } : {}), ...(m.label !== undefined ? { label: m.label } : {}),
    updatedAt: m.run.updatedAt,
    children: childrenOf(idx, m.convId, new Set(ancestry).add(m.convId)),
  })
}

function childrenOf<T extends ExecutionConversation>(idx: TreeIndex<T>, conversationId: number, ancestry: ReadonlySet<number>): ExecutionNode<T>[] {
  const out: ExecutionNode<T>[] = []
  const dslClaimed = idx.dslClaimedByParent.get(conversationId)
  const subClaims = idx.subagentClaimsByParent.get(conversationId)
  if (subClaims) {
    for (const [convId, claimedRuns] of subClaims) {
      if (dslClaimed?.has(convId) || ancestry.has(convId)) continue
      const summary = idx.convById.get(convId)
      const bestRun = claimedRuns.reduce<WorkflowRunSummary | undefined>((best, r) => (!best || isStrongerOwner(r, best, summary?.parentToolCallId) ? r : best), undefined)
      if (!bestRun) continue
      const runNode = idx.foldedAttemptNodes.get(pairKey(bestRun.id, convId)) ?? bestRun.nodes?.find((n) => n.conversationId === convId) ?? bestRun.nodes?.[0]
      out.push(conversationNode(idx, { convId, summary, run: bestRun, ...(runNode ? { runNode } : {}), ...(runNode?.label !== undefined ? { label: runNode.label } : {}), status: statusFromConversation(summary, bestRun) }, ancestry))
    }
  }
  for (const run of idx.runsByParent.get(conversationId) ?? []) {
    if (run.resumedByRunId !== undefined) continue
    if (run.kind === 'subagent') {
      if (!idx.subagentClaimedRunIds.has(run.id)) {
        const first = run.nodes?.[0]
        out.push(finalizeNode({ key: `run:${run.id}`, kind: 'agent', run, ...(first ? { runNode: first } : {}), label: run.name, status: statusFromRun(run), updatedAt: run.updatedAt, children: [] }))
      }
      continue
    }
    const children = (run.nodes ?? []).map((node) => {
      const convId = node.conversationId
      if (convId === undefined || ancestry.has(convId)) return runNodeLeaf<T>(run, node)
      const owner = idx.dslConvOwner.get(convId)
      if (owner?.run !== run || owner.node !== node) return runNodeLeaf<T>(run, node)
      const summary = executionTurn(idx.convById.get(convId), node, run)
      return conversationNode(idx, { convId, summary, run, runNode: node, label: node.label, status: node.status === 'aborted' ? 'aborted' : statusFromConversation(summary, undefined, NODE_TO_TOOL_STATUS[node.status]) }, ancestry)
    })
    out.push(finalizeNode({ key: `run:${run.id}`, kind: 'workflow', run, label: run.name, status: statusFromRun(run), updatedAt: run.updatedAt, children }))
  }
  return out.sort(compareExecutionNodes)
}
