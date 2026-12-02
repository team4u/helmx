/**
 * Pure schema-to-form conversion helpers for `meta.inputSchema` in Workflow Library
 * (zero React/DOM dependencies; Fast Refresh compliant when imported by `.tsx`).
 */
import { DEFAULT_HELMX_LOCALE, type HelmxLocale } from '@helmx/ui'
import {
  cleanStringListValues,
  type SchemaFieldDraftValue,
  type SchemaFieldSpec,
} from '@helmx/plugin-client'
import {
  formFieldJsonError,
  formFieldMaxItemsError,
  formFieldMinItemsError,
  formFieldNumberError,
  formFieldRangeError,
  formFieldRequiredError,
  formValidationSummary,
} from './copy.js'
import { asPlainRecord } from './parsers.js'

export type ArgsFormFieldKind =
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

export type ArgsFormValue = SchemaFieldDraftValue

export interface ArgsFormEnumOption {
  value: string
  raw: string | number | boolean
  label: string
}

export interface ArgsFormFieldSpec {
  key: string
  label: string
  description?: string
  required: boolean
  hasDefault: boolean
  defaultValue?: unknown
  kind: ArgsFormFieldKind
  options?: ArgsFormEnumOption[]
  minimum?: number
  maximum?: number
  minItems?: number
  maxItems?: number
}

export interface ExtractedSchemaForm {
  supported: boolean
  fields: ArgsFormFieldSpec[]
}

export const ENUM_UNSET_VALUE = '__unset__'

function isPrimitiveEnumItem(v: unknown): v is string | number | boolean {
  return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'
}

