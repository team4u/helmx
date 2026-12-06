/**
 * Unified execution tree builder (rooted strictly in `runs`).
 *
 * One card = one child conversation. A resume attempt (`replayedFrom`) that claimed no conversation of
 * its own folds back into the conversation its original run claimed (`foldResumeAttempt`), so a failed
 * or in-flight attempt never surfaces as an extra empty card: `strongestOwner` makes the latest attempt
 * the card's run and the ordinary failure / running paths render it.
 */
import type { ConversationSummary } from '@helmx/protocol/browser'
import type { WorkflowNodeState, WorkflowRunSummary } from '../../contracts-types.js'
import {
  aggregateStatuses,
  executionListSortBucket,
  firstPositiveTimestamp,
  isActiveExecutionStatus,
  statusFromConversation,
  statusFromRun,
  statusFromRunNode,
  type ExecutionAggregate,
  type ExecutionNode,
  type ExecutionStatus,
} from './status-model.js'

function finalizeNode(node: Omit<ExecutionNode, 'aggregated'>): ExecutionNode {
  const selfCounts = !(node.children.length > 0 && node.kind === 'workflow')
  let total = selfCounts ? 1 : 0
  let done = selfCounts && node.status === 'done' ? 1 : 0
  let running = selfCounts && node.status === 'working' ? 1 : 0
  let blocked = selfCounts && node.status === 'blocked' ? 1 : 0
  let error = selfCounts && node.status === 'error' ? 1 : 0
  let aborted = selfCounts && node.status === 'aborted' ? 1 : 0
  const statuses: ExecutionStatus[] = [node.status]
  for (const child of node.children) {
    total += child.aggregated.total
    done += child.aggregated.done
    running += child.aggregated.running
    blocked += child.aggregated.blocked
    error += child.aggregated.error
    aborted += child.aggregated.aborted
    statuses.push(child.aggregated.status)
  }
  return {
    ...node,
    aggregated: { status: aggregateStatuses(statuses), total, done, running, blocked, error, aborted },
  }
}

export function aggregateExecutionNodes(nodes: ReadonlyArray<ExecutionNode>): ExecutionAggregate {
  let total = 0
  let done = 0
  let running = 0
  let blocked = 0
  let error = 0
  let aborted = 0
  const statuses: ExecutionStatus[] = []
  for (const n of nodes) {
    total += n.aggregated.total
    done += n.aggregated.done
    running += n.aggregated.running
    blocked += n.aggregated.blocked
    error += n.aggregated.error
    aborted += n.aggregated.aborted
    statuses.push(n.aggregated.status)
  }
  return { status: aggregateStatuses(statuses), total, done, running, blocked, error, aborted }
}

function isStrongerOwner(candidate: WorkflowRunSummary, current: WorkflowRunSummary, preferredCallId?: string): boolean {
  const cRun = candidate.status === 'running'
  const kRun = current.status === 'running'
  if (cRun !== kRun) return cRun
  if (candidate.createdAt !== current.createdAt) return candidate.createdAt > current.createdAt
  if (preferredCallId) {
    const cMatch = candidate.parentToolCallId === preferredCallId
    const kMatch = current.parentToolCallId === preferredCallId
    if (cMatch !== kMatch) return cMatch
  }
  return candidate.id > current.id
}

/** Leaf for an agent/action node that does not mount a conversation subtree. */
function runNodeLeaf(run: WorkflowRunSummary, node: WorkflowNodeState): ExecutionNode {
  return finalizeNode({
    key: `node:${run.id}:${node.id}`,
    kind: node.kind === 'action' ? 'action' : 'agent',
    ...(node.conversationId !== undefined ? { conversationId: node.conversationId } : {}),
    run,
    runNode: node,
    label: node.label,
    status: statusFromRunNode(node),
    updatedAt: run.updatedAt,
    children: [],
  })
}

export function buildLeafNodesForRun(run: WorkflowRunSummary): ExecutionNode[] {
  return (run.nodes ?? []).map((node) => runNodeLeaf(run, node))
}

export interface BuildExecutionTreeInput {
  rootConversationId: number
  conversations: ReadonlyArray<ConversationSummary>
  runs?: ReadonlyArray<WorkflowRunSummary>
}

