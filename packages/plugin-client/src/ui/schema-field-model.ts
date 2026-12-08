/**
 * Pure data model, localized copy, and option builders for the shared
 * `<SchemaFieldControl />` widget (zero React/DOM imports; Fast Refresh compliant).
 */
import type { HelmxLocale, NodeInfo, Profile } from '@helmx/protocol/browser'
import {
  DEFAULT_MODEL_PICKER_COPY,
  ZH_CN_MODEL_PICKER_COPY,
  formatModelPickerCopy,
  type ModelPickerControlCopy,
} from './model-picker-model.js'

/** Controlled draft value emitted/accepted by `<SchemaFieldControl />`. */
export type SchemaFieldDraftValue = string | boolean | string[]

export interface SchemaFieldSelectOption {
  value: string
  label: string
}

export interface ResourceSelectItem {
  readonly id: string
  readonly label: string
  readonly description?: string
  readonly disabled?: boolean
}

export interface ResourceSelectOption extends SchemaFieldSelectOption {
  description?: string
  disabled?: boolean
}

export type SchemaFieldSpec =
  | { kind: 'boolean'; switchLabel?: string }
  | {
      kind: 'select'
      options: ReadonlyArray<SchemaFieldSelectOption>
      allowUnset?: boolean
      unsetValue?: string
      unsetLabel?: string
    }
  | { kind: 'multi-select'; options: ReadonlyArray<SchemaFieldSelectOption> }
  | { kind: 'string-list'; rows?: number }
  | { kind: 'number'; minimum?: number; maximum?: number; integer?: boolean }
  | {
      kind: 'model'
      allowReset?: boolean
      placeholderLabel?: string
      resetLabel?: string
      resetTitle?: string
    }
  | { kind: 'node'; allowUnset?: boolean; unsetLabel?: string }
  | { kind: 'profile'; allowUnset?: boolean; unsetLabel?: string }
  | { kind: 'directory'; nodeId?: string }
  | { kind: 'file'; nodeId?: string }
  | { kind: 'text'; secret?: boolean; mono?: boolean }

export interface SchemaFieldControlCopy {
  switchOn: string
  switchOff: string
  unsetOption: string
  modelUnset: string
  modelResetTitle: string
  nodeOffline: string
  referenceNotFound: string
  modelPicker: ModelPickerControlCopy
}

export interface SchemaFieldControlCopyOverride extends Partial<Omit<SchemaFieldControlCopy, 'modelPicker'>> {
  modelPicker?: Partial<ModelPickerControlCopy>
}

export const DEFAULT_SCHEMA_FIELD_COPY: Readonly<SchemaFieldControlCopy> = Object.freeze({
  switchOn: 'On',
  switchOff: 'Off',
  unsetOption: 'Not set',
  modelUnset: 'No model selected',
  modelResetTitle: 'Reset to default',
  nodeOffline: '{node} (offline)',
  referenceNotFound: '{value} (not found)',
  modelPicker: DEFAULT_MODEL_PICKER_COPY,
})

export const ZH_CN_SCHEMA_FIELD_COPY: Readonly<SchemaFieldControlCopy> = Object.freeze({
  switchOn: '开启',
  switchOff: '关闭',
  unsetOption: '未设置',
  modelUnset: '未选择模型',
  modelResetTitle: '重置为默认值',
  nodeOffline: '{node}（离线）',
  referenceNotFound: '{value}（不存在）',
  modelPicker: ZH_CN_MODEL_PICKER_COPY,
})

export function resolveSchemaFieldCopy(locale: HelmxLocale): SchemaFieldControlCopy {
  return locale === 'zh-CN' ? ZH_CN_SCHEMA_FIELD_COPY : DEFAULT_SCHEMA_FIELD_COPY
}

export function mergeSchemaFieldCopy(
  base: SchemaFieldControlCopy,
  override?: SchemaFieldControlCopyOverride,
): SchemaFieldControlCopy {
  if (override === undefined) return base
  return {
    ...base,
    ...override,
    modelPicker:
      override.modelPicker !== undefined ? { ...base.modelPicker, ...override.modelPicker } : base.modelPicker,
  }
}

/** Keep a persisted or hydrated value outside the catalog visible instead of silently dropping it. */
export function appendMissingSelectReference(
  list: SchemaFieldSelectOption[],
  current: string | undefined,
  referenceNotFoundTemplate: string,
): void {
  const trimmed = current?.trim() ?? ''
  if (trimmed !== '' && !list.some((opt) => opt.value === trimmed)) {
    list.push({
      value: trimmed,
      label: formatModelPickerCopy(referenceNotFoundTemplate, { value: trimmed }),
    })
  }
}

export interface BuildResourceSelectOptionsConfig {
  readonly allowUnset?: boolean
  readonly unsetValue?: string
  readonly unsetLabel?: string
  readonly missingLabel?: (id: string) => string
  readonly missingPosition?: 'before' | 'after'
}

/**
 * Generic select-option builder unifying `node`, `profile`, and `enum` catalogs:
 * optionally prepends an unset choice and preserves any unlisted current value(s) honestly.
 */
