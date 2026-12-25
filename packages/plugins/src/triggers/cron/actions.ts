/**
 * cron action declarations (`cron_list`, `cron_create`, `cron_update`, `cron_delete`, `cron_trigger`).
 */
import { randomUUID } from 'node:crypto'
import { HelmxError, SCHEMA_PRIMITIVES, type HelmxPluginContext } from '@helmx/protocol'
import { triggerActions } from '../contracts.js'
import { assertTriggerProfileExists, type TriggerDeliveryTarget } from '../delivery.js'
import type { CronClock, CronDeps, CronJob } from './contracts.js'
import {
  CRON_CREATE_INPUT_SCHEMA, CRON_DELETE_OUTPUT_SCHEMA, CRON_ID_INPUT_SCHEMA,
  CRON_JOB_OUTPUT_SCHEMA, CRON_LIST_OUTPUT_SCHEMA, CRON_TRIGGER_OUTPUT_SCHEMA,
  CRON_UPDATE_INPUT_SCHEMA, parseCronUpdateInput, type CronCreateInput, type CronUpdateInput,
} from './inputs.js'
import { normalizeCronInput } from './parse.js'
import type { CronStore } from './store.js'
import { buildCronEnvelope } from './tick.js'

export interface CronActionRuntime {
  store: CronStore
  deps: CronDeps
  clock: CronClock
  targetForJob: (job: CronJob) => TriggerDeliveryTarget
  scheduleJob: (id: string) => void
  clearJobTimer: (id: string) => void
}

export function registerCronActions(ctx: HelmxPluginContext, runtime: CronActionRuntime): void {
  const { store, deps, clock, targetForJob, scheduleJob, clearJobTimer } = runtime

  const action = triggerActions(ctx, 'cron')
  action<Record<string, never>, { jobs: object[] }>('list', SCHEMA_PRIMITIVES.emptyObject, CRON_LIST_OUTPUT_SCHEMA, {
    description: 'List all cron jobs (incl. mode/lastRunAt/nextRunAt/lastError/lastSkippedAt scheduling state)',
    idempotent: true,
    handler: () => ({ jobs: store.readDoc().jobs.map((job) => structuredClone(job)) }),
  })

  action<CronCreateInput, { job: object }>('create', CRON_CREATE_INPUT_SCHEMA, CRON_JOB_OUTPUT_SCHEMA, {
    description: 'Create a periodic cron job (5-field schedule, IANA timezone defaulting to UTC; defaults to isolated automated sessions with keepLast=10, or dedicated / explicit targetConversationId)',
    handler: async (input) => {
      const job = normalizeCronInput(input)
      await assertTriggerProfileExists(deps.profiles, job.profileId, 'refusing to schedule against the wrong role')
      const created = await store.createJob(job)
      if (created.enabled) scheduleJob(created.id)
      return { job: structuredClone(created) }
    },
  })

  action<CronUpdateInput, { job: object }>('update', CRON_UPDATE_INPUT_SCHEMA, CRON_JOB_OUTPUT_SCHEMA, {
    description: 'Update an existing cron job (description, schedule, timezone, text, enabled, catchUp, or delivery target); recomputes nextRunAt and reschedules timer while preserving runtime history',
    handler: async (rawInput) => {
      const input = parseCronUpdateInput(rawInput)
      if (store.findJob(input.id) === undefined) throw new HelmxError('not_found', `cron job does not exist: ${input.id}`, 404, { id: input.id })
      await assertTriggerProfileExists(deps.profiles, input.profileId, 'refusing to schedule against the wrong role')
      const updated = await store.updateJob(
        input,
        () => clearJobTimer(input.id),
        (prevJob) => { if (prevJob.enabled) scheduleJob(input.id) },
      )
      if (updated.enabled) scheduleJob(updated.id)
      return { job: structuredClone(updated) }
    },
  })

  action('delete', CRON_ID_INPUT_SCHEMA, CRON_DELETE_OUTPUT_SCHEMA, {
    description: 'Delete a cron job (in-flight deliveries end naturally; nothing revives)',
    handler: async (input) => {
      await store.deleteJob(
        input.id,
        () => clearJobTimer(input.id),
        (deletedJob) => { if (deletedJob.enabled) scheduleJob(deletedJob.id) },
      )
      return { deleted: true }
    },
  })

  action('trigger', CRON_ID_INPUT_SCHEMA, CRON_TRIGGER_OUTPUT_SCHEMA, {
    description: 'Manually trigger a cron job once now (a real delivery; failures throw without affecting later scheduled runs)',
    handler: async (input) => {
      const job = store.findJob(input.id)
      if (!job) throw new HelmxError('not_found', `cron job does not exist: ${input.id}`, 404, { id: input.id })
      const res = await deps.dispatchTrigger(
        { ...buildCronEnvelope(job, clock.now()), id: `cron:${job.id}:manual:${randomUUID()}` },
        targetForJob(job),
      )
      return { triggered: true, conversationId: res.conversationId }
    },
  })
}
