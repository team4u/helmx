import * as React from 'react'
import { HelmxIcon, IconButton, Tooltip } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'

export interface LockRightStageButtonProps {
  locked: boolean
  onToggle: () => void
}

/** Host-owned pin/lock toggle keeping the right stage stable across primary workspace tab switches. */
export function LockRightStageButton({
  locked,
  onToggle,
}: LockRightStageButtonProps): React.JSX.Element {
  const { t } = useWebLocale()
  const label = locked ? t('conv.rightStage.unlockSplit') : t('conv.rightStage.lockSplit')
  return (
    <Tooltip content={label} side="bottom">
      <IconButton
        variant="ghost"
        size="sm"
        active={locked}
        className="right-stage-lock-btn"
        icon={<HelmxIcon name={locked ? 'pin-off' : 'pin'} size={13} />}
        aria-label={label}
        aria-pressed={locked}
        onClick={onToggle}
      />
    </Tooltip>
  )
}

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
  const tooltip = maximized ? t('ui.split.restoreRightTitle') : t('ui.split.maximizeRight')
  return (
    <Tooltip content={tooltip} side="bottom">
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
