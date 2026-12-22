/**
 * Pure JSON Schema form extraction, initial-value hydration, validation, and JSON round-trip helpers.
 * Zero React/DOM/Radix dependencies; safe for `@helmx/plugin-client/pure`.
 */
import { activeSchemaFieldBranch, DEFAULT_HELMX_LOCALE, isSchemaDateRangeReversed, isSchemaTemporalValue, isSchemaTimezoneValue, parseNonEmptyLocalizedText, readSchemaFieldCondition, resolveLocalizedText, schemaFormMetadataIssue, schemaValuePath, type HelmxLocale, type LocalizedText, type SchemaDateRangeWidget, type SchemaFieldCondition } from '@helmx/protocol/browser'
import { asPlainRecord, dFiniteNumber, dNonNegInt, dOptionalTrimmedString, formatErrorMessage } from '../client-utils.js'
import { createScopedCopy, formatCopyTemplate, type ScopedCopyStrings } from '../internal/scoped-copy.js'
import type { SchemaFieldDraftValue, SchemaFieldSpec } from './schema-field-model.js'
import { schemaFormRangeEndpoints } from './schema-form-range.js'

export type SchemaFormFieldKind =
  | 'string' | 'number' | 'integer' | 'boolean' | 'enum' | 'multi-enum'
  | 'string-list' | 'model' | 'node' | 'profile' | 'conversation' | 'directory' | 'file' | 'json'
  | 'object' | 'array' | 'dictionary'

export interface SchemaFormEnumOption { value: string; raw: string | number | boolean; label: string }

export interface SchemaFormFieldSpec {
  key: string
  label: string
  description?: string
  required: boolean
  hasDefault: boolean
  defaultValue?: unknown
  kind: SchemaFormFieldKind
  options?: SchemaFormEnumOption[]
  minimum?: number
  maximum?: number
  minItems?: number
  maxItems?: number
  fields?: SchemaFormFieldSpec[]
  item?: SchemaFormFieldSpec
  format?: string
  minLength?: number
  maxLength?: number
  pattern?: RegExp
  uniqueItems?: boolean
  widget?: 'textarea' | 'json' | 'duration' | 'month' | 'tags' | 'timezone' | SchemaDateRangeWidget
  unit?: 'ms' | 's' | 'min' | 'h'
  placeholder?: string
  collapsed?: boolean
  nodeRef?: string
  secret?: boolean
  condition?: { rule: SchemaFieldCondition; selector: Pick<SchemaFormFieldSpec, 'kind' | 'options' | 'defaultValue' | 'hasDefault' | 'required'> }
}

export interface SchemaFormObjectDraft { kind: 'object'; values: SchemaFormValues; touched: Record<string, boolean> }
export interface SchemaFormRow { id: number; name?: string; value: SchemaFormDraftValue }
export interface SchemaFormCollectionDraft { kind: 'array' | 'dictionary'; rows: SchemaFormRow[] }
export type SchemaFormDraftValue = SchemaFieldDraftValue | SchemaFormObjectDraft | SchemaFormCollectionDraft
export type SchemaFormValues = Record<string, SchemaFormDraftValue>
export interface ExtractSchemaFormOptions {
  locale?: HelmxLocale
  maxDepth?: number
  maxFields?: number
  allowSecrets?: boolean
}

export const schemaFormPath = schemaValuePath
export const isSchemaFormKey = (key: string): boolean => key !== '' && !FORBIDDEN_FIELD_KEYS.has(key)
const errorKey = (parent: string, key: string): string => parent === '' && !key.startsWith('/') ? key : schemaFormPath(parent, key)
export function schemaFormFieldError(errors: Readonly<Record<string, string | undefined>> | undefined, parent: string, key: string): string | undefined {
  if (errors === undefined) return undefined
  const path = errorKey(parent, key)
  return (Object.hasOwn(errors, path) ? errors[path] : undefined) ??
    (parent === '' ? errors[schemaFormPath(parent, key)] : undefined)
}

export interface ExtractedSchemaForm { supported: boolean; fields: SchemaFormFieldSpec[]; issue?: 'unsupported_field_tree' | 'unsupported_condition' | 'invalid_metadata' }
export const SCHEMA_FORM_ENUM_UNSET_VALUE = '__unset__'

