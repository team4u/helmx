import { HelmxError, type ConversationSubmissionInfo, type HelmxPluginContext } from '@helmx/protocol'
import { compactOneLine } from '../search-utils.js'
import { getConversationOrUndefined } from '../shared-helpers.js'
import { scopeProvider } from './contracts.js'
import { dispatchDiagnostic, reportMeta } from './dispatch-actions.js'
import { active, deliveryFailure, keyOf, latestReport, reportInputKey, unfinished, type Dispatch, type DispatchLedger, type Report } from './dispatch-ledger.js'
import type { DispatchScope } from './dispatch-scope.js'
import { assertAvailable, assertOnline, scopeChanged } from './dispatch-target.js'
import { topLevel } from './member.js'
import { invalidWork, type createWorkIndex } from './work-index.js'

const guidance = 'Evidence only. Verify the current requirement before accepting. Include a safe userMessage with the verified outcome in accept. For a single combined final reply use work_publish with all reviewed workIds and link each execution. Handle rework privately. For a genuine decision or final failure set needsUser=true in work_publish and explain why and what to do. Never echo reports or duplicate an existing ask.'

function finish(report: Report, recipient?: number, error?: string) {
  delete report.attemptedConversationId
  if (error) report.error = error
  else delete report.error
  report.delivery = recipient === undefined ? 'stored' : 'delivered'
  if (recipient !== undefined) report.recipientConversationId = recipient
}

function admit(report: Report, id: number, receipt: ConversationSubmissionInfo) {
  // Queued inputs can still be withdrawn. Preserve the attempted recipient until placement is known.
  if (receipt.status !== 'queued') finish(report, receipt.unplaced ? undefined : id)
}

