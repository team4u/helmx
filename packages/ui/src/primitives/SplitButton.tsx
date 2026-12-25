import * as React from 'react'
import { hasRenderable } from '../has-renderable.js'
import { HelmxIcon } from '../icons.js'
import { joinClass } from '../join-class.js'
import { DropdownMenuContent, DropdownMenuRoot, DropdownMenuTrigger } from './DropdownMenu.js'

export type SplitButtonVariant = 'secondary' | 'primary' | 'contrast'
export type SplitButtonSize = 'sm' | 'md'

export interface SplitButtonProps {
  variant?: SplitButtonVariant
  size?: SplitButtonSize
  pill?: boolean
  icon?: string | React.ReactNode
  label?: React.ReactNode
  mainLabel: string
  mainTitle?: string
  mainCurrent?: React.AriaAttributes['aria-current']
  /** For searchable selectors that own their popover or mobile sheet. */
  renderPicker?: (trigger: React.ReactElement) => React.ReactNode
  triggerLabel: string
  triggerTitle?: string
  onAction: () => void
  disabled?: boolean
  pending?: boolean
  preventFocusOnPress?: boolean
  menuAlign?: 'start' | 'center' | 'end'
  menuSide?: 'top' | 'bottom'
  menuSideOffset?: number
  menuClassName?: string
  menuTestId?: string
  onCloseAutoFocus?: React.ComponentPropsWithoutRef<typeof DropdownMenuContent>['onCloseAutoFocus']
  className?: string
  mainClassName?: string
  triggerClassName?: string
  testId?: string
  mainTestId?: string
  triggerTestId?: string
  children?: React.ReactNode
}

const VARIANT_CLASS: Record<SplitButtonVariant, string> = {
  secondary: 'helmx-split-btn--secondary',
  primary: 'helmx-split-btn--primary',
  contrast: 'helmx-split-btn--contrast',
}
const SIZE_CLASS: Record<SplitButtonSize, string> = { sm: 'helmx-split-btn--sm', md: 'helmx-split-btn--md' }
const preventEventDefault = (e: React.SyntheticEvent) => e.preventDefault()

export const SplitButton = React.forwardRef<HTMLDivElement, SplitButtonProps>(function SplitButton(
  {
    variant = 'secondary', size = 'md', pill = false, icon, label, mainLabel, mainTitle, mainCurrent, renderPicker, triggerLabel, triggerTitle,
    onAction, disabled = false, pending = false, preventFocusOnPress = false, menuAlign = 'end', menuSide = 'top',
    menuSideOffset = 6, menuClassName, menuTestId, onCloseAutoFocus, className, mainClassName, triggerClassName,
    testId, mainTestId, triggerTestId, children,
  },
  ref,
) {
  const effectiveDisabled = disabled || pending
  const isIconOnly = !hasRenderable(label)
  const mainIcon = pending
    ? <HelmxIcon name="loader" size={14} className="spin-slow" />
    : typeof icon === 'string'
      ? <HelmxIcon name={icon} size={14} />
      : hasRenderable(icon) ? icon : null

  const trigger = (
    <button
      type="button"
      className={joinClass('helmx-split-btn-trigger', triggerClassName)}
      disabled={effectiveDisabled}
      aria-label={triggerLabel}
      title={triggerTitle ?? triggerLabel}
      data-testid={triggerTestId}
      onMouseDown={preventFocusOnPress ? preventEventDefault : undefined}
    >
      <HelmxIcon name="chevron-down" size={size === 'sm' ? 11 : 12} />
    </button>
  )
  const controls = (
    <div
      ref={ref}
      className={joinClass(
        'helmx-split-btn',
        VARIANT_CLASS[variant],
        SIZE_CLASS[size],
        pill ? 'helmx-split-btn--pill' : undefined,
        isIconOnly ? 'helmx-split-btn--icon-only' : undefined,
        className,
      )}
      data-disabled={effectiveDisabled ? '' : undefined}
      data-testid={testId}
    >
      <button
        type="button"
        className={joinClass('helmx-split-btn-main', mainClassName)}
        disabled={effectiveDisabled}
        aria-busy={pending ? true : undefined}
        aria-label={mainLabel}
        aria-current={mainCurrent}
        title={mainTitle ?? mainLabel}
        data-testid={mainTestId}
        onPointerDown={preventFocusOnPress ? preventEventDefault : undefined}
        onMouseDown={preventFocusOnPress ? preventEventDefault : undefined}
        onClick={onAction}
      >
        {mainIcon}
        {!isIconOnly ? label : null}
      </button>
      <div className="helmx-split-btn-divider" aria-hidden="true" />
      {renderPicker ? renderPicker(trigger) : <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>}
    </div>
  )
  if (renderPicker) return controls
  return (
    <DropdownMenuRoot>
      {controls}
      <DropdownMenuContent
        portalled
        align={menuAlign}
        side={menuSide}
        sideOffset={menuSideOffset}
        className={joinClass('helmx-split-btn-menu', menuClassName)}
        data-testid={menuTestId}
        onCloseAutoFocus={onCloseAutoFocus}
      >
        {children}
      </DropdownMenuContent>
    </DropdownMenuRoot>
  )
})
