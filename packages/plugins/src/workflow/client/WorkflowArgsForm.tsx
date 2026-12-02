/**
 * Schema-driven / JSON workflow argument input component for builtin:workflow UI.
 * Reuses shared `<SchemaForm />` from `@helmx/plugin-client` (zero native
 * `<select>` elements; exports only components & TS types for Fast Refresh compliance).
 */
import { useMemo, type ReactNode } from 'react'
import {
  Callout,
  Input,
  SegmentedControl,
  resolveLocalizedText,
} from '@helmx/ui'
import {
  SchemaForm,
  usePluginLocale,
} from '@helmx/plugin-client'
import type { ArgsFormFieldSpec, ArgsFormValue } from './args-form-model.js'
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
  const formCopy = useMemo(
    () => ({ unsetLabel: resolveLocalizedText(COPY.libArgsEnumUnset, locale) }),
    [locale],
  )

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
        <SchemaForm
          className="wf-args-form-fields"
          fields={fields}
          values={formValues}
          onFieldChange={onFieldChange}
          fieldErrors={fieldErrors}
          size="md"
          inline={inline}
          browseNodeId={browseNodeId}
          locale={locale}
          copy={formCopy}
          onNotice={onNotice}
        />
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
