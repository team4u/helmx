/**
 * Pure JSON Schema form extraction, initial-value hydration, validation, and
 * JSON round-trip helpers shared by `<SchemaForm />`, `builtin:workflow`,
 * `builtin:json-render`, and external plugin forms.
 *
 * Zero React/DOM/Radix dependencies; safe for both `@helmx/plugin-client` and
 * `@helmx/plugin-client/pure` as well as Fast Refresh imports from `.tsx`.
 */
import { DEFAULT_HELMX_LOCALE, type HelmxLocale } from '@helmx/protocol/browser'
import {
  cleanStringListValues,
  type SchemaFieldDraftValue,
  type SchemaFieldSpec,
} from './schema-field-model.js'

export type SchemaFormFieldKind =
  | 'string'
  | 'number'
  | 'integer'
  | 'boolean'
  | 'enum'
  | 'multi-enum'
  | 'string-list'
  | 'model'
  | 'node'
  | 'profile'
  | 'directory'
  | 'file'
  | 'json'

export interface SchemaFormEnumOption {
  value: string
  raw: string | number | boolean
  label: string
}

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
}

export interface ExtractedSchemaForm {
  supported: boolean
  fields: SchemaFormFieldSpec[]
}

export const SCHEMA_FORM_ENUM_UNSET_VALUE = '__unset__'

export interface SchemaFormCopy {
  unsetLabel: string
  jsonPlaceholder: string
  fieldRequired: string
  fieldInteger: string
  fieldNumber: string
  fieldRangeBetween: string
  fieldRangeMin: string
  fieldRangeMax: string
  fieldMinItemsOne: string
  fieldMinItemsMany: string
  fieldMaxItemsOne: string
  fieldMaxItemsMany: string
  fieldInvalidJson: string
  validationSummaryOne: string
  validationSummaryMany: string
}

export const DEFAULT_SCHEMA_FORM_COPY: Readonly<SchemaFormCopy> = Object.freeze({
  unsetLabel: '(unset)',
  jsonPlaceholder: 'JSON',
  fieldRequired: '{label} is required',
  fieldInteger: '{label} must be an integer',
  fieldNumber: '{label} must be a valid number',
  fieldRangeBetween: '{label} must be between {min} and {max}',
  fieldRangeMin: '{label} must be >= {min}',
  fieldRangeMax: '{label} must be <= {max}',
  fieldMinItemsOne: '{label} requires at least {minItems} item',
  fieldMinItemsMany: '{label} requires at least {minItems} items',
  fieldMaxItemsOne: '{label} allows at most {maxItems} item',
  fieldMaxItemsMany: '{label} allows at most {maxItems} items',
  fieldInvalidJson: 'Invalid JSON for {label}: {message}',
  validationSummaryOne: '{count} field invalid',
  validationSummaryMany: '{count} fields invalid',
})

export const ZH_CN_SCHEMA_FORM_COPY: Readonly<SchemaFormCopy> = Object.freeze({
  unsetLabel: '（不指定）',
  jsonPlaceholder: 'JSON',
  fieldRequired: '“{label}” 为必填项',
  fieldInteger: '“{label}” 必须为整数',
  fieldNumber: '“{label}” 必须为有效数字',
  fieldRangeBetween: '“{label}” 必须介于 {min} 和 {max} 之间',
  fieldRangeMin: '“{label}” 不能小于 {min}',
  fieldRangeMax: '“{label}” 不能大于 {max}',
  fieldMinItemsOne: '“{label}” 至少需要 {minItems} 项',
  fieldMinItemsMany: '“{label}” 至少需要 {minItems} 项',
  fieldMaxItemsOne: '“{label}” 最多允许 {maxItems} 项',
  fieldMaxItemsMany: '“{label}” 最多允许 {maxItems} 项',
  fieldInvalidJson: '“{label}” JSON 无效：{message}',
  validationSummaryOne: '有 {count} 个字段校验未通过',
  validationSummaryMany: '有 {count} 个字段校验未通过',
})

const FORBIDDEN_FIELD_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function asPlainRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function isPrimitiveEnumItem(v: unknown): v is string | number | boolean {
  return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'
}

function formatCopy(template: string, vars: Readonly<Record<string, string | number>>): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) =>
    Object.hasOwn(vars, key) ? String(vars[key]) : match,
  )
}

