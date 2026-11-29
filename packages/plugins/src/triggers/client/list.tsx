/**
 * Cron / webhook rosters for `builtin:triggers` (`TriggerCronList`, `TriggerWebhookList`): per-tab
 * loading / empty / filter-empty states and the hairline `<List>` rows with live run-health lights,
 * row actions (trigger now / delete) and manager note. Fast Refresh compliant: exports only React
 * components and TypeScript types.
 */
import type { ReactNode } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import {
  Badge,
  Button,
  EmptyState,
  HelmxIcon,
  IconButton,
  List,
  ListRow,
  LoadingState,
  Stack,
  StatusLight,
  formatTime,
  type StatusLightTone,
} from '@helmx/ui'
import { usePluginLocale, usePluginTranslator } from '@helmx/plugin-client'
import {
  asAlertingRunStatus,
  formatTriggerTargetSummary,
  selectTriggerRuns,
  summarizeTriggerRunHealth,
  triggerRunStatusLabel,
  type AlertingRunStatus,
  type CronJobRow,
  type WebhookRow,
} from './models.ts'
import {
  TRIGGERS_CRON_EMPTY,
  TRIGGERS_CRON_LOADING,
  TRIGGERS_CRON_SECTION,
  TRIGGERS_DELETE,
  TRIGGERS_DISABLED,
  TRIGGERS_ENABLED,
  TRIGGERS_FILTER_EMPTY,
  TRIGGERS_MANAGER_NOTE,
  TRIGGERS_RESET_FILTERS,
  TRIGGERS_TRIGGER_NOW,
  TRIGGERS_WEBHOOK_EMPTY,
  TRIGGERS_WEBHOOK_LOADING,
  TRIGGERS_WEBHOOK_SECTION,
} from './copy.ts'

function triggerHealthTone(status: AlertingRunStatus): StatusLightTone {
  return status === 'error' ? 'failed' : status
}

function FilterEmptyState({ onReset }: { onReset: () => void }): ReactNode {
  const t = usePluginTranslator()
  return (
    <EmptyState
      icon="search"
      title={t(TRIGGERS_FILTER_EMPTY)}
      action={
        <Button variant="secondary" size="sm" icon="rotate-ccw" onClick={onReset}>
          {t(TRIGGERS_RESET_FILTERS)}
        </Button>
      }
    />
  )
}

function ManagerNote(): ReactNode {
  const t = usePluginTranslator()
  return <div className="tg-note">{t(TRIGGERS_MANAGER_NOTE)}</div>
}

export interface TriggerCronListProps {
  loading: boolean
  /** All parsed cron jobs (drives the empty state). */
  jobs: ReadonlyArray<CronJobRow>
  /** Jobs left after search filtering (drives the filter-empty state and the rendered rows). */
  filteredJobs: ReadonlyArray<CronJobRow>
  conversations: ReadonlyArray<ConversationSummary>
  /** Id of the cron job currently open in the detail drawer. */
  selectedId: string | undefined
  /** Any action in flight (disables every row control). */
  busy: boolean
  pendingKey: string | undefined
  onTrigger: (jobId: string) => void
  onRequestDelete: (job: CronJobRow) => void
  onOpen: (jobId: string) => void
  onResetQuery: () => void
}

