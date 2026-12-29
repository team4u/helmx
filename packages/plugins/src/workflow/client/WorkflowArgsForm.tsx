/**
 * Shared launch & argument form building blocks (`WorkflowArgsForm`, `WorkflowTargetFields`, `WorkflowLaunchForm`).
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useMemo, useState, type ReactNode } from 'react'
import { Callout, Field, SegmentedControl, Select, Textarea, resolveLocalizedText } from '@helmx/ui'
import type { UiNoticeLevel } from '@helmx/protocol/browser'
import { DirectoryInput, SchemaForm } from '@helmx/plugin-client'
import type { WorkflowNotifyPolicy } from '../../contracts-types.js'
import { COPY, WORKFLOW_NOTIFY_CHOICES, WORKFLOW_NOTIFY_COPY } from './copy.js'
import { dateRuleDraftPointers, dateRulePointer, type WorkflowDateRuleDraft } from './date-rule-model.js'
import type { ArgsFormFieldSpec } from './models.js'
import { useT, useWorkflowTargetOptions, type WorkflowArgsStateResult } from './hooks.js'
import { WorkflowDateRulesEditor } from './WorkflowDateRules.js'

export type ArgsInputMode = 'form' | 'json'
export type RunTargetMode = 'standalone' | 'conversation'
export interface WorkflowArgsFormProps {
  state: WorkflowArgsStateResult; inline?: boolean; browseNodeId?: string
  governedDateFields?: ReadonlySet<string>
}

export function WorkflowArgsForm({ state, inline, browseNodeId, governedDateFields }: WorkflowArgsFormProps): ReactNode {
  const { fields, mode, onModeChange, jsonDraft, onJsonDraftChange, formValues, touched, onFieldChange, fieldErrors, error } = state
  const { locale, t } = useT()
  const [notice, setNotice] = useState<{ message: string; tone: UiNoticeLevel; body?: string }>()
  const formCopy = useMemo(() => ({ unsetLabel: resolveLocalizedText(COPY.libArgsEnumUnset, locale) }), [locale])
  const presentField = governedDateFields?.size ? (_field: ArgsFormFieldSpec, path: readonly string[]) => ({
    hidden: governedDateFields.has(dateRulePointer(path)),
  }) : undefined
  const hasFields = fields.length > 0, effectiveMode: ArgsInputMode = hasFields ? mode : 'json'

  return (
    <div className="wf-args-section flex-col gap-2">
      <div className="wf-section-head flex-between">
        <span className="trace-section-label">{t(COPY.libArgsSection)}</span>
        {hasFields ? (
          <SegmentedControl
            size="sm" aria-label={t(COPY.libArgsSection)} value={effectiveMode}
            onValueChange={(next) => onModeChange(next === 'json' ? 'json' : 'form', governedDateFields ? [...governedDateFields] : undefined)}
            items={[{ value: 'form', label: t(COPY.libArgsModeForm) }, { value: 'json', label: t(COPY.libArgsModeJson) }]}
          />
        ) : null}
      </div>
      {effectiveMode === 'form' ? (
        <SchemaForm
          className="wf-args-form-fields flex-col gap-2" fields={fields} values={formValues} touched={touched} onFieldChange={onFieldChange}
          fieldErrors={fieldErrors} size="md" inline={inline} browseNodeId={browseNodeId} locale={locale} copy={formCopy}
          presentField={presentField} onNotice={(message, tone, body) => setNotice({ message, tone, body })}
        />
      ) : (
        <div className="wf-args-json-wrap flex-col gap-1">
          {!hasFields ? <div className="text-muted">{t(COPY.libArgsNoSchemaHint)}</div> : null}
          <Textarea rows={5} mono className="wf-lib-args-input w-full" invalid={error !== undefined} placeholder={t(COPY.replayArgsPlaceholder)} value={jsonDraft} onChange={(e) => onJsonDraftChange(e.target.value)} />
        </div>
      )}
      {error ? <Callout tone="err"><span role="alert">{error}</span></Callout> : null}
      {notice && <Callout tone={notice.tone === 'error' ? 'err' : notice.tone === 'warning' ? 'warn' : notice.tone === 'success' ? 'ok' : 'info'}>
        <span role={notice.tone === 'error' ? 'alert' : 'status'}>{notice.message}{notice.body ? ` ${notice.body}` : ''}</span>
      </Callout>}
    </div>
  )
}

export interface WorkflowTargetFieldsProps {
  nodeId: string; onNodeIdChange: (next: string) => void; profileId: string; onProfileIdChange: (next: string) => void
  cwd: string; onCwdChange: (next: string) => void; showUnknownNode?: boolean; resetKey?: string; selectSize?: 'sm' | 'md'; inline?: boolean
}

export function WorkflowTargetFields({ nodeId, onNodeIdChange, profileId, onProfileIdChange, cwd, onCwdChange, showUnknownNode = false, resetKey, selectSize = 'md', inline }: WorkflowTargetFieldsProps): ReactNode {
  const { t } = useT()
  const { nodeOptions, profileOptions, nodesLoading } = useWorkflowTargetOptions(showUnknownNode ? nodeId : undefined)
  return (
    <div className="wf-target-fields flex-col gap-2">
      <div className="wf-target-grid">
        <Field label={t(COPY.libTargetNodeLabel)}>
          <Select size={selectSize} inline={inline} value={nodeId} options={nodeOptions} placeholder={nodesLoading ? t(COPY.libNodeLoadingPlaceholder) : undefined} onChange={(e) => { onNodeIdChange(e.target.value); onCwdChange('') }} />
        </Field>
        <Field label={t(COPY.libTargetProfileLabel)}>
          <Select size={selectSize} inline={inline} value={profileId} options={profileOptions} placeholder={t(COPY.libProfileDefaultOption)} onChange={(e) => onProfileIdChange(e.target.value)} />
        </Field>
      </div>
      <Field label={t(COPY.libTargetCwdLabel)}>
        <DirectoryInput size="md" inline={inline} nodeId={nodeId || 'local'} resetKey={resetKey} placeholder={t(COPY.libTargetCwdPlaceholder)} value={cwd} onChange={onCwdChange} />
      </Field>
    </div>
  )
}

function WorkflowNotifyField({ value, allowDefault, onChange }: {
  value?: WorkflowNotifyPolicy; allowDefault: boolean; onChange: (value: WorkflowNotifyPolicy | undefined) => void
}): ReactNode {
  const { t } = useT()
  const label = t(COPY.runNotifyLabel)
  const selected = value ?? (allowDefault ? 'default' : 'always')
  const hint = selected === 'default' ? COPY.runNotifyDefaultHint : WORKFLOW_NOTIFY_COPY[selected].hint
  const items = WORKFLOW_NOTIFY_CHOICES.map((policy) => ({ value: policy, label: t(WORKFLOW_NOTIFY_COPY[policy].label) }))
  return (
    <Field htmlFor={false} label={label} hint={t(hint)}>
      <SegmentedControl<WorkflowNotifyPolicy | 'default'>
        size="md" aria-label={label} value={selected}
        onValueChange={(next) => onChange(next === 'default' ? undefined : next)}
        items={allowDefault ? [{ value: 'default', label: t(COPY.runNotifyDefault) }, ...items] : items}
      />
    </Field>
  )
}

export interface WorkflowLaunchFormProps extends WorkflowTargetFieldsProps {
  argsState: WorkflowArgsStateResult; browseNodeId?: string; mode?: RunTargetMode; onModeChange?: (mode: RunTargetMode) => void
  notify?: WorkflowNotifyPolicy; allowDefaultNotify?: boolean; onNotifyChange: (value: WorkflowNotifyPolicy | undefined) => void
  conversationId?: string; onConversationIdChange?: (id: string) => void; conversationOptions?: ReadonlyArray<{ value: string; label: string }>
  conversationContent?: ReactNode; showArgsInConversation?: boolean; sectioned?: boolean
  /** 相对日期规则草稿；两者同时提供时才渲染规则编辑器。 */
  dateRules?: ReadonlyArray<WorkflowDateRuleDraft>; onDateRulesChange?: (next: WorkflowDateRuleDraft[]) => void
}

