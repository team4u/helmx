import { HelmxIcon } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useHelmxExternalStore } from '../lib/store-context.js'
import { computeDeletionImpact } from './bulk-delete-ops.js'

export interface DeleteImpactSummaryProps {
  mode: 'single' | 'batch'
  targetIds: readonly number[]
  knownDescendantCount?: number
}

export function DeleteImpactSummary({ mode, targetIds, knownDescendantCount = 0 }: DeleteImpactSummaryProps) {
  const { t } = useWebLocale()
  const store = useHelmxExternalStore()
  const live = store?.getLiveState()
  const conversations = live?.conversations ?? []
  const impact = computeDeletionImpact(targetIds, conversations, live?.pendingAsks ?? [], store?.getConversationArtifactsMap())
  const targetConv = mode === 'single' && targetIds.length === 1 ? conversations.find((c) => c.id === targetIds[0]) : undefined
  const targetTitle = targetConv ? targetConv.title.trim() || t('conv.labelWithId', { id: targetConv.id }) : undefined
  const single = mode === 'single'
  const row = (icon: string, text: string, tone?: 'warn' | 'note', tabular = tone === 'warn') => (
    <div className={`delete-impact-item${tone ? ` delete-impact-item-${tone}` : ''}`}>
      <HelmxIcon name={icon} size={13} className="delete-impact-icon" />
      <span className={tabular ? 'tabular-nums' : undefined}>{text}</span>
    </div>
  )
  const { activeRunCount, pendingAskCount, knownArtifactCount } = impact
  const descendantCount = Math.max(impact.descendantCount, knownDescendantCount)
  return (
    <div className="delete-impact-summary" role="region" aria-label={t('shell.batch.deleteConfirmAria')}>
      {targetConv && targetTitle && row('message-square', t('conv.pane.deleteImpactTarget', { id: targetConv.id, title: targetTitle }))}
      {descendantCount > 0 && row('git-branch',
        t(single ? 'conv.pane.deleteImpactChildren' : 'shell.batch.deleteImpactSubtrees', { count: descendantCount }), 'warn')}
      {activeRunCount > 0 && row('alert-triangle',
        t(single ? 'conv.pane.deleteImpactActive' : 'shell.batch.deleteImpactActive', { count: activeRunCount }), 'warn')}
      {pendingAskCount > 0 && row('alert-circle', t('conv.pane.deleteImpactPendingAsks', { count: pendingAskCount }), 'warn')}
      {single && knownArtifactCount > 0 && row('paperclip', t('conv.pane.deleteImpactArtifacts', { count: knownArtifactCount }), undefined, true)}
      {row('info', t(single ? 'conv.pane.deleteImpactWorkspaceSafe' : 'shell.batch.deleteImpactScopeNote'), 'note')}
    </div>
  )
}
