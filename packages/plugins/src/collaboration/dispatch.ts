import type { ConversationTrackingDoc, HelmxPluginContext } from '@helmx/protocol'
import type { Coordination, FollowUps } from './contracts.js'
import { registerDispatchActions } from './dispatch-actions.js'
import { createDispatchAdmission } from './dispatch-admission.js'
import type { DispatchLedger } from './dispatch-ledger.js'
import { createDispatchLifecycle } from './dispatch-lifecycle.js'
import { createReportOutbox } from './dispatch-outbox.js'
import { createDispatchProgress } from './dispatch-progress.js'
import { createDispatchQueries } from './dispatch-query.js'
import { createDispatchReports } from './dispatch-reports.js'
import { createDispatchRuntime, registerDispatchService } from './dispatch-runtime.js'
import { createDispatchScope } from './dispatch-scope.js'
import { registerWorkActions } from './work-actions.js'
import { registerWorkEffects } from './work-effect.js'
import { createWorkIndex } from './work-index.js'
import { registerWorkOwnerCandidates } from './work-owner-candidates.js'

export type { DispatchIdentity, DispatchList, ReportOutput } from './dispatch-actions.js'

export function registerCoordination(
  ctx: HelmxPluginContext, followUps: FollowUps, ledger: DispatchLedger, changed: (dispatchId: string | string[]) => void,
): Coordination & { projection(): ConversationTrackingDoc['work'] } {
  const runtime = createDispatchRuntime(ctx)
  const directory = createDispatchScope(ctx)
  const { exclusive, background, running } = runtime
  const { allowed, ownerBinding, exists } = directory
  registerWorkOwnerCandidates(ctx, directory.resolveOwnerBinding)
  const index = createWorkIndex(ctx, ledger, {
    owner: directory.recipient, allowed, changed, blocked: task => ledger.visibleStatus(task) === 'blocked',
    approval: id => effects.approval(id), uncertain: id => effects.uncertain(id),
  })
  const effects = registerWorkEffects(ctx, {
    delegatedWorker(id) {
      const task = ledger.records.get(id)
      if (task && (!task.local || task.takeover)) return task.targetConversationId
    },
    canInspect(id, context) {
      const task = index.resolve(id)
      if (exists(task.targetConversationId)) return false
      return index.ownerOf(task) === context.conversationId || (context.authKind === 'user' && !!ownerBinding(context.conversationId))
    },
    check(id, revision, actor) { index.check(index.resolve(id), revision, actor) },
    changed(id) { lifecycle.afterEffect(id) },
  })
  const outbox = createReportOutbox(ctx, ledger, directory, index, changed)
  const onSubmission: ReturnType<typeof createDispatchProgress>['onSubmission'] = (task, receipt) => progress.onSubmission(task, receipt)
  const work = registerWorkActions(ctx, ledger, index, {
    exclusive, running, allowed, ownerBinding, changed, onSubmission, verifyReports: outbox.verifyReports,
    handoffEffects: effects.handoff, cancelEffect: effects.cancelPending, uncertain: effects.uncertain,
    closeTask: task => lifecycle.closeTask(task), track: task => lifecycle.track(task), drain: task => lifecycle.drain(task),
  })
  const clearProgress = (id: string) => progress.clear(id)
  const lifecycle = createDispatchLifecycle(ctx, ledger, { followUps, directory, work, effects, outbox, background, onSubmission, clearProgress, changed })
  const { report, block } = createDispatchReports(ctx, ledger, { directory, index, effects, lifecycle, confirmWake: work.confirmWake, clearProgress, changed })
  const progress = createDispatchProgress(ctx, ledger, {
    work, block, allowed, uncertain: effects.uncertain, running, background, closeTask: lifecycle.closeTask, changed,
  })
  const dispatch = createDispatchAdmission(ctx, ledger, { directory, index, work, confirm: lifecycle.confirm, changed })
  const { list, coordination } = createDispatchQueries(ctx, ledger, index, directory, runtime.assertRunning)
  registerDispatchActions(ctx, {
    dispatch: (input, context) => exclusive(() => dispatch(input, context)),
    report: (input, context) => exclusive(() => report(input, context)),
    close: (input, context) => exclusive(() => lifecycle.close(input, context)),
    list,
  })
  registerDispatchService(ctx, ledger, { runtime, work, progress, directory, lifecycle, batchResults: outbox.batchResults, changed })
  return coordination
}
