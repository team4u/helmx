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
  const impact = computeDeletionImpact(targetIds, conversations, live?.pendingAsks ?? [], store?.getConversationArtifactsMap())
  const targetConv = mode === 'single' && targetIds.length === 1 ? conversations.find((c) => c.id === targetIds[0]) : undefined
  const targetTitle = targetConv ? targetConv.title.trim() || t('conv.pane.titleFallback', { id: targetConv.id }) : undefined
  const rows: Array<{ key: string; icon: string; text: string; tone?: 'warn' | 'note'; tabular?: boolean }> = []
  if (targetConv && targetTitle) {
    rows.push({ key: 'target', icon: 'message-square', text: t('conv.pane.deleteImpactTarget', { id: targetConv.id, title: targetTitle }) })
  }
  if (impact.descendantCount > 0) {
    rows.push({
      key: 'children',
      icon: 'git-branch',
      tone: 'warn',
      tabular: true,
      text: t(mode === 'single' ? 'conv.pane.deleteImpactChildren' : 'shell.batch.deleteImpactSubtrees', { count: impact.descendantCount }),
    })
  }
  if (impact.activeRunCount > 0) {
    rows.push({
      key: 'active',
      icon: 'alert-triangle',
      tone: 'warn',
      tabular: true,
      text: t(mode === 'single' ? 'conv.pane.deleteImpactActive' : 'shell.batch.deleteImpactActive', { count: impact.activeRunCount }),
    })
  }
  if (impact.pendingAskCount > 0) {
    rows.push({
      key: 'asks',
      icon: 'alert-circle',
      tone: 'warn',
      tabular: true,
      text: t(mode === 'single' ? 'conv.pane.deleteImpactPendingAsks' : 'shell.batch.deleteImpactPendingAsks', { count: impact.pendingAskCount }),
    })
  }
  if (mode === 'single' && impact.knownArtifactCount > 0) {
    rows.push({ key: 'artifacts', icon: 'paperclip', tabular: true, text: t('conv.pane.deleteImpactArtifacts', { count: impact.knownArtifactCount }) })
  }
  rows.push({
    key: 'note',
    icon: 'info',
    tone: 'note',
    text: t(mode === 'single' ? 'conv.pane.deleteImpactWorkspaceSafe' : 'shell.batch.deleteImpactScopeNote'),
  })

  return (
    <div className="delete-impact-summary" role="region" aria-label={t('shell.batch.deleteConfirmAria')}>
      {rows.map((r) => (
        <div key={r.key} className={`delete-impact-item${r.tone ? ` delete-impact-item-${r.tone}` : ''}`}>
          <HelmxIcon name={r.icon} size={13} className="delete-impact-icon" />
          <span className={r.tabular ? 'tabular-nums' : undefined}>{r.text}</span>
        </div>
      ))}
    </div>
  )
}
