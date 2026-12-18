/**
 * Pure data model, localized copy, and option builders for `<SchemaFieldControl />`.
 * Zero React/DOM imports; Fast Refresh compliant.
 */
import type { HelmxLocale, NodeInfo, Profile } from '@helmx/protocol/browser'
import { createScopedCopy, formatCopyTemplate, mergeDefinedCopy, type ScopedCopyStrings } from '../internal/scoped-copy.js'
import { DEFAULT_MODEL_PICKER_COPY, ZH_CN_MODEL_PICKER_COPY, type ModelPickerControlCopy } from './model-picker-model.js'

export type SchemaFieldDraftValue = string | boolean | string[]
export interface SchemaFieldSelectOption { value: string; label: string }
export interface ResourceSelectItem { readonly id: string; readonly label: string; readonly description?: string; readonly disabled?: boolean }
export interface ResourceSelectOption extends SchemaFieldSelectOption { description?: string; disabled?: boolean }

export type SchemaFieldSpec =
  | { kind: 'boolean'; switchLabel?: string }
  | { kind: 'select'; options: ReadonlyArray<SchemaFieldSelectOption>; allowUnset?: boolean; unsetValue?: string; unsetLabel?: string }
  | { kind: 'multi-select'; options: ReadonlyArray<SchemaFieldSelectOption> }
  | { kind: 'string-list'; rows?: number; tags?: boolean }
  | { kind: 'number'; minimum?: number; maximum?: number; integer?: boolean; unit?: 'ms' | 's' | 'min' | 'h'; duration?: boolean }
  | { kind: 'model'; allowReset?: boolean; placeholderLabel?: string; resetLabel?: string; resetTitle?: string }
  | { kind: 'node'; allowUnset?: boolean; unsetLabel?: string }
  | { kind: 'profile'; allowUnset?: boolean; unsetLabel?: string }
  | { kind: 'conversation'; allowUnset?: boolean; unsetLabel?: string }
  | { kind: 'timezone'; allowUnset?: boolean; unsetLabel?: string }
  | { kind: 'directory'; nodeId?: string }
  | { kind: 'file'; nodeId?: string }
  | { kind: 'text'; secret?: boolean; mono?: boolean; multiline?: boolean; maxLength?: number; inputType?: 'date' | 'date-time' | 'time' | 'month' | 'url' | 'email' }

const SCHEMA_FIELD_COPY_ENTRIES = {
  switchOn: ['On', '开启'],
  switchOff: ['Off', '关闭'],
  unsetOption: ['Not set', '未设置'],
  modelUnset: ['No model selected', '未选择模型'],
  modelResetTitle: ['Reset to default', '重置为默认值'],
  nodeOffline: ['{node} (offline)', '{node}（离线）'],
  referenceNotFound: ['{value} (not found)', '{value}（不存在）'],
} as const

export function isSchemaTimezoneValue(value: string): boolean {
  // Intl can also accept fixed offsets, which belong to the time format instead.
  if (!/^[a-z][a-z0-9_+/-]*$/i.test(value)) return false
  try {
    new Intl.DateTimeFormat('en', { timeZone: value })
    return true
  } catch { return false }
}

export type SchemaFieldControlCopy = ScopedCopyStrings<typeof SCHEMA_FIELD_COPY_ENTRIES> & {
  modelPicker: ModelPickerControlCopy
}
export interface SchemaFieldControlCopyOverride extends Partial<Omit<SchemaFieldControlCopy, 'modelPicker'>> {
  modelPicker?: Partial<ModelPickerControlCopy>
}

export const SCHEMA_FIELD_COPY = createScopedCopy<
  typeof SCHEMA_FIELD_COPY_ENTRIES,
  SchemaFieldControlCopy,
  SchemaFieldControlCopyOverride,
  { modelPicker: ModelPickerControlCopy }
>(SCHEMA_FIELD_COPY_ENTRIES, {
  extra: { en: { modelPicker: DEFAULT_MODEL_PICKER_COPY }, zhCN: { modelPicker: ZH_CN_MODEL_PICKER_COPY } },
  merge: (base, override) => {
    const { modelPicker, ...rest } = override
    return {
      ...mergeDefinedCopy(base, rest),
      modelPicker: modelPicker !== undefined ? mergeDefinedCopy(base.modelPicker, modelPicker) : base.modelPicker,
    }
  },
})

export const DEFAULT_SCHEMA_FIELD_COPY: Readonly<SchemaFieldControlCopy> = SCHEMA_FIELD_COPY.en
export const ZH_CN_SCHEMA_FIELD_COPY: Readonly<SchemaFieldControlCopy> = SCHEMA_FIELD_COPY.zhCN
export const resolveSchemaFieldCopy = (locale: HelmxLocale): SchemaFieldControlCopy => SCHEMA_FIELD_COPY.resolve(locale)
export const mergeSchemaFieldCopy = (base: SchemaFieldControlCopy, override?: SchemaFieldControlCopyOverride): SchemaFieldControlCopy =>
  SCHEMA_FIELD_COPY.merge(base, override)

