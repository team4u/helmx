/**
 * Relative date-rule editor shared by the workflow launch drawer and the preset drawer
 * (`WorkflowDateRulesEditor`). Renders only when the args schema declares at least two
 * `format: date` fields. Exports only React components and TS types (Fast Refresh compliant).
 */
import { useMemo, type ReactNode } from 'react'
import { Button, Field, IconButton, Input, Select, Stack, resolveLocalizedText, type HelmxLocale } from '@helmx/ui'
import { SchemaFieldControl } from '@helmx/plugin-client'
import type { ArgsFormFieldSpec } from './models.js'
import { COPY, DATE_RULE_PRESET_COPY } from './copy.js'
import { useT } from './hooks.js'
import {
  WORKFLOW_DATE_RULE_PRESETS, collectWorkflowDateFields, createDateRuleDraft, dateRuleDraftPointers, dateRuleEndpointOptions,
  type DateRuleOption, type WorkflowDateField, type WorkflowDateRuleDraft, type WorkflowDateRulePreset,
} from './date-rule-model.js'

export interface WorkflowDateRulesEditorProps {
  /** Args form field tree; eligible `format: date` fields are derived from it. */
  fields: ReadonlyArray<ArgsFormFieldSpec>
  drafts: ReadonlyArray<WorkflowDateRuleDraft>
  onChange: (next: WorkflowDateRuleDraft[]) => void
  size?: 'sm' | 'md'
  inline?: boolean
}

const presetOptionsFor = (locale: HelmxLocale): DateRuleOption[] =>
  WORKFLOW_DATE_RULE_PRESETS.map((preset) => ({ value: preset, label: resolveLocalizedText(DATE_RULE_PRESET_COPY[preset], locale) }))

export function WorkflowDateRulesEditor({ fields, drafts, onChange, size = 'md', inline }: WorkflowDateRulesEditorProps): ReactNode {
  const { locale, t } = useT()
  const dateFields = useMemo(() => collectWorkflowDateFields(fields), [fields])
  const presetOptions = useMemo(() => presetOptionsFor(locale), [locale])
  const missingLabel = t(COPY.dateRuleMissing)
  if (dateFields.length < 2) return null
  const taken = dateRuleDraftPointers(drafts)
  return (
    <div className="wf-date-rules flex-col gap-2" data-date-rule-count={drafts.length}>
      <div className="wf-section-head flex-between">
        <span className="trace-section-label">{t(COPY.dateRulesSection)}</span>
        {dateFields.length - taken.size >= 2 ? (
          <Button variant="ghost" size="xs" icon="plus" onClick={() => onChange([...drafts, createDateRuleDraft(dateFields, taken, drafts[0]?.timezone)])}>{t(COPY.dateRulesAdd)}</Button>
        ) : null}
      </div>
      <div className="text-muted">{t(COPY.dateRulesHint)}</div>
      {drafts.length === 0 ? <div className="text-muted">{t(COPY.dateRulesNone)}</div> : null}
      {drafts.map((draft, index) => (
        <WorkflowDateRuleRow
          key={index} draft={draft} index={index} dateFields={dateFields} drafts={drafts} presetOptions={presetOptions} missingLabel={missingLabel}
          size={size} inline={inline} locale={locale}
          onChange={(patch) => onChange(drafts.map((d, i) => (i === index ? { ...d, ...patch } : d)))}
          onRemove={() => onChange(drafts.filter((_, i) => i !== index))}
        />
      ))}
    </div>
  )
}

interface WorkflowDateRuleRowProps {
  draft: WorkflowDateRuleDraft; index: number; dateFields: ReadonlyArray<WorkflowDateField>; drafts: ReadonlyArray<WorkflowDateRuleDraft>
  presetOptions: ReadonlyArray<DateRuleOption>; missingLabel: string; size: 'sm' | 'md'; inline?: boolean; locale: HelmxLocale
  onChange: (patch: Partial<WorkflowDateRuleDraft>) => void; onRemove: () => void
}

function WorkflowDateRuleRow({ draft, index, dateFields, drafts, presetOptions, missingLabel, size, inline, locale, onChange, onRemove }: WorkflowDateRuleRowProps): ReactNode {
  const { t } = useT()
  const startOptions = dateRuleEndpointOptions(dateFields, drafts, index, 'start', missingLabel)
  const endOptions = dateRuleEndpointOptions(dateFields, drafts, index, 'end', missingLabel)
  return (
    <Stack gap="sm" className="wf-date-rule" data-date-rule-index={index}>
      <Field label={t(COPY.dateRuleRange)} htmlFor={false}>
        <Stack direction="horizontal" gap="xs" align="center">
          <Select
            size={size} inline={inline} className="flex-1" aria-label={t(COPY.dateRuleRange)} value={draft.preset} options={presetOptions}
            onChange={(e) => onChange({ preset: e.target.value as WorkflowDateRulePreset })}
          />
          {draft.preset === 'lastNDays' ? (
            <Input size={size} type="number" min={1} step={1} htmlSize={4} suffix={t(COPY.dateRuleDaysSuffix)} aria-label={t(COPY.dateRuleDays)} value={draft.days}
              onChange={(e) => onChange({ days: e.target.value })} />
          ) : null}
          <IconButton size={size} icon="x" label={`${t(COPY.dateRuleRemove)} ${index + 1}`} onClick={onRemove} />
        </Stack>
      </Field>
      <div className="wf-target-grid">
        <Field label={t(COPY.dateRuleStart)}>
          <Select size={size} inline={inline} value={draft.start} options={startOptions} placeholder={t(COPY.dateRulePickField)} aria-label={t(COPY.dateRuleStart)}
            onChange={(e) => onChange({ start: e.target.value })} />
        </Field>
        <Field label={t(COPY.dateRuleEnd)}>
          <Select size={size} inline={inline} value={draft.end} options={endOptions} placeholder={t(COPY.dateRulePickField)} aria-label={t(COPY.dateRuleEnd)}
            onChange={(e) => onChange({ end: e.target.value })} />
        </Field>
      </div>
      <Field label={t(COPY.dateRuleTimezone)}>
        <SchemaFieldControl
          spec={{ kind: 'timezone' }} size={size} inline={inline} locale={locale} value={draft.timezone} ariaLabel={t(COPY.dateRuleTimezone)}
          onChange={(next) => { if (typeof next === 'string') onChange({ timezone: next }) }}
        />
      </Field>
    </Stack>
  )
}
