import { createHash } from 'node:crypto'
import { HelmxError, matchesSearchQuery, type ConversationSummary } from '@helmx/protocol'
import type { WorkflowRunSummary } from '../contracts-types.js'
import { getConversationOrUndefined, type ConversationReader } from '../shared-helpers.js'
import { executionListSortBucket, isActiveExecutionStatus, resolveRunDisplayStatus, type ExecutionConversation, type ExecutionNode, type WorkflowTaskNode } from './execution-status.js'
import { buildExecutionTree, type BuildExecutionTreeInput } from './execution-tree.js'

interface PagePosition { bucket: number; time: number; key: string }

export function compareRunPagePositions(a: PagePosition, b: PagePosition): number {
  return a.bucket - b.bucket || b.time - a.time || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
}

export const runPageFingerprint = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('base64url')

function decodePosition(cursor: string, scope: string): PagePosition {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    if (Array.isArray(value) && value.length === 4 && value[0] === scope &&
        Number.isSafeInteger(value[1]) && value[1] >= 0 && value[1] <= 2 &&
        Number.isSafeInteger(value[2]) && value[2] >= 0 && typeof value[3] === 'string' && value[3] !== '') {
      return { bucket: value[1], time: value[2], key: value[3] }
    }
  } catch { /* Invalid encodings and incompatible scopes share the same error. */ }
  throw new HelmxError('validation_error', '无效的工作流分页游标或查询范围已变更', 400)
}

export function selectRunPage<T>(ordered: readonly T[], getPosition: (row: T) => PagePosition, options: {
  limit: number; scope: string; before?: string; take?: (row: T) => boolean
}) {
  const { limit, scope, before, take } = options
  const position = before === undefined ? undefined : decodePosition(before, scope)
  const start = position === undefined ? 0 : ordered.findIndex(row => compareRunPagePositions(getPosition(row), position) > 0)
  const rows: T[] = []
  if (start >= 0) {
    for (const row of ordered.slice(start, start + limit)) {
      if (take !== undefined && !take(row)) break
      rows.push(row)
    }
  }
  const last = rows.at(-1)
  const next = last !== undefined && start + rows.length < ordered.length ? getPosition(last) : undefined
  const nextCursor = next === undefined ? undefined : Buffer.from(JSON.stringify([scope, next.bucket, next.time, next.key])).toString('base64url')
  return { rows, nextCursor }
}

type RunState = Pick<ConversationSummary, 'status' | 'pendingAskCount' | 'runStartedAt' | 'pendingAskSince'>

/** Per query, let resolveRunDisplayStatus decide which carriers and nodes need a live read. */
export class RunConversationStates extends Map<number, RunState> {
  constructor(private readonly reader: ConversationReader) { super() }

  override get(id: number) {
    if (!this.has(id)) {
      const c = getConversationOrUndefined(this.reader, id)
      if (c) this.set(id, { status: c.status, pendingAskCount: c.pendingAskCount, runStartedAt: c.runStartedAt, pendingAskSince: c.pendingAskSince })
    }
    return super.get(id)
  }
}

export function workflowRunPosition(run: WorkflowRunSummary, conversations?: ReadonlyMap<number, RunState>): PagePosition {
  if (conversations === undefined) return { bucket: 0, time: run.createdAt, key: run.id }
  const status = resolveRunDisplayStatus(run, conversations)
  return { bucket: executionListSortBucket(status), time: isActiveExecutionStatus(status) ? run.createdAt : run.settledAt ?? run.updatedAt, key: run.id }
}

export function workflowRunMatchesQuery(run: WorkflowRunSummary, query: string): boolean {
  return matchesSearchQuery([
    run.id, run.name, run.savedName, run.presetId, run.presetName, run.error, run.status, run.cwd, run.nodeId, run.profileId,
    run.skillSource ? `${run.skillSource.skillId}/${run.skillSource.path}` : undefined,
    run.conversationId !== undefined ? `#${run.conversationId}` : undefined,
  ], query)
}

