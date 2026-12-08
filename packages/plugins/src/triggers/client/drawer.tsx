/**
 * Right-side detail drawer for `builtin:triggers` (`TriggerDetailDrawer`).
 * Fast Refresh compliant: exports only React components and TypeScript types.
 */
import { useMemo, type ReactNode } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import {
  Badge,
  Button,
  Callout,
  DetailDrawer,
  IconButton,
  KvGrid,
  List,
  ListRow,
  ScreenSection,
  Stack,
  StatusLight,
  Tooltip,
  formatDurationMs,
  formatStopwatchMs,
  formatTime,
  resolveConversationTiming,
} from '@helmx/ui'
import { usePluginContext, usePluginLocale, usePluginTranslator, useSharedNowMs } from '@helmx/plugin-client'
import {
  formatTriggerTargetSummary,
  selectTriggerRuns,
  triggerRunStatusLabel,
  type CronJobRow,
  type TriggerDetailSelection,
  type WebhookRow,
} from './models.ts'
import {
  TRIGGERS_CLOSE,
  TRIGGERS_COMMAND_SECTION,
  TRIGGERS_CRON_DETAIL_SUBTITLE,
  TRIGGERS_DELETE,
  TRIGGERS_DETAIL_TITLE,
  TRIGGERS_DISABLED,
  TRIGGERS_ENABLED,
  TRIGGERS_KV_CATCH_UP,
  TRIGGERS_KV_CREATED,
  TRIGGERS_KV_CRON_EXPRESSION,
  TRIGGERS_KV_DELIVERY_TARGET,
  TRIGGERS_KV_DESCRIPTION,
  TRIGGERS_KV_LAST_RUN,
  TRIGGERS_KV_LAST_SKIPPED,
  TRIGGERS_KV_NEXT_RUN,
  TRIGGERS_KV_SECRET_STATE,
  TRIGGERS_KV_TIMEZONE,
  TRIGGERS_OFF,
  TRIGGERS_ON,
  TRIGGERS_OPEN_CONVERSATION,
  TRIGGERS_PEEK_CONVERSATION,
  TRIGGERS_RUNS_EMPTY,
  TRIGGERS_RUNS_SECTION,
  TRIGGERS_SECRET_CONFIGURED,
  TRIGGERS_SECRET_MISSING,
  TRIGGERS_TARGET_CONVERSATION_SECTION,
  TRIGGERS_TRIGGER_NOW,
  TRIGGERS_WEBHOOK_DETAIL_SUBTITLE,
} from './copy.ts'

function TriggerRunRow({
  run,
  nowMs,
  onPeek,
  onOpen,
}: {
  run: ConversationSummary
  nowMs?: number
  onPeek: (conversationId: number) => void
  onOpen: (conversationId: number) => void
}): ReactNode {
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const timing = resolveConversationTiming(run, nowMs)
  const durationText =
    timing.waitingMs !== undefined
      ? formatStopwatchMs(timing.waitingMs)
      : timing.currentRunMs !== undefined
        ? formatStopwatchMs(timing.currentRunMs)
        : timing.settledRunMs > 0
          ? formatDurationMs(timing.settledRunMs)
          : undefined

  return (
    <ListRow
      data-run-id={run.id}
      tone={run.status === 'error' ? 'danger' : run.status === 'blocked' ? 'warn' : 'default'}
      title={
        <span className="tg-run-head">
          <span className="truncate">{run.title || `#${run.id}`}</span>
          <span className="tg-run-id text-xs shrink-0 mono">#{run.id}</span>
        </span>
      }
      meta={
        <>
          <span className="tabular-nums">{formatTime(run.createdAt) || '—'}</span>
          {durationText ? (
            <>
              <span aria-hidden="true">·</span>
              <span className="mono tabular-nums">{durationText}</span>
            </>
          ) : null}
        </>
      }
      description={
        run.status === 'error' && run.lastError ? (
          <span className="tg-row-err truncate" title={run.lastError}>{run.lastError}</span>
        ) : undefined
      }
      status={<StatusLight status={run.status} label={triggerRunStatusLabel(run.status, locale)} />}
      actions={
        <Tooltip content={t(TRIGGERS_OPEN_CONVERSATION)} side="top">
          <IconButton
            icon="external-link"
            size="xs"
            variant="ghost"
            className="tg-run-open-btn"
            label={`${t(TRIGGERS_OPEN_CONVERSATION)} #${run.id}`}
            onClick={() => onOpen(run.id)}
          />
        </Tooltip>
      }
      aria-label={`${t(TRIGGERS_PEEK_CONVERSATION)} #${run.id}`}
      onSelect={() => onPeek(run.id)}
    />
  )
}

