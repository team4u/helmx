/**
 * Shared schema-driven field control (`<SchemaFieldControl />`).
 * Host catalog subscriptions stay isolated in leaf subcomponents so SSR outside
 * `<PluginClientHostContext.Provider>` never crashes. Fast Refresh compliant.
 */
import React, { useContext, useId, useMemo, useState } from 'react'
import type { HelmxLocale, UiNoticeLevel } from '@helmx/protocol/browser'
import { Badge, Button, IconButton, Input, isImeComposingEvent, MultiSelect, Select, Stack, Switch, Textarea, type SingleSelectProps } from '@helmx/ui'
import { PluginClientHostContext } from '../host-port.js'
import { usePluginLocale } from '../i18n.js'
import { UNDEFINED_SNAPSHOT, useHostSubscription, useResolvedCopy } from '../internal/hooks.js'
import { DirectoryInput } from './DirectoryInput.js'
import { ModelPickerControl } from './ModelPicker.js'
import {
  SCHEMA_FIELD_COPY, buildEnumSelectOptions, buildResourceSelectOptions, buildNodeSelectOptions, buildProfileSelectOptions,
  formatStringListDraft, splitStringListDraft,
  type SchemaFieldControlCopy, type SchemaFieldControlCopyOverride, type SchemaFieldDraftValue,
  type BuildCatalogSelectOptionsConfig, type SchemaFieldSelectOption, type SchemaFieldSpec,
} from './schema-field-model.js'
import { useOptionalHostNodes, useOptionalHostProfiles } from './use-optional-host-slice.js'

const formatScalarDraft = (value: SchemaFieldDraftValue | number | undefined): string =>
  typeof value === 'string' ? value : value === undefined ? '' : String(value)

export interface SchemaFieldControlProps {
  spec: SchemaFieldSpec
  value: SchemaFieldDraftValue | number | undefined
  onChange: (next: SchemaFieldDraftValue) => void
  modelThinking?: { level?: string; allowedLevels?: readonly string[]; onChange: (model: string, level: string | null) => void }
  id?: string
  ariaLabel?: string
  placeholder?: string
  size?: 'sm' | 'md'
  invalid?: boolean
  disabled?: boolean
  inline?: boolean
  popoverClassName?: string
  browseNodeId?: string
  browseDisabledReason?: string
  locale?: HelmxLocale
  copy?: SchemaFieldControlCopyOverride
  onNotice?: (message: string, tone: UiNoticeLevel, body?: string) => void
}

type SelectBase = Omit<SingleSelectProps, 'options'>

interface CatalogProps {
  base: SelectBase
  spec: Extract<SchemaFieldSpec, { kind: 'node' | 'profile' | 'conversation' | 'timezone' }>
  copy: SchemaFieldControlCopy
}

function catalogSelect(base: SelectBase, options: readonly SchemaFieldSelectOption[]) {
  return <Select {...base} searchable={options.length > 4} options={options} />
}

function TimezoneField({ spec, copy, base, locale }: CatalogProps & { locale: HelmxLocale }) {
  const zones = useMemo(() => ['UTC', ...(Intl.supportedValuesOf?.('timeZone') ?? []).filter((zone) => zone !== 'UTC')], [])
  const options = useMemo(() => {
    // A saved identifier may be an alias or come from a runtime with a different IANA catalog.
    const entries = base.value === '' || zones.includes(base.value) ? zones : [base.value, ...zones]
    const choices = entries.map((zone) => ({ value: zone, label: zone }))
    if (spec.allowUnset) choices.unshift({ value: '', label: spec.unsetLabel ?? copy.unsetOption })
    return choices
  }, [base.value, zones, spec.allowUnset, spec.unsetLabel, copy.unsetOption])
  const placeholder = base.placeholder ?? (locale === 'zh-CN' ? '选择时区…' : 'Select time zone…')
  return <Select {...base} placeholder={placeholder} options={options} searchable />
}