/** Resolve built-in bilingual copy for `<SchemaForm />` and validation errors. */
export function resolveSchemaFormCopy(locale: HelmxLocale = DEFAULT_HELMX_LOCALE): SchemaFormCopy {
  return locale === 'zh-CN' ? ZH_CN_SCHEMA_FORM_COPY : DEFAULT_SCHEMA_FORM_COPY
}

/** Merge base `SchemaFormCopy` with optional caller overrides. */
export function mergeSchemaFormCopy(
  base: SchemaFormCopy,
  override?: Partial<SchemaFormCopy>,
): SchemaFormCopy {
  if (override === undefined) return base
  return { ...base, ...override }
}

function classifyFieldKind(
  propSchema: Record<string, unknown>,
): { kind: SchemaFormFieldKind; options?: SchemaFormEnumOption[] } {
  const rawEnum = propSchema['enum']
  if (Array.isArray(rawEnum) && rawEnum.length > 0 && rawEnum.every(isPrimitiveEnumItem)) {
    return {
      kind: 'enum',
      options: rawEnum.map((raw, idx) => ({
        value: `opt:${idx}`,
        raw,
        label: typeof raw === 'string' ? (raw === '' ? '""' : raw) : String(raw),
      })),
    }
  }
  const typeVal = propSchema['type']
  if (typeVal === 'array') {
    const items = asPlainRecord(propSchema['items'])
    if (items !== undefined && items['type'] === 'string') {
      const itemEnum = items['enum']
      if (Array.isArray(itemEnum) && itemEnum.length > 0 && itemEnum.every((v): v is string => typeof v === 'string')) {
        return {
          kind: 'multi-enum',
          options: itemEnum.map((raw) => ({
            value: raw,
            raw,
            label: raw === '' ? '""' : raw,
          })),
        }
      }
      if (!Object.hasOwn(items, 'enum')) {
        return { kind: 'string-list' }
      }
    }
    return { kind: 'json' }
  }
  if (typeVal === 'boolean') return { kind: 'boolean' }
  if (typeVal === 'integer') return { kind: 'integer' }
  if (typeVal === 'number') return { kind: 'number' }
  if (typeVal === 'string') {
    const fmt = propSchema['format']
    if (fmt === 'model') return { kind: 'model' }
    if (fmt === 'node') return { kind: 'node' }
    if (fmt === 'profile') return { kind: 'profile' }
    if (fmt === 'directory') return { kind: 'directory' }
    if (fmt === 'file') return { kind: 'file' }
    return { kind: 'string' }
  }
  return { kind: 'json' }
}

/** Whether a select/picker field may honestly offer an "(unset)" / clear choice. */
export function allowsUnsetChoice(
  field: Pick<SchemaFormFieldSpec, 'required' | 'hasDefault' | 'defaultValue'>,
): boolean {
  return !field.required && (!field.hasDefault || field.defaultValue === '')
}

/** Map a JSON Schema form field spec into the shared `<SchemaFieldControl />` spec. */
export function toSchemaFieldSpec(
  field: SchemaFormFieldSpec,
  unsetLabel?: string,
  browseNodeId?: string,
): SchemaFieldSpec {
  const allowUnset = allowsUnsetChoice(field)
  switch (field.kind) {
    case 'boolean':
      return { kind: 'boolean', switchLabel: field.description ?? field.label }
    case 'enum':
      return {
        kind: 'select',
        options: (field.options ?? []).map((opt) => ({ value: opt.value, label: opt.label })),
        allowUnset,
        unsetValue: SCHEMA_FORM_ENUM_UNSET_VALUE,
        ...(unsetLabel !== undefined ? { unsetLabel } : {}),
      }
    case 'multi-enum':
      return {
        kind: 'multi-select',
        options: (field.options ?? []).map((opt) => ({ value: opt.value, label: opt.label })),
      }
    case 'string-list':
      return { kind: 'string-list', rows: 3 }
    case 'number':
      return {
        kind: 'number',
        ...(field.minimum !== undefined ? { minimum: field.minimum } : {}),
        ...(field.maximum !== undefined ? { maximum: field.maximum } : {}),
        integer: false,
      }
    case 'integer':
      return {
        kind: 'number',
        ...(field.minimum !== undefined ? { minimum: field.minimum } : {}),
        ...(field.maximum !== undefined ? { maximum: field.maximum } : {}),
        integer: true,
      }
    case 'model':
      return { kind: 'model', allowReset: allowUnset }
    case 'node':
      return {
        kind: 'node',
        allowUnset,
        ...(unsetLabel !== undefined ? { unsetLabel } : {}),
      }
    case 'profile':
      return {
        kind: 'profile',
        allowUnset,
        ...(unsetLabel !== undefined ? { unsetLabel } : {}),
      }
    case 'directory':
      return {
        kind: 'directory',
        ...(browseNodeId !== undefined ? { nodeId: browseNodeId } : {}),
      }
    case 'file':
      return {
        kind: 'file',
        ...(browseNodeId !== undefined ? { nodeId: browseNodeId } : {}),
      }
    case 'json':
      return { kind: 'text', mono: true }
    case 'string':
      return { kind: 'text', mono: false }
  }
}

