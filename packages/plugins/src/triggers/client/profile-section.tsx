/**
 * builtin:triggers Profile Detail section slot (`PROFILE_DETAIL_SECTION_SLOT`).
 * Fast Refresh compliant: exports only React components and TypeScript types.
 */
import './styles.css'
import { useState, type ReactNode } from 'react'
import type { ProfileDetailSlotProps } from '@helmx/protocol/browser'
import { Button, Callout, Card, HelperText, List, LoadingState, Stack } from '@helmx/ui'
import { PluginQueryState, usePluginTranslator } from '@helmx/plugin-client'
import { useTriggerData } from './useTriggerData.ts'
import { TriggerRoster } from './list.tsx'
import { triggerManagerScreenTarget } from './models.ts'
import { TRIGGERS_COPY, triggersCronTriggeredNotice } from './copy.ts'

function ProfileTriggersSectionBody({ profileId, disabled }: { profileId: string; disabled: boolean }): ReactNode {
  const { ctx, locale, actions, jobs, hooks, crons, webhooks, summaries, summaryQuery, trigger } = useTriggerData(profileId)
  const t = usePluginTranslator()
  const [notice, setNotice] = useState<string | undefined>(undefined)
  const loading = [crons, webhooks].some(doc => doc.data === undefined && doc.status !== 'error')
  const failed = crons.status === 'error' || webhooks.status === 'error'
  const hasItems = jobs.length > 0 || hooks.length > 0

  const openManager = (): void => ctx.openScreen(triggerManagerScreenTarget())
  const triggerNow = (jobId: string): void => {
    setNotice(undefined)
    trigger(jobId, () => setNotice(triggersCronTriggeredNotice(jobId, locale)))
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

      {crons.status === 'error' && <PluginQueryState query={crons} />}
      {webhooks.status === 'error' && <PluginQueryState query={webhooks} />}
      {loading ? <LoadingState label={t(TRIGGERS_COPY.settingsLoading)} /> : null}
      {hasItems ? (
        <>
          <PluginQueryState query={summaryQuery} />
          <List density="compact" label={t(TRIGGERS_COPY.profileSection)}>
            <TriggerRoster kind="profile" jobs={jobs} hooks={hooks} summaries={summaries} summariesReady={summaryQuery.data !== undefined}
              busy={disabled || actions.pending} pendingKey={actions.pendingKey} onTrigger={triggerNow}
              onOpen={target => ctx.openScreen(triggerManagerScreenTarget(target))} />
          </List>
        </>
      ) : !loading && !failed ? (
        <Stack direction="horizontal" align="center" justify="between" gap="sm" wrap>
          <HelperText>{t(TRIGGERS_COPY.profileEmpty)}</HelperText>
          {openBtn}
        </Stack>
      ) : null}
    </Card>
  )
}

/** Profile detail dialog slot listing cron jobs and webhooks bound to the active profile. */
export function ProfileTriggersSection(props: ProfileDetailSlotProps): ReactNode {
  const effectiveId = props.isNew ? '' : props.profileId.trim()
  return effectiveId === '' ? null : <ProfileTriggersSectionBody key={effectiveId} profileId={effectiveId} disabled={props.disabled} />
}