const SCHEMA_FORM_COPY_ENTRIES = {
  unsetLabel: ['(unset)', '（不指定）'],
  add: ['Add', '添加'],
  browseNodeRequired: ['Select the linked node to browse its files', '选择关联节点后即可浏览其文件'],
  remove: ['Remove', '移除'],
  moveUp: ['Move up', '上移'],
  moveDown: ['Move down', '下移'],
  entryKey: ['Key', '键'],
  entryValue: ['Value', '值'],
  timezone: ['Time offset', '时区偏移'],
  advancedParameters: ['Advanced parameters', '高级参数'],
  containsErrors: ['Contains errors', '有校验错误'],
  rangeStart: ['Start', '开始'],
  rangeEnd: ['End', '结束'],
  rangeReversed: ['End must be on or after start', '结束不能早于开始'],
  fieldInvalidKey: ['Enter a unique, valid key', '请填写有效且不重复的键'],
  fieldInvalidString: ['{label} does not match the required format', '“{label}” 的格式不符合要求'],
  fieldInvalidLength: ['{label} does not match the required length', '“{label}” 的长度不符合要求'],
  fieldDuplicate: ['{label} contains duplicate values', '“{label}” 包含重复值'],
  jsonPlaceholder: ['JSON', 'JSON'],
  fieldRequired: ['{label} is required', '“{label}” 为必填项'],
  fieldInteger: ['{label} must be an integer', '“{label}” 必须为整数'],
  fieldNumber: ['{label} must be a valid number', '“{label}” 必须为有效数字'],
  fieldRangeBetween: ['{label} must be between {min} and {max}', '“{label}” 必须介于 {min} 和 {max} 之间'],
  fieldRangeMin: ['{label} must be >= {min}', '“{label}” 不能小于 {min}'],
  fieldRangeMax: ['{label} must be <= {max}', '“{label}” 不能大于 {max}'],
  fieldMinItemsOne: ['{label} requires at least {minItems} item', '“{label}” 至少需要 {minItems} 项'],
  fieldMinItemsMany: ['{label} requires at least {minItems} items', '“{label}” 至少需要 {minItems} 项'],
  fieldMaxItemsOne: ['{label} allows at most {maxItems} item', '“{label}” 最多允许 {maxItems} 项'],
  fieldMaxItemsMany: ['{label} allows at most {maxItems} items', '“{label}” 最多允许 {maxItems} 项'],
  fieldInvalidJson: ['Invalid JSON for {label}: {message}', '“{label}” JSON 无效：{message}'],
  validationSummaryOne: ['{count} field invalid', '有 {count} 个字段校验未通过'],
  validationSummaryMany: ['{count} fields invalid', '有 {count} 个字段校验未通过'],
} as const

export type SchemaFormCopy = ScopedCopyStrings<typeof SCHEMA_FORM_COPY_ENTRIES>

export const SCHEMA_FORM_COPY = createScopedCopy(SCHEMA_FORM_COPY_ENTRIES)
export const DEFAULT_SCHEMA_FORM_COPY: Readonly<SchemaFormCopy> = SCHEMA_FORM_COPY.en
export const ZH_CN_SCHEMA_FORM_COPY: Readonly<SchemaFormCopy> = SCHEMA_FORM_COPY.zhCN
export const resolveSchemaFormCopy = (locale: HelmxLocale = DEFAULT_HELMX_LOCALE): SchemaFormCopy => SCHEMA_FORM_COPY.resolve(locale)
export const mergeSchemaFormCopy = (base: SchemaFormCopy, override?: Partial<SchemaFormCopy>): SchemaFormCopy =>
  SCHEMA_FORM_COPY.merge(base, override)

const FORBIDDEN_FIELD_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const STRING_FORMATS: Readonly<Record<string, SchemaFormFieldKind>> = {
  model: 'model', node: 'node', profile: 'profile', directory: 'directory', file: 'file',
}
const PLAIN_STRING_KINDS = new Set<SchemaFormFieldKind>(['string', 'model', 'node', 'profile', 'directory', 'file'])
const NUMERIC_KINDS = new Set<SchemaFormFieldKind>(['number', 'integer', 'conversation'])
const has = (record: object | undefined, key: string): boolean => record !== undefined && Object.hasOwn(record, key)
const isPrimitiveEnumItem = (v: unknown): v is string | number | boolean =>
  typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'

