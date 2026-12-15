/**
 * Shared schema-driven field control (`<SchemaFieldControl />`).
 * Host catalog subscriptions stay isolated in leaf subcomponents so SSR outside
 * `<PluginClientHostContext.Provider>` never crashes. Fast Refresh compliant.
 */
import React, { useContext, useMemo } from 'react'
import type { HelmxLocale } from '@helmx/protocol/browser'
import { Input, MultiSelect, Select, Switch, Textarea } from '@helmx/ui'
import { PluginClientHostContext } from '../host-port.js'
import { usePluginLocale } from '../i18n.js'
import { useResolvedCopy } from '../internal/hooks.js'
import { DirectoryInput } from './DirectoryInput.js'
import { ModelPickerControl } from './ModelPicker.js'
import {
  SCHEMA_FIELD_COPY, buildEnumSelectOptions, buildNodeSelectOptions, buildProfileSelectOptions,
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
  locale?: HelmxLocale
  copy?: SchemaFieldControlCopyOverride
  onNotice?: (message: string, tone: 'info' | 'warning' | 'error') => void
}

interface SelectBase {
  id?: string; ariaLabel?: string; placeholder?: string; size: 'sm' | 'md'
  invalid?: boolean; disabled: boolean; inline: boolean; popoverClassName: string
  value: string; onChange: (next: string) => void
}

function CatalogSelectField({ base, options }: { base: SelectBase; options: ReadonlyArray<SchemaFieldSelectOption> }) {
  return (
    <Select
      id={base.id} size={base.size} inline={base.inline} invalid={base.invalid} disabled={base.disabled}
      popoverClassName={base.popoverClassName} aria-label={base.ariaLabel} placeholder={base.placeholder}
      value={base.value} options={options} onChange={(e) => base.onChange(e.target.value)}
    />
  )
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

function ModelFieldControl({
  spec, value, id, ariaLabel, size, invalid, disabled, copy, onNotice, onChange,
}: {
  spec: Extract<SchemaFieldSpec, { kind: 'model' }>; value: string; id?: string; ariaLabel?: string
  size: 'sm' | 'md'; invalid?: boolean; disabled: boolean; copy: SchemaFieldControlCopy
  onNotice?: (message: string, tone: 'info' | 'warning' | 'error') => void; onChange: (next: string) => void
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
  inline = false, popoverClassName = 'helmx-select-popover-wide', browseNodeId,
  locale: localeProp, copy: copyOverride, onNotice,
}: SchemaFieldControlProps): React.JSX.Element {
  const hostLocale = usePluginLocale()
  const copy = useResolvedCopy(SCHEMA_FIELD_COPY, localeProp ?? hostLocale, copyOverride)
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
        {...common} size={size} inline={inline} popoverClassName={popoverClassName}
        value={selected} options={buildEnumSelectOptions(spec.options, selected, copy)} onValuesChange={onChange}
      />
    )
  }

  if (spec.kind === 'string-list') {
    return (
      <Textarea
        {...common} rows={spec.rows ?? 3} value={formatStringListDraft(value)}
        onChange={(e) => onChange(splitStringListDraft(e.target.value))}
      />
    )
  }

  const scalar = formatScalarDraft(value)

  if (spec.kind === 'select' || spec.kind === 'node' || spec.kind === 'profile') {
    const base: SelectBase = { id, ariaLabel, placeholder, size, invalid, disabled, inline, popoverClassName, value: scalar, onChange }
    if (spec.kind === 'node') return <NodeCatalogField spec={spec} copy={copy} base={base} />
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
        locale={localeProp} value={scalar} onChange={onChange}
      />
    )
  }

  return (
    <Input
      {...common} size={size} mono={spec.mono === true || spec.secret === true}
      type={spec.secret === true ? 'password' : 'text'} value={scalar} onChange={(e) => onChange(e.target.value)}
    />
  )
}
