/**
 * builtin:triggers Profile Detail section slot (`PROFILE_DETAIL_SECTION_SLOT`).
 *
 * Lightweight dedicated entrypoint decoupled from the fullscreen manager screen.
 * Fast Refresh compliant: exports only React components and TypeScript types.
 */
import './styles.css'
import { useMemo, type ReactNode } from 'react'
import type { ProfileDetailSlotProps } from '@helmx/protocol/browser'
import {
  Badge,
  Button,
  Callout,
  Card,
  HelperText,
  HelmxIcon,
  List,
  ListRow,
  LoadingState,
  Stack,
  StatusLight,
  formatTime,
  type StatusLightTone,
} from '@helmx/ui'
import {
  useConversations,
  usePluginAction,
  usePluginContext,
  usePluginDoc,
  usePluginLocale,
  usePluginTranslator,
} from '@helmx/plugin-client'
import {
  asAlertingRunStatus,
  parseCronJobs,
  parseWebhooks,
  selectProfileCronJobs,
  selectProfileWebhooks,
  selectTriggerRuns,
  summarizeTriggerRunHealth,
  triggerManagerScreenTarget,
  triggerRunStatusLabel,
  type AlertingRunStatus,
} from './models.ts'
import {
  TRIGGERS_DISABLED,
  TRIGGERS_ENABLED,
  TRIGGERS_PROFILE_EMPTY,
  TRIGGERS_PROFILE_OPEN_MANAGER,
  TRIGGERS_PROFILE_SECTION,
  TRIGGERS_PROFILE_TRIGGER_SHORT,
  TRIGGERS_SECRET_MISSING,
  TRIGGERS_SETTINGS_LOADING,
  TRIGGERS_STATUS_ERROR,
  triggersActionFailed,
  triggersCronTriggeredNotice,
  triggersProfileLastRun,
} from './copy.ts'

const triggerHealthTone = (status: AlertingRunStatus): StatusLightTone => (status === 'error' ? 'failed' : status)