export function buildResourceSelectOptions<T extends ResourceSelectItem>(
  items: ReadonlyArray<T>,
  currentValue: string | ReadonlyArray<string> | undefined,
  opts: BuildResourceSelectOptionsConfig = {},
): ResourceSelectOption[] {
  const unsetValue = opts.unsetValue ?? ''
  const out: ResourceSelectOption[] = []
  const seen = new Set<string>(items.map((item) => item.id))

  if (opts.allowUnset === true && opts.unsetLabel !== undefined && !seen.has(unsetValue)) {
    out.push({ value: unsetValue, label: opts.unsetLabel })
    seen.add(unsetValue)
  }

  const rawValues = Array.isArray(currentValue)
    ? currentValue
    : currentValue !== undefined
      ? [currentValue]
      : []
  const missingEntries: ResourceSelectOption[] = []
  for (const raw of rawValues) {
    if (opts.allowUnset === true && raw === unsetValue) continue
    const trimmed = raw.trim()
    if (trimmed !== '' && !seen.has(trimmed)) {
      seen.add(trimmed)
      missingEntries.push({
        value: trimmed,
        label: opts.missingLabel ? opts.missingLabel(trimmed) : trimmed,
      })
    }
  }

  if (opts.missingPosition !== 'after') out.push(...missingEntries)
  for (const item of items) {
    out.push({
      value: item.id,
      label: item.label,
      ...(item.description !== undefined ? { description: item.description } : {}),
      ...(item.disabled === true ? { disabled: true } : {}),
    })
  }
  if (opts.missingPosition === 'after') out.push(...missingEntries)
  return out
}

export interface BuildEnumSelectOptionsConfig {
  allowUnset?: boolean
  unsetValue?: string
  unsetLabel?: string
}

/** Build Select / MultiSelect options from enum entries while preserving any unlisted current values. */
export function buildEnumSelectOptions(
  baseOptions: ReadonlyArray<SchemaFieldSelectOption>,
  currentValues: ReadonlyArray<string>,
  copy: Pick<SchemaFieldControlCopy, 'unsetOption' | 'referenceNotFound'>,
  config?: BuildEnumSelectOptionsConfig,
): SchemaFieldSelectOption[] {
  return buildResourceSelectOptions(
    baseOptions.map((opt) => ({ id: opt.value, label: opt.label })),
    currentValues,
    {
      allowUnset: config?.allowUnset === true,
      unsetValue: config?.unsetValue ?? '',
      unsetLabel: config?.unsetLabel ?? copy.unsetOption,
      missingLabel: (value) => formatModelPickerCopy(copy.referenceNotFound, { value }),
      missingPosition: 'after',
    },
  )
}

export interface BuildCatalogSelectOptionsConfig {
  allowUnset?: boolean
  unsetLabel?: string
}

/** Build Select options for `format: 'node'`, labeling offline nodes and missing references honestly. */
export function buildNodeSelectOptions(
  nodes: ReadonlyArray<NodeInfo>,
  currentNode: string | undefined,
  copy: Pick<SchemaFieldControlCopy, 'unsetOption' | 'nodeOffline' | 'referenceNotFound'>,
  config?: BuildCatalogSelectOptionsConfig,
): SchemaFieldSelectOption[] {
  return buildResourceSelectOptions(
    nodes.map((node) => ({
      id: node.id,
      label: node.online ? node.id : formatModelPickerCopy(copy.nodeOffline, { node: node.id }),
    })),
    currentNode,
    {
      allowUnset: config?.allowUnset !== false,
      unsetLabel: config?.unsetLabel ?? copy.unsetOption,
      missingLabel: (value) => formatModelPickerCopy(copy.referenceNotFound, { value }),
      missingPosition: 'after',
    },
  )
}

/** Build Select options for `format: 'profile'`, preserving missing references honestly. */
export function buildProfileSelectOptions(
  profiles: ReadonlyArray<Profile>,
  currentProfile: string | undefined,
  copy: Pick<SchemaFieldControlCopy, 'unsetOption' | 'referenceNotFound'>,
  config?: BuildCatalogSelectOptionsConfig,
): SchemaFieldSelectOption[] {
  return buildResourceSelectOptions(
    profiles.map((profile) => ({
      id: profile.id,
      label: profile.name ? `${profile.name} (${profile.id})` : profile.id,
    })),
    currentProfile,
    {
      allowUnset: config?.allowUnset !== false,
      unsetLabel: config?.unsetLabel ?? copy.unsetOption,
      missingLabel: (value) => formatModelPickerCopy(copy.referenceNotFound, { value }),
      missingPosition: 'after',
    },
  )
}

export function formatStringListDraft(value: SchemaFieldDraftValue | number | undefined): string {
  if (Array.isArray(value)) return value.join('\n')
  return value === undefined ? '' : String(value)
}

export function splitStringListDraft(raw: string): string[] {
  return raw === '' ? [] : raw.split(/\r?\n/)
}

export function cleanStringListValues(value: ReadonlyArray<string> | string): string[] {
  const lines: ReadonlyArray<string> = typeof value === 'string' ? value.split(/\r?\n/) : value
  return lines.map((line) => line.trim()).filter((line) => line.length > 0)
}
