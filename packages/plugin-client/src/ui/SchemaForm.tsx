/**
 * Shared JSON Schema form component (`<SchemaForm />`) rendering `<Field>` + `<SchemaFieldControl />` rows.
 * Exports only the component and its TypeScript props type (Fast Refresh compliant).
 */
import React, { useEffect, useRef, useState, type ReactNode } from 'react'
import { readSchemaValuePath, type HelmxLocale, type UiNoticeLevel } from '@helmx/protocol/browser'
import { Button, ErrorText, Field, HelperText, IconButton, Input, isImeComposingEvent, ScreenSection, Stack } from '@helmx/ui'
import { usePluginLocale } from '../i18n.js'
import { useResolvedCopy } from '../internal/hooks.js'
import { SchemaFieldControl } from './SchemaFieldControl.js'
import { SCHEMA_FIELD_COPY, type SchemaFieldControlCopyOverride } from './schema-field-model.js'
import {
  MAX_SCHEMA_FORM_ROWS, SCHEMA_FORM_COPY, emptySchemaFormDraft, isSchemaFormKey, isStructuredDraft, resolveSchemaFieldPlaceholder, schemaFormFieldError, schemaFormFieldState, schemaFormPath, toSchemaFieldSpec,
  type SchemaFormCopy, type SchemaFormDraftValue, type SchemaFormFieldSpec, type SchemaFormRow,
} from './schema-form-model.js'
import { schemaFormRangeEndpoints } from './schema-form-range.js'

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

function valueAt(values: SchemaFormProps['values'], fields: SchemaFormProps['fields'], path: readonly string[]): SchemaFormDraftValue | undefined {
  const [key, ...rest] = path
  if (key === undefined) return undefined
  let field = fields.find((spec) => spec.key === key)
  let current = Object.hasOwn(values, key) ? values[key] : undefined
  for (const part of rest) {
    if (current === undefined && field?.required && field.kind === 'object') current = emptySchemaFormDraft(field)
    if (!isStructuredDraft(current)) return undefined
    if (current.kind === 'object') {
      field = field?.fields?.find((spec) => spec.key === part)
      current = Object.hasOwn(current.values, part) ? current.values[part] : undefined
    } else {
      field = field?.item
      current = current.kind === 'array' ? (/^(0|[1-9]\d*)$/.test(part) ? current.rows[Number(part)]?.value : undefined)
        : current.rows.find((row) => row.name === part)?.value
    }
  }
  return current
}

