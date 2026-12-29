import { HelmxError, pickDefinedFields, type HelmxPluginContext, type PluginActionContext } from '@helmx/protocol'
import { CONVERSATION_ACTIVITY_CAPABILITY_ID, type ConversationActivityCapability } from '../contracts.js'
import { dispatchRoute, requestConflict, type ReportInput } from './dispatch-actions.js'
import { active, clearWake, keyOf, reportView, type Dispatch, type DispatchLedger, type Report } from './dispatch-ledger.js'
import type { DispatchLifecycle } from './dispatch-lifecycle.js'
import type { DispatchScope } from './dispatch-scope.js'
import { scopeChanged, verifyEnvironment } from './dispatch-target.js'
import { memberId, topLevel } from './member.js'
import type { registerWorkActions } from './work-actions.js'
import type { registerWorkEffects } from './work-effect.js'
import { assertRevision, invalidWork, type createWorkIndex } from './work-index.js'

async function verifyEvidence(ctx: HelmxPluginContext, task: Dispatch, input: ReportInput) {
  for (const evidence of input.evidence ?? []) {
    const { runId, conversationId, entryId, artifactId } = evidence
    if (runId) {
      const providers = ctx.consume<ConversationActivityCapability>(CONVERSATION_ACTIVITY_CAPABILITY_ID)
      if (!providers.some(p => p.impl.ownsRun?.(task.dispatchId, input.revision, runId, conversationId))) {
        throw invalidWork('Run not bound to this work revision or conversation')
      }
    } else if (conversationId !== task.targetConversationId) throw invalidWork('Evidence must belong to the assigned conversation')
    if (entryId) await ctx.host.invokeAction('core:conversations', 'entry', { conversationId, entryId })
    if (artifactId && !(await ctx.host.listArtifacts(conversationId)).some(a => a.id === artifactId)) {
      throw invalidWork('Artifact not found in the assigned conversation')
    }
  }
}