/** Resolve the control placeholder text for a schema form field. */
export function resolveSchemaFieldPlaceholder(
  field: SchemaFormFieldSpec,
  unsetLabel: string,
  jsonPlaceholder = 'JSON',
): string | undefined {
  if (field.kind === 'boolean' || field.kind === 'multi-enum' || field.kind === 'model') {
    return undefined
  }
  if (field.kind === 'enum' || field.kind === 'node' || field.kind === 'profile') {
    return allowsUnsetChoice(field) ? unsetLabel : undefined
  }
  if (field.hasDefault) {
    if (field.kind === 'json') return JSON.stringify(field.defaultValue)
    if (field.kind === 'string-list' && Array.isArray(field.defaultValue)) {
      return field.defaultValue.join('\n')
    }
    return String(field.defaultValue)
  }
  return field.kind === 'json' ? jsonPlaceholder : undefined
}

/**
 * Extract ordered top-level fields from a standard JSON Schema `type: 'object'`.
 * Rejects non-object schemas and schemas without any valid `properties` entries.
 */
export function extractSchemaFormFields(schema: unknown): ExtractedSchemaForm {
  const rec = asPlainRecord(schema)
  if (rec === undefined || rec['type'] !== 'object') {
    return { supported: false, fields: [] }
  }
  const properties = asPlainRecord(rec['properties'])
  if (properties === undefined) {
    return { supported: false, fields: [] }
  }

  const requiredSet = new Set<string>()
  if (Array.isArray(rec['required'])) {
    for (const item of rec['required']) {
      if (typeof item === 'string' && item !== '') requiredSet.add(item)
    }
  }

  const fields: SchemaFormFieldSpec[] = []
  for (const [key, rawProp] of Object.entries(properties)) {
    if (key === '' || FORBIDDEN_FIELD_KEYS.has(key)) continue
    const prop = asPlainRecord(rawProp)
    if (prop === undefined) continue
    const title = typeof prop['title'] === 'string' && prop['title'].trim() !== '' ? prop['title'].trim() : key
    const description =
      typeof prop['description'] === 'string' && prop['description'].trim() !== ''
        ? prop['description'].trim()
        : undefined
    const hasDefault = Object.hasOwn(prop, 'default') && prop['default'] !== undefined
    const minimum =
      typeof prop['minimum'] === 'number' && Number.isFinite(prop['minimum']) ? prop['minimum'] : undefined
    const maximum =
      typeof prop['maximum'] === 'number' && Number.isFinite(prop['maximum']) ? prop['maximum'] : undefined
    const minItems =
      typeof prop['minItems'] === 'number' && Number.isInteger(prop['minItems']) && prop['minItems'] >= 0
        ? prop['minItems']
        : undefined
    const maxItems =
      typeof prop['maxItems'] === 'number' && Number.isInteger(prop['maxItems']) && prop['maxItems'] >= 0
        ? prop['maxItems']
        : undefined
    const { kind, options } = classifyFieldKind(prop)
    fields.push({
      key,
      label: title,
      ...(description !== undefined ? { description } : {}),
      required: requiredSet.has(key),
      hasDefault,
      ...(hasDefault ? { defaultValue: prop['default'] } : {}),
      kind,
      ...(options !== undefined ? { options } : {}),
      ...(minimum !== undefined ? { minimum } : {}),
      ...(maximum !== undefined ? { maximum } : {}),
      ...(minItems !== undefined ? { minItems } : {}),
      ...(maxItems !== undefined ? { maxItems } : {}),
    })
  }

  return { supported: fields.length > 0, fields }
}

