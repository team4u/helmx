/**
 * Shared JSON Schema form component (`<SchemaForm />`) rendering `<Field>` + `<SchemaFieldControl />` rows.
 * Exports only the component and its TypeScript props type (Fast Refresh compliant).
 */
import React, { useEffect, useRef, useState, type ReactNode } from 'react'
import { readSchemaValuePath, type HelmxLocale, type UiNoticeLevel } from '@helmx/protocol/browser'
import { Button, ErrorText, Field, HelperText, IconButton, Input, isImeComposingEvent, ScreenSection, Stack } from '@helmx/ui'
import { usePluginLocale } from '../i18n.js'
import { useResolvedCopy } from '../internal/hooks.js'
import { ResolvedSchemaFieldControl } from './SchemaFieldControl.js'
import { SCHEMA_FIELD_COPY, type SchemaFieldControlCopyOverride } from './schema-field-model.js'
import {
  MAX_SCHEMA_FORM_ROWS, SCHEMA_FORM_COPY, emptySchemaFormDraft, schemaFormThinkingLevelFields, schemaRowPaths, isStructuredField, isStructuredDraft, resolveSchemaFieldPlaceholder, schemaFormFieldError, visibleSchemaField, schemaFormPath, schemaFormRangeEndpoints, toSchemaFieldSpec,
  type SchemaFormCopy, type SchemaFormDraftValue, type SchemaFormFieldSpec, type SchemaFormRow,
} from './schema-form-model.js'

type LinkedFieldEdit = readonly [key: string, value: SchemaFormDraftValue | undefined]
type ChangeField = (key: string, value: SchemaFormDraftValue | undefined, linked?: LinkedFieldEdit) => void

export interface SchemaFormProps {
  id?: string
  fields: ReadonlyArray<SchemaFormFieldSpec>
  values: Readonly<Record<string, SchemaFormDraftValue | undefined>>
  touched?: Readonly<Record<string, boolean>>
  onFieldChange: (key: string, value: SchemaFormDraftValue | undefined) => void
  presentField?: (field: SchemaFormFieldSpec, path: readonly string[]) => { label?: ReactNode; actions?: ReactNode; hidden?: boolean; id?: string; error?: string }
  maxRows?: number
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
  onNotice?: (message: string, tone: UiNoticeLevel, body?: string) => void
}

function focusFirstInvalidControl(container: HTMLElement | null): void {
  const candidates = container?.querySelectorAll<HTMLElement>('[aria-invalid="true"], [data-invalid="true"], [data-schema-form-error]') ?? []
  for (const candidate of candidates) {
    if (candidate.closest(':disabled, [aria-disabled="true"], [hidden], [inert], [aria-hidden="true"]') !== null) continue
    candidate.focus({ preventScroll: true })
    if (candidate.ownerDocument.activeElement !== candidate) continue
    candidate.scrollIntoView?.({ block: 'nearest' })
    return
  }
}

function shouldRevealErrors(
  previous: { errorKeys: readonly string[]; submitFocusTick: number },
  errorKeys: readonly string[],
  submitFocusTick: number,
): boolean {
  return errorKeys.length > 0 && (previous.submitFocusTick !== submitFocusTick ||
    errorKeys.some((path) => !previous.errorKeys.includes(path)))
}

function SchemaFormGroup({ title, actions, collapsed, errorKeys, submitFocusTick, containsErrors, children }: {
  title: ReactNode; actions?: ReactNode; collapsed?: boolean; errorKeys: readonly string[]
  submitFocusTick: number; containsErrors: string; children: ReactNode
}) {
  const [disclosure, setDisclosure] = useState({ open: !collapsed || errorKeys.length > 0, errorKeys, submitFocusTick })
  if (disclosure.submitFocusTick !== submitFocusTick || disclosure.errorKeys.length !== errorKeys.length ||
      errorKeys.some((path, index) => path !== disclosure.errorKeys[index])) {
    const reveal = shouldRevealErrors(disclosure, errorKeys, submitFocusTick)
    setDisclosure({ open: disclosure.open || reveal, errorKeys, submitFocusTick })
  }
  return <ScreenSection collapsible open={disclosure.open} onOpenChange={(open) => setDisclosure({ ...disclosure, open })}
    title={title} titleExtra={actions} count={!disclosure.open && errorKeys.length > 0 ? containsErrors : undefined} rule>{children}</ScreenSection>
}

