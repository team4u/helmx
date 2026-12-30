/**
 * cron pure parser/validator: 5-field expression + IANA timezone validation, next/prev fire times,
 * creation input normalization, and strict `crons` doc parsing.
 */
import { CronExpressionParser } from 'cron-parser'
import { randomUUID } from 'node:crypto'
import { HelmxError, isJsonObject } from '@helmx/protocol'
import { advanceCronAfterFire, parseNextCronTime } from '../../durable-scheduler.js'
import { errorMessageOf } from '../../shared-helpers.js'
import {
  MAX_DESCRIPTION, assertStoredTriggerTarget, normalizeTriggerTargetInput, pickTriggerTarget,
} from '../contracts.js'
import type { CronCreateInput } from './inputs.js'
import { ID_PATTERN, failCorrupt, failValidation, type CronDoc, type CronJob } from './contracts.js'

function assertNextTimeAvailable(schedule: string, timezone: string, afterMs: number, err: unknown): never {
  throw new HelmxError(
    'cron_next_time_unavailable',
    `failed to compute the next cron time (schedule=${schedule} tz=${timezone}): ${errorMessageOf(err)}`,
    500,
    { schedule, timezone, afterMs },
  )
}

/** Validate a five-field cron expression and IANA timezone. */
export function assertValidSchedule(schedule: string, timezone: string): void {
  if (typeof schedule !== 'string' || schedule.trim().length === 0) {
    failValidation('cron schedule must not be empty (standard five fields: min hour day month weekday)', 'schedule')
  }
  const fields = schedule.trim().split(/\s+/)
  if (fields.length !== 5) {
    failValidation(`cron schedule must be standard five fields (min hour day month weekday); got ${fields.length}: ${schedule}`, 'schedule', { schedule })
  }
  if (typeof timezone !== 'string' || timezone.length === 0) {
    failValidation('cron timezone must not be empty (an IANA zone name; defaults to UTC)', 'timezone')
  }
  try {
    // Evaluate `.next()` directly because cron-parser defers invalid-timezone errors until iteration.
    CronExpressionParser.parse(schedule, { tz: timezone }).next()
  } catch (err) {
    failValidation(`invalid cron schedule: ${errorMessageOf(err)}`, 'schedule', { schedule, timezone })
  }
}

export function nextFireTime(schedule: string, timezone: string, afterMs: number): number | undefined {
  try { return parseNextCronTime(schedule, timezone, afterMs) } catch (err) { assertNextTimeAvailable(schedule, timezone, afterMs, err) }
}

export function prevFireTime(schedule: string, timezone: string, atOrBeforeMs: number): number | undefined {
  try {
    const iter = CronExpressionParser.parse(schedule, { currentDate: new Date(atOrBeforeMs + 1), tz: timezone })
    return iter.hasPrev() ? iter.prev().getTime() : undefined
  } catch (err) {
    assertNextTimeAvailable(schedule, timezone, atOrBeforeMs, err)
  }
}

export function advanceAfterFire(schedule: string, timezone: string, fireAt: number, now: number): number | undefined {
  try { return advanceCronAfterFire(schedule, timezone, fireAt, now) } catch (err) { assertNextTimeAvailable(schedule, timezone, fireAt, err) }
}

export function resolveCronText(raw: string | undefined, workflow: boolean, redact: (text: string) => string): string | undefined {
  if (workflow) {
    if (raw !== undefined) failValidation('Cron text is only valid when delivering to a conversation', 'text')
    return undefined
  }
  const redacted = typeof raw === 'string' ? redact(raw) : ''
  if (redacted.trim().length === 0) failValidation('cron text must not be empty (the payload text delivered at trigger time)', 'text')
  return redacted
}

/** Normalize creation input into a CronJob (pure; no doc writes or time computation). */
export function normalizeCronInput(input: CronCreateInput): CronJob {
  if (typeof input.id !== 'string' || !ID_PATTERN.test(input.id)) {
    failValidation(`invalid cron id (1..64 chars, alphanumeric _ - allowed, dots forbidden): ${String(input.id)}`, 'id')
  }
  if (input.description !== undefined && (typeof input.description !== 'string' || input.description.length > MAX_DESCRIPTION)) {
    failValidation(`cron description must be a string of at most ${MAX_DESCRIPTION} chars`, 'description')
  }
  const timezone = input.timezone ?? 'UTC'
  assertValidSchedule(input.schedule, timezone)
  const target = normalizeTriggerTargetInput(input)
  const text = resolveCronText(input.text, target.workflowPresetId !== undefined, t => t)
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') failValidation('enabled must be a boolean', 'enabled')
  if (input.catchUp !== undefined && typeof input.catchUp !== 'boolean') failValidation('catchUp must be a boolean', 'catchUp')

  return {
    id: input.id,
    rev: randomUUID(),
    ...(input.description !== undefined ? { description: input.description } : {}),
    schedule: input.schedule.trim(),
    timezone,
    ...(text !== undefined ? { text } : {}),
    enabled: input.enabled ?? true,
    catchUp: input.catchUp ?? false,
    ...pickTriggerTarget(target),
  }
}

