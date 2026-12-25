/**
 * builtin:triggers Profile Detail section slot (`PROFILE_DETAIL_SECTION_SLOT`).
 * Fast Refresh compliant: exports only React components and TypeScript types.
 */
import './styles.css'
import { useMemo, useState, type ReactNode } from 'react'
import type { ProfileDetailSlotProps } from '@helmx/protocol/browser'
import { Badge, Button, Callout, Card, HelperText, HelmxIcon, List, ListRow, LoadingState, Stack, StatusLight, formatTime } from '@helmx/ui'
import { usePluginTranslator } from '@helmx/plugin-client'
import { useTriggerData } from './useTriggerData.ts'
import {
  alertingRunStatus, selectProfileCronJobs, selectProfileWebhooks, type CronJobRow, type WebhookRow,
  triggerHealthTone, triggerManagerScreenTarget, triggerRunStatusLabel,
} from './models.ts'
import { TRIGGERS_COPY, triggersCronTriggeredNotice, triggersProfileLastRun } from './copy.ts'

function ProfileTriggersSectionBody({ profileId, disabled }: { profileId: string; disabled: boolean }): ReactNode {
  const { ctx, locale, actions, jobs, hooks, runs, trigger, cronsLoading, webhooksLoading } = useTriggerData()
  const t = usePluginTranslator()
  const [notice, setNotice] = useState<string | undefined>(undefined)
  const loading = cronsLoading || webhooksLoading
  const profileJobs = useMemo(() => selectProfileCronJobs(jobs, profileId), [jobs, profileId])
  const profileHooks = useMemo(() => selectProfileWebhooks(hooks, profileId), [hooks, profileId])
  const hasItems = profileJobs.length > 0 || profileHooks.length > 0

  const openManager = (): void => ctx.openScreen(triggerManagerScreenTarget())
  const triggerNow = (jobId: string): void => {
    setNotice(undefined)
    trigger(jobId, () => setNotice(triggersCronTriggeredNotice(jobId, locale)))
  }

  const renderRow = (row: { kind: 'cron'; item: CronJobRow } | { kind: 'webhook'; item: WebhookRow }) => {
    const { kind, item } = row
    const { id } = item
    const key = `${kind}:${id}`
    const history = runs.get(key) ?? []
    const alerting = alertingRunStatus(history)
    const latest = history[0]
    const job = kind === 'cron' ? item : undefined
    const time = formatTime(job ? job.lastRunAt : latest?.createdAt)
    const error = job ? job.lastError : latest?.status === 'error' ? latest.lastError : undefined
    const enabled = kind === 'webhook' ? item.hasSecret : item.enabled
    const label = t(enabled ? TRIGGERS_COPY.enabled : job ? TRIGGERS_COPY.disabled : TRIGGERS_COPY.secretMissing)
    return (
      <ListRow
        key={key} data-profile-trigger-kind={kind} data-profile-trigger-id={id}
        tone={job?.lastError || alerting === 'error' ? 'danger' : alerting === 'blocked' || (job && !enabled) ? 'warn' : 'default'}
        leading={<HelmxIcon name={job ? 'clock' : 'webhook'} size={13} className="text-muted" />}
        title={<span className="mono">{id}</span>}
        meta={
          <>
            <code className="mono">{job ? job.schedule : `/webhook/${id}`}</code>
            {job && !enabled ? <Badge tone="neutral">{label}</Badge> : null}
            {time ? <span className="mono text-muted tabular-nums">{triggersProfileLastRun(time, locale)}</span> : null}
            {error ? <span className="tg-row-err truncate" title={error}>{error}</span> : null}
          </>
        }
        description={item.description || undefined}
        trailing={job ? (
          <Button size="xs" variant="secondary" icon="zap" disabled={disabled || actions.pending} pending={actions.pendingKey === `trigger:${id}`} onClick={() => triggerNow(id)}>
            {t(TRIGGERS_COPY.profileTriggerShort)}
          </Button>
        ) : undefined}
        status={alerting ? <StatusLight tone={triggerHealthTone(alerting)} label={triggerRunStatusLabel(alerting, locale)} />
          : job?.lastError ? <StatusLight tone="failed" label={t(TRIGGERS_COPY.statusError)} />
            : <StatusLight tone={enabled ? 'done' : 'pending'} label={label} />}
        onSelect={() => ctx.openScreen(triggerManagerScreenTarget({ kind, id }))}
      />
    )
  }
  const openBtn = (
    <Button variant="secondary" size="xs" icon="external-link" onClick={openManager}>
      {t(TRIGGERS_COPY.profileOpenManager)}
    </Button>
  )

  return (
    <Card variant="subtle" data-profile-triggers-section={profileId} title={t(TRIGGERS_COPY.profileSection)} actions={hasItems ? openBtn : undefined}>
      {actions.error !== undefined ? <Callout tone="err"><span className="callout-text" role="alert">{actions.error}</span></Callout> :
        notice !== undefined ? <Callout><span role="status">{notice}</span></Callout> : null}

      {loading ? (
        <LoadingState label={t(TRIGGERS_COPY.settingsLoading)} />
      ) : !hasItems ? (
        <Stack direction="horizontal" align="center" justify="between" gap="sm" wrap>
          <HelperText>{t(TRIGGERS_COPY.profileEmpty)}</HelperText>
          {openBtn}
        </Stack>
      ) : (
        <List density="compact" label={t(TRIGGERS_COPY.profileSection)}>
          {profileJobs.map((job) => renderRow({ kind: 'cron', item: job }))}
          {profileHooks.map((hook) => renderRow({ kind: 'webhook', item: hook }))}
        </List>
      )}
    </Card>
  )
}

/** Profile detail dialog slot listing cron jobs and webhooks bound to the active profile. */
export function ProfileTriggersSection(props: ProfileDetailSlotProps): ReactNode {
  const effectiveId = props.isNew ? '' : props.profileId.trim()
  return effectiveId === '' ? null : <ProfileTriggersSectionBody key={effectiveId} profileId={effectiveId} disabled={props.disabled} />
}
