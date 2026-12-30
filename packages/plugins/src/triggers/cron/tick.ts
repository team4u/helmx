/**
 * cron per-tick decision (`decideTick`), envelope construction, and single-job tick execution
 * (claim-flush-before-dispatch, single catch-up, overlap skipping, and decision-failure backoff).
 */
import { randomUUID } from 'node:crypto'
import { HelmxError, type HelmxPluginContext } from '@helmx/protocol'
import { errorMessageOf } from '../../shared-helpers.js'
import { withTriggerAccess } from '../access.js'
import { shouldNotifyLaunchFailure } from '../workflow.js'
import { triggerRequestPrefix } from '../contracts.js'
import type { TriggerPayload } from '../delivery.js'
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

export function buildCronEnvelope(job: CronJob, fireAt: number): TriggerPayload {
  if (job.text === undefined) throw new HelmxError('cron_doc_corrupt', `Cron job ${job.id} is missing conversation text`, 500)
  return {
    id: `cron:${job.id}:${fireAt}`,
    source: `cron:${job.id}`,
    requestId: `${triggerRequestPrefix('cron', job.id)}${randomUUID()}`,
    text: job.text,
    createdAt: fireAt,
  }
}

const clearRunDiagnostics = ({ lastError: _e, lastSkippedAt: _sa, lastSkipReason: _sr, ...rest }: CronJob): CronJob => rest

export interface CronTickRuntime {
  ctx: HelmxPluginContext
  store: CronStore
  deps: CronDeps
  clock: CronClock
  isStopping: () => boolean
  dispatch: (job: CronJob, at: number) => Promise<unknown>
  activeWorkflow: (id: string) => string | undefined
  scheduleJob: (id: string, notBefore?: number) => void
  emitError: (title: string, detail: unknown, notify?: boolean) => void
  log: (message: string) => void
}

function inspectTick(rt: CronTickRuntime, job: CronJob) {
  try {
    return withTriggerAccess(rt.ctx.host, 'cron', job, recheck => {
      const previous = job.workflowPresetId === undefined && job.targetConversationId === undefined ? rt.deps.findActiveRun?.(job.id) : undefined
      const running = job.workflowPresetId !== undefined ? rt.activeWorkflow(job.id) : undefined
      const overlap = running !== undefined ? `previous workflow ${running} is still active`
        : previous !== undefined ? `previous run #${previous.id} is still ${previous.status}` : undefined
      return { overlap, recheck }
    })
  } catch (error) {
    if (!(error instanceof HelmxError && error.code === 'resource_forbidden')) throw error
    // Consume this occurrence and persist its denial just like a delivery failure.
    return { overlap: undefined, recheck: () => { throw error } }
  }
}

export function createJobTick(rt: CronTickRuntime) {
  const { store, clock, scheduleJob, emitError } = rt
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
      const { overlap, recheck } = inspectTick(rt, job)
      const fireAt = decision.at
      failure = overlap ? 'overlap skip persistence failed' : 'claim persistence failed; not delivering this time'
      const written = await store.tryUpdateJob(id, rev, current => {
        const nextRunAt = advanceAfterFire(current.schedule, current.timezone, fireAt, clock.now())
        if (!overlap) return clearRunDiagnostics({ ...current, lastRunAt: fireAt, nextRunAt })
        return {
          ...current, nextRunAt, lastSkippedAt: fireAt,
          lastSkipReason: overlap,
        }
      })
      if (!written || overlap || rt.isStopping()) return
      // A writer queued during flush may have disabled, deleted or replaced this generation.
      failure = undefined
      const current = store.findJob(id)
      if (current?.enabled && current.rev === rev) await dispatchClaimed(rt, current, fireAt, job.lastRunAt, recheck)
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

async function dispatchClaimed(rt: CronTickRuntime, job: CronJob, fireAt: number, previousRunAt: number | undefined, recheck: () => void): Promise<void> {
  const { ctx, dispatch, store, emitError, log } = rt
  try {
    recheck()
    await dispatch(job, fireAt)
  } catch (err) {
    const overlap = err instanceof HelmxError && err.code === 'cron_workflow_active'
    const safeMessage = ctx.host.redact(errorMessageOf(err))
    try {
      const written = await store.tryUpdateJob(job.id, job.rev, j => overlap
        ? { ...j, lastRunAt: previousRunAt, lastSkippedAt: fireAt, lastSkipReason: safeMessage }
        : { ...j, lastError: `delivery failed @${new Date(fireAt).toISOString()}: ${safeMessage}` })
      if (!written) log(`cron job ${job.id} delivery failed, but generation changed; lastError not written back`)
    } catch (writeErr) {
      log(`cron job ${job.id} lastError flush also failed: ${errorMessageOf(writeErr)}`)
    }
    if (!overlap) emitError(`cron job ${job.id} delivery failed`, err, shouldNotifyLaunchFailure(job, err))
  }
}