function hydrateFieldValue(
  field: SchemaFormFieldSpec,
  rawValue: unknown,
): { ok: true; draft: SchemaFieldDraftValue } | { ok: false } {
  if (field.kind === 'boolean') {
    return typeof rawValue === 'boolean' ? { ok: true, draft: rawValue } : { ok: false }
  }
  if (field.kind === 'enum') {
    const matched = field.options?.find((o) => o.raw === rawValue)
    if (matched !== undefined) return { ok: true, draft: matched.value }
    if (
      typeof rawValue === 'string' &&
      rawValue !== '' &&
      rawValue !== SCHEMA_FORM_ENUM_UNSET_VALUE &&
      !(field.options?.some((o) => o.value === rawValue) ?? false)
    ) {
      return { ok: true, draft: rawValue }
    }
    return { ok: false }
  }
  if (field.kind === 'multi-enum' || field.kind === 'string-list') {
    if (!Array.isArray(rawValue) || !rawValue.every((entry): entry is string => typeof entry === 'string')) {
      return { ok: false }
    }
    return { ok: true, draft: [...rawValue] }
  }
  if (
    field.kind === 'string' ||
    field.kind === 'model' ||
    field.kind === 'node' ||
    field.kind === 'profile' ||
    field.kind === 'directory' ||
    field.kind === 'file'
  ) {
    return typeof rawValue === 'string' ? { ok: true, draft: rawValue } : { ok: false }
  }
  if (field.kind === 'number' || field.kind === 'integer') {
    if (
      typeof rawValue !== 'number' ||
      !Number.isFinite(rawValue) ||
      (field.kind === 'integer' && !Number.isInteger(rawValue))
    ) {
      return { ok: false }
    }
    return { ok: true, draft: String(rawValue) }
  }
  try {
    const encoded = JSON.stringify(rawValue)
    return encoded !== undefined ? { ok: true, draft: encoded } : { ok: false }
  } catch {
    return { ok: false }
  }
}

/**
 * Build initial draft values and touched flags from schema defaults plus optional
 * external `initialValues` (e.g. bound from `$docs` or pre-populated payload).
 */
export function buildSchemaFormInitialState(
  fields: ReadonlyArray<SchemaFormFieldSpec>,
  initialValues?: unknown,
): {
  values: Record<string, SchemaFieldDraftValue>
  touched: Record<string, boolean>
} {
  const values: Record<string, SchemaFieldDraftValue> = {}
  const touched: Record<string, boolean> = {}
  const initRec = asPlainRecord(initialValues)

  for (const field of fields) {
    if (initRec !== undefined && Object.hasOwn(initRec, field.key) && initRec[field.key] !== undefined) {
      const hydrated = hydrateFieldValue(field, initRec[field.key])
      if (hydrated.ok) {
        values[field.key] = hydrated.draft
        touched[field.key] = true
        continue
      }
    }

    if (field.kind === 'boolean') {
      if (typeof field.defaultValue === 'boolean') {
        values[field.key] = field.defaultValue
        touched[field.key] = true
      } else {
        values[field.key] = false
        if (field.required) touched[field.key] = true
      }
      continue
    }

    if (field.kind === 'enum') {
      if (field.hasDefault) {
        const matched = field.options?.find((o) => o.raw === field.defaultValue)
        if (matched !== undefined) {
          values[field.key] = matched.value
          touched[field.key] = true
          continue
        }
        if (typeof field.defaultValue === 'string') {
          values[field.key] = field.defaultValue
          touched[field.key] = true
          continue
        }
      }
      values[field.key] = ''
      continue
    }

    if (field.kind === 'multi-enum' || field.kind === 'string-list') {
      if (Array.isArray(field.defaultValue)) {
        values[field.key] = field.defaultValue.filter((entry): entry is string => typeof entry === 'string')
        touched[field.key] = true
      } else {
        values[field.key] = []
      }
      continue
    }

    if (field.hasDefault) {
      values[field.key] =
        field.kind === 'json'
          ? (JSON.stringify(field.defaultValue) ?? '')
          : String(field.defaultValue)
      touched[field.key] = true
    } else {
      values[field.key] = ''
    }
  }

  return { values, touched }
}

