/**
 * Non-content states of the conversation pane: detail load failure (retry + close affordances)
 * and the first detail read still pending.
 */
import { Button, HelmxIcon, LoadingState, Tooltip } from '@helmx/ui'
import { useWebLocale } from '../../i18n/use-web-locale.js'
import { CloseSplitButton } from '../../ui/SplitControls.js'

interface PaneStateProps {
  conversationId: number
  isSplit?: boolean
  onCloseSplit?: () => void
  rightStageBack?: { label: string; onBack: () => void }
}

export interface ConversationPaneErrorProps extends PaneStateProps {
  detailError: string
  onRetry: () => void
}

export function ConversationPaneError({ conversationId, detailError, isSplit, onCloseSplit, rightStageBack, onRetry }: ConversationPaneErrorProps) {
  const { t } = useWebLocale()
  return (
    <div className="helmx-pane pane-error" role="alert">
      <div className="pane-error-row">
        <p>{t('conv.pane.loadFailed', { id: conversationId, error: detailError })}</p>
        <span className="pane-error-actions">
          {rightStageBack !== undefined ? (
            <Tooltip content={t('conv.rightStage.backAria', { label: rightStageBack.label })} side="bottom">
              <Button
                size="sm"
                variant="ghost"
                className="right-stage-back-btn"
                icon={<HelmxIcon name="arrow-left" size={13} />}
                aria-label={t('conv.rightStage.backAria', { label: rightStageBack.label })}
                onClick={rightStageBack.onBack}
              >
                <span className="right-stage-back-label">{t('conv.rightStage.backLabel')}</span>
              </Button>
            </Tooltip>
          ) : null}
          <Button size="sm" onClick={onRetry}>{t('common.retry')}</Button>
          {isSplit && onCloseSplit !== undefined ? <CloseSplitButton onCloseSplit={onCloseSplit} /> : null}
        </span>
      </div>
    </div>
  )
}

export function ConversationPaneLoading({ conversationId, isSplit, onCloseSplit, rightStageBack }: PaneStateProps) {
  const { t } = useWebLocale()
  return (
    <div className="helmx-pane pane-loading">
      <LoadingState label={t('conv.pane.loading', { id: conversationId })} iconSize={13} />
      {isSplit && (onCloseSplit !== undefined || rightStageBack !== undefined) ? (
        <span className="pane-loading-split-close">
          {rightStageBack !== undefined ? (
            <Tooltip content={t('conv.rightStage.backAria', { label: rightStageBack.label })} side="bottom">
              <Button
                size="sm"
                variant="ghost"
                className="right-stage-back-btn"
                icon={<HelmxIcon name="arrow-left" size={13} />}
                aria-label={t('conv.rightStage.backAria', { label: rightStageBack.label })}
                onClick={rightStageBack.onBack}
              >
                <span className="right-stage-back-label">{t('conv.rightStage.backLabel')}</span>
              </Button>
            </Tooltip>
          ) : null}
          {onCloseSplit !== undefined ? <CloseSplitButton onCloseSplit={onCloseSplit} /> : null}
        </span>
      ) : null}
    </div>
  )
}