function ProfileTriggersSectionBody({
  profileId,
  disabled,
}: {
  profileId: string
  disabled: boolean
}): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const crons = usePluginDoc<{ jobs?: unknown }>('crons')
  const webhooks = usePluginDoc<{ webhooks?: unknown }>('webhooks')
  const conversations = useConversations()
  const actions = usePluginAction({
    formatError: (err, actionId) =>
      triggersActionFailed(actionId, err instanceof Error ? err.message : String(err), locale),
  })

  const loading = crons === undefined || webhooks === undefined
  const profileJobs = useMemo(
    () => selectProfileCronJobs(parseCronJobs(crons), profileId),
    [crons, profileId],
  )
  const profileHooks = useMemo(
    () => selectProfileWebhooks(parseWebhooks(webhooks), profileId),
    [webhooks, profileId],
  )
  const hasItems = profileJobs.length > 0 || profileHooks.length > 0

  const openManager = (): void => ctx.openScreen(triggerManagerScreenTarget())
  const triggerNow = (jobId: string): void => {
    void actions.run('cron_trigger', { id: jobId }, {
      key: `trigger:${jobId}`,
      onSuccess: () => ctx.notify(triggersCronTriggeredNotice(jobId, locale)),
    })
  }

  return (
    <Card
      variant="subtle"
      data-profile-triggers-section={profileId}
      title={t(TRIGGERS_PROFILE_SECTION)}
      actions={
        hasItems ? (
          <Button variant="secondary" size="xs" icon="external-link" onClick={openManager}>
            {t(TRIGGERS_PROFILE_OPEN_MANAGER)}
          </Button>
        ) : undefined
      }
    >
      {actions.error !== undefined ? (
        <Callout tone="err">
          <span className="callout-text">{actions.error}</span>
        </Callout>
      ) : null}

      {loading ? (
        <LoadingState label={t(TRIGGERS_SETTINGS_LOADING)} />
      ) : !hasItems ? (
        <Stack direction="horizontal" align="center" justify="between" gap="sm" wrap>
          <HelperText>{t(TRIGGERS_PROFILE_EMPTY)}</HelperText>
          <Button variant="secondary" size="xs" icon="external-link" onClick={openManager}>
            {t(TRIGGERS_PROFILE_OPEN_MANAGER)}
          </Button>
        </Stack>
      ) : (
        <List density="compact" label={t(TRIGGERS_PROFILE_SECTION)}>
          {profileJobs.map((job) => {
            const runs = selectTriggerRuns(conversations, 'cron', job.id)
            const alerting = asAlertingRunStatus(summarizeTriggerRunHealth(runs).status)
            const lastRunTime = formatTime(job.lastRunAt)
            return (
              <ListRow
                key={`cron:${job.id}`}
                data-profile-trigger-kind="cron"
                data-profile-trigger-id={job.id}
                tone={job.lastError || alerting === 'error' ? 'danger' : alerting === 'blocked' || !job.enabled ? 'warn' : 'default'}
                leading={<HelmxIcon name="clock" size={13} className="text-muted" />}
                title={<span className="mono">{job.id}</span>}
                meta={
                  <>
                    <code className="mono">{job.schedule}</code>
                    {!job.enabled ? <Badge tone="neutral">{t(TRIGGERS_DISABLED)}</Badge> : null}
                    {lastRunTime ? (
                      <span className="mono text-muted tabular-nums">
                        {triggersProfileLastRun(lastRunTime, locale)}
                      </span>
                    ) : null}
                    {job.lastError ? (
                      <span className="tg-row-err truncate" title={job.lastError}>
                        {job.lastError}
                      </span>
                    ) : null}
                  </>
                }
                description={job.description || undefined}
                trailing={
                  <Button
                    size="xs"
                    variant="secondary"
                    icon="zap"
                    disabled={disabled || actions.pending}
                    pending={actions.pendingKey === `trigger:${job.id}`}
                    onClick={() => triggerNow(job.id)}
                  >
                    {t(TRIGGERS_PROFILE_TRIGGER_SHORT)}
                  </Button>
                }
                status={
                  alerting ? (
                    <StatusLight tone={triggerHealthTone(alerting)} label={triggerRunStatusLabel(alerting, locale)} />
                  ) : job.lastError ? (
                    <StatusLight tone="failed" label={t(TRIGGERS_STATUS_ERROR)} />
                  ) : (
                    <StatusLight tone={job.enabled ? 'done' : 'pending'} label={t(job.enabled ? TRIGGERS_ENABLED : TRIGGERS_DISABLED)} />
                  )
                }
                onSelect={() => ctx.openScreen(triggerManagerScreenTarget({ kind: 'cron', id: job.id }))}
              />
            )
          })}

          {profileHooks.map((hook) => {
            const runs = selectTriggerRuns(conversations, 'webhook', hook.id)
            const alerting = asAlertingRunStatus(summarizeTriggerRunHealth(runs).status)
            const latestRun = runs[0]
            const lastRunTime = formatTime(latestRun?.createdAt)
            return (
              <ListRow
                key={`webhook:${hook.id}`}
                data-profile-trigger-kind="webhook"
                data-profile-trigger-id={hook.id}
                tone={alerting === 'error' ? 'danger' : alerting === 'blocked' ? 'warn' : 'default'}
                leading={<HelmxIcon name="webhook" size={13} className="text-muted" />}
                title={<span className="mono">{hook.id}</span>}
                meta={
                  <>
                    <code className="mono">/webhook/{hook.id}</code>
                    {lastRunTime ? (
                      <span className="mono text-muted tabular-nums">
                        {triggersProfileLastRun(lastRunTime, locale)}
                      </span>
                    ) : null}
                    {latestRun?.status === 'error' && latestRun.lastError ? (
                      <span className="tg-row-err truncate" title={latestRun.lastError}>
                        {latestRun.lastError}
                      </span>
                    ) : null}
                  </>
                }
                description={hook.description || undefined}
                status={
                  alerting ? (
                    <StatusLight tone={triggerHealthTone(alerting)} label={triggerRunStatusLabel(alerting, locale)} />
                  ) : (
                    <StatusLight
                      tone={hook.hasSecret ? 'done' : 'pending'}
                      label={t(hook.hasSecret ? TRIGGERS_ENABLED : TRIGGERS_SECRET_MISSING)}
                    />
                  )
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

/** Profile detail drawer slot listing cron jobs and webhooks bound to the active profile. */
export function ProfileTriggersSection(props: ProfileDetailSlotProps): ReactNode {
  const effectiveId = props.isNew ? '' : props.profileId.trim()
  if (effectiveId === '') return null
  return <ProfileTriggersSectionBody profileId={effectiveId} disabled={props.disabled} />
}