export function createDispatchReports(ctx: HelmxPluginContext, ledger: DispatchLedger, deps: {
  directory: DispatchScope
  index: ReturnType<typeof createWorkIndex>
  effects: ReturnType<typeof registerWorkEffects>
  lifecycle: DispatchLifecycle
  confirmWake: ReturnType<typeof registerWorkActions>['confirmWake']
  clearProgress(id: string): void
  changed(id: string): void
}) {
  const { directory, index, effects, lifecycle, clearProgress, changed } = deps

  function assertReportable(task: Dispatch, input: ReportInput) {
    assertRevision(task, input.revision)
    if (task.waiting || task.stopping || (input.kind === 'result' && (effects.uncertain(task.dispatchId) || effects.pending(task.dispatchId)))) {
      throw invalidWork('Work has unresolved commitments')
    }
    if (!active(task)) throw new HelmxError('dispatch_not_pending', `Dispatch ${task.dispatchId} is not waiting for a report`, 409)
  }

  async function record(task: Dispatch, input: ReportInput, reportId: string, previous?: Report, options: { askKey?: string; executionFailed?: boolean; reportedByConversationId?: number } = {}) {
    const { askKey, executionFailed, reportedByConversationId } = options
    const summary = ctx.host.redact(input.summary)
    if (previous) {
      if (previous.revision !== input.revision || keyOf(previous.evidence) !== keyOf(input.evidence)
        || previous.kind !== input.kind || previous.entryId !== input.entryId || previous.summary !== summary) throw requestConflict()
      await lifecycle.drain(task)
      return reportView(previous)
    }

    // Late evidence belongs in history, without changing the current revision's watches or delivery queue.
    const historical = input.revision < task.revision && task.state !== 'preparing' && task.state !== 'failed' && !!(task.local || task.submissionId)
    if (!historical) assertReportable(task, input)
    if (directory.placement(task) === 'moved') throw scopeChanged()
    await verifyEvidence(ctx, task, input)
    const wake = !historical && task.wake
    let acknowledgedWake: string | undefined
    if (wake) {
      if (askKey || !directory.allowed(task)) throw invalidWork('Work has an unresolved notification')
      const receipt = await ctx.host.getConversationSubmission(task.targetConversationId, wake.key)
      if (receipt) {
        await deps.confirmWake(task, wake, receipt)
        if (receipt.unplaced || receipt.status === 'queued') throw invalidWork('Work notification not placed')
      } else {
        // Only an explicit current report can confirm an independently received amendment.
        if (!wake.issue || wake.queued || wake.reason !== 'amend') throw invalidWork('Work has an unresolved notification')
        const recheck = await verifyEnvironment(ctx, task, topLevel(ctx, task.targetConversationId))
        recheck(topLevel(ctx, task.targetConversationId))
        acknowledgedWake = wake.key
      }
      if (!directory.allowed(task)) throw scopeChanged()
      assertReportable(task, input)
    }
    const report: Report = {
      ...dispatchRoute(task), reportId, kind: input.kind, summary, createdAt: ledger.nextReportAt(task),
      ...(executionFailed && { executionFailed: true as const }),
      ...(reportedByConversationId !== undefined && { reportedByConversationId }),
      ...(acknowledgedWake && { acknowledgedWake }),
      revision: input.revision, ...pickDefinedFields(input, 'entryId', 'evidence'),
      delivery: historical ? 'stored' : 'pending', ...(!historical && askKey && { askKey }),
    }
    if (!historical) clearProgress(task.dispatchId)
    await ledger.saveReport(task, report)
    if (acknowledgedWake) {
      const next = { ...task }
      clearWake(next, 'acknowledged')
      await ledger.save(next)
    }
    if (historical) {
      changed(task.dispatchId)
      return reportView(report)
    }
    if (askKey) ledger.asking.add(task)
    else ledger.asking.delete(task)
    await lifecycle.track(task)
    changed(task.dispatchId)
    await lifecycle.drain(task)
    return reportView(report)
  }

  async function report(input: ReportInput, context: PluginActionContext) {
    const id = memberId(input.conversationId, context)
    const task = ledger.records.get(input.dispatchId)
    if (!task) throw new HelmxError('not_found', `Unknown dispatch ${input.dispatchId}`, 404)
    if (task.targetConversationId !== id) throw new HelmxError('conversation_scope_violation', `Dispatch ${task.dispatchId} is not assigned to #${id}`, 403)
    topLevel(ctx, id)
    if (task.state === 'sending') await lifecycle.confirm(task)
    const requestId = keyOf('report', input.requestId ?? context.callId ?? keyOf(input.revision, input.kind, input.summary, input.entryId, input.evidence))
    const reportId = keyOf(task.dispatchId, requestId)
    const previous = ledger.findReport(task, reportId)
    if (!previous) {
      if (input.revision > task.revision) assertRevision(task, input.revision)
      const submission = await ledger.submissionFor(task)
      if (submission?.unplaced) await lifecycle.closeTask(task)
      if (input.revision === task.revision && ((!submission && !task.local) || submission?.unplaced || submission?.status === 'queued')) {
        throw new HelmxError('dispatch_not_placed', 'The assigned input has not reached the target conversation.', 409)
      }
      if (input.entryId !== undefined) await ctx.host.invokeAction('core:conversations', 'entry', { conversationId: id, entryId: input.entryId })
    }
    const reportedByConversationId = context.conversationId !== id ? context.conversationId : undefined
    return { ...await record(task, input, reportId, previous, { reportedByConversationId }), next: index.view(task).next }
  }

  // A turn may contain unrelated inputs. Only explicit reports can cite private text and evidence.
  function block(task: Dispatch, requestId: string, summary: string, askKey?: string, executionFailed?: boolean) {
    const reportId = keyOf(task.dispatchId, requestId)
    const input = { dispatchId: task.dispatchId, revision: task.revision, kind: 'blocked' as const, summary }
    return record(task, input, reportId, ledger.findReport(task, reportId), { askKey, executionFailed })
  }
  return { report, block }
}
