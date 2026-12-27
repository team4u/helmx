import { createHash, randomUUID } from 'node:crypto'
import { HelmxError, type ContextReference, type ConversationInit, type ConversationSummary, type PluginKvHandle, type DraftScope, type HelmxPluginContext } from '@helmx/protocol'
import { getConversationOrUndefined } from '../shared-helpers.js'
import type { WorkChange } from './work-contracts.js'
import type { WorkWait } from './work-wait.js'
import { dispatchRoute, type DispatchList, type ReportOutput } from './dispatch-actions.js'
import { sameScope, type ConversationReport } from './contracts.js'

export const keyOf = (...fields: unknown[]) => createHash('sha256').update(JSON.stringify(fields)).digest('hex').slice(0, 32)
export type DispatchLedger = ReturnType<typeof createLedger>
export const askKey = (target: ConversationSummary) => keyOf('ask', target.pendingAskSince ?? target.stateChangeSeq)
export const submissionKey = (task: Dispatch) => task.inputKey ?? `collaboration:dispatch:${task.dispatchId}`
export type Wake = { key: string; text?: string; reason: 'amend' | 'resume' | 'wait' | 'nudge'; recipient: number; error?: string }
export type WorkCommand = { key: string; fingerprint: string; change: WorkChange }

export type Report = Omit<ReportOutput, 'next'> & ConversationReport & { batchKey?:string; askKey?: string; attemptedConversationId?: number }
export type Dispatch = Omit<DispatchList['dispatches'][number], 'reports' | 'status' | 'phase' | 'operations' | 'changes' | 'ownerConversationId' | 'ownerVersion' | 'ownerScope'> & {
  title: string
  updatedAt: number
  parentSources?: number[]
  inputKey?: string
  priorInputs?: { key: string; id:number }[]
  lastCommand?: WorkCommand
  inputIds?: string[]
  references?: ContextReference[]
  requirement?: string
  paused?: true
  pausedBy?: string
  automaticChanges?: string[]
  waiting?: { wait: WorkWait; since: number }
  wake?: Wake
  nudged?: number
  takeover?: { conversationId: number; scope?: DraftScope; version: number }
  stopping?: { revision: number; cancel: boolean; error?: string }
  creation?: { bindingPending?: true; projectDefaults?: string; workspaceId?: string }
  completion?: { revision: number; seq: number }
  progressDue?: number
  fingerprint: string
  state: 'preparing' | 'sending' | 'failed' | 'pending' | 'closed'
  environment: { profileId: string; nodeId: string; cwd: string; model?: string; thinkingLevel?: string }
  attachmentIds?: string[]
  autoTracked?: boolean
  reports: Report[]
}
type Row = Omit<Dispatch, 'reports'>
export type Draft = Omit<Row, 'targetConversationId' | 'environment'>
type Creation = Draft & { tag: string; environment: { profileId: string; nodeId: string; cwd?: string } }

// Preserve the original ancestry even after an upstream row is reclaimed.
export function parentLink(parent?: Dispatch) {
  if (!parent) return {}
  const sources = parent.local ? parent.parentSources : [...(parent.parentSources ?? []), parent.sourceConversationId]
  return { parentWorkId: parent.dispatchId, ...(sources && { parentSources: sources }) }
}

export function clearWaitAndPause(task: Dispatch) {
  delete task.waiting
  delete task.paused
  delete task.pausedBy
}

export function involvesScope(task: Dispatch, scope: DraftScope) {
  return [task.scope, task.sourceScope, task.targetScope, task.takeover?.scope].some(s => sameScope(s, scope))
}
export function identity(task: Dispatch) {
  return { ...dispatchRoute(task), ...(task.worktreeId ? { worktreeId: task.worktreeId } : {}) }
}
export const latestReport = (task: Dispatch) => {
  return task.reports.findLast(report => report.revision === task.revision)
}
export const status = (task: Dispatch) => task.state === 'closed' ? 'closed' : latestReport(task)?.kind ?? task.state
export const unfinished = (task: Dispatch) => !task.decision && task.state !== 'closed'

