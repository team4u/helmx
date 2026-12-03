/**
 * Non-content states of the conversation pane: detail load failure (retry affordance)
 * and the first detail read still pending.
 */
import { Button, LoadingState } from '@helmx/ui'
import { useWebLocale } from '../../i18n/use-web-locale.js'

interface PaneStateProps {
  conversationId: number
}

export interface ConversationPaneErrorProps extends PaneStateProps {
  detailError: string
  onRetry: () => void
}

export function ConversationPaneError({ conversationId, detailError, onRetry }: ConversationPaneErrorProps) {
  const { t } = useWebLocale()
  return (
    <div className="helmx-pane pane-error" role="alert">
      <div className="pane-error-row">
        <p>{t('conv.pane.loadFailed', { id: conversationId, error: detailError })}</p>
        <span className="pane-error-actions">
          <Button size="sm" onClick={onRetry}>{t('common.retry')}</Button>
        </span>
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
