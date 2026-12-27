import type { ReactNode } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { Badge, Button, EmptyState, HelmxIcon, IconButton, List, ListRow, LoadingState, Stack, StatusLight, formatTime } from '@helmx/ui'
import { usePluginLocale, usePluginTranslator } from '@helmx/plugin-client'
import {
  alertingRunStatus, encodeTriggerSelection, formatTriggerTargetSummary, triggerDeleteKey,
  triggerHealthTone, triggerRunStatusLabel, type CronJobRow, type TriggerDetailSelection, type WebhookRow,
} from './models.ts'
import { TRIGGERS_COPY as C, triggersProfileLastRun } from './copy.ts'

const ROSTER_COPY = {
  cron: { icon: 'clock', label: C.cronSection, loading: C.cronLoading, empty: C.cronEmpty },
  webhook: { icon: 'webhook', label: C.webhookSection, loading: C.webhookLoading, empty: C.webhookEmpty },
} as const

interface RowActions {
  runs: ReadonlyMap<string, ReadonlyArray<ConversationSummary>>
  busy: boolean
  pendingKey: string | undefined
  onTrigger: (id: string) => void
  onOpen: (target: TriggerDetailSelection) => void
}

interface Management {
  selectedId?: string
  presetLabels?: ReadonlyMap<string, string>
  onRequestDelete: (target: TriggerDetailSelection) => void
}

function TriggerRows({ jobs, hooks, runs, busy, pendingKey, onTrigger, onOpen, manager }: RowActions & {
  jobs?: readonly CronJobRow[]
  hooks?: readonly WebhookRow[]
  manager?: Management
}): ReactNode {
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const render = ({ kind, item }: { kind: 'cron'; item: CronJobRow } | { kind: 'webhook'; item: WebhookRow }) => {
    const { id } = item
    const target = { kind, id }
    const key = encodeTriggerSelection(target)
    const workflowPresetId = item.workflowPresetId
    const history = workflowPresetId ? [] : runs.get(key) ?? []
    const alerting = alertingRunStatus(history)
    const latest = history[0]
    const job = kind === 'cron' ? item : undefined
    const enabled = kind === 'cron' ? item.enabled : item.hasSecret
    const label = t(enabled ? C.enabled : job ? C.disabled : C.secretMissing)
    const error = item.lastError ?? (!manager && latest?.status === 'error' ? latest.lastError : undefined)
    const targetSummary = formatTriggerTargetSummary(item, locale, workflowPresetId ? manager?.presetLabels?.get(workflowPresetId) : undefined)
    const time = manager
      ? kind === 'cron' ? formatTime(item.nextRunAt) || formatTime(item.lastRunAt) : formatTime(item.createdAt) || '—'
      : formatTime(job ? job.lastRunAt : latest?.createdAt)
    const timestamp = manager && time ? <span className="mono text-muted tabular-nums nowrap tg-row-time">{time}</span> : null
    const trigger = job && (
      <Button size="xs" variant="secondary" icon="zap" disabled={busy} pending={pendingKey === `trigger:${id}`} onClick={() => onTrigger(id)}>
        {t(manager ? C.triggerNow : C.profileTriggerShort)}
      </Button>
    )
    return (
      <ListRow
        key={key} {...(manager ? { 'data-trigger-kind': kind, 'data-trigger-id': id, selected: manager.selectedId === id }
          : { 'data-profile-trigger-kind': kind, 'data-profile-trigger-id': id })}
        tone={error || alerting === 'error' ? 'danger' : alerting === 'blocked' || job?.enabled === false ? 'warn' : 'default'}
        leading={manager && job ? undefined : <HelmxIcon name={ROSTER_COPY[kind].icon} size={13} className="text-muted" />}
        title={<span className="mono">{id}</span>}
        meta={(
          <>
            {job || !manager ? <code className="mono">{job ? job.schedule : `/webhook/${id}`}</code> : null}
            {job && (manager || !enabled) ? <Badge tone={enabled ? 'ok' : 'neutral'}>{label}</Badge> : null}
            {manager && (!job || workflowPresetId) ? <span className="truncate" title={targetSummary}>{targetSummary}</span> : null}
            {!manager && time ? <span className="mono text-muted tabular-nums">{triggersProfileLastRun(time, locale)}</span> : null}
            {error ? <span className="tg-row-err truncate" title={error}>{error}</span> : null}
          </>
        )}
        description={manager && job ? job.text ?? job.description : item.description || undefined}
        trailing={manager && trigger ? <Stack direction="horizontal" align="center" gap="sm">{timestamp}{trigger}</Stack> : trigger ?? timestamp}
        status={alerting ? <StatusLight tone={triggerHealthTone(alerting)} label={triggerRunStatusLabel(alerting, locale)} />
          : error && (workflowPresetId || !manager) ? <StatusLight tone="failed" label={t(C.statusError)} />
            : (job || !manager || workflowPresetId) && <StatusLight tone={enabled ? 'done' : 'pending'} label={label} />}
        actions={manager && (
          <IconButton icon="trash-2" size="xs" variant="ghost" className="tg-row-delete-btn"
            label={`${t(C.delete)} ${id}`} disabled={busy} pending={pendingKey === triggerDeleteKey(target)}
            onClick={() => manager.onRequestDelete(target)} />
        )}
        onSelect={() => onOpen(target)}
      />
    )
  }
  return <>{jobs?.map(item => render({ kind: 'cron', item }))}{hooks?.map(item => render({ kind: 'webhook', item }))}</>
}

type RosterProps = RowActions & (
  | { kind: 'profile'; jobs: readonly CronJobRow[]; hooks: readonly WebhookRow[] }
  | (Management & {
    loading: boolean
    hasItems: boolean
    onResetQuery: () => void
  } & ({ kind: 'cron'; rows: readonly CronJobRow[] } | { kind: 'webhook'; rows: readonly WebhookRow[] }))
)

export function TriggerRoster(source: RosterProps): ReactNode {
  const t = usePluginTranslator()
  if (source.kind === 'profile') return <TriggerRows {...source} />
  const { loading, hasItems, selectedId, presetLabels, onRequestDelete, onResetQuery } = source
  const copy = ROSTER_COPY[source.kind]
  if (loading) return <LoadingState label={t(copy.loading)} />
  if (!hasItems) return <EmptyState icon={copy.icon} title={t(copy.empty)} />
  if (source.rows.length === 0) return (
    <EmptyState icon="search" title={t(C.filterEmpty)} action={
      <Button variant="secondary" size="sm" icon="rotate-ccw" onClick={onResetQuery}>{t(C.resetFilters)}</Button>
    } />
  )

  return (
    <List label={t(copy.label)}>
      <TriggerRows {...source} manager={{ selectedId, presetLabels, onRequestDelete }}
        {...(source.kind === 'cron' ? { jobs: source.rows } : { hooks: source.rows })} />
    </List>
  )
}
