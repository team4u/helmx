/**
 * Live SSE connection interruption banner.
 *
 * - Debounces transient disconnects / initial handshake via `connectionBannerDelayMs`
 *   so brief network blips never flash UI noise;
 * - Surfaces honest offline vs auto-reconnecting status (including real retry attempt
 *   count and non-intrusive "Reconnect now" action without stealing focus);
 * - Once the stream recovers the banner simply disappears: the banner leaving is the
 *   recovery confirmation, so no separate "restored" notice is shown.
 */
import { useEffect, useState } from 'react'
import { Button, HelmxIcon } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useAuthConnection, useStoreActions } from '../lib/store-context.js'

export const DEFAULT_CONNECTION_BANNER_DELAY_MS = 1500

export interface ConnectionBannerProps {
  connectionBannerDelayMs?: number
}

export function ConnectionBanner({
  connectionBannerDelayMs = DEFAULT_CONNECTION_BANNER_DELAY_MS,
}: ConnectionBannerProps) {
  const { authenticated, sseConnected, connectionError, sseReconnectAttempt } = useAuthConnection()
  const { reconnectLive } = useStoreActions()
  const { t } = useWebLocale()

  const [online, setOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean' ? navigator.onLine : true,
  )
  const [showDisconnected, setShowDisconnected] = useState(false)

  useEffect(() => {
    if (typeof window === 'undefined') return
    const handleOnline = () => setOnline(true)
    const handleOffline = () => setOnline(false)
    window.addEventListener('online', handleOnline)
    window.addEventListener('offline', handleOffline)
    return () => {
      window.removeEventListener('online', handleOnline)
      window.removeEventListener('offline', handleOffline)
    }
  }, [])

  useEffect(() => {
    if (!authenticated) {
      setShowDisconnected(false)
      return
    }
    if (!sseConnected) {
      const timer = setTimeout(() => {
        setShowDisconnected(true)
      }, connectionBannerDelayMs)
      return () => clearTimeout(timer)
    }
    setShowDisconnected(false)
  }, [authenticated, sseConnected, connectionBannerDelayMs])

  if (!authenticated) return null
  if (!showDisconnected || sseConnected) return null

  const bannerState = !online ? 'offline' : 'reconnecting'
  const primaryText = !online
    ? t('shell.connection.offline')
    : (connectionError ?? t('shell.connection.syncing'))
  const hintText = !online
    ? t('shell.connection.offlineHint')
    : sseReconnectAttempt > 1
      ? t('shell.connection.reconnectingAttempt', { attempt: sseReconnectAttempt })
      : t('shell.connection.autoSyncHint')

  return (
    <div className="connection-banner" data-state={bannerState} role="status">
      <HelmxIcon
        name={!online ? 'wifi-off' : 'alert-triangle'}
        size={14}
        className="connection-banner-icon"
      />
      <span className="connection-banner-text">{primaryText}</span>
      <span className="connection-banner-hint">{hintText}</span>
      {reconnectLive !== undefined ? (
        <span className="connection-banner-actions">
          <Button
            variant="secondary"
            size="xs"
            icon="refresh-cw"
            className="connection-banner-action-btn"
            onClick={() => reconnectLive()}
          >
            {t('shell.connection.reconnectNow')}
          </Button>
        </span>
      ) : null}
    </div>
  )
}
