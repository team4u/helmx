/**
 * Pure data models for the builtin:triggers client.tsx (no component exports,
 * Fast Refresh friendly).
 *
 * Row shapes mirror the server-side contracts: `CronJob` (triggers/cron/contracts.ts,
 * public doc 'crons') and `WebhookMeta` (triggers/contracts.ts, public doc 'webhooks'),
 * display field subset. Run history is projected directly from live store conversations
 * tagged `cron:<id>` / `webhook:<id>` (triggerSourceTag; zero double-writing in plugin docs).
 */
import type { ConversationSummary } from '@helmx/protocol/browser'
import { DEFAULT_HELMX_LOCALE, resolveLocalizedText, type HelmxLocale } from '@helmx/ui'
import {
  TRIGGER_MODE_DEDICATED,
  TRIGGERS_STATUS_BLOCKED,
  TRIGGERS_STATUS_DONE,
  TRIGGERS_STATUS_ERROR,
  TRIGGERS_STATUS_IDLE,
  TRIGGERS_STATUS_WORKING,
  triggerModeIsolated,
  triggerTargetConversation,
  triggerTargetProfile,
} from './copy.ts'

export type TriggerSessionMode = 'isolated' | 'dedicated'

/** Row shape of the CronDoc (public doc 'crons'), display field subset. */
export interface CronJobRow {
  id: string
  description?: string
  schedule: string
  timezone: string
  text: string
  enabled: boolean
  catchUp: boolean
  targetConversationId?: number
  mode?: TriggerSessionMode
  profileId?: string
  keepLast?: number
  dedicatedConversationId?: number
  lastRunAt?: number
  nextRunAt?: number
  lastError?: string
  lastSkippedAt?: number
  lastSkipReason?: string
}

/** Row shape of the WebhooksDoc (public doc 'webhooks'), display field subset. */
export interface WebhookRow {
  id: string
  hasSecret: boolean
  description?: string
  targetConversationId?: number
  mode?: TriggerSessionMode
  profileId?: string
  keepLast?: number
  dedicatedConversationId?: number
  createdAt: number
}

export type TriggerDetailSelection =
  | { kind: 'cron'; id: string }
  | { kind: 'webhook'; id: string }

export const encodeTriggerSelection = (selection: TriggerDetailSelection): string => `${selection.kind}:${selection.id}`

export function parseTriggerSelection(raw: string | undefined): TriggerDetailSelection | null {
  if (!raw) return null
  const kind = raw.startsWith('cron:') ? 'cron' : raw.startsWith('webhook:') ? 'webhook' : null
  if (!kind) return null
  const id = raw.slice(kind.length + 1)
  return id !== '' ? { kind, id } : null
}

export function formatTriggerTargetSummary(
  row: { targetConversationId?: number; mode?: TriggerSessionMode; profileId?: string; keepLast?: number },
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): string {
  if (row.targetConversationId !== undefined) return triggerTargetConversation(row.targetConversationId, locale)
  const modeLabel = row.mode === 'dedicated'
    ? resolveLocalizedText(TRIGGER_MODE_DEDICATED, locale)
    : triggerModeIsolated(row.keepLast, locale)
  return `${modeLabel} · ${triggerTargetProfile(row.profileId || 'assistant', locale)}`
}

export const selectTriggerRuns = (
  conversations: ReadonlyArray<ConversationSummary>,
  kind: 'cron' | 'webhook',
  id: string,
): ConversationSummary[] =>
  conversations
    .filter((c) => c.parentConversationId === undefined && c.tags.includes(`${kind}:${id}`))
    .sort((a, b) => b.createdAt - a.createdAt || b.id - a.id)

export interface TriggerRunHealth {
  count: number
  status: 'error' | 'blocked' | 'working' | 'done' | null
}

