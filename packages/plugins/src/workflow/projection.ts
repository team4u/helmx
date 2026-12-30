/**
 * builtin:workflow run 投影与会话分片文档（真增量 O(depth) 重投影）。
 */
import { createHash } from 'node:crypto'
import {
  errorMessageOf,
  HelmxError,
  type ConversationSummary,
  type LocalizedText,
  type PluginDocHandle,
  type PluginSessionDocHandle,
  type ScreenActivityItem,
} from '@helmx/protocol'
import { getConversationOrUndefined } from '../shared-helpers.js'
import { isResumableFailedRun, resolveRunDisplayStatus, type ExecutionConversation } from './execution-status.js'
import { indexWorkflowTasks, RunConversationStates, workflowTaskPage } from './run-pages.js'
import { matchWorkflowChildLink, type WorkflowChildLink, type WorkflowChildLinkQuery, type WorkflowTaskScope } from './task-scope.js'
import { shouldNotifyStandaloneSettlement } from './standalone-notify.js'
import type { WorkflowRunSessionDocState, WorkflowRunSummary, WorkflowRunsSignalDocState } from '../contracts.js'
import {
  compactObj,
  formatResultPreview,
  compactRunPresentation,
  slimNodeForHeader,
  truncateText,
} from './runs/run-repository.js'

export const MAX_PROJECTED_RUNS_PER_CONVERSATION = 100
export const MAX_RUNS_SHARD_BYTES = 1_536 * 1024
export const MAX_RUN_BADGE_ENTRIES = 200
const MAX_TASK_INDEXES = 8
const MAX_RETAINED_TASK_INDEX_ITEMS = 512

const RUNS_SIGNAL_THROTTLE_MS = 1_000
const MAX_UNREAD_STANDALONE_RUNS = 50
const MAX_WORKFLOW_ACTIVITY_ITEMS = 50
const ACTIVITY_SUBTITLE_MAX_CHARS = 120
const ERROR_PREVIEW_MAX_CHARS = 1024
const RUNS_SHARD_WRAPPER_BYTES = Buffer.byteLength('{"runs":[]}', 'utf8')

const isLifecycleTeardownError = (err: unknown): boolean =>
  err instanceof HelmxError &&
  (err.code === 'plugin_disabled' || err.code === 'plugin_context_expired' || err.code === 'plugin_host_disposed')

const isDeletedConversationError = (err: unknown): boolean => err instanceof HelmxError && err.code === 'not_found'

const WORKFLOW_ACTIVITY_LABELS = {
  blocked: { en: 'Awaiting approval', 'zh-CN': '等待审批' },
  working: { en: 'Running', 'zh-CN': '运行中' },
  failed: { en: 'Failed', 'zh-CN': '执行失败' },
  done: { en: 'Completed', 'zh-CN': '已完成' },
} as const satisfies Record<'blocked' | 'working' | 'failed' | 'done', LocalizedText>

export interface WorkflowLocalizedBadgeEntry {
  count: number
  tone: 'accent' | 'warn' | 'neutral'
  footerText?: LocalizedText
}

export interface WorkflowLocalizedBadgesDocState {
  byConversation: Record<string, WorkflowLocalizedBadgeEntry>
}

export interface RunsProjection {
  sync(): void
  taskPage(conversationId: number, limit: number, before?: string, focusRunId?: string): ReturnType<typeof workflowTaskPage> & { resumableCount: number; scope: WorkflowTaskScope }
  childLinks(conversationId: number, pairs: readonly WorkflowChildLinkQuery[]): { links: WorkflowChildLink[]; scope: WorkflowTaskScope }
  upsertRun(run: WorkflowRunSummary, event?: 'settled'): void
  beginStopping(): void
  isStopping(): boolean
  refreshRunsSignal(): void
  markStandaloneRunRead(runId: string): number
  markAllStandaloneRunsRead(visible: (id: string) => boolean): number
  upsertConversation(conversation: ConversationSummary): void
  reprojectOnConversationDeleted(deletedConversationId: number, purgedRunIds?: readonly string[]): void
}

