import type { ReactNode } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { Badge, Button, EmptyState, HelmxIcon, IconButton, List, ListRow, LoadingState, Stack, StatusLight, formatTime } from '@helmx/ui'
import { usePluginLocale, usePluginTranslator } from '@helmx/plugin-client'
import {
  alertingRunStatus, encodeTriggerSelection, formatTriggerTargetSummary, triggerDeleteKey,
  triggerHealthTone, triggerRunStatusLabel, type CronJobRow, type TriggerDetailSelection, type WebhookRow,
} from './models.ts'
import { TRIGGERS_COPY as C } from './copy.ts'

type TriggerRow = { kind: 'cron'; job: CronJobRow } | { kind: 'webhook'; hook: WebhookRow }

const ROSTER_COPY = {
  cron: { icon: 'clock', label: C.cronSection, loading: C.cronLoading, empty: C.cronEmpty },
  webhook: { icon: 'webhook', label: C.webhookSection, loading: C.webhookLoading, empty: C.webhookEmpty },
} as const

export function TriggerRoster({
  kind, loading, hasItems, rows, runs, selectedId, busy, pendingKey, onTrigger, onRequestDelete, onOpen, onResetQuery,
}: {
  kind: TriggerDetailSelection['kind']
  loading: boolean
  hasItems: boolean
  rows: ReadonlyArray<TriggerRow>
  runs: ReadonlyMap<string, ReadonlyArray<ConversationSummary>>
  selectedId: string | undefined
  busy: boolean
  pendingKey: string | undefined
  onTrigger: (id: string) => void
  onRequestDelete: (target: TriggerDetailSelection) => void
  onOpen: (target: TriggerDetailSelection) => void
  onResetQuery: () => void
}): ReactNode {
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const copy = ROSTER_COPY[kind]

  if (loading) return <LoadingState label={t(copy.loading)} />
  if (!hasItems) return <EmptyState icon={copy.icon} title={t(copy.empty)} hint={t(C.managerNote)} hintSubtle />
  if (rows.length === 0) return (
    <EmptyState icon="search" title={t(C.filterEmpty)} action={
      <Button variant="secondary" size="sm" icon="rotate-ccw" onClick={onResetQuery}>{t(C.resetFilters)}</Button>
    } />
  )

  return (
    <>
      <List label={t(copy.label)}>
        {rows.map((row) => {
          const { id } = row.kind === 'cron' ? row.job : row.hook
          const target = { id, kind: row.kind }
          const key = encodeTriggerSelection(target)
          const alerting = alertingRunStatus(runs.get(key) ?? [])
          const job = row.kind === 'cron' ? row.job : undefined
          const label = t(job?.enabled ? C.enabled : C.disabled)
          const time = row.kind === 'cron' ? formatTime(row.job.nextRunAt) || formatTime(row.job.lastRunAt) : formatTime(row.hook.createdAt) || '—'
          const timestamp = time ? <span className="mono text-muted tabular-nums nowrap tg-row-time">{time}</span> : null
          return (
            <ListRow
              key={key} data-trigger-kind={target.kind} data-trigger-id={id} selected={selectedId === id}
              tone={job?.lastError || alerting === 'error' ? 'danger' : alerting === 'blocked' || job?.enabled === false ? 'warn' : 'default'}
              leading={row.kind === 'webhook' ? <HelmxIcon name="webhook" size={13} className="text-muted" /> : undefined}
              title={<span className="mono">{id}</span>}
              meta={row.kind === 'cron' ? (
                <>
                  <code className="mono">{row.job.schedule}</code>
                  <Badge tone={row.job.enabled ? 'ok' : 'neutral'}>{label}</Badge>
                  {row.job.lastError ? <span className="tg-row-err truncate" title={row.job.lastError}>{row.job.lastError}</span> : null}
                </>
              ) : <Badge tone="neutral">{formatTriggerTargetSummary(row.hook, locale)}</Badge>}
              description={row.kind === 'cron' ? row.job.text : row.hook.description || undefined}
              trailing={job ? (
                <Stack direction="horizontal" align="center" gap="sm">
                  {timestamp}
                  <Button size="xs" variant="secondary" icon="zap" disabled={busy} pending={pendingKey === `trigger:${id}`} onClick={() => onTrigger(id)}>
                    {t(C.triggerNow)}
                  </Button>
                </Stack>
              ) : timestamp}
              status={alerting
                ? <StatusLight tone={triggerHealthTone(alerting)} label={triggerRunStatusLabel(alerting, locale)} />
                : job && <StatusLight tone={job.enabled ? 'done' : 'pending'} label={label} />}
              actions={
                <IconButton
                  icon="trash-2" size="xs" variant="ghost" className="tg-row-delete-btn"
                  label={`${t(C.delete)} ${id}`} disabled={busy} pending={pendingKey === triggerDeleteKey(target)}
                  onClick={() => onRequestDelete(target)}
                />
              }
              onSelect={() => onOpen(target)}
            />
          )
        })}
      </List>
      <div className="tg-note">{t(C.managerNote)}</div>
    </>
  )
}