export function summarizeTriggerRunHealth(runs: ReadonlyArray<ConversationSummary>): TriggerRunHealth {
  let hasError = false
  let hasBlocked = false
  let hasWorking = false
  for (const run of runs) {
    if (run.status === 'error') hasError = true
    else if (run.status === 'blocked' || run.pendingAskCount > 0) hasBlocked = true
    else if (run.status === 'working') hasWorking = true
  }
  const status = hasError ? 'error' : hasBlocked ? 'blocked' : hasWorking ? 'working' : runs.length > 0 ? 'done' : null
  return { count: runs.length, status }
}

export type AlertingRunStatus = Extract<TriggerRunHealth['status'], 'error' | 'blocked' | 'working'>
export const asAlertingRunStatus = (status: TriggerRunHealth['status']): AlertingRunStatus | undefined =>
  status === 'error' || status === 'blocked' || status === 'working' ? status : undefined

export type TriggersManagerTab = 'cron' | 'webhook'

export function filterCronJobs(jobs: ReadonlyArray<CronJobRow>, query: string): CronJobRow[] {
  const q = query.trim().toLowerCase()
  return q === ''
    ? jobs.slice()
    : jobs.filter(
        (j) =>
          j.id.toLowerCase().includes(q) ||
          j.schedule.toLowerCase().includes(q) ||
          j.text.toLowerCase().includes(q) ||
          (j.description?.toLowerCase().includes(q) ?? false) ||
          (j.lastError?.toLowerCase().includes(q) ?? false),
      )
}

export function filterWebhooks(hooks: ReadonlyArray<WebhookRow>, query: string): WebhookRow[] {
  const q = query.trim().toLowerCase()
  return q === ''
    ? hooks.slice()
    : hooks.filter((h) => h.id.toLowerCase().includes(q) || (h.description?.toLowerCase().includes(q) ?? false))
}

const RUN_STATUS_COPY = {
  working: TRIGGERS_STATUS_WORKING,
  blocked: TRIGGERS_STATUS_BLOCKED,
  error: TRIGGERS_STATUS_ERROR,
  done: TRIGGERS_STATUS_DONE,
} as const

export const triggerRunStatusLabel = (status: ConversationSummary['status'], locale: HelmxLocale): string =>
  resolveLocalizedText(RUN_STATUS_COPY[status as keyof typeof RUN_STATUS_COPY] ?? TRIGGERS_STATUS_IDLE, locale)

export const parseCronJobs = (doc: { jobs?: unknown } | undefined): CronJobRow[] =>
  Array.isArray(doc?.jobs) ? (doc.jobs as CronJobRow[]) : []

export const parseWebhooks = (doc: { webhooks?: unknown } | undefined): WebhookRow[] =>
  Array.isArray(doc?.webhooks) ? (doc.webhooks as WebhookRow[]) : []

const DEFAULT_TRIGGER_PROFILE_ID = 'assistant'

/** Filter automated cron jobs bound to a specific Profile (excludes explicit targetConversationId items). */
export function selectProfileCronJobs(jobs: ReadonlyArray<CronJobRow>, profileId: string): CronJobRow[] {
  const target = profileId.trim()
  if (target === '') return []
  return jobs.filter((job) => job.mode !== undefined && (job.profileId ?? DEFAULT_TRIGGER_PROFILE_ID) === target)
}

/** Filter automated webhook endpoints bound to a specific Profile (excludes explicit targetConversationId items). */
export function selectProfileWebhooks(hooks: ReadonlyArray<WebhookRow>, profileId: string): WebhookRow[] {
  const target = profileId.trim()
  if (target === '') return []
  return hooks.filter((hook) => hook.mode !== undefined && (hook.profileId ?? DEFAULT_TRIGGER_PROFILE_ID) === target)
}

/** Build the navigation target URI to Trigger Manager (optionally deep-linking to a single trigger). */
export function triggerManagerScreenTarget(selection?: TriggerDetailSelection): string {
  const base = 'screen:builtin:triggers/manager'
  if (selection === undefined) return base
  return `${base}?tab=${selection.kind}&trigger=${encodeURIComponent(encodeTriggerSelection(selection))}`
}
