/**
 * Shared schema-driven field control (`<SchemaFieldControl />`) consumed by both
 * `@helmx/web` PluginConfigForm and plugin forms (e.g. `builtin:workflow`).
 *
 * Host catalog subscriptions (`model` / `node` / `profile`) live inside
 * dedicated leaf subcomponents mounted only when needed, using `useContext`
 * safely so standalone SSR/unit renders outside `<PluginClientHostContext.Provider>`
 * never crash and unrelated field rows incur zero catalog re-renders.
 */
import React, { useCallback, useContext, useMemo, useSyncExternalStore } from 'react'
import type {
  HelmxLocale,
  HostNodesSlice,
  HostProfilesSlice,
} from '@helmx/protocol/browser'
import { Input, MultiSelect, Select, Switch, Textarea } from '@helmx/ui'
import { PluginClientHostContext } from '../host-port.js'
import { usePluginLocale } from '../i18n.js'
import { DirectoryInput } from './DirectoryInput.js'
import { ModelPickerControl } from './ModelPicker.js'
import {
  buildEnumSelectOptions,
  buildNodeSelectOptions,
  buildProfileSelectOptions,
  formatStringListDraft,
  mergeSchemaFieldCopy,
  resolveSchemaFieldCopy,
  splitStringListDraft,
  type SchemaFieldControlCopy,
  type SchemaFieldControlCopyOverride,
  type SchemaFieldDraftValue,
  type SchemaFieldSpec,
} from './schema-field-model.js'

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
  /** Optional compute node ID used when rendering `spec.kind === 'directory'` (overridden by `spec.nodeId`). */
  browseNodeId?: string
  locale?: HelmxLocale
  copy?: SchemaFieldControlCopyOverride
  onNotice?: (message: string, tone: 'info' | 'warning' | 'error') => void
}

const NOOP_SUBSCRIBE = (_listener: () => void): (() => void) => () => {}
const UNDEFINED_SNAPSHOT = (): undefined => undefined

function useOptionalHostNodes(): HostNodesSlice | undefined {
  const port = useContext(PluginClientHostContext)
  const subscribe = useCallback(
    (listener: () => void) => (port?.subscribeNodes ? port.subscribeNodes(listener) : NOOP_SUBSCRIBE(listener)),
    [port],
  )
  const getSnapshot = useCallback(
    () => (port?.getNodes ? port.getNodes() : undefined),
    [port],
  )
  return useSyncExternalStore(subscribe, getSnapshot, UNDEFINED_SNAPSHOT)
}

function useOptionalHostProfiles(): HostProfilesSlice | undefined {
  const port = useContext(PluginClientHostContext)
  const subscribe = useCallback(
    (listener: () => void) => (port?.subscribeProfiles ? port.subscribeProfiles(listener) : NOOP_SUBSCRIBE(listener)),
    [port],
  )
  const getSnapshot = useCallback(
    () => (port?.getProfiles ? port.getProfiles() : undefined),
    [port],
  )
  return useSyncExternalStore(subscribe, getSnapshot, UNDEFINED_SNAPSHOT)
}

function ModelFieldControl({
  spec,
  value,
  id,
  ariaLabel,
  size,
  invalid,
  disabled,
  copy,
  onNotice,
  onChange,
}: {
  spec: Extract<SchemaFieldSpec, { kind: 'model' }>
  value: string
  id?: string
  ariaLabel?: string
  size: 'sm' | 'md'
  invalid?: boolean
  disabled: boolean
  copy: SchemaFieldControlCopy
  onNotice?: (message: string, tone: 'info' | 'warning' | 'error') => void
  onChange: (next: string) => void
}): React.JSX.Element {
  const port = useContext(PluginClientHostContext)
  const unsetText = spec.placeholderLabel ?? copy.modelUnset
  const resetLabel = spec.resetLabel ?? copy.modelUnset
  const resetTitle = spec.resetTitle ?? copy.modelResetTitle

  if (port === null) {
    return (
      <Input
        id={id}
        type="text"
        size={size}
        invalid={invalid}
        disabled
        aria-label={ariaLabel}
        placeholder={unsetText}
        value={value}
        readOnly
      />
    )
  }

  return (
    <ModelPickerControl
      variant="field"
      size={size}
      invalid={invalid}
      buttonId={id}
      buttonAriaLabel={ariaLabel}
      buttonTitle={value || unsetText}
      placeholderLabel={unsetText}
      effectiveModel={value || undefined}
      activeThinkingLevel=""
      showResetDefault={spec.allowReset !== false}
      resetLabel={resetLabel}
      resetTitle={resetTitle}
      enableShortcut={false}
      showThinkingLevels={false}
      disabled={disabled}
      copy={copy.modelPicker}
      onNotice={onNotice}
      onApply={(modelId) => onChange(modelId)}
      onResetDefault={() => onChange('')}
    />
  )
}

