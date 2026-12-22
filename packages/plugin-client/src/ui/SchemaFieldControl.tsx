/**
 * Shared schema-driven field control (`<SchemaFieldControl />`).
 * Host catalog subscriptions stay isolated in leaf subcomponents so SSR outside
 * `<PluginClientHostContext.Provider>` never crashes. Fast Refresh compliant.
 */
import React, { useContext, useId, useMemo, useState } from 'react'
import type { HelmxLocale, UiNoticeLevel } from '@helmx/protocol/browser'
import { Badge, Button, IconButton, Input, isImeComposingEvent, MultiSelect, Select, Stack, Switch, Textarea } from '@helmx/ui'
import { PluginClientHostContext } from '../host-port.js'
import { usePluginLocale } from '../i18n.js'
import { UNDEFINED_SNAPSHOT, useHostSubscription, useResolvedCopy } from '../internal/hooks.js'
import { DirectoryInput } from './DirectoryInput.js'
import { ModelPickerControl } from './ModelPicker.js'
import {
  SCHEMA_FIELD_COPY, buildEnumSelectOptions, buildResourceSelectOptions, buildNodeSelectOptions, buildProfileSelectOptions,
  formatStringListDraft, splitStringListDraft,
  type SchemaFieldControlCopy, type SchemaFieldControlCopyOverride, type SchemaFieldDraftValue,
  type SchemaFieldSelectOption, type SchemaFieldSpec,
} from './schema-field-model.js'
import { useOptionalHostNodes, useOptionalHostProfiles } from './use-optional-host-slice.js'

const formatScalarDraft = (value: SchemaFieldDraftValue | number | undefined): string =>
  typeof value === 'string' ? value : value === undefined ? '' : String(value)