function classifyFieldKind(propSchema: Record<string, unknown>, locale?: HelmxLocale): { kind: SchemaFormFieldKind; options?: SchemaFormEnumOption[] } {
  const rawEnum = propSchema['enum']
  if (Array.isArray(rawEnum) && rawEnum.length > 0 && rawEnum.every(isPrimitiveEnumItem)) {
    return {
      kind: 'enum',
      options: rawEnum.map((raw, idx) => ({ value: `opt:${idx}`, raw, label: typeof raw === 'string' ? (raw === '' ? '""' : raw) : String(raw) })),
    }
  }
  const alternatives = propSchema['oneOf']
  if (Array.isArray(alternatives) && alternatives.length > 0) {
    const options = alternatives.map((option, index) => {
      const entry = asPlainRecord(option)
      const raw = entry?.['const']
      if (entry === undefined || !isPrimitiveEnumItem(raw) || Object.keys(entry).some((key) => !['type', 'const', 'title', 'description', 'x-helmx'].includes(key))) return undefined
      return { value: `opt:${index}`, raw, label: localizedMeta(entry, 'title', locale) ?? String(raw) }
    })
    if (options.every((option) => option !== undefined) && new Set(options.map((option) => option.raw)).size === options.length) return { kind: 'enum', options }
    return { kind: 'json' }
  }
  if (['$ref', 'anyOf', 'allOf', 'not'].some((key) => has(propSchema, key)) || has(propSchema, 'if') && !readSchemaFieldCondition(propSchema)) return { kind: 'json' }
  const typeVal = propSchema['type']
  if (typeVal === 'array') {
    const items = asPlainRecord(propSchema['items'])
    if (items !== undefined && items['type'] === 'string') {
      const itemEnum = items['enum']
      if (Array.isArray(itemEnum) && itemEnum.length > 0 && itemEnum.every((v): v is string => typeof v === 'string')) {
        return { kind: 'multi-enum', options: itemEnum.map((raw) => ({ value: raw, raw, label: raw === '' ? '""' : raw })) }
      }
      if (Object.keys(items).every((key) => key === 'type')) return { kind: 'string-list' }
    }
    return { kind: items === undefined ? 'json' : 'array' }
  }
  if (typeVal === 'object' && asPlainRecord(propSchema['properties']) !== undefined && !asPlainRecord(propSchema['additionalProperties'])) return { kind: 'object' }
  const dictionary = asPlainRecord(propSchema['additionalProperties'])
  if (typeVal === 'object' && !has(propSchema, 'properties') && ['string', 'integer', 'number', 'boolean'].includes(String(dictionary?.['type']))) return { kind: 'dictionary' }
  if (typeVal === 'integer' && propSchema['format'] === 'conversation') return { kind: 'conversation' }
  if (typeVal === 'boolean' || typeVal === 'integer' || typeVal === 'number') return { kind: typeVal }
  if (typeVal === 'string') {
    const fmt = propSchema['format']
    return { kind: typeof fmt === 'string' && has(STRING_FORMATS, fmt) ? STRING_FORMATS[fmt]! : 'string' }
  }
  return { kind: 'json' }
}

export const allowsUnsetChoice = (field: Pick<SchemaFormFieldSpec, 'required' | 'hasDefault' | 'defaultValue'>): boolean =>
  !field.required && (!field.hasDefault || field.defaultValue === '')

export function toSchemaFieldSpec(field: SchemaFormFieldSpec, unsetLabel?: string, browseNodeId?: string): SchemaFieldSpec {
  const allowUnset = allowsUnsetChoice(field)
  const unsetOpt = unsetLabel !== undefined ? { unsetLabel } : {}
  switch (field.kind) {
    case 'boolean': return { kind: 'boolean', switchLabel: field.description ?? field.label }
    case 'enum':
      return {
        kind: 'select', options: (field.options ?? []).map(({ value, label }) => ({ value, label })),
        allowUnset, unsetValue: SCHEMA_FORM_ENUM_UNSET_VALUE, ...unsetOpt,
      }
    case 'multi-enum': return { kind: 'multi-select', options: (field.options ?? []).map(({ value, label }) => ({ value, label })) }
    case 'string-list': return { kind: 'string-list', rows: 3, tags: field.widget === 'tags' }
    case 'number':
    case 'integer':
      return {
        kind: 'number', ...(field.widget === 'duration' ? { unit: field.unit ?? 'ms', duration: true } : field.unit ? { unit: field.unit } : {}), integer: field.kind === 'integer',
        ...(field.minimum !== undefined ? { minimum: field.minimum } : {}),
        ...(field.maximum !== undefined ? { maximum: field.maximum } : {}),
      }
    case 'conversation': return { kind: 'conversation', allowUnset, ...unsetOpt }
    case 'model': return { kind: 'model', allowReset: allowUnset }
    case 'node':
    case 'profile': return { kind: field.kind, allowUnset, ...unsetOpt }
    case 'directory':
    case 'file': return { kind: field.kind, ...(browseNodeId !== undefined ? { nodeId: browseNodeId } : {}) }
    case 'json': return { kind: 'text', multiline: true, mono: true }
    case 'string': return field.widget === 'timezone' ? { kind: 'timezone', allowUnset, ...unsetOpt } : {
      kind: 'text', multiline: field.widget === 'textarea', secret: field.secret, maxLength: field.maxLength,
      inputType: field.widget === 'month' ? 'month'
        : field.format === 'date' || field.format === 'date-time' || field.format === 'time' ? field.format
          : field.format === 'uri' || field.format === 'url' ? 'url' : field.format === 'email' ? 'email' : undefined,
    }
    default: throw new Error(`Structured field ${field.key} has no scalar control`)
  }
}

export function resolveSchemaFieldPlaceholder(field: SchemaFormFieldSpec, unsetLabel: string, jsonPlaceholder = 'JSON'): string | undefined {
  if (field.placeholder !== undefined) return field.placeholder
  if (field.widget === 'timezone') return undefined
  if (field.kind === 'boolean' || field.kind === 'multi-enum' || field.kind === 'model') return undefined
  if (field.kind === 'enum' || field.kind === 'node' || field.kind === 'profile') return allowsUnsetChoice(field) ? unsetLabel : undefined
  if (field.hasDefault) {
    if (field.kind === 'json') return JSON.stringify(field.defaultValue)
    if (field.kind === 'string-list' && Array.isArray(field.defaultValue)) return field.defaultValue.join('\n')
    return String(field.defaultValue)
  }
  return field.kind === 'json' ? jsonPlaceholder : undefined
}

