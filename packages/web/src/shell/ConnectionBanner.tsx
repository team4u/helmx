import { useEffect, useState } from 'react'
import { Button, HelmxIcon } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useAuthConnection, useStoreActions } from '../lib/store-context.js'

export const DEFAULT_CONNECTION_BANNER_DELAY_MS = 1500

export interface ConnectionBannerProps {
  connectionBannerDelayMs?: number
}

export function ConnectionBanner({ connectionBannerDelayMs = DEFAULT_CONNECTION_BANNER_DELAY_MS }: ConnectionBannerProps) {
  const { authenticated, sseConnected, connectionError, sseReconnectAttempt } = useAuthConnection()
  const { reconnectLive } = useStoreActions()
  const { t } = useWebLocale()
  const [online, setOnline] = useState(() => (typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean' ? navigator.onLine : true))
  const [showDisconnected, setShowDisconnected] = useState(false)

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onOnline = () => setOnline(true)
    const onOffline = () => setOnline(false)
    window.addEventListener('online', onOnline)
    window.addEventListener('offline', onOffline)
    return () => {
      window.removeEventListener('online', onOnline)
      window.removeEventListener('offline', onOffline)
    }
  }, [])

  useEffect(() => {
    if (!authenticated || sseConnected) {
      setShowDisconnected(false)
      return
    }
    const timer = setTimeout(() => setShowDisconnected(true), connectionBannerDelayMs)
    return () => clearTimeout(timer)
  }, [authenticated, sseConnected, connectionBannerDelayMs])

  if (!authenticated || !showDisconnected || sseConnected) return null

  return (
    <div className="connection-banner" data-state={!online ? 'offline' : 'reconnecting'} role="status">
      <HelmxIcon name={!online ? 'wifi-off' : 'alert-triangle'} size={14} className="connection-banner-icon" />
      <span className="connection-banner-text">{!online ? t('shell.connection.offline') : (connectionError ?? t('shell.connection.syncing'))}</span>
      <span className="connection-banner-hint">
        {!online
          ? t('shell.connection.offlineHint')
          : sseReconnectAttempt > 1
            ? t('shell.connection.reconnectingAttempt', { attempt: sseReconnectAttempt })
            : t('shell.connection.autoSyncHint')}
      </span>
      {reconnectLive !== undefined && (
        <span className="connection-banner-actions">
          <Button variant="secondary" size="xs" icon="refresh-cw" className="connection-banner-action-btn" onClick={() => reconnectLive()}>
            {t('shell.connection.reconnectNow')}
          </Button>
        </span>
      )}
    </div>
  )
}