type IndexedTask = ExecutionNode<ExecutionConversation>

function taskPosition(node: IndexedTask): PagePosition {
  return { bucket: 0, time: node.settledAt, key: node.key }
}

function findFocusedTask(tree: IndexedTask[], runs: readonly WorkflowRunSummary[], runId: string): IndexedTask | undefined {
  const contains = (node: IndexedTask, id: string): boolean => node.run?.id === id || node.children.some(child => contains(child, id))
  const byId = new Map(runs.map(run => [run.id, run]))
  const seen = new Set<string>()
  for (let id: string | undefined = runId; id !== undefined && !seen.has(id); id = byId.get(id)?.resumedByRunId) {
    seen.add(id)
    const target = id
    const task = tree.find(root => contains(root, target))
    if (task !== undefined) return task
  }
  return undefined
}

const MAX_TASK_HISTORY_PAGE_BYTES = 1_536 * 1024

function historyTaskVersion(task: IndexedTask): unknown {
  return [task.key, task.status, task.run?.id, task.settledAt, task.updatedAt, task.children.map(historyTaskVersion)]
}

export function indexWorkflowTasks(input: BuildExecutionTreeInput<ExecutionConversation>) {
  const tree = buildExecutionTree(input)
  const history = tree.filter(node => !isActiveExecutionStatus(node.aggregated.status))
  // Active progress does not change the page boundary.
  const version = runPageFingerprint(tree.map(task => isActiveExecutionStatus(task.aggregated.status)
    ? [task.key, task.aggregated.status, task.run?.id] : historyTaskVersion(task)))
  return { rootConversationId: input.rootConversationId, tree, history, version, runs: input.runs ?? [] }
}

export function workflowTaskPage(index: ReturnType<typeof indexWorkflowTasks>, limit: number, before?: string, focusRunId?: string) {
  const { tree, history, version } = index
  const tasks: WorkflowTaskNode[] = []
  const runs = new Map<string, WorkflowRunSummary>()
  const encode = ({ summary: _summary, run, runNode, children, ...node }: IndexedTask, affectedRuns: Map<string, WorkflowRunSummary>): WorkflowTaskNode => {
    if (run !== undefined && !runs.has(run.id)) affectedRuns.set(run.id, run)
    const nodeIndex = runNode === undefined ? -1 : run?.nodes?.indexOf(runNode) ?? -1
    return {
      ...node, ...(run !== undefined ? { runId: run.id } : {}),
      ...(nodeIndex >= 0 ? { nodeIndex } : runNode !== undefined ? { runNode } : {}),
      children: children.map(child => encode(child, affectedRuns)),
    }
  }
  if (before === undefined) {
    for (const node of tree) if (isActiveExecutionStatus(node.aggregated.status)) tasks.push(encode(node, runs))
  }
  let historyBytes = 0
  const { rows, nextCursor } = selectRunPage(history, taskPosition, {
    limit, before, scope: `tasks:${index.rootConversationId}`,
    take(node) {
      const added = new Map<string, WorkflowRunSummary>()
      const task = encode(node, added)
      const bytes = Buffer.byteLength(JSON.stringify([task, ...added.values()]), 'utf8')
      // A single large task still fits on its own page. Its descendants stay together.
      if (historyBytes > 0 && historyBytes + bytes > MAX_TASK_HISTORY_PAGE_BYTES) return false
      historyBytes += bytes
      tasks.push(task)
      for (const [id, run] of added) runs.set(id, run)
      return true
    },
  })
  const focus = before === undefined && focusRunId !== undefined ? findFocusedTask(tree, index.runs, focusRunId) : undefined
  const focusedTask = focus !== undefined && !rows.includes(focus) && !isActiveExecutionStatus(focus.aggregated.status) ? encode(focus, runs) : undefined
  return { tasks, focusedTask, focusKey: focus?.key, runs: [...runs.values()], total: tree.length, nextCursor, version }
}