export interface SchemaFieldControlProps {
  spec: SchemaFieldSpec
  value: SchemaFieldDraftValue | number | undefined
  onChange: (next: SchemaFieldDraftValue) => void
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

interface SelectBase {
  id?: string; ariaLabel?: string; placeholder?: string; size: 'sm' | 'md'
  invalid?: boolean; disabled: boolean; inline: boolean; popoverClassName: string
  value: string; onChange: (next: string) => void
}

function CatalogSelectField({ base, options, searchable = options.length > 4 }: {
  base: SelectBase; options: ReadonlyArray<SchemaFieldSelectOption>; searchable?: boolean
}) {
  return (
    <Select
      id={base.id} size={base.size} inline={base.inline} invalid={base.invalid} disabled={base.disabled}
      popoverClassName={base.popoverClassName} aria-label={base.ariaLabel} placeholder={base.placeholder}
      searchable={searchable} value={base.value} options={options} onChange={(e) => base.onChange(e.target.value)}
    />
  )
}

function TimezoneField({ spec, copy, base, locale }: {
  spec: Extract<SchemaFieldSpec, { kind: 'timezone' }>; copy: SchemaFieldControlCopy; base: SelectBase; locale: HelmxLocale
}) {
  const zones = useMemo(() => ['UTC', ...(Intl.supportedValuesOf?.('timeZone') ?? []).filter((zone) => zone !== 'UTC')], [])
  const options = useMemo(() => {
    // A saved identifier may be an alias or come from a runtime with a different IANA catalog.
    const entries = base.value === '' || zones.includes(base.value) ? zones : [base.value, ...zones]
    const choices = entries.map((zone) => ({ value: zone, label: zone }))
    if (spec.allowUnset) choices.unshift({ value: '', label: spec.unsetLabel ?? copy.unsetOption })
    return choices
  }, [base.value, zones, spec.allowUnset, spec.unsetLabel, copy.unsetOption])
  const placeholder = base.placeholder ?? (locale === 'zh-CN' ? '选择时区…' : 'Select time zone…')
  return <CatalogSelectField base={{ ...base, placeholder }} options={options} searchable />
}

function NodeCatalogField({ spec, copy, base }: { spec: Extract<SchemaFieldSpec, { kind: 'node' }>; copy: SchemaFieldControlCopy; base: SelectBase }) {
  const nodes = useOptionalHostNodes() ?? []
  const options = useMemo(
    () => buildNodeSelectOptions(nodes, base.value, copy, { allowUnset: spec.allowUnset, unsetLabel: spec.unsetLabel }),
    [nodes, base.value, copy, spec.allowUnset, spec.unsetLabel],
  )
  return <CatalogSelectField base={base} options={options} />
}

function ProfileCatalogField({ spec, copy, base }: { spec: Extract<SchemaFieldSpec, { kind: 'profile' }>; copy: SchemaFieldControlCopy; base: SelectBase }) {
  const profiles = useOptionalHostProfiles() ?? []
  const options = useMemo(
    () => buildProfileSelectOptions(profiles, base.value, copy, { allowUnset: spec.allowUnset, unsetLabel: spec.unsetLabel }),
    [profiles, base.value, copy, spec.allowUnset, spec.unsetLabel],
  )
  return <CatalogSelectField base={base} options={options} />
}

function ConversationCatalogField({ spec, copy, base }: { spec: Extract<SchemaFieldSpec, { kind: 'conversation' }>; copy: SchemaFieldControlCopy; base: SelectBase }) {
  const port = useContext(PluginClientHostContext)
  const conversations = useHostSubscription(port, port?.subscribeConversations, port?.getConversations, undefined, UNDEFINED_SNAPSHOT)
  const options = useMemo(() => buildResourceSelectOptions(
    (conversations ?? []).map(({ id, title }) => ({ id: String(id), label: title ? `${title} (#${id})` : `#${id}` })),
    base.value, { allowUnset: spec.allowUnset, unsetLabel: spec.unsetLabel ?? copy.unsetOption },
  ), [conversations, base.value, spec.allowUnset, spec.unsetLabel, copy.unsetOption])
  return <CatalogSelectField base={base} options={options} />
}

const UNIT_MS = { ms: 1, s: 1000, min: 60000, h: 3600000 } as const

function UnitField({ spec, value, onChange, locale, ...input }: {
  spec: Extract<SchemaFieldSpec, { kind: 'number' }>; value: string; onChange: (value: string) => void
  locale: HelmxLocale; size: 'sm' | 'md'; id?: string; invalid?: boolean; disabled: boolean; 'aria-label'?: string; placeholder?: string
}) {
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

function OffsetDateTimeField({ type, value, onChange, locale, ...input }: {
  type: 'date-time' | 'time'; value: string; onChange: (value: string) => void; locale: HelmxLocale
  size: 'sm' | 'md'; id?: string; invalid?: boolean; disabled: boolean; 'aria-label'?: string; placeholder?: string
}) {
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

function TagsField({ value, onChange, locale, size, ...input }: {
  value: string[]; onChange: (next: string[]) => void; locale: HelmxLocale; size: 'sm' | 'md'
  id?: string; 'aria-label'?: string; placeholder?: string; invalid?: boolean; disabled: boolean
}) {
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

function ModelFieldControl({
  spec, value, id, ariaLabel, size, invalid, disabled, copy, onNotice, onChange,
}: {
  spec: Extract<SchemaFieldSpec, { kind: 'model' }>; value: string; id?: string; ariaLabel?: string
  size: 'sm' | 'md'; invalid?: boolean; disabled: boolean; copy: SchemaFieldControlCopy
  onNotice?: (message: string, tone: UiNoticeLevel, body?: string) => void; onChange: (next: string) => void
}) {
  const port = useContext(PluginClientHostContext)
  const unsetText = spec.placeholderLabel ?? copy.modelUnset
  if (port === null) {
    return <Input id={id} type="text" size={size} invalid={invalid} disabled aria-label={ariaLabel} placeholder={unsetText} value={value} readOnly />
  }
  return (
    <ModelPickerControl
      variant="field" size={size} invalid={invalid} buttonId={id} buttonAriaLabel={ariaLabel}
      buttonTitle={value || unsetText} placeholderLabel={unsetText} effectiveModel={value || undefined}
      activeThinkingLevel="" showResetDefault={spec.allowReset !== false}
      resetLabel={spec.resetLabel ?? copy.modelUnset} resetTitle={spec.resetTitle ?? copy.modelResetTitle}
      enableShortcut={false} showThinkingLevels={false} disabled={disabled} copy={copy.modelPicker}
      onNotice={onNotice} onApply={onChange} onResetDefault={() => onChange('')}
    />
  )
}

export function SchemaFieldControl({
  spec, value, onChange, id, ariaLabel, placeholder, size = 'md', invalid, disabled = false,
  inline = false, popoverClassName = 'helmx-select-popover-wide', browseNodeId, browseDisabledReason,
  locale: localeProp, copy: copyOverride, onNotice,
}: SchemaFieldControlProps): React.JSX.Element {
  const hostLocale = usePluginLocale()
  const locale = localeProp ?? hostLocale
  const copy = useResolvedCopy(SCHEMA_FIELD_COPY, locale, copyOverride)
  const common = { id, invalid, disabled, 'aria-label': ariaLabel, placeholder }

  if (spec.kind === 'boolean') {
    const checked = value === true
    return (
      <Switch
        id={id} checked={checked} invalid={invalid} disabled={disabled} aria-label={ariaLabel}
        onChange={onChange} label={spec.switchLabel ?? (checked ? copy.switchOn : copy.switchOff)}
      />
    )
  }

  if (spec.kind === 'multi-select') {
    const selected = Array.isArray(value) ? value : []
    return (
      <MultiSelect
        {...common} size={size} inline={inline} popoverClassName={popoverClassName} searchable={spec.options.length > 8}
        value={selected} options={buildEnumSelectOptions(spec.options, selected, copy)} onValuesChange={onChange}
      />
    )
  }

  if (spec.kind === 'string-list') {
    if (spec.tags) return <TagsField {...common} size={size} locale={locale} value={Array.isArray(value) ? value : []} onChange={onChange} />
    return (
      <Textarea
        {...common} rows={spec.rows ?? 3} value={formatStringListDraft(value)}
        onChange={(e) => onChange(splitStringListDraft(e.target.value))}
      />
    )
  }

  const scalar = formatScalarDraft(value)

  if (spec.kind === 'select' || spec.kind === 'node' || spec.kind === 'profile' || spec.kind === 'conversation' || spec.kind === 'timezone') {
    const base: SelectBase = { id, ariaLabel, placeholder, size, invalid, disabled, inline, popoverClassName, value: scalar, onChange }
    if (spec.kind === 'timezone') return <TimezoneField spec={spec} copy={copy} base={base} locale={locale} />
    if (spec.kind === 'node') return <NodeCatalogField spec={spec} copy={copy} base={base} />
    if (spec.kind === 'conversation') return <ConversationCatalogField spec={spec} copy={copy} base={base} />
    if (spec.kind === 'profile') return <ProfileCatalogField spec={spec} copy={copy} base={base} />
    return (
      <CatalogSelectField
        base={base}
        options={buildEnumSelectOptions(spec.options, scalar === '' ? [] : [scalar], copy, {
          allowUnset: spec.allowUnset, unsetValue: spec.unsetValue, unsetLabel: spec.unsetLabel,
        })}
      />
    )
  }

  if (spec.kind === 'number') {
    if (spec.unit !== undefined) return <UnitField {...common} spec={spec} value={scalar} onChange={onChange} locale={locale} size={size} />
    return (
      <Input
        {...common} type="number" size={size} min={spec.minimum} max={spec.maximum}
        step={spec.integer === true ? 1 : 'any'} value={scalar} onChange={(e) => onChange(e.target.value)}
      />
    )
  }

  if (spec.kind === 'model') {
    return (
      <ModelFieldControl
        spec={spec} value={scalar} id={id} ariaLabel={ariaLabel} size={size}
        invalid={invalid} disabled={disabled} copy={copy} onNotice={onNotice} onChange={onChange}
      />
    )
  }

  if (spec.kind === 'directory' || spec.kind === 'file') {
    return (
      <DirectoryInput
        id={id} size={size} invalid={invalid} disabled={disabled} inline={inline} mode={spec.kind}
        ariaLabel={ariaLabel} placeholder={placeholder} nodeId={spec.nodeId ?? browseNodeId ?? 'local'}
        locale={localeProp} browseDisabledReason={browseDisabledReason} value={scalar} onChange={onChange}
      />
    )
  }

  if (spec.multiline) return <Textarea {...common} rows={3} mono={spec.mono} maxLength={spec.maxLength} value={scalar} onChange={(event) => onChange(event.target.value)} />
  if (spec.inputType === 'date-time' || spec.inputType === 'time') {
    return <OffsetDateTimeField {...common} size={size} type={spec.inputType} value={scalar} onChange={onChange} locale={locale} />
  }
  return (
    <Input
      {...common} size={size} mono={spec.mono === true || spec.secret === true}
      type={spec.secret === true ? 'password' : spec.inputType ?? 'text'} maxLength={spec.maxLength} value={scalar} onChange={(e) => onChange(e.target.value)}
    />
  )
}