function localizedMeta(schema: Record<string, unknown>, key: 'title' | 'description', locale?: HelmxLocale): string | undefined {
  const metadata = asPlainRecord(schema['x-helmx'])
  const text = parseNonEmptyLocalizedText(metadata?.[key]) as LocalizedText | undefined
  return (text === undefined ? undefined : resolveLocalizedText(text, locale ?? DEFAULT_HELMX_LOCALE)) ?? dOptionalTrimmedString(schema[key])
}

export function extractSchemaFormFields(schema: unknown, options: ExtractSchemaFormOptions = {}): ExtractedSchemaForm {
  let budget = options.maxFields ?? 256
  let issue: ExtractedSchemaForm['issue']
  const fieldsFor = (record: Record<string, unknown>, depth: number): SchemaFormFieldSpec[] => {
    const properties = asPlainRecord(record['properties'])
    if (properties === undefined) return []
    const rule = readSchemaFieldCondition(record)
    if (!rule && ['if', 'then', 'else'].some((key) => has(record, key))) { issue = 'unsupported_condition'; return [] }
    const required = Array.isArray(record['required']) ? new Set(record['required']) : new Set()
    const fields = Object.entries(properties).flatMap(([key, raw]) => {
      const prop = asPlainRecord(raw)
      if (!isSchemaFormKey(key) || prop === undefined || issue !== undefined) return []
      const field = extract(prop, key, required.has(key), depth)
      return field === undefined ? [] : [field]
    })
    if (!rule) return fields
    const selector = fields.find((field) => field.key === rule.field)
    if (selector?.kind !== 'enum' && selector?.kind !== 'boolean') { issue = 'unsupported_condition'; return [] }
    return fields.map((field) => rule.matched.required.has(field.key) || rule.matched.forbidden.has(field.key) || rule.otherwise.required.has(field.key) || rule.otherwise.forbidden.has(field.key)
      ? { ...field, condition: { rule, selector } } : field)
  }
  const extract = (prop: Record<string, unknown>, key: string, required: boolean, depth: number): SchemaFormFieldSpec | undefined => {
    if (--budget < 0 || depth > (options.maxDepth ?? 8)) { issue = 'unsupported_field_tree'; return undefined }
    if (schemaFormMetadataIssue(prop) !== undefined) { issue = 'invalid_metadata'; return undefined }
    const metadata = asPlainRecord(prop['x-helmx'])
    const secret = metadata?.['secret'] === true || prop['writeOnly'] === true
    if (secret && (!options.allowSecrets || depth !== 1 || prop['type'] !== 'string')) { issue = 'unsupported_field_tree'; return undefined }
    const widget = metadata?.['widget']
    const unit = metadata?.['unit']
    const placeholder = parseNonEmptyLocalizedText(metadata?.['placeholder'])
    const { kind, options: choices } = widget === 'json' && !secret ? { kind: 'json' as const } : classifyFieldKind(prop, options.locale)
    const itemSchema = kind === 'array' ? asPlainRecord(prop['items']) : kind === 'dictionary' ? asPlainRecord(prop['additionalProperties']) : undefined
    let pattern: RegExp | undefined
    // Only the server executes arbitrary patterns. Forms give immediate feedback for bounded built-in formats.
    if (widget === 'month') pattern = /^\d{4}-(0[1-9]|1[0-2])$/
    return {
      key, label: localizedMeta(prop, 'title', options.locale) ?? key, description: localizedMeta(prop, 'description', options.locale),
      required, kind, hasDefault: !secret && has(prop, 'default'), defaultValue: secret ? undefined : prop['default'], options: choices,
      minimum: dFiniteNumber(prop['minimum']), maximum: dFiniteNumber(prop['maximum']),
      minItems: dNonNegInt(prop[kind === 'dictionary' ? 'minProperties' : 'minItems']),
      maxItems: dNonNegInt(prop[kind === 'dictionary' ? 'maxProperties' : 'maxItems']),
      minLength: dNonNegInt(prop['minLength']), maxLength: dNonNegInt(prop['maxLength']),
      format: dOptionalTrimmedString(prop['format']), pattern, uniqueItems: prop['uniqueItems'] === true,
      fields: kind === 'object' ? fieldsFor(prop, depth + 1) : undefined,
      item: itemSchema === undefined ? undefined : extract(itemSchema, '', true, depth + 1),
      widget: !secret && (widget === 'textarea' || widget === 'json' || widget === 'duration' || widget === 'month' || widget === 'tags' ||
        widget === 'timezone' || widget === 'date-range' || widget === 'time-range' || widget === 'date-time-range') ? widget : undefined,
      unit: unit === 'ms' || unit === 's' || unit === 'min' || unit === 'h' ? unit : undefined,
      placeholder: placeholder === undefined ? undefined : resolveLocalizedText(placeholder, options.locale ?? DEFAULT_HELMX_LOCALE),
      collapsed: metadata?.['collapsed'] === true, nodeRef: dOptionalTrimmedString(metadata?.['nodeRef']), secret,
    }
  }
  const root = asPlainRecord(schema)
  if (root?.['type'] !== 'object') return { supported: false, fields: [] }
  if (schemaFormMetadataIssue(root) !== undefined) return { supported: false, fields: [], issue: 'invalid_metadata' }
  const fields = fieldsFor(root, 1)
  return issue ? { supported: false, fields: [], issue } : { supported: fields.length > 0, fields }
}

