/**
 * Pure data models for the builtin:triggers client (no component exports, Fast Refresh friendly).
 */
import type { ConversationSummary } from '@helmx/protocol/browser'
import { DEFAULT_HELMX_LOCALE, resolveLocalizedText, type HelmxLocale, type StatusLightTone } from '@helmx/ui'
import type { TriggerSessionMode, WebhookMeta } from '../contracts.js'
import type { CronJob } from '../cron/contracts.js'
import { TRIGGERS_COPY, triggerModeIsolated, triggerTargetConversation, triggerTargetProfile } from './copy.ts'

export type { TriggerSessionMode }
export type CronJobRow = Omit<CronJob, 'rev'>
export type WebhookRow = Omit<WebhookMeta, 'rev'>
export type TriggerDetailSelection = { kind: 'cron'; id: string } | { kind: 'webhook'; id: string }
export type TriggersManagerTab = 'cron' | 'webhook'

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
  const modeLabel = row.mode === 'dedicated' ? resolveLocalizedText(TRIGGERS_COPY.modeDedicated, locale) : triggerModeIsolated(row.keepLast, locale)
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

export interface TriggerRunHealth { count: number; status: 'error' | 'blocked' | 'working' | 'done' | null }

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
export const triggerHealthTone = (status: AlertingRunStatus): StatusLightTone => (status === 'error' ? 'failed' : status)

export function filterCronJobs(jobs: ReadonlyArray<CronJobRow>, query: string): CronJobRow[] {
  const q = query.trim().toLowerCase()
  return q === ''
    ? jobs.slice()
    : jobs.filter((j) =>
        j.id.toLowerCase().includes(q) || j.schedule.toLowerCase().includes(q) || j.text.toLowerCase().includes(q) ||
        (j.description?.toLowerCase().includes(q) ?? false) || (j.lastError?.toLowerCase().includes(q) ?? false),
      )
}

export function filterWebhooks(hooks: ReadonlyArray<WebhookRow>, query: string): WebhookRow[] {
  const q = query.trim().toLowerCase()
  return q === '' ? hooks.slice() : hooks.filter((h) => h.id.toLowerCase().includes(q) || (h.description?.toLowerCase().includes(q) ?? false))
}

const RUN_STATUS_COPY = {
  working: TRIGGERS_COPY.statusWorking,
  blocked: TRIGGERS_COPY.statusBlocked,
  error: TRIGGERS_COPY.statusError,
  done: TRIGGERS_COPY.statusDone,
} as const

export const triggerRunStatusLabel = (status: ConversationSummary['status'], locale: HelmxLocale): string =>
  resolveLocalizedText(RUN_STATUS_COPY[status as keyof typeof RUN_STATUS_COPY] ?? TRIGGERS_COPY.statusIdle, locale)

export const parseCronJobs = (doc: { jobs?: unknown } | undefined): CronJobRow[] => (Array.isArray(doc?.jobs) ? (doc.jobs as CronJobRow[]) : [])
export const parseWebhooks = (doc: { webhooks?: unknown } | undefined): WebhookRow[] => (Array.isArray(doc?.webhooks) ? (doc.webhooks as WebhookRow[]) : [])

const DEFAULT_TRIGGER_PROFILE_ID = 'assistant'
const selectByProfile = <T extends { mode?: TriggerSessionMode; profileId?: string }>(items: ReadonlyArray<T>, profileId: string): T[] => {
  const target = profileId.trim()
  return target === '' ? [] : items.filter((item) => item.mode !== undefined && (item.profileId ?? DEFAULT_TRIGGER_PROFILE_ID) === target)
}

export const selectProfileCronJobs = (jobs: ReadonlyArray<CronJobRow>, profileId: string): CronJobRow[] => selectByProfile(jobs, profileId)
export const selectProfileWebhooks = (hooks: ReadonlyArray<WebhookRow>, profileId: string): WebhookRow[] => selectByProfile(hooks, profileId)

export const triggerManagerScreenTarget = (selection?: TriggerDetailSelection): string =>
  selection === undefined
    ? 'screen:builtin:triggers/manager'
    : `screen:builtin:triggers/manager?tab=${selection.kind}&trigger=${encodeURIComponent(encodeTriggerSelection(selection))}`