/** Build initial draft value map from schema defaults and optional `initialValues`. */
export function buildSchemaFormInitialValues(
  fields: ReadonlyArray<SchemaFormFieldSpec>,
  initialValues?: unknown,
): Record<string, SchemaFieldDraftValue> {
  return buildSchemaFormInitialState(fields, initialValues).values
}

export interface ValidateSchemaFormOptions {
  touched?: Readonly<Record<string, boolean>>
  copy?: Partial<SchemaFormCopy>
}

export type ValidateSchemaFormResult =
  | { ok: true; payload: Record<string, unknown> }
  | { ok: false; fieldErrors: Record<string, string>; summary: string }

/**
 * Validate controlled form draft values against extracted JSON Schema field specs
 * and compile a typed JSON payload.
 */
export function validateAndBuildSchemaFormPayload(
  fields: ReadonlyArray<SchemaFormFieldSpec>,
  formValues: Readonly<Record<string, SchemaFieldDraftValue | undefined>>,
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
  options?: ValidateSchemaFormOptions,
): ValidateSchemaFormResult {
  const copy = mergeSchemaFormCopy(resolveSchemaFormCopy(locale), options?.copy)
  const touched = options?.touched
  const payload: Record<string, unknown> = {}
  const fieldErrors: Record<string, string> = {}

  const requiredErr = (label: string): string => formatCopy(copy.fieldRequired, { label })
  const minItemsErr = (label: string, minItems: number): string =>
    formatCopy(minItems === 1 ? copy.fieldMinItemsOne : copy.fieldMinItemsMany, { label, minItems })
  const maxItemsErr = (label: string, maxItems: number): string =>
    formatCopy(maxItems === 1 ? copy.fieldMaxItemsOne : copy.fieldMaxItemsMany, { label, maxItems })
  const rangeErr = (label: string, min: number | undefined, max: number | undefined): string => {
    if (min !== undefined && max !== undefined) {
      return formatCopy(copy.fieldRangeBetween, { label, min, max })
    }
    if (min !== undefined) {
      return formatCopy(copy.fieldRangeMin, { label, min })
    }
    return formatCopy(copy.fieldRangeMax, { label, max: max ?? '' })
  }

  for (const field of fields) {
    const raw = formValues[field.key]
    const isTouched = touched?.[field.key] === true

    if (field.kind === 'boolean') {
      if (field.required || field.hasDefault || isTouched || raw === true) {
        payload[field.key] = Boolean(raw)
      }
      continue
    }

    if (field.kind === 'multi-enum' || field.kind === 'string-list') {
      const rawList = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : []
      const normalized = field.kind === 'string-list' ? cleanStringListValues(rawList) : [...rawList]
      if (normalized.length === 0) {
        if (field.required) {
          fieldErrors[field.key] = requiredErr(field.label)
          continue
        }
        if (field.minItems !== undefined && field.minItems > 0 && (field.hasDefault || isTouched)) {
          fieldErrors[field.key] = minItemsErr(field.label, field.minItems)
          continue
        }
        if (field.hasDefault || isTouched) {
          payload[field.key] = []
        }
        continue
      }
      if (field.minItems !== undefined && normalized.length < field.minItems) {
        fieldErrors[field.key] = minItemsErr(field.label, field.minItems)
        continue
      }
      if (field.maxItems !== undefined && normalized.length > field.maxItems) {
        fieldErrors[field.key] = maxItemsErr(field.label, field.maxItems)
        continue
      }
      payload[field.key] = normalized
      continue
    }

    const strVal = typeof raw === 'string' ? raw : ''
    if (field.kind === 'enum') {
      if (strVal === '' || strVal === SCHEMA_FORM_ENUM_UNSET_VALUE) {
        if (field.required) fieldErrors[field.key] = requiredErr(field.label)
        continue
      }
      const opt = field.options?.find((o) => o.value === strVal)
      payload[field.key] = opt !== undefined ? opt.raw : strVal
      continue
    }

    if (
      field.kind === 'string' ||
      field.kind === 'model' ||
      field.kind === 'node' ||
      field.kind === 'profile' ||
      field.kind === 'directory' ||
      field.kind === 'file'
    ) {
      if (strVal === '') {
        if (field.required) fieldErrors[field.key] = requiredErr(field.label)
        else if (field.hasDefault && field.defaultValue === '') payload[field.key] = ''
        continue
      }
      payload[field.key] = strVal
      continue
    }

    const trimmed = strVal.trim()
    if (trimmed === '') {
      if (field.required) fieldErrors[field.key] = requiredErr(field.label)
      continue
    }

    if (field.kind === 'number' || field.kind === 'integer') {
      const num = Number(trimmed)
      if (!Number.isFinite(num) || (field.kind === 'integer' && !Number.isInteger(num))) {
        fieldErrors[field.key] = formatCopy(
          field.kind === 'integer' ? copy.fieldInteger : copy.fieldNumber,
          { label: field.label },
        )
        continue
      }
      if (
        (field.minimum !== undefined && num < field.minimum) ||
        (field.maximum !== undefined && num > field.maximum)
      ) {
        fieldErrors[field.key] = rangeErr(field.label, field.minimum, field.maximum)
        continue
      }
      payload[field.key] = num
      continue
    }

    try {
      payload[field.key] = JSON.parse(trimmed) as unknown
    } catch (err) {
      fieldErrors[field.key] = formatCopy(copy.fieldInvalidJson, {
        label: field.label,
        message: err instanceof Error ? err.message : String(err),
      })
    }
  }

  const errorCount = Object.keys(fieldErrors).length
  if (errorCount > 0) {
    return {
      ok: false,
      fieldErrors,
      summary: formatCopy(
        errorCount === 1 ? copy.validationSummaryOne : copy.validationSummaryMany,
        { count: errorCount },
      ),
    }
  }

  return { ok: true, payload }
}

