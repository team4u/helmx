import * as React from 'react'
import { hasRenderable } from '../has-renderable.js'
import { HelmxIcon, type HelmxIconName } from '../icons.js'
import { joinClass } from '../join-class.js'
import { ControlLabel } from './Button.js'

export type ToggleChipSize = 'xs' | 'sm' | 'md'
export type ToggleChipGroupGap = 'xs' | 'sm'

export interface ToggleChipProps extends React.ComponentPropsWithoutRef<'button'> {
  selected?: boolean
  size?: ToggleChipSize
  mono?: boolean
  icon?: HelmxIconName | React.ReactNode
}

export interface ToggleChipGroupProps extends React.ComponentPropsWithoutRef<'div'> {
  gap?: ToggleChipGroupGap
  label?: string
}

const SIZE_CLASS: Record<ToggleChipSize, string> = { xs: 'helmx-toggle-chip--xs', sm: 'helmx-toggle-chip--sm', md: 'helmx-toggle-chip--md' }
const ICON_PX: Record<ToggleChipSize, number> = { xs: 11, sm: 12, md: 13 }
const GROUP_GAP_CLASS: Record<ToggleChipGroupGap, string> = { xs: 'helmx-toggle-chip-group--gap-xs', sm: 'helmx-toggle-chip-group--gap-sm' }

export const ToggleChip = React.forwardRef<HTMLButtonElement, ToggleChipProps>(function ToggleChip(
  { selected = false, size = 'sm', mono = false, icon, type = 'button', role, 'aria-checked': ariaChecked, 'aria-pressed': ariaPressed, className, children, ...rest },
  ref,
) {
  const usesAriaChecked = role === 'checkbox' || role === 'radio' || role === 'switch'
  return (
    <button
      ref={ref}
      type={type}
      role={role}
      className={joinClass('helmx-toggle-chip', SIZE_CLASS[size], mono ? 'helmx-toggle-chip--mono' : undefined, selected ? 'helmx-toggle-chip--selected' : undefined, className)}
      data-selected={selected ? 'true' : undefined}
      {...rest}
      aria-checked={usesAriaChecked ? (ariaChecked ?? selected) : ariaChecked}
      aria-pressed={usesAriaChecked ? ariaPressed : (ariaPressed ?? selected)}
    >
      {typeof icon === 'string' ? <HelmxIcon name={icon} size={ICON_PX[size]} /> : hasRenderable(icon) ? icon : null}
      <ControlLabel className="helmx-toggle-chip-label">{children}</ControlLabel>
    </button>
  )
})

export const ToggleChipGroup = React.forwardRef<HTMLDivElement, ToggleChipGroupProps>(function ToggleChipGroup(
  { gap = 'xs', label, role = 'group', 'aria-label': ariaLabel, className, children, ...rest },
  ref,
) {
  return (
    <div ref={ref} role={role} aria-label={ariaLabel ?? label} className={joinClass('helmx-toggle-chip-group', GROUP_GAP_CLASS[gap], className)} {...rest}>
      {children}
    </div>
  )
})