function catalogField<T>(
  useItems: () => readonly T[] | undefined,
  choices: (items: readonly T[], current: string, copy: SchemaFieldControlCopy, spec: BuildCatalogSelectOptionsConfig) => SchemaFieldSelectOption[],
) {
  return function CatalogField({ spec, copy, base }: CatalogProps) {
    const items = useItems()
    const { allowUnset, unsetLabel } = spec
    const options = useMemo(() => choices(items ?? [], base.value, copy, { allowUnset, unsetLabel }),
      [items, base.value, copy, allowUnset, unsetLabel])
    return catalogSelect(base, options)
  }
}

function useConversationWorkingSetCatalog() {
  const port = useContext(PluginClientHostContext)
  return useHostSubscription(port, port?.subscribeConversationWorkingSet, port?.getConversationWorkingSet, undefined, UNDEFINED_SNAPSHOT)
}

const catalogs = {
  node: catalogField(useOptionalHostNodes, buildNodeSelectOptions),
  profile: catalogField(useOptionalHostProfiles, buildProfileSelectOptions),
  conversation: catalogField(useConversationWorkingSetCatalog, (conversations, value, copy, spec) => buildResourceSelectOptions(
    conversations.map(({ id, title }) => ({ id: String(id), label: title ? `${title} (#${id})` : `#${id}` })),
    value, { allowUnset: spec.allowUnset, unsetLabel: spec.unsetLabel ?? copy.unsetOption },
  )),
  timezone: TimezoneField,
}

const UNIT_MS = { ms: 1, s: 1000, min: 60000, h: 3600000 } as const

type DraftInputProps<T = string> = Pick<SchemaFieldControlProps, 'invalid' | 'id' | 'placeholder'> & {
  value: T
  onChange: (value: T) => void
  locale: HelmxLocale
  size: 'sm' | 'md'
  disabled: boolean
  'aria-label'?: string
}

function UnitField({ spec, value, onChange, locale, ...input }: DraftInputProps & { spec: Extract<SchemaFieldSpec, { kind: 'number' }> }) {
  const unitId = useId()
  const baseUnit = spec.unit ?? 'ms'
  const [unit, setUnit] = useState<keyof typeof UNIT_MS>(baseUnit)
  const scale = UNIT_MS[unit] / UNIT_MS[baseUnit]
  const displayed = value === '' || scale === 1 ? value : String(Number(value) / scale)
  const zh = locale === 'zh-CN'
  return (
    <Stack direction="horizontal" gap="xs">
      <Input {...input} type="number" value={displayed} step={spec.integer && scale === 1 ? 1 : 'any'}
        min={spec.minimum === undefined ? undefined : spec.minimum / scale} max={spec.maximum === undefined ? undefined : spec.maximum / scale}
        suffix={!spec.duration ? baseUnit : undefined}
        onChange={(event) => { const text = event.target.value; onChange(text === '' || scale === 1 ? text : String(Number(text) * scale)) }} />
      {spec.duration && <Select id={unitId} size={input.size} disabled={input.disabled} aria-label={zh ? '时间单位' : 'Time unit'} value={unit}
        options={Object.keys(UNIT_MS).map((value) => ({ value, label: value }))}
        onChange={(event) => { const next = event.target.value; if (Object.hasOwn(UNIT_MS, next)) setUnit(next as keyof typeof UNIT_MS) }} />}
    </Stack>
  )
}

function OffsetDateTimeField({ type, value, onChange, locale, ...input }: DraftInputProps & { type: 'date-time' | 'time' }) {
  const offsetId = useId()
  const localPattern = type === 'time'
    ? /^(\d{2}:\d{2}(?::[0-5]\d(?:\.\d+)?)?)(.*)$/
    : /^(\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}(?::[0-5]\d(?:\.\d+)?)?)(.*)$/
  const match = localPattern.exec(value)
  const [offsetDraft, setOffsetDraft] = useState('Z')
  const offset = value === '' ? offsetDraft : match?.[2] ?? offsetDraft
  const local = match?.[1]?.replace('t', 'T') ?? ''
  const offsetLabel = locale === 'zh-CN' ? '时区偏移' : 'Time offset'
  const fieldLabel = input['aria-label']
  if (value !== '' && (match === null || offset.startsWith(':'))) {
    return <Input {...input} type="text" value={value} mono onChange={(event) => onChange(event.target.value)} />
  }
  return (
    <Stack direction="horizontal" gap="xs" wrap>
      <Input {...input} type={type === 'time' ? 'time' : 'datetime-local'} value={local} step="any"
        onChange={(event) => {
          const next = event.target.value
          const seconds = /[Tt]\d{2}:\d{2}$|^\d{2}:\d{2}$/.test(next) ? ':00' : ''
          if (next === '') setOffsetDraft(offset)
          onChange(next === '' ? '' : `${next}${seconds}${offset}`)
        }} />
      <Input id={offsetId} size={input.size} disabled={input.disabled} invalid={input.invalid}
        aria-label={fieldLabel ? `${fieldLabel} · ${offsetLabel}` : offsetLabel} placeholder="Z / +08:00" htmlSize={10} mono
        value={offset} onChange={(event) => {
          const next = event.target.value.trim()
          if (local === '') setOffsetDraft(next)
          else onChange(`${local}${next}`)
        }} />
    </Stack>
  )
}

