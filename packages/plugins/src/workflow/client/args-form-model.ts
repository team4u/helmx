/**
 * Pure schema-to-form conversion helpers for `meta.inputSchema` in Workflow Library
 * (zero React/DOM dependencies; Fast Refresh compliant when imported by `.tsx`).
 */
import { DEFAULT_HELMX_LOCALE, type HelmxLocale } from '@helmx/ui'
import {
  formFieldJsonError,
  formFieldNumberError,
  formFieldRequiredError,
  formValidationSummary,
} from './copy.js'
import { asPlainRecord } from './parsers.js'

export type ArgsFormFieldKind = 'string' | 'number' | 'integer' | 'boolean' | 'enum' | 'json'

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
  defaultValue?: unknown
  kind: ArgsFormFieldKind
  options?: ArgsFormEnumOption[]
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
  if (typeVal === 'boolean') return { kind: 'boolean' }
  if (typeVal === 'integer') return { kind: 'integer' }
  if (typeVal === 'number') return { kind: 'number' }
  if (typeVal === 'string') return { kind: 'string' }
  return { kind: 'json' }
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
    const hasDefault = Object.hasOwn(prop, 'default')
    const { kind, options } = classifyFieldKind(prop)
    fields.push({
      key,
      label: title,
      ...(description !== undefined ? { description } : {}),
      required: requiredSet.has(key),
      ...(hasDefault ? { defaultValue: prop['default'] } : {}),
      kind,
      ...(options !== undefined ? { options } : {}),
    })
  }

  return { supported: fields.length > 0, fields }
}

export function buildInitialFormState(fields: ReadonlyArray<ArgsFormFieldSpec>): {
  values: Record<string, string | boolean>
  touched: Record<string, boolean>
} {
  const values: Record<string, string | boolean> = {}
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
      if (field.defaultValue !== undefined) {
        const matched = field.options?.find((o) => o.raw === field.defaultValue)
        if (matched !== undefined) {
          values[field.key] = matched.value
          touched[field.key] = true
          continue
        }
      }
      values[field.key] = ''
      continue
    }

    if (field.defaultValue !== undefined) {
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
  values: Readonly<Record<string, string | boolean>>,
  touched: Readonly<Record<string, boolean>>,
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): CompileFormArgsResult {
  const args: Record<string, unknown> = {}
  const fieldErrors: Record<string, string> = {}

  for (const field of fields) {
    const raw = values[field.key]
    if (field.kind === 'boolean') {
      if (field.required || field.defaultValue !== undefined || touched[field.key] === true) {
        args[field.key] = Boolean(raw)
      }
      continue
    }

    const strVal = typeof raw === 'string' ? raw : ''
    if (field.kind === 'enum') {
      if (strVal === '' || strVal === ENUM_UNSET_VALUE) {
        if (field.required) fieldErrors[field.key] = formFieldRequiredError(field.label, locale)
        continue
      }
      const opt = field.options?.find((o) => o.value === strVal)
      if (opt !== undefined) args[field.key] = opt.raw
      else if (field.required) fieldErrors[field.key] = formFieldRequiredError(field.label, locale)
      continue
    }

    if (field.kind === 'string') {
      if (strVal === '') {
        if (field.required) fieldErrors[field.key] = formFieldRequiredError(field.label, locale)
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
  values: Readonly<Record<string, string | boolean>>,
  touched: Readonly<Record<string, boolean>>,
): string {
  const compiled = compileFormValuesToArgs(fields, values, touched)
  if (!compiled.ok) return '{}'
  return Object.keys(compiled.args).length === 0 ? '' : JSON.stringify(compiled.args, null, 2)
}

/** Hydrate form values best-effort from a JSON draft string when switching JSON -> Form mode. */
export function hydrateFormValuesFromJson(
  fields: ReadonlyArray<ArgsFormFieldSpec>,
  jsonText: string,
): { ok: true; values: Record<string, string | boolean>; touched: Record<string, boolean> } | { ok: false } {
  const trimmed = jsonText.trim()
  if (trimmed === '') {
    return { ok: true, ...buildInitialFormState(fields) }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return { ok: false }
  }
  const rec = asPlainRecord(parsed)
  if (rec === undefined) return { ok: false }

  const { values, touched } = buildInitialFormState(fields)
  for (const field of fields) {
    if (!Object.hasOwn(rec, field.key)) continue
    const val = rec[field.key]
    if (field.kind === 'boolean') {
      if (typeof val === 'boolean') {
        values[field.key] = val
        touched[field.key] = true
      }
      continue
    }
    if (field.kind === 'enum') {
      const matched = field.options?.find((o) => o.raw === val)
      if (matched !== undefined) {
        values[field.key] = matched.value
        touched[field.key] = true
      }
      continue
    }
    if (field.kind === 'string') {
      if (typeof val === 'string') {
        values[field.key] = val
        touched[field.key] = true
      }
      continue
    }
    if (field.kind === 'number' || field.kind === 'integer') {
      if (typeof val === 'number') {
        values[field.key] = String(val)
        touched[field.key] = true
      }
      continue
    }
    values[field.key] = JSON.stringify(val)
    touched[field.key] = true
  }
  return { ok: true, values, touched }
}
