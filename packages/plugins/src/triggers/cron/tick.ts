/**
 * cron per-tick decision (`decideTick`), envelope construction, and single-job tick execution
 * (claim-flush-before-dispatch, single catch-up, overlap skipping, and decision-failure backoff).
 */
import { HelmxError, type ConversationSummary, type ExternalTriggerEnvelope, type HelmxPluginContext } from '@helmx/protocol'
import { errorMessageOf } from '../../shared-helpers.js'
import type { TriggerDeliveryTarget } from '../delivery.js'
import { DECISION_RETRY_FLOOR_MS, type CronClock, type CronDeps, type CronJob } from './contracts.js'
import { advanceAfterFire, nextFireTime, prevFireTime } from './parse.js'
import type { CronStore } from './store.js'

export type TickDecision =
  | { action: 'fire'; at: number }
  | { action: 'skip-to-future'; from: number; to: number }
  | { action: 'noop' }

export function decideTick(job: CronJob, now: number): TickDecision {
  if (!job.enabled || job.nextRunAt === undefined || job.nextRunAt > now) return { action: 'noop' }
  const next = job.nextRunAt
  const subsequent = nextFireTime(job.schedule, job.timezone, next)
  if (subsequent === undefined || subsequent > now) return { action: 'fire', at: next }
  if (job.catchUp) {
    const latest = prevFireTime(job.schedule, job.timezone, now)
    return { action: 'fire', at: latest !== undefined && latest <= now ? Math.max(next, latest) : next }
  }
  const future = nextFireTime(job.schedule, job.timezone, now)
  if (future === undefined || future <= now) {
    throw new HelmxError(
      'cron_schedule_stalled',
      `cron job ${job.id} cannot jump to a future point (schedule=${job.schedule} tz=${job.timezone})`,
      500,
      { id: job.id, schedule: job.schedule, timezone: job.timezone },
    )
  }
  return { action: 'skip-to-future', from: next, to: future }
}

export const buildCronEnvelope = (job: CronJob, fireAt: number): ExternalTriggerEnvelope => ({
  id: `cron:${job.id}:${fireAt}`,
  source: `cron:${job.id}`,
  text: job.text,
  whenBusy: 'followUp',
  createdAt: fireAt,
  ...(job.targetConversationId !== undefined ? { targetConversationId: job.targetConversationId } : {}),
})

const clearRunDiagnostics = ({ lastError: _e, lastSkippedAt: _sa, lastSkipReason: _sr, ...rest }: CronJob): CronJob => rest

export interface CronTickRuntime {
  ctx: HelmxPluginContext
  store: CronStore
  deps: CronDeps
  clock: CronClock
  isStopping: () => boolean
  targetForJob: (job: CronJob) => TriggerDeliveryTarget
  scheduleJob: (id: string, notBefore?: number) => void
  emitError: (title: string, detail: unknown) => void
  log: (message: string) => void
}

interface TickContext {
  rt: CronTickRuntime
  id: string
  tickRev: string | undefined
  rescheduledByBackoff: boolean
}

export function createJobTick(rt: CronTickRuntime): (id: string) => Promise<void> {
  return async function runJobTick(id: string): Promise<void> {
    if (rt.isStopping()) return
    const tick: TickContext = { rt, id, tickRev: undefined, rescheduledByBackoff: false }
    try {
      const plan = loadTickPlan(tick)
      if (!plan || plan.decision.action === 'noop') return
      if (plan.decision.action === 'skip-to-future') {
        try { await rt.store.tryUpdateJob(id, plan.job.rev, (j) => ({ ...j, nextRunAt: plan.decision.action === 'skip-to-future' ? plan.decision.to : j.nextRunAt })) }
        catch (err) { backoffOnFailure(tick, `cron job ${id} skip-to-future persistence failed`, err) }
        return
      }
      const fireAt = plan.decision.at
      if (await skipIfOverlapping(tick, plan.job, fireAt)) return
      const claimed = await claimForFire(tick, plan.job, fireAt)
      if (!claimed) return
      await dispatchClaimed(tick, plan.job, claimed, fireAt)
    } finally {
      if (!tick.rescheduledByBackoff) rt.scheduleJob(id)
    }
  }
}