export const isStructuredDraft = (draft: SchemaFormDraftValue | undefined): draft is SchemaFormObjectDraft | SchemaFormCollectionDraft =>
  typeof draft === 'object' && !Array.isArray(draft)

export function emptySchemaFormDraft(field: SchemaFormFieldSpec): SchemaFormDraftValue {
  if (field.kind === 'object') return { kind: 'object', ...buildSchemaFormInitialState(field.fields ?? []) }
  if (field.kind === 'array' || field.kind === 'dictionary') return { kind: field.kind, rows: [] }
  if (field.kind === 'boolean') return false
  if (field.kind === 'multi-enum' || field.kind === 'string-list') return []
  return ''
}

function hydrateFieldValue(field: SchemaFormFieldSpec, rawValue: unknown, budget: { rows: number }): { ok: true; draft: SchemaFormDraftValue } | { ok: false } {
  if (field.kind === 'object') {
    const record = asPlainRecord(rawValue)
    if (record === undefined) return { ok: false }
    const hydrated = hydrateRecord(field.fields ?? [], record, budget)
    return hydrated.ok ? { ok: true, draft: { kind: 'object', values: hydrated.values, touched: hydrated.touched } } : { ok: false }
  }
  if (field.kind === 'array' || field.kind === 'dictionary') {
    const item = field.item
    const record = field.kind === 'dictionary' ? asPlainRecord(rawValue) : undefined
    const entries = record !== undefined ? Object.entries(record)
      : field.kind === 'array' && Array.isArray(rawValue) ? rawValue.map((v) => [undefined, v] as const) : undefined
    if (item === undefined || entries === undefined || (budget.rows -= entries.length) < 0) return { ok: false }
    const rows: SchemaFormRow[] = []
    for (const [name, value] of entries) {
      const row = hydrateFieldValue(item, value, budget)
      if (!row.ok || (name !== undefined && !isSchemaFormKey(name))) return { ok: false }
      rows.push({ id: rows.length, name, value: row.draft })
    }
    return { ok: true, draft: { kind: field.kind, rows } }
  }
  if (field.kind === 'boolean') return typeof rawValue === 'boolean' ? { ok: true, draft: rawValue } : { ok: false }
  if (field.kind === 'enum') {
    const matched = field.options?.find((o) => o.raw === rawValue)
    if (matched !== undefined) return { ok: true, draft: matched.value }
    if (typeof rawValue === 'string' && rawValue !== '' && rawValue !== SCHEMA_FORM_ENUM_UNSET_VALUE && !(field.options?.some((o) => o.value === rawValue) ?? false)) {
      return { ok: true, draft: rawValue }
    }
    return { ok: false }
  }
  if (field.kind === 'multi-enum' || field.kind === 'string-list') {
    return Array.isArray(rawValue) && (budget.rows -= rawValue.length) >= 0 && rawValue.every((e): e is string => typeof e === 'string') ? { ok: true, draft: [...rawValue] } : { ok: false }
  }
  if (PLAIN_STRING_KINDS.has(field.kind)) return typeof rawValue === 'string' ? { ok: true, draft: rawValue } : { ok: false }
  if (NUMERIC_KINDS.has(field.kind)) {
    return typeof rawValue === 'number' && Number.isFinite(rawValue) && (field.kind === 'number' || Number.isInteger(rawValue))
      ? { ok: true, draft: String(rawValue) }
      : { ok: false }
  }
  try {
    const encoded = JSON.stringify(rawValue)
    return encoded !== undefined ? { ok: true, draft: encoded } : { ok: false }
  } catch { return { ok: false } }
}

export const MAX_SCHEMA_FORM_ROWS = 128

export function buildSchemaFormInitialState(
  fields: ReadonlyArray<SchemaFormFieldSpec>,
  initialValues?: unknown,
  maxRows = MAX_SCHEMA_FORM_ROWS,
): { values: SchemaFormValues; touched: Record<string, boolean>; invalidFields: string[] } {
  return initializeFields(fields, initialValues, { rows: maxRows })
}

function initializeFields(fields: ReadonlyArray<SchemaFormFieldSpec>, initialValues: unknown, budget: { rows: number }) {
  const values: SchemaFormValues = {}
  const touched: Record<string, boolean> = {}
  const initial = asPlainRecord(initialValues)
  const invalidFields: string[] = []
  for (const field of fields) {
    const explicit = !field.secret && has(initial, field.key) && initial?.[field.key] !== undefined
    const incoming = explicit ? initial?.[field.key] : field.defaultValue
    if (incoming !== undefined) {
      const hydrated = hydrateFieldValue(field, incoming, budget)
      if (hydrated.ok) { values[field.key] = hydrated.draft; if (explicit) touched[field.key] = true; continue }
      invalidFields.push(field.key)
    }
    if (field.kind !== 'object' && field.kind !== 'array' && field.kind !== 'dictionary') values[field.key] = emptySchemaFormDraft(field)
  }
  return { values, touched, invalidFields }
}

