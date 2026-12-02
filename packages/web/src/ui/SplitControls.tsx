import * as React from 'react'
import { Button, HelmxIcon, IconButton, Tooltip } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useRightStageContext } from './right-stage-context.js'

export interface MaximizeRightStageButtonProps {
  maximized: boolean
  onToggle: () => void
}

/** Host-owned maximize / restore button for the inline desktop right stage. */
export function MaximizeRightStageButton({
  maximized,
  onToggle,
}: MaximizeRightStageButtonProps): React.JSX.Element {
  const { t } = useWebLocale()
  const label = maximized ? t('ui.split.restoreRight') : t('ui.split.maximizeRight')
  return (
    <Tooltip content={label} side="bottom">
      <IconButton
        variant={maximized ? 'primary' : 'ghost'}
        size="sm"
        className="right-stage-maximize-btn"
        icon={<HelmxIcon name={maximized ? 'minimize-2' : 'maximize-2'} size={13} />}
        aria-label={label}
        aria-pressed={maximized}
        onClick={onToggle}
      />
    </Tooltip>
  )
}

export interface CloseSplitButtonProps {
  onCloseSplit?: () => void
  label?: string
}

/**
 * Shared close button (plus host-owned maximize button when inline on desktop)
 * for views rendered in the unified right stage.
 */
export function CloseSplitButton({
  onCloseSplit,
  label,
}: CloseSplitButtonProps): React.JSX.Element {
  const { t } = useWebLocale()
  const rightStage = useRightStageContext()
  const effectiveLabel = label ?? t('ui.split.closeView')
  const closeButton = (
    <Tooltip content={t('ui.split.closeThisView')} side="bottom">
      <Button
        variant="ghost"
        size="sm"
        className="split-close-btn"
        icon={<HelmxIcon name="x" size={13} />}
        aria-label={effectiveLabel}
        onClick={onCloseSplit}
      >
        <span className="pane-action-label">{effectiveLabel}</span>
      </Button>
    </Tooltip>
  )
  if (rightStage?.inline && rightStage.onToggleMaximize !== undefined) {
    return (
      <>
        <MaximizeRightStageButton
          maximized={rightStage.maximized}
          onToggle={rightStage.onToggleMaximize}
        />
        {closeButton}
      </>
    )
  }
  return closeButton
}

export interface SplitToggleButtonProps {
  isSplitActive: boolean
  onToggleSplit: () => void
}

/**
 * Split open/close toggle button:
 * - Radix Tooltip (content switches between the localized close/side-by-side
 *   copy, side = bottom);
 * - carries the split-toggle-btn and split-active state classes; narrow
 *   screens keep only the active state.
 */
export function SplitToggleButton({
  isSplitActive,
  onToggleSplit,
}: SplitToggleButtonProps): React.JSX.Element {
  const { t } = useWebLocale()
  const actionLabel = isSplitActive ? t('ui.split.closeView') : t('ui.split.sideBySide')
  const tooltipLabel = isSplitActive ? t('ui.split.closeThisView') : t('ui.split.toggleTitle')
  return (
    <Tooltip content={tooltipLabel} side="bottom">
      <IconButton
        variant={isSplitActive ? 'primary' : 'secondary'}
        size="sm"
        className={`split-toggle-btn${isSplitActive ? ' split-active' : ''}`}
        icon={<HelmxIcon name="columns" size={12} />}
        aria-label={actionLabel}
        onClick={onToggleSplit}
      />
    </Tooltip>
  )
}
