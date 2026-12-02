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

/**
 * Thin discriminated union describing which UI control renders a schema field.
 * Decouples UI rendering from whether the upstream declaration came from
 * `PluginConfigFieldSchema` or JSON Schema (`meta.inputSchema`).
 */
export type SchemaFieldSpec =
  | {
      kind: 'boolean'
      switchLabel?: string
    }
  | {
      kind: 'select'
      options: ReadonlyArray<SchemaFieldSelectOption>
      allowUnset?: boolean
      unsetValue?: string
      unsetLabel?: string
    }
  | {
      kind: 'multi-select'
      options: ReadonlyArray<SchemaFieldSelectOption>
    }
  | {
      kind: 'string-list'
      rows?: number
    }
  | {
      kind: 'number'
      minimum?: number
      maximum?: number
      integer?: boolean
    }
  | {
      kind: 'model'
      allowReset?: boolean
      placeholderLabel?: string
      resetLabel?: string
      resetTitle?: string
    }
  | {
      kind: 'node'
      allowUnset?: boolean
      unsetLabel?: string
    }
  | {
      kind: 'profile'
      allowUnset?: boolean
      unsetLabel?: string
    }
  | {
      kind: 'directory'
      /** Target compute node to browse (defaults to `'local'` when omitted). */
      nodeId?: string
    }
  | {
      kind: 'file'
      /** Target compute node to browse (defaults to `'local'` when omitted). */
      nodeId?: string
    }
  | {
      kind: 'text'
      secret?: boolean
      mono?: boolean
    }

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

/** Resolve built-in SDK copy for `<SchemaFieldControl />` by locale (reads no React context). */
export function resolveSchemaFieldCopy(locale: HelmxLocale): SchemaFieldControlCopy {
  return locale === 'zh-CN' ? ZH_CN_SCHEMA_FIELD_COPY : DEFAULT_SCHEMA_FIELD_COPY
}

/** Merge base copy with caller overrides without dropping nested `modelPicker` defaults. */
export function mergeSchemaFieldCopy(
  base: SchemaFieldControlCopy,
  override?: SchemaFieldControlCopyOverride,
): SchemaFieldControlCopy {
  if (override === undefined) return base
  return {
    ...base,
    ...override,
    modelPicker:
      override.modelPicker !== undefined
        ? { ...base.modelPicker, ...override.modelPicker }
        : base.modelPicker,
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
  const unsetValue = config?.unsetValue ?? ''
  const list: SchemaFieldSelectOption[] = []
  if (config?.allowUnset === true && !baseOptions.some((opt) => opt.value === unsetValue)) {
    list.push({
      value: unsetValue,
      label: config.unsetLabel ?? copy.unsetOption,
    })
  }
  for (const opt of baseOptions) {
    list.push({ value: opt.value, label: opt.label })
  }
  for (const current of currentValues) {
    if (config?.allowUnset === true && current === unsetValue) continue
    appendMissingSelectReference(list, current, copy.referenceNotFound)
  }
  return list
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
  const list: SchemaFieldSelectOption[] = []
  if (config?.allowUnset !== false) {
    list.push({ value: '', label: config?.unsetLabel ?? copy.unsetOption })
  }
  for (const node of nodes) {
    list.push({
      value: node.id,
      label: node.online ? node.id : formatModelPickerCopy(copy.nodeOffline, { node: node.id }),
    })
  }
  appendMissingSelectReference(list, currentNode, copy.referenceNotFound)
  return list
}

/** Build Select options for `format: 'profile'`, preserving missing references honestly. */
export function buildProfileSelectOptions(
  profiles: ReadonlyArray<Profile>,
  currentProfile: string | undefined,
  copy: Pick<SchemaFieldControlCopy, 'unsetOption' | 'referenceNotFound'>,
  config?: BuildCatalogSelectOptionsConfig,
): SchemaFieldSelectOption[] {
  const list: SchemaFieldSelectOption[] = []
  if (config?.allowUnset !== false) {
    list.push({ value: '', label: config?.unsetLabel ?? copy.unsetOption })
  }
  for (const profile of profiles) {
    list.push({
      value: profile.id,
      label: profile.name !== undefined && profile.name !== '' ? `${profile.name} (${profile.id})` : profile.id,
    })
  }
  appendMissingSelectReference(list, currentProfile, copy.referenceNotFound)
  return list
}

/** Format string[] draft entries for multiline textarea display (one item per line). */
export function formatStringListDraft(value: SchemaFieldDraftValue | number | undefined): string {
  if (Array.isArray(value)) return value.join('\n')
  return value === undefined ? '' : String(value)
}

/** Split multiline textarea text into lines during editing without stripping empty trailing lines. */
export function splitStringListDraft(raw: string): string[] {
  return raw === '' ? [] : raw.split(/\r?\n/)
}

/** Trim each line and discard blank entries when committing a string list. */
export function cleanStringListValues(value: ReadonlyArray<string> | string): string[] {
  const lines: ReadonlyArray<string> = typeof value === 'string' ? value.split(/\r?\n/) : value
  return lines.map((line) => line.trim()).filter((line) => line.length > 0)
}