/**
 * Lookup tables over all runs and conversations: which conversation spawned what, which run owns
 * which conversation, and which subagent runs claimed their children.
 */
interface ExecutionTreeIndex {
  convById: Map<number, ConversationSummary>
  convByParentCall: Map<string, ConversationSummary>
  runsByParent: Map<number, WorkflowRunSummary[]>
  /** Per conversation, the strongest DSL run that mounted it (only that run may grow its subtree). */
  dslConvOwner: Map<number, WorkflowRunSummary>
  dslClaimedByParent: Map<number, Set<number>>
  subagentClaimsByParent: Map<number, Map<number, WorkflowRunSummary[]>>
  subagentClaimedRunIds: Set<string>
  /** Conversations each claimed `kind: 'subagent'` run owns, keyed by run id (fold source for resume attempts). */
  subagentClaimsByRunId: Map<string, { run: WorkflowRunSummary; ownerConvId: number; convIds: number[] }>
  /** Display node per folded resume attempt (`${runId}\0${convId}`): the attempt's own node re-pointed at the conversation. */
  foldedAttemptNodes: Map<string, WorkflowNodeState>
}

const parentCallKey = (conversationId: number, toolCallId: string): string => `${conversationId}\0${toolCallId}`

function indexExecutionTree(
  conversations: ReadonlyArray<ConversationSummary>,
  runs: ReadonlyArray<WorkflowRunSummary>,
): ExecutionTreeIndex {
  const index: ExecutionTreeIndex = {
    convById: new Map<number, ConversationSummary>(),
    convByParentCall: new Map<string, ConversationSummary>(),
    runsByParent: new Map<number, WorkflowRunSummary[]>(),
    dslConvOwner: new Map<number, WorkflowRunSummary>(),
    dslClaimedByParent: new Map<number, Set<number>>(),
    subagentClaimsByParent: new Map<number, Map<number, WorkflowRunSummary[]>>(),
    subagentClaimedRunIds: new Set<string>(),
    subagentClaimsByRunId: new Map(),
    foldedAttemptNodes: new Map(),
  }
  for (const c of conversations) {
    index.convById.set(c.id, c)
    if (c.parentConversationId !== undefined && c.parentToolCallId) {
      index.convByParentCall.set(parentCallKey(c.parentConversationId, c.parentToolCallId), c)
    }
  }
  const seenRunIds = new Set<string>()
  const subagentRuns: WorkflowRunSummary[] = []
  for (const run of runs) {
    if (seenRunIds.has(run.id)) continue
    seenRunIds.add(run.id)
    const ownerConvId = run.conversationId ?? run.carrierConversationId
    if (ownerConvId === undefined) continue
    const bucket = index.runsByParent.get(ownerConvId)
    if (bucket) bucket.push(run)
    else index.runsByParent.set(ownerConvId, [run])
    if (run.kind === 'subagent') {
      subagentRuns.push(run)
      indexSubagentRun(index, run, ownerConvId)
    } else indexDslRun(index, run, ownerConvId)
  }
  // Second pass: an attempt may precede its original run in `runs`, so fold only once every claim is indexed.
  for (const run of subagentRuns) foldResumeAttempt(index, run)
  return index
}

/** A `kind: 'subagent'` run claims the conversations its nodes spawned (or, failing that, its parent tool call's child). */
function indexSubagentRun(index: ExecutionTreeIndex, run: WorkflowRunSummary, ownerConvId: number): void {
  const nodes = run.nodes ?? []
  const claimedIds = nodes.map((n) => n.conversationId).filter((id): id is number => id !== undefined)
  if (claimedIds.length === 0 && nodes.every((n) => n.executionId === undefined) && run.parentToolCallId) {
    const byCall = index.convByParentCall.get(parentCallKey(ownerConvId, run.parentToolCallId))
    if (byCall !== undefined) claimedIds.push(byCall.id)
  }
  if (claimedIds.length === 0) return

  index.subagentClaimedRunIds.add(run.id)
  index.subagentClaimsByRunId.set(run.id, { run, ownerConvId, convIds: claimedIds })
  let byConv = index.subagentClaimsByParent.get(ownerConvId)
  if (byConv === undefined) {
    byConv = new Map()
    index.subagentClaimsByParent.set(ownerConvId, byConv)
  }
  for (const id of claimedIds) {
    const list = byConv.get(id)
    if (list) list.push(run)
    else byConv.set(id, [run])
  }
}

