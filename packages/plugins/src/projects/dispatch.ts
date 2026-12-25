import { randomUUID } from 'node:crypto'
import { HelmxError, errorMessageOf, type HelmxAgentReportOptions, type HelmxPluginContext, type PluginActionContext, type TurnSettledPayload } from '@helmx/protocol'
import { getConversationOrUndefined, reportPluginError, resolveTargetConversationId } from '../shared-helpers.js'
import { PROJECT_DIRECTORY_DOC, type ProjectReport } from './contracts.js'
import { dispatchMeta, registerDispatchActions, reportMeta, type DispatchInput, type ReportInput } from './dispatch-actions.js'
import { active, createLedger, identity, keyOf, reportView, status, submissionKey, type Dispatch, type Draft, type Report } from './dispatch-ledger.js'
import { assertAvailable, assertCanDispatch, assertOnline, isolatePeer, member, resolvePeer } from './dispatch-target.js'
import type { ProjectCoordination, ProjectStore } from './ports.js'

const guidance = 'Use projects_report (builtin:projects.report) with dispatchId, kind and summary. Use blocked for obstacles, result only for the verified final outcome. Never report back on a report.'
const conflict = () => new HelmxError('request_id_conflict', 'That requestId already identifies a different operation', 409)
function caller(id: number | undefined, context: PluginActionContext) {
  if (context.callerPrincipal && context.conversationId === undefined) throw new HelmxError('conversation_scope_violation', 'A scoped caller requires a bound conversation', 403)
  return resolveTargetConversationId(id, context)
}

