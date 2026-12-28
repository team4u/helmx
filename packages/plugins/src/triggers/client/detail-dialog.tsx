/**
 * Detail dialog for `builtin:triggers` (`TriggerDetailDialog`).
 * Fast Refresh compliant: exports only React components and TypeScript types.
 */
import { useState, type ReactNode } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import {
  Badge, Button, Callout, EmptyState, ModalDialog, IconButton, KvGrid, List, ListRow, ScreenSection,
  Stack, StatusLight, Switch, Tooltip, formatDurationMs, formatStopwatchMs, formatTime, resolveConversationTiming,
} from '@helmx/ui'
import { PluginQueryState, useConversationSummaries, usePluginContext, usePluginLocale, usePluginTranslator, useSharedNowMs } from '@helmx/plugin-client'
import {
  encodeTriggerSelection, formatTriggerTargetSummary, triggerDeleteKey, triggerRunStatusLabel, TRIGGER_NOTIFY_COPY,
  type CronJobRow, type TriggerDetailSelection, type WebhookRow,
} from './models.ts'
import { TRIGGERS_COPY } from './copy.ts'
import { TriggerWorkflowRuns } from './workflow-runs.tsx'
import { workflowRunTarget } from './workflow-data.ts'
import { useTriggerRunPage } from './run-data.ts'

const isTimingActive = (run: ConversationSummary) => run.status === 'working' || run.status === 'blocked' || run.pendingAskCount > 0

function TriggerRunRow({ run, nowMs, onPeek, onOpen }: {
  run: ConversationSummary; nowMs?: number; onPeek: (id: number) => void; onOpen: (id: number) => void
}): ReactNode {
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const timing = resolveConversationTiming(run, nowMs)
  const durationText =
    timing.waitingMs !== undefined ? formatStopwatchMs(timing.waitingMs)
      : timing.currentRunMs !== undefined ? formatStopwatchMs(timing.currentRunMs)
        : timing.settledRunMs > 0 ? formatDurationMs(timing.settledRunMs) : undefined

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
          {durationText ? (<><span aria-hidden="true">·</span><span className="mono tabular-nums">{durationText}</span></>) : null}
        </>
      }
      description={run.status === 'error' && run.lastError ? <span className="tg-row-err truncate" title={run.lastError}>{run.lastError}</span> : undefined}
      status={<StatusLight status={run.status} label={triggerRunStatusLabel(run.status, locale)} />}
      actions={
        <Tooltip content={t(TRIGGERS_COPY.openConversation)} side="top">
          <IconButton
            icon="external-link" size="xs" variant="ghost" className="tg-run-open-btn"
            label={`${t(TRIGGERS_COPY.openConversation)} #${run.id}`} onClick={() => onOpen(run.id)}
          />
        </Tooltip>
      }
      aria-label={`${t(TRIGGERS_COPY.peekConversation)} #${run.id}`}
      onSelect={() => onPeek(run.id)}
    />
  )
}

function TriggerConversationRuns({ tag, manualRevision, onPeek, onOpen }: {
  tag: string; manualRevision: number; onPeek: (id: number) => void; onOpen: (id: number) => void
}): ReactNode {
  const t = usePluginTranslator()
  const [cursors, setCursors] = useState<string[]>([])
  const query = useTriggerRunPage(tag, cursors.at(-1), manualRevision)
  const runs = query.data?.conversations
  const nextCursor = query.data?.nextCursor
  const nowMs = useSharedNowMs(runs?.some(isTimingActive) ?? false)
  return (
    <ScreenSection title={t(TRIGGERS_COPY.runsSection)}>
      <PluginQueryState query={query} />
      {runs?.length ? (
        <List density="compact" label={t(TRIGGERS_COPY.runsSection)}>
          {runs.map(run => <TriggerRunRow key={run.id} run={run} nowMs={nowMs} onPeek={onPeek} onOpen={onOpen} />)}
        </List>
      ) : runs && !query.error ? <EmptyState compact title={t(TRIGGERS_COPY.runsEmpty)} /> : null}
      {(cursors.length > 0 || nextCursor !== undefined) && (
        <Stack direction="horizontal" gap="sm" wrap>
          <Button size="sm" disabled={cursors.length === 0} onClick={() => setCursors(cursors.slice(0, -1))}>{t(TRIGGERS_COPY.previousPage)}</Button>
          <Button size="sm" disabled={query.pending || query.error !== undefined || nextCursor === undefined}
            onClick={() => { if (nextCursor !== undefined) setCursors([...cursors, nextCursor]) }}>{t(TRIGGERS_COPY.nextPage)}</Button>
        </Stack>
      )}
    </ScreenSection>
  )
}

