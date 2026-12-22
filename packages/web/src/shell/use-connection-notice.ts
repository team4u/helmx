import { useEffect, useState } from 'react'
import type { GlobalNotice } from './global-notice-model.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useAuthConnection, useStoreActions } from '../lib/store-context.js'

const DEFAULT_CONNECTION_NOTICE_DELAY_MS = 1500

export function useConnectionNotice(delayMs = DEFAULT_CONNECTION_NOTICE_DELAY_MS): GlobalNotice | null {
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
    const timer = setTimeout(() => setShowDisconnected(true), delayMs)
    return () => clearTimeout(timer)
  }, [authenticated, sseConnected, delayMs])

  if (!authenticated || !showDisconnected || sseConnected) return null

  return {
    kind: !online ? 'offline' : 'reconnecting',
    tone: !online ? 'err' : 'warn',
    icon: !online ? 'wifi-off' : 'alert-triangle',
    message: !online ? t('shell.connection.offline') : (connectionError ?? t('shell.connection.syncing')),
    detail: !online
      ? t('shell.connection.offlineHint')
      : sseReconnectAttempt > 1
        ? t('shell.connection.reconnectingAttempt', { attempt: sseReconnectAttempt })
        : t('shell.connection.autoSyncHint'),
    action: reconnectLive === undefined ? undefined : { label: t('shell.connection.reconnectNow'), run: reconnectLive },
  }
}