export const buildSchemaFormInitialValues = (
  fields: ReadonlyArray<SchemaFormFieldSpec>, initialValues?: unknown,
): SchemaFormValues => buildSchemaFormInitialState(fields, initialValues).values

export function schemaFormFieldState(field: SchemaFormFieldSpec, values: Readonly<Record<string, SchemaFormDraftValue | undefined>>, touched?: Readonly<Record<string, boolean>>): { required: boolean; hidden: boolean } {
  if (!field.condition) return { required: field.required, hidden: false }
  const { rule, selector } = field.condition
  const draft = values[rule.field]
  const raw = selector.kind === 'enum' ? selector.options?.find((choice) => choice.value === draft)?.raw
    : typeof draft === 'boolean' && (draft || selector.required || selector.hasDefault || touched?.[rule.field] === true) ? draft : undefined
  const branch = activeSchemaFieldBranch(rule, raw)
  return { required: field.required || branch.required.has(field.key), hidden: branch.forbidden.has(field.key) }
}

export interface ValidateSchemaFormOptions {
  touched?: Readonly<Record<string, boolean>>
  copy?: Partial<SchemaFormCopy>
  omitDefaults?: boolean
  partial?: boolean
  maxRows?: number
  omitPaths?: readonly string[]
}
export type ValidateSchemaFormResult =
  | { ok: true; payload: Record<string, unknown> }
  | { ok: false; fieldErrors: Record<string, string>; summary: string; partialPayload?: Record<string, unknown> }

function validateField(
  field: SchemaFormFieldSpec,
  raw: SchemaFieldDraftValue | undefined,
  isTouched: boolean,
  copy: SchemaFormCopy,
): { value?: unknown; hasValue?: boolean; error?: string } {
  const reqErr = () => ({ error: formatCopyTemplate(copy.fieldRequired, { label: field.label }) })
  switch (field.kind) {
    case 'boolean':
      return field.required || field.hasDefault || isTouched || raw === true ? { hasValue: true, value: Boolean(raw) } : {}
    case 'multi-enum':
    case 'string-list': {
      const rawList = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : []
      const normalized = [...rawList]
      if (normalized.length === 0) {
        if (!field.required && !field.hasDefault && !isTouched) return {}
      }
      if (field.minItems !== undefined && normalized.length < field.minItems) {
        return { error: formatCopyTemplate(field.minItems === 1 ? copy.fieldMinItemsOne : copy.fieldMinItemsMany, { label: field.label, minItems: field.minItems }) }
      }
      if (field.uniqueItems && new Set(normalized).size !== normalized.length) return { error: formatCopyTemplate(copy.fieldDuplicate, { label: field.label }) }
      if (field.maxItems !== undefined && normalized.length > field.maxItems) {
        return { error: formatCopyTemplate(field.maxItems === 1 ? copy.fieldMaxItemsOne : copy.fieldMaxItemsMany, { label: field.label, maxItems: field.maxItems }) }
      }
      return { hasValue: true, value: normalized }
    }
    case 'enum': {
      const strVal = typeof raw === 'string' ? raw : ''
      if (strVal === '' || strVal === SCHEMA_FORM_ENUM_UNSET_VALUE) return field.required ? reqErr() : {}
      const opt = field.options?.find((o) => o.value === strVal)
      return opt === undefined ? { error: formatCopyTemplate(copy.fieldInvalidString, { label: field.label }) } : { hasValue: true, value: opt.raw }
    }
    case 'number':
    case 'integer':
    case 'conversation': {
      const trimmed = typeof raw === 'string' ? raw.trim() : ''
      if (trimmed === '') return field.required ? reqErr() : {}
      const num = Number(trimmed)
      if (!Number.isFinite(num) || (field.kind !== 'number' && !Number.isInteger(num))) {
        return { error: formatCopyTemplate(field.kind !== 'number' ? copy.fieldInteger : copy.fieldNumber, { label: field.label }) }
      }
      if ((field.minimum !== undefined && num < field.minimum) || (field.maximum !== undefined && num > field.maximum)) {
        const tmpl = field.minimum !== undefined && field.maximum !== undefined
          ? copy.fieldRangeBetween : field.minimum !== undefined ? copy.fieldRangeMin : copy.fieldRangeMax
        return { error: formatCopyTemplate(tmpl, { label: field.label, min: field.minimum ?? '', max: field.maximum ?? '' }) }
      }
      return { hasValue: true, value: num }
    }
    case 'json': {
      const trimmed = typeof raw === 'string' ? raw.trim() : ''
      if (trimmed === '') return field.required ? reqErr() : {}
      try { return { hasValue: true, value: JSON.parse(trimmed) as unknown } }
      catch (err) { return { error: formatCopyTemplate(copy.fieldInvalidJson, { label: field.label, message: formatErrorMessage(err) }) } }
    }
    default: {
      const strVal = typeof raw === 'string' ? raw : ''
      const timezone = field.kind === 'string' && field.widget === 'timezone'
      if (strVal === '' && (timezone || field.secret || !(isTouched || field.hasDefault && field.defaultValue === ''))) return field.required ? reqErr() : {}
      const length = [...strVal].length
      if ((field.minLength !== undefined && length < field.minLength) || (field.maxLength !== undefined && length > field.maxLength)) {
        return { error: formatCopyTemplate(copy.fieldInvalidLength, { label: field.label }) }
      }
      if ((timezone && !isSchemaTimezoneValue(strVal)) || !validStringFormat(strVal, field.format) || field.pattern?.test(strVal) === false) {
        return { error: formatCopyTemplate(copy.fieldInvalidString, { label: field.label }) }
      }
      return { hasValue: true, value: strVal }
    }
  }
}