function loadTickPlan(tick: TickContext): { job: CronJob; decision: TickDecision } | undefined {
  try {
    const job = tick.rt.store.findJob(tick.id)
    if (!job) return undefined
    tick.tickRev = job.rev
    return { job, decision: decideTick(job, tick.rt.clock.now()) }
  } catch (err) {
    backoffOnFailure(tick, `cron job ${tick.id} scheduling decision failed`, err)
    return undefined
  }
}

async function skipIfOverlapping(tick: TickContext, job: CronJob, fireAt: number): Promise<boolean> {
  const { deps, store, clock } = tick.rt
  if (job.targetConversationId !== undefined || deps.findActiveRun === undefined) return false
  let activeRun: ConversationSummary | undefined
  try {
    activeRun = deps.findActiveRun(job.id)
  } catch (err) {
    backoffOnFailure(tick, `cron job ${tick.id} active-run check failed`, err)
    return true
  }
  if (!activeRun) return false
  const reason = `previous run #${activeRun.id} is still ${activeRun.status}`
  try {
    await store.tryUpdateJob(tick.id, job.rev, (j) => ({
      ...j,
      nextRunAt: advanceAfterFire(j.schedule, j.timezone, fireAt, clock.now()),
      lastSkippedAt: fireAt,
      lastSkipReason: reason,
    }))
  } catch (err) {
    backoffOnFailure(tick, `cron job ${tick.id} overlap skip persistence failed`, err)
  }
  return true
}

async function claimForFire(tick: TickContext, job: CronJob, fireAt: number): Promise<CronJob | undefined> {
  const { store, clock, isStopping } = tick.rt
  let claimed: boolean
  try {
    claimed = await store.tryUpdateJob(tick.id, job.rev, (j) =>
      clearRunDiagnostics({ ...j, lastRunAt: fireAt, nextRunAt: advanceAfterFire(j.schedule, j.timezone, fireAt, clock.now()) }),
    )
  } catch (err) {
    backoffOnFailure(tick, `cron job ${tick.id} claim persistence failed; not delivering this time`, err)
    return undefined
  }
  if (!claimed || isStopping()) return undefined
  return store.readDoc().jobs.find((current) => current.id === tick.id && current.rev === job.rev && current.enabled)
}

async function dispatchClaimed(tick: TickContext, job: CronJob, currentJob: CronJob, fireAt: number): Promise<void> {
  const { ctx, deps, store, targetForJob, emitError, log } = tick.rt
  try {
    await deps.dispatchTrigger(buildCronEnvelope(currentJob, fireAt), targetForJob(currentJob))
  } catch (err) {
    const safeMessage = ctx.host.redact(errorMessageOf(err))
    try {
      const written = await store.tryUpdateJob(tick.id, job.rev, (j) => ({
        ...j,
        lastError: `delivery failed @${new Date(fireAt).toISOString()}: ${safeMessage}`,
      }))
      if (!written) log(`cron job ${tick.id} delivery failed, but generation changed; lastError not written back`)
    } catch (writeErr) {
      log(`cron job ${tick.id} lastError flush also failed: ${errorMessageOf(writeErr)}`)
    }
    emitError(`cron job ${tick.id} delivery failed`, err)
  }
}

function backoffOnFailure(tick: TickContext, title: string, err: unknown): void {
  const { clock, emitError, scheduleJob, store } = tick.rt
  emitError(title, err)
  tick.rescheduledByBackoff = true
  if (tick.tickRev !== undefined) {
    try {
      const latest = store.findJob(tick.id)
      if (latest !== undefined && latest.rev !== tick.tickRev) return
    } catch { /* corrupt doc falls through to scheduleJob error reporting */ }
  }
  scheduleJob(tick.id, clock.now() + DECISION_RETRY_FLOOR_MS)
}
