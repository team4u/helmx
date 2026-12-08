/**
 * cron 动作层输入契约：`cron_*` 动作的 JSON Schema（HTTP / CLI / Tool 五端映射的唯一来源）、
 * `cron_update` 输入校验，以及基于已校验输入构建保留运行历史的更新后 job。
 */
import { randomUUID } from 'node:crypto'
import { HelmxError, s, type Infer } from '@helmx/protocol'
import {
  DEFAULT_TRIGGER_KEEP_LAST,
  MAX_DESCRIPTION,
  MAX_TRIGGER_KEEP_LAST,
  assertTriggerTargetPatchSyntax,
  mergeTriggerTargetPatch,
} from '../contracts.js'
import { failValidation, type CronJob } from './contracts.js'
import { assertValidSchedule, nextFireTime } from './parse.js'

export const CRON_ID_PROP = s.string({ pattern: '^[A-Za-z0-9_-]{1,64}$' })
export const CRON_ID_INPUT_SCHEMA = s.object({ id: CRON_ID_PROP })
export const CRON_LIST_OUTPUT_SCHEMA = s.object({ jobs: s.array(s.anyObject()) })
export const CRON_JOB_OUTPUT_SCHEMA = s.object({ job: s.anyObject() })

const CRON_BASE_INPUT_SCHEMA = s.object({
  id: CRON_ID_PROP,
  enabled: s.optional(s.boolean()),
  catchUp: s.optional(s.boolean()),
  targetConversationId: s.optional(
    s.integer({
      minimum: 1,
      description:
        'Explicit existing conversation ID to deliver into with followUp (mutually exclusive with mode/profileId/keepLast)',
    }),
  ),
})

export const CRON_CREATE_INPUT_SCHEMA = s.extend(CRON_BASE_INPUT_SCHEMA, {
  schedule: s.string({
    description: 'Standard 5-field cron expression (min hour day month weekday, e.g. "*/30 * * * *")',
  }),
  text: s.string({ minLength: 1, description: 'Self-contained task text delivered when triggered' }),
  description: s.optional(s.string({ maxLength: MAX_DESCRIPTION })),
  timezone: s.optional(s.string({ description: 'IANA timezone name (e.g. Asia/Shanghai; defaults to UTC)' })),
  mode: s.optional(
    s.enum(['isolated', 'dedicated'] as const, {
      description:
        'Automated session mode when targetConversationId is omitted (isolated = fresh helmx conversation per run, default; dedicated = one persistent helmx conversation per job)',
    }),
  ),
  profileId: s.optional(
    s.string({
      minLength: 1,
      maxLength: 64,
      description:
        'Target Profile ID for automated sessions (defaults to assistant; mutually exclusive with targetConversationId)',
    }),
  ),
  keepLast: s.optional(
    s.integer({
      minimum: 1,
      maximum: MAX_TRIGGER_KEEP_LAST,
      description: `Number of settled isolated runs to retain automatically (1..${MAX_TRIGGER_KEEP_LAST}, default ${DEFAULT_TRIGGER_KEEP_LAST}; only valid in isolated mode)`,
    }),
  ),
})
export type CronCreateInput = Infer<typeof CRON_CREATE_INPUT_SCHEMA>

export const CRON_UPDATE_INPUT_SCHEMA = s.extend(CRON_BASE_INPUT_SCHEMA, {
  description: s.optional(
    s.string({
      maxLength: MAX_DESCRIPTION,
      description: 'Job description (empty string clears description)',
    }),
  ),
  schedule: s.optional(
    s.string({
      description: 'Standard 5-field cron expression (min hour day month weekday, e.g. "*/30 * * * *")',
    }),
  ),
  timezone: s.optional(s.string({ description: 'IANA timezone name (e.g. Asia/Shanghai)' })),
  text: s.optional(s.string({ minLength: 1, description: 'Self-contained task text delivered when triggered' })),
  mode: s.optional(
    s.enum(['isolated', 'dedicated'] as const, {
      description: 'Automated session mode when targetConversationId is omitted (isolated | dedicated)',
    }),
  ),
  profileId: s.optional(
    s.string({
      minLength: 1,
      maxLength: 64,
      description: 'Target Profile ID for automated sessions (mutually exclusive with targetConversationId)',
    }),
  ),
  keepLast: s.optional(
    s.integer({
      minimum: 1,
      maximum: MAX_TRIGGER_KEEP_LAST,
      description: `Number of settled isolated runs to retain automatically (1..${MAX_TRIGGER_KEEP_LAST}; only valid in isolated mode)`,
    }),
  ),
})
export type CronUpdateInput = Infer<typeof CRON_UPDATE_INPUT_SCHEMA>

export const CRON_DELETE_OUTPUT_SCHEMA = s.object({ deleted: s.boolean() })
export const CRON_TRIGGER_OUTPUT_SCHEMA = s.object({
  triggered: s.boolean(),
  conversationId: s.integer(),
})

