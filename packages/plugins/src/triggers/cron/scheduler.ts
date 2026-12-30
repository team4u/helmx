/**
 * cron scheduler: chunked timers, single-flight tick table, and `ctx.service` lifecycle.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { HelmxError, type HelmxPluginContext } from '@helmx/protocol'
import { reportPluginError } from '../../shared-helpers.js'
import { armChunkedTimer, defaultSchedulerClock, type TimerHandle } from '../../durable-scheduler.js'
import { buildTriggerDeliveryTarget, runOnce, type TriggerDeliveryTarget } from '../delivery.js'
import { withTriggerAccess } from '../access.js'
import { launchWorkflow, workflowProvider } from '../workflow.js'
import { registerCronActions } from './actions.js'
import type { CronClock, CronDeps, CronJob, CronRuntime } from './contracts.js'
import { createCronStore } from './store.js'
import { buildCronEnvelope, createJobTick } from './tick.js'

export const registerCron = (ctx: HelmxPluginContext, deps: CronDeps): CronRuntime =>
  createCronScheduler(ctx, deps, defaultSchedulerClock())

export function createCronScheduler(ctx: HelmxPluginContext, deps: CronDeps, clock: CronClock): CronRuntime {
  // A timer armed by an editor must not inherit that action's invocation scope.
  const inScheduler = AsyncLocalStorage.snapshot()
  let stopping = false
  const inflight = new Map<string, Promise<void>>()
  const workflowStarts = new Set<string>()
  const timers = new Map<string, TimerHandle>()

  const log = (message: string): void => console.error(`[cron] ${ctx.host.redact(message)}`)
  const emitError = (title: string, detail: unknown, notify = true): void => {
    reportPluginError(ctx.host, { logTag: 'cron', title, detail, notify: false })
    if (notify) reportPluginError(ctx.host, {
      logTag: 'cron', title: 'Cron scheduling or delivery failed', detail: 'Check Trigger Manager for details.', log: false,
    })
  }
  const clearJobTimer = (id: string): void => {
    timers.get(id)?.clear()
    timers.delete(id)
  }
  const targetForJob = (job: CronJob): TriggerDeliveryTarget =>
    buildTriggerDeliveryTarget({
      triggerKind: 'cron',
      ...job,
      onDedicatedConversationId: async (conversationId) => {
        await store.tryUpdateJob(job.id, job.rev, (j) => ({ ...j, dedicatedConversationId: conversationId }))
      },
    })

  const scheduleJob = (id: string, notBefore?: number): void => {
    if (stopping) return
    clearJobTimer(id)
    let job: CronJob | undefined
    try {
      job = store.findJob(id)
    } catch (err) {
      emitError(`cron job ${id} failed to read scheduling state`, err)
      return
    }
    if (!job || !job.enabled) return
    if (job.nextRunAt === undefined) {
      emitError(
        `cron job ${id} has no next time`,
        new HelmxError('cron_no_next_time', `schedule=${job.schedule} has no future matching point in ${job.timezone}`, 500, { id, schedule: job.schedule }),
      )
      return
    }
    const targetAt = notBefore === undefined ? job.nextRunAt : Math.max(job.nextRunAt, notBefore)
    timers.set(
      id,
      armChunkedTimer(clock, targetAt, () => {
        timers.delete(id)
        void inScheduler(tickJob, id).catch((err) => emitError(`cron job ${id} tick exception`, err))
      }),
    )
  }

  const store = createCronStore(ctx, clock, { clearJobTimer, scheduleJob })
  const activeWorkflow = (id: string) => workflowProvider(ctx)?.activeCron(id) ?? (workflowStarts.has(id) ? 'starting' : undefined)
  const dispatch = async (job: CronJob, at: number, manual = false) => withTriggerAccess(ctx.host, 'cron', job, async recheck => {
    const deliveryId = manual ? `cron:${job.id}:manual:${randomUUID()}` : `cron:${job.id}:${at}`
    if (job.workflowPresetId === undefined) {
      return deps.dispatchTrigger({ ...buildCronEnvelope(job, at), id: deliveryId }, targetForJob(job), recheck)
    }
    const active = activeWorkflow(job.id)
    if (active !== undefined) throw new HelmxError('cron_workflow_active', `Cron job ${job.id} already has an active workflow (${active})`, 409)
    workflowStarts.add(job.id)
    try {
      recheck()
      const run = await launchWorkflow(ctx, 'cron', job, deliveryId)
      return { runId: run.id }
    } finally {
      workflowStarts.delete(job.id)
    }
  })
  const runJobTick = createJobTick({ ctx, store, deps, clock, isStopping: () => stopping, dispatch, activeWorkflow, scheduleJob, emitError, log })

  const tickJob = (id: string) => runOnce(inflight, id, () => runJobTick(id))

  registerCronActions(ctx, { store, deps, clock, dispatch, scheduleJob })

  ctx.service({
    id: 'cron-scheduler',
    liveTasks: () => inflight.size ? [`cron-dispatch:inflight:${inflight.size}`] : [],
    inUse: () => store.inUseItems(),
    async start() {
      stopping = false
      try {
        await store.reconcileOnStart()
        for (const job of store.readDoc().jobs) scheduleJob(job.id)
      } catch (err) {
        emitError('cron scheduling failed to start', err)
        throw err
      }
    },
    async stop() {
      stopping = true
      for (const handle of timers.values()) handle.clear()
      timers.clear()
      if (inflight.size > 0) await Promise.allSettled([...inflight.values()])
      await store.drainWrites()
    },
  })

  return {
    async tickNow() {
      await Promise.all(store.readDoc().jobs.filter((j) => j.enabled).map((j) => tickJob(j.id)))
    },
    async settle() {
      for (let i = 0; i < 100 && inflight.size > 0; i++) {
        await Promise.allSettled([...inflight.values()])
        await new Promise((resolve) => setImmediate(resolve))
      }
      await store.drainWrites()
    },
    getJob: (id) => store.findJob(id),
    listJobs: store.listJobs,
  }
}
