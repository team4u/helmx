/**
 * builtin:triggers Profile Detail section slot (`PROFILE_DETAIL_SECTION_SLOT`).
 * Fast Refresh compliant: exports only React components and TypeScript types.
 */
import './styles.css'
import { useMemo, useState, type ReactNode } from 'react'
import type { ProfileDetailSlotProps } from '@helmx/protocol/browser'
import { Button, Callout, Card, HelperText, List, LoadingState, Stack } from '@helmx/ui'
import { usePluginTranslator } from '@helmx/plugin-client'
import { useTriggerData } from './useTriggerData.ts'
import { TriggerRoster } from './list.tsx'
import { selectByProfile, triggerManagerScreenTarget } from './models.ts'
import { TRIGGERS_COPY, triggersCronTriggeredNotice } from './copy.ts'

function ProfileTriggersSectionBody({ profileId, disabled }: { profileId: string; disabled: boolean }): ReactNode {
  const { ctx, locale, actions, jobs, hooks, runs, trigger, cronsLoading, webhooksLoading } = useTriggerData()
  const t = usePluginTranslator()
  const [notice, setNotice] = useState<string | undefined>(undefined)
  const loading = cronsLoading || webhooksLoading
  const profileJobs = useMemo(() => selectByProfile(jobs, profileId), [jobs, profileId])
  const profileHooks = useMemo(() => selectByProfile(hooks, profileId), [hooks, profileId])
  const hasItems = profileJobs.length > 0 || profileHooks.length > 0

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

      {loading ? (
        <LoadingState label={t(TRIGGERS_COPY.settingsLoading)} />
      ) : !hasItems ? (
        <Stack direction="horizontal" align="center" justify="between" gap="sm" wrap>
          <HelperText>{t(TRIGGERS_COPY.profileEmpty)}</HelperText>
          {openBtn}
        </Stack>
      ) : (
        <List density="compact" label={t(TRIGGERS_COPY.profileSection)}>
          <TriggerRoster kind="profile" jobs={profileJobs} hooks={profileHooks} runs={runs}
            busy={disabled || actions.pending} pendingKey={actions.pendingKey} onTrigger={triggerNow}
            onOpen={target => ctx.openScreen(triggerManagerScreenTarget(target))} />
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
