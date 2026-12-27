/** Non-content states of ConversationPane: load error with retry/escape and initial loading. */
import { ConversationPreviewContext } from '@helmx/plugin-client'
import { useContext, useEffect, useRef, useState } from 'react'
import { Button, Callout, LoadingState } from '@helmx/ui'
import { useWebLocale } from '../../i18n/use-web-locale.js'
import { useHelmxExternalStore } from '../../lib/store-context.js'

export interface ConversationPaneErrorProps { conversationId: number; detailError: string; onRetry: () => Promise<unknown> | void }

export function ConversationPaneError({ conversationId, detailError, onRetry }: ConversationPaneErrorProps) {
  const { t } = useWebLocale()
  const store = useHelmxExternalStore()
  const preview = useContext(ConversationPreviewContext)
  const [retrying, setRetrying] = useState(false)
  const retryingRef = useRef(false)
  const mountedRef = useRef(true)
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false } }, [])

  const hint = /\b404\b|not[_ ]found/i.test(detailError)
    ? t('conv.pane.loadFailedNotFoundHint')
    : !(store?.getAuthSlice().sseConnected ?? true) ? t('conv.pane.loadFailedOfflineHint') : undefined

  const handleRetry = () => {
    if (retryingRef.current) return
    retryingRef.current = true; setRetrying(true)
    void Promise.resolve(onRetry()).finally(() => { retryingRef.current = false; if (mountedRef.current) setRetrying(false) })
  }

  return (
    <div className="helmx-pane pane-error" role="alert">
      <div className="pane-error-card">
        <Callout tone="err" title={t('conv.pane.loadFailed', { id: conversationId, error: detailError })}>
          <div className="pane-error-row">
            {hint !== undefined ? <div className="pane-error-hint">{hint}</div> : null}
            <span className="pane-error-actions">
              <Button size="sm" variant="secondary" icon="rotate-cw" pending={retrying} disabled={retrying} onClick={handleRetry}>
                {retrying ? t('conv.pane.retrying') : t('common.retry')}
              </Button>
              {store && !preview.dismiss ? (
                <Button size="sm" variant="ghost" icon="arrow-left" disabled={retrying} onClick={() => store.actions.openTarget({ kind: 'overview' })}>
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

export function ConversationPaneLoading({ conversationId }: { conversationId: number }) {
  const { t } = useWebLocale()
  return <div className="helmx-pane pane-loading"><LoadingState label={t('conv.pane.loading', { id: conversationId })} iconSize={13} /></div>
}
