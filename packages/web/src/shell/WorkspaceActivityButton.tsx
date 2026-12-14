/**
 * Desktop Global Activity signal-light trigger mounted leftmost inside
 * `<WorkspaceTabBar>` `.workspace-tab-split-controls`.
 *
 * - Renders a fixed `28×28` ghost `activity` icon button (zero layout shift);
 *   when active items exist, highlights the icon and pins a top-right
 *   `<StatusLight>` dot reflecting the highest-priority activity tone;
 * - Clicking opens the unified `<OmniboxModal>` directly on the `activity`
 *   scope (with live split preview on desktop); global `Alt+Shift+A` is
 *   handled in `use-global-shortcuts.ts` so it works even when the tab bar
 *   is hidden in focus mode or maximized right stage.
 */
import type { ReactNode } from 'react'
import { HelmxIcon, StatusLight, Tooltip } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useActiveModal, useStoreActions } from '../lib/store-context.js'
import { formatAltShiftShortcut } from './shortcuts-model.js'
import { useGlobalActivity } from './use-global-activity.js'

export function WorkspaceActivityButton(): ReactNode {
  const { t } = useWebLocale()
  const activeModal = useActiveModal()
  const { setActiveModal } = useStoreActions()
  const { summary } = useGlobalActivity()

  const isOpen =
    activeModal?.kind === 'command-palette' && activeModal.initialScope === 'activity'
  const totalCount = summary.counts.total
  const hasActivity = totalCount > 0 && summary.highestTone !== null
  const shortcutLabel = formatAltShiftShortcut('A')
  const triggerAriaLabel = hasActivity
    ? t('shell.activity.triggerWithSummary', { summary: summary.summaryText })
    : t('shell.activity.triggerQuiet')
  const triggerTooltip = hasActivity
    ? t('shell.activity.triggerWithSummaryShortcut', {
        summary: summary.summaryText,
        shortcut: shortcutLabel,
      })
    : t('shell.activity.triggerQuietWithShortcut', { shortcut: shortcutLabel })

  const handleClick = (): void => {
    setActiveModal(isOpen ? null : { kind: 'command-palette', initialScope: 'activity' })
  }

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
        onClick={handleClick}
      >
        <HelmxIcon name="activity" size={14} />
        {hasActivity && (
          <StatusLight
            tone={summary.highestTone!}
            size="sm"
            decorative
            className="workspace-activity-status"
          />
        )}
      </button>
    </Tooltip>
  )
}
