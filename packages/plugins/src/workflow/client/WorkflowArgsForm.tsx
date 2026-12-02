/**
 * Schema-driven / JSON workflow argument input component for builtin:workflow UI.
 * Reuses shared `<SchemaFieldControl />` from `@helmx/plugin-client` (zero native
 * `<select>` elements; exports only components & TS types for Fast Refresh compliance).
 */
import { useMemo, type ReactNode } from 'react'
import {
  Callout,
  Field,
  Input,
  SegmentedControl,
  resolveLocalizedText,
} from '@helmx/ui'
import {
  SchemaFieldControl,
  resolveSchemaFieldCopy,
  usePluginLocale,
} from '@helmx/plugin-client'
import {
  allowsUnsetChoice,
  toSchemaFieldSpec,
  type ArgsFormFieldSpec,
  type ArgsFormValue,
} from './args-form-model.js'
import { COPY } from './copy.js'

export type ArgsInputMode = 'form' | 'json'

export interface WorkflowArgsFormProps {
  fields: ReadonlyArray<ArgsFormFieldSpec>
  mode: ArgsInputMode
  onModeChange: (next: ArgsInputMode) => void
  jsonDraft: string
  onJsonDraftChange: (next: string) => void
  formValues: Readonly<Record<string, ArgsFormValue>>
  onFieldChange: (key: string, value: ArgsFormValue) => void
  fieldErrors: Readonly<Record<string, string>>
  error?: string
  inline?: boolean
  browseNodeId?: string
  onNotice?: (message: string, tone: 'info' | 'warning' | 'error') => void
}

function fieldPlaceholder(field: ArgsFormFieldSpec, unsetLabel: string): string | undefined {
  if (field.kind === 'boolean' || field.kind === 'multi-enum' || field.kind === 'model') {
    return undefined
  }
  if (field.kind === 'enum' || field.kind === 'node' || field.kind === 'profile') {
    return allowsUnsetChoice(field) ? unsetLabel : undefined
  }
  if (field.hasDefault) {
    if (field.kind === 'json') return JSON.stringify(field.defaultValue)
    if (field.kind === 'string-list' && Array.isArray(field.defaultValue)) {
      return field.defaultValue.join('\n')
    }
    return String(field.defaultValue)
  }
  return field.kind === 'json' ? 'JSON' : undefined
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
    browseNodeId,
    onNotice,
  } = props
  const locale = usePluginLocale()
  const t = (text: { en: string; 'zh-CN': string }) => resolveLocalizedText(text, locale)
  const fieldCopy = useMemo(() => resolveSchemaFieldCopy(locale), [locale])
  const unsetLabel = t(COPY.libArgsEnumUnset)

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
                  spec={toSchemaFieldSpec(field, unsetLabel, browseNodeId)}
                  value={formValues[field.key]}
                  onChange={(next) => onFieldChange(field.key, next)}
                  ariaLabel={field.label}
                  placeholder={fieldPlaceholder(field, unsetLabel)}
                  size="md"
                  invalid={fieldError !== undefined}
                  inline={inline}
                  browseNodeId={browseNodeId}
                  locale={locale}
                  copy={fieldCopy}
                  onNotice={onNotice}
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
