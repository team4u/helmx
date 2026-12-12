/**
 * Shared JSON Schema form component (`<SchemaForm />`) rendering `<Field>` +
 * `<SchemaFieldControl />` rows for any `SchemaFormFieldSpec[]`.
 *
 * Exports only the component and its TypeScript props type (Fast Refresh compliant).
 */
import React, { useEffect, useMemo, useRef, useState } from 'react'
import type { HelmxLocale } from '@helmx/protocol/browser'
import { Field, Stack } from '@helmx/ui'
import { usePluginLocale } from '../i18n.js'
import { SchemaFieldControl } from './SchemaFieldControl.js'
import {
  mergeSchemaFieldCopy,
  resolveSchemaFieldCopy,
  type SchemaFieldControlCopyOverride,
  type SchemaFieldDraftValue,
} from './schema-field-model.js'
import {
  mergeSchemaFormCopy,
  resolveSchemaFieldPlaceholder,
  resolveSchemaFormCopy,
  toSchemaFieldSpec,
  type SchemaFormCopy,
  type SchemaFormFieldSpec,
} from './schema-form-model.js'

export interface SchemaFormProps {
  id?: string
  fields: ReadonlyArray<SchemaFormFieldSpec>
  values: Readonly<Record<string, SchemaFieldDraftValue | undefined>>
  onFieldChange: (key: string, value: SchemaFieldDraftValue) => void
  onSubmit?: () => void
  fieldErrors?: Readonly<Record<string, string | undefined>>
  disabled?: boolean
  inline?: boolean
  size?: 'sm' | 'md'
  browseNodeId?: string
  locale?: HelmxLocale
  copy?: Partial<SchemaFormCopy>
  fieldCopy?: SchemaFieldControlCopyOverride
  className?: string
  onNotice?: (message: string, tone: 'info' | 'warning' | 'error') => void
}

function focusFirstInvalidControl(container: HTMLElement | null): void {
  const firstInvalid = container?.querySelector<HTMLElement>(
    '[aria-invalid="true"]:not([disabled]), [data-invalid="true"]:not([disabled])',
  )
  if (firstInvalid === null || firstInvalid === undefined) return
  firstInvalid.focus()
  firstInvalid.scrollIntoView?.({ block: 'nearest' })
}

/** Controlled JSON Schema form rendering `<Field>` + `<SchemaFieldControl />` rows. */
export function SchemaForm({
  id,
  fields,
  values,
  onFieldChange,
  onSubmit,
  fieldErrors,
  disabled = false,
  inline,
  size = 'md',
  browseNodeId,
  locale: localeProp,
  copy: copyOverride,
  fieldCopy: fieldCopyOverride,
  className,
  onNotice,
}: SchemaFormProps): React.JSX.Element {
  const hostLocale = usePluginLocale()
  const locale = localeProp ?? hostLocale
  const formCopy = useMemo(
    () => mergeSchemaFormCopy(resolveSchemaFormCopy(locale), copyOverride),
    [locale, copyOverride],
  )
  const fieldCopy = useMemo(
    () => mergeSchemaFieldCopy(resolveSchemaFieldCopy(locale), fieldCopyOverride),
    [locale, fieldCopyOverride],
  )

  const stackRef = useRef<HTMLDivElement | null>(null)
  const [submitFocusTick, setSubmitFocusTick] = useState(0)
  const hasAnyError = fields.some((field) => {
    const msg = fieldErrors?.[field.key]
    return typeof msg === 'string' && msg.trim().length > 0
  })
  const hadErrorsRef = useRef(hasAnyError)
  const lastHandledTickRef = useRef(0)

  useEffect(() => {
    const submitTriggered = submitFocusTick !== lastHandledTickRef.current
    const enteredErrorState = !hadErrorsRef.current && hasAnyError
    lastHandledTickRef.current = submitFocusTick
    hadErrorsRef.current = hasAnyError
    if (hasAnyError && (submitTriggered || enteredErrorState)) {
      focusFirstInvalidControl(stackRef.current)
    }
  }, [hasAnyError, fieldErrors, submitFocusTick])

  const triggerSubmit = (): void => {
    if (disabled || onSubmit === undefined) return
    setSubmitFocusTick((prev) => prev + 1)
    onSubmit()
  }

  const handleFormKeyDown = (event: React.KeyboardEvent<HTMLFormElement>): void => {
    if (disabled || onSubmit === undefined) return
    if (event.nativeEvent?.isComposing === true || event.keyCode === 229) return
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key === 'Enter') {
      event.preventDefault()
      event.stopPropagation()
      triggerSubmit()
    }
  }

  const content = (
    <Stack ref={stackRef} gap="md" className={className}>
      {fields.map((field) => {
        const fieldError = fieldErrors?.[field.key]
        const isBoolean = field.kind === 'boolean'
        return (
          <Field
            key={field.key}
            label={field.label}
            hint={isBoolean ? undefined : field.description}
            required={field.required}
            error={fieldError}
            htmlFor={isBoolean ? false : undefined}
          >
            <SchemaFieldControl
              spec={toSchemaFieldSpec(field, formCopy.unsetLabel, browseNodeId)}
              value={values[field.key]}
              onChange={(next) => onFieldChange(field.key, next)}
              ariaLabel={field.label}
              placeholder={resolveSchemaFieldPlaceholder(field, formCopy.unsetLabel, formCopy.jsonPlaceholder)}
              size={size}
              invalid={fieldError !== undefined}
              disabled={disabled}
              inline={inline}
              browseNodeId={browseNodeId}
              locale={locale}
              copy={fieldCopy}
              onNotice={onNotice}
            />
          </Field>
        )
      })}
    </Stack>
  )

  if (onSubmit !== undefined) {
    return (
      <form
        id={id}
        noValidate
        onSubmit={(event) => {
          event.preventDefault()
          triggerSubmit()
        }}
        onKeyDown={handleFormKeyDown}
      >
        {content}
      </form>
    )
  }

  return content
}