function TagsField({ value, onChange, locale, size, ...input }: DraftInputProps<string[]>) {
  const [editing, setEditing] = useState(false)
  const draft = editing ? value.at(-1) ?? '' : ''
  const committed = editing ? value.slice(0, -1) : value
  const zh = locale === 'zh-CN'
  const add = () => {
    if (input.disabled || draft.trim() === '') return
    setEditing(false)
  }
  return <Stack gap="xs">
    <Stack direction="horizontal" wrap gap="xs">
      {committed.map((entry, index) => <Badge key={index}>
        <span>{entry}</span>
        <IconButton size="xs" icon="x" label={zh ? `移除 ${entry}` : `Remove ${entry}`} disabled={input.disabled}
          onClick={() => onChange(value.filter((_, i) => i !== index))} />
      </Badge>)}
    </Stack>
    <Stack direction="horizontal" gap="xs">
      <Input {...input} size={size} value={draft} onChange={(event) => {
        const text = event.target.value
        const present = text !== ''
        setEditing(present)
        onChange(present ? [...committed, text] : committed)
      }} onKeyDown={(event) => {
        if (event.key === 'Enter' && !event.ctrlKey && !event.metaKey && !isImeComposingEvent(event) && draft.trim() !== '') {
          event.preventDefault()
          add()
        }
      }} />
      <Button size={size} icon="plus" disabled={input.disabled || draft.trim() === ''} onClick={add}>{zh ? '添加一项' : 'Add item'}</Button>
    </Stack>
  </Stack>
}

function ModelFieldControl({ spec, value, id, ariaLabel, size, invalid, disabled, copy, onNotice, onChange, modelThinking }: {
  spec: Extract<SchemaFieldSpec, { kind: 'model' }>
  copy: SchemaFieldControlCopy
  onNotice?: SchemaFieldControlProps['onNotice']
  modelThinking?: SchemaFieldControlProps['modelThinking']
  ariaLabel?: string
} & Omit<DraftInputProps, 'locale' | 'aria-label' | 'placeholder'>) {
  const port = useContext(PluginClientHostContext)
  const applyModel = modelThinking?.onChange ?? onChange
  const unsetText = spec.placeholderLabel ?? copy.modelUnset
  if (port === null) {
    return <Input id={id} type="text" size={size} invalid={invalid} disabled aria-label={ariaLabel} placeholder={unsetText} value={value} readOnly />
  }
  return (
    <ModelPickerControl
      variant="field" size={size} invalid={invalid} buttonId={id} buttonAriaLabel={ariaLabel}
      placeholderLabel={unsetText} effectiveModel={value || undefined}
      activeThinkingLevel={modelThinking?.level ?? ''} showResetDefault={spec.allowReset !== false}
      resetLabel={spec.resetLabel ?? copy.modelUnset} resetTitle={spec.resetTitle ?? copy.modelResetTitle}
      enableShortcut={false} showThinkingLevels={modelThinking !== undefined} allowedThinkingLevels={modelThinking?.allowedLevels} disabled={disabled} copy={copy.modelPicker}
      onNotice={onNotice} onApply={applyModel} onResetDefault={() => applyModel('', null)}
    />
  )
}

