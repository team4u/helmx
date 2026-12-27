/**
 * Pure data models for the builtin:triggers client (no component exports, Fast Refresh friendly).
 */
import type { ConversationSummary } from '@helmx/protocol/browser'
import { DEFAULT_HELMX_LOCALE, resolveLocalizedText, type HelmxLocale, type StatusLightTone } from '@helmx/ui'
import type { NormalizedTriggerTarget, TriggerKind, TriggerSessionMode, WebhookMeta } from '../contracts.js'
import type { CronJob } from '../cron/contracts.js'
import { TRIGGERS_COPY, triggerModeIsolated, triggerTargetConversation, triggerTargetProfile } from './copy.ts'

export type { TriggerSessionMode }
export type TriggerNotify = 'auto' | 'always' | 'never'
export interface WorkflowTriggerBinding {
  workflowPresetId?: string
  workflowFingerprint?: string
  notify?: TriggerNotify
}

// Public trigger action/doc fields until the server contracts land.
export type CronJobRow = Omit<CronJob, 'rev' | 'text'> & WorkflowTriggerBinding & { text?: string }
export type WebhookRow = Omit<WebhookMeta, 'rev'> & WorkflowTriggerBinding & { passPayload?: boolean; lastError?: string }
export type TriggersManagerTab = TriggerKind
export interface TriggerDetailSelection { kind: TriggersManagerTab; id: string }

export const encodeTriggerSelection = (selection: TriggerDetailSelection): string => `${selection.kind}:${selection.id}`

export function parseTriggerSelection(raw: string | undefined): TriggerDetailSelection | null {
  if (!raw) return null
  const kind = raw.startsWith('cron:') ? 'cron' : raw.startsWith('webhook:') ? 'webhook' : null
  if (!kind) return null
  const id = raw.slice(kind.length + 1)
  return id !== '' ? { kind, id } : null
}

export function formatTriggerTargetSummary(
  row: NormalizedTriggerTarget & WorkflowTriggerBinding,
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
  presetLabel?: string,
): string {
  if (row.workflowPresetId !== undefined) return presetLabel ?? row.workflowPresetId
  if (row.targetConversationId !== undefined) {
    const delivery = triggerTargetConversation(row.targetConversationId, locale)
    return row.replyToConversationId ? `${delivery} · ${locale === 'zh-CN' ? '回报给' : 'Reply to'} #${row.replyToConversationId}` : delivery
  }
  const modeLabel = row.mode === 'dedicated' ? resolveLocalizedText(TRIGGERS_COPY.modeDedicated, locale) : triggerModeIsolated(row.keepLast, locale)
  return `${modeLabel} · ${triggerTargetProfile(row.profileId || DEFAULT_TRIGGER_PROFILE_ID, locale)}`
}

export function indexTriggerRuns(conversations: ReadonlyArray<ConversationSummary>): Map<string, ConversationSummary[]> {
  const runsByTrigger = new Map<string, ConversationSummary[]>()
  for (const run of conversations) {
    if (run.parentConversationId !== undefined) continue
    for (const tag of new Set(run.tags)) {
      if (!parseTriggerSelection(tag)) continue
      const runs = runsByTrigger.get(tag)
      if (runs) runs.push(run)
      else runsByTrigger.set(tag, [run])
    }
  }
  for (const runs of runsByTrigger.values()) runs.sort((a, b) => b.createdAt - a.createdAt || b.id - a.id)
  return runsByTrigger
}

export type AlertingRunStatus = 'error' | 'blocked' | 'working'
export function alertingRunStatus(runs: ReadonlyArray<ConversationSummary>): AlertingRunStatus | undefined {
  let status: AlertingRunStatus | undefined
  for (const run of runs) {
    if (run.status === 'error') return 'error'
    if (run.status === 'blocked' || run.pendingAskCount > 0) status = 'blocked'
    else if (run.status === 'working') status ??= 'working'
  }
  return status
}

export const triggerDeleteKey = ({ kind, id }: TriggerDetailSelection): string => `${kind === 'cron' ? 'delete' : 'webhook-delete'}:${id}`

export const triggerHealthTone = (status: AlertingRunStatus): StatusLightTone => (status === 'error' ? 'failed' : status)

export function filterCronJobs(jobs: ReadonlyArray<CronJobRow>, query: string): CronJobRow[] {
  const q = query.trim().toLowerCase()
  return q === ''
    ? jobs.slice()
    : jobs.filter((j) =>
        j.id.toLowerCase().includes(q) || j.schedule.toLowerCase().includes(q) || j.text?.toLowerCase().includes(q) || j.workflowPresetId?.toLowerCase().includes(q) ||
        (j.description?.toLowerCase().includes(q) ?? false) || (j.lastError?.toLowerCase().includes(q) ?? false),
      )
}

export function filterWebhooks(hooks: ReadonlyArray<WebhookRow>, query: string): WebhookRow[] {
  const q = query.trim().toLowerCase()
  return q === '' ? hooks.slice() : hooks.filter((h) => h.id.toLowerCase().includes(q) || h.description?.toLowerCase().includes(q) || h.workflowPresetId?.toLowerCase().includes(q) || h.lastError?.toLowerCase().includes(q))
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
export const selectByProfile = <T extends { mode?: TriggerSessionMode; profileId?: string }>(items: ReadonlyArray<T>, profileId: string): T[] => {
  const target = profileId.trim()
  return target === '' ? [] : items.filter((item) => item.mode !== undefined && (item.profileId ?? DEFAULT_TRIGGER_PROFILE_ID) === target)
}

export const triggerManagerScreenTarget = (selection?: TriggerDetailSelection): string =>
  selection === undefined
    ? 'screen:builtin:triggers/manager'
    : `screen:builtin:triggers/manager?tab=${selection.kind}&trigger=${encodeURIComponent(encodeTriggerSelection(selection))}`

export const TRIGGER_NOTIFY_COPY = {
  auto: { label: TRIGGERS_COPY.notifyAuto, hint: TRIGGERS_COPY.notifyAutoHint },
  always: { label: TRIGGERS_COPY.notifyAlways, hint: TRIGGERS_COPY.notifyAlwaysHint },
  never: { label: TRIGGERS_COPY.notifyNever, hint: TRIGGERS_COPY.notifyNeverHint },
} as const