/** Strictly validate the persisted `crons` doc; corrupted data throws `cron_doc_corrupt`. */
export function parseCronDoc(raw: unknown): CronDoc {
  if (!isJsonObject(raw)) failCorrupt('the root must be an object', { actual: String(raw) })
  if (raw.version !== 1) failCorrupt(`invalid version: ${String(raw.version)} (expected 1)`, { version: raw.version })
  if (!Array.isArray(raw.jobs)) failCorrupt('jobs must be an array', { actual: typeof raw.jobs })
  const seen = new Set<string>()
  return { version: 1, jobs: raw.jobs.map((rawJob, index) => parseCronJob(rawJob, index, seen)) }
}

function parseCronJob(rawJob: unknown, index: number, seen: Set<string>): CronJob {
  const where = `jobs[${index}]`
  if (!isJsonObject(rawJob)) failCorrupt(`${where} must be an object`, { index })
  if (typeof rawJob.id !== 'string' || !ID_PATTERN.test(rawJob.id)) failCorrupt(`invalid ${where}.id: ${String(rawJob.id)}`, { index })
  const id = rawJob.id
  if (typeof rawJob.rev !== 'string' || rawJob.rev.length === 0) failCorrupt(`${where} (${id}) is missing the creation generation rev`, { index, id })
  if (seen.has(id)) failCorrupt(`duplicate ${where}.id: ${id}`, { index, id })
  seen.add(id)

  if (typeof rawJob.schedule !== 'string') failCorrupt(`${where} (${id}) is missing schedule`, { index, id })
  if (typeof rawJob.timezone !== 'string' || rawJob.timezone.length === 0) failCorrupt(`${where} (${id}) has an invalid timezone`, { index, id })
  if (typeof rawJob.enabled !== 'boolean' || typeof rawJob.catchUp !== 'boolean') failCorrupt(`${where} (${id}) enabled/catchUp must be booleans`, { index, id })

  for (const field of ['description', 'profileId', 'lastError', 'lastSkipReason'] as const) {
    if (rawJob[field] !== undefined && typeof rawJob[field] !== 'string') failCorrupt(`${where} (${id}) has an invalid ${field} type`, { index, id, field })
  }
  for (const field of ['lastRunAt', 'nextRunAt', 'lastSkippedAt'] as const) {
    if (rawJob[field] !== undefined && (typeof rawJob[field] !== 'number' || !Number.isFinite(rawJob[field]))) {
      failCorrupt(`${where} (${id}) ${field} must be finite numbers`, { index, id, field })
    }
  }
  assertStoredTriggerTarget(rawJob, (detail) => failCorrupt(`${where} (${id}) ${detail}`, { index, id }))

  if (rawJob.workflowPresetId === undefined ? typeof rawJob.text !== 'string' : rawJob.text !== undefined || rawJob.passPayload !== undefined) {
    failCorrupt(`${where} (${id}) has invalid text or webhook payload settings for its target`, { index, id })
  }
  return {
    id,
    rev: rawJob.rev,
    ...(rawJob.delegation !== undefined && { delegation: rawJob.delegation as CronJob['delegation'] }),
    ...(rawJob.description !== undefined ? { description: rawJob.description as string } : {}),
    schedule: rawJob.schedule,
    timezone: rawJob.timezone,
    ...(typeof rawJob.text === 'string' ? { text: rawJob.text } : {}),
    enabled: rawJob.enabled,
    catchUp: rawJob.catchUp,
    ...pickTriggerTarget(rawJob as unknown as CronJob),
    ...(rawJob.lastRunAt !== undefined ? { lastRunAt: rawJob.lastRunAt as number } : {}),
    ...(rawJob.nextRunAt !== undefined ? { nextRunAt: rawJob.nextRunAt as number } : {}),
    ...(rawJob.lastError !== undefined ? { lastError: rawJob.lastError as string } : {}),
    ...(rawJob.lastSkippedAt !== undefined ? { lastSkippedAt: rawJob.lastSkippedAt as number } : {}),
    ...(rawJob.lastSkipReason !== undefined ? { lastSkipReason: rawJob.lastSkipReason as string } : {}),
  }
}
