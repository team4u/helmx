/**
 * Right-side detail drawer for `builtin:triggers` (`TriggerDetailDrawer`): cron / webhook key facts,
 * live run history projected from conversations (click to peek in the conversation drawer, trailing
 * button opens the full screen) and the delete / trigger-now footer. Fast Refresh compliant:
 * exports only React components and TypeScript types.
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
import {
  usePluginContext,
  usePluginLocale,
  usePluginTranslator,
  useSharedNowMs,
} from '@helmx/plugin-client'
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

function ActionError({ message }: { message: string }): ReactNode {
  return (
    <Callout tone="err">
      <span className="callout-text">{message}</span>
    </Callout>
  )
}

/** Single run row inside the detail drawer: click peeks in drawer, trailing button opens full conversation. */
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
  const titleText = run.title || `#${run.id}`
  const statusLabel = triggerRunStatusLabel(run.status, locale)

  return (
    <ListRow
      data-run-id={run.id}
      tone={run.status === 'error' ? 'danger' : run.status === 'blocked' ? 'warn' : 'default'}
      leading={<StatusLight status={run.status} label={statusLabel} />}
      title={
        <span className="tg-run-head">
          <span className="tg-run-title">{titleText}</span>
          <span className="tg-run-id mono">#{run.id}</span>
        </span>
      }
      meta={
        <>
          <span className="tabular-nums">{formatTime(run.createdAt) || '—'}</span>
          {durationText !== undefined ? (
            <>
              <span aria-hidden="true">·</span>
              <span className="mono tabular-nums">{durationText}</span>
            </>
          ) : null}
        </>
      }
      description={
        run.status === 'error' && run.lastError ? (
          <span className="tg-row-err" title={run.lastError}>{run.lastError}</span>
        ) : undefined
      }
      trailing={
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
  /** Any action in flight (disables footer buttons). */
  busy: boolean
  pendingKey: string | undefined
  /** Formatted action error rendered at the top of the drawer body. */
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
  const title = cronJob !== undefined ? cronJob.id : webhook !== undefined ? webhook.id : t(TRIGGERS_DETAIL_TITLE)
  const targetConversationId = cronJob?.targetConversationId ?? webhook?.targetConversationId

  const runs = useMemo(() => {
    if (cronJob !== undefined) return selectTriggerRuns(conversations, 'cron', cronJob.id)
    if (webhook !== undefined) return selectTriggerRuns(conversations, 'webhook', webhook.id)
    return []
  }, [conversations, cronJob, webhook])

  const targetConversation = useMemo(
    () =>
      targetConversationId !== undefined
        ? conversations.find((c) => c.id === targetConversationId)
        : undefined,
    [conversations, targetConversationId],
  )

  const needsLiveClock = runs.some((r) => r.status === 'working' || r.status === 'blocked' || r.pendingAskCount > 0)
  const nowMs = useSharedNowMs(needsLiveClock)

  const peekConversation = (id: number): void => ctx.openConversationDrawer(id)
  const openConversation = (id: number): void => ctx.openScreen(`conversation:${id}`)

  return (
    <DetailDrawer
      open
      inline={inline}
      onClose={onClose}
      aria-label={title}
      title={title}
      titleClassName="break-word mono"
      titleExtra={
        cronJob !== undefined ? (
          <Badge tone={cronJob.enabled ? 'ok' : 'neutral'}>
            {cronJob.enabled ? t(TRIGGERS_ENABLED) : t(TRIGGERS_DISABLED)}
          </Badge>
        ) : webhook !== undefined ? (
          <Badge tone="neutral">Webhook</Badge>
        ) : undefined
      }
      belowTitle={
        <div className="text-subtle">
          {cronJob !== undefined ? t(TRIGGERS_CRON_DETAIL_SUBTITLE) : t(TRIGGERS_WEBHOOK_DETAIL_SUBTITLE)}
        </div>
      }
      closeLabel={t(TRIGGERS_CLOSE)}
      footer={
        cronJob !== undefined ? (
          <>
            <Button
              variant="danger"
              size="sm"
              icon="trash-2"
              disabled={busy}
              pending={pendingKey === `delete:${cronJob.id}`}
              onClick={() => onRequestDelete({ kind: 'cron', id: cronJob.id })}
            >
              {t(TRIGGERS_DELETE)}
            </Button>
            <div className="flex-1" />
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
          </>
        ) : webhook !== undefined ? (
          <>
            <Button
              variant="danger"
              size="sm"
              icon="trash-2"
              disabled={busy}
              pending={pendingKey === `webhook-delete:${webhook.id}`}
              onClick={() => onRequestDelete({ kind: 'webhook', id: webhook.id })}
            >
              {t(TRIGGERS_DELETE)}
            </Button>
            <div className="flex-1" />
          </>
        ) : undefined
      }
    >
      {error !== undefined ? <ActionError message={error} /> : null}

      {cronJob !== undefined ? (
        <>
          <KvGrid
            items={[
              { key: t(TRIGGERS_KV_DESCRIPTION), value: cronJob.description ?? '—' },
              { key: t(TRIGGERS_KV_CRON_EXPRESSION), value: <span className="mono">{cronJob.schedule}</span> },
              { key: t(TRIGGERS_KV_TIMEZONE), value: <span className="mono">{cronJob.timezone || 'UTC'}</span> },
              { key: t(TRIGGERS_KV_CATCH_UP), value: cronJob.catchUp ? t(TRIGGERS_ON) : t(TRIGGERS_OFF) },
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

          {cronJob.lastError !== undefined && cronJob.lastError !== '' ? (
            <Callout tone="err">
              <span className="callout-text selectable">{cronJob.lastError}</span>
            </Callout>
          ) : null}
        </>
      ) : webhook !== undefined ? (
        <KvGrid
          items={[
            { key: t(TRIGGERS_KV_DESCRIPTION), value: webhook.description ?? '—' },
            { key: t(TRIGGERS_KV_DELIVERY_TARGET), value: formatTriggerTargetSummary(webhook, locale) },
            { key: t(TRIGGERS_KV_SECRET_STATE), value: webhook.hasSecret ? t(TRIGGERS_SECRET_CONFIGURED) : t(TRIGGERS_SECRET_MISSING) },
            { key: t(TRIGGERS_KV_CREATED), value: formatTime(webhook.createdAt) || '—' },
          ]}
        />
      ) : null}

      {targetConversationId !== undefined ? (
        <ScreenSection title={t(TRIGGERS_TARGET_CONVERSATION_SECTION)}>
          {targetConversation !== undefined ? (
            <List density="compact" label={t(TRIGGERS_TARGET_CONVERSATION_SECTION)}>
              <TriggerRunRow
                run={targetConversation}
                nowMs={nowMs}
                onPeek={peekConversation}
                onOpen={openConversation}
              />
            </List>
          ) : (
            <Stack direction="horizontal" gap="sm" align="center" wrap>
              <Button
                variant="secondary"
                size="xs"
                icon="panel-right"
                onClick={() => peekConversation(targetConversationId)}
              >
                {t(TRIGGERS_PEEK_CONVERSATION)} #{targetConversationId}
              </Button>
              <Button
                variant="secondary"
                size="xs"
                icon="external-link"
                onClick={() => openConversation(targetConversationId)}
              >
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
                <TriggerRunRow
                  key={run.id}
                  run={run}
                  nowMs={nowMs}
                  onPeek={peekConversation}
                  onOpen={openConversation}
                />
              ))}
            </List>
          )}
        </ScreenSection>
      )}
    </DetailDrawer>
  )
}