function validStringFormat(value: string, format: string | undefined): boolean {
  if (format === 'date' || format === 'date-time' || format === 'time') return isSchemaTemporalValue(format, value)
  if (format === 'uri' || format === 'url') {
    try { new URL(value); return !/\s/.test(value) } catch { return false }
  }
  if (format === 'email') return /^[^\s@]+@[^\s@]+$/.test(value)
  return true
}

export function validateAndBuildSchemaFormPayload(
  fields: ReadonlyArray<SchemaFormFieldSpec>,
  formValues: Readonly<Record<string, SchemaFormDraftValue | undefined>>,
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
  options: ValidateSchemaFormOptions = {},
): ValidateSchemaFormResult {
  const copy = mergeSchemaFormCopy(resolveSchemaFormCopy(locale), options.copy)
  const fieldErrors: Record<string, string> = {}
  const maxRows = options.maxRows ?? MAX_SCHEMA_FORM_ROWS
  const omitted = new Set(options.omitPaths)
  let remainingRows = maxRows
  const putError = (path: string, message: string): void => { fieldErrors[path] = message }
  const compileRecord = (specs: ReadonlyArray<SchemaFormFieldSpec>, values: Readonly<Record<string, SchemaFormDraftValue | undefined>>, touched: Readonly<Record<string, boolean>> | undefined, parent: string): Record<string, unknown> => {
    const out: Record<string, unknown> = {}
    for (const field of specs) {
      const path = schemaFormPath(parent, field.key)
      const state = schemaFormFieldState(field, values, touched)
      if (state.hidden || omitted.has(path)) continue
      const spec = state.required !== field.required ? { ...field, required: state.required } : field
      const result = compileField(spec, values[field.key], touched?.[field.key] === true, errorKey(parent, field.key), path)
      if (result !== undefined) out[field.key] = result
    }
    return out
  }
  const compileField = (field: SchemaFormFieldSpec, raw: SchemaFormDraftValue | undefined, touched: boolean, reportAt: string, path: string): unknown => {
    const required = field.required && !options.partial
    if (field.hasDefault && options.omitDefaults && (!touched || raw === undefined)) return undefined
    const missing = () => {
      if (required) putError(reportAt, formatCopyTemplate(copy.fieldRequired, { label: field.label }))
      return undefined
    }
    const range = (size: number): boolean => {
      const { minItems, maxItems } = field
      if (!options.partial && minItems !== undefined && size < minItems) {
        putError(reportAt, formatCopyTemplate(minItems === 1 ? copy.fieldMinItemsOne : copy.fieldMinItemsMany, { label: field.label, minItems }))
        return false
      }
      if (size > (maxItems ?? MAX_SCHEMA_FORM_ROWS)) {
        putError(reportAt, formatCopyTemplate(copy.fieldMaxItemsMany, { label: field.label, maxItems: maxItems ?? MAX_SCHEMA_FORM_ROWS }))
        return false
      }
      return true
    }
    if (field.kind === 'object') {
      if (!isStructuredDraft(raw) || raw.kind !== 'object') {
        if ([...omitted].some((pointer) => pointer.startsWith(`${path}/`))) return undefined
        return missing()
      }
      const record = compileRecord(field.fields ?? [], raw.values, raw.touched, path)
      const endpoints = schemaFormRangeEndpoints(field)
      if (endpoints !== undefined && ['start', 'end'].every((key) => !omitted.has(schemaFormPath(path, key))) &&
        ![endpoints.start, endpoints.end].some((endpoint) => schemaFormFieldState(endpoint, raw.values, raw.touched).hidden)) {
        const startPath = schemaFormPath(path, 'start')
        const endPath = schemaFormPath(path, 'end')
        if (!Object.hasOwn(fieldErrors, startPath) && !Object.hasOwn(fieldErrors, endPath) && isSchemaDateRangeReversed(
          field.widget, record['start'] ?? endpoints.start.defaultValue, record['end'] ?? endpoints.end.defaultValue,
        )) putError(endPath, copy.rangeReversed)
      }
      return record
    }
    if (field.kind === 'array' || field.kind === 'dictionary') {
      if (!isStructuredDraft(raw) || raw.kind !== field.kind || field.item === undefined) return missing()
      if ((remainingRows -= raw.rows.length) < 0) { putError(reportAt, formatCopyTemplate(copy.fieldMaxItemsMany, { label: field.label, maxItems: maxRows })); return undefined }
      if (!range(raw.rows.length)) return undefined
      const array: unknown[] = []
      const dictionary: Record<string, unknown> = {}
      const seen = new Set<string>()
      for (const [index, row] of raw.rows.entries()) {
        const name = row.name ?? ''
        if (raw.kind === 'dictionary' && (!isSchemaFormKey(name) || seen.has(name))) { putError(schemaFormPath(path, index), copy.fieldInvalidKey); continue }
        seen.add(name)
        const rowPath = schemaFormPath(path, raw.kind === 'dictionary' ? name : index)
        const rowValue = compileField({ ...field.item, label: raw.kind === 'dictionary' ? name : `${field.label} ${index + 1}` }, row.value, true, rowPath, rowPath)
        if (rowValue === undefined) {
          if (options.partial) putError(rowPath, formatCopyTemplate(copy.fieldRequired, { label: field.label }))
          continue
        }
        if (raw.kind === 'array') array.push(rowValue)
        else dictionary[name] = rowValue
      }
      if (field.uniqueItems && new Set(array.map((item) => JSON.stringify(item))).size !== array.length) putError(reportAt, formatCopyTemplate(copy.fieldDuplicate, { label: field.label }))
      return raw.kind === 'array' ? array : dictionary
    }
    if (isStructuredDraft(raw)) return missing()
    if (Array.isArray(raw) && (remainingRows -= raw.length) < 0) {
      putError(reportAt, formatCopyTemplate(copy.fieldMaxItemsMany, { label: field.label, maxItems: maxRows }))
      return undefined
    }
    const result = validateField(required === field.required ? field : { ...field, required }, raw, touched, copy)
    if (result.error !== undefined) putError(reportAt, result.error)
    return result.hasValue ? result.value : undefined
  }
  const payload = compileRecord(fields, formValues, options.touched, '')
  const count = Object.keys(fieldErrors).length
  return count === 0 ? { ok: true, payload } : {
    ok: false, fieldErrors, summary: formatCopyTemplate(count === 1 ? copy.validationSummaryOne : copy.validationSummaryMany, { count }),
    ...(options.partial ? { partialPayload: payload } : {}),
  }
}

