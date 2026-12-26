/** Protocol fields common to request, response, UI and event contracts. */
import { s, SCHEMA_PRIMITIVES, type Schema, type SchemaMeta, type ObjectSchemaOptions, type OptionalSchema, type Infer, type RecordSchemaOptions } from './schema-builder.js'
import { MAX_SIDEBAR_VIEW_PREF_ENTRIES, SIDEBAR_VIEW_SCREEN_KEY_PATTERN } from './ui-preferences.js'

export const MAX_SAFE_INT = Number.MAX_SAFE_INTEGER
const { nonEmptyString: nonEmpty, nonWhitespaceString: nonWhitespace, safePositiveInt: safePosInt, safeNonNegativeInt: safeNonNegInt } = SCHEMA_PRIMITIVES
const str = s.string()
const bool = s.boolean()

// Preserve the enum-only diagnostic and the declared field types used by CLI flag parsers.
export type Choice<T extends readonly string[]> = Schema<T[number]> & { enum: T }
function choice<const T extends readonly string[]>(values: T, options?: SchemaMeta): Choice<T> {
  return { enum: [...values], ...options } as unknown as Choice<T>
}

export function patternMap<T>(pattern: string, values: Schema<T>, limits?: ObjectSchemaOptions): Schema<Record<string, T>> {
  return { type: 'object', patternProperties: { [pattern]: values }, ...limits } as unknown as Schema<Record<string, T>>
}

function dictOf<T>(values: Schema<T>, opts?: RecordSchemaOptions): Schema<Record<string, T>> {
  return { type: 'object', properties: {}, additionalProperties: values, ...opts } as unknown as Schema<Record<string, T>>
}

// Introspection is needed by the CLI and the event projector, without enlarging generic plugin schemas.
export type ObjectSchema<P extends Record<string, Schema>> = ReturnType<typeof s.object<P>> & { properties: P }
export function object<P extends Record<string, Schema>>(fields: P, options?: ObjectSchemaOptions): ObjectSchema<P> {
  return s.object(fields, options) as ObjectSchema<P>
}
export type OptionalField<T extends Schema> = T & OptionalSchema<Infer<T>>
export function optional<T extends Schema>(value: T): OptionalField<T> {
  return s.optional(value) as OptionalField<T>
}

// Some envelopes accept extensions. Do not expose those extensions as declared fields.
export function openObject<P extends Record<string, Schema>>(fields: P, options?: ObjectSchemaOptions): ObjectSchema<P> {
  const { additionalProperties: _, ...schema } = s.object(fields)
  return { ...schema, ...options } as ObjectSchema<P>
}

export const field = {
  str, bool, nonEmpty, nonWhitespace, safePosInt, safeNonNegInt,
  num: s.number(), unk: s.unknown(),
  optStr: s.optional(str), optBool: s.optional(bool), optNonEmpty: s.optional(nonEmpty),
  optNonWhitespace: s.optional(nonWhitespace), optPosInt: s.optional(safePosInt), optNonNegInt: s.optional(safeNonNegInt),
  sha256Hex: s.string({ pattern: '^[0-9a-f]{64}$' }),
  nodeId: SCHEMA_PRIMITIVES.nodeIdString,
  pattern: (re: RegExp, opts?: { minLength?: number; maxLength?: number }) => s.string({ ...opts, pattern: re.source }),
  choice, dictOf,
}

const SIDEBAR_VIEWS_PREFERENCE_SCHEMA = s.object({
  pinnedOverrides: dictOf(bool, {
    propertyNames: { pattern: SIDEBAR_VIEW_SCREEN_KEY_PATTERN },
    maxProperties: MAX_SIDEBAR_VIEW_PREF_ENTRIES,
  }),
  pinnedOrder: s.array(s.string({ pattern: SIDEBAR_VIEW_SCREEN_KEY_PATTERN }), {
    maxItems: MAX_SIDEBAR_VIEW_PREF_ENTRIES,
    uniqueItems: true,
  }),
})

export const UI_PREFERENCES_SCHEMA = s.object({
  assistantHomeConversationId: field.optPosInt,
  sidebarViews: SIDEBAR_VIEWS_PREFERENCE_SCHEMA,
})
