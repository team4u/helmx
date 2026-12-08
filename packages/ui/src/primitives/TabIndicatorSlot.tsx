import type { ReactNode } from 'react'
import { StatusLight } from './StatusLight.js'
import type { StatusLightTone } from './status-light-model.js'

export interface TabIndicatorSlotProps {
  readonly statusTone?: StatusLightTone
  readonly statusLabel?: string
  readonly statusClassName?: string
  readonly decorative?: boolean
  readonly dirty?: boolean
  readonly dirtyClassName: string
}

/** Single-dot right-edge tab status indicator (`statusTone` takes precedence over `dirty`; never renders two dots). */
export function TabIndicatorSlot({
  statusTone,
  statusLabel,
  statusClassName,
  decorative = true,
  dirty,
  dirtyClassName,
}: TabIndicatorSlotProps): ReactNode {
  if (statusTone !== undefined) {
    if (decorative) {
      return (
        <StatusLight
          tone={statusTone}
          size="sm"
          decorative
          title={statusLabel}
          className={statusClassName}
        />
      )
    }
    return statusLabel !== undefined && statusLabel.trim() !== '' ? (
      <StatusLight
        tone={statusTone}
        size="sm"
        label={statusLabel}
        title={statusLabel}
        className={statusClassName}
      />
    ) : (
      <StatusLight
        tone={statusTone}
        size="sm"
        decorative
        className={statusClassName}
      />
    )
  }
  if (dirty === true) {
    return <span className={dirtyClassName} aria-hidden="true" />
  }
  return null
}
