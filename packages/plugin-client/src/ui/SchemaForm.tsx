/**
 * Shared JSON Schema form component (`<SchemaForm />`) rendering `<Field>` +
 * `<SchemaFieldControl />` rows for any `SchemaFormFieldSpec[]`.
 *
 * Exports only the component and its TypeScript props type (Fast Refresh compliant).
 */
import React, { useMemo } from 'react'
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
  fields: ReadonlyArray<SchemaFormFieldSpec>
  values: Readonly<Record<string, SchemaFieldDraftValue | undefined>>
  onFieldChange: (key: string, value: SchemaFieldDraftValue) => void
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

/** Controlled JSON Schema form rendering `<Field>` + `<SchemaFieldControl />` rows. */
export function SchemaForm({
  fields,
  values,
  onFieldChange,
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

  return (
    <Stack gap="md" className={className}>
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
}
