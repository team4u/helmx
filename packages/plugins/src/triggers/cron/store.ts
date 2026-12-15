/**
 * cron store backed by the public `crons` doc with `(id, rev)` generation guards,
 * flush-failure rollback, startup reconciliation, and serialized writes.
 */
import { HelmxError, type HelmxPluginContext } from '@helmx/protocol'
import { CRON_DOC_NAME, failCorrupt, type CronClock, type CronDoc, type CronJob } from './contracts.js'
import { buildUpdatedCronJob, sanitizeCronDescription, sanitizeCronText, type CronUpdateInput } from './inputs.js'
import { assertValidSchedule, nextFireTime, parseCronDoc } from './parse.js'

export function createCronStore(ctx: HelmxPluginContext, clock: CronClock) {
  const doc = ctx.doc<CronDoc>(CRON_DOC_NAME, { version: 1, jobs: [] }, { public: true })
  const readDoc = (): CronDoc => parseCronDoc(doc.get())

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

  const rollbackJobRev = (fallback: CronDoc, id: string, rev: string, prevJob: CronJob): void => {
    try {
      const latest = readDoc()
      const curIdx = latest.jobs.findIndex((j) => j.id === id && j.rev === rev)
      if (curIdx >= 0) {
        const rolledBack = [...latest.jobs]
        rolledBack[curIdx] = prevJob
        doc.set({ version: 1, jobs: rolledBack })
      }
    } catch {
      doc.set(fallback)
    }
  }

  const tryUpdateJob = (id: string, rev: string, mutate: (job: CronJob) => CronJob): Promise<boolean> =>
    withWriteLock(async () => {
      const current = readDoc()
      const index = current.jobs.findIndex((j) => j.id === id)
      const prevJob = index >= 0 ? current.jobs[index] : undefined
      if (prevJob === undefined || prevJob.rev !== rev) return false
      const jobs = [...current.jobs]
      jobs[index] = mutate(prevJob)
      doc.set({ version: 1, jobs })
      try {
        await doc.flush()
      } catch (err) {
        rollbackJobRev(current, id, rev, prevJob)
        throw err
      }
      return true
    })

  return {
    readDoc,
    findJob: (id: string) => readDoc().jobs.find((j) => j.id === id),
    inUseItems: () =>
      readDoc().jobs
        .filter((j) => j.enabled)
        .map((j) => ({ kind: 'cron_job', id: j.id, label: `cron job "${j.id}" (${j.schedule})` })),
    tryUpdateJob,

    async createJob(jobInput: Omit<CronJob, 'nextRunAt'> & { nextRunAt?: number }): Promise<CronJob> {
      const redact = (text: string): string => ctx.host.redact(text)
      const redactedText = sanitizeCronText(jobInput.text, redact)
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
          text: redactedText,
          ...(redactedDescription !== undefined ? { description: redactedDescription } : {}),
          nextRunAt,
        }
        doc.set({ version: 1, jobs: [...current.jobs, created] })
        try {
          await doc.flush()
        } catch (err) {
          doc.set(current)
          throw err
        }
        return created
      })
    },

    updateJob(input: CronUpdateInput, onBeforeFlush: () => void, onRollback: (prev: CronJob) => void): Promise<CronJob> {
      return withWriteLock(async () => {
        const current = readDoc()
        const index = current.jobs.findIndex((j) => j.id === input.id)
        const prevJob = index >= 0 ? current.jobs[index] : undefined
        if (prevJob === undefined) throw new HelmxError('not_found', `cron job does not exist: ${input.id}`, 404, { id: input.id })
        const updated = buildUpdatedCronJob(prevJob, input, clock.now(), (text) => ctx.host.redact(text))
        onBeforeFlush()
        const jobs = [...current.jobs]
        jobs[index] = updated
        doc.set({ version: 1, jobs })
        try {
          await doc.flush()
        } catch (err) {
          rollbackJobRev(current, input.id, updated.rev, prevJob)
          onRollback(prevJob)
          throw err
        }
        return updated
      })
    },

    deleteJob(id: string, onBeforeFlush: () => void, onRollback: (deleted: CronJob) => void): Promise<void> {
      return withWriteLock(async () => {
        const current = readDoc()
        const deletedJob = current.jobs.find((j) => j.id === id)
        if (!deletedJob) throw new HelmxError('not_found', `cron job does not exist: ${id}`, 404, { id })
        onBeforeFlush()
        doc.set({ version: 1, jobs: current.jobs.filter((j) => j.id !== id) })
        try {
          await doc.flush()
        } catch (err) {
          try {
            const latest = readDoc()
            if (!latest.jobs.some((j) => j.id === id)) doc.set({ version: 1, jobs: [...latest.jobs, deletedJob] })
          } catch {
            doc.set(current)
          }
          onRollback(deletedJob)
          throw err
        }
      })
    },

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