export function WorkflowLaunchForm(props: WorkflowLaunchFormProps): ReactNode {
  const { t } = useT()
  const {
    argsState, browseNodeId, mode = 'standalone', onModeChange, notify, allowDefaultNotify = false, onNotifyChange,
    conversationId = '', onConversationIdChange, conversationOptions = [], conversationContent, showArgsInConversation = true,
    sectioned = false, dateRules, onDateRulesChange, ...targetProps
  } = props
  const governedDateFields = useMemo(() => dateRuleDraftPointers(dateRules ?? []), [dateRules])
  const targetBlock = mode === 'standalone' ? (
    <>
      <WorkflowTargetFields {...targetProps} />
      <WorkflowNotifyField value={notify} allowDefault={allowDefaultNotify} onChange={onNotifyChange} />
    </>
  ) : conversationContent ?? (
    <Field label={t(COPY.libRunSelectAria)}>
      <Select
        size={targetProps.selectSize ?? 'sm'} inline={targetProps.inline} value={conversationId} options={conversationOptions}
        onChange={(e) => { onConversationIdChange?.(e.target.value); argsState.setError(undefined) }}
        placeholder={t(COPY.libRunSelectPlaceholder)} aria-label={t(COPY.libRunSelectAria)}
      />
      {conversationOptions.length === 0 ? <div className="text-muted">{t(COPY.libNoConversations)}</div> : null}
    </Field>
  )
  const modeAndTarget = onModeChange ? (
    <>
      <div className="wf-section-head flex-between">
        <span className="trace-section-label">{t(COPY.libModeLabel)}</span>
        <SegmentedControl
          size="sm" aria-label={t(COPY.libModeLabel)} value={mode}
          onValueChange={(next) => { onModeChange(next === 'conversation' ? 'conversation' : 'standalone'); argsState.setError(undefined) }}
          items={[{ value: 'standalone', label: t(COPY.libModeStandalone) }, { value: 'conversation', label: t(COPY.libModeConversation) }]}
        />
      </div>
      {targetBlock}
    </>
  ) : targetBlock
  const argsBlock = mode === 'conversation' && !showArgsInConversation ? null : (
    <WorkflowArgsForm key={targetProps.resetKey} state={argsState} inline={targetProps.inline} browseNodeId={browseNodeId ?? (targetProps.nodeId || 'local')} governedDateFields={governedDateFields} />
  )
  const dateRulesBlock = dateRules !== undefined && onDateRulesChange !== undefined
    ? <WorkflowDateRulesEditor fields={argsState.fields} drafts={dateRules} onChange={(next) => { argsState.setError(undefined); onDateRulesChange(next) }} size={targetProps.selectSize ?? 'md'} inline={targetProps.inline} />
    : null
  return sectioned
    ? (
      <>
        <div className="wf-dialog-section flex-col gap-2">{modeAndTarget}</div>
        <div className="wf-dialog-section flex-col gap-2">{argsBlock}</div>
        {dateRulesBlock ? <div className="wf-dialog-section flex-col gap-2">{dateRulesBlock}</div> : null}
      </>
    )
    : <>{modeAndTarget}{argsBlock}{dateRulesBlock}</>
}