export function createProjectCoordination(ctx: HelmxPluginContext, store: ProjectStore): ProjectCoordination {
  const { host } = ctx
  const ledger = createLedger(ctx)
  const tasks = () => [...ledger.records.values()]
  const outstanding = (id: number) => [...ledger.byTarget.get(id) ?? []].filter(active)
  const diagnostic = (error: unknown) => host.redact(error instanceof HelmxError ? `${error.code}: ${error.message}` : errorMessageOf(error)).slice(0, 500)
  const belongs = (projectId: string, id: number) => store.membership(id)?.projectId === projectId && getConversationOrUndefined(host, id) !== undefined
  const recipient = (task: Dispatch) => task.route === 'main' ? store.get(task.projectId)?.mainConversationId : task.sourceConversationId

  async function track(task: Dispatch) {
    const id = task.targetConversationId
    const state = outstanding(id).length ? 'open' : 'resolved'
    if (store.membership(id)?.tracking !== state) await store.track(task.projectId, id, state)
  }

  async function confirm(task: Dispatch) {
    const submission = await host.getConversationSubmission(task.targetConversationId, submissionKey(task))
    if (!submission) return false
    task.state = 'pending'
    delete task.error
    await ledger.save(task)
    await track(task)
    return true
  }

  async function dispatch(input: DispatchInput, context: PluginActionContext) {
    const sourceConversationId = caller(input.sourceConversationId, context)
    const { projectId, targetConversationId: requested, whenBusy = 'followUp', isolation = 'inherit' } = input
    const project = store.require(projectId)
    const source = member(ctx, store, projectId, sourceConversationId)
    if (requested === source.id) throw new HelmxError('validation_error', 'Dispatch requires a different target conversation', 400)
    const dispatchId = keyOf(projectId, source.id, input.requestId ?? context.callId ?? randomUUID())
    const fingerprint = keyOf(requested, input.title, input.workspaceId, input.profileId, input.text, whenBusy, isolation)
    const previous = ledger.records.get(dispatchId)
    if (previous && previous.fingerprint !== fingerprint) throw conflict()
    if (project.archivedAt !== undefined) throw new HelmxError('project_archived', `Project ${projectId} is archived`, 409)
    assertCanDispatch(ctx, source.id)
    const targetId = previous?.targetConversationId ?? requested
    if (previous?.state === 'preparing' && !store.membership(previous.targetConversationId)) {
      await store.attach(projectId, previous.targetConversationId, 'open')
    }
    const existing = targetId === undefined ? undefined : member(ctx, store, projectId, targetId)
    if (previous && (previous.state === 'pending' || await confirm(previous))) return identity(previous)
    const draft: Draft = {
      projectId, dispatchId, fingerprint, sourceConversationId, route: project.mainConversationId === source.id ? 'main' : 'source',
      createdAt: Date.now(), text: host.redact(input.text), state: 'preparing',
    }
    const peer = await resolvePeer(ctx, project, source, input, existing, init => ledger.createPeer(draft, init), context.signal)
    const task: Dispatch = previous ?? { ...draft, targetConversationId: peer.id, reports: [] }
    if (!existing) {
      await ledger.save(task)
      await store.attach(projectId, peer.id, 'open')
    }
    try {
      let target = peer
      if (isolation === 'worktree') {
        const isolated = await isolatePeer(ctx, peer, context.signal)
        task.worktreeId = isolated.worktreeId
        target = isolated.target
      }
      task.state = 'sending'
      delete task.error
      await ledger.save(task)
      context.signal?.throwIfAborted()
      const current = member(ctx, store, projectId, target.id)
      if (current.stateChangeSeq !== target.stateChangeSeq || member(ctx, store, projectId, source.id).stateChangeSeq !== source.stateChangeSeq) {
        throw new HelmxError('conversation_state_conflict', 'Conversation changed during dispatch preparation', 409)
      }
      assertCanDispatch(ctx, source.id)
      assertAvailable(current, whenBusy === 'reject')
      assertOnline(ctx, current.nodeId ?? 'local')
      const opts = {
        requestId: submissionKey(task), meta: dispatchMeta(task), whenBusy,
        whenPendingAsk: 'reject' as const, expectedStateSeq: current.stateChangeSeq,
      }
      await host.deliverAgentReport(target.id, `[Project dispatch from #${source.id}]\n${task.text}\n\nDispatch ID ${dispatchId}. ${guidance}`, opts as HelmxAgentReportOptions)
      if (!await confirm(task)) throw new HelmxError('dispatch_not_admitted', `No submission recorded for dispatch ${dispatchId}`, 409)
    } catch (error) {
      if (task.state === 'sending' && await confirm(task)) return identity(task)
      if (task.state !== 'pending') {
        task.state = 'failed'
        task.error = diagnostic(error)
        await ledger.save(task)
      }
      throw error
    } finally { store.changed() }
    return identity(task)
  }

  // A crash after host admission may leave the old main as the attempted recipient.
  // Confirm its receipt before routing an uncommitted report to the current main.
  async function deliver(task: Dispatch, report: Report) {
    const requestId = `projects:report:${report.reportId}`
    const received = async (id: number) => getConversationOrUndefined(host, id) && await host.getConversationSubmission(id, requestId)
    try {
      const prior = report.recipientConversationId
      const id = recipient(task)
      if (prior !== undefined && await received(prior)) {
        report.delivery = 'delivered'
      } else if (id === undefined || !belongs(task.projectId, id)) {
        delete report.recipientConversationId
        report.error = 'No project recipient available'
      } else if (id === task.targetConversationId) {
        report.delivery = 'stored'
        delete report.recipientConversationId
      } else {
        const target = member(ctx, store, task.projectId, id)
        assertAvailable(target, false)
        assertOnline(ctx, target.nodeId ?? 'local')
        report.recipientConversationId = id
        await ledger.saveReport(task, report)
        const opts = { requestId, meta: reportMeta(report), whenPendingAsk: 'reject' as const, expectedStateSeq: target.stateChangeSeq }
        await host.deliverAgentReport(id, `[Project ${report.kind} from #${task.targetConversationId}]\n${report.summary}\n\nReport for dispatch ${task.dispatchId}. No reply required.`, opts)
        if (!await received(id)) throw new HelmxError('report_not_admitted', `No submission recorded for report ${report.reportId}`, 409)
        report.delivery = 'delivered'
      }
    } catch (error) { report.error = diagnostic(error) }
    if (report.delivery !== 'pending') delete report.error
    await ledger.saveReport(task, report)
  }

  async function drain(task: Dispatch) {
    for (const report of task.reports) {
      if (report.delivery !== 'pending') continue
      await deliver(task, report)
      if (report.delivery === 'pending') break
    }
  }

  async function record(task: Dispatch, input: ReportInput, requestId: string) {
    const reportId = keyOf(task.dispatchId, requestId)
    const summary = host.redact(input.summary)
    let report = task.reports.find(r => r.reportId === reportId)
    if (report) {
      if (report.kind !== input.kind || report.entryId !== input.entryId || report.summary !== summary) throw conflict()
    } else {
      if (!active(task)) throw new HelmxError('dispatch_not_pending', `Dispatch ${task.dispatchId} is not waiting for a report`, 409)
      const { projectId, dispatchId, sourceConversationId, targetConversationId } = task
      const last = task.reports.at(-1)
      report = {
        projectId, dispatchId, sourceConversationId, targetConversationId, reportId, kind: input.kind, summary,
        createdAt: Math.max(Date.now(), (last?.createdAt ?? 0) + 1), delivery: 'pending',
        ...(input.entryId !== undefined ? { entryId: input.entryId } : {}),
      }
      await ledger.saveReport(task, report)
      await track(task)
      store.changed()
    }
    await drain(task)
    return reportView(report)
  }

  registerDispatchActions(ctx, {
    dispatch: (input, context) => store.exclusive(() => dispatch(input, context)),
    report: (input, context) => store.exclusive(async () => {
      const id = caller(input.conversationId, context)
      const task = ledger.records.get(input.dispatchId)
      if (!task) throw new HelmxError('not_found', `Unknown project dispatch ${input.dispatchId}`, 404)
      if (task.targetConversationId !== id) throw new HelmxError('conversation_scope_violation', `Dispatch ${task.dispatchId} is not assigned to #${id}`, 403)
      member(ctx, store, task.projectId, id)
      if (task.state === 'sending') await confirm(task)
      return record(task, input, keyOf('report', input.requestId ?? context.callId ?? keyOf(input.kind, input.summary, input.entryId)))
    }),
    list({ projectId, dispatchId, sourceConversationId, targetConversationId, offset = 0, limit = 30 }) {
      store.require(projectId)
      const matches = tasks().filter(t => t.projectId === projectId && (!dispatchId || t.dispatchId === dispatchId)
        && (!sourceConversationId || t.sourceConversationId === sourceConversationId) && (!targetConversationId || t.targetConversationId === targetConversationId))
        .sort((a, b) => b.createdAt - a.createdAt)
      return { total: matches.length, dispatches: matches.slice(offset, offset + limit).map(task => {
        const { state: _, fingerprint: _fingerprint, ...view } = task
        return { ...view, status: status(task) }
      }) }
    },
  })

  // A completed turn can be just a progress update. Only the assignee can declare a result.
  async function settle({ conversation, inputs, outcome, error }: TurnSettledPayload) {
    for (const input of inputs) {
      if (input.origin !== 'agent' || input.meta?.['renderer'] !== 'projects:dispatch') continue
      const id = input.meta['dispatchId']
      const task = typeof id === 'string' && ledger.records.get(id)
      if (!task || !active(task) || task.targetConversationId !== conversation.id || task.reports.length) continue
      await record(task, { dispatchId: task.dispatchId, kind: 'blocked', summary: (error || `Turn ${outcome}`).slice(0, 8000),
        entryId: conversation.lastEntryId }, 'interrupted')
    }
  }

  async function checkBlocker(task: Dispatch, recovering = false) {
    if (!active(task)) return
    const target = getConversationOrUndefined(host, task.targetConversationId)
    if (!target) return
    const submission = await host.getConversationSubmission(target.id, submissionKey(task))
    const waiting = target.pendingAskCount > 0 && submission?.status === 'placed'
    const failed = (recovering || target.status === 'error') && submission?.status === 'unanswered' && !task.reports.length
    if (!waiting && !failed) return
    const requestId = waiting ? keyOf('ask', target.pendingAskSince ?? target.stateChangeSeq) : 'interrupted'
    if (task.reports.some(r => r.reportId === keyOf(task.dispatchId, requestId))) return
    const summary = waiting ? `Conversation #${target.id} is waiting for an answer.` : target.lastError || `Dispatch to #${target.id} was interrupted without an answer.`
    await record(task, { dispatchId: task.dispatchId, kind: 'blocked', summary: summary.slice(0, 8000), entryId: target.lastEntryId }, requestId)
  }

  const live = new Set<Promise<void>>()
  let running = false
  function background(fn: () => Promise<void>) {
    if (!running || host.isClosing) return
    const job = store.exclusive(fn).catch(detail => {
      reportPluginError(host, { logTag: 'projects', title: 'Project dispatch recovery failed', detail })
    }).finally(() => live.delete(job))
    live.add(job)
    return job
  }
  function retry(id?: number) {
    if (!ledger.outbox.size) return
    const relevant = (task: Dispatch) => id === undefined || recipient(task) === id
    if ([...ledger.outbox].some(relevant)) return background(async () => {
      for (const task of ledger.outbox) if (relevant(task)) await drain(task)
    })
  }
  ctx.hook.onTurnSettled(payload => {
    if (payload.outcome !== 'completed' && payload.inputs.some(input => input.meta?.['renderer'] === 'projects:dispatch')) return background(() => settle(payload))
  })
  const unsub: Array<() => void> = []
  ctx.service({
    id: 'project-dispatch', prepare: ledger.prepare,
    start() {
      running = true
      unsub.push(host.onEvent('conversation.upsert', ({ conversation }) => {
        const { id, pendingAskCount, status } = conversation
        if ((pendingAskCount || status === 'error') && outstanding(id).length) return background(async () => {
          for (const task of outstanding(id)) await checkBlocker(task)
        })
        if (!pendingAskCount) return retry(id)
      }), host.onEvent('node.changed', ({ node }) => { if (node.online) return retry() }),
      host.onEvent('plugin.doc.updated', ({ doc }) => {
        if (doc.pluginId === ctx.pluginId && doc.name === PROJECT_DIRECTORY_DOC) return retry()
      }))
    },
    liveTasks: () => live.size ? [`project-dispatch:${live.size}`] : [],
    async stop() {
      running = false
      for (const off of unsub.splice(0)) off()
      await Promise.all(live)
    },
  })

  return {
    pending: id => tasks().some(t => (active(t) || t.state === 'sending') && (t.targetConversationId === id || t.route === 'source' && t.sourceConversationId === id)),
    instruction(id) {
      const open = outstanding(id)
      if (!open.length) return undefined
      return `Pending project dispatches: ${open.map(t => `${t.dispatchId} (${status(t)})`).join(', ')}. ${guidance}`
    },
    latest(projectId, id) {
      let latest: ProjectReport | undefined
      for (const task of ledger.byTarget.get(id) ?? []) {
        if (task.projectId !== projectId) continue
        const last = task.reports.at(-1)
        if (last && (!latest || last.createdAt >= latest.createdAt)) latest = last
      }
      if (!latest) return undefined
      const { kind, summary, createdAt, entryId } = latest
      return { kind, summary, createdAt, ...(entryId !== undefined ? { entryId } : {}) }
    },
    removeProject: projectId => ledger.removeIf(t => t.projectId === projectId),
    removeConversation: id => ledger.removeIf(t => t.targetConversationId === id || t.route === 'source' && t.sourceConversationId === id),
    async reconcile() {
      for (const task of ledger.records.values()) {
        if (task.state !== 'preparing' || store.membership(task.targetConversationId)) continue
        const project = store.get(task.projectId)
        if (project && !project.archivedAt && getConversationOrUndefined(host, task.targetConversationId)
          && (task.route === 'main' || belongs(task.projectId, task.sourceConversationId))) {
          await store.attach(task.projectId, task.targetConversationId, 'open')
        }
      }
      await ledger.removeIf(t => !store.get(t.projectId) || !belongs(t.projectId, t.targetConversationId)
        || t.route === 'source' && !belongs(t.projectId, t.sourceConversationId))
      for (const task of ledger.records.values()) {
        if (task.state !== 'pending' && !await confirm(task)) {
          // Missing evidence is not authorization to dispatch again after a restart.
          task.state = 'failed'
          task.error ??= 'No recorded submission. Retry the original request explicitly.'
          await ledger.save(task)
          continue
        }
        if (active(task) || ledger.outbox.has(task)) await track(task)
        if (active(task)) await checkBlocker(task, true)
        if (ledger.outbox.has(task)) await drain(task)
      }
    },
  }
}