export function appendMissingSelectReference(
  list: SchemaFieldSelectOption[],
  current: string | undefined,
  referenceNotFoundTemplate: string,
): void {
  const trimmed = current?.trim() ?? ''
  if (trimmed !== '' && !list.some((opt) => opt.value === trimmed)) {
    list.push({ value: trimmed, label: formatCopyTemplate(referenceNotFoundTemplate, { value: trimmed }) })
  }
}

export interface BuildResourceSelectOptionsConfig {
  readonly allowUnset?: boolean
  readonly unsetValue?: string
  readonly unsetLabel?: string
  readonly missingLabel?: (id: string) => string
  readonly missingPosition?: 'before' | 'after'
}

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

  const rawValues = Array.isArray(currentValue) ? currentValue : currentValue !== undefined ? [currentValue] : []
  const missingEntries: ResourceSelectOption[] = []
  for (const raw of rawValues) {
    if (opts.allowUnset === true && raw === unsetValue) continue
    const trimmed = raw.trim()
    if (trimmed !== '' && !seen.has(trimmed)) {
      seen.add(trimmed)
      missingEntries.push({ value: trimmed, label: opts.missingLabel ? opts.missingLabel(trimmed) : trimmed })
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

export interface BuildEnumSelectOptionsConfig { allowUnset?: boolean; unsetValue?: string; unsetLabel?: string }
export interface BuildCatalogSelectOptionsConfig { allowUnset?: boolean; unsetLabel?: string }

function buildMissingPreservingOptions(
  items: ReadonlyArray<ResourceSelectItem>,
  current: string | ReadonlyArray<string> | undefined,
  copy: Pick<SchemaFieldControlCopy, 'unsetOption' | 'referenceNotFound'>,
  allowUnset: boolean,
  unsetLabel?: string,
  unsetValue?: string,
): SchemaFieldSelectOption[] {
  return buildResourceSelectOptions(items, current, {
    allowUnset,
    unsetValue: unsetValue ?? '',
    unsetLabel: unsetLabel ?? copy.unsetOption,
    missingLabel: (value) => formatCopyTemplate(copy.referenceNotFound, { value }),
    missingPosition: 'after',
  })
}

export const buildEnumSelectOptions = (
  baseOptions: ReadonlyArray<SchemaFieldSelectOption>,
  currentValues: ReadonlyArray<string>,
  copy: Pick<SchemaFieldControlCopy, 'unsetOption' | 'referenceNotFound'>,
  config?: BuildEnumSelectOptionsConfig,
): SchemaFieldSelectOption[] =>
  buildMissingPreservingOptions(
    baseOptions.map((o) => ({ id: o.value, label: o.label })), currentValues, copy,
    config?.allowUnset === true, config?.unsetLabel, config?.unsetValue,
  )

export const buildNodeSelectOptions = (
  nodes: ReadonlyArray<NodeInfo>,
  currentNode: string | undefined,
  copy: Pick<SchemaFieldControlCopy, 'unsetOption' | 'nodeOffline' | 'referenceNotFound'>,
  config?: BuildCatalogSelectOptionsConfig,
): SchemaFieldSelectOption[] =>
  buildMissingPreservingOptions(
    nodes.map((n) => ({ id: n.id, label: n.online ? n.id : formatCopyTemplate(copy.nodeOffline, { node: n.id }) })),
    currentNode, copy, config?.allowUnset !== false, config?.unsetLabel,
  )

export const buildProfileSelectOptions = (
  profiles: ReadonlyArray<Profile>,
  currentProfile: string | undefined,
  copy: Pick<SchemaFieldControlCopy, 'unsetOption' | 'referenceNotFound'>,
  config?: BuildCatalogSelectOptionsConfig,
): SchemaFieldSelectOption[] =>
  buildMissingPreservingOptions(
    profiles.map((p) => ({ id: p.id, label: p.name ? `${p.name} (${p.id})` : p.id })),
    currentProfile, copy, config?.allowUnset !== false, config?.unsetLabel,
  )

export const formatStringListDraft = (value: SchemaFieldDraftValue | number | undefined): string =>
  Array.isArray(value) ? value.join('\n') : value === undefined ? '' : String(value)

export const splitStringListDraft = (raw: string): string[] => (raw === '' ? [] : raw.split(/\r?\n/))

export const cleanStringListValues = (value: ReadonlyArray<string> | string): string[] =>
  (typeof value === 'string' ? value.split(/\r?\n/) : value).map((l) => l.trim()).filter((l) => l.length > 0)