export function slimProjectedRun(run: WorkflowRunSummary): WorkflowRunSummary {
  const { result, liveOutput: _output, args: _args, argsRedacted: _argsRedacted, ...rest } = run
  const hasResult = result !== undefined || run.hasResult === true
  const preview = run.resultPreview ?? (result !== undefined ? formatResultPreview(result) : undefined)
  const resultPreview = hasResult && preview !== '' ? preview : undefined
  return compactObj({ ...rest, ...compactRunPresentation({ ...rest, resultPreview }, ERROR_PREVIEW_MAX_CHARS), hasResult })
}

export function enforceRunsShardByteBudget(
  runs: WorkflowRunSummary[],
  maxBytes = MAX_RUNS_SHARD_BYTES,
): { runs: WorkflowRunSummary[]; json: string } {
  const items = runs.map((run) => {
    const json = JSON.stringify(run) ?? 'null'
    return { run, json, bytes: Buffer.byteLength(json, 'utf8') }
  })
  let sum = items.reduce((acc, item) => acc + item.bytes, 0)
  const totalBytes = () => RUNS_SHARD_WRAPPER_BYTES + sum + Math.max(0, items.length - 1)
  const resync = (item: (typeof items)[number]): void => {
    item.json = JSON.stringify(item.run)
    const next = Buffer.byteLength(item.json, 'utf8')
    sum += next - item.bytes
    item.bytes = next
  }
  const assemble = () => ({ runs: items.map((i) => i.run), json: `{"runs":[${items.map((i) => i.json).join(',')}]}` })

  if (totalBytes() <= maxBytes) return assemble()
  for (let i = items.length - 1; i >= 0 && totalBytes() > maxBytes; i--) {
    if (items[i]!.run.status !== 'running') {
      sum -= items[i]!.bytes
      items.splice(i, 1)
    }
  }
  if (totalBytes() <= maxBytes) return assemble()
  for (const item of items) item.run = { ...item.run }
  for (let i = items.length - 1; i >= 0 && totalBytes() > maxBytes; i--) {
    const r = items[i]!.run
    delete r.progress
    if (r.nodes !== undefined && r.nodes.length > 16) r.nodes = r.nodes.slice(-16)
    resync(items[i]!)
  }
  for (let i = items.length - 1; i >= 0 && totalBytes() > maxBytes; i--) {
    delete items[i]!.run.nodes
    resync(items[i]!)
  }
  while (items.length > 0 && totalBytes() > maxBytes) sum -= items.pop()!.bytes
  return assemble()
}

function selectProjectedRuns(convRuns: WorkflowRunSummary[]): WorkflowRunSummary[] {
  if (convRuns.length <= MAX_PROJECTED_RUNS_PER_CONVERSATION) return convRuns
  const running = convRuns.filter((r) => r.status === 'running')
  if (running.length >= MAX_PROJECTED_RUNS_PER_CONVERSATION) return running.slice(0, MAX_PROJECTED_RUNS_PER_CONVERSATION)
  const terminals = convRuns.filter((r) => r.status !== 'running').slice(0, MAX_PROJECTED_RUNS_PER_CONVERSATION - running.length)
  return [...running, ...terminals].sort((a, b) => b.createdAt - a.createdAt)
}

interface BadgeRun {
  id: string
  tone: WorkflowLocalizedBadgeEntry['tone']
  updatedAt: number
}

function badgeRun(run: WorkflowRunSummary): BadgeRun {
  const tone = run.status === 'running' ? 'accent' : run.status === 'failed' && run.resumedByRunId === undefined ? 'warn' : 'neutral'
  // Progress updates don't change a running badge's priority.
  return { id: run.id, tone, updatedAt: tone === 'accent' ? run.createdAt : Math.max(run.updatedAt, run.createdAt) }
}

interface RankedBadge {
  id: number
  entry: WorkflowLocalizedBadgeEntry
  updatedAt: number
}

const badgePriority = { accent: 0, warn: 1, neutral: 2 }
const compareBadges = (a: RankedBadge, b: RankedBadge) =>
  badgePriority[a.entry.tone] - badgePriority[b.entry.tone] || b.updatedAt - a.updatedAt || b.id - a.id

function badgeDoc(badges: RankedBadge[]): WorkflowLocalizedBadgesDocState {
  return { byConversation: Object.fromEntries(badges.slice(0, MAX_RUN_BADGE_ENTRIES).map(({ id, entry }) => [id, entry])) }
}

