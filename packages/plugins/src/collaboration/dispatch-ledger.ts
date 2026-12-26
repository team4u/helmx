import { createHash, randomUUID } from 'node:crypto'
import { HelmxError, type ConversationInit, type DraftScope, type HelmxPluginContext } from '@helmx/protocol'
import { listAllKvEntries } from '../shared-helpers.js'
import { dispatchRoute, type DispatchIdentity, type DispatchList, type ReportOutput } from './dispatch-actions.js'
import { sameScope, type ConversationReport } from './contracts.js'

export const keyOf = (...fields: unknown[]) => createHash('sha256').update(JSON.stringify(fields)).digest('hex').slice(0, 32)
export const submissionKey = (task: DispatchIdentity) => `collaboration:dispatch:${task.dispatchId}`
export type Report = ReportOutput & ConversationReport & { askKey?: string; attemptedConversationId?: number }
export type Dispatch = Omit<DispatchList['dispatches'][number], 'reports' | 'status'> & {
  fingerprint: string
  state: 'preparing' | 'sending' | 'failed' | 'pending' | 'closed'
  environment: { profileId: string; nodeId: string; cwd: string; model?: string; thinkingLevel?: string }
  attachmentIds?: string[]
  autoTracked?: boolean
  reports: Report[]
}
type Row = Omit<Dispatch, 'reports'>
export type Draft = Omit<Row, 'targetConversationId'>

export function identity(task: DispatchIdentity): DispatchIdentity {
  const { dispatchId, ...route } = dispatchRoute(task)
  return { dispatchId, ...route, ...(task.worktreeId ? { worktreeId: task.worktreeId } : {}) }
}
export const status = (task: Dispatch) => task.state === 'closed' ? 'closed' : task.reports.at(-1)?.kind ?? task.state
export const active = (task: Dispatch) => task.state === 'pending' && status(task) !== 'result'
export function reportHistory({ askKey: _ask, attemptedConversationId: _attempt, ...view }: Report) { return view }
export function reportView(report: Report): ReportOutput {
  const { summary: _summary, createdAt: _createdAt, ...view } = reportHistory(report)
  return view
}

// Separate rows keep a long series of blockers below the per-value KV limit. The report
// itself is the state transition and the delivery intent, so neither can be lost alone.
export function createLedger(ctx: HelmxPluginContext) {
  const tasks = ctx.kv<Row | (Draft & { tag: string })>('dispatches')
  const reports = ctx.kv<Report>('dispatch-reports')
  const records = new Map<string, Dispatch>()
  const byTarget = new Map<number, Set<Dispatch>>()
  const outbox = new Set<Dispatch>()
  const queued = new Set<Dispatch>()
  const asking = new Set<Dispatch>()
  function unwatch(task: Dispatch) {
    queued.delete(task)
    asking.delete(task)
  }
  function index(task: Dispatch) {
    records.set(task.dispatchId, task)
    let peers = byTarget.get(task.targetConversationId)
    if (!peers) byTarget.set(task.targetConversationId, peers = new Set())
    peers.add(task)
  }
  function blockedScopes(id: number) {
    const scopes: (DraftScope | null)[] = []
    for (const task of byTarget.get(id) ?? []) {
      const last = task.reports.at(-1)
      // A generated ask blocker is already represented by pendingAskCount and expires with it.
      if (!active(task) || last?.kind !== 'blocked' || last.askKey) continue
      if (!scopes.some(s => sameScope(s, task.scope))) scopes.push(task.scope ?? null)
    }
    return scopes
  }
  const reportKey = (r: Report) => `${r.dispatchId}:${r.reportId}`
  // Creation has no host requestId. A unique tag bridges the crash window before
  // createConversation returns the peer id. It never grants membership on its own.
  function recoverCreation({ tag, ...draft }: Draft & { tag: string }) {
    const peers = ctx.host.listConversations({ tag, level: 'top', ownedBy: 'human' }).filter(c => c.tags.includes(tag))
    if (peers.length > 1) throw new HelmxError('dispatch_ambiguous', `Multiple conversations for ${draft.dispatchId}`, 409)
    if (!peers[0]) { tasks.delete(draft.dispatchId); return }
    const row = { ...draft, targetConversationId: peers[0].id }
    tasks.set(draft.dispatchId, row)
    index({ ...row, reports: [] })
  }
  async function createPeer(draft: Draft, init: ConversationInit, assertSource: () => void) {
    const intent = { ...draft, tag: `collaboration-${randomUUID()}` }
    tasks.set(draft.dispatchId, intent)
    await tasks.flush()
    try {
      // The provider may have changed during peer resolution or while the intent was flushed.
      assertSource()
      return await ctx.host.createConversation({ ...init, tags: [intent.tag] })
    } catch (error) { recoverCreation(intent); await tasks.flush(); throw error }
  }
  function prepare() {
    records.clear()
    byTarget.clear()
    outbox.clear()
    queued.clear()
    asking.clear()
    for (const { value } of listAllKvEntries(tasks)) {
      if ('tag' in value) recoverCreation(value)
      else index({ ...value, reports: [] })
    }
    for (const { key, value } of listAllKvEntries(reports)) {
      const task = records.get(value.dispatchId)
      if (!task) { reports.delete(key); continue }
      task.reports.push(value)
      if (value.delivery === 'pending') outbox.add(task)
    }
    for (const task of records.values()) task.reports.sort((a, b) => a.createdAt - b.createdAt)
  }
  async function save(task: Dispatch) {
    const { reports: _, ...row } = task
    tasks.set(task.dispatchId, row)
    index(task)
    await tasks.flush()
  }
  async function saveReport(task: Dispatch, report: Report) {
    reports.set(reportKey(report), report)
    if (!task.reports.includes(report)) task.reports.push(report)
    if (report.delivery === 'pending') outbox.add(task)
    else if (!task.reports.some(r => r.delivery === 'pending')) outbox.delete(task)
    await reports.flush()
  }
  async function removeIf(predicate: (task: Dispatch) => boolean) {
    const removed: string[] = []
    for (const task of records.values()) {
      if (!predicate(task)) continue
      for (const report of task.reports) reports.delete(reportKey(report))
      tasks.delete(task.dispatchId)
      removed.push(task.dispatchId)
      records.delete(task.dispatchId)
      outbox.delete(task)
      unwatch(task)
      const peers = byTarget.get(task.targetConversationId)
      peers?.delete(task)
      if (!peers?.size) byTarget.delete(task.targetConversationId)
    }
    await Promise.all([tasks.flush(), reports.flush()])
    return removed
  }
  return { prepare, records, outbox, queued, asking, unwatch, byTarget, blockedScopes, save, saveReport, removeIf, createPeer }
}