/**
 * A resume attempt (`replayedFrom`) that claimed no conversation of its own (e.g. `[subagent_in_use]`
 * when the child already has an active run) folds back into the conversation(s) its original run claimed:
 * the attempt becomes a claimer there carrying a display node — its own node re-pointed at the
 * conversation, inheriting the original node's `worktree` / `executionId` when it has none. From then
 * on the card is driven purely by ownership: `strongestOwner` prefers a running attempt, else the
 * newest, so an in-flight attempt keeps the card running and a failed one shows as the card's own
 * failure (status light, live error line, expanded error) with `#id`, ↗ and changes intact.
 * Without a claimed original the attempt stays an unclaimed leaf (`unclaimedSubagentRunNode`).
 */
function foldResumeAttempt(index: ExecutionTreeIndex, attempt: WorkflowRunSummary): void {
  if (attempt.replayedFrom === undefined || index.subagentClaimedRunIds.has(attempt.id)) return
  const attemptNode = attempt.nodes?.[0]
  const claim = index.subagentClaimsByRunId.get(attempt.replayedFrom)
  if (attemptNode === undefined || claim === undefined) return
  let byConv = index.subagentClaimsByParent.get(claim.ownerConvId)
  if (byConv === undefined) {
    byConv = new Map()
    index.subagentClaimsByParent.set(claim.ownerConvId, byConv)
  }
  for (const convId of claim.convIds) {
    const originalNode = claim.run.nodes?.find((n) => n.conversationId === convId) ?? claim.run.nodes?.[0]
    const worktree = attemptNode.worktree ?? originalNode?.worktree
    const executionId = attemptNode.executionId ?? originalNode?.executionId
    index.foldedAttemptNodes.set(`${attempt.id}\0${convId}`, {
      ...attemptNode,
      conversationId: convId,
      ...(worktree !== undefined ? { worktree } : {}),
      ...(executionId !== undefined ? { executionId } : {}),
    })
    const list = byConv.get(convId)
    if (list) list.push(attempt)
    else byConv.set(convId, [attempt])
  }
  index.subagentClaimedRunIds.add(attempt.id)
}

/** A DSL run claims every conversation its nodes mounted; the strongest run among claimers owns the subtree. */
function indexDslRun(index: ExecutionTreeIndex, run: WorkflowRunSummary, ownerConvId: number): void {
  let claimed = index.dslClaimedByParent.get(ownerConvId)
  if (claimed === undefined) {
    claimed = new Set()
    index.dslClaimedByParent.set(ownerConvId, claimed)
  }
  for (const node of run.nodes ?? []) {
    if (node.conversationId === undefined) continue
    claimed.add(node.conversationId)
    const prev = index.dslConvOwner.get(node.conversationId)
    if (prev === undefined || isStrongerOwner(run, prev)) {
      index.dslConvOwner.set(node.conversationId, run)
    }
  }
}

export function buildExecutionTree(input: BuildExecutionTreeInput): ExecutionNode[] {
  const { rootConversationId, conversations, runs = [] } = input
  if (runs.length === 0) return []
  const index = indexExecutionTree(conversations, runs)
  return childrenOf(index, rootConversationId, new Set([rootConversationId]))
}

/**
 * Immutable creation anchor of a tree node. Conversation-mounted nodes prefer `summary.createdAt`
 * (the conversation only exists on nodes that carry a `conversationId`); nodes without a conversation
 * (DSL runs, unclaimed subagent runs, action leaves) anchor on `run.createdAt` / `runNode.startedAt`.
 */
function creationAnchorOf(node: ExecutionNode): number {
  return firstPositiveTimestamp(node.summary?.createdAt, node.run?.createdAt, node.runNode?.startedAt) ?? 0
}

/**
 * Transitive total order on immutable attributes only (never `updatedAt`), equivalent to sorting by the tuple
 * (creation anchor asc, conversation-backed before run-only, conversationId asc, run.id asc, key asc).
 * Oldest-first matches the active tray and sidebar direct-children order.
 */
