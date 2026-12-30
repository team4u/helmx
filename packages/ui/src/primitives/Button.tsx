import { hasRenderable, nonBlank } from '../has-renderable.js'
import * as React from 'react'
import { HelmxIcon } from '../icons.js'
import { joinClass } from '../join-class.js'

export type ButtonVariant = 'secondary' | 'primary' | 'ghost' | 'danger' | 'inline'
export type ButtonSize = 'xs' | 'sm' | 'md'

export interface ButtonProps extends React.ComponentPropsWithoutRef<'button'> {
  variant?: ButtonVariant
  size?: ButtonSize
  pill?: boolean
  icon?: string | React.ReactNode
  pending?: boolean
}

type IconButtonAccessibleName = { label: string; 'aria-label'?: string } | { label?: string; 'aria-label': string }

export type IconButtonProps = Omit<React.ComponentPropsWithoutRef<'button'>, 'children' | 'aria-label'> &
  IconButtonAccessibleName & {
    icon: string | React.ReactNode
    variant?: ButtonVariant
    size?: ButtonSize
    pill?: boolean
    active?: boolean
    pending?: boolean
  }

const ICON_PX: Record<ButtonSize, number> = { md: 14, sm: 13, xs: 12 }

function renderIconNode(icon: string | React.ReactNode | undefined, pending: boolean, px: number): React.ReactNode {
  if (pending) return <HelmxIcon name="loader" size={px} className="spin-slow" />
  if (icon === undefined || icon === null || icon === false) return null
  return typeof icon === 'string' ? <HelmxIcon name={icon} size={px} /> : icon
}

export function ControlLabel({ children, className }: { children: React.ReactNode; className: string }): React.ReactNode {
  const items = React.Children.toArray(children)
  if (items.some((item) => typeof item !== 'string' && typeof item !== 'number')) return children
  return items.some((item) => String(item) !== '') ? <span className={className}>{children}</span> : null
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'secondary', size, pill = false, icon, pending = false, disabled = false, type = 'button', 'aria-busy': ariaBusy, className, children, ...rest },
  ref,
) {
  const resolvedSize: ButtonSize = size ?? 'md'
  return (
    <button
      ref={ref}
      type={type}
      className={joinClass(`btn btn-${variant}`, resolvedSize !== 'md' && `btn-${resolvedSize}`, pill ? 'btn-pill' : undefined, className)}
      {...rest}
      disabled={disabled || pending}
      aria-busy={pending ? true : ariaBusy}
    >
      {renderIconNode(icon, pending, variant === 'inline' && size === undefined ? 11 : ICON_PX[resolvedSize])}
      <ControlLabel className="btn-label">{children}</ControlLabel>
    </button>
  )
})


export type PickerTriggerProps = Omit<ButtonProps, 'size' | 'variant' | 'pill'>

export const PickerTrigger = React.forwardRef<HTMLButtonElement, PickerTriggerProps>(function PickerTrigger(
  { className, children, ...props }, ref,
) {
  return (
    <Button {...props} ref={ref} variant="ghost" size="sm" className={joinClass('helmx-picker-trigger', className)}>
      {typeof children === 'string' ? <span className="truncate">{children}</span> : children}
      {hasRenderable(children) && <HelmxIcon name="chevron-down" size={13} />}
    </Button>
  )
})

export const IconButton = React.forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  {
    icon, variant = 'ghost', size = 'md', pill = false, active, pending = false, disabled = false, type = 'button',
    label, title, 'aria-label': ariaLabel, 'aria-busy': ariaBusy, 'aria-pressed': ariaPressed, className, ...rest
  },
  ref,
) {
  const resolvedLabel = nonBlank(label)
  const accessibleName = nonBlank(ariaLabel) ?? resolvedLabel
  if (accessibleName === undefined) throw new Error('IconButton requires a non-empty `label` or `aria-label` accessible name.')
  return (
    <button
      ref={ref}
      type={type}
      className={joinClass(`btn btn-${variant}`, size === 'md' ? 'btn-icon' : `btn-icon-${size}`, pill ? 'btn-pill' : undefined, active === true ? 'is-active' : undefined, className)}
      {...rest}
      disabled={disabled || pending}
      aria-busy={pending ? true : ariaBusy}
      aria-pressed={ariaPressed ?? active}
      aria-label={accessibleName}
      title={title ?? resolvedLabel}
    >
      {renderIconNode(icon, pending, ICON_PX[size])}
    </button>
  )
})
