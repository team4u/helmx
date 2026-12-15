/**
 * Single source of truth for `AskCreateSpec` / `AskSpec` structural and semantic validation,
 * shared by `AskService` (create boundary), `AskRepo` (persisted SQLite rows), and `event-validation` (`ask.upsert`).
 */
import {
  isPlainObject,
  parseLocalizedText,
  parseNonEmptyLocalizedText,
  type AskFieldOption,
  type AskFieldSpec,
  type AskFieldType,
  type AskSpec,
} from '@helmx/protocol'

export const ASK_FIELD_TYPES: readonly AskFieldType[] = ['text', 'select', 'confirm', 'choice', 'model']

export function isValidAskStatus(value: unknown): value is AskSpec['status'] {
  return value === 'pending' || value === 'answered' || value === 'cancelled' || value === 'superseded'
}

export function isMultiChoiceField(field: AskFieldSpec): boolean {
  return field.type === 'choice' && field.multiple === true
}

export function hasOptionValue(field: AskFieldSpec, value: string): boolean {
  return (field.options ?? []).some((o) => o.value === value)
}

export interface AskValidationOpts {
  /** `'create'` enforces strict non-empty fields/options, uniqueness, and defaultValue match; `'stored'` allows persisted shapes; `'event'` checks wire ask.upsert invariants. */
  mode: 'create' | 'stored' | 'event'
  fail: (reason: string) => never
  redact?: (value: string) => string
}

const BOOL_ATTRS: ReadonlyArray<readonly ['multiple' | 'allowCustom' | 'multiline', AskFieldType]> = [
  ['multiple', 'choice'],
  ['allowCustom', 'choice'],
  ['multiline', 'text'],
]

const CONFIRM_LABELS: readonly ('confirmLabel' | 'rejectLabel')[] = ['confirmLabel', 'rejectLabel']

/** Validate shared optional AskSpec metadata (`kind`, `title`, `description`, `hint`, `ownerPluginId`) and `fields`. */
export function validateAskSpecCommon(raw: Record<string, unknown>, opts: AskValidationOpts): void {
  const { mode, fail } = opts
  const redact = opts.redact ?? ((v: string) => v)
  const strict = mode !== 'stored'
  const checkTitle = strict ? parseNonEmptyLocalizedText : parseLocalizedText

  if (raw.kind !== undefined && raw.kind !== 'question' && raw.kind !== 'approval') {
    fail(`AskDoc kind must be 'question' | 'approval' (got '${redact(String(raw.kind))}')`)
  }
  if (checkTitle(raw.title) === undefined) {
    fail('AskDoc requires title (non-empty string or LocalizedText map)')
  }
  if (raw.description !== undefined && parseLocalizedText(raw.description) === undefined) {
    fail('AskDoc description must be a string or valid LocalizedText map')
  }
  if (raw.hint !== undefined && parseLocalizedText(raw.hint) === undefined) {
    fail('AskDoc hint must be a string or valid LocalizedText map')
  }
  if (raw.ownerPluginId !== undefined && typeof raw.ownerPluginId !== 'string') {
    fail('AskDoc ownerPluginId must be a string')
  }
  if (!Array.isArray(raw.fields) || (strict && raw.fields.length === 0)) {
    fail('AskDoc requires at least one field')
  }

  const names = new Set<string>()
  const thinkingFields = new Set<string>()
  for (const field of raw.fields as unknown[]) {
    validateAskField(field, opts, redact, names, thinkingFields)
  }
  if (mode === 'create') {
    for (const key of thinkingFields) {
      if (names.has(key)) fail(`thinkingLevelField '${redact(key)}' collides with field.name`)
    }
  }
}

