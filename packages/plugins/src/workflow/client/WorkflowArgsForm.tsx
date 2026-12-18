/**
 * Shared launch & argument form building blocks (`WorkflowArgsForm`, `WorkflowTargetFields`, `WorkflowLaunchForm`).
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import { useMemo, type ReactNode } from 'react'
import { Badge, Callout, Field, SegmentedControl, Select, Textarea, resolveLocalizedText } from '@helmx/ui'
import { DirectoryInput, SchemaForm, usePluginContext } from '@helmx/plugin-client'
import { COPY } from './copy.js'
import { dateRuleDraftPointers, dateRulePointer, pendingArgsState, type WorkflowDateRuleDraft } from './date-rule-model.js'
import type { ArgsFormFieldSpec } from './models.js'
import { useT, useWorkflowTargetOptions, type WorkflowArgsStateResult } from './hooks.js'
import { WorkflowDateRulesEditor } from './WorkflowDateRules.js'

export type ArgsInputMode = 'form' | 'json'
export type RunTargetMode = 'standalone' | 'conversation'
export interface WorkflowArgsFormProps {
  state: WorkflowArgsStateResult; inline?: boolean; browseNodeId?: string
  /** 被日期规则接管的字段 Pointer：控件仍可编辑，仅加标记提示运行/保存时忽略。 */
  governedDateFields?: ReadonlySet<string>
}

export function WorkflowArgsForm({ state, inline, browseNodeId, governedDateFields }: WorkflowArgsFormProps): ReactNode {
  const { fields, mode, onModeChange, jsonDraft, onJsonDraftChange, formValues, onFieldChange, fieldErrors, error } = state
  const touched = pendingArgsState(state).touched
  const ctx = usePluginContext(), { locale, t } = useT()
  const formCopy = useMemo(() => ({ unsetLabel: resolveLocalizedText(COPY.libArgsEnumUnset, locale) }), [locale])
  const presentField = useMemo(() => {
    if (governedDateFields === undefined || governedDateFields.size === 0) return undefined
    const badge = <Badge tone="neutral">{resolveLocalizedText(COPY.dateRuleFieldBadge, locale)}</Badge>
    return (field: ArgsFormFieldSpec, path: readonly string[]) =>
      governedDateFields.has(dateRulePointer(path)) ? { label: <>{field.label} {badge}</> } : {}
  }, [governedDateFields, locale])
  const hasFields = fields.length > 0, effectiveMode: ArgsInputMode = hasFields ? mode : 'json'

  return (
    <div className="wf-args-section flex-col gap-2">
      <div className="wf-section-head flex-between">
        <span className="trace-section-label">{t(COPY.libArgsSection)}</span>
        {hasFields ? (
          <SegmentedControl
            size="sm" aria-label={t(COPY.libArgsSection)} value={effectiveMode}
            onValueChange={(next) => onModeChange(next === 'json' ? 'json' : 'form')}
            items={[{ value: 'form', label: t(COPY.libArgsModeForm) }, { value: 'json', label: t(COPY.libArgsModeJson) }]}
          />
        ) : null}
      </div>
      {effectiveMode === 'form' ? (
        <SchemaForm
          className="wf-args-form-fields flex-col gap-2" fields={fields} values={formValues} onFieldChange={onFieldChange} {...(touched !== undefined ? { touched } : {})}
          fieldErrors={fieldErrors} size="md" inline={inline} browseNodeId={browseNodeId} locale={locale} copy={formCopy}
          presentField={presentField} onNotice={(message, tone) => ctx.notify(message, tone)}
        />
      ) : (
        <div className="wf-args-json-wrap flex-col gap-1">
          {!hasFields ? <div className="text-muted">{t(COPY.libArgsNoSchemaHint)}</div> : null}
          <Textarea rows={5} mono className="wf-lib-args-input w-full" invalid={error !== undefined} placeholder={t(COPY.replayArgsPlaceholder)} value={jsonDraft} onChange={(e) => onJsonDraftChange(e.target.value)} />
        </div>
      )}
      {error ? <Callout tone="err">{error}</Callout> : null}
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
          <Select size={selectSize} inline={inline} value={nodeId} options={nodeOptions} placeholder={nodesLoading ? t(COPY.libNodeLoadingPlaceholder) : undefined} onChange={(e) => onNodeIdChange(e.target.value)} />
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

export interface WorkflowLaunchFormProps extends WorkflowTargetFieldsProps {
  argsState: WorkflowArgsStateResult; browseNodeId?: string; mode?: RunTargetMode; onModeChange?: (mode: RunTargetMode) => void
  conversationId?: string; onConversationIdChange?: (id: string) => void; conversationOptions?: ReadonlyArray<{ value: string; label: string }>; sectioned?: boolean
  /** 相对日期规则草稿；两者同时提供时才渲染规则编辑器。 */
  dateRules?: ReadonlyArray<WorkflowDateRuleDraft>; onDateRulesChange?: (next: WorkflowDateRuleDraft[]) => void
}

export function WorkflowLaunchForm(props: WorkflowLaunchFormProps): ReactNode {
  const { t } = useT()
  const { argsState, browseNodeId, mode = 'standalone', onModeChange, conversationId = '', onConversationIdChange, conversationOptions = [], sectioned = false, dateRules, onDateRulesChange, ...targetProps } = props
  const governedDateFields = useMemo(() => dateRuleDraftPointers(dateRules ?? []), [dateRules])
  const targetBlock = mode === 'standalone' ? <WorkflowTargetFields {...targetProps} /> : (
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
  const argsBlock = (
    <WorkflowArgsForm state={argsState} inline={targetProps.inline} browseNodeId={browseNodeId ?? (targetProps.nodeId || 'local')} governedDateFields={governedDateFields} />
  )
  const dateRulesBlock = dateRules !== undefined && onDateRulesChange !== undefined
    ? <WorkflowDateRulesEditor fields={argsState.fields} drafts={dateRules} onChange={onDateRulesChange} size={targetProps.selectSize ?? 'md'} inline={targetProps.inline} />
    : null
  return sectioned
    ? (
      <>
        <div className="wf-drawer-section flex-col gap-2">{modeAndTarget}</div>
        <div className="wf-drawer-section flex-col gap-2">{argsBlock}</div>
        {dateRulesBlock ? <div className="wf-drawer-section flex-col gap-2">{dateRulesBlock}</div> : null}
      </>
    )
    : <>{modeAndTarget}{argsBlock}{dateRulesBlock}</>
}
