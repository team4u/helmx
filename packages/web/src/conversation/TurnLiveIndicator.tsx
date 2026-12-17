import { HelmxIcon } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { formatStopwatchMs } from '../lib/format.js'

export function TurnLiveIndicator({ status, elapsedMs }: {
  status: 'generating' | 'awaitingApproval'
  elapsedMs?: number | undefined
}) {
  const { t } = useWebLocale()
  const awaitingApproval = status === 'awaitingApproval'
  const label = t(`status.${status}`)
  return (
    <span className={`msg-origin-tag msg-live-indicator${awaitingApproval ? ' msg-live-indicator-warn' : ''}`} data-msg-menu-surface="true">
      {awaitingApproval ? <HelmxIcon name="clock" size={11} aria-hidden="true" /> : <span className="msg-live-dots" aria-hidden="true"><span /><span /><span /></span>}
      <span className="msg-live-meta">
        <span className="msg-live-label truncate" role="status" title={label}>{label}</span>
        {elapsedMs !== undefined ? (
          <>
            <span className="msg-live-sep" aria-hidden="true">{' · '}</span>
            <span className="msg-live-elapsed mono tabular-nums">{formatStopwatchMs(elapsedMs)}</span>
          </>
        ) : null}
      </span>
    </span>
  )
}
