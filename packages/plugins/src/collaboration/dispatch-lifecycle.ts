import { HelmxError, type HelmxPluginContext, type PluginActionContext } from '@helmx/protocol'
import { scopeProvider, type FollowUps } from './contracts.js'
import { dispatchDiagnostic, type CloseDispatchInput } from './dispatch-actions.js'
import { active, clearWaitAndPause, latestReport, unfinished, type Dispatch, type DispatchLedger } from './dispatch-ledger.js'
import type { createReportOutbox } from './dispatch-outbox.js'
import { recordSubmission, type createDispatchProgress } from './dispatch-progress.js'
import type { DispatchScope } from './dispatch-scope.js'
import { assertActive, bindPeer, scopeChanged } from './dispatch-target.js'
import { caller, topLevel } from './member.js'
import type { registerWorkActions } from './work-actions.js'
import { assertRevision, invalidWork } from './work-index.js'
import type { registerWorkEffects } from './work-effect.js'

export type DispatchLifecycle = ReturnType<typeof createDispatchLifecycle>

export function createDispatchLifecycle(ctx: HelmxPluginContext, ledger: DispatchLedger, deps: {
  followUps: FollowUps
  directory: DispatchScope
  work: ReturnType<typeof registerWorkActions>
  effects: ReturnType<typeof registerWorkEffects>
  outbox: ReturnType<typeof createReportOutbox>
  background(fn: () => Promise<void>): void
  onSubmission: ReturnType<typeof createDispatchProgress>['onSubmission']
  clearProgress(id: string): void
  changed(id: string | string[]): void
}) {
  const { followUps, directory, work, effects, outbox, background, clearProgress, changed } = deps
  const { exists, placement } = directory

  async function track(task: Dispatch, admitted = false) {
    const id = task.targetConversationId
    if (!exists(id) || task.local) return
    const previous = followUps.get(id)
    const state = [...ledger.byTarget.get(id) ?? []].some(t => !t.local && unfinished(t)) ? 'open' : task.state === 'closed' ? null : 'resolved'
    // Opening is an admission event. Replaying it would undo manual untracking or resolution.
    const automatic = state === 'open' ? admitted : task.autoTracked && previous === 'open'
    if (automatic && previous !== state) await followUps.set(id, state)
    else if (!admitted) followUps.refresh(id)
  }

  function orphaned(task: Dispatch) {
    if (effects.uncertain(task.dispatchId) || effects.pending(task.dispatchId)) return false
    // The source needs the original admission record for retries. A reviewer may still
    // publish a quiet turn or inspect receipts after accepting a deleted worker's result.
    if (exists(task.sourceConversationId) || (task.takeover && exists(task.takeover.conversationId))) return false
    return !unfinished(task) || !exists(task.targetConversationId)
  }

  async function removeIf(predicate: (task: Dispatch) => boolean) {
    const removed = await ledger.removeIf(predicate)
    if (removed.length) {
      await effects.prune(removed)
      for (const id of removed) clearProgress(id)
      work.waits.refresh()
      changed(removed)
    }
  }

  async function drain(task: Dispatch) {
    if (await outbox.drain(task) && orphaned(task)) await removeIf(t => t === task)
  }

  async function endExecution(task: Dispatch) {
    delete task.wake
    clearWaitAndPause(task)
    await ledger.save(task)
    work.waits.refresh()
  }

  async function closeTask(task: Dispatch) {
    if (task.state === 'closed') return
    if (task.submissionId) await work.withdraw(task, false)
    ledger.unwatch(task)
    task.state = 'closed'
    clearProgress(task.dispatchId)
    await endExecution(task)
    await track(task)
    await drain(task)
    changed(task.dispatchId)
  }

  async function close({ dispatchId, conversationId, expectedRevision }: CloseDispatchInput, context: PluginActionContext) {
    const task = ledger.records.get(dispatchId)
    if (!task) throw new HelmxError('not_found', 'Unknown dispatch', 404)
    if (directory.recipient(task) !== caller(conversationId, context)) throw invalidWork('Only the current owner can end follow-up')
    assertRevision(task, expectedRevision)
    if (effects.uncertain(dispatchId) || task.local || task.waiting || work.children(task).length) throw invalidWork('Use work_update to resolve related commitments')
    if (active(task)) {
      await effects.cancelPending(dispatchId)
      await closeTask(task)
    } else if (task.state !== 'closed') throw new HelmxError('dispatch_not_pending', 'This request is not awaiting a report', 409)
    return { closed: true as const }
  }

  async function confirm(task: Dispatch) {
    const submission = await ledger.submissionFor(task)
    if (!submission) return false
    if (submission.unplaced) { await closeTask(task); return true }
    const others = ledger.outstanding(task.targetConversationId)
    task.autoTracked ??= followUps.get(task.targetConversationId) !== 'open' || others.some(t => t.autoTracked)
    task.state = 'pending'
    delete task.attachmentIds
    delete task.creation
    recordSubmission(task, submission)
    delete task.error
    await ledger.save(task)
    deps.onSubmission(task, submission)
    changed(task.dispatchId)
    await track(task, true)
    return true
  }

  async function missingWorker(task: Dispatch) {
    ledger.unwatch(task)
    clearProgress(task.dispatchId)
    if (!unfinished(task)) return
    await effects.cancelPending(task.dispatchId)
    // A pause can never be resumed after deletion. Keep the revision for acceptance
    // (which independently checks live executions), or for an explicit cancellation.
    if (task.stopping?.cancel === false) {
      delete task.stopping
      await ledger.save(task)
    }
    if (latestReport(task)?.kind === 'result') return
    // A deleted worker can neither resume nor prove success. Keep its original evidence for review.
    const error = `Execution interrupted. Conversation #${task.targetConversationId} was deleted.`
    if (task.state !== 'failed' || task.error !== error) {
      task.state = 'failed'
      task.error = error
      task.updatedAt = Date.now()
      await endExecution(task)
    }
  }

  async function removeConversation(id: number) {
    const involved = (t: Dispatch) => t.targetConversationId === id || t.sourceConversationId === id || t.takeover?.conversationId === id
    for (const task of [...ledger.records.values()].filter(involved)) {
      if (task.targetConversationId === id) await missingWorker(task)
      if (ledger.outbox.has(task)) await drain(task)
      if (!orphaned(task)) changed(task.dispatchId)
    }
    await removeIf(t => involved(t) && orphaned(t))
  }

  async function reconcileMove(task: Dispatch) {
    // An unbound reservation or an unavailable directory cannot prove that the worker moved.
    if (!unfinished(task) || task.creation?.bindingPending || placement(task) !== 'moved') return false
    await effects.cancelPending(task.dispatchId)
    if (!task.stopping && !effects.uncertain(task.dispatchId)) await closeTask(task)
    else if (ledger.outbox.has(task)) await drain(task)
    return true
  }

  // A verified external receipt may release the last blocker after startup reconciliation.
  function afterEffect(id: string) {
    changed(id)
    const task = ledger.records.get(id)
    if (!task || effects.uncertain(id) || (!orphaned(task) && placement(task) !== 'moved')) return
    void background(async () => {
      if (ledger.records.get(id) !== task) return
      await reconcileMove(task)
      if (orphaned(task)) await removeIf(t => t === task)
    })
  }

  async function recoverBinding(task: Dispatch) {
    const destination = task.scope ?? task.targetScope
    if (destination && !scopeProvider(ctx, destination.pluginId)) return false
    try {
      const origin = task.scope ?? task.sourceScope
      const sender = topLevel(ctx, task.sourceConversationId)
      assertActive(sender)
      const group = scopeProvider(ctx)?.impl.resolve(sender.id)
      if (group?.id !== origin?.id || group?.archived) throw scopeChanged()
      await bindPeer(ctx, ledger, task)
    } catch (error) {
      task.error = dispatchDiagnostic(ctx, error)
    }
    return true
  }

  async function reconcile(progress: ReturnType<typeof createDispatchProgress>) {
    await effects.prune()
    for (const task of ledger.records.values()) {
      if (!exists(task.targetConversationId)) {
        await missingWorker(task)
        await reconcileMove(task)
      } else if (task.state !== 'closed') {
        if (task.creation?.bindingPending && !await recoverBinding(task)) continue
        const confirmed = task.state === 'pending' || await confirm(task)
        if (await reconcileMove(task)) continue
        if (!confirmed) {
          // Missing evidence is not authorization to dispatch again after a restart.
          const failed = task.state === 'failed' && !!task.error
          task.state = 'failed'
          task.error ??= 'No recorded submission. Retry the original request explicitly.'
          await ledger.save(task)
          if (!failed) changed(task.dispatchId)
          continue
        }
        if (ledger.outbox.has(task)) await track(task)
        if (task.wake) await work.flush(task)
        if (active(task)) await progress.checkBlocker(task, true)
        progress.schedule(task)
      }
      if (ledger.outbox.has(task)) await drain(task)
    }
    await removeIf(orphaned)
    work.waits.refresh()
    if (ledger.open.size) changed('')
  }

  return { track, drain, confirm, close, closeTask, removeConversation, afterEffect, reconcile }
}
