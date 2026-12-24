/**
 * builtin:triggers Profile Detail section slot (`PROFILE_DETAIL_SECTION_SLOT`).
 * Fast Refresh compliant: exports only React components and TypeScript types.
 */
import './styles.css'
import { useMemo, useState, type ReactNode } from 'react'
import type { ProfileDetailSlotProps } from '@helmx/protocol/browser'
import { Badge, Button, Callout, Card, HelperText, HelmxIcon, List, ListRow, LoadingState, Stack, StatusLight, formatTime } from '@helmx/ui'
import { useConversations, usePluginAction, usePluginContext, usePluginDoc, usePluginLocale, usePluginTranslator } from '@helmx/plugin-client'
import {
  alertingRunStatus, indexTriggerRuns, parseCronJobs, parseWebhooks, selectProfileCronJobs, selectProfileWebhooks,
  triggerHealthTone, triggerManagerScreenTarget, triggerRunStatusLabel,
} from './models.ts'
import { TRIGGERS_COPY, triggersActionFailed, triggersCronTriggeredNotice, triggersProfileLastRun } from './copy.ts'

function ProfileTriggersSectionBody({ profileId, disabled }: { profileId: string; disabled: boolean }): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const crons = usePluginDoc<{ jobs?: unknown }>('crons')
  const webhooks = usePluginDoc<{ webhooks?: unknown }>('webhooks')
  const conversations = useConversations()
  const runsByTrigger = useMemo(() => indexTriggerRuns(conversations), [conversations])
  const [notice, setNotice] = useState<string | undefined>(undefined)
  const actions = usePluginAction({
    formatError: (err, actionId) => triggersActionFailed(actionId, err instanceof Error ? err.message : String(err), locale),
  })

  const loading = crons === undefined || webhooks === undefined
  const profileJobs = useMemo(() => selectProfileCronJobs(parseCronJobs(crons), profileId), [crons, profileId])
  const profileHooks = useMemo(() => selectProfileWebhooks(parseWebhooks(webhooks), profileId), [webhooks, profileId])
  const hasItems = profileJobs.length > 0 || profileHooks.length > 0

  const openManager = (): void => ctx.openScreen(triggerManagerScreenTarget())
  const triggerNow = (jobId: string): void => {
    setNotice(undefined)
    void actions.run('cron_trigger', { id: jobId }, {
      key: `trigger:${jobId}`,
      onSuccess: () => setNotice(triggersCronTriggeredNotice(jobId, locale)),
    })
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
          {profileJobs.map((job) => {
            const alerting = alertingRunStatus(runsByTrigger.get(`cron:${job.id}`) ?? [])
            const lastRunTime = formatTime(job.lastRunAt)
            return (
              <ListRow
                key={`cron:${job.id}`} data-profile-trigger-kind="cron" data-profile-trigger-id={job.id}
                tone={job.lastError || alerting === 'error' ? 'danger' : alerting === 'blocked' || !job.enabled ? 'warn' : 'default'}
                leading={<HelmxIcon name="clock" size={13} className="text-muted" />}
                title={<span className="mono">{job.id}</span>}
                meta={
                  <>
                    <code className="mono">{job.schedule}</code>
                    {!job.enabled ? <Badge tone="neutral">{t(TRIGGERS_COPY.disabled)}</Badge> : null}
                    {lastRunTime ? <span className="mono text-muted tabular-nums">{triggersProfileLastRun(lastRunTime, locale)}</span> : null}
                    {job.lastError ? <span className="tg-row-err truncate" title={job.lastError}>{job.lastError}</span> : null}
                  </>
                }
                description={job.description || undefined}
                trailing={
                  <Button size="xs" variant="secondary" icon="zap" disabled={disabled || actions.pending} pending={actions.pendingKey === `trigger:${job.id}`} onClick={() => triggerNow(job.id)}>
                    {t(TRIGGERS_COPY.profileTriggerShort)}
                  </Button>
                }
                status={
                  alerting ? <StatusLight tone={triggerHealthTone(alerting)} label={triggerRunStatusLabel(alerting, locale)} />
                    : job.lastError ? <StatusLight tone="failed" label={t(TRIGGERS_COPY.statusError)} />
                      : <StatusLight tone={job.enabled ? 'done' : 'pending'} label={t(job.enabled ? TRIGGERS_COPY.enabled : TRIGGERS_COPY.disabled)} />
                }
                onSelect={() => ctx.openScreen(triggerManagerScreenTarget({ kind: 'cron', id: job.id }))}
              />
            )
          })}

          {profileHooks.map((hook) => {
            const runs = runsByTrigger.get(`webhook:${hook.id}`) ?? []
            const alerting = alertingRunStatus(runs)
            const latestRun = runs[0]
            const lastRunTime = formatTime(latestRun?.createdAt)
            return (
              <ListRow
                key={`webhook:${hook.id}`} data-profile-trigger-kind="webhook" data-profile-trigger-id={hook.id}
                tone={alerting === 'error' ? 'danger' : alerting === 'blocked' ? 'warn' : 'default'}
                leading={<HelmxIcon name="webhook" size={13} className="text-muted" />}
                title={<span className="mono">{hook.id}</span>}
                meta={
                  <>
                    <code className="mono">/webhook/{hook.id}</code>
                    {lastRunTime ? <span className="mono text-muted tabular-nums">{triggersProfileLastRun(lastRunTime, locale)}</span> : null}
                    {latestRun?.status === 'error' && latestRun.lastError ? (
                      <span className="tg-row-err truncate" title={latestRun.lastError}>{latestRun.lastError}</span>
                    ) : null}
                  </>
                }
                description={hook.description || undefined}
                status={
                  alerting ? <StatusLight tone={triggerHealthTone(alerting)} label={triggerRunStatusLabel(alerting, locale)} />
                    : <StatusLight tone={hook.hasSecret ? 'done' : 'pending'} label={t(hook.hasSecret ? TRIGGERS_COPY.enabled : TRIGGERS_COPY.secretMissing)} />
                }
                onSelect={() => ctx.openScreen(triggerManagerScreenTarget({ kind: 'webhook', id: hook.id }))}
              />
            )
          })}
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