function validateAskField(
  raw: unknown,
  opts: AskValidationOpts,
  redact: (value: string) => string,
  names: Set<string>,
  thinkingFields: Set<string>,
): void {
  const { mode, fail } = opts
  const strict = mode !== 'stored'
  if (!isPlainObject(raw)) fail('field must be an object')
  const field = raw as unknown as AskFieldSpec

  if (typeof field.name !== 'string' || (mode === 'create' ? field.name.trim() === '' : field.name.length === 0)) {
    fail('field.name must be a non-empty string')
  }
  if (mode === 'create') {
    if (names.has(field.name)) fail(`duplicate field.name: ${redact(field.name)}`)
    names.add(field.name)
  }
  const safeName = redact(field.name)
  if ((strict ? parseNonEmptyLocalizedText : parseLocalizedText)(field.label) === undefined) {
    fail(`field '${safeName}' label must be a non-empty string or LocalizedText map`)
  }
  if (!ASK_FIELD_TYPES.includes(field.type)) {
    fail(`invalid type for field '${safeName}': ${redact(String(field.type))} (only ${ASK_FIELD_TYPES.join(' | ')})`)
  }
  if (field.required !== undefined && typeof field.required !== 'boolean') {
    fail(`field '${safeName}' required must be a boolean`)
  }

  for (const [attr, allowedType] of BOOL_ATTRS) {
    const value = field[attr]
    if (value === undefined) continue
    if (field.type !== allowedType) fail(`field '${safeName}' ${attr} is only allowed on ${allowedType} fields`)
    if (typeof value !== 'boolean') fail(`field '${safeName}' ${attr} must be a boolean`)
  }

  if (field.placeholder !== undefined) {
    if (field.type !== 'text' && !(field.type === 'choice' && field.allowCustom === true)) {
      fail(`field '${safeName}' placeholder is only allowed on text or allowCustom choice fields`)
    }
    if (parseLocalizedText(field.placeholder) === undefined) {
      fail(`field '${safeName}' placeholder must be a string or valid LocalizedText map`)
    }
  }

  for (const attr of CONFIRM_LABELS) {
    const value = field[attr]
    if (value === undefined) continue
    if (field.type !== 'confirm') fail(`field '${safeName}' ${attr} is only allowed on confirm fields`)
    if (parseNonEmptyLocalizedText(value) === undefined) {
      fail(`field '${safeName}' ${attr} must be a non-empty string or LocalizedText map`)
    }
  }

  if (field.thinkingLevelField !== undefined) {
    if (field.type !== 'model') fail(`field '${safeName}' thinkingLevelField is only allowed on model fields`)
    if (typeof field.thinkingLevelField !== 'string' || field.thinkingLevelField.trim() === '') {
      fail(`field '${safeName}' thinkingLevelField must be a non-empty string`)
    }
    if (mode === 'create') {
      if (thinkingFields.has(field.thinkingLevelField)) {
        fail(`duplicate thinkingLevelField: ${redact(field.thinkingLevelField)}`)
      }
      thinkingFields.add(field.thinkingLevelField)
    }
  }

  if (field.type === 'select' || field.type === 'choice') {
    if (
      !Array.isArray(field.options) ||
      (strict && field.options.length === 0) ||
      field.options.some((o) => isInvalidOption(o, strict))
    ) {
      fail(
        `${field.type} field '${safeName}' requires non-empty options (each with a non-empty value, LocalizedText label, and optional valid LocalizedText description)`,
      )
    }
  }

  if (field.defaultValue !== undefined) {
    validateDefaultValue(field, safeName, mode, fail, redact)
  }
}

function isInvalidOption(option: unknown, strict: boolean): boolean {
  if (!isPlainObject(option)) return true
  const o = option as unknown as AskFieldOption
  const labelBad = strict
    ? parseNonEmptyLocalizedText(o.label) === undefined
    : o.label !== undefined && parseLocalizedText(o.label) === undefined
  return (
    typeof o.value !== 'string' ||
    o.value === '' ||
    labelBad ||
    (o.description !== undefined && parseLocalizedText(o.description) === undefined) ||
    (o.recommended !== undefined && typeof o.recommended !== 'boolean')
  )
}

function validateDefaultValue(
  field: AskFieldSpec,
  safeName: string,
  mode: AskValidationOpts['mode'],
  fail: (reason: string) => never,
  redact: (value: string) => string,
): void {
  const value = field.defaultValue!
  if (isMultiChoiceField(field)) {
    if (!Array.isArray(value)) {
      fail(`field '${safeName}' defaultValue must be a string array when multiple is true`)
    }
    const seen = new Set<string>()
    for (const item of value) {
      if (typeof item !== 'string' || item.trim() === '') {
        fail(`field '${safeName}' defaultValue items must be non-empty strings`)
      }
      if (mode === 'create') {
        if (seen.has(item)) fail(`field '${safeName}' defaultValue contains duplicate value '${redact(item)}'`)
        seen.add(item)
        if (field.allowCustom !== true && !hasOptionValue(field, item)) {
          fail(`defaultValue '${redact(item)}' for choice field '${safeName}' must match an option value`)
        }
      }
    }
    return
  }
  if (typeof value !== 'string') {
    fail(`field '${safeName}' defaultValue must be a string`)
  }
  if (mode === 'create') {
    const mustMatchOption =
      value !== '' && (field.type === 'select' || (field.type === 'choice' && field.allowCustom !== true))
    if (mustMatchOption && !hasOptionValue(field, value)) {
      fail(`defaultValue '${redact(value)}' for ${field.type} field '${safeName}' must match an option value`)
    }
    if (field.type === 'confirm' && value !== '' && value !== 'true' && value !== 'false') {
      fail(`defaultValue for confirm field '${safeName}' must be 'true' | 'false'`)
    }
  }
}