/** Serialize current form values into formatted JSON when switching Form -> JSON mode. */
export function serializeSchemaFormValuesToJson(
  fields: ReadonlyArray<SchemaFormFieldSpec>,
  values: Readonly<Record<string, SchemaFieldDraftValue | undefined>>,
  touched?: Readonly<Record<string, boolean>>,
): string {
  const compiled = validateAndBuildSchemaFormPayload(
    fields,
    values,
    DEFAULT_HELMX_LOCALE,
    touched !== undefined ? { touched } : undefined,
  )
  if (!compiled.ok) return '{}'
  return Object.keys(compiled.payload).length === 0 ? '' : JSON.stringify(compiled.payload, null, 2)
}

export type HydrateSchemaFormErrorReason =
  | 'invalid_json'
  | 'not_object'
  | 'unknown_keys'
  | 'incompatible_value'

export type HydrateSchemaFormResult =
  | { ok: true; values: Record<string, SchemaFieldDraftValue>; touched: Record<string, boolean> }
  | { ok: false; reason: HydrateSchemaFormErrorReason; detail?: string }

/** Hydrate form values losslessly from a JSON draft string when switching JSON -> Form mode. */
export function hydrateSchemaFormValuesFromJson(
  fields: ReadonlyArray<SchemaFormFieldSpec>,
  jsonText: string,
): HydrateSchemaFormResult {
  const trimmed = jsonText.trim()
  if (trimmed === '') {
    return { ok: true, ...buildSchemaFormInitialState(fields) }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return { ok: false, reason: 'invalid_json' }
  }
  const rec = asPlainRecord(parsed)
  if (rec === undefined) return { ok: false, reason: 'not_object' }

  const fieldByKey = new Map(fields.map((f) => [f.key, f]))
  const unknownKeys = Object.keys(rec).filter((k) => !fieldByKey.has(k))
  if (unknownKeys.length > 0) {
    return { ok: false, reason: 'unknown_keys', detail: unknownKeys.join(', ') }
  }

  const { values, touched } = buildSchemaFormInitialState(fields)
  for (const field of fields) {
    if (!Object.hasOwn(rec, field.key)) continue
    const hydrated = hydrateFieldValue(field, rec[field.key])
    if (!hydrated.ok) {
      return { ok: false, reason: 'incompatible_value', detail: field.label }
    }
    values[field.key] = hydrated.draft
    touched[field.key] = true
  }
  return { ok: true, values, touched }
}