function computeBadge(id: number, runs: BadgeRun[], visible?: (id: string) => boolean): RankedBadge | undefined {
  let count = 0, running = 0, failed = 0, updatedAt = 0
  for (const run of runs) {
    if (visible && !visible(run.id)) continue
    count++
    updatedAt = Math.max(updatedAt, run.updatedAt)
    if (run.tone === 'accent') running++
    else if (run.tone === 'warn') failed++
  }
  if (!count) return undefined
  const entry: WorkflowLocalizedBadgeEntry = { count, tone: running ? 'accent' : failed ? 'warn' : 'neutral' }
  if (running || failed) {
    entry.footerText = {
      en: [running > 0 ? `${running} running` : '', failed > 0 ? `${failed} failed` : ''].filter(Boolean).join(' · '),
      'zh-CN': [running > 0 ? `${running} 运行中` : '', failed > 0 ? `${failed} 失败` : ''].filter(Boolean).join(' · '),
    }
  }
  return { id, entry, updatedAt }
}

// The provider snapshot travels through the replay ring. Bound runs have no activity item.
export interface RunsSignalSnapshot extends WorkflowRunsSignalDocState {
  boundRunningIds?: string[]
}

type RunsSignalState = Omit<RunsSignalSnapshot, 'rev' | 'updatedAt'>

const compareRunsDesc = (a: WorkflowRunSummary, b: WorkflowRunSummary): number => b.createdAt - a.createdAt || a.id.localeCompare(b.id)

function buildStandaloneActivityItem(run: WorkflowRunSummary, tone: 'blocked' | 'working' | 'failed' | 'done'): ScreenActivityItem {
  const nodeId = run.nodeId?.trim()
  const preview = tone === 'failed' ? run.error : tone === 'done' ? run.resultPreview : undefined
  const line = preview?.split(/\r?\n/).find(text => text.trim())?.trim()
  const subtitle = tone === 'blocked' || tone === 'working'
    ? nodeId && nodeId !== 'local' ? nodeId : undefined
    : line && truncateText(line, ACTIVITY_SUBTITLE_MAX_CHARS)
  const title = run.presetName?.trim() || run.name.trim() || run.id
  return compactObj({ id: run.id, title, subtitle, statusTone: tone, statusLabel: WORKFLOW_ACTIVITY_LABELS[tone] })
}

type TaskIndex = ReturnType<typeof indexWorkflowTasks>
type TaskChild = ExecutionConversation & { parentConversationId: number; pendingAskCount: 0 | 1 }

function taskChildOf(conversation: ConversationSummary): TaskChild | undefined {
  const { id, parentConversationId, parentToolCallId, createdAt, status, pendingAskCount, runStartedAt, pendingAskSince } = conversation
  return parentConversationId === undefined ? undefined : {
    id, parentConversationId, parentToolCallId, createdAt, status, runStartedAt, pendingAskSince, pendingAskCount: pendingAskCount > 0 ? 1 : 0,
  }
}

function linkFactsChanged(before: TaskChild | undefined, after: TaskChild | undefined): boolean {
  // A move changes the reachability of links further down the subtree as well.
  return before?.parentConversationId !== after?.parentConversationId || before?.parentToolCallId !== after?.parentToolCallId
}

function taskFactsChanged(before: TaskChild | undefined, after: TaskChild | undefined): boolean {
  return linkFactsChanged(before, after) || before?.createdAt !== after?.createdAt ||
    before?.runStartedAt !== after?.runStartedAt || before?.pendingAskSince !== after?.pendingAskSince ||
    before?.status !== after?.status || before?.pendingAskCount !== after?.pendingAskCount
}

function canRetainTaskIndex(index: TaskIndex): boolean {
  let remaining = MAX_RETAINED_TASK_INDEX_ITEMS - index.runs.length
  for (const run of index.runs) remaining -= run.nodes?.length ?? 0
  const count = (nodes: TaskIndex['tree']): boolean => {
    remaining -= nodes.length
    return remaining >= 0 && nodes.every(node => count(node.children))
  }
  return count(index.tree)
}

