import type { ReactNode } from 'react'
import { HelmxIcon, StatusLight, Tooltip } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useActiveModal, useStoreActions } from '../lib/store-context.js'
import { formatAltShiftShortcut } from './shortcuts-model.js'
import { useGlobalActivity } from './use-global-activity.js'

export interface WorkspaceActivityButtonProps {
  /** 自定义打开行为（移动端切换器内先收起抽屉再开面板）；缺省切换命令面板「活动」Scope。 */
  onOpen?: () => void
}

export function WorkspaceActivityButton({ onOpen }: WorkspaceActivityButtonProps): ReactNode {
  const { t } = useWebLocale()
  const activeModal = useActiveModal()
  const { setActiveModal } = useStoreActions()
  const summary = useGlobalActivity()

  const isOpen = activeModal?.kind === 'command-palette' && activeModal.initialScope === 'activity'
  const totalCount = summary.counts.total
  const hasActivity = totalCount > 0 && summary.highestTone !== null
  const shortcut = formatAltShiftShortcut('A')
  const triggerAriaLabel = hasActivity ? t('shell.activity.triggerWithSummary', { summary: summary.summaryText }) : t('shell.activity.triggerQuiet')
  const triggerTooltip = hasActivity
    ? t('shell.activity.triggerWithSummaryShortcut', { summary: summary.summaryText, shortcut })
    : t('shell.activity.triggerQuietWithShortcut', { shortcut })

  return (
    <Tooltip content={triggerTooltip} side="bottom">
      <button
        type="button"
        className={`workspace-activity-trigger${hasActivity ? ' is-active' : ' is-quiet'}${isOpen ? ' is-open' : ''}`}
        aria-label={triggerAriaLabel}
        aria-expanded={isOpen}
        aria-haspopup="dialog"
        data-testid="workspace-activity-trigger"
        data-activity-count={String(totalCount)}
        data-status-tone={hasActivity ? summary.highestTone! : undefined}
        onClick={onOpen ?? (() => setActiveModal(isOpen ? null : { kind: 'command-palette', initialScope: 'activity' }))}
      >
        <HelmxIcon name="activity" size={14} />
        {hasActivity && <StatusLight tone={summary.highestTone!} size="sm" decorative className="workspace-activity-status" />}
      </button>
    </Tooltip>
  )
}
