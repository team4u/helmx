/**
 * Non-content states of the conversation pane: detail load failure (retry affordance,
 * honest connection/not-found hints, and overview escape path) and first detail read pending.
 */
import { useEffect, useRef, useState } from 'react'
import { Button, Callout, LoadingState } from '@helmx/ui'
import { useWebLocale } from '../../i18n/use-web-locale.js'
import { useHelmxExternalStore } from '../../lib/store-context.js'

interface PaneStateProps {
  conversationId: number
}

export interface ConversationPaneErrorProps extends PaneStateProps {
  detailError: string
  onRetry: () => Promise<unknown> | void
}

export function ConversationPaneError({ conversationId, detailError, onRetry }: ConversationPaneErrorProps) {
  const { t } = useWebLocale()
  const store = useHelmxExternalStore()
  const [retrying, setRetrying] = useState(false)
  const retryingRef = useRef(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const isNotFound = /\b404\b|not[_ ]found/i.test(detailError)
  const sseConnected = store?.getAuthSlice().sseConnected ?? true
  const hint = isNotFound
    ? t('conv.pane.loadFailedNotFoundHint')
    : !sseConnected
      ? t('conv.pane.loadFailedOfflineHint')
      : undefined

  const handleRetry = () => {
    if (retryingRef.current) return
    retryingRef.current = true
    setRetrying(true)
    void Promise.resolve(onRetry()).finally(() => {
      retryingRef.current = false
      if (mountedRef.current) setRetrying(false)
    })
  }

  return (
    <div className="helmx-pane pane-error" role="alert">
      <div className="pane-error-card">
        <Callout tone="err" title={t('conv.pane.loadFailed', { id: conversationId, error: detailError })}>
          <div className="pane-error-row">
            {hint !== undefined ? <div className="pane-error-hint">{hint}</div> : null}
            <span className="pane-error-actions">
              <Button
                size="sm"
                variant="secondary"
                icon="rotate-cw"
                pending={retrying}
                disabled={retrying}
                onClick={handleRetry}
              >
                {retrying ? t('conv.pane.retrying') : t('common.retry')}
              </Button>
              {store !== null ? (
                <Button
                  size="sm"
                  variant="ghost"
                  icon="arrow-left"
                  disabled={retrying}
                  onClick={() => store.actions.openTarget({ kind: 'overview' })}
                >
                  {t('conv.pane.backToOverview')}
                </Button>
              ) : null}
            </span>
          </div>
        </Callout>
      </div>
    </div>
  )
}

export function ConversationPaneLoading({ conversationId }: PaneStateProps) {
  const { t } = useWebLocale()
  return (
    <div className="helmx-pane pane-loading">
      <LoadingState label={t('conv.pane.loading', { id: conversationId })} iconSize={13} />
    </div>
  )
}