export const active = (task: Dispatch) => task.state === 'pending' && !task.paused && !task.stopping && status(task) !== 'result'
export function reportHistory({ batchKey:_batch, askKey: _ask, attemptedConversationId: _attempt, ...view }: Report) { return view }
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
  const tasks = ctx.kv<Row | Creation>('dispatches')
  const reports = ctx.kv<Report>('dispatch-reports')
  const commands = ctx.kv<WorkCommand>('work-commands')
  const open = new Set<Dispatch>()
  const records = new Map<string, Dispatch>()
  const byTarget = new Map<number, Set<Dispatch>>()
  const latestCompletion = new Map<number, Dispatch>()
  // Even archived revisions determine the next arrival time after eviction or restart.
  const lastReportAt = new Map<string, number>()
  const nextReportAt = (task: Dispatch) => Math.max(Date.now(), (lastReportAt.get(task.dispatchId) ?? 0) + 1)
  const wakes = new Set<Dispatch>()
  const outbox = new Set<Dispatch>()
  const queued = new Set<Dispatch>()
  const asking = new Set<Dispatch>()
  function unwatch(task: Dispatch) {
    queued.delete(task)
    asking.delete(task)
  }
  function index(task: Dispatch) {
    records.set(task.dispatchId, task)
    if (task.decision && task.completion?.revision === task.revision && !task.local &&
      task.completion.seq >= (latestCompletion.get(task.targetConversationId)?.completion?.seq ?? 0)) latestCompletion.set(task.targetConversationId, task)
    if (task.wake) wakes.add(task)
    else wakes.delete(task)
    if (unfinished(task)) open.add(task)
    else open.delete(task)
    let peers = byTarget.get(task.targetConversationId)
    if (!peers) byTarget.set(task.targetConversationId, peers = new Set())
    peers.add(task)
  }
  const outstanding = (id: number) => [...byTarget.get(id) ?? []].filter(active)
  const submissionFor = (task: Dispatch) => ctx.host.getConversationSubmission(task.targetConversationId, submissionKey(task))
  function currentBlocker(task: Dispatch, report: Report) {
    if (!report.askKey) return true
    const target = getConversationOrUndefined(ctx.host, task.targetConversationId)
    return !!target?.pendingAskCount && report.askKey === askKey(target)
  }
  function visibleStatus(task: Dispatch): DispatchList['dispatches'][number]['status'] {
    const last = latestReport(task)
    return active(task) && last?.askKey && !currentBlocker(task, last) ? 'pending' : status(task)
  }
  function blockedScopes(id: number) {
    const scopes: (DraftScope | null)[] = []
    for (const task of byTarget.get(id) ?? []) {
      const last = latestReport(task)
      // A generated ask blocker is already represented by pendingAskCount and expires with it.
      if (!active(task) || last?.kind !== 'blocked' || last.askKey) continue
      const scope = task.scope ?? task.targetScope
      if (!scopes.some(s => sameScope(s, scope))) scopes.push(scope ?? null)
    }
    return scopes
  }
  const reportKey = (r: Report) => `${r.dispatchId}:${r.reportId}`
  // Creation has no host requestId. A unique tag bridges the crash window before
  // createConversation returns the peer id. It never grants membership on its own.
  function recoverCreation({ tag, environment, ...draft }: Creation) {
    const peers = ctx.host.listConversations({ tag, level: 'top', ownedBy: 'human' }).filter(c => c.tags.includes(tag))
    if (peers.length > 1) throw new HelmxError('dispatch_ambiguous', `Multiple conversations for ${draft.dispatchId}`, 409)
    if (!peers[0]) { tasks.delete(draft.dispatchId); return }
    const peer = peers[0]
    const row = { ...draft, environment: { ...environment, cwd: environment.cwd ?? peer.cwd }, targetConversationId: peer.id }
    tasks.set(draft.dispatchId, row)
    index({ ...row, reports: [] })
  }
  async function createPeer(draft: Draft, init: ConversationInit, checkCreation: () => void) {
    const intent: Creation = {
      ...draft, tag: `collaboration-${randomUUID()}`,
      environment: { profileId: init.profileId!, nodeId: init.nodeId!, ...(init.cwd !== undefined && { cwd: init.cwd }) },
    }
    tasks.set(draft.dispatchId, intent)
    await tasks.flush()
    try {
      // The provider may have changed during peer resolution or while the intent was flushed.
      checkCreation()
      return await ctx.host.createConversation({ ...init, tags: [intent.tag] })
    } catch (error) { recoverCreation(intent); await tasks.flush(); throw error }
  }
  function prepare() {
    records.clear()
    wakes.clear()
    open.clear()
    byTarget.clear()
    latestCompletion.clear()
    lastReportAt.clear()
    outbox.clear()
    queued.clear()
    asking.clear()
    for (const { value } of entries(tasks)) {
      if ('tag' in value) recoverCreation(value)
      else index({ ...value, reports: [] })
    }
    for (const { key, value } of entries(reports)) {
      const task = records.get(value.dispatchId)
      if (!task) { reports.delete(key); continue }
      rememberReport(task, value)
    }
    for (const task of records.values()) if (task.lastCommand && !commands.get(task.lastCommand.key)) commands.set(task.lastCommand.key, task.lastCommand)
    for (const { key } of entries(commands)) if (!records.has(key.slice(0, 32))) commands.delete(key)
  }
  const reportOrder = (a: Report, b: Report) => a.createdAt - b.createdAt
  function history(task: Dispatch) {
    return Array.from(entries(reports, `${task.dispatchId}:`), e => e.value).sort(reportOrder)
  }
  function changes(task: Dispatch) {
    return Array.from(entries(commands, `${task.dispatchId}:`), e => e.value.change).sort((a,b) => a.revision - b.revision || a.createdAt - b.createdAt)
  }
  function findReport(task: Dispatch, id: string) {
    return task.reports.find(r => r.reportId === id) ?? reports.get(`${task.dispatchId}:${id}`)
  }
  // Only the delivery backlog and the newest report belong in the working set.
  function rememberReport(task: Dispatch, report: Report) {
    lastReportAt.set(task.dispatchId, Math.max(lastReportAt.get(task.dispatchId) ?? 0, report.createdAt))
    if (!task.reports.includes(report)) task.reports.push(report)
    task.reports.sort(reportOrder)
    const last = latestReport(task)
    task.reports = task.reports.filter(r => r === last || r.delivery === 'pending')
    if (task.reports.some(r => r.delivery === 'pending')) outbox.add(task)
    else outbox.delete(task)
  }
  async function save(task: Dispatch) {
    const { reports: _, ...row } = task
    const prior = records.get(task.dispatchId)
    // Publish a staged transition only after KV accepts the whole head. Keep object identity in secondary indexes.
    tasks.set(task.dispatchId, row)
    if (prior && task !== prior) {
      for (const key of Object.keys(prior)) if (!Object.hasOwn(task,key)) Reflect.deleteProperty(prior,key)
      Object.assign(prior,task)
    }
    index(prior ?? task)
    await tasks.flush()
    // The head is the commit record. A crash before the journal copy is repaired by prepare().
    if (task.lastCommand && !commands.get(task.lastCommand.key)) {
      commands.set(task.lastCommand.key, task.lastCommand)
      await commands.flush()
    }
  }
  async function saveReport(task: Dispatch, report: Report) {
    reports.set(reportKey(report), report)
    rememberReport(task, report)
    await reports.flush()
  }
  async function removeIf(predicate: (task: Dispatch) => boolean) {
    const removed: string[] = []
    for (const task of records.values()) {
      if (!predicate(task)) continue
      for (const report of history(task)) reports.delete(reportKey(report))
      for (const { key } of Array.from(entries(commands, `${task.dispatchId}:`))) commands.delete(key)
      open.delete(task)
      wakes.delete(task)
      tasks.delete(task.dispatchId)
      removed.push(task.dispatchId)
      records.delete(task.dispatchId)
      lastReportAt.delete(task.dispatchId)
      outbox.delete(task)
      unwatch(task)
      if (latestCompletion.get(task.targetConversationId) === task) latestCompletion.delete(task.targetConversationId)
      const peers = byTarget.get(task.targetConversationId)
      peers?.delete(task)
      if (!peers?.size) byTarget.delete(task.targetConversationId)
    }
    await Promise.all([tasks.flush(), reports.flush(), commands.flush()])
    return removed
  }
  return {
    prepare, open, wakes, history, changes, command: (key: string) => commands.get(key), findReport, records,
    outbox, queued, asking, unwatch, byTarget, latestCompletion, outstanding, submissionFor, visibleStatus, currentBlocker, blockedScopes,
    save, nextReportAt, saveReport, removeIf, createPeer,
  }
}