export function serializeSchemaFormValuesToJson(
  fields: ReadonlyArray<SchemaFormFieldSpec>,
  values: Readonly<Record<string, SchemaFormDraftValue | undefined>>,
  touched?: Readonly<Record<string, boolean>>,
): string {
  const compiled = validateAndBuildSchemaFormPayload(fields, values, DEFAULT_HELMX_LOCALE, { touched, partial: true })
  if (!compiled.ok) throw new Error(compiled.summary)
  return Object.keys(compiled.payload).length === 0 ? '' : JSON.stringify(compiled.payload, null, 2)
}

export type HydrateSchemaFormErrorReason = 'invalid_json' | 'not_object' | 'unknown_keys' | 'incompatible_value'
export type HydrateSchemaFormResult =
  | { ok: true; values: SchemaFormValues; touched: Record<string, boolean> }
  | { ok: false; reason: HydrateSchemaFormErrorReason; detail?: string }

function hydrateRecord(fields: ReadonlyArray<SchemaFormFieldSpec>, record: Record<string, unknown>, budget: { rows: number }): HydrateSchemaFormResult {
  const known = new Set(fields.map((field) => field.key))
  const unknown = Object.keys(record).filter((key) => !known.has(key))
  if (unknown.length > 0) return { ok: false, reason: 'unknown_keys', detail: unknown.join(', ') }
  const initial = initializeFields(fields.filter((field) => !has(record, field.key)), undefined, budget)
  if (initial.invalidFields.length > 0) return { ok: false, reason: 'incompatible_value', detail: initial.invalidFields[0] }
  for (const field of fields) {
    if (!has(record, field.key)) continue
    const hydrated = hydrateFieldValue(field, record[field.key], budget)
    if (!hydrated.ok) return { ok: false, reason: 'incompatible_value', detail: field.label }
    initial.values[field.key] = hydrated.draft
    initial.touched[field.key] = true
  }
  return { ok: true, ...initial }
}

export function hydrateSchemaFormValuesFromJson(fields: ReadonlyArray<SchemaFormFieldSpec>, jsonText: string): HydrateSchemaFormResult {
  if (jsonText.trim() === '') return { ok: true, ...buildSchemaFormInitialState(fields) }
  let parsed: unknown
  try { parsed = JSON.parse(jsonText) } catch { return { ok: false, reason: 'invalid_json' } }
  const record = asPlainRecord(parsed)
  return record === undefined ? { ok: false, reason: 'not_object' } : hydrateRecord(fields, record, { rows: MAX_SCHEMA_FORM_ROWS })
}
