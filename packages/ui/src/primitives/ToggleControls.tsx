/**
 * Consolidated boolean toggle controls (SSR safe, Fast Refresh compliant):
 * `Switch` and `Checkbox`.
 */
import React from 'react'
import { HelmxIcon } from '../icons.js'
import { joinClass } from '../join-class.js'
import { useToggleControl } from './primitive-helpers.js'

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

/**
 * Minimal slide switch component (28px x 16px, full WAI-ARIA switch semantics).
 */
export const Switch = React.forwardRef<HTMLButtonElement, SwitchProps>(function Switch(
  {
    checked,
    onChange,
    disabled = false,
    invalid,
    required,
    label,
    id,
    name,
    title,
    className = '',
    style,
    'aria-label': ariaLabel,
    'aria-describedby': ariaDescribedBy,
  },
  ref,
) {
  const control = useToggleControl({
    checked,
    onChange,
    disabled,
    invalid,
    required,
    label,
    id,
    'aria-label': ariaLabel,
    'aria-describedby': ariaDescribedBy,
  })

  const wrapClass = joinClass('helmx-switch-wrap', disabled && 'is-disabled', className)
  const buttonClass = joinClass('helmx-switch', checked && 'is-checked')

  return (
    <span className={wrapClass} style={style} title={title}>
      <button
        ref={ref}
        type="button"
        role="switch"
        id={control.controlId}
        name={name}
        aria-checked={checked}
        aria-label={control.ariaLabel}
        aria-invalid={control.ariaInvalid}
        aria-required={control.ariaRequired}
        aria-describedby={control.ariaDescribedBy}
        disabled={disabled}
        className={buttonClass}
        onClick={control.onClick}
        onKeyDown={control.onKeyDown}
        title={title}
      >
        <span className="helmx-switch-thumb" />
      </button>
      {control.hasOwnLabel ? (
        <label htmlFor={control.controlId} className="helmx-switch-label">
          {label}
        </label>
      ) : null}
    </span>
  )
})
Switch.displayName = 'Switch'

export interface CheckboxProps {
  checked: boolean
  onChange: (checked: boolean) => void
  disabled?: boolean
  indeterminate?: boolean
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

/**
 * Minimal checkbox component (15px x 15px, checked/indeterminate vector icons, full WAI-ARIA semantics).
 */
export const Checkbox = React.forwardRef<HTMLButtonElement, CheckboxProps>(function Checkbox(
  {
    checked,
    onChange,
    disabled = false,
    indeterminate = false,
    invalid,
    required,
    label,
    id,
    name,
    title,
    className = '',
    style,
    'aria-label': ariaLabel,
    'aria-describedby': ariaDescribedBy,
  },
  ref,
) {
  const control = useToggleControl({
    checked,
    onChange,
    disabled,
    invalid,
    required,
    label,
    id,
    'aria-label': ariaLabel,
    'aria-describedby': ariaDescribedBy,
  })

  const wrapClass = joinClass('helmx-checkbox-wrap', disabled && 'is-disabled', className)
  const buttonClass = joinClass('helmx-checkbox', checked && 'is-checked', indeterminate && 'is-indeterminate')

  return (
    <span className={wrapClass} style={style} title={title}>
      <button
        ref={ref}
        type="button"
        role="checkbox"
        id={control.controlId}
        name={name}
        aria-checked={indeterminate ? 'mixed' : checked}
        aria-label={control.ariaLabel}
        aria-invalid={control.ariaInvalid}
        aria-required={control.ariaRequired}
        aria-describedby={control.ariaDescribedBy}
        disabled={disabled}
        className={buttonClass}
        onClick={control.onClick}
        onKeyDown={control.onKeyDown}
        title={title}
      >
        {indeterminate ? (
          <HelmxIcon name="minus" size={10} className="helmx-checkbox-icon" />
        ) : checked ? (
          <HelmxIcon name="check" size={10} className="helmx-checkbox-icon" />
        ) : null}
      </button>
      {control.hasOwnLabel ? (
        <label htmlFor={control.controlId} className="helmx-checkbox-label">
          {label}
        </label>
      ) : null}
    </span>
  )
})
Checkbox.displayName = 'Checkbox'