function NodeFieldControl({
  spec,
  value,
  id,
  ariaLabel,
  placeholder,
  size,
  invalid,
  disabled,
  inline,
  popoverClassName,
  copy,
  onChange,
}: {
  spec: Extract<SchemaFieldSpec, { kind: 'node' }>
  value: string
  id?: string
  ariaLabel?: string
  placeholder?: string
  size: 'sm' | 'md'
  invalid?: boolean
  disabled: boolean
  inline: boolean
  popoverClassName: string
  copy: SchemaFieldControlCopy
  onChange: (next: string) => void
}): React.JSX.Element {
  const nodes = useOptionalHostNodes() ?? []
  const options = useMemo(
    () =>
      buildNodeSelectOptions(nodes, value, copy, {
        allowUnset: spec.allowUnset,
        unsetLabel: spec.unsetLabel,
      }),
    [nodes, value, copy, spec.allowUnset, spec.unsetLabel],
  )
  return (
    <Select
      id={id}
      size={size}
      inline={inline}
      invalid={invalid}
      disabled={disabled}
      popoverClassName={popoverClassName}
      aria-label={ariaLabel}
      placeholder={placeholder}
      value={value}
      options={options}
      onChange={(event) => onChange(event.target.value)}
    />
  )
}

function ProfileFieldControl({
  spec,
  value,
  id,
  ariaLabel,
  placeholder,
  size,
  invalid,
  disabled,
  inline,
  popoverClassName,
  copy,
  onChange,
}: {
  spec: Extract<SchemaFieldSpec, { kind: 'profile' }>
  value: string
  id?: string
  ariaLabel?: string
  placeholder?: string
  size: 'sm' | 'md'
  invalid?: boolean
  disabled: boolean
  inline: boolean
  popoverClassName: string
  copy: SchemaFieldControlCopy
  onChange: (next: string) => void
}): React.JSX.Element {
  const profiles = useOptionalHostProfiles() ?? []
  const options = useMemo(
    () =>
      buildProfileSelectOptions(profiles, value, copy, {
        allowUnset: spec.allowUnset,
        unsetLabel: spec.unsetLabel,
      }),
    [profiles, value, copy, spec.allowUnset, spec.unsetLabel],
  )
  return (
    <Select
      id={id}
      size={size}
      inline={inline}
      invalid={invalid}
      disabled={disabled}
      popoverClassName={popoverClassName}
      aria-label={ariaLabel}
      placeholder={placeholder}
      value={value}
      options={options}
      onChange={(event) => onChange(event.target.value)}
    />
  )
}