function compareByCreationAnchor(a: ExecutionNode, b: ExecutionNode): number {
  const anchorDiff = creationAnchorOf(a) - creationAnchorOf(b)
  if (anchorDiff !== 0) return anchorDiff
  if (a.conversationId !== undefined && b.conversationId !== undefined) {
    if (a.conversationId !== b.conversationId) return a.conversationId - b.conversationId
  } else if (a.conversationId !== undefined) {
    return -1
  } else if (b.conversationId !== undefined) {
    return 1
  }
  const aId = a.run?.id ?? a.key
  const bId = b.run?.id ?? b.key
  if (aId !== bId) return aId < bId ? -1 : 1
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0
}

/**
 * Sibling order: `blocked` > `working` > settled (bucket by aggregated status).
 * Active rows must not follow `updatedAt` — a working subagent bumps it on every event and would keep
 * jumping — so they sit at their creation anchor (oldest first, like the active tray). Settled rows keep
 * recency (`updatedAt` desc) and fall back to the same anchor tie-break. The Runs-list ordering is a
 * separate, deliberately different comparator in `status-model.ts`.
 */
function compareExecutionNodes(a: ExecutionNode, b: ExecutionNode): number {
  const bucketDiff = executionListSortBucket(a.aggregated.status) - executionListSortBucket(b.aggregated.status)
  if (bucketDiff !== 0) return bucketDiff
  if (!isActiveExecutionStatus(a.aggregated.status) && a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt
  return compareByCreationAnchor(a, b)
}

function sortExecutionNodes(nodes: ExecutionNode[]): ExecutionNode[] {
  return nodes.sort(compareExecutionNodes)
}

/** Children of a conversation: claimed native subagent conversations first, then the runs it started. */
function childrenOf(index: ExecutionTreeIndex, conversationId: number, ancestry: ReadonlySet<number>): ExecutionNode[] {
  const out = claimedSubagentConversationNodes(index, conversationId, ancestry)
  const dslClaimed = index.dslClaimedByParent.get(conversationId)
  for (const run of index.runsByParent.get(conversationId) ?? []) {
    if (run.kind === 'subagent') {
      if (!index.subagentClaimedRunIds.has(run.id)) out.push(unclaimedSubagentRunNode(run))
      continue
    }
    out.push(dslRunNode(index, run, ancestry, dslClaimed))
  }
  return sortExecutionNodes(out)
}

/** Native subagent conversations claimed by `kind: 'subagent'` runs of this conversation (each gets its own subtree). */
function claimedSubagentConversationNodes(
  index: ExecutionTreeIndex,
  conversationId: number,
  ancestry: ReadonlySet<number>,
): ExecutionNode[] {
  const subClaims = index.subagentClaimsByParent.get(conversationId)
  if (subClaims === undefined) return []
  const dslClaimed = index.dslClaimedByParent.get(conversationId)
  const out: ExecutionNode[] = []
  for (const [convId, claimedRuns] of subClaims) {
    if (dslClaimed?.has(convId) === true || ancestry.has(convId)) continue
    const summary = index.convById.get(convId)
    const bestRun = strongestOwner(claimedRuns, summary?.parentToolCallId)
    if (bestRun === undefined) continue
    out.push(claimedSubagentConversationNode(index, { convId, summary, run: bestRun }, ancestry))
  }
  return out
}

function strongestOwner(runs: ReadonlyArray<WorkflowRunSummary>, preferredCallId: string | undefined): WorkflowRunSummary | undefined {
  let bestRun: WorkflowRunSummary | undefined
  for (const candidate of runs) {
    if (bestRun === undefined || isStrongerOwner(candidate, bestRun, preferredCallId)) bestRun = candidate
  }
  return bestRun
}

/** A `kind: 'subagent'` run's claim on one conversation it spawned. */
interface ClaimedConversation {
  convId: number
  summary: ConversationSummary | undefined
  run: WorkflowRunSummary
}

/** The run node that matches the claimed conversation (else its first node) labels the subtree. */
function claimedSubagentConversationNode(
  index: ExecutionTreeIndex,
  claim: ClaimedConversation,
  ancestry: ReadonlySet<number>,
): ExecutionNode {
  const { convId, summary, run } = claim
  const runNode =
    index.foldedAttemptNodes.get(`${run.id}\0${convId}`) ??
    run.nodes?.find((n) => n.conversationId === convId) ??
    run.nodes?.[0]
  return conversationNode(
    index,
    {
      convId,
      summary,
      run,
      ...(runNode !== undefined ? { runNode } : {}),
      ...(runNode?.label !== undefined ? { label: runNode.label } : {}),
      status: statusFromConversation(summary, run),
    },
    ancestry,
  )
}

/** A `kind: 'subagent'` run that claimed no conversation becomes a single leaf under its parent. */
function unclaimedSubagentRunNode(run: WorkflowRunSummary): ExecutionNode {
  const firstNode = run.nodes?.[0]
  return finalizeNode({
    key: `run:${run.id}`,
    kind: 'agent',
    run,
    ...(firstNode !== undefined ? { runNode: firstNode } : {}),
    label: run.name,
    status: statusFromRun(run),
    updatedAt: run.updatedAt,
    children: [],
  })
}

/** A conversation mounted under `run` by `runNode` (when given), rendered with its nested children. */
interface ConversationMount {
  convId: number
  summary: ConversationSummary | undefined
  run: WorkflowRunSummary
  runNode?: WorkflowNodeState
  label?: string
  status: ExecutionStatus
}

function conversationNode(index: ExecutionTreeIndex, mount: ConversationMount, ancestry: ReadonlySet<number>): ExecutionNode {
  const { convId, summary, run, runNode, label, status } = mount
  return finalizeNode({
    key: `conv:${convId}`,
    kind: 'agent',
    conversationId: convId,
    ...(summary !== undefined ? { summary } : {}),
    run,
    ...(runNode !== undefined ? { runNode } : {}),
    ...(label !== undefined ? { label } : {}),
    status,
    updatedAt: Math.max(summary?.updatedAt ?? 0, run.updatedAt),
    children: childrenOf(index, convId, new Set(ancestry).add(convId)),
  })
}

function dslRunNode(
  index: ExecutionTreeIndex,
  run: WorkflowRunSummary,
  ancestry: ReadonlySet<number>,
  dslClaimed: Set<number> | undefined,
): ExecutionNode {
  // Only the first node of this run that mounts a conversation grows its subtree; later nodes stay leaves.
  const mount: DslMountContext = { ancestry, dslClaimed, mountedConvIds: new Set() }
  const children = (run.nodes ?? []).map((node) => dslRunChildNode(index, run, node, mount))
  return finalizeNode({
    key: `run:${run.id}`,
    kind: 'workflow',
    run,
    label: run.name,
    status: statusFromRun(run),
    updatedAt: run.updatedAt,
    children,
  })
}

interface DslMountContext {
  ancestry: ReadonlySet<number>
  dslClaimed: Set<number> | undefined
  mountedConvIds: Set<number>
}

function dslRunChildNode(index: ExecutionTreeIndex, run: WorkflowRunSummary, node: WorkflowNodeState, mount: DslMountContext): ExecutionNode {
  const convId = node.conversationId
  const mountsSubtree =
    convId !== undefined &&
    !mount.ancestry.has(convId) &&
    index.dslConvOwner.get(convId) === run &&
    !mount.mountedConvIds.has(convId)
  if (!mountsSubtree) return runNodeLeaf(run, node)
  mount.mountedConvIds.add(convId)
  const summary = index.convById.get(convId)
  return conversationNode(
    index,
    {
      convId,
      summary,
      run,
      runNode: node,
      label: node.label,
      status: node.status === 'aborted' ? 'aborted' : statusFromConversation(summary, undefined, toolStatusOf(node.status)),
    },
    mount.ancestry,
  )
}

/** Maps a node's run status onto the tool-call status the conversation status model expects. */
function toolStatusOf(status: WorkflowNodeState['status']): 'running' | 'done' | 'error' | 'unknown' {
  if (status === 'running') return 'running'
  if (status === 'failed') return 'error'
  if (status === 'done') return 'done'
  return 'unknown'
}
