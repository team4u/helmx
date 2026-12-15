import * as React from 'react'
import { HelmxIcon, IconButton, Tooltip } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'

export interface LockRightStageButtonProps { locked: boolean; onToggle: () => void }
export function LockRightStageButton({ locked, onToggle }: LockRightStageButtonProps): React.JSX.Element {
  const { t } = useWebLocale()
  const label = t(locked ? 'conv.rightStage.unlockSplit' : 'conv.rightStage.lockSplit')
  return (
    <Tooltip content={label} side="bottom">
      <IconButton
        variant="ghost" size="sm" active={locked} className="right-stage-lock-btn"
        icon={<HelmxIcon name={locked ? 'pin-off' : 'pin'} size={13} />}
        aria-label={label} aria-pressed={locked} onClick={onToggle}
      />
    </Tooltip>
  )
}

export interface MaximizeRightStageButtonProps { maximized: boolean; onToggle: () => void }
export function MaximizeRightStageButton({ maximized, onToggle }: MaximizeRightStageButtonProps): React.JSX.Element {
  const { t } = useWebLocale()
  const label = t(maximized ? 'ui.split.restoreRight' : 'ui.split.maximizeRight')
  return (
    <Tooltip content={t(maximized ? 'ui.split.restoreRightTitle' : 'ui.split.maximizeRight')} side="bottom">
      <IconButton
        variant={maximized ? 'primary' : 'ghost'} size="sm" className="right-stage-maximize-btn"
        icon={<HelmxIcon name={maximized ? 'minimize-2' : 'maximize-2'} size={13} />}
        aria-label={label} aria-pressed={maximized} onClick={onToggle}
      />
    </Tooltip>
  )
}
