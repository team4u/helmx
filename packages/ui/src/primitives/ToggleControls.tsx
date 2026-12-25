import React from 'react'
import { HelmxIcon } from '../icons.js'
import { joinClass } from '../join-class.js'
import { useChoiceControlProps } from './field-context.js'
import { isImeComposingEvent } from './primitive-helpers.js'

export interface SwitchProps {
  checked: boolean
  onChange: (checked: boolean) => void
  disabled?: boolean
  invalid?: boolean
  required?: boolean
  label?: React.ReactNode
  id?: string
  name?: string
  title?: string
  className?: string
  style?: React.CSSProperties
  'aria-label'?: string
  'aria-describedby'?: string
}

export interface CheckboxProps extends SwitchProps {
  indeterminate?: boolean
}

function ToggleFrame({ controlRole, forwardedRef, ...props }: CheckboxProps & {
  controlRole: 'switch' | 'checkbox'
  forwardedRef: React.ForwardedRef<HTMLButtonElement>
}) {
  const { checked, onChange, disabled = false, label, title, name, style, className } = props
  const hasOwnLabel = label !== undefined && label !== null && label !== ''
  const control = useChoiceControlProps(props, hasOwnLabel)
  const mixed = controlRole === 'checkbox' && props.indeterminate
  const base = `helmx-${controlRole}`
  const toggle = () => { if (!disabled) onChange(!checked) }
  return (
    <span className={joinClass(`${base}-wrap`, disabled && 'is-disabled', className)} style={style} title={title}>
      <button
        ref={forwardedRef}
        type="button"
        role={controlRole}
        {...control}
        name={name}
        aria-checked={mixed ? 'mixed' : checked}
        aria-label={props['aria-label'] ?? (typeof label === 'string' ? label : undefined)}
        disabled={disabled}
        className={joinClass(base, checked && 'is-checked', mixed && 'is-indeterminate')}
        onClick={toggle}
        onKeyDown={(event) => {
          if (disabled || event.defaultPrevented || isImeComposingEvent(event) || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
          if (event.key !== ' ' && event.key !== 'Enter') return
          event.preventDefault()
          toggle()
        }}
        title={title}
      >
        {controlRole === 'switch' ? <span className="helmx-switch-thumb" /> : (mixed || checked) ? (
          <HelmxIcon name={mixed ? 'minus' : 'check'} size={10} className="helmx-checkbox-icon" />
        ) : null}
      </button>
      {hasOwnLabel ? <label htmlFor={control.id} className={`${base}-label`}>{label}</label> : null}
    </span>
  )
}

export const Switch = React.forwardRef<HTMLButtonElement, SwitchProps>(function Switch(props, ref) {
  return <ToggleFrame {...props} forwardedRef={ref} controlRole="switch" />
})
Switch.displayName = 'Switch'

export const Checkbox = React.forwardRef<HTMLButtonElement, CheckboxProps>(function Checkbox(props, ref) {
  return <ToggleFrame {...props} forwardedRef={ref} controlRole="checkbox" />
})
Checkbox.displayName = 'Checkbox'
