import { createHash, randomUUID } from 'node:crypto'
import { HelmxError, type ContextReference, type ConversationInit, type ConversationSummary, type PluginKvHandle, type DraftScope, type HelmxPluginContext } from '@helmx/protocol'
import type { WorktreeOrigin } from '../contracts.js'
import { getConversationOrUndefined } from '../shared-helpers.js'
import type { DeliveryIssue, WorkChange, WorkDetail } from './work-contracts.js'
import type { WorkWait } from './work-wait.js'
import { dispatchRoute, type ReportOutput } from './dispatch-actions.js'
import { sameScope, type ConversationReport } from './contracts.js'

export const keyOf = (...fields: unknown[]) => createHash('sha256').update(JSON.stringify(fields)).digest('hex').slice(0, 32)
export type WorkLedger = ReturnType<typeof createLedger>
export const askKey = (target: ConversationSummary) => keyOf('ask', target.pendingAskSince ?? target.stateChangeSeq)
export const submissionInput = (task: Work) => task.deliveredInput ?? { key: `collaboration:dispatch:${task.workId}`, revision: 1 }
export const submissionKey = (task: Work) => submissionInput(task).key
export type Wake = { key: string; revision: number; text?: string; reason: 'amend' | 'resume' | 'wait' | 'nudge'; recipient: number; queued?: true; issue?: DeliveryIssue }
export type WorkCommand = { key: string; fingerprint: string; change: WorkChange }

export type Report = Omit<ReportOutput, 'next'> & ConversationReport & { executionFailed?: true; acknowledgedWake?: string; issue?: DeliveryIssue; batchKey?: string; ownerVersion?: number; askKey?: string; attemptedConversationId?: number }
export type Work = Pick<WorkDetail,
  'workId' | 'sourceConversationId' | 'targetConversationId' | 'dispatchedByConversationId' | 'sourceEntryId' | 'local' | 'parentWorkId'
  | 'scope' | 'sourceScope' | 'targetScope' | 'independent' | 'title' | 'text' | 'createdAt' | 'updatedAt' | 'revision'
  | 'worktreeId' | 'submissionId' | 'turnEnded' | 'decision' | 'error' | 'stoppedWaiting'> & {
  parentSources?: number[]
  deliveredInput?: { key: string; revision: number }
  priorInputs?: { key: string; id: number; revision: number }[]
  amendedByInput?: { id: string; revision: number }
  lastCommand?: WorkCommand
  inputIds?: string[]
  userRequested?: true
  named?: true
  review?: { inputId: string; ownerVersion: number; message?: string }
  references?: ContextReference[]
  requirement?: { key: string; summary: string }
  paused?: true
  pausedBy?: string
  automaticChanges?: string[]
  waiting?: { wait: WorkWait; since: number }
  wake?: Wake
  lastIssue?: { key: string; value: DeliveryIssue }
  nudged?: number
  takeover?: { conversationId: number; scope?: DraftScope; version: number }
  stopping?: { revision: number; error?: string } & (
    { cancel: boolean; stopWaiting?: never } | { stopWaiting: WorkCommand; cancel?: never }
  )
  creation?: { bindingPending?: true; projectDefaults?: string; workspaceId?: string }
  completion?: { revision: number; seq: number }
  progressDue?: number
  fingerprint: string
  state: 'preparing' | 'sending' | 'failed' | 'pending' | 'closed'
  environment: { profileId: string; nodeId: string; cwd: string; worktreeOrigin?: WorktreeOrigin; model?: string; thinkingLevel?: string }
  attachmentIds?: string[]
  reports: Report[]
}
type Row = Omit<Work, 'reports'>
export type Draft = Omit<Row, 'targetConversationId' | 'environment'>
type Creation = Draft & { tag: string; environment: { profileId: string; nodeId: string; cwd?: string } }

// Preserve the original ancestry even after an upstream row is reclaimed.
export function parentLink(parent?: Work) {
  if (!parent) return {}
  const sources = parent.local ? parent.parentSources : [...(parent.parentSources ?? []), parent.sourceConversationId]
  return { parentWorkId: parent.workId, ...(sources && { parentSources: sources }) }
}

export function clearWaitAndPause(task: Work) {
  delete task.waiting
  delete task.paused
  delete task.pausedBy
}

