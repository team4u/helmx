import { useState, type ReactNode } from 'react'
import { Button, HelmxIcon, IconButton } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useStoreActions } from '../lib/store-context.js'
import type { GlobalNotice } from './global-notice-model.js'
import { markSeenVersion, readSeenVersion } from './hub-changelog-seen.js'
import type { HubUpdateStatusSnapshot } from './hub-update-status.js'
import { useConnectionNotice } from './use-connection-notice.js'
import { useHubUpdateNotice, type HubUpdateNoticeOptions } from './use-hub-update-notice.js'
import { useVersionBanner } from './version-banner-bus.js'
import { versionDeferHint } from './version-watch-model.js'

function useUpgradedNotice(status: HubUpdateStatusSnapshot | null): GlobalNotice | null {
  const { t } = useWebLocale()
  const { setActiveModal } = useStoreActions()
  const [dismissedVersion, setDismissedVersion] = useState(readSeenVersion)

  if (status?.upgradedFrom == null || status.currentVersion === null) return null
  const { currentVersion, upgradedFrom } = status
  if (dismissedVersion === currentVersion || readSeenVersion() === currentVersion) return null

  const dismiss = () => {
    markSeenVersion(currentVersion)
    setDismissedVersion(currentVersion)
  }
  return {
    kind: 'hub-upgraded', icon: 'check-circle', tone: 'ok',
    message: t('shell.hubChangelog.upgraded', { from: upgradedFrom, version: currentVersion }),
    dismiss: { label: t('shell.hubChangelog.dismiss'), run: dismiss },
    action: status.changelogAvailable === true ? {
      label: t('shell.hubChangelog.viewChanges'),
      run: () => { setActiveModal({ kind: 'hub-changelog', from: upgradedFrom }); dismiss() },
    } : undefined,
  }
}

interface GlobalNoticesProps extends HubUpdateNoticeOptions { connectionDelayMs?: number }

export function GlobalNotices({ connectionDelayMs, ...hubOptions }: GlobalNoticesProps): ReactNode {
  const { t } = useWebLocale()
  const connection = useConnectionNotice(connectionDelayMs)
  const version = useVersionBanner()
  const hub = useHubUpdateNotice(version, hubOptions)
  const upgraded = useUpgradedNotice(hub.status)
  const frontend: GlobalNotice | null = version.updateAvailable ? {
    kind: 'version', icon: 'refresh-cw',
    message: version.deferReason === null ? t('shell.version.banner') : t('shell.version.bannerWithHint', { hint: versionDeferHint(version.deferReason, t) }),
    action: { label: t('shell.version.refreshNow'), run: version.reloadNow },
  } : null
  const notice = connection ?? hub.attention ?? frontend ?? upgraded ?? hub.available
  if (notice === null) return null

  return (
    <div className="global-notice" data-notice={notice.kind} data-tone={notice.tone}>
      <HelmxIcon name={notice.icon} size={14} className={notice.busy ? 'spin-slow' : undefined} />
      <div className="global-notice-message" role="status">
        {notice.message}
        {notice.detail && <span className="global-notice-detail">{notice.detail}</span>}
      </div>
      {(notice.action || notice.dismiss) && (
        <div key={notice.kind} className="global-notice-actions">
          {notice.action && <Button size="sm" pending={notice.action.pending} onClick={notice.action.run}>{notice.action.label}</Button>}
          {notice.dismiss && <IconButton size="sm" icon="x" label={notice.dismiss.label} onClick={notice.dismiss.run} />}
        </div>
      )}
    </div>
  )
}
