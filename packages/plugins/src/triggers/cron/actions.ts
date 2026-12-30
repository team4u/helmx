/**
 * cron action declarations (`cron_list`, `cron_create`, `cron_update`, `cron_delete`, `cron_trigger`).
 */
import { SCHEMA_PRIMITIVES, type HelmxPluginContext } from '@helmx/protocol'
import { assertRunAccess } from '../../workflow/runs/access.js'
import { assertReadable } from '../access.js'
import { triggerActions } from '../contracts.js'
import { assertTriggerProfileExists, type TriggerDispatchResult } from '../delivery.js'
import { publicCronJob, type CronClock, type CronDeps, type CronJob } from './contracts.js'
import {
  CRON_CREATE_INPUT_SCHEMA, CRON_DELETE_OUTPUT_SCHEMA, CRON_ID_INPUT_SCHEMA,
  CRON_JOB_OUTPUT_SCHEMA, CRON_LIST_OUTPUT_SCHEMA, CRON_TRIGGER_OUTPUT_SCHEMA,
  CRON_UPDATE_INPUT_SCHEMA, parseCronUpdateInput, type CronCreateInput, type CronUpdateInput,
} from './inputs.js'
import { normalizeCronInput } from './parse.js'
import type { CronStore } from './store.js'

export interface CronActionRuntime {
  store: CronStore
  deps: CronDeps
  clock: CronClock
  dispatch: (job: CronJob, at: number, manual?: boolean) => Promise<TriggerDispatchResult | { runId: string }>
  scheduleJob: (id: string) => void
}

export function registerCronActions(ctx: HelmxPluginContext, runtime: CronActionRuntime): void {
  const { store, deps, clock, dispatch, scheduleJob } = runtime

  const action = triggerActions(ctx, 'cron')
  action<Record<string, never>, { jobs: object[] }>('list', SCHEMA_PRIMITIVES.emptyObject, CRON_LIST_OUTPUT_SCHEMA, {
    description: 'List visible cron jobs (incl. mode/lastRunAt/nextRunAt/lastError/lastSkippedAt scheduling state)',
    idempotent: true,
    handler: () => ({ jobs: store.listJobs().map(publicCronJob) }),
  })

  action<CronCreateInput, { job: object }>('create', CRON_CREATE_INPUT_SCHEMA, CRON_JOB_OUTPUT_SCHEMA, {
    description: 'Create a periodic cron job (5-field schedule, IANA timezone defaulting to UTC; defaults to isolated automated sessions with keepLast=10, or dedicated / explicit targetConversationId). To start a workflow directly, pass workflowPresetId and omit text and conversation settings.',
    handler: async (input) => {
      const job = normalizeCronInput(input)
      await assertTriggerProfileExists(deps.profiles, job.profileId, 'refusing to schedule against the wrong role')
      const created = await store.createJob(job)
      if (created.enabled) scheduleJob(created.id)
      assertReadable(ctx.host, 'cron', created)
      return { job: publicCronJob(created) }
    },
  })

  action<CronUpdateInput, { job: object }>('update', CRON_UPDATE_INPUT_SCHEMA, CRON_JOB_OUTPUT_SCHEMA, {
    description: 'Update an existing cron job (description, schedule, timezone, text, enabled, catchUp, or delivery target); recomputes nextRunAt and reschedules timer while preserving runtime history',
    handler: async (rawInput) => {
      const input = parseCronUpdateInput(rawInput)
      store.requireJob(input.id)
      await assertTriggerProfileExists(deps.profiles, input.profileId, 'refusing to schedule against the wrong role')
      const updated = await store.updateJob(input)
      if (updated.enabled) scheduleJob(updated.id)
      assertReadable(ctx.host, 'cron', updated)
      return { job: publicCronJob(updated) }
    },
  })

  action('delete', CRON_ID_INPUT_SCHEMA, CRON_DELETE_OUTPUT_SCHEMA, {
    description: 'Delete a cron job (in-flight deliveries end naturally; nothing revives)',
    handler: async (input) => {
      await store.deleteJob(input.id)
      return { deleted: true }
    },
  })

  action('trigger', CRON_ID_INPUT_SCHEMA, CRON_TRIGGER_OUTPUT_SCHEMA, {
    description: 'Manually trigger a cron job once now (a real delivery; failures throw without affecting later scheduled runs)',
    handler: async (input) => {
      const job = store.requireJob(input.id)
      const result = await dispatch(job, clock.now(), true)
      if ('conversationId' in result) ctx.host.guardConversationAccess(result.conversationId, 'read', job.delegation)
      else assertRunAccess(ctx.host, result.runId, 'read', undefined, job.delegation)
      return { triggered: true, ...result }
    },
  })
}
