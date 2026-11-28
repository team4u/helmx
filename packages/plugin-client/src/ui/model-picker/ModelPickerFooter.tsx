import type { ReactNode } from 'react'
import { HelmxIcon, Kbd } from '@helmx/ui'

export interface ModelPickerFooterProps {
  hasModeActive: boolean
  activeModeHint: string
  shouldShowReset: boolean
  disabled: boolean
  resetLabel?: string
  resetTitle?: string
  hasNavItems: boolean
  navHint: string
  onResetDefault: () => void
}

export function ModelPickerFooter({
  hasModeActive,
  activeModeHint,
  shouldShowReset,
  disabled,
  resetLabel,
  resetTitle,
  hasNavItems,
  navHint,
  onResetDefault,
}: ModelPickerFooterProps): ReactNode {
  if (activeModeHint === '' && !shouldShowReset && !hasNavItems) return null
  return (
    <div className="composer-model-footer" data-mode-active={hasModeActive ? 'true' : undefined}>
      {activeModeHint !== '' ? (
        <span className="composer-model-mode-hint">
          <HelmxIcon name="sparkles" size={11} />
          <span>{activeModeHint}</span>
        </span>
      ) : null}
      {shouldShowReset ? (
        <button
          type="button"
          className="composer-model-reset"
          disabled={disabled}
          onClick={onResetDefault}
          title={resetTitle}
        >
          <HelmxIcon name="rotate-ccw" size={11} />
          <span>{resetLabel}</span>
        </button>
      ) : null}
      {hasNavItems ? <Kbd size="sm" desktopOnly className="popover-kbd-hint">{navHint}</Kbd> : null}
    </div>
  )
}
