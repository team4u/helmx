import type { ConversationSubmissionInfo, HelmxPluginContext, TurnSettledPayload } from '@helmx/protocol'
import { armChunkedTimer, defaultSchedulerClock, type TimerHandle } from '../durable-scheduler.js'
import { getConversationOrUndefined } from '../shared-helpers.js'
import { active, askKey, keyOf, latestReport, submissionKey, type Dispatch, type DispatchLedger } from './dispatch-ledger.js'
import type { createDispatchReports } from './dispatch-reports.js'
import type { registerWorkActions } from './work-actions.js'
import { workExecutions } from './work-index.js'

// Leave time for the worker's own delivery and background execution hand-offs.
const progressDue = () => Date.now() + 30_000
// A fast worker can finish before the sender reads the admission receipt.
export function recordSubmission(task: Dispatch, receipt: ConversationSubmissionInfo) {
  task.submissionId = receipt.id
  if (receipt.status !== 'done') delete task.completion
  delete task.progressDue
  delete task.turnEnded
  if (receipt.status === 'done') {
    task.turnEnded = true
    task.progressDue = progressDue()
  }
}

const interrupted = (task: Dispatch) => `interrupted:${task.revision}`
const workInput = (input: TurnSettledPayload['inputs'][number]) => ['collaboration:dispatch', 'collaboration:work'].includes(String(input.meta?.['renderer']))

export function createDispatchProgress(ctx: HelmxPluginContext, ledger: DispatchLedger, deps: {
  work: ReturnType<typeof registerWorkActions>
  block: ReturnType<typeof createDispatchReports>['block']
  allowed(task: Dispatch): boolean
  uncertain(id: string): boolean
  running(): boolean
  background(fn: () => Promise<void>): Promise<void> | undefined
  closeTask(task: Dispatch): Promise<void>
  changed(id: string): void
}) {
  const { work, block, allowed, uncertain, running, background, closeTask, changed } = deps
  const { queued, asking, visibleStatus } = ledger
  const timers = new Map<string, TimerHandle>()
  const clock = defaultSchedulerClock()

  function clear(id: string) {
    timers.get(id)?.clear()
    timers.delete(id)
  }

  async function markTurnEnded(task: Dispatch) {
    if (task.turnEnded) return
    clear(task.dispatchId)
    task.turnEnded = true
    task.progressDue = progressDue()
    await ledger.save(task)
    changed(task.dispatchId)
  }

  function awaitingReport(task: Dispatch) {
    return active(task) && !task.local && !task.waiting && !task.wake && task.turnEnded && visibleStatus(task) === 'pending'
  }

  function schedule(task: Dispatch) {
    const { dispatchId: id, revision, submissionId } = task
    if (!running() || !awaitingReport(task) || timers.has(id)) return
    timers.set(id, armChunkedTimer(clock, task.progressDue ?? progressDue(), () => {
      clear(id)
      void background(async () => {
        if (task.revision === revision && task.submissionId === submissionId && ledger.records.get(id) === task) await checkProgress(task)
      })
    }))
  }

  function onSubmission(task: Dispatch, receipt: ConversationSubmissionInfo) {
    clear(task.dispatchId)
    if (receipt.status === 'queued') queued.add(task)
    else queued.delete(task)
    schedule(task)
  }

  async function checkProgress(task: Dispatch) {
    if (!awaitingReport(task) || !allowed(task) || uncertain(task.dispatchId) || work.children(task).length) return
    const target = getConversationOrUndefined(ctx.host, task.targetConversationId)
    if (!target || target.pendingAskCount || target.status === 'blocked' || target.status === 'working' || queued.has(task)) return
    const missing: string[] = []
    if (workExecutions(ctx, new Set([target.id]), missing).has(task.dispatchId) || missing.length) return
    if (task.nudged === task.revision) {
      await block(task, `missing:${task.revision}`, 'Execution ended without a verified delivery. Inspect the work before continuing.')
      return
    }
    task.nudged = task.revision
    await work.schedule(task, 'nudge', 'Check the current evidence. Report the outcome or record a concrete blocker or wait. Do not repeat the work.')
  }

  // An unread flag belongs to a conversation. Only attribute it to the exact work input that settled.
  async function settle({ conversation, inputs, outcome, quiet }: TurnSettledPayload) {
    const { id, completionSeq: seq } = conversation
    if (quiet) {
      // Internal receipts advance the sequence without replacing the user's unread answer.
      for (const task of ledger.byTarget.get(id) ?? []) {
        if (conversation.unread && task.completion?.seq === seq - 1 && task.completion.revision === task.revision) {
          task.completion.seq = seq
          await ledger.save(task)
          changed(task.dispatchId)
        }
      }
    }
    const assigned = new Set<Dispatch>()
    for (const input of inputs) {
      if (input.origin !== 'agent' || !workInput(input)) continue
      const key = input.meta?.['dispatchId'] ?? input.meta?.['workId']
      const task = typeof key === 'string' && ledger.records.get(key)
      if (task && task.targetConversationId === id && input.id === submissionKey(task)) assigned.add(task)
    }
    for (const task of assigned) {
      const completed = !quiet && outcome === 'completed' && inputs.length === 1 && seq > 0
      if (completed) task.completion = { revision: task.revision, seq }
      if (!active(task) || task.turnEnded || task.waiting || task.wake || (latestReport(task) && visibleStatus(task) !== 'pending')) {
        // An explicit report can arrive before its turn settles.
        if (completed) {
          await ledger.save(task)
          changed(task.dispatchId)
        }
        continue
      }
      if (outcome === 'completed') {
        await markTurnEnded(task)
        schedule(task)
      } else await block(task, interrupted(task), `Turn ${outcome}`, undefined, outcome === 'failed')
    }
  }

  async function checkBlocker(task: Dispatch, recovering = false) {
    if (!active(task) || task.waiting || task.wake || !task.submissionId) return
    const target = getConversationOrUndefined(ctx.host, task.targetConversationId)
    if (!target) return
    const submission = await ledger.submissionFor(task)
    if (submission?.unplaced) { await closeTask(task); return }
    if (submission?.status === 'done') await markTurnEnded(task)
    if (submission?.status === 'queued') queued.add(task)
    else queued.delete(task)
    const waiting = target.pendingAskCount > 0 && submission?.status === 'placed'
    const failed = (recovering || target.status === 'error') && submission?.status === 'unanswered' && !latestReport(task)
    if (!waiting && !failed) return
    const requestId = waiting ? askKey(target) : interrupted(task)
    const reportId = keyOf(task.dispatchId, requestId)
    if (task.reports.some(r => r.reportId === reportId)) {
      if (waiting && task.reports.at(-1)?.askKey === requestId) asking.add(task)
      return
    }
    const summary = waiting ? `Conversation #${target.id} is waiting for an answer.`
      : `Dispatch to #${target.id} was interrupted without an answer.`
    await block(task, requestId, summary, waiting ? requestId : undefined, failed && !waiting)
  }

  ctx.hook.onTurnSettled(payload => {
    if (payload.inputs.some(workInput) || (payload.quiet && payload.conversation.unread && ledger.byTarget.has(payload.conversation.id))) return background(() => settle(payload))
  })
  return { schedule, onSubmission, checkBlocker, clear, stop() { for (const id of timers.keys()) clear(id) } }
}