export interface TriggerDetailDrawerProps {
  cronJob?: CronJobRow
  webhook?: WebhookRow
  conversations: ReadonlyArray<ConversationSummary>
  inline?: boolean
  busy: boolean
  pendingKey: string | undefined
  error: string | undefined
  onTrigger: (jobId: string) => void
  onClose: () => void
  onRequestDelete: (target: TriggerDetailSelection) => void
}

export function TriggerDetailDrawer({
  cronJob,
  webhook,
  conversations,
  inline,
  busy,
  pendingKey,
  error,
  onTrigger,
  onClose,
  onRequestDelete,
}: TriggerDetailDrawerProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const title = cronJob?.id ?? webhook?.id ?? t(TRIGGERS_DETAIL_TITLE)
  const targetConversationId = cronJob?.targetConversationId ?? webhook?.targetConversationId

  const runs = useMemo(
    () =>
      cronJob
        ? selectTriggerRuns(conversations, 'cron', cronJob.id)
        : webhook
          ? selectTriggerRuns(conversations, 'webhook', webhook.id)
          : [],
    [conversations, cronJob, webhook],
  )
  const targetConversation = useMemo(
    () => (targetConversationId !== undefined ? conversations.find((c) => c.id === targetConversationId) : undefined),
    [conversations, targetConversationId],
  )
  const nowMs = useSharedNowMs(runs.some((r) => r.status === 'working' || r.status === 'blocked' || r.pendingAskCount > 0))

  const peekConversation = (id: number): void => ctx.openConversationDrawer(id)
  const openConversation = (id: number): void => ctx.openScreen(`conversation:${id}`)

  const deleteTarget: TriggerDetailSelection | undefined = cronJob
    ? { kind: 'cron', id: cronJob.id }
    : webhook
      ? { kind: 'webhook', id: webhook.id }
      : undefined

  return (
    <DetailDrawer
      open
      inline={inline}
      onClose={onClose}
      aria-label={title}
      title={title}
      titleClassName="break-word mono"
      titleExtra={
        cronJob ? (
          <Badge tone={cronJob.enabled ? 'ok' : 'neutral'}>{t(cronJob.enabled ? TRIGGERS_ENABLED : TRIGGERS_DISABLED)}</Badge>
        ) : webhook ? (
          <Badge tone="neutral">Webhook</Badge>
        ) : undefined
      }
      belowTitle={
        <div className="text-subtle">{t(cronJob ? TRIGGERS_CRON_DETAIL_SUBTITLE : TRIGGERS_WEBHOOK_DETAIL_SUBTITLE)}</div>
      }
      closeLabel={t(TRIGGERS_CLOSE)}
      footer={
        deleteTarget ? (
          <>
            <Button
              variant="danger"
              size="sm"
              icon="trash-2"
              disabled={busy}
              pending={pendingKey === `${deleteTarget.kind === 'cron' ? 'delete' : 'webhook-delete'}:${deleteTarget.id}`}
              onClick={() => onRequestDelete(deleteTarget)}
            >
              {t(TRIGGERS_DELETE)}
            </Button>
            <div className="flex-1" />
            {cronJob ? (
              <Button
                variant="primary"
                size="sm"
                icon="zap"
                disabled={busy}
                pending={pendingKey === `trigger:${cronJob.id}`}
                onClick={() => onTrigger(cronJob.id)}
              >
                {t(TRIGGERS_TRIGGER_NOW)}
              </Button>
            ) : null}
          </>
        ) : undefined
      }
    >
      {error !== undefined ? <Callout tone="err"><span className="callout-text">{error}</span></Callout> : null}

      {cronJob ? (
        <>
          <KvGrid
            items={[
              { key: t(TRIGGERS_KV_DESCRIPTION), value: cronJob.description ?? '—' },
              { key: t(TRIGGERS_KV_CRON_EXPRESSION), value: <span className="mono">{cronJob.schedule}</span> },
              { key: t(TRIGGERS_KV_TIMEZONE), value: <span className="mono">{cronJob.timezone || 'UTC'}</span> },
              { key: t(TRIGGERS_KV_CATCH_UP), value: t(cronJob.catchUp ? TRIGGERS_ON : TRIGGERS_OFF) },
              { key: t(TRIGGERS_KV_DELIVERY_TARGET), value: formatTriggerTargetSummary(cronJob, locale) },
              { key: t(TRIGGERS_KV_LAST_RUN), value: formatTime(cronJob.lastRunAt) || '—' },
              { key: t(TRIGGERS_KV_NEXT_RUN), value: formatTime(cronJob.nextRunAt) || '—' },
              ...(cronJob.lastSkippedAt !== undefined
                ? [
                    {
                      key: t(TRIGGERS_KV_LAST_SKIPPED),
                      value: cronJob.lastSkipReason
                        ? `${formatTime(cronJob.lastSkippedAt)} (${cronJob.lastSkipReason})`
                        : formatTime(cronJob.lastSkippedAt) || '—',
                    },
                  ]
                : []),
            ]}
          />
          <ScreenSection title={t(TRIGGERS_COMMAND_SECTION)}>
            <pre className="tg-detail-text selectable mono">{cronJob.text}</pre>
          </ScreenSection>
          {cronJob.lastError ? (
            <Callout tone="err"><span className="callout-text selectable">{cronJob.lastError}</span></Callout>
          ) : null}
        </>
      ) : webhook ? (
        <KvGrid
          items={[
            { key: t(TRIGGERS_KV_DESCRIPTION), value: webhook.description ?? '—' },
            { key: t(TRIGGERS_KV_DELIVERY_TARGET), value: formatTriggerTargetSummary(webhook, locale) },
            { key: t(TRIGGERS_KV_SECRET_STATE), value: t(webhook.hasSecret ? TRIGGERS_SECRET_CONFIGURED : TRIGGERS_SECRET_MISSING) },
            { key: t(TRIGGERS_KV_CREATED), value: formatTime(webhook.createdAt) || '—' },
          ]}
        />
      ) : null}

      {targetConversationId !== undefined ? (
        <ScreenSection title={t(TRIGGERS_TARGET_CONVERSATION_SECTION)}>
          {targetConversation ? (
            <List density="compact" label={t(TRIGGERS_TARGET_CONVERSATION_SECTION)}>
              <TriggerRunRow run={targetConversation} nowMs={nowMs} onPeek={peekConversation} onOpen={openConversation} />
            </List>
          ) : (
            <Stack direction="horizontal" gap="sm" align="center" wrap>
              <Button variant="secondary" size="xs" icon="panel-right" onClick={() => peekConversation(targetConversationId)}>
                {t(TRIGGERS_PEEK_CONVERSATION)} #{targetConversationId}
              </Button>
              <Button variant="secondary" size="xs" icon="external-link" onClick={() => openConversation(targetConversationId)}>
                {t(TRIGGERS_OPEN_CONVERSATION)}
              </Button>
            </Stack>
          )}
        </ScreenSection>
      ) : (
        <ScreenSection title={`${t(TRIGGERS_RUNS_SECTION)} (${runs.length})`}>
          {runs.length === 0 ? (
            <div className="tg-note">{t(TRIGGERS_RUNS_EMPTY)}</div>
          ) : (
            <List density="compact" label={t(TRIGGERS_RUNS_SECTION)}>
              {runs.map((run) => (
                <TriggerRunRow key={run.id} run={run} nowMs={nowMs} onPeek={peekConversation} onOpen={openConversation} />
              ))}
            </List>
          )}
        </ScreenSection>
      )}
    </DetailDrawer>
  )
}