export function involvesScope(task: Work, scope: DraftScope) {
  return [task.scope, task.sourceScope, task.targetScope, task.takeover?.scope].some(s => sameScope(s, scope))
}
export function identity(task: Work) {
  return { ...dispatchRoute(task), ...(task.worktreeId ? { worktreeId: task.worktreeId } : {}) }
}
export const reportInputKey = (report: Report) => report.batchKey ?? `collaboration:report:${report.reportId}`
export const latestReport = (task: Work) => {
  return task.reports.findLast(report => report.revision === task.revision)
}
export const unfinished = (task: Work) => !task.decision && task.state !== 'closed'

export const active = (task: Work) => task.state === 'pending' && !task.paused && !task.stopping && latestReport(task)?.kind !== 'result'
export function deliveryFailure(previous: DeliveryIssue | undefined, revision: number, reason: DeliveryIssue['reason'], error: string): DeliveryIssue {
  const now = Date.now()
  return { reason, revision, error, attempts: (previous?.attempts ?? 0) + 1, firstAt: previous?.firstAt ?? now, lastAt: now, outcome: 'pending' }
}

// Archive with the same head that removes the wake, including cancellation and worker deletion.
export function clearWake(task: Work, outcome: 'delivered' | 'acknowledged' | 'withdrawn' = 'withdrawn') {
  if (task.wake?.issue) task.lastIssue = { key: task.wake.key, value: { ...task.wake.issue, outcome, lastAt: Date.now() } }
  delete task.wake
}
export function reportHistory({ executionFailed: _failure, acknowledgedWake: _wake, issue: _issue, batchKey: _batch, ownerVersion: _owner, askKey: _ask, attemptedConversationId: _attempt, ...view }: Report) { return view }
export function reportView(report: Report) {
  const { summary: _summary, createdAt: _createdAt, ...view } = reportHistory(report)
  return view
}

export function *entries<T>(store: PluginKvHandle<T>, prefix?: string) {
  let cursor: string | undefined
  do {
    const page = store.list({ prefix, cursor, limit: 500 })
    yield* page.items
    cursor = page.nextCursor
  } while (cursor)
}