function classifyFieldKind(
  propSchema: Record<string, unknown>,
): { kind: ArgsFormFieldKind; options?: ArgsFormEnumOption[] } {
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
export function allowsUnsetChoice(field: Pick<ArgsFormFieldSpec, 'required' | 'hasDefault' | 'defaultValue'>): boolean {
  return !field.required && (!field.hasDefault || field.defaultValue === '')
}

/** Map a workflow field spec into the shared `<SchemaFieldControl />` spec. */
export function toSchemaFieldSpec(
  field: ArgsFormFieldSpec,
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
        unsetValue: ENUM_UNSET_VALUE,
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

/** Extract top-level `properties` from a workflow `meta.inputSchema` into form field specs. */
export function extractSchemaFormFields(inputSchema: Record<string, unknown> | undefined): ExtractedSchemaForm {
  if (inputSchema === undefined) return { supported: false, fields: [] }
  const properties = asPlainRecord(inputSchema['properties'])
  if (properties === undefined) return { supported: false, fields: [] }

  const requiredSet = new Set<string>()
  if (Array.isArray(inputSchema['required'])) {
    for (const item of inputSchema['required']) {
      if (typeof item === 'string' && item !== '') requiredSet.add(item)
    }
  }

  const fields: ArgsFormFieldSpec[] = []
  for (const [key, rawProp] of Object.entries(properties)) {
    const prop = asPlainRecord(rawProp)
    if (prop === undefined) continue
    const title = typeof prop['title'] === 'string' && prop['title'].trim() !== '' ? prop['title'].trim() : key
    const description =
      typeof prop['description'] === 'string' && prop['description'].trim() !== '' ? prop['description'].trim() : undefined
    const hasDefault = Object.hasOwn(prop, 'default') && prop['default'] !== undefined
    const minimum = typeof prop['minimum'] === 'number' && Number.isFinite(prop['minimum']) ? prop['minimum'] : undefined
    const maximum = typeof prop['maximum'] === 'number' && Number.isFinite(prop['maximum']) ? prop['maximum'] : undefined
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

export function buildInitialFormState(fields: ReadonlyArray<ArgsFormFieldSpec>): {
  values: Record<string, ArgsFormValue>
  touched: Record<string, boolean>
} {
  const values: Record<string, ArgsFormValue> = {}
  const touched: Record<string, boolean> = {}

  for (const field of fields) {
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
          ? JSON.stringify(field.defaultValue)
          : String(field.defaultValue)
      touched[field.key] = true
    } else {
      values[field.key] = ''
    }
  }

  return { values, touched }
}

export type CompileFormArgsResult =
  | { ok: true; args: Record<string, unknown> }
  | { ok: false; fieldErrors: Record<string, string>; summary: string }

/** Compile form control values into an `args` object matching schema types. */
export function compileFormValuesToArgs(
  fields: ReadonlyArray<ArgsFormFieldSpec>,
  values: Readonly<Record<string, ArgsFormValue>>,
  touched: Readonly<Record<string, boolean>>,
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): CompileFormArgsResult {
  const args: Record<string, unknown> = {}
  const fieldErrors: Record<string, string> = {}

  for (const field of fields) {
    const raw = values[field.key]
    if (field.kind === 'boolean') {
      if (field.required || field.hasDefault || touched[field.key] === true) {
        args[field.key] = Boolean(raw)
      }
      continue
    }

    if (field.kind === 'multi-enum' || field.kind === 'string-list') {
      const rawList = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : []
      const normalized = field.kind === 'string-list' ? cleanStringListValues(rawList) : [...rawList]
      if (normalized.length === 0) {
        if (field.required) {
          fieldErrors[field.key] = formFieldRequiredError(field.label, locale)
          continue
        }
        if (field.minItems !== undefined && field.minItems > 0 && (field.hasDefault || touched[field.key] === true)) {
          fieldErrors[field.key] = formFieldMinItemsError(field.label, field.minItems, locale)
          continue
        }
        if (field.hasDefault || touched[field.key] === true) {
          args[field.key] = []
        }
        continue
      }
      if (field.minItems !== undefined && normalized.length < field.minItems) {
        fieldErrors[field.key] = formFieldMinItemsError(field.label, field.minItems, locale)
        continue
      }
      if (field.maxItems !== undefined && normalized.length > field.maxItems) {
        fieldErrors[field.key] = formFieldMaxItemsError(field.label, field.maxItems, locale)
        continue
      }
      args[field.key] = normalized
      continue
    }

    const strVal = typeof raw === 'string' ? raw : ''
    if (field.kind === 'enum') {
      if (strVal === '' || strVal === ENUM_UNSET_VALUE) {
        if (field.required) fieldErrors[field.key] = formFieldRequiredError(field.label, locale)
        continue
      }
      const opt = field.options?.find((o) => o.value === strVal)
      args[field.key] = opt !== undefined ? opt.raw : strVal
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
        if (field.required) fieldErrors[field.key] = formFieldRequiredError(field.label, locale)
        else if (field.hasDefault && field.defaultValue === '') args[field.key] = ''
        continue
      }
      args[field.key] = strVal
      continue
    }

    const trimmed = strVal.trim()
    if (trimmed === '') {
      if (field.required) fieldErrors[field.key] = formFieldRequiredError(field.label, locale)
      continue
    }

    if (field.kind === 'number' || field.kind === 'integer') {
      const num = Number(trimmed)
      if (!Number.isFinite(num) || (field.kind === 'integer' && !Number.isInteger(num))) {
        fieldErrors[field.key] = formFieldNumberError(field.label, field.kind === 'integer', locale)
        continue
      }
      if (
        (field.minimum !== undefined && num < field.minimum) ||
        (field.maximum !== undefined && num > field.maximum)
      ) {
        fieldErrors[field.key] = formFieldRangeError(field.label, field.minimum, field.maximum, locale)
        continue
      }
      args[field.key] = num
      continue
    }

    try {
      args[field.key] = JSON.parse(trimmed) as unknown
    } catch (err) {
      fieldErrors[field.key] = formFieldJsonError(
        field.label,
        err instanceof Error ? err.message : String(err),
        locale,
      )
    }
  }

  const errorCount = Object.keys(fieldErrors).length
  if (errorCount > 0) {
    return {
      ok: false,
      fieldErrors,
      summary: formValidationSummary(errorCount, locale),
    }
  }

  return { ok: true, args }
}

/** Serialize current form values into JSON string when switching Form -> JSON mode. */
export function serializeFormValuesToJson(
  fields: ReadonlyArray<ArgsFormFieldSpec>,
  values: Readonly<Record<string, ArgsFormValue>>,
  touched: Readonly<Record<string, boolean>>,
): string {
  const compiled = compileFormValuesToArgs(fields, values, touched)
  if (!compiled.ok) return '{}'
  return Object.keys(compiled.args).length === 0 ? '' : JSON.stringify(compiled.args, null, 2)
}

export type HydrateFormErrorReason =
  | 'invalid_json'
  | 'not_object'
  | 'unknown_keys'
  | 'incompatible_value'

export type HydrateFormArgsResult =
  | { ok: true; values: Record<string, ArgsFormValue>; touched: Record<string, boolean> }
  | { ok: false; reason: HydrateFormErrorReason; detail?: string }

/** Hydrate form values losslessly from a JSON draft string when switching JSON -> Form mode. */
export function hydrateFormValuesFromJson(
  fields: ReadonlyArray<ArgsFormFieldSpec>,
  jsonText: string,
): HydrateFormArgsResult {
  const trimmed = jsonText.trim()
  if (trimmed === '') {
    return { ok: true, ...buildInitialFormState(fields) }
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

  const { values, touched } = buildInitialFormState(fields)
  for (const field of fields) {
    if (!Object.hasOwn(rec, field.key)) continue
    const val = rec[field.key]
    if (field.kind === 'boolean') {
      if (typeof val !== 'boolean') {
        return { ok: false, reason: 'incompatible_value', detail: field.label }
      }
      values[field.key] = val
      touched[field.key] = true
      continue
    }
    if (field.kind === 'enum') {
      const matched = field.options?.find((o) => o.raw === val)
      if (matched !== undefined) {
        values[field.key] = matched.value
        touched[field.key] = true
        continue
      }
      if (
        typeof val === 'string' &&
        val !== '' &&
        val !== ENUM_UNSET_VALUE &&
        !(field.options?.some((o) => o.value === val) ?? false)
      ) {
        values[field.key] = val
        touched[field.key] = true
        continue
      }
      return { ok: false, reason: 'incompatible_value', detail: field.label }
    }
    if (field.kind === 'multi-enum' || field.kind === 'string-list') {
      if (!Array.isArray(val) || !val.every((entry): entry is string => typeof entry === 'string')) {
        return { ok: false, reason: 'incompatible_value', detail: field.label }
      }
      values[field.key] = [...val]
      touched[field.key] = true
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
      if (typeof val !== 'string') {
        return { ok: false, reason: 'incompatible_value', detail: field.label }
      }
      values[field.key] = val
      touched[field.key] = true
      continue
    }
    if (field.kind === 'number' || field.kind === 'integer') {
      if (
        typeof val !== 'number' ||
        !Number.isFinite(val) ||
        (field.kind === 'integer' && !Number.isInteger(val))
      ) {
        return { ok: false, reason: 'incompatible_value', detail: field.label }
      }
      values[field.key] = String(val)
      touched[field.key] = true
      continue
    }
    values[field.key] = JSON.stringify(val)
    touched[field.key] = true
  }
  return { ok: true, values, touched }
}
