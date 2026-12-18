/**
 * Zero-dependency pure-TS JSON Schema builder with static type inference (`Infer<typeof S>`).
 *
 * Browser-safe (`@helmx/protocol/browser` & `@helmx/protocol`):
 * - Zero `typebox`, zero `node:*`, zero runtime overhead (<1 KB);
 * - Returns plain, symbol-free standard JSON Schema objects directly consumable by
 *   TypeBox JIT `compileValidator`/`validateOrThrow`, LLM tool catalogs, CLI `schema-flags`,
 *   and plugin browser bundles (`client-containment` safe);
 * - Uses module-private `WeakSet` tracking for `s.optional(...)` so emitted schemas carry
 *   zero non-standard properties or symbols.
 */
import { NODE_ID_PATTERN } from './agent-exec.js'
import type { JsonSchema, PluginConfigMetadata } from './plugin-contract-types.js'

declare const SCHEMA_TYPE: unique symbol
declare const SCHEMA_OPTIONAL: unique symbol

/** Phantom-typed JSON Schema (assignable to `JsonSchema`, zero runtime brand keys). */
export type Schema<T = unknown> = JsonSchema & { readonly [SCHEMA_TYPE]: () => T }

/** Optional property marker inside `s.object(...)` / `s.extend(...)`. */
export type OptionalSchema<T = unknown> = Schema<T> & { readonly [SCHEMA_OPTIONAL]: true }

/** Extract the static TypeScript type from a `Schema<T>` (pure TS, zero `typebox` import in `.d.ts`). */
export type Infer<S> = S extends Schema<infer T> ? T : never

type SchemaProperties = Record<string, Schema<unknown>>

type Expand<T> = { [K in keyof T]: T[K] }

type ObjectInfer<P extends SchemaProperties> = Expand<
  { [K in keyof P as P[K] extends OptionalSchema<unknown> ? never : K]: Infer<P[K]> } & {
    [K in keyof P as P[K] extends OptionalSchema<unknown> ? K : never]?: Infer<P[K]>
  }
>

export interface SchemaMeta {
  readonly description?: string
  readonly title?: string
  readonly default?: unknown
  readonly 'x-helmx'?: PluginConfigMetadata
}

export interface StringSchemaOptions extends SchemaMeta {
  readonly minLength?: number
  readonly maxLength?: number
  readonly pattern?: string | RegExp
  readonly format?: string
  readonly oneOf?: readonly JsonSchema[]
}

export interface NumberSchemaOptions extends SchemaMeta {
  readonly format?: string
  readonly minimum?: number
  readonly maximum?: number
  readonly exclusiveMinimum?: number
  readonly exclusiveMaximum?: number
  readonly multipleOf?: number
  readonly oneOf?: readonly JsonSchema[]
}

export interface ArraySchemaOptions extends SchemaMeta {
  readonly minItems?: number
  readonly maxItems?: number
  readonly uniqueItems?: boolean
}

export interface ObjectSchemaOptions extends SchemaMeta {
  readonly additionalProperties?: boolean | JsonSchema
  readonly minProperties?: number
  readonly maxProperties?: number
  readonly oneOf?: readonly JsonSchema[]
  readonly anyOf?: readonly JsonSchema[]
  readonly allOf?: readonly JsonSchema[]
  readonly not?: JsonSchema
  readonly if?: JsonSchema
  readonly then?: JsonSchema
  readonly else?: JsonSchema
}

export interface RecordSchemaOptions extends SchemaMeta {
  readonly minProperties?: number
  readonly maxProperties?: number
  readonly propertyNames?: JsonSchema
}

const optionalRegistry = new WeakSet<object>()

function asSchema<T>(raw: JsonSchema): Schema<T> {
  return raw as Schema<T>
}

function withMeta<T>(base: JsonSchema, meta?: SchemaMeta): Schema<T> {
  return asSchema<T>(meta ? { ...base, ...meta } : base)
}

function buildObjectSchema(
  properties: Record<string, JsonSchema>,
  required: string[],
  opts?: ObjectSchemaOptions,
): JsonSchema {
  const { additionalProperties = false, ...rest } = opts ?? {}
  return {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties,
    ...rest,
  }
}

