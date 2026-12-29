import { type HelmxPluginContext } from '@helmx/protocol'
import { scopeProvider, type FollowUps } from './contracts.js'
import { dispatchDiagnostic } from './dispatch-actions.js'
import { active, clearWaitAndPause, clearWake, latestReport, unfinished, type Work, type WorkLedger } from './work-ledger.js'
import type { createReportOutbox } from './dispatch-outbox.js'
import { recordSubmission, type createDispatchProgress } from './dispatch-progress.js'
import type { DispatchScope } from './dispatch-scope.js'
import { assertActive, bindPeer, scopeChanged } from './dispatch-target.js'
import { topLevel } from './member.js'
import type { registerWorkActions } from './work-actions.js'
import type { registerWorkEffects } from './work-effect.js'

export type DispatchLifecycle = ReturnType<typeof createDispatchLifecycle>

export function createDispatchLifecycle(ctx: HelmxPluginContext, ledger: WorkLedger, deps: {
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

  async function track(task: Work, admitted = false) {
    const id = task.targetConversationId
    if (!exists(id) || task.local) return
    const previous = followUps.get(id)
    const open = [...ledger.byTarget.get(id) ?? []].some(t => !t.local && unfinished(t.workId === task.workId ? task : t))
    const state = open ? 'open' : task.state === 'closed' ? null : 'resolved'
    // Opening is an admission event. Replaying it would undo manual untracking or resolution.
    const automatic = state === 'open' ? admitted : task.autoTracked && previous === 'open'
    if (automatic && previous !== state) await followUps.set(id, state)
  }

  function orphaned(task: Work) {
    if (effects.uncertain(task.workId) || effects.pending(task.workId)) return false
    // The source needs the original admission record for retries. A reviewer may still
    // publish a quiet turn or inspect receipts after accepting a deleted worker's result.
    if (exists(task.sourceConversationId) || (task.takeover && exists(task.takeover.conversationId))) return false
    return !unfinished(task) || !exists(task.targetConversationId)
  }

  async function removeIf(predicate: (task: Work) => boolean) {
    const removed = await ledger.removeIf(predicate)
    if (removed.length) {
      await effects.prune(removed)
      for (const id of removed) clearProgress(id)
      work.waits.refresh()
      changed(removed)
    }
  }

  async function drain(task: Work) {
    if (await outbox.drain(task) && orphaned(task)) await removeIf(t => t === task)
  }

  async function endExecution(task: Work) {
    clearWake(task)
    clearWaitAndPause(task)
    await ledger.save(task)
    work.waits.refresh()
  }

  async function closeTask(task: Work, recovering = false) {
    if (task.state === 'closed') return
    const command = task.stopping?.stopWaiting
    const next: Work = { ...task, state: 'closed' }
    try {
      if (command) await effects.cancelPending(task.workId)
      if (task.submissionId) await work.withdraw(task, false)
      // Keep the durable stop intent until the automatic follow-up has been settled.
      if (command) await track(next)
    } catch (error) {
      if (!command) throw error
      const stopping = { revision: task.revision, stopWaiting: command, error: dispatchDiagnostic(ctx, error) }
      await ledger.save({ ...task, stopping })
      changed(task.workId)
      if (!recovering) throw error
      return
    }
    if (command) {
      next.lastCommand = command
      next.stoppedWaiting = true
      next.updatedAt = Date.now()
      delete next.stopping
    }
    await endExecution(next)
    ledger.unwatch(task)
    clearProgress(task.workId)
    if (!command) await track(task)
    await drain(task)
    changed(task.workId)
  }

  async function confirm(task: Work) {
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
    changed(task.workId)
    await track(task, true)
    return true
  }

  async function missingWorker(task: Work) {
    ledger.unwatch(task)
    clearProgress(task.workId)
    if (!unfinished(task)) return
    if (task.stopping?.stopWaiting) return closeTask(task)
    await effects.cancelPending(task.workId)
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
    const involved = (t: Work) => t.targetConversationId === id || t.sourceConversationId === id || t.takeover?.conversationId === id
    for (const task of [...ledger.records.values()].filter(involved)) {
      if (task.targetConversationId === id) await missingWorker(task)
      if (ledger.outbox.has(task)) await drain(task)
      if (!orphaned(task)) changed(task.workId)
    }
    await removeIf(t => involved(t) && orphaned(t))
  }

  async function reconcileMove(task: Work) {
    // An unbound reservation or an unavailable directory cannot prove that the worker moved.
    if (!unfinished(task) || task.creation?.bindingPending || placement(task) !== 'moved') return false
    await effects.cancelPending(task.workId)
    if (!task.stopping && !effects.uncertain(task.workId)) await closeTask(task)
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

  async function recoverBinding(task: Work) {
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
      // A withdrawn receipt may already be unplaced. Finish its original command before ordinary recovery.
      if (task.stopping?.stopWaiting) {
        await closeTask(task, true)
        continue
      }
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
          if (!failed) changed(task.workId)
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

  return { track, drain, confirm, closeTask, removeConversation, afterEffect, reconcile }
}
