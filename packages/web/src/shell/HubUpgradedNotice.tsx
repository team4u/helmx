import { useState, type ReactNode } from 'react'
import { Button, Card, HelmxIcon, Stack } from '@helmx/ui'
import { useStoreActions } from '../lib/store-context.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { markSeenVersion, readSeenVersion } from './hub-changelog-seen.js'
import { DEFAULT_HUB_STATUS_POLL_MS, useHubUpdateStatusPoll } from './hub-update-status.js'

export function HubUpgradedNotice({ pollMs = DEFAULT_HUB_STATUS_POLL_MS }: { pollMs?: number }): ReactNode | null {
  const { t } = useWebLocale()
  const { setActiveModal } = useStoreActions()
  const [status] = useHubUpdateStatusPoll(pollMs)
  const [dismissedVersion, setDismissedVersion] = useState<string | null>(() => readSeenVersion())

  if (status === null || status.upgradedFrom == null || status.currentVersion === null) return null
  if (dismissedVersion === status.currentVersion || readSeenVersion() === status.currentVersion) return null

  const { currentVersion, upgradedFrom } = status
  const dismiss = () => {
    markSeenVersion(currentVersion)
    setDismissedVersion(currentVersion)
  }

  return (
    <Card variant="subtle" className="hub-update-card hub-upgraded-notice" role="status">
      <Stack direction="horizontal" gap="sm" align="center" wrap>
        <HelmxIcon name="check-circle" size={14} />
        <span className="hub-update-card-text">
          {t('shell.hubChangelog.upgraded', { from: upgradedFrom, version: currentVersion })}
        </span>
        {status.changelogAvailable === true && (
          <Button
            size="sm"
            className="hub-update-card-action"
            onClick={() => {
              setActiveModal({ kind: 'hub-changelog', from: upgradedFrom })
              dismiss()
            }}
          >
            {t('shell.hubChangelog.viewChanges')}
          </Button>
        )}
        <Button variant="ghost" size="sm" className="hub-update-card-action hub-update-card-dismiss" onClick={dismiss}>
          {t('shell.hubChangelog.dismiss')}
        </Button>
      </Stack>
    </Card>
  )
}