export function parseCronUpdateInput(input: CronUpdateInput): CronUpdateInput {
  const hasPatchField =
    input.description !== undefined ||
    input.schedule !== undefined ||
    input.timezone !== undefined ||
    input.text !== undefined ||
    input.enabled !== undefined ||
    input.catchUp !== undefined ||
    input.mode !== undefined ||
    input.profileId !== undefined ||
    input.keepLast !== undefined ||
    input.targetConversationId !== undefined
  if (!hasPatchField) {
    failValidation('cron_update requires at least one updatable field besides id', 'id')
  }
  if (input.timezone !== undefined && input.timezone.length === 0) {
    failValidation('cron timezone must not be empty (an IANA zone name; defaults to UTC)', 'timezone')
  }
  if (input.text !== undefined && input.text.trim().length === 0) {
    failValidation('cron text must not be empty (the payload text delivered at trigger time)', 'text')
  }
  assertTriggerTargetPatchSyntax({
    targetConversationId: input.targetConversationId,
    mode: input.mode,
    profileId: input.profileId,
    keepLast: input.keepLast,
  })
  return input
}

export function sanitizeCronText(raw: string, redact: (text: string) => string): string {
  const redacted = redact(raw)
  if (redacted.trim().length === 0) {
    failValidation('cron text must not be empty (the payload text delivered at trigger time)', 'text')
  }
  return redacted
}

export function sanitizeCronDescription(raw: string, redact: (text: string) => string): string {
  const redacted = redact(raw)
  if (redacted.length > MAX_DESCRIPTION) {
    failValidation(`cron description must be a string of at most ${MAX_DESCRIPTION} chars`, 'description')
  }
  return redacted
}

export function buildUpdatedCronJob(
  prevJob: CronJob,
  input: CronUpdateInput,
  now: number,
  redact: (text: string) => string = (t) => t,
): CronJob {
  const nextScheduleRaw = input.schedule ?? prevJob.schedule
  const nextTimezone = input.timezone ?? prevJob.timezone
  assertValidSchedule(nextScheduleRaw, nextTimezone)
  const nextSchedule = nextScheduleRaw.trim()
  const nextTarget = mergeTriggerTargetPatch(prevJob, {
    targetConversationId: input.targetConversationId,
    mode: input.mode,
    profileId: input.profileId,
    keepLast: input.keepLast,
  })
  const nextDescription =
    input.description === undefined
      ? prevJob.description === undefined
        ? undefined
        : sanitizeCronDescription(prevJob.description, redact)
      : input.description === ''
        ? undefined
        : (() => {
            const redacted = sanitizeCronDescription(input.description, redact)
            return redacted === '' ? undefined : redacted
          })()
  const nextEnabled = input.enabled ?? prevJob.enabled
  const nextCatchUp = input.catchUp ?? prevJob.catchUp
  const nextText = sanitizeCronText(input.text ?? prevJob.text, redact)
  const nextRunAt = nextFireTime(nextSchedule, nextTimezone, now)
  if (nextRunAt === undefined && nextEnabled) {
    throw new HelmxError(
      'cron_no_next_time',
      `cron schedule has no future matching point in ${nextTimezone}; update refused: ${nextSchedule}`,
      400,
      { id: prevJob.id, schedule: nextSchedule, timezone: nextTimezone },
    )
  }
  return {
    id: prevJob.id,
    rev: randomUUID(),
    ...(nextDescription !== undefined ? { description: nextDescription } : {}),
    schedule: nextSchedule,
    timezone: nextTimezone,
    text: nextText,
    enabled: nextEnabled,
    catchUp: nextCatchUp,
    ...(nextTarget.targetConversationId !== undefined ? { targetConversationId: nextTarget.targetConversationId } : {}),
    ...(nextTarget.mode !== undefined ? { mode: nextTarget.mode } : {}),
    ...(nextTarget.profileId !== undefined ? { profileId: nextTarget.profileId } : {}),
    ...(nextTarget.keepLast !== undefined ? { keepLast: nextTarget.keepLast } : {}),
    ...(nextTarget.dedicatedConversationId !== undefined
      ? { dedicatedConversationId: nextTarget.dedicatedConversationId }
      : {}),
    ...(prevJob.lastRunAt !== undefined ? { lastRunAt: prevJob.lastRunAt } : {}),
    ...(nextRunAt !== undefined ? { nextRunAt } : {}),
    ...(prevJob.lastError !== undefined ? { lastError: prevJob.lastError } : {}),
    ...(prevJob.lastSkippedAt !== undefined ? { lastSkippedAt: prevJob.lastSkippedAt } : {}),
    ...(prevJob.lastSkipReason !== undefined ? { lastSkipReason: prevJob.lastSkipReason } : {}),
  }
}