// Separate rows keep a long series of blockers below the per-value KV limit. The report
// itself is the state transition and the delivery intent, so neither can be lost alone.
export function createLedger(ctx: HelmxPluginContext) {
  const tasks = ctx.kv<Row | Creation>('work')
  // Only a successful Swarm inventory can discharge a previously observed open board.
  const boards = ctx.kv<true>('work-open-boards')
  const openBoards = new Set<string>()
  function reconcileBoards(ids: ReadonlyMap<string, unknown>) {
    for (const id of ids.keys()) if (!openBoards.has(id) && records.has(id)) {
      boards.set(id, true)
      openBoards.add(id)
    }
    for (const id of openBoards) if (!ids.has(id)) {
      boards.delete(id)
      openBoards.delete(id)
    }
  }
  const reports = ctx.kv<Report>('work-reports')
  const issues = ctx.kv<DeliveryIssue>('work-delivery-issues')
  const commands = ctx.kv<WorkCommand>('work-commands')
  const open = new Set<Work>()
  const records = new Map<string, Work>()
  const dependents = new Map<string, Set<Work>>()
  const changedParents = new Set<string>()
  function updateParent(task: Work, pending: boolean) {
    const id = task.parentWorkId
    if (!id) return
    const children = dependents.get(id) ?? new Set<Work>()
    const hadChildren = children.size > 0
    if (pending) children.add(task)
    else children.delete(task)
    if (children.size) dependents.set(id, children)
    else dependents.delete(id)
    if (hadChildren !== !!children.size) changedParents.add(id)
  }
  const byTarget = new Map<number, Set<Work>>()
  const targetIds = new Set<number>()
  const latestCompletion = new Map<number, Work>()
  // Even archived revisions determine the next arrival time after eviction or restart.
  const lastReportAt = new Map<string, number>()
  const nextReportAt = (task: Work) => Math.max(Date.now(), (lastReportAt.get(task.workId) ?? 0) + 1)
  const wakes = new Set<Work>()
  const outbox = new Set<Work>()
  const queued = new Set<Work>()
  const asking = new Set<Work>()
  function unwatch(task: Work) {
    queued.delete(task)
    asking.delete(task)
  }
  function index(task: Work) {
    records.set(task.workId, task)
    if (task.decision && task.completion?.revision === task.revision && !task.local &&
      task.completion.seq >= (latestCompletion.get(task.targetConversationId)?.completion?.seq ?? 0)) latestCompletion.set(task.targetConversationId, task)
    if (task.wake) wakes.add(task)
    else wakes.delete(task)
    updateParent(task, unfinished(task))
    if (unfinished(task)) open.add(task)
    else open.delete(task)
    let peers = byTarget.get(task.targetConversationId)
    if (!peers) {
      byTarget.set(task.targetConversationId, peers = new Set())
      targetIds.add(task.targetConversationId)
    }
    peers.add(task)
  }
  const outstanding = (id: number) => [...byTarget.get(id) ?? []].filter(active)
  const submissionFor = (task: Work) => ctx.host.getConversationSubmission(task.targetConversationId, submissionKey(task))
  function currentBlocker(task: Work, report: Report) {
    if (!report.askKey) return true
    const target = getConversationOrUndefined(ctx.host, task.targetConversationId)
    return !!target?.pendingAskCount && report.askKey === askKey(target)
  }
  function blocked(task: Work) {
    const last = latestReport(task)
    return last?.kind === 'blocked' && currentBlocker(task, last)
  }
  const reportKey = (r: Report) => `${r.workId}:${r.reportId}`
  // Creation has no host requestId. A unique tag bridges the crash window before
  // createConversation returns the peer id. It never grants membership on its own.
  function recoverCreation({ tag, environment, ...draft }: Creation) {
    const peers = ctx.host.listConversations({ tag, level: 'top', ownedBy: 'human', limit: 2 }).filter(c => c.tags.includes(tag))
    if (peers.length > 1) throw new HelmxError('dispatch_ambiguous', `Multiple conversations for ${draft.workId}`, 409)
    if (!peers[0]) { tasks.delete(draft.workId); return }
    const peer = peers[0]
    const row = { ...draft, environment: { ...environment, cwd: environment.cwd ?? peer.cwd }, targetConversationId: peer.id }
    tasks.set(draft.workId, row)
    index({ ...row, reports: [] })
  }
  async function createPeer(draft: Draft, init: ConversationInit, checkCreation: () => void) {
    const intent: Creation = {
      ...draft, tag: `collaboration-${randomUUID()}`,
      environment: { profileId: init.profileId!, nodeId: init.nodeId!, ...(init.cwd !== undefined && { cwd: init.cwd }) },
    }
    tasks.set(draft.workId, intent)
    await tasks.flush()
    try {
      // The provider may have changed during peer resolution or while the intent was flushed.
      checkCreation()
      return await ctx.host.createConversation({ ...init, tags: [intent.tag] })
    } catch (error) { recoverCreation(intent); await tasks.flush(); throw error }
  }
  function prepare() {
    records.clear()
    dependents.clear()
    wakes.clear()
    open.clear()
    byTarget.clear()
    targetIds.clear()
    openBoards.clear()
    latestCompletion.clear()
    lastReportAt.clear()
    outbox.clear()
    queued.clear()
    asking.clear()
    for (const { value } of entries(tasks)) {
      if ('tag' in value) recoverCreation(value)
      else index({ ...value, reports: [] })
    }
    changedParents.clear()
    for (const { key } of entries(boards)) {
      if (records.has(key)) openBoards.add(key)
      else boards.delete(key)
    }
    for (const { key, value } of entries(reports)) {
      const task = records.get(value.workId)
      if (!task) { reports.delete(key); continue }
      rememberReport(task, value)
    }
    for (const task of records.values()) if (task.lastCommand && !commands.get(task.lastCommand.key)) commands.set(task.lastCommand.key, task.lastCommand)
    for (const task of records.values()) {
      // A current report commits the acknowledgement even if the host stopped before the head was flushed.
      if (task.wake && latestReport(task)?.acknowledgedWake === task.wake.key) {
        clearWake(task, 'acknowledged')
        const { reports: _, ...row } = task
        tasks.set(task.workId, row)
        wakes.delete(task)
      }
      archiveIssue(task)
    }
    for (const { key } of entries(issues)) if (!records.has(key.slice(0, 32))) issues.delete(key)
    for (const { key } of entries(commands)) if (!records.has(key.slice(0, 32))) commands.delete(key)
  }
  const reportOrder = (a: Report, b: Report) => a.createdAt - b.createdAt
  function history(task: Work) {
    return Array.from(entries(reports, `${task.workId}:`), e => e.value).sort(reportOrder)
  }
  function archiveIssue(task: Work) {
    if (!task.lastIssue) return false
    const key = `${task.workId}:${task.lastIssue.key}`
    if (issues.get(key)) return false
    issues.set(key, task.lastIssue.value)
    return true
  }
  function deliveryIssues(task: Work, history: Report[]) {
    const rows = Array.from(entries(issues, `${task.workId}:`), e => e.value)
    if (task.lastIssue && !issues.get(`${task.workId}:${task.lastIssue.key}`)) rows.push(task.lastIssue.value)
    if (task.wake?.issue) rows.push(task.wake.queued ? { ...task.wake.issue, outcome: 'queued' } : task.wake.issue)
    for (const r of history) if (r.issue) rows.push({ ...r.issue, outcome: r.delivery })
    return rows.sort((a, b) => b.lastAt - a.lastAt)
  }
  function changes(task: Work) {
    const rows = Array.from(entries(commands, `${task.workId}:`), e => e.value.change)
    // The head commits before its journal copy is flushed.
    if (task.lastCommand && !commands.get(task.lastCommand.key)) rows.push(task.lastCommand.change)
    return rows.sort((a,b) => a.revision - b.revision || a.createdAt - b.createdAt)
  }
  function findReport(task: Work, id: string) {
    return task.reports.find(r => r.reportId === id) ?? reports.get(`${task.workId}:${id}`)
  }
  // Only the delivery backlog and the newest report belong in the working set.
  function rememberReport(task: Work, report: Report) {
    lastReportAt.set(task.workId, Math.max(lastReportAt.get(task.workId) ?? 0, report.createdAt))
    if (!task.reports.includes(report)) task.reports.push(report)
    task.reports.sort(reportOrder)
    const last = latestReport(task)
    task.reports = task.reports.filter(r => r === last || r.delivery === 'pending')
    if (task.reports.some(r => r.delivery === 'pending')) outbox.add(task)
    else outbox.delete(task)
  }
  async function save(task: Work) {
    const { reports: _, ...row } = task
    const prior = records.get(task.workId)
    // Publish a staged transition only after KV accepts the whole head. Keep object identity in secondary indexes.
    tasks.set(task.workId, row)
    if (prior && task !== prior) {
      for (const key of Object.keys(prior)) if (!Object.hasOwn(task,key)) Reflect.deleteProperty(prior,key)
      Object.assign(prior,task)
    }
    index(prior ?? task)
    await tasks.flush()
    // The head is the commit record. A crash before the journal copy is repaired by prepare().
    if (archiveIssue(task)) await issues.flush()
    if (task.lastCommand && !commands.get(task.lastCommand.key)) {
      commands.set(task.lastCommand.key, task.lastCommand)
      await commands.flush()
    }
  }
  async function saveReport(task: Work, report: Report) {
    reports.set(reportKey(report), report)
    rememberReport(task, report)
    await reports.flush()
  }
  async function removeIf(predicate: (task: Work) => boolean) {
    const removed: string[] = []
    for (const task of records.values()) {
      if (!predicate(task)) continue
      for (const report of history(task)) reports.delete(reportKey(report))
      for (const { key } of Array.from(entries(issues, `${task.workId}:`))) issues.delete(key)
      for (const { key } of Array.from(entries(commands, `${task.workId}:`))) commands.delete(key)
      open.delete(task)
      wakes.delete(task)
      tasks.delete(task.workId)
      if (openBoards.delete(task.workId)) boards.delete(task.workId)
      removed.push(task.workId)
      records.delete(task.workId)
      updateParent(task, false)
      lastReportAt.delete(task.workId)
      outbox.delete(task)
      unwatch(task)
      if (latestCompletion.get(task.targetConversationId) === task) latestCompletion.delete(task.targetConversationId)
      const peers = byTarget.get(task.targetConversationId)
      peers?.delete(task)
      if (!peers?.size) {
        byTarget.delete(task.targetConversationId)
        targetIds.delete(task.targetConversationId)
      }
    }
    await Promise.all([tasks.flush(), reports.flush(), commands.flush(), issues.flush()])
    return removed
  }
  return {
    children: (task: Work) => [...dependents.get(task.workId) ?? []],
    hasChildren: (task: Work) => dependents.has(task.workId),
    prepare, open, wakes, changedParents, history, changes, deliveryIssues, targetIds, openBoards, reconcileBoards, command: (key: string) => commands.get(key), findReport, records,
    amendment(task: Work) {
      const key = task.requirement?.key
      if (!key) return
      const command = task.lastCommand?.key === key ? task.lastCommand : commands.get(key)
      if (command?.change.operation !== 'amend') throw new HelmxError('work_amendment_missing', `Missing amendment for ${task.workId}`, 409)
      return command.change.text
    },
    outbox, queued, asking, unwatch, byTarget, latestCompletion, outstanding, submissionFor, blocked, currentBlocker,
    save, nextReportAt, saveReport, removeIf, createPeer,
  }
}
