/**
 * Shared form building blocks for `builtin:workflow` drawers:
 * - `WorkflowArgsForm`: schema-driven / JSON workflow argument input via `<SchemaForm />`;
 * - `WorkflowTargetFields`: standalone Node / Profile / CWD target fieldset via `<Select>` + `<DirectoryInput>`.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useMemo, type ReactNode } from 'react'
import {
  Callout,
  Field,
  Input,
  SegmentedControl,
  Select,
  resolveLocalizedText,
} from '@helmx/ui'
import { DirectoryInput, SchemaForm, usePluginLocale } from '@helmx/plugin-client'
import { COPY } from './copy.js'
import type { ArgsFormFieldSpec, ArgsFormValue } from './models.js'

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
  const formCopy = useMemo(() => ({ unsetLabel: resolveLocalizedText(COPY.libArgsEnumUnset, locale) }), [locale])

  const hasFields = fields.length > 0
  const effectiveMode: ArgsInputMode = hasFields ? mode : 'json'

  return (
    <div className="wf-args-section flex-col gap-2">
      <div className="wf-section-head flex-between">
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
          className="wf-args-form-fields flex-col gap-2"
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
        <div className="wf-args-json-wrap flex-col gap-1">
          {!hasFields ? <div className="text-muted">{t(COPY.libArgsNoSchemaHint)}</div> : null}
          <Input
            type="text"
            mono
            className="wf-lib-args-input w-full"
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

export interface WorkflowTargetFieldsProps {
  nodeId: string
  onNodeIdChange: (next: string) => void
  nodeOptions: Array<{ value: string; label: string }>
  nodesLoading?: boolean
  profileId: string
  onProfileIdChange: (next: string) => void
  profileOptions: Array<{ value: string; label: string }>
  cwd: string
  onCwdChange: (next: string) => void
  resetKey?: string
  selectSize?: 'sm' | 'md'
  inline?: boolean
}

export function WorkflowTargetFields(props: WorkflowTargetFieldsProps): ReactNode {
  const {
    nodeId,
    onNodeIdChange,
    nodeOptions,
    nodesLoading = false,
    profileId,
    onProfileIdChange,
    profileOptions,
    cwd,
    onCwdChange,
    resetKey,
    selectSize = 'md',
    inline,
  } = props
  const locale = usePluginLocale()
  const t = (text: { en: string; 'zh-CN': string }) => resolveLocalizedText(text, locale)

  return (
    <div className="wf-target-fields flex-col gap-2">
      <div className="wf-target-grid">
        <Field label={t(COPY.libTargetNodeLabel)}>
          <Select
            size={selectSize}
            inline={inline}
            value={nodeId}
            options={nodeOptions}
            placeholder={nodesLoading ? t(COPY.libNodeLoadingPlaceholder) : undefined}
            onChange={(e) => onNodeIdChange(e.target.value)}
          />
        </Field>
        <Field label={t(COPY.libTargetProfileLabel)}>
          <Select
            size={selectSize}
            inline={inline}
            value={profileId}
            options={profileOptions}
            placeholder={t(COPY.libProfileDefaultOption)}
            onChange={(e) => onProfileIdChange(e.target.value)}
          />
        </Field>
      </div>
      <Field label={t(COPY.libTargetCwdLabel)}>
        <DirectoryInput
          size="md"
          inline={inline}
          nodeId={nodeId || 'local'}
          resetKey={resetKey}
          placeholder={t(COPY.libTargetCwdPlaceholder)}
          value={cwd}
          onChange={onCwdChange}
        />
      </Field>
    </div>
  )
}
