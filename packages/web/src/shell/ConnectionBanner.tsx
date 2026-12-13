/**
 * Live SSE connection interruption & genuine recovery banner.
 *
 * - Debounces transient disconnects / initial handshake via `connectionBannerDelayMs`
 *   so brief network blips never flash UI noise;
 * - Surfaces honest offline vs auto-reconnecting status (including real retry attempt
 *   count and non-intrusive "Reconnect now" action without stealing focus);
 * - When the stream genuinely recovers (`resumed` replay settled or `snapshot` re-synced)
 *   after the banner was shown, displays a brief recovery confirmation before hiding.
 */
import { useEffect, useRef, useState } from 'react'
import { Button, HelmxIcon, IconButton } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useAuthConnection, useStoreActions } from '../lib/store-context.js'

export const DEFAULT_CONNECTION_BANNER_DELAY_MS = 1500
export const DEFAULT_RECOVERED_BANNER_DURATION_MS = 1200

export interface ConnectionBannerProps {
  connectionBannerDelayMs?: number
  recoveredBannerDurationMs?: number
}

export function ConnectionBanner({
  connectionBannerDelayMs = DEFAULT_CONNECTION_BANNER_DELAY_MS,
  recoveredBannerDurationMs = DEFAULT_RECOVERED_BANNER_DURATION_MS,
}: ConnectionBannerProps) {
  const {
    authenticated,
    sseConnected,
    connectionError,
    sseReconnectAttempt = 0,
    sseLastRecoveryMode = null,
  } = useAuthConnection()
  const { reconnectLive } = useStoreActions()
  const { t } = useWebLocale()

  const [online, setOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean' ? navigator.onLine : true,
  )
  const [showDisconnected, setShowDisconnected] = useState(false)
  const [showRecovered, setShowRecovered] = useState(false)
  const wasBannerVisibleRef = useRef(false)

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
      wasBannerVisibleRef.current = false
      setShowDisconnected(false)
      setShowRecovered(false)
      return
    }
    if (!sseConnected) {
      setShowRecovered(false)
      const timer = setTimeout(() => {
        wasBannerVisibleRef.current = true
        setShowDisconnected(true)
      }, connectionBannerDelayMs)
      return () => clearTimeout(timer)
    }
    setShowDisconnected(false)
    if (!wasBannerVisibleRef.current) return
    wasBannerVisibleRef.current = false
    setShowRecovered(true)
    const timer = setTimeout(() => {
      setShowRecovered(false)
    }, recoveredBannerDurationMs)
    return () => clearTimeout(timer)
  }, [authenticated, sseConnected, connectionBannerDelayMs, recoveredBannerDurationMs])

  if (!authenticated) return null

  if (showRecovered && sseConnected) {
    return (
      <div className="connection-banner" data-state="recovered" role="status">
        <HelmxIcon name="check-circle" size={14} className="connection-banner-icon" />
        <span className="connection-banner-text">
          {sseLastRecoveryMode === 'resumed'
            ? t('shell.connection.restoredResumed')
            : t('shell.connection.restoredSnapshot')}
        </span>
        <IconButton
          variant="ghost"
          size="xs"
          icon="x"
          className="connection-banner-dismiss"
          aria-label={t('common.close')}
          onClick={() => setShowRecovered(false)}
        />
      </div>
    )
  }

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