export interface TriggerDetailDialogProps {
  cronJob?: CronJobRow; webhook?: WebhookRow
  manualRevision?: number; inline?: boolean; busy: boolean; pendingKey: string | undefined; error: string | undefined
  notice?: string; triggeredRunId?: string; presetLabels?: ReadonlyMap<string, string>
  onToggleCron?: (job: CronJobRow) => void; onEdit?: (target: TriggerDetailSelection) => void
  onTrigger: (jobId: string) => void; onClose: () => void; onRequestDelete: (target: TriggerDetailSelection) => void
}

export function TriggerDetailDialog({
  cronJob, webhook, manualRevision = 0, inline, busy, pendingKey, error, notice, triggeredRunId, presetLabels,
  onToggleCron, onEdit, onTrigger, onClose, onRequestDelete,
}: TriggerDetailDialogProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const trigger = cronJob ?? webhook
  const title = trigger?.id ?? t(TRIGGERS_COPY.detailTitle)
  const workflowPresetId = trigger?.workflowPresetId
  const presetLabel = workflowPresetId ? presetLabels?.get(workflowPresetId) : undefined
  const targetFields = trigger ? [{
    key: t(workflowPresetId ? TRIGGERS_COPY.workflowPreset : TRIGGERS_COPY.kvDeliveryTarget),
    value: formatTriggerTargetSummary(trigger, locale, presetLabel),
  }] : []
  if (workflowPresetId) {
    targetFields.push({ key: t(TRIGGERS_COPY.notifyField), value: t(TRIGGER_NOTIFY_COPY[trigger?.notify ?? 'inherit'].label) })
    if (webhook) targetFields.push({ key: t(TRIGGERS_COPY.passPayload), value: t(webhook.passPayload ? TRIGGERS_COPY.on : TRIGGERS_COPY.off) })
  }
  const targetConversationId = trigger?.targetConversationId
  const { byId } = useConversationSummaries(targetConversationId === undefined ? [] : [targetConversationId])
  const targetConversation = targetConversationId === undefined ? undefined : byId.get(targetConversationId)?.summary
  const nowMs = useSharedNowMs(!!targetConversation && isTimingActive(targetConversation))
  const peekConversation = (id: number): void => ctx.openConversationInSplit(id)
  const openConversation = (id: number): void => ctx.openScreen(`conversation:${id}`)
  const deleteTarget: TriggerDetailSelection | undefined = cronJob
    ? { kind: 'cron', id: cronJob.id }
    : webhook
      ? { kind: 'webhook', id: webhook.id }
      : undefined

  const runTag = deleteTarget && encodeTriggerSelection(deleteTarget)

  return (
    <ModalDialog size="md"
      open inline={inline} closeWatcher={false} onClose={onClose} aria-label={title} title={<span className="mono">{title}</span>}
      titleExtra={
        cronJob ? <Badge tone={cronJob.enabled ? 'ok' : 'neutral'}>{t(cronJob.enabled ? TRIGGERS_COPY.enabled : TRIGGERS_COPY.disabled)}</Badge>
          : webhook ? <Badge tone="neutral">Webhook</Badge> : undefined
      }
      description={t(cronJob ? TRIGGERS_COPY.cronDetailSubtitle : TRIGGERS_COPY.webhookDetailSubtitle)}
      closeLabel={t(TRIGGERS_COPY.close)}
      footer={
        deleteTarget ? (
          <>
            <Button
              variant="danger" size="sm" icon="trash-2" disabled={busy}
              pending={pendingKey === triggerDeleteKey(deleteTarget)}
              onClick={() => onRequestDelete(deleteTarget)}
            >
              {t(TRIGGERS_COPY.delete)}
            </Button>
            <div className="flex-1" />
            {workflowPresetId && onEdit && (
              <Button variant="secondary" size="sm" icon="pencil" disabled={busy} onClick={() => onEdit(deleteTarget)}>
                {t(TRIGGERS_COPY.edit)}
              </Button>
            )}
            {cronJob ? (
              <Button variant="primary" size="sm" icon="zap" disabled={busy} pending={pendingKey === `trigger:${cronJob.id}`} onClick={() => onTrigger(cronJob.id)}>
                {t(TRIGGERS_COPY.triggerNow)}
              </Button>
            ) : null}
          </>
        ) : undefined
      }
    >
      {error !== undefined ? <Callout tone="err"><span className="callout-text" role="alert">{error}</span></Callout> :
        notice !== undefined ? (
          <Callout>
            <Stack direction="horizontal" gap="sm" align="center" wrap>
              <span role="status">{notice}</span>
              {triggeredRunId && (
                <Button size="xs" variant="inline" icon="external-link" onClick={() => ctx.openScreen(workflowRunTarget(triggeredRunId))}>
                  {t(TRIGGERS_COPY.openWorkflowRun)}
                </Button>
              )}
            </Stack>
          </Callout>
        ) : null}

      {cronJob ? (
        <>
          <KvGrid
            items={[
              { key: t(TRIGGERS_COPY.kvDescription), value: cronJob.description ?? '—' },
              { key: t(TRIGGERS_COPY.kvCronExpression), value: <span className="mono">{cronJob.schedule}</span> },
              { key: t(TRIGGERS_COPY.kvTimezone), value: <span className="mono">{cronJob.timezone || 'UTC'}</span> },
              { key: t(TRIGGERS_COPY.kvCatchUp), value: t(cronJob.catchUp ? TRIGGERS_COPY.on : TRIGGERS_COPY.off) },
              ...targetFields,
              ...(workflowPresetId && onToggleCron ? [{
                key: t(TRIGGERS_COPY.enabled),
                value: <Switch checked={cronJob.enabled} disabled={busy} aria-label={t(cronJob.enabled ? TRIGGERS_COPY.disableCron : TRIGGERS_COPY.enableCron)}
                  onChange={() => onToggleCron(cronJob)} />,
              }] : []),
              { key: t(TRIGGERS_COPY.kvLastRun), value: formatTime(cronJob.lastRunAt) || '—' },
              { key: t(TRIGGERS_COPY.kvNextRun), value: formatTime(cronJob.nextRunAt) || '—' },
              ...(cronJob.lastSkippedAt !== undefined
                ? [{
                    key: t(TRIGGERS_COPY.kvLastSkipped),
                    value: cronJob.lastSkipReason ? `${formatTime(cronJob.lastSkippedAt)} (${cronJob.lastSkipReason})` : formatTime(cronJob.lastSkippedAt) || '—',
                  }]
                : []),
            ]}
          />
          {cronJob.text !== undefined && (
            <ScreenSection title={t(TRIGGERS_COPY.commandSection)}>
              <pre className="tg-detail-text selectable mono">{cronJob.text}</pre>
            </ScreenSection>
          )}
        </>
      ) : webhook ? (
        <KvGrid
          items={[
            { key: t(TRIGGERS_COPY.kvDescription), value: webhook.description ?? '—' },
            ...targetFields,
            ...(workflowPresetId ? [{ key: t(TRIGGERS_COPY.webhookPath), value: <code className="mono">/webhook/{webhook.id}</code> }] : []),
            { key: t(TRIGGERS_COPY.kvSecretState), value: t(webhook.hasSecret ? TRIGGERS_COPY.secretConfigured : TRIGGERS_COPY.secretMissing) },
            { key: t(TRIGGERS_COPY.kvCreated), value: formatTime(webhook.createdAt) || '—' },
          ]}
        />
      ) : null}

      {trigger?.lastError && <Callout tone="err"><span className="callout-text selectable">{trigger.lastError}</span></Callout>}
      {workflowPresetId && deleteTarget ? (
        <TriggerWorkflowRuns key={`${deleteTarget.kind}:${deleteTarget.id}:${triggeredRunId ?? ''}`} source={deleteTarget} />
      ) : targetConversationId !== undefined ? (
        <ScreenSection title={t(TRIGGERS_COPY.targetConversationSection)}>
          {targetConversation ? (
            <List density="compact" label={t(TRIGGERS_COPY.targetConversationSection)}>
              <TriggerRunRow run={targetConversation} nowMs={nowMs} onPeek={peekConversation} onOpen={openConversation} />
            </List>
          ) : (
            <Stack direction="horizontal" gap="sm" align="center" wrap>
              <Button variant="secondary" size="xs" icon="panel-right" onClick={() => peekConversation(targetConversationId)}>
                {t(TRIGGERS_COPY.peekConversation)} #{targetConversationId}
              </Button>
              <Button variant="secondary" size="xs" icon="external-link" onClick={() => openConversation(targetConversationId)}>
                {t(TRIGGERS_COPY.openConversation)}
              </Button>
            </Stack>
          )}
        </ScreenSection>
      ) : runTag && (
        <TriggerConversationRuns key={runTag} tag={runTag} manualRevision={manualRevision} onPeek={peekConversation} onOpen={openConversation} />
      )}
    </ModalDialog>
  )
}
