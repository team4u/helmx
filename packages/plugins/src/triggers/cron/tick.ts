/**
 * cron per-tick decision (`decideTick`), envelope construction, and single-job tick execution
 * (claim-flush-before-dispatch, single catch-up, overlap skipping, and decision-failure backoff).
 */
import { randomUUID } from 'node:crypto'
import { HelmxError, type ExternalTriggerEnvelope, type HelmxPluginContext } from '@helmx/protocol'
import { errorMessageOf } from '../../shared-helpers.js'
import { triggerRequestPrefix } from '../contracts.js'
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
  requestId: `${triggerRequestPrefix('cron', job.id)}${randomUUID()}`,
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

export function createJobTick(rt: CronTickRuntime) {
  const { store, clock, deps, scheduleJob, emitError } = rt
  return async function runJobTick(id: string): Promise<void> {
    if (rt.isStopping()) return
    let rev: string | undefined
    let failure: string | undefined = 'scheduling decision failed'
    let retryAt: number | null | undefined
    try {
      const job = store.findJob(id)
      if (!job) return
      rev = job.rev
      const decision = decideTick(job, clock.now())
      if (decision.action === 'noop') return
      if (decision.action === 'skip-to-future') {
        failure = 'skip-to-future persistence failed'
        await store.tryUpdateJob(id, rev, current => ({ ...current, nextRunAt: decision.to }))
        return
      }

      failure = 'active-run check failed'
      const active = job.targetConversationId === undefined ? deps.findActiveRun?.(id) : undefined
      const fireAt = decision.at
      failure = active ? 'overlap skip persistence failed' : 'claim persistence failed; not delivering this time'
      const written = await store.tryUpdateJob(id, rev, current => {
        const nextRunAt = advanceAfterFire(current.schedule, current.timezone, fireAt, clock.now())
        if (!active) return clearRunDiagnostics({ ...current, lastRunAt: fireAt, nextRunAt })
        return {
          ...current, nextRunAt, lastSkippedAt: fireAt,
          lastSkipReason: `previous run #${active.id} is still ${active.status}`,
        }
      })
      if (!written || active || rt.isStopping()) return
      // A writer queued during flush may have disabled, deleted or replaced this generation.
      failure = undefined
      const current = store.findJob(id)
      if (current?.enabled && current.rev === rev) await dispatchClaimed(rt, current, fireAt)
    } catch (error) {
      if (!failure) throw error
      emitError(`cron job ${id} ${failure}`, error)
      if (rev !== undefined) {
        try {
          const latest = store.findJob(id)
          if (latest && latest.rev !== rev) {
            retryAt = null // The new generation already owns its timer.
            return
          }
        } catch { /* corrupt doc falls through to scheduleJob error reporting */ }
      }
      retryAt = clock.now() + DECISION_RETRY_FLOOR_MS
    } finally {
      if (retryAt !== null) scheduleJob(id, retryAt)
    }
  }
}

async function dispatchClaimed(rt: CronTickRuntime, job: CronJob, fireAt: number): Promise<void> {
  const { ctx, deps, store, targetForJob, emitError, log } = rt
  try {
    await deps.dispatchTrigger(buildCronEnvelope(job, fireAt), targetForJob(job))
  } catch (err) {
    const safeMessage = ctx.host.redact(errorMessageOf(err))
    try {
      const written = await store.tryUpdateJob(job.id, job.rev, (j) => ({
        ...j,
        lastError: `delivery failed @${new Date(fireAt).toISOString()}: ${safeMessage}`,
      }))
      if (!written) log(`cron job ${job.id} delivery failed, but generation changed; lastError not written back`)
    } catch (writeErr) {
      log(`cron job ${job.id} lastError flush also failed: ${errorMessageOf(writeErr)}`)
    }
    emitError(`cron job ${job.id} delivery failed`, err)
  }
}