export function createReportOutbox(
  ctx: HelmxPluginContext, ledger: DispatchLedger, directory: DispatchScope,
  index: ReturnType<typeof createWorkIndex>, changed: (id: string) => void,
) {
  const { host } = ctx
  const { recipient, exists } = directory
  const received = (id: number, key: string) => exists(id) ? host.getConversationSubmission(id, key) : undefined

  function needsNotification(task: Dispatch, report: Report) {
    if (report.revision !== task.revision || !unfinished(task) || task.paused || task.stopping) return false
    // A directly actionable AskDoc already reaches the user through the work projection.
    if (report.askKey && index.view(task).ask) return false
    return report.kind !== 'blocked' || (exists(task.targetConversationId) && active(task)
      && task.reports.at(-1) === report && ledger.currentBlocker(task, report))
  }

  // Persist the recipient and exact submission key before admission, for both single and batch sends.
  function beginAttempt(task: Dispatch, report: Report, id: number, batchKey?: string) {
    if (batchKey) report.batchKey = batchKey
    else delete report.batchKey
    report.ownerVersion = task.takeover?.version ?? 0
    report.attemptedConversationId = id
    return ledger.saveReport(task, report)
  }

  async function send(task: Dispatch, report: Report, id: number) {
    const target = topLevel(ctx, id)
    assertAvailable(target, true)
    assertOnline(ctx, target.nodeId ?? 'local')
    // A missing batch receipt authorizes a new attempt only under the member's own key.
    await beginAttempt(task, report, id)
    const requestId = reportInputKey(report)
    const assertOwner = (): undefined => { if (id !== recipient(task)) throw scopeChanged() }
    assertOwner()
    const opts = {
      requestId, quiet: true, meta: reportMeta({ ...report, recipientConversationId: id }), assertBeforeCommit: assertOwner,
      whenBusy: 'reject' as const, whenPendingAsk: 'reject' as const, expectedStateSeq: target.stateChangeSeq,
    }
    const sender = report.reportedByConversationId === undefined ? `#${task.targetConversationId}`
      : `#${report.reportedByConversationId} on behalf of #${task.targetConversationId}`
    await host.deliverAgentReport(id, `[${report.kind} from ${sender}]\n${report.summary}\n\nReport ${report.reportId} for work ${task.dispatchId}, revision ${report.revision}. Quiet review. ${guidance}`, opts)
    const receipt = await received(id, requestId)
    if (!receipt) throw new HelmxError('report_not_admitted', `No submission recorded for report ${report.reportId}`, 409)
    admit(report, id, receipt)
  }

  async function deliver(task: Dispatch, report: Report, verifyOnly = false) {
    const previousError = report.error
    try {
      const prior = report.attemptedConversationId
      const receipt = prior !== undefined ? await received(prior, reportInputKey(report)) : undefined
      const id = recipient(task)
      if (prior !== undefined && !exists(prior)) {
        // Deletion destroys admission history. Never re-send an ambiguous notification elsewhere.
        finish(report, undefined, `Delivery to deleted conversation #${prior} could not be verified`)
      } else if (prior !== undefined && receipt) {
        admit(report, prior, receipt)
      } else if (verifyOnly) {
        delete report.batchKey
        delete report.attemptedConversationId
      } else if (!needsNotification(task, report)) {
        finish(report)
      } else if (id === undefined || !exists(id)) {
        const unavailable = directory.placement(task) === 'unavailable' || (task.takeover?.scope && !scopeProvider(ctx, task.takeover.scope.pluginId))
        report.error = unavailable ? 'Cannot verify the owner until the project directory is available' : 'Awaiting an active owner for delivery'
      } else if (id === task.targetConversationId) {
        finish(report)
      } else {
        await send(task, report, id)
      }
    } catch (error) {
      // A busy reviewer is ordinary backpressure, not a failed notification.
      if (!(error instanceof HelmxError && (error.code === 'conversation_busy' || error.code === 'ask_pending'))) {
        report.error = dispatchDiagnostic(ctx, error)
        report.issue = deliveryFailure(report.issue, report.revision, 'report', report.error)
      }
    }
    await ledger.saveReport(task, report)
    if (report.delivery !== 'pending' || report.error !== previousError) changed(task.dispatchId)
  }

  // Submission keys are local to a conversation. Resolve every earlier attempt before changing recipients.
  async function verifyReports(task: Dispatch) {
    for (const report of task.reports) {
      if (report.delivery !== 'pending' || report.attemptedConversationId === undefined) continue
      await deliver(task, report, true)
      if (report.attemptedConversationId !== undefined) throw invalidWork('Cannot verify the previous report admission')
    }
  }

  async function drain(task: Dispatch) {
    for (const report of task.reports) {
      if (report.delivery !== 'pending') continue
      await deliver(task, report)
      if (report.delivery === 'pending') return false
    }
    return true
  }

  // Busy owners can accumulate several independent results. Commit a common key before waking once.
  async function batchResults(id: number) {
    const target = getConversationOrUndefined(host, id)
    if (!target || target.pendingAskCount || target.status === 'working' || target.status === 'blocked' || !host.nodeIpc.isOnline(target.nodeId ?? 'local')) return
    const rows: Array<{ task: Dispatch; report: Report }> = []
    for (const task of ledger.outbox) {
      const report = latestReport(task)
      if (recipient(task) !== id || task.targetConversationId === id || !unfinished(task) || task.paused || task.stopping) continue
      if (report?.delivery !== 'pending' || report.kind !== 'result' || report.attemptedConversationId !== undefined) continue
      if (task.reports.some(r => r !== report && r.delivery === 'pending')) continue
      rows.push({ task, report })
      if (rows.length === 16) break
    }
    if (rows.length < 2) return
    const requestId = `collaboration:batch:${keyOf(id, rows.map(r => r.report.reportId))}`
    const facts = rows.map(({ task, report }) => ({
      workId: task.dispatchId, revision: task.revision, reportId: report.reportId, summary: compactOneLine(report.summary, 300),
      reportedByConversationId: report.reportedByConversationId ?? task.targetConversationId,
    }))
    for (const { task, report } of rows) await beginAttempt(task, report, id, requestId)
    const ownerChanged = () => rows.some(({ task }) => recipient(task) !== id)
    if (ownerChanged()) return
    try {
      await host.deliverAgentReport(id, `Quiet review. Inspect each full report and requirement with dispatches. Accept or amend independently. ${guidance}\n${JSON.stringify(facts)}`, {
        assertBeforeCommit: () => { if (ownerChanged()) throw scopeChanged() },
        requestId, quiet: true, whenBusy: 'reject', whenPendingAsk: 'reject', expectedStateSeq: target.stateChangeSeq, meta: { renderer: 'collaboration:batch', workIds: rows.map(r => r.task.dispatchId) },
      })
    } catch (error) {
      // Individual drain rechecks the batch receipt even after an ambiguous transport error.
      for (const { report } of rows) {
        report.error = dispatchDiagnostic(ctx, error)
        report.issue = deliveryFailure(report.issue, report.revision, 'report', report.error)
      }
    }
  }
  return { drain, verifyReports, batchResults }
}