export function createRunsProjection(deps: {
  runsDoc: PluginSessionDocHandle<WorkflowRunSessionDocState>
  badgesDoc: PluginDocHandle<WorkflowLocalizedBadgesDocState>
  runsSignalDoc?: PluginDocHandle<RunsSignalSnapshot>
  taskScopeDoc: PluginSessionDocHandle<WorkflowTaskScope>
  listRuns: () => WorkflowRunSummary[]
  projectionOf?: (run: WorkflowRunSummary) => WorkflowRunSummary
  taskNodes: (run: WorkflowRunSummary) => WorkflowRunSummary['nodes']
  visitChildren: (visit: (child: ConversationSummary) => void) => void
  getConversation: (id: number) => ConversationSummary
}): RunsProjection & {
  visibleSignal(value: RunsSignalSnapshot, visible: (id: string) => boolean): WorkflowRunsSignalDocState
  visibleBadges(visible: (id: string) => boolean): WorkflowLocalizedBadgesDocState
} {
  const { runsDoc, badgesDoc, runsSignalDoc, taskScopeDoc } = deps

  let stopping = false
  let hydrated = false
  const runsById = new Map<string, WorkflowRunSummary>()
  let restoredTaskRuns = new WeakMap<WorkflowRunSummary, WorkflowRunSummary>()
  const taskIndexes = new Map<number, TaskIndex>()
  const directRunsByConv = new Map<number, Set<string>>()
  let taskChildrenById = new Map<number, TaskChild>()
  const childrenByConv = new Map<number, Set<number>>()
  let indexedTree = false

  let signalRev = 0
  let historyRev = 0
  let lastSignalCountsKey = ''
  let lastSignalAt = 0
  let signalTimer: ReturnType<typeof setTimeout> | undefined
  const runningIds = new Set<string>()
  const unreadStandaloneRunIds = new Set<string>()

  const writtenRunsDigestByConv = new Map<number, string>()
  type BadgeGroup = RankedBadge & { runs: BadgeRun[] }
  const badges = new Map<number, BadgeGroup>()
  let badgeOrder: BadgeGroup[] = []
  let badgesInitialized = false

  const clearSignalTimer = (): void => {
    if (signalTimer !== undefined) {
      clearTimeout(signalTimer)
      signalTimer = undefined
    }
  }

  const findConversation = (id: number) => getConversationOrUndefined(deps, id)

  function stopProjection(): void {
    stopping = true
    clearSignalTimer()
    taskIndexes.clear()
    taskChildrenById.clear()
    childrenByConv.clear()
    restoredTaskRuns = new WeakMap()
    runsById.clear()
    runningIds.clear()
    directRunsByConv.clear()
    writtenRunsDigestByConv.clear()
    badges.clear()
    badgeOrder = []
    unreadStandaloneRunIds.clear()
  }

  const isEligibleUnreadStandaloneRun = (run: WorkflowRunSummary | undefined): boolean =>
    run !== undefined && run.conversationId === undefined && run.resumedByRunId === undefined && (run.status === 'completed' || run.status === 'failed')

  function updateUnreadStandaloneRun(run: WorkflowRunSummary, settled: boolean): boolean {
    if (!isEligibleUnreadStandaloneRun(run)) return unreadStandaloneRunIds.delete(run.id)
    // Recovery can hydrate the terminal header before its first settlement event.
    if (!settled || !shouldNotifyStandaloneSettlement(run)) return false
    const had = unreadStandaloneRunIds.delete(run.id)
    unreadStandaloneRunIds.add(run.id)
    if (unreadStandaloneRunIds.size > MAX_UNREAD_STANDALONE_RUNS) {
      unreadStandaloneRunIds.delete(unreadStandaloneRunIds.values().next().value!)
    }
    return !had
  }

  const signalKeyOf = (state: RunsSignalState): string =>
    `${historyRev}:${JSON.stringify(state)}`

  function currentRunsSignalState(): RunsSignalState {
    const buckets: Record<keyof typeof WORKFLOW_ACTIVITY_LABELS, WorkflowRunSummary[]> = {
      blocked: [], working: [], failed: [], done: [],
    }
    const boundRunningIds: string[] = []
    const states = new RunConversationStates(deps)
    for (const id of runningIds) {
      const run = runsById.get(id)!
      if (run.conversationId !== undefined) {
        boundRunningIds.push(id)
        continue
      }
      const status = resolveRunDisplayStatus(restoredTaskRuns.get(run) ?? run, states)
      buckets[status === 'blocked' ? 'blocked' : 'working'].push(run)
    }
    for (const id of unreadStandaloneRunIds) {
      const run = runsById.get(id)!
      buckets[run.status === 'failed' ? 'failed' : 'done'].push(run)
    }
    const standaloneBlockedCount = buckets.blocked.length
    const standaloneRunningCount = standaloneBlockedCount + buckets.working.length
    const activityItems: ScreenActivityItem[] = []
    for (const tone of ['blocked', 'working', 'failed', 'done'] as const) {
      for (const run of buckets[tone].sort(compareRunsDesc)) {
        activityItems.push(buildStandaloneActivityItem(run, tone))
      }
    }
    return {
      runningCount: runningIds.size, standaloneRunningCount, boundRunningIds, activityItems,
      tone: standaloneBlockedCount > 0 ? 'warn' : standaloneRunningCount > 0 ? 'accent' : 'neutral',
    }
  }

  function writeSignalDoc(state: RunsSignalState): void {
    clearSignalTimer()
    if (stopping || runsSignalDoc === undefined) return
    const now = Date.now()
    signalRev += 1
    lastSignalCountsKey = signalKeyOf(state)
    lastSignalAt = now
    runsSignalDoc.set({ ...state, rev: signalRev, updatedAt: now })
  }

  function publishRunsSignal(immediate: boolean): void {
    if (stopping || runsSignalDoc === undefined) return
    const state = currentRunsSignalState()
    if (immediate || signalKeyOf(state) !== lastSignalCountsKey) {
      writeSignalDoc(state)
      return
    }
    if (state.runningCount === 0) return
    const elapsed = Date.now() - lastSignalAt
    if (elapsed >= RUNS_SIGNAL_THROTTLE_MS) {
      writeSignalDoc(state)
      return
    }
    if (signalTimer === undefined) {
      signalTimer = setTimeout(() => {
        signalTimer = undefined
        if (stopping) return
        try {
          writeSignalDoc(currentRunsSignalState())
        } catch (error) {
          if (isLifecycleTeardownError(error)) {
            stopProjection()
            return
          }
          throw error
        }
      }, RUNS_SIGNAL_THROTTLE_MS - elapsed)
      signalTimer.unref?.()
    }
  }

  function refreshRunsSignal(): void {
    if (stopping || runsSignalDoc === undefined) return
    const state = currentRunsSignalState()
    if (signalKeyOf(state) !== lastSignalCountsKey) writeSignalDoc(state)
  }

  function removeDirectRun(convId: number, runId: string): void {
    const set = directRunsByConv.get(convId)
    if (set !== undefined) {
      set.delete(runId)
      if (set.size === 0) directRunsByConv.delete(convId)
    }
  }

  function evictRunFromIndex(runId: string): void {
    unreadStandaloneRunIds.delete(runId)
    const existing = runsById.get(runId)
    if (existing === undefined) return
    runsById.delete(runId)
    runningIds.delete(runId)
    if (existing.conversationId !== undefined) removeDirectRun(existing.conversationId, runId)
  }

  function indexRun(run: WorkflowRunSummary): number | undefined {
    if (deps.projectionOf) run = deps.projectionOf(run)
    const prev = runsById.get(run.id)
    const prevConvId = prev !== undefined && prev.conversationId !== run.conversationId ? prev.conversationId : undefined
    if (prevConvId !== undefined) removeDirectRun(prevConvId, run.id)
    const projected = slimProjectedRun(run)
    runsById.set(run.id, projected)
    if (run.status === 'running') runningIds.add(run.id)
    else runningIds.delete(run.id)
    const prefix = projected.nodes?.length ?? 0
    if (run.nodes !== undefined && run.nodes.length > prefix) {
      restoredTaskRuns.set(projected, { ...projected, nodes: [
        ...(projected.nodes ?? []), ...run.nodes.slice(prefix).map(node => slimNodeForHeader(node)),
      ] })
    }
    if (run.conversationId !== undefined) {
      let set = directRunsByConv.get(run.conversationId)
      if (set === undefined) directRunsByConv.set(run.conversationId, (set = new Set()))
      set.add(run.id)
    }
    return prevConvId
  }

  function hydrateFromListRuns(): void {
    runsById.clear()
    runningIds.clear()
    directRunsByConv.clear()
    restoredTaskRuns = new WeakMap()
    for (const run of deps.listRuns()) indexRun(run)
    for (const runId of [...unreadStandaloneRunIds]) {
      if (!isEligibleUnreadStandaloneRun(runsById.get(runId))) unreadStandaloneRunIds.delete(runId)
    }
    hydrated = true
  }

  function addChild(parent: number | undefined, child: number): void {
    if (parent === undefined || parent === child) return
    let children = childrenByConv.get(parent)
    if (children === undefined) childrenByConv.set(parent, children = new Set())
    children.add(child)
  }

  function removeChild(parent: number | undefined, child: number): void {
    if (parent === undefined) return
    const children = childrenByConv.get(parent)
    if (children?.delete(child) && children.size === 0) childrenByConv.delete(parent)
  }

  function refreshConversationTree(): void {
    const previous = taskChildrenById
    const children = new Map<number, TaskChild>()
    deps.visitChildren(conversation => {
      const child = taskChildOf(conversation)
      if (child) children.set(child.id, child)
    })
    taskChildrenById = children
    childrenByConv.clear()
    for (const child of children.values()) addChild(child.parentConversationId, child.id)
    if (!indexedTree) {
      indexedTree = true
      return
    }
    const tasks = new Set<number | undefined>(), links = new Set<number | undefined>()
    const recordChange = (before: TaskChild | undefined, after: TaskChild | undefined) => {
      const parents = [before?.parentConversationId, after?.parentConversationId]
      if (taskFactsChanged(before, after)) for (const parent of parents) tasks.add(parent)
      if (linkFactsChanged(before, after)) for (const parent of parents) links.add(parent)
    }
    for (const [id, child] of children) recordChange(previous.get(id), child)
    for (const [id, child] of previous) if (!children.has(id)) recordChange(child, undefined)
    invalidateTasks(tasks, links)
  }

  function collectAncestors(ids: Iterable<number | undefined>): Set<number> {
    const targets = new Set<number>()
    for (const id of ids) {
      let current = id
      while (current !== undefined && !targets.has(current)) {
        const conversation = taskChildrenById.get(current) ?? findConversation(current)
        if (!conversation) break
        targets.add(current)
        current = conversation.parentConversationId
      }
    }
    return targets
  }

  function invalidateTasks(taskOrigins: Iterable<number | undefined>, linkOrigins: Iterable<number | undefined> = []): void {
    const tasks = collectAncestors(taskOrigins), links = collectAncestors(linkOrigins)
    for (const id of new Set([...tasks, ...links])) {
      if (tasks.has(id)) taskIndexes.delete(id)
      try {
        taskScopeDoc.update(id, state => ({ ...state, tasks: state.tasks + Number(tasks.has(id)), links: state.links + Number(links.has(id)) }))
      } catch (error) {
        // The durable conversation can disappear before the deletion event reaches this projection.
        if (!isDeletedConversationError(error)) throw error
      }
    }
  }

  function directRuns(id: number) {
    return Array.from(directRunsByConv.get(id) ?? [], key => runsById.get(key)!)
  }

  function collectSubtree(rootConvId: number): Set<number> {
    // Set iteration visits newly added children in breadth-first order and terminates on cycles.
    const subtree = new Set([rootConvId])
    for (const id of subtree) {
      for (const child of childrenByConv.get(id) ?? []) subtree.add(child)
    }
    return subtree
  }

  function writeRunsShard(convId: number): void {
    const slimmed = selectProjectedRuns([...collectSubtree(convId)].flatMap(directRuns).sort(compareRunsDesc))
    const { runs: projectedRuns, json } = enforceRunsShardByteBudget(slimmed)
    const digest = `${json.length}:${createHash('sha256').update(json, 'utf8').digest('hex')}`
    if (writtenRunsDigestByConv.get(convId) === digest) return
    try {
      runsDoc.set(convId, { runs: projectedRuns })
      writtenRunsDigestByConv.set(convId, digest)
    } catch (error) {
      if (!isDeletedConversationError(error)) throw error
    }
  }

  function updateBadges(ids: Iterable<number>): void {
    let dirty = !badgesInitialized
    for (const id of ids) {
      if (!directRunsByConv.has(id) || !findConversation(id)) {
        if (badges.delete(id)) dirty = true
        continue
      }
      const runs = directRuns(id).map(badgeRun)
      const previous = badges.get(id)?.runs
      if (previous?.length === runs.length && previous.every((run, i) => {
        const next = runs[i]!
        return run.id === next.id && run.tone === next.tone && run.updatedAt === next.updatedAt
      })) continue
      badges.set(id, { ...computeBadge(id, runs)!, runs })
      dirty = true
    }
    if (!dirty) return
    badgesInitialized = true
    badgeOrder = [...badges.values()].sort(compareBadges)
    badgesDoc.set(badgeDoc(badgeOrder))
  }

  function deleteShard(id: number): void {
    writtenRunsDigestByConv.delete(id)
    taskIndexes.delete(id)
    try { runsDoc.delete?.(id) } catch { /* already evicted */ }
  }

  // Shards include descendants. Badges count only direct runs on the affected conversations.
  function project(changed?: number[]): void {
    const targets = collectAncestors(changed ?? directRunsByConv.keys())
    if (!changed) {
      for (const id of writtenRunsDigestByConv.keys()) {
        if (findConversation(id)) targets.add(id)
        else deleteShard(id)
      }
    }
    for (const id of targets) writeRunsShard(id)
    updateBadges(changed ?? new Set([...directRunsByConv.keys(), ...badges.keys()]))
  }

  function* matchingChildren({ parentConversationId, parentToolCallId }: WorkflowChildLinkQuery): Iterable<number> {
    for (const id of childrenByConv.get(parentConversationId) ?? []) {
      if (taskChildrenById.get(id)?.parentToolCallId === parentToolCallId) yield id
    }
  }

  function completeTaskRun(run: WorkflowRunSummary): WorkflowRunSummary {
    const cached = restoredTaskRuns.get(run)
    if (cached !== undefined) return cached
    const nodes = deps.taskNodes(run)
    return nodes === run.nodes ? run : { ...run, nodes: nodes?.map(node => slimNodeForHeader(node)) }
  }

  return {
    visibleSignal({ rev, updatedAt, activityItems, boundRunningIds = [] }, visible) {
      const items = activityItems.filter(item => visible(item.id))
      const standaloneRunningCount = items.filter(item => item.statusTone === 'blocked' || item.statusTone === 'working').length
      const runningCount = standaloneRunningCount + boundRunningIds.filter(visible).length
      const tone = items.some(item => item.statusTone === 'blocked') ? 'warn' : standaloneRunningCount ? 'accent' : 'neutral'
      return { rev, updatedAt, runningCount, standaloneRunningCount, tone, activityItems: items.slice(0, MAX_WORKFLOW_ACTIVITY_ITEMS) }
    },
    // Badge events invalidate the view. Read both membership and counts from the current index
    // so replay never has to carry the entire history of run IDs for every conversation.
    visibleBadges(visible) {
      const selected: RankedBadge[] = []
      for (const candidate of badgeOrder) {
        // Filtering can only lower a conversation's priority and last visible update time.
        if (selected.length === MAX_RUN_BADGE_ENTRIES && compareBadges(candidate, selected.at(-1)!) >= 0) break
        const badge = computeBadge(candidate.id, candidate.runs, visible)
        if (!badge) continue
        selected.push(badge)
        if (selected.length >= MAX_RUN_BADGE_ENTRIES) {
          selected.sort(compareBadges)
          selected.length = MAX_RUN_BADGE_ENTRIES
        }
      }
      return badgeDoc(selected)
    },
    taskPage(conversationId, limit, before, focusRunId) {
      if (stopping) throw new HelmxError('workflow_projection_unavailable', '工作流正在停止', 503)
      let index = taskIndexes.get(conversationId)
      const cached = taskIndexes.delete(conversationId)
      if (index === undefined) {
        const subtree = [...collectSubtree(conversationId)]
        const conversations = subtree.flatMap(id => taskChildrenById.get(id) ?? [])
        const runs = subtree.flatMap(directRuns).map(completeTaskRun)
        index = indexWorkflowTasks({ rootConversationId: conversationId, conversations, runs })
      }
      if (cached || canRetainTaskIndex(index)) {
        taskIndexes.set(conversationId, index)
        if (taskIndexes.size > MAX_TASK_INDEXES) taskIndexes.delete(taskIndexes.keys().next().value!)
      }
      const page = workflowTaskPage(index, limit, before, focusRunId)
      const resumableCount = directRuns(conversationId).filter(isResumableFailedRun).length
      return { ...page, resumableCount, scope: taskScopeDoc.get(conversationId) }
    },
    childLinks(conversationId, pairs) {
      if (stopping) throw new HelmxError('workflow_projection_unavailable', '工作流正在停止', 503)
      const scope = taskScopeDoc.get(conversationId)
      const links = pairs.map(pair => {
        if (!collectAncestors([pair.parentConversationId]).has(conversationId)) {
          throw new HelmxError('validation_error', '工具调用的父会话不在查询子树内', 400, pair)
        }
        return matchWorkflowChildLink(matchingChildren(pair))
      })
      return { scope, links }
    },
    sync() {
      if (stopping) return
      const previousOwners = [...directRunsByConv.keys()]
      hydrateFromListRuns()
      refreshConversationTree()
      invalidateTasks([...previousOwners, ...directRunsByConv.keys()])
      project()
      historyRev++
      publishRunsSignal(true)
    },
    upsertRun(run, event) {
      if (stopping) return
      const initial = !hydrated
      if (initial) hydrateFromListRuns()
      const prev = runsById.get(run.id)
      const prevConvId = indexRun(run)
      const unreadChanged = updateUnreadStandaloneRun(run, event === 'settled')
      if (!indexedTree) refreshConversationTree()
      const changed = [run.conversationId, prevConvId].filter((id): id is number => id !== undefined)
      invalidateTasks(initial ? directRunsByConv.keys() : changed)
      if (initial) project()
      else if (changed.length) project(changed)
      if (!prev || run.status !== 'running' || prev.status !== run.status || prevConvId !== undefined) historyRev++
      publishRunsSignal(initial || !prev || prev.status !== run.status || prev.carrierConversationId !== run.carrierConversationId || prevConvId !== undefined || unreadChanged)
    },
    beginStopping: stopProjection,
    isStopping: () => stopping,
    refreshRunsSignal,
    markStandaloneRunRead(runId) {
      if (stopping || !unreadStandaloneRunIds.delete(runId)) return 0
      refreshRunsSignal()
      return 1
    },
    markAllStandaloneRunsRead(visible) {
      if (stopping || unreadStandaloneRunIds.size === 0) return 0
      const ids = [...unreadStandaloneRunIds].filter(visible)
      for (const id of ids) unreadStandaloneRunIds.delete(id)
      if (ids.length) refreshRunsSignal()
      return ids.length
    },
    upsertConversation(conversation) {
      if (stopping) return
      try {
        if (!indexedTree) refreshConversationTree()
        const { id, parentConversationId: parent } = conversation
        const previous = taskChildrenById.get(id)
        const child = taskChildOf(conversation)
        if (!taskFactsChanged(previous, child)) return
        const oldParent = previous?.parentConversationId
        const moved = oldParent !== parent
        if (child) taskChildrenById.set(id, child)
        else taskChildrenById.delete(id)
        if (moved) {
          removeChild(oldParent, id)
          addChild(parent, id)
        }
        invalidateTasks([oldParent, parent], linkFactsChanged(previous, child) ? [oldParent, parent] : [])
        if (moved) {
          if (directRunsByConv.has(id) || childrenByConv.has(id)) project(oldParent === undefined ? [id] : [id, oldParent])
          historyRev++
          refreshRunsSignal()
        }
      } catch (error) {
        process.stderr.write(`builtin:workflow: 会话变化后的任务投影失败: ${errorMessageOf(error)}\n`)
      }
    },
    reprojectOnConversationDeleted(id, purgedRunIds) {
      if (stopping) return
      try {
        if (!hydrated) hydrateFromListRuns()
        for (const runId of purgedRunIds ?? []) evictRunFromIndex(runId)
        const parent = taskChildrenById.get(id)?.parentConversationId
        taskChildrenById.delete(id)
        removeChild(parent, id)
        for (const runId of [...(directRunsByConv.get(id) ?? [])]) {
          if (runsById.get(runId)?.status !== 'running') evictRunFromIndex(runId)
        }
        deleteShard(id)
        invalidateTasks([parent], [parent])
        project(parent === undefined ? [id] : [id, parent])
        historyRev++
        publishRunsSignal(true)
      } catch (error) {
        process.stderr.write(`builtin:workflow: 会话删除后的 runs 投影失败: ${errorMessageOf(error)}\n`)
      }
    },
  }
}