export const s = {
  string(opts?: StringSchemaOptions): Schema<string> {
    if (!opts) return asSchema<string>({ type: 'string' })
    const { pattern, ...rest } = opts
    return asSchema<string>({
      type: 'string',
      ...rest,
      ...(pattern !== undefined ? { pattern: typeof pattern === 'string' ? pattern : pattern.source } : {}),
    })
  },

  integer(opts?: NumberSchemaOptions): Schema<number> {
    return asSchema<number>(opts ? { type: 'integer', ...opts } : { type: 'integer' })
  },

  number(opts?: NumberSchemaOptions): Schema<number> {
    return asSchema<number>(opts ? { type: 'number', ...opts } : { type: 'number' })
  },

  boolean(opts?: SchemaMeta): Schema<boolean> {
    return withMeta<boolean>({ type: 'boolean' }, opts)
  },

  null(opts?: SchemaMeta): Schema<null> {
    return withMeta<null>({ type: 'null' }, opts)
  },

  literal<const T extends string | number | boolean>(value: T, opts?: SchemaMeta): Schema<T> {
    const type = typeof value === 'boolean' ? 'boolean' : typeof value === 'number' ? 'number' : 'string'
    return withMeta<T>({ type, const: value }, opts)
  },

  enum<const T extends readonly (string | number)[]>(values: T, opts?: SchemaMeta): Schema<T[number]> {
    const type = typeof values[0] === 'number' ? 'number' : 'string'
    return withMeta<T[number]>({ type, enum: [...values] }, opts)
  },

  array<T extends Schema<unknown>>(items: T, opts?: ArraySchemaOptions): Schema<Infer<T>[]> {
    return asSchema<Infer<T>[]>(opts ? { type: 'array', items, ...opts } : { type: 'array', items })
  },

  record<V extends Schema<unknown>>(
    additionalProperties: V,
    opts?: RecordSchemaOptions,
  ): Schema<Record<string, Infer<V>>> {
    return asSchema<Record<string, Infer<V>>>(
      opts ? { type: 'object', additionalProperties, ...opts } : { type: 'object', additionalProperties },
    )
  },

  union<const T extends readonly Schema<unknown>[]>(anyOf: T, opts?: SchemaMeta): Schema<Infer<T[number]>> {
    return withMeta<Infer<T[number]>>({ anyOf: [...anyOf] }, opts)
  },

  nullable<T extends Schema<unknown>>(inner: T, opts?: SchemaMeta): Schema<Infer<T> | null> {
    return withMeta<Infer<T> | null>({ anyOf: [inner, { type: 'null' }] }, opts)
  },

  unknown(opts?: SchemaMeta): Schema<unknown> {
    return withMeta<unknown>({}, opts)
  },

  anyObject(opts?: ObjectSchemaOptions): Schema<Record<string, unknown>> {
    return asSchema<Record<string, unknown>>(opts ? { type: 'object', ...opts } : { type: 'object' })
  },

  optional<T extends Schema<unknown>>(inner: T): OptionalSchema<Infer<T>> {
    const clone: JsonSchema = { ...inner }
    optionalRegistry.add(clone)
    return clone as unknown as OptionalSchema<Infer<T>>
  },

  object<P extends SchemaProperties>(properties: P, opts?: ObjectSchemaOptions): Schema<ObjectInfer<P>> {
    const required: string[] = []
    for (const [key, propSchema] of Object.entries(properties)) {
      if (!optionalRegistry.has(propSchema)) required.push(key)
    }
    return asSchema<ObjectInfer<P>>(buildObjectSchema({ ...properties }, required, opts))
  },

  extend<B extends Schema<object>, E extends SchemaProperties>(
    base: B,
    extra: E,
    opts?: ObjectSchemaOptions,
  ): Schema<Expand<Omit<Infer<B>, keyof E> & ObjectInfer<E>>> {
    const baseProps = (base['properties'] ?? {}) as Record<string, JsonSchema>
    const baseRequired = Array.isArray(base['required']) ? (base['required'] as string[]) : []
    const requiredSet = new Set<string>(baseRequired)
    const mergedProps = { ...baseProps, ...extra }
    for (const [key, propSchema] of Object.entries(extra)) {
      if (optionalRegistry.has(propSchema)) requiredSet.delete(key)
      else requiredSet.add(key)
    }
    const mergedOpts: ObjectSchemaOptions = {
      ...(base['additionalProperties'] !== undefined
        ? { additionalProperties: base['additionalProperties'] as boolean | JsonSchema }
        : {}),
      ...(base['oneOf'] !== undefined ? { oneOf: base['oneOf'] as readonly JsonSchema[] } : {}),
      ...(base['anyOf'] !== undefined ? { anyOf: base['anyOf'] as readonly JsonSchema[] } : {}),
      ...(base['allOf'] !== undefined ? { allOf: base['allOf'] as readonly JsonSchema[] } : {}),
      ...(base['not'] !== undefined ? { not: base['not'] as JsonSchema } : {}),
      ...(base['if'] !== undefined ? { if: base['if'] as JsonSchema } : {}),
      // eslint-disable-next-line unicorn/no-thenable -- JSON Schema keyword with an object value.
      ...(base['then'] !== undefined ? { then: base['then'] as JsonSchema } : {}),
      ...(base['else'] !== undefined ? { else: base['else'] as JsonSchema } : {}),
      ...(opts ?? {}),
    }
    return asSchema<Expand<Omit<Infer<B>, keyof E> & ObjectInfer<E>>>(
      buildObjectSchema(mergedProps, [...requiredSet], mergedOpts),
    )
  },
} as const

/** Common protocol-grade JSON Schema primitives reusable across browser, core-ops, and plugins. */
export const SCHEMA_PRIMITIVES = Object.freeze({
  nonEmptyString: s.string({ minLength: 1 }),
  nonWhitespaceString: s.string({ pattern: /\S/ }),
  safePositiveInt: s.integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  safeNonNegativeInt: s.integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  idString: s.string({ pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' }),
  nodeIdString: s.string({ pattern: NODE_ID_PATTERN }),
  emptyObject: s.object({}),
  okOutput: s.object({ ok: s.boolean() }),
})
