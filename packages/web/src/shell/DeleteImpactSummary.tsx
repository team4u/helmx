/**
 * Honest deletion impact summary rendered inside single and batch delete
 * confirmation dialogs so users see cascade sub-conversations, active runs
 * that will be aborted, pending approvals that will be cancelled, and what is
 * preserved on disk.
 */
import { HelmxIcon } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useHelmxExternalStore } from '../lib/store-context.js'
import { computeDeletionImpact } from './bulk-delete-ops.js'

export interface DeleteImpactSummaryProps {
  mode: 'single' | 'batch'
  targetIds: readonly number[]
}

export function DeleteImpactSummary({ mode, targetIds }: DeleteImpactSummaryProps) {
  const { t } = useWebLocale()
  const store = useHelmxExternalStore()
  const live = store?.getLiveState()
  const conversations = live?.conversations ?? []
  const pendingAsks = live?.pendingAsks ?? []
  const artifactsByConv = store?.getConversationArtifactsMap()
  const impact = computeDeletionImpact(targetIds, conversations, pendingAsks, artifactsByConv)
  const targetConv =
    mode === 'single' && targetIds.length === 1
      ? conversations.find((c) => c.id === targetIds[0])
      : undefined
  const targetTitle =
    targetConv !== undefined
      ? targetConv.title.trim() || t('conv.pane.titleFallback', { id: targetConv.id })
      : undefined

  return (
    <div className="delete-impact-summary" role="region" aria-label={t('shell.batch.deleteConfirmAria')}>
      {mode === 'single' && targetConv !== undefined && targetTitle !== undefined ? (
        <div className="delete-impact-item">
          <HelmxIcon name="message-square" size={13} className="delete-impact-icon" />
          <span>{t('conv.pane.deleteImpactTarget', { id: targetConv.id, title: targetTitle })}</span>
        </div>
      ) : null}
      {impact.descendantCount > 0 ? (
        <div className="delete-impact-item delete-impact-item-warn">
          <HelmxIcon name="git-branch" size={13} className="delete-impact-icon" />
          <span className="tabular-nums">
            {mode === 'single'
              ? t('conv.pane.deleteImpactChildren', { count: impact.descendantCount })
              : t('shell.batch.deleteImpactSubtrees', { count: impact.descendantCount })}
          </span>
        </div>
      ) : null}
      {impact.activeRunCount > 0 ? (
        <div className="delete-impact-item delete-impact-item-warn">
          <HelmxIcon name="alert-triangle" size={13} className="delete-impact-icon" />
          <span className="tabular-nums">
            {mode === 'single'
              ? t('conv.pane.deleteImpactActive', { count: impact.activeRunCount })
              : t('shell.batch.deleteImpactActive', { count: impact.activeRunCount })}
          </span>
        </div>
      ) : null}
      {impact.pendingAskCount > 0 ? (
        <div className="delete-impact-item delete-impact-item-warn">
          <HelmxIcon name="alert-circle" size={13} className="delete-impact-icon" />
          <span className="tabular-nums">
            {mode === 'single'
              ? t('conv.pane.deleteImpactPendingAsks', { count: impact.pendingAskCount })
              : t('shell.batch.deleteImpactPendingAsks', { count: impact.pendingAskCount })}
          </span>
        </div>
      ) : null}
      {mode === 'single' && impact.knownArtifactCount > 0 ? (
        <div className="delete-impact-item">
          <HelmxIcon name="paperclip" size={13} className="delete-impact-icon" />
          <span className="tabular-nums">
            {t('conv.pane.deleteImpactArtifacts', { count: impact.knownArtifactCount })}
          </span>
        </div>
      ) : null}
      <div className="delete-impact-item delete-impact-item-note">
        <HelmxIcon name="info" size={13} className="delete-impact-icon" />
        <span>
          {mode === 'single'
            ? t('conv.pane.deleteImpactWorkspaceSafe')
            : t('shell.batch.deleteImpactScopeNote')}
        </span>
      </div>
    </div>
  )
}
