/**
 * Schema-driven / JSON workflow argument input component for builtin:workflow UI.
 * Zero `<select>` / `<textarea>` elements; exports only components & TS types (Fast Refresh compliant).
 */
import type { ReactNode } from 'react'
import {
  Callout,
  Field,
  Input,
  SegmentedControl,
  Select,
  Switch,
  resolveLocalizedText,
} from '@helmx/ui'
import { usePluginLocale } from '@helmx/plugin-client'
import {
  ENUM_UNSET_VALUE,
  type ArgsFormFieldSpec,
} from './args-form-model.js'
import { COPY } from './copy.js'

export type ArgsInputMode = 'form' | 'json'

export interface WorkflowArgsFormProps {
  fields: ReadonlyArray<ArgsFormFieldSpec>
  mode: ArgsInputMode
  onModeChange: (next: ArgsInputMode) => void
  jsonDraft: string
  onJsonDraftChange: (next: string) => void
  formValues: Readonly<Record<string, string | boolean>>
  onFieldChange: (key: string, value: string | boolean) => void
  fieldErrors: Readonly<Record<string, string>>
  error?: string
  inline?: boolean
}

export function WorkflowArgsForm(props: WorkflowArgsFormProps): ReactNode {
  const {
    fields,
    mode,
    onModeChange,
    jsonDraft,
    onJsonDraftChange,
    formValues,
    onFieldChange,
    fieldErrors,
    error,
    inline,
  } = props
  const locale = usePluginLocale()
  const t = (text: { en: string; 'zh-CN': string }) => resolveLocalizedText(text, locale)

  const hasFields = fields.length > 0
  const effectiveMode: ArgsInputMode = hasFields ? mode : 'json'

  return (
    <div className="wf-args-section">
      <div className="wf-section-head">
        <span className="trace-section-label">{t(COPY.libArgsSection)}</span>
        {hasFields ? (
          <SegmentedControl
            size="sm"
            aria-label={t(COPY.libArgsSection)}
            value={effectiveMode}
            onValueChange={(next) => onModeChange(next === 'json' ? 'json' : 'form')}
            items={[
              { value: 'form', label: t(COPY.libArgsModeForm) },
              { value: 'json', label: t(COPY.libArgsModeJson) },
            ]}
          />
        ) : null}
      </div>

      {effectiveMode === 'form' ? (
        <div className="wf-args-form-fields">
          {fields.map((field) => {
            const fieldError = fieldErrors[field.key]
            if (field.kind === 'boolean') {
              return (
                <Field
                  key={field.key}
                  label={field.label}
                  required={field.required}
                  error={fieldError}
                  htmlFor={false}
                >
                  <Switch
                    checked={Boolean(formValues[field.key])}
                    label={field.description ?? field.label}
                    onChange={(checked) => onFieldChange(field.key, checked)}
                  />
                </Field>
              )
            }

            if (field.kind === 'enum') {
              const selectOptions = [
                ...(!field.required
                  ? [{ value: ENUM_UNSET_VALUE, label: t(COPY.libArgsEnumUnset) }]
                  : []),
                ...(field.options ?? []).map((opt) => ({
                  value: opt.value,
                  label: opt.label,
                })),
              ]
              const rawVal = String(formValues[field.key] ?? '')
              return (
                <Field
                  key={field.key}
                  label={field.label}
                  hint={field.description}
                  required={field.required}
                  error={fieldError}
                >
                  <Select
                    size="sm"
                    inline={inline}
                    value={rawVal}
                    options={selectOptions}
                    placeholder={t(COPY.libArgsEnumUnset)}
                    onChange={(e) => onFieldChange(field.key, e.target.value)}
                  />
                </Field>
              )
            }

            const strValue = String(formValues[field.key] ?? '')
            const placeholder =
              field.defaultValue !== undefined
                ? field.kind === 'json'
                  ? JSON.stringify(field.defaultValue)
                  : String(field.defaultValue)
                : field.kind === 'json'
                  ? 'JSON'
                  : undefined

            return (
              <Field
                key={field.key}
                label={field.label}
                hint={field.description}
                required={field.required}
                error={fieldError}
              >
                <Input
                  type="text"
                  mono={field.kind === 'json' || field.kind === 'number' || field.kind === 'integer'}
                  inputMode={
                    field.kind === 'integer'
                      ? 'numeric'
                      : field.kind === 'number'
                        ? 'decimal'
                        : undefined
                  }
                  invalid={fieldError !== undefined}
                  placeholder={placeholder}
                  value={strValue}
                  onChange={(e) => onFieldChange(field.key, e.target.value)}
                />
              </Field>
            )
          })}
        </div>
      ) : (
        <div className="wf-args-json-wrap">
          {!hasFields ? <div className="wf-muted-note">{t(COPY.libArgsNoSchemaHint)}</div> : null}
          <Input
            type="text"
            mono
            className="wf-lib-args-input"
            invalid={error !== undefined}
            placeholder={t(COPY.libArgsPlaceholder)}
            value={jsonDraft}
            onChange={(e) => onJsonDraftChange(e.target.value)}
          />
        </div>
      )}

      {error ? <Callout tone="err">{error}</Callout> : null}
    </div>
  )
}
