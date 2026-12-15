/**
 * builtin:triggers cron shared contracts: persisted `crons` doc shape, scheduler ports, and explicit error helpers.
 */
import { HelmxError, type ConversationSummary, type ExternalTriggerEnvelope } from '@helmx/protocol'
import type { SchedulerClock } from '../../durable-scheduler.js'
import { TRIGGER_ID_RE, type ProfileLookup, type TriggerTargetState } from '../contracts.js'
import type { TriggerDeliveryTarget, TriggerDispatchResult } from '../delivery.js'

export const CRON_DOC_NAME = 'crons'
export const ID_PATTERN = TRIGGER_ID_RE
export const DECISION_RETRY_FLOOR_MS = 60_000

export type CronClock = SchedulerClock

export interface CronJob extends TriggerTargetState {
  id: string
  rev: string
  description?: string
  schedule: string
  timezone: string
  text: string
  enabled: boolean
  catchUp: boolean
  lastRunAt?: number
  nextRunAt?: number
  lastError?: string
  lastSkippedAt?: number
  lastSkipReason?: string
}

export interface CronDoc { version: 1; jobs: CronJob[] }

export interface CronDeps {
  dispatchTrigger(event: ExternalTriggerEnvelope, target: TriggerDeliveryTarget): Promise<TriggerDispatchResult>
  findActiveRun?(jobId: string): ConversationSummary | undefined
  profiles?: ProfileLookup
}

export interface CronRuntime {
  tickNow(): Promise<void>
  settle(): Promise<void>
  getJob(id: string): CronJob | undefined
  listJobs(): CronJob[]
}

export function failValidation(message: string, field: string, extra?: Record<string, unknown>): never {
  throw new HelmxError('validation_error', message, 400, { field, ...extra })
}

export function failCorrupt(message: string, details?: Record<string, unknown>): never {
  throw new HelmxError('cron_doc_corrupt', `crons doc corrupted: ${message}`, 500, details)
}