export function SchemaFieldControl(props: SchemaFieldControlProps): React.JSX.Element {
  const hostLocale = usePluginLocale()
  const locale = props.locale ?? hostLocale
  const copy = useResolvedCopy(SCHEMA_FIELD_COPY, locale, props.copy)
  return <ResolvedSchemaFieldControl {...props} locale={locale} copy={copy} />
}

/** SchemaForm resolves locale and nested model-picker overrides once for the whole form. */
export function ResolvedSchemaFieldControl({
  spec, value, onChange, id, ariaLabel, placeholder, size = 'md', invalid, disabled = false,
  inline = false, popoverClassName = 'helmx-select-popover-wide', browseNodeId, browseDisabledReason, modelThinking,
  locale, copy, onNotice,
}: SchemaFieldControlProps & { locale: HelmxLocale; copy: SchemaFieldControlCopy }): React.JSX.Element {
  const control = { id, invalid, disabled, 'aria-label': ariaLabel }
  if (spec.kind === 'boolean') {
    const checked = value === true
    const label = spec.switchLabel ?? (checked ? copy.switchOn : copy.switchOff)
    return <Switch {...control} checked={checked} onChange={onChange} label={label} />
  }

  const common = { ...control, placeholder }
  const select = { ...common, size, inline, popoverClassName }
  const selected = Array.isArray(value) ? value : []
  if (spec.kind === 'multi-select') {
    return <MultiSelect {...select} searchable={spec.options.length > 8} value={selected}
      options={buildEnumSelectOptions(spec.options, selected, copy)} onValuesChange={onChange} />
  }
  if (spec.kind === 'string-list') {
    if (spec.tags) return <TagsField {...common} size={size} locale={locale} value={selected} onChange={onChange} />
    return <Textarea {...common} rows={spec.rows ?? 3} value={formatStringListDraft(value)}
      onChange={event => onChange(splitStringListDraft(event.target.value))} />
  }

  const scalar = formatScalarDraft(value)
  const input = { ...common, value: scalar, onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => onChange(event.target.value) }
  const draft = { size, invalid, disabled, id, value: scalar, onChange }
  if (spec.kind === 'select' || spec.kind === 'node' || spec.kind === 'profile' || spec.kind === 'conversation' || spec.kind === 'timezone') {
    const base: SelectBase = { ...select, value: scalar, onChange: (e) => onChange(e.target.value) }
    if (spec.kind === 'select') {
      const options = buildEnumSelectOptions(spec.options, scalar === '' ? [] : [scalar], copy, spec)
      return catalogSelect(base, options)
    }
    const Catalog = catalogs[spec.kind]
    return <Catalog spec={spec} copy={copy} base={base} locale={locale} />
  }

  if (spec.kind === 'number') {
    if (spec.unit !== undefined) return <UnitField {...draft} spec={spec} locale={locale} aria-label={ariaLabel} placeholder={placeholder} />
    return <Input {...input} type="number" size={size} min={spec.minimum} max={spec.maximum} step={spec.integer === true ? 1 : 'any'} />
  }
  if (spec.kind === 'model') {
    return <ModelFieldControl {...draft} spec={spec} ariaLabel={ariaLabel} copy={copy} onNotice={onNotice} modelThinking={modelThinking} />
  }
  if (spec.kind === 'directory' || spec.kind === 'file') {
    return <DirectoryInput {...draft} inline={inline} mode={spec.kind} ariaLabel={ariaLabel} placeholder={placeholder}
      nodeId={spec.nodeId ?? browseNodeId ?? 'local'} locale={locale} browseDisabledReason={browseDisabledReason} />
  }

  if (spec.multiline) return <Textarea {...input} rows={3} mono={spec.mono} maxLength={spec.maxLength} />
  if (spec.inputType === 'date-time' || spec.inputType === 'time') {
    return <OffsetDateTimeField {...draft} type={spec.inputType} locale={locale} aria-label={ariaLabel} placeholder={placeholder} />
  }
  return <Input {...input} size={size} mono={spec.mono === true || spec.secret === true}
    type={spec.secret === true ? 'password' : spec.inputType ?? 'text'} maxLength={spec.maxLength} />
}