function linkedBrowseNode(values: SchemaFormProps['values'], fields: SchemaFormProps['fields'], path: readonly string[], ref: string) {
  const relative = ref.startsWith('./')
  const parts = readSchemaValuePath(relative ? ref.slice(1) : ref)
  if (!parts) return
  const [key, ...rest] = relative ? [...path.slice(0, -1), ...parts] : parts
  if (key === undefined) return
  let field = fields.find(spec => spec.key === key)
  let value = Object.hasOwn(values, key) ? values[key] : undefined
  for (const part of rest) {
    if (value === undefined && field?.required && field.kind === 'object') value = emptySchemaFormDraft(field)
    if (!isStructuredDraft(value)) return
    if (value.kind === 'object') {
      field = field?.fields?.find(spec => spec.key === part)
      value = Object.hasOwn(value.values, part) ? value.values[part] : undefined
    } else {
      field = field?.item
      value = value.kind === 'array' ? (/^(0|[1-9]\d*)$/.test(part) ? value.rows[Number(part)]?.value : undefined)
        : value.rows.find(row => row.name === part)?.value
    }
  }
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

function countRows(values: SchemaFormProps['values']): number {
  let count = 0
  for (const value of Object.values(values)) {
    if (!isStructuredDraft(value)) continue
    if (value.kind === 'object') count += countRows(value.values)
    else for (const row of value.rows) count += 1 + countRows({ row: row.value })
  }
  return count
}

export function SchemaForm({
  id, fields, values, touched, onFieldChange, presentField, onSubmit, fieldErrors, disabled = false, inline, maxRows = MAX_SCHEMA_FORM_ROWS,
  size = 'md', browseNodeId, locale: localeProp, copy: copyOverride, fieldCopy: fieldCopyOverride, className, onNotice,
}: SchemaFormProps): React.JSX.Element {
  const hostLocale = usePluginLocale()
  const locale = localeProp ?? hostLocale
  const formCopy = useResolvedCopy(SCHEMA_FORM_COPY, locale, copyOverride)
  const fieldCopy = useResolvedCopy(SCHEMA_FIELD_COPY, locale, fieldCopyOverride)

  const stackRef = useRef<HTMLDivElement | null>(null)
  const [submitFocusTick, setSubmitFocusTick] = useState(0)
  const renderedErrors: string[] = []
  const lastFocus = useRef({ errorKeys: [] as string[], submitFocusTick: 0 })

  useEffect(() => {
    if (disabled) return
    const reveal = shouldRevealErrors(lastFocus.current, renderedErrors, submitFocusTick)
    lastFocus.current = { errorKeys: renderedErrors, submitFocusTick }
    if (reveal) focusFirstInvalidControl(stackRef.current)
  }, [disabled, renderedErrors, submitFocusTick])

  const rowTotal = countRows(values)
  const renderField = (spec: SchemaFormFieldSpec, path: readonly string[], parent: string, value: SchemaFormDraftValue | undefined, change: (next: SchemaFormDraftValue | undefined, linked?: LinkedFieldEdit) => void, row = false, labelFallback?: string, siblings = values, siblingTouched = touched): ReactNode => {
    const field = visibleSchemaField(spec, siblings, siblingTouched)
    if (!field) return null
    const pointer = schemaFormPath(parent, field.key)
    const presentation = row ? undefined : presentField?.(field, path)
    if (presentation?.hidden) return null
    const levelField = row ? undefined : field.thinkingLevelField
    const levelDraft = levelField === undefined ? undefined : siblings[levelField]
    const level = field.thinkingLevelOptions?.find(option => option.value === levelDraft)?.raw ?? levelDraft
    const message = presentation?.error ??
      (row ? fieldErrors?.[parent] : schemaFormFieldError(fieldErrors, parent, field.key)) ??
      (levelField === undefined ? undefined : schemaFormFieldError(fieldErrors, parent, levelField))
    const error = message?.trim() ? message : undefined
    const fieldPath = row ? parent : pointer
    const firstError = renderedErrors.length
    if (error !== undefined) renderedErrors.push(JSON.stringify([fieldPath, error]))
    const defaultLabel = labelFallback !== undefined && field.label === field.key ? labelFallback : field.label
    const label = presentation?.label ?? defaultLabel
    if (isStructuredField(field)) {
      const isPresent = isStructuredDraft(value)
      const draft = isPresent ? value : emptySchemaFormDraft(field)
      const hasRemove = isPresent && !field.required && presentation?.actions === undefined
      const showContents = isPresent || field.required
      const actions = <span className="flex-row-sm">
        {presentation?.actions}
        {!isPresent && <Button size="xs" icon="plus" disabled={disabled} onClick={() => change(draft)}>{formCopy.add}</Button>}
        {hasRemove && <IconButton size="xs" icon="x" disabled={disabled} label={`${formCopy.remove} ${field.label}`} onClick={() => change(undefined)} />}
      </span>
      if (!isStructuredDraft(draft)) return null
      const range = schemaFormRangeEndpoints(field)
      const contents = showContents && (draft.kind === 'object' ? renderFields(field.fields ?? [], path, fieldPath, draft.values, (key, next, linked) => {
        const values = { ...draft.values }
        const touched = { ...draft.touched }
        for (const [field, value] of linked === undefined ? [[key, next]] as const : [[key, next], linked] as const) {
          if (value === undefined) delete values[field]
          else values[field] = value
          touched[field] = true
        }
        change({ ...draft, values, touched })
      }, range, draft.touched) : renderRows(field, draft, path, fieldPath, change))
      return <SchemaFormGroup key={fieldPath} title={label} actions={actions} collapsed={field.collapsed}
        errorKeys={renderedErrors.slice(firstError)} submitFocusTick={submitFocusTick} containsErrors={formCopy.containsErrors}>
        <Stack gap="sm">
          {field.description && <HelperText>{field.description}</HelperText>}
          {error && <ErrorText tabIndex={-1} data-schema-form-error>{error}</ErrorText>}
          {contents}
        </Stack>
      </SchemaFormGroup>
    }
    const pathField = field.kind === 'file' || field.kind === 'directory'
    const node = !pathField || field.nodeRef === undefined ? browseNodeId : linkedBrowseNode(values, fields, path, field.nodeRef)
    const browseDisabledReason = pathField && field.nodeRef !== undefined && node === undefined ? formCopy.browseNodeRequired : undefined
    const control = <ResolvedSchemaFieldControl
      spec={toSchemaFieldSpec(field, formCopy.unsetLabel, node)} id={presentation?.id}
      value={isStructuredDraft(value) ? undefined : value} onChange={(next) => {
        const clear = next === '' && (field.widget === 'month' || field.widget === 'timezone' || ['model', 'node', 'profile', 'conversation'].includes(field.kind) || ['date', 'date-time', 'time', 'uri', 'email'].includes(field.format ?? ''))
        change(clear ? undefined : next)
      }}
      modelThinking={levelField === undefined ? undefined : {
        level: typeof level === 'string' ? level : undefined,
        allowedLevels: field.thinkingLevelOptions?.map(option => String(option.raw)),
        onChange: (model, nextLevel) => {
          const choice = field.thinkingLevelOptions?.find(option => option.raw === nextLevel)?.value
          change(model || undefined, [levelField, choice ?? nextLevel ?? undefined])
        },
      }}
      ariaLabel={defaultLabel} placeholder={resolveSchemaFieldPlaceholder(field, formCopy.unsetLabel, formCopy.jsonPlaceholder)}
      size={size} invalid={error !== undefined} disabled={disabled} inline={inline}
      browseNodeId={node} browseDisabledReason={browseDisabledReason} locale={locale} copy={fieldCopy} onNotice={onNotice}
    />
    return (
      <Field key={fieldPath} label={label} htmlFor={field.kind === 'boolean' ? false : presentation?.id} hint={field.kind === 'boolean' ? undefined : field.description}
        required={field.required} error={error}>
        {presentation?.actions === undefined ? control : <div className="flex-row-sm min-w-0">{control}{presentation.actions}</div>}
      </Field>
    )
  }

  const renderRows = (field: SchemaFormFieldSpec, draft: Extract<SchemaFormDraftValue, { kind: 'array' | 'dictionary' }>, path: readonly string[], pointer: string, change: (next: SchemaFormDraftValue) => void) => {
    const item = field.item
    if (item === undefined) return null
    const { rows } = draft
    const changeRows = (next: SchemaFormRow[]) => change({ ...draft, rows: next })
    const moveRow = (index: number, next: number) => {
      const ordered = [...rows]
      ordered[index] = rows[next]!
      ordered[next] = rows[index]!
      changeRows(ordered)
    }
    const dictionary = draft.kind === 'dictionary'
    const locate = schemaRowPaths(pointer, draft.kind, field.label)
    return <Stack gap="sm">
      {rows.map((entry, index) => {
        const { name, path: rowPath, invalid, label, key } = locate(index, entry)
        const rowTitle = dictionary ? formCopy.entryValue : label
        const keyError = invalid ? fieldErrors?.[rowPath] : undefined
        const update = (next: SchemaFormRow) => changeRows(rows.map((candidate) => candidate.id === entry.id ? next : candidate))
        return <Stack key={entry.id} gap="xs">
          <div className="flex-row-sm">
            {dictionary && <Input size={size} value={name} disabled={disabled} invalid={keyError !== undefined}
              placeholder={formCopy.entryKey} aria-label={`${formCopy.entryKey} ${index + 1}`} onChange={(event) => update({ ...entry, name: event.target.value })} />}
            {!dictionary && rows.length > 1 && <>
              <IconButton size="xs" icon="arrow-up" label={`${formCopy.moveUp} ${rowTitle}`} disabled={disabled || index === 0} onClick={() => moveRow(index, index - 1)} />
              <IconButton size="xs" icon="arrow-down" label={`${formCopy.moveDown} ${rowTitle}`} disabled={disabled || index === rows.length - 1} onClick={() => moveRow(index, index + 1)} />
            </>}
            <IconButton size="xs" icon="x" label={`${formCopy.remove} ${rowTitle} (${index + 1})`} disabled={disabled} onClick={() => changeRows(rows.filter((candidate) => candidate.id !== entry.id))} />
          </div>
          {renderField({ ...item, label: rowTitle }, [...path, key], rowPath, entry.value, (next) => {
            if (next !== undefined) update({ ...entry, value: next })
          }, true)}
        </Stack>
      })}
      <div><Button size={size} icon="plus" disabled={disabled || rows.length >= (field.maxItems ?? MAX_SCHEMA_FORM_ROWS) || rowTotal >= maxRows} onClick={() => {
        const id = rows.reduce((next, row) => Math.max(next, row.id + 1), 0)
        changeRows([...rows, { id, name: dictionary ? '' : undefined, value: emptySchemaFormDraft(item) }])
      }}>{formCopy.add}</Button></div>
    </Stack>
  }

  const renderFields = (
    specs: SchemaFormProps['fields'], path: readonly string[], parent: string, drafts: SchemaFormProps['values'],
    change: ChangeField, range?: ReturnType<typeof schemaFormRangeEndpoints>, groupTouched = touched,
  ): ReactNode => {
    const linkedThinking = schemaFormThinkingLevelFields(specs)
    const render = (field: SchemaFormFieldSpec, labelFallback?: string) =>
      renderField(field, [...path, field.key], parent, drafts[field.key], (next, linked) => change(field.key, next, linked), false, labelFallback, drafts, groupTouched)
    const start = range === undefined ? null : render(range.start, formCopy.rangeStart)
    const end = range === undefined ? null : render(range.end, formCopy.rangeEnd)
    const regular: ReactNode[] = []
    const advanced: SchemaFormFieldSpec[] = []
    for (const field of specs) {
      if (field === range?.start || field === range?.end || linkedThinking.has(field.key)) continue
      if (field.collapsed && !isStructuredField(field)) advanced.push(field)
      else regular.push(render(field))
    }
    const firstAdvancedError = renderedErrors.length
    const advancedFields = advanced.map((field) => render(field)).filter((node) => node !== null)
    return <>
      {(start !== null || end !== null) && <Stack className="helmx-field-pair" direction="horizontal" gap="sm" align="start" wrap>{start}{end}</Stack>}
      {regular}
      {advancedFields.length > 0 && <SchemaFormGroup title={formCopy.advancedParameters} collapsed errorKeys={renderedErrors.slice(firstAdvancedError)}
        submitFocusTick={submitFocusTick} containsErrors={formCopy.containsErrors}><Stack gap="sm">{advancedFields}</Stack></SchemaFormGroup>}
    </>
  }

  const content = (
    <Stack ref={stackRef} gap="md" className={className}>
      {rowTotal > maxRows ? <ErrorText>{formCopy.fieldMaxItemsMany.replace('{label}', formCopy.jsonPlaceholder).replace('{maxItems}', String(maxRows))}</ErrorText>
        : renderFields(fields, [], '', values, (key, next, linked) => {
          onFieldChange(key, next)
          if (linked) onFieldChange(...linked)
        })}
    </Stack>
  )

  if (!onSubmit) return content
  const submit = () => {
    if (disabled) return
    setSubmitFocusTick(previous => previous + 1)
    onSubmit()
  }
  return (
    <form id={id} noValidate onSubmit={event => { event.preventDefault(); submit() }} onKeyDown={event => {
      if (disabled || event.defaultPrevented || event.key !== 'Enter' || !event.metaKey && !event.ctrlKey ||
          event.altKey || event.shiftKey || isImeComposingEvent(event)) return
      event.preventDefault()
      event.stopPropagation()
      submit()
    }}>
      {content}
    </form>
  )
}
