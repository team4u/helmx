/**
 * Cron / webhook rosters for `builtin:triggers` (`TriggerCronList`, `TriggerWebhookList`).
 * Fast Refresh compliant: exports only React components and TypeScript types.
 */
import type { ReactNode } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { Badge, Button, EmptyState, HelmxIcon, IconButton, List, ListRow, LoadingState, Stack, StatusLight, formatTime } from '@helmx/ui'
import { usePluginLocale, usePluginTranslator } from '@helmx/plugin-client'
import {
  asAlertingRunStatus, formatTriggerTargetSummary, selectTriggerRuns, summarizeTriggerRunHealth,
  triggerHealthTone, triggerRunStatusLabel, type CronJobRow, type WebhookRow,
} from './models.ts'
import { TRIGGERS_COPY } from './copy.ts'

function FilterEmptyState({ onReset }: { onReset: () => void }): ReactNode {
  const t = usePluginTranslator()
  return (
    <EmptyState
      icon="search"
      title={t(TRIGGERS_COPY.filterEmpty)}
      action={<Button variant="secondary" size="sm" icon="rotate-ccw" onClick={onReset}>{t(TRIGGERS_COPY.resetFilters)}</Button>}
    />
  )
}

export interface TriggerCronListProps {
  loading: boolean; jobs: ReadonlyArray<CronJobRow>; filteredJobs: ReadonlyArray<CronJobRow>
  conversations: ReadonlyArray<ConversationSummary>; selectedId: string | undefined
  busy: boolean; pendingKey: string | undefined
  onTrigger: (jobId: string) => void; onRequestDelete: (job: CronJobRow) => void
  onOpen: (jobId: string) => void; onResetQuery: () => void
}

export function TriggerCronList({
  loading, jobs, filteredJobs, conversations, selectedId, busy, pendingKey, onTrigger, onRequestDelete, onOpen, onResetQuery,
}: TriggerCronListProps): ReactNode {
  const locale = usePluginLocale()
  const t = usePluginTranslator()

  if (loading) return <LoadingState label={t(TRIGGERS_COPY.cronLoading)} />
  if (jobs.length === 0) return <EmptyState icon="clock" title={t(TRIGGERS_COPY.cronEmpty)} hint={t(TRIGGERS_COPY.managerNote)} hintSubtle />
  if (filteredJobs.length === 0) return <FilterEmptyState onReset={onResetQuery} />

  return (
    <>
      <List label={t(TRIGGERS_COPY.cronSection)}>
        {filteredJobs.map((job) => {
          const alerting = asAlertingRunStatus(summarizeTriggerRunHealth(selectTriggerRuns(conversations, 'cron', job.id)).status)
          const nextOrLastTime = formatTime(job.nextRunAt) || formatTime(job.lastRunAt)
          return (
            <ListRow
              key={job.id} data-trigger-kind="cron" data-trigger-id={job.id} selected={selectedId === job.id}
              tone={job.lastError || alerting === 'error' ? 'danger' : alerting === 'blocked' || !job.enabled ? 'warn' : 'default'}
              title={<span className="mono">{job.id}</span>}
              meta={
                <>
                  <code className="mono">{job.schedule}</code>
                  <Badge tone={job.enabled ? 'ok' : 'neutral'}>{t(job.enabled ? TRIGGERS_COPY.enabled : TRIGGERS_COPY.disabled)}</Badge>
                  {job.lastError ? <span className="tg-row-err truncate" title={job.lastError}>{job.lastError}</span> : null}
                </>
              }
              description={job.text}
              trailing={
                <Stack direction="horizontal" align="center" gap="sm">
                  {nextOrLastTime ? <span className="mono text-muted tabular-nums nowrap tg-row-time">{nextOrLastTime}</span> : null}
                  <Button size="xs" variant="secondary" icon="zap" disabled={busy} pending={pendingKey === `trigger:${job.id}`} onClick={() => onTrigger(job.id)}>
                    {t(TRIGGERS_COPY.triggerNow)}
                  </Button>
                </Stack>
              }
              status={
                alerting
                  ? <StatusLight tone={triggerHealthTone(alerting)} label={triggerRunStatusLabel(alerting, locale)} />
                  : <StatusLight tone={job.enabled ? 'done' : 'pending'} label={t(job.enabled ? TRIGGERS_COPY.enabled : TRIGGERS_COPY.disabled)} />
              }
              actions={
                <IconButton
                  icon="trash-2" size="xs" variant="ghost" className="tg-row-delete-btn"
                  label={`${t(TRIGGERS_COPY.delete)} ${job.id}`} disabled={busy} pending={pendingKey === `delete:${job.id}`}
                  onClick={() => onRequestDelete(job)}
                />
              }
              onSelect={() => onOpen(job.id)}
            />
          )
        })}
      </List>
      <div className="tg-note">{t(TRIGGERS_COPY.managerNote)}</div>
    </>
  )
}

export interface TriggerWebhookListProps {
  loading: boolean; hooks: ReadonlyArray<WebhookRow>; filteredHooks: ReadonlyArray<WebhookRow>
  conversations: ReadonlyArray<ConversationSummary>; selectedId: string | undefined
  busy: boolean; pendingKey: string | undefined
  onRequestDelete: (hook: WebhookRow) => void; onOpen: (hookId: string) => void; onResetQuery: () => void
}

export function TriggerWebhookList({
  loading, hooks, filteredHooks, conversations, selectedId, busy, pendingKey, onRequestDelete, onOpen, onResetQuery,
}: TriggerWebhookListProps): ReactNode {
  const locale = usePluginLocale()
  const t = usePluginTranslator()

  if (loading) return <LoadingState label={t(TRIGGERS_COPY.webhookLoading)} />
  if (hooks.length === 0) return <EmptyState icon="webhook" title={t(TRIGGERS_COPY.webhookEmpty)} hint={t(TRIGGERS_COPY.managerNote)} hintSubtle />
  if (filteredHooks.length === 0) return <FilterEmptyState onReset={onResetQuery} />

  return (
    <>
      <List label={t(TRIGGERS_COPY.webhookSection)}>
        {filteredHooks.map((hook) => {
          const alerting = asAlertingRunStatus(summarizeTriggerRunHealth(selectTriggerRuns(conversations, 'webhook', hook.id)).status)
          return (
            <ListRow
              key={hook.id} data-trigger-kind="webhook" data-trigger-id={hook.id} selected={selectedId === hook.id}
              tone={alerting === 'error' ? 'danger' : alerting === 'blocked' ? 'warn' : 'default'}
              leading={<HelmxIcon name="webhook" size={13} className="text-muted" />}
              title={<span className="mono">{hook.id}</span>}
              meta={<Badge tone="neutral">{formatTriggerTargetSummary(hook, locale)}</Badge>}
              description={hook.description || undefined}
              trailing={<span className="mono text-muted tabular-nums nowrap tg-row-time">{formatTime(hook.createdAt) || '—'}</span>}
              status={alerting ? <StatusLight tone={triggerHealthTone(alerting)} label={triggerRunStatusLabel(alerting, locale)} /> : undefined}
              actions={
                <IconButton
                  icon="trash-2" size="xs" variant="ghost" className="tg-row-delete-btn"
                  label={`${t(TRIGGERS_COPY.delete)} ${hook.id}`} disabled={busy} pending={pendingKey === `webhook-delete:${hook.id}`}
                  onClick={() => onRequestDelete(hook)}
                />
              }
              onSelect={() => onOpen(hook.id)}
            />
          )
        })}
      </List>
      <div className="tg-note">{t(TRIGGERS_COPY.managerNote)}</div>
    </>
  )
}