function linkedBrowseNode(values: SchemaFormProps['values'], fields: SchemaFormProps['fields'], path: readonly string[], ref: string): string | undefined {
  const relative = ref.startsWith('./')
  const segments = readSchemaValuePath(relative ? ref.slice(1) : ref)
  if (segments === undefined) return undefined
  const value = valueAt(values, fields, relative ? [...path.slice(0, -1), ...segments] : segments)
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

  const triggerSubmit = (): void => {
    if (disabled || onSubmit === undefined) return
    setSubmitFocusTick((prev) => prev + 1)
    onSubmit()
  }

  const rowTotal = countRows(values)
  const renderField = (spec: SchemaFormFieldSpec, path: readonly string[], parent: string, value: SchemaFormDraftValue | undefined, change: (next: SchemaFormDraftValue | undefined) => void, row = false, labelFallback?: string, siblings = values, siblingTouched = touched): ReactNode => {
    const state = schemaFormFieldState(spec, siblings, siblingTouched)
    if (state.hidden) return null
    const field = state.required === spec.required ? spec : { ...spec, required: state.required }
    const pointer = schemaFormPath(parent, field.key)
    const presentation = row ? undefined : presentField?.(field, path)
    if (presentation?.hidden) return null
    const message = presentation?.error ?? (row ? fieldErrors?.[parent] : schemaFormFieldError(fieldErrors, parent, field.key))
    const error = message?.trim() ? message : undefined
    const fieldPath = row ? parent : pointer
    const firstError = renderedErrors.length
    if (error !== undefined) renderedErrors.push(JSON.stringify([fieldPath, error]))
    const defaultLabel = labelFallback !== undefined && field.label === field.key ? labelFallback : field.label
    const label = presentation?.label ?? defaultLabel
    const initializing = field.kind === 'object' || field.kind === 'array' || field.kind === 'dictionary'
    if (initializing) {
      const isPresent = isStructuredDraft(value)
      const draft = isPresent ? value : emptySchemaFormDraft(field)
      const hasRemove = isPresent && !field.required && presentation?.actions === undefined
      const showAdd = !isPresent
      const showContents = isPresent || field.required
      const actions = <span className="flex-row-sm">
        {presentation?.actions}
        {showAdd && <Button size="xs" icon="plus" disabled={disabled} onClick={() => change(draft)}>{formCopy.add}</Button>}
        {hasRemove && <IconButton size="xs" icon="x" disabled={disabled} label={`${formCopy.remove} ${field.label}`} onClick={() => change(undefined)} />}
      </span>
      if (!isStructuredDraft(draft)) return null
      const range = schemaFormRangeEndpoints(field)
      const contents = showContents && (draft.kind === 'object' ? renderFields(field.fields ?? [], path, fieldPath, draft.values, (key, next) => {
        const values = { ...draft.values }
        if (next === undefined) delete values[key]
        else values[key] = next
        change({ ...draft, values, touched: { ...draft.touched, [key]: true } })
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
    const control = <SchemaFieldControl
      spec={toSchemaFieldSpec(field, formCopy.unsetLabel, node)} id={presentation?.id}
      value={isStructuredDraft(value) ? undefined : value} onChange={(next) => {
        const clear = next === '' && (field.widget === 'month' || field.widget === 'timezone' || ['model', 'node', 'profile', 'conversation'].includes(field.kind) || ['date', 'date-time', 'time', 'uri', 'email'].includes(field.format ?? ''))
        change(clear ? undefined : next)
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
    const seenKeys = new Set<string>()
    return <Stack gap="sm">
      {rows.map((entry, index) => {
        const name = entry.name ?? ''
        const rowTitle = draft.kind === 'dictionary' ? formCopy.entryValue : `${field.label} ${index + 1}`
        const dictionary = draft.kind === 'dictionary'
        const validName = dictionary && isSchemaFormKey(name) && !seenKeys.has(name)
        if (validName) seenKeys.add(name)
        const rowPath = schemaFormPath(pointer, validName ? name : index)
        const keyError = dictionary && !validName ? fieldErrors?.[rowPath] : undefined
        const update = (next: SchemaFormRow) => changeRows(rows.map((candidate) => candidate.id === entry.id ? next : candidate))
        return <Stack key={entry.id} gap="xs">
          <div className="flex-row-sm">
            {dictionary && <Input size={size} value={name} disabled={disabled} invalid={keyError !== undefined}
              placeholder={formCopy.entryKey} aria-label={`${formCopy.entryKey} ${index + 1}`} onChange={(event) => update({ ...entry, name: event.target.value })} />}
            {draft.kind === 'array' && rows.length > 1 && <>
              <IconButton size="xs" icon="arrow-up" label={`${formCopy.moveUp} ${rowTitle}`} disabled={disabled || index === 0} onClick={() => moveRow(index, index - 1)} />
              <IconButton size="xs" icon="arrow-down" label={`${formCopy.moveDown} ${rowTitle}`} disabled={disabled || index === rows.length - 1} onClick={() => moveRow(index, index + 1)} />
            </>}
            <IconButton size="xs" icon="x" label={`${formCopy.remove} ${rowTitle} (${index + 1})`} disabled={disabled} onClick={() => changeRows(rows.filter((candidate) => candidate.id !== entry.id))} />
          </div>
          {renderField({ ...item, label: rowTitle }, [...path, draft.kind === 'array' ? String(index) : name], rowPath, entry.value, (next) => {
            if (next !== undefined) update({ ...entry, value: next })
          }, true)}
        </Stack>
      })}
      <div><Button size={size} icon="plus" disabled={disabled || rows.length >= (field.maxItems ?? MAX_SCHEMA_FORM_ROWS) || rowTotal >= maxRows} onClick={() => {
        const id = rows.reduce((next, row) => Math.max(next, row.id + 1), 0)
        changeRows([...rows, { id, name: draft.kind === 'dictionary' ? '' : undefined, value: emptySchemaFormDraft(item) }])
      }}>{formCopy.add}</Button></div>
    </Stack>
  }

  const renderFields = (
    specs: SchemaFormProps['fields'], path: readonly string[], parent: string, drafts: SchemaFormProps['values'],
    change: SchemaFormProps['onFieldChange'], range?: ReturnType<typeof schemaFormRangeEndpoints>, groupTouched = touched,
  ): ReactNode => {
    const render = (field: SchemaFormFieldSpec, labelFallback?: string) =>
      renderField(field, [...path, field.key], parent, drafts[field.key], (next) => change(field.key, next), false, labelFallback, drafts, groupTouched)
    const start = range === undefined ? null : render(range.start, formCopy.rangeStart)
    const end = range === undefined ? null : render(range.end, formCopy.rangeEnd)
    const regular: ReactNode[] = []
    const advanced: SchemaFormFieldSpec[] = []
    for (const field of specs) {
      if (field === range?.start || field === range?.end) continue
      if (field.collapsed && field.kind !== 'object' && field.kind !== 'array' && field.kind !== 'dictionary') advanced.push(field)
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
        : renderFields(fields, [], '', values, onFieldChange)}
    </Stack>
  )

  if (onSubmit !== undefined) {
    return (
      <form
        id={id} noValidate
        onSubmit={(event) => { event.preventDefault(); triggerSubmit() }}
        onKeyDown={(event) => {
          if (event.defaultPrevented || disabled || isImeComposingEvent(event)) return
          if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key === 'Enter') {
            event.preventDefault(); event.stopPropagation(); triggerSubmit()
          }
        }}
      >
        {content}
      </form>
    )
  }

  return content
}
