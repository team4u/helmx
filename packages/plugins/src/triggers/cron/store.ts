/**
 * cron store backed by the private `crons` doc with `(id, rev)` generation guards,
 * flush-failure rollback, startup reconciliation, and serialized writes.
 */
import { HelmxError, type HelmxPluginContext } from '@helmx/protocol'
import { CRON_DOC_NAME, failCorrupt, type CronClock, type CronDoc, type CronJob } from './contracts.js'
import { buildUpdatedCronJob, sanitizeCronDescription, type CronUpdateInput } from './inputs.js'
import { assertTriggerAccess, authorizeTrigger, triggerDocument, triggerUsages, visibleTriggers } from '../access.js'
import { bindsTarget } from '../contracts.js'
import { assertValidSchedule, nextFireTime, parseCronDoc, resolveCronText } from './parse.js'

export function createCronStore(ctx: HelmxPluginContext, clock: CronClock, timers: {
  clearJobTimer(id: string): void
  scheduleJob(id: string): void
}) {
  const doc = triggerDocument<CronDoc>(ctx, CRON_DOC_NAME, { version: 1, jobs: [] })
  const readDoc = (): CronDoc => parseCronDoc(doc.get())

  // Release the next writer before a claimed tick checks the current generation and delivers.
  let locked = false
  const lockWaiters: Array<() => void> = []
  const drainWaiters: Array<() => void> = []
  const withWriteLock = async <T>(op: () => Promise<T>): Promise<T> => {
    if (locked) await new Promise<void>((resolve) => { lockWaiters.push(resolve) })
    else locked = true
    try {
      return await op()
    } finally {
      const next = lockWaiters.shift()
      if (next !== undefined) next()
      else {
        locked = false
        for (const notify of drainWaiters.splice(0)) notify()
      }
    }
  }

  // The queue owns all doc mutations, including rollback before the next writer reads.
  const commitJobs = async (previous: CronDoc, jobs: CronJob[]): Promise<void> => {
    doc.set({ version: 1, jobs })
    try {
      await doc.flush()
    } catch (err) {
      doc.set(previous)
      throw err
    }
  }

  const findJob = (id: string, current = readDoc()) => current.jobs.find(job => job.id === id)
  const requireJob = (id: string, current = readDoc()) => {
    const job = findJob(id, current)
    if (!job) throw new HelmxError('not_found', `cron job does not exist: ${id}`, 404, { id })
    return job
  }
  const tryUpdateJob = (id: string, rev: string, mutate: (job: CronJob) => CronJob) =>
    withWriteLock(async () => {
      const current = readDoc()
      const job = findJob(id, current)
      if (!job || job.rev !== rev) return false
      await commitJobs(current, current.jobs.map(j => j === job ? mutate(j) : j))
      return true
    })

  // Editing or deleting a schedule withdraws its timer before flush. Restore it only
  // after restoring the document, while later writers are still excluded.
  const editJob = <T extends CronJob | undefined>(id: string, edit: (job: CronJob) => T) =>
    withWriteLock(async () => {
      const current = readDoc()
      const job = requireJob(id, current)
      const next = edit(job)
      timers.clearJobTimer(id)
      const jobs = next ? current.jobs.map(j => j === job ? next : j) : current.jobs.filter(j => j.id !== id)
      try {
        await commitJobs(next ? current : { version: 1, jobs: [...jobs, job] }, jobs)
      } catch (error) {
        if (job.enabled) timers.scheduleJob(id)
        throw error
      }
      return next
    })

  return {
    readDoc,
    listJobs: (caller?: number) => visibleTriggers(ctx.host, 'cron', readDoc().jobs, caller),
    findJob, requireJob,
    inUseItems: () => triggerUsages(ctx.host, 'cron', readDoc().jobs.filter(j => j.enabled), j => `cron job "${j.id}" (${j.schedule})`),
    tryUpdateJob,

    async createJob(jobInput: Omit<CronJob, 'nextRunAt'> & { nextRunAt?: number }): Promise<CronJob> {
      const redact = (text: string): string => ctx.host.redact(text)
      const redactedText = resolveCronText(jobInput.text, jobInput.workflowPresetId !== undefined, redact)
      const redactedDescription =
        jobInput.description === undefined ? undefined : sanitizeCronDescription(jobInput.description, redact)
      const nextRunAt = nextFireTime(jobInput.schedule, jobInput.timezone, clock.now())
      if (nextRunAt === undefined) {
        throw new HelmxError(
          'cron_no_next_time',
          `cron schedule has no future matching point in ${jobInput.timezone}; creation refused: ${jobInput.schedule}`,
          400,
          { id: jobInput.id, schedule: jobInput.schedule, timezone: jobInput.timezone },
        )
      }
      return withWriteLock(async () => {
        const current = readDoc()
        if (current.jobs.some((j) => j.id === jobInput.id)) {
          throw new HelmxError('cron_duplicate_id', `cron job already exists: ${jobInput.id}`, 409, { id: jobInput.id })
        }
        const created: CronJob = {
          ...jobInput,
          ...(redactedText !== undefined ? { text: redactedText } : {}),
          ...(redactedDescription !== undefined ? { description: redactedDescription } : {}),
          nextRunAt,
        }
        created.delegation = authorizeTrigger(ctx, 'cron', created)
        await commitJobs(current, [...current.jobs, created])
        return created
      })
    },

    updateJob: (input: CronUpdateInput) => editJob(input.id, job => {
      const updated = buildUpdatedCronJob(job, input, clock.now(), text => ctx.host.redact(text))
      const reauthorize = bindsTarget(input) || input.text !== undefined || input.enabled === true ||
        input.schedule !== undefined || input.timezone !== undefined || input.catchUp !== undefined
      updated.delegation = authorizeTrigger(ctx, 'cron', updated, job, reauthorize)
      return updated
    }),
    deleteJob: (id: string) => editJob(id, () => {
      assertTriggerAccess(ctx.host, 'cron', id, 'manage')
      return undefined
    }),

    async reconcileOnStart(): Promise<void> {
      const current = readDoc()
      for (const job of current.jobs) {
        assertValidSchedule(job.schedule, job.timezone)
        if (job.enabled && job.nextRunAt === undefined) failCorrupt(`enabled cron job ${job.id} is missing nextRunAt`, { id: job.id })
      }
      const now = clock.now()
      for (const job of current.jobs) {
        if (job.enabled && !job.catchUp && job.nextRunAt !== undefined && job.nextRunAt < now) {
          const nextRunAt = nextFireTime(job.schedule, job.timezone, now)
          if (nextRunAt === undefined) {
            throw new HelmxError('cron_no_next_time', `cron job ${job.id} has no future matching point`, 500, { id: job.id })
          }
          await tryUpdateJob(job.id, job.rev, (value) => ({ ...value, nextRunAt }))
        }
      }
    },

    async drainWrites(): Promise<void> {
      while (locked) await new Promise<void>((resolve) => { drainWaiters.push(resolve) })
    },
  }
}

export type CronStore = ReturnType<typeof createCronStore>