/** Shared controlled field widget dispatching by `SchemaFieldSpec.kind`. */
export function SchemaFieldControl({
  spec,
  value,
  onChange,
  id,
  ariaLabel,
  placeholder,
  size = 'md',
  invalid,
  disabled = false,
  inline = false,
  popoverClassName = 'helmx-select-popover-wide',
  browseNodeId,
  locale: localeProp,
  copy: copyOverride,
  onNotice,
}: SchemaFieldControlProps): React.JSX.Element {
  const hostLocale = usePluginLocale()
  const locale = localeProp ?? hostLocale
  const copy = useMemo(
    () => mergeSchemaFieldCopy(resolveSchemaFieldCopy(locale), copyOverride),
    [locale, copyOverride],
  )

  if (spec.kind === 'boolean') {
    const checked = value === true
    return (
      <Switch
        id={id}
        checked={checked}
        invalid={invalid}
        disabled={disabled}
        onChange={(nextChecked) => onChange(nextChecked)}
        label={spec.switchLabel ?? (checked ? copy.switchOn : copy.switchOff)}
      />
    )
  }

  if (spec.kind === 'multi-select') {
    const selected = Array.isArray(value) ? value : []
    return (
      <MultiSelect
        id={id}
        size={size}
        inline={inline}
        invalid={invalid}
        disabled={disabled}
        popoverClassName={popoverClassName}
        aria-label={ariaLabel}
        placeholder={placeholder}
        value={selected}
        options={buildEnumSelectOptions(spec.options, selected, copy)}
        onValuesChange={(next) => onChange(next)}
      />
    )
  }

  if (spec.kind === 'string-list') {
    return (
      <Textarea
        id={id}
        rows={spec.rows ?? 3}
        invalid={invalid}
        disabled={disabled}
        placeholder={placeholder}
        value={formatStringListDraft(value)}
        onChange={(e) => onChange(splitStringListDraft(e.target.value))}
      />
    )
  }

  if (spec.kind === 'select') {
    const strValue = typeof value === 'string' ? value : value === undefined ? '' : String(value)
    return (
      <Select
        id={id}
        size={size}
        inline={inline}
        invalid={invalid}
        disabled={disabled}
        popoverClassName={popoverClassName}
        aria-label={ariaLabel}
        placeholder={placeholder}
        value={strValue}
        options={buildEnumSelectOptions(spec.options, strValue === '' ? [] : [strValue], copy, {
          allowUnset: spec.allowUnset,
          unsetValue: spec.unsetValue,
          unsetLabel: spec.unsetLabel,
        })}
        onChange={(event) => onChange(event.target.value)}
      />
    )
  }

  if (spec.kind === 'number') {
    return (
      <Input
        id={id}
        type="number"
        size={size}
        invalid={invalid}
        disabled={disabled}
        min={spec.minimum}
        max={spec.maximum}
        step={spec.integer === true ? 1 : 'any'}
        placeholder={placeholder}
        value={value === undefined ? '' : String(value)}
        onChange={(e) => onChange(e.target.value)}
      />
    )
  }

  if (spec.kind === 'model') {
    const strValue = typeof value === 'string' ? value : value === undefined ? '' : String(value)
    return (
      <ModelFieldControl
        spec={spec}
        value={strValue}
        id={id}
        ariaLabel={ariaLabel}
        size={size}
        invalid={invalid}
        disabled={disabled}
        copy={copy}
        onNotice={onNotice}
        onChange={(next) => onChange(next)}
      />
    )
  }

  if (spec.kind === 'node') {
    const strValue = typeof value === 'string' ? value : value === undefined ? '' : String(value)
    return (
      <NodeFieldControl
        spec={spec}
        value={strValue}
        id={id}
        ariaLabel={ariaLabel}
        placeholder={placeholder}
        size={size}
        invalid={invalid}
        disabled={disabled}
        inline={inline}
        popoverClassName={popoverClassName}
        copy={copy}
        onChange={(next) => onChange(next)}
      />
    )
  }

  if (spec.kind === 'profile') {
    const strValue = typeof value === 'string' ? value : value === undefined ? '' : String(value)
    return (
      <ProfileFieldControl
        spec={spec}
        value={strValue}
        id={id}
        ariaLabel={ariaLabel}
        placeholder={placeholder}
        size={size}
        invalid={invalid}
        disabled={disabled}
        inline={inline}
        popoverClassName={popoverClassName}
        copy={copy}
        onChange={(next) => onChange(next)}
      />
    )
  }

  if (spec.kind === 'directory' || spec.kind === 'file') {
    const strValue = typeof value === 'string' ? value : value === undefined ? '' : String(value)
    return (
      <DirectoryInput
        id={id}
        size={size}
        invalid={invalid}
        disabled={disabled}
        inline={inline}
        mode={spec.kind}
        ariaLabel={ariaLabel}
        placeholder={placeholder}
        nodeId={spec.nodeId ?? browseNodeId ?? 'local'}
        locale={localeProp}
        value={strValue}
        onChange={(next) => onChange(next)}
      />
    )
  }

  return (
    <Input
      id={id}
      size={size}
      mono={spec.mono === true || spec.secret === true}
      type={spec.secret === true ? 'password' : 'text'}
      invalid={invalid}
      disabled={disabled}
      placeholder={placeholder}
      value={value === undefined ? '' : String(value)}
      onChange={(e) => onChange(e.target.value)}
    />
  )
}