export function TriggerCronList({
  loading,
  jobs,
  filteredJobs,
  conversations,
  selectedId,
  busy,
  pendingKey,
  onTrigger,
  onRequestDelete,
  onOpen,
  onResetQuery,
}: TriggerCronListProps): ReactNode {
  const locale = usePluginLocale()
  const t = usePluginTranslator()

  if (loading) return <LoadingState label={t(TRIGGERS_CRON_LOADING)} />
  if (jobs.length === 0) {
    return <EmptyState icon="clock" title={t(TRIGGERS_CRON_EMPTY)} hint={t(TRIGGERS_MANAGER_NOTE)} hintSubtle />
  }
  if (filteredJobs.length === 0) return <FilterEmptyState onReset={onResetQuery} />

  return (
    <>
      <List label={t(TRIGGERS_CRON_SECTION)}>
        {filteredJobs.map((job) => {
          const runs = selectTriggerRuns(conversations, 'cron', job.id)
          const health = summarizeTriggerRunHealth(runs)
          const alerting = asAlertingRunStatus(health.status)
          const nextOrLastTime = formatTime(job.nextRunAt) || formatTime(job.lastRunAt)

          return (
            <ListRow
              key={job.id}
              data-trigger-kind="cron"
              data-trigger-id={job.id}
              selected={selectedId === job.id}
              tone={
                job.lastError || alerting === 'error'
                  ? 'danger'
                  : alerting === 'blocked' || !job.enabled
                    ? 'warn'
                    : 'default'
              }
              leading={
                alerting !== undefined ? (
                  <StatusLight
                    tone={triggerHealthTone(alerting)}
                    label={triggerRunStatusLabel(alerting, locale)}
                  />
                ) : (
                  <StatusLight
                    tone={job.enabled ? 'done' : 'pending'}
                    label={job.enabled ? t(TRIGGERS_ENABLED) : t(TRIGGERS_DISABLED)}
                  />
                )
              }
              title={<span className="mono">{job.id}</span>}
              meta={
                <>
                  <code className="mono">{job.schedule}</code>
                  <Badge tone={job.enabled ? 'ok' : 'neutral'}>
                    {job.enabled ? t(TRIGGERS_ENABLED) : t(TRIGGERS_DISABLED)}
                  </Badge>
                  {job.lastError ? (
                    <span className="tg-row-err" title={job.lastError}>
                      {job.lastError}
                    </span>
                  ) : null}
                </>
              }
              description={job.text}
              trailing={
                <Stack direction="horizontal" align="center" gap="sm">
                  {nextOrLastTime ? (
                    <span className="mono text-muted tabular-nums tg-row-time">{nextOrLastTime}</span>
                  ) : null}
                  <Button
                    size="xs"
                    variant="secondary"
                    icon="zap"
                    disabled={busy}
                    pending={pendingKey === `trigger:${job.id}`}
                    onClick={() => onTrigger(job.id)}
                  >
                    {t(TRIGGERS_TRIGGER_NOW)}
                  </Button>
                </Stack>
              }
              actions={
                <IconButton
                  icon="trash-2"
                  size="xs"
                  variant="ghost"
                  className="tg-row-delete-btn"
                  label={`${t(TRIGGERS_DELETE)} ${job.id}`}
                  disabled={busy}
                  pending={pendingKey === `delete:${job.id}`}
                  onClick={() => onRequestDelete(job)}
                />
              }
              onSelect={() => onOpen(job.id)}
            />
          )
        })}
      </List>
      <ManagerNote />
    </>
  )
}

export interface TriggerWebhookListProps {
  loading: boolean
  /** All parsed webhooks (drives the empty state). */
  hooks: ReadonlyArray<WebhookRow>
  /** Webhooks left after search filtering (drives the filter-empty state and the rendered rows). */
  filteredHooks: ReadonlyArray<WebhookRow>
  conversations: ReadonlyArray<ConversationSummary>
  /** Id of the webhook currently open in the detail drawer. */
  selectedId: string | undefined
  /** Any action in flight (disables every row control). */
  busy: boolean
  pendingKey: string | undefined
  onRequestDelete: (hook: WebhookRow) => void
  onOpen: (hookId: string) => void
  onResetQuery: () => void
}

export function TriggerWebhookList({
  loading,
  hooks,
  filteredHooks,
  conversations,
  selectedId,
  busy,
  pendingKey,
  onRequestDelete,
  onOpen,
  onResetQuery,
}: TriggerWebhookListProps): ReactNode {
  const locale = usePluginLocale()
  const t = usePluginTranslator()

  if (loading) return <LoadingState label={t(TRIGGERS_WEBHOOK_LOADING)} />
  if (hooks.length === 0) {
    return <EmptyState icon="webhook" title={t(TRIGGERS_WEBHOOK_EMPTY)} hint={t(TRIGGERS_MANAGER_NOTE)} hintSubtle />
  }
  if (filteredHooks.length === 0) return <FilterEmptyState onReset={onResetQuery} />

  return (
    <>
      <List label={t(TRIGGERS_WEBHOOK_SECTION)}>
        {filteredHooks.map((hook) => {
          const runs = selectTriggerRuns(conversations, 'webhook', hook.id)
          const health = summarizeTriggerRunHealth(runs)
          const alerting = asAlertingRunStatus(health.status)

          return (
            <ListRow
              key={hook.id}
              data-trigger-kind="webhook"
              data-trigger-id={hook.id}
              selected={selectedId === hook.id}
              tone={alerting === 'error' ? 'danger' : alerting === 'blocked' ? 'warn' : 'default'}
              leading={
                alerting !== undefined ? (
                  <StatusLight
                    tone={triggerHealthTone(alerting)}
                    label={triggerRunStatusLabel(alerting, locale)}
                  />
                ) : (
                  <HelmxIcon name="webhook" size={13} className="text-muted" />
                )
              }
              title={<span className="mono">{hook.id}</span>}
              meta={<Badge tone="neutral">{formatTriggerTargetSummary(hook, locale)}</Badge>}
              description={hook.description || undefined}
              trailing={
                <span className="mono text-muted tabular-nums tg-row-time">
                  {formatTime(hook.createdAt) || '—'}
                </span>
              }
              actions={
                <IconButton
                  icon="trash-2"
                  size="xs"
                  variant="ghost"
                  className="tg-row-delete-btn"
                  label={`${t(TRIGGERS_DELETE)} ${hook.id}`}
                  disabled={busy}
                  pending={pendingKey === `webhook-delete:${hook.id}`}
                  onClick={() => onRequestDelete(hook)}
                />
              }
              onSelect={() => onOpen(hook.id)}
            />
          )
        })}
      </List>
      <ManagerNote />
    </>
  )
}
